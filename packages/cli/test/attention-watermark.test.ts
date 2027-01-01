import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  StatusBoardSnapshot,
  TurnInput,
} from "@pitchfork/core";
import { AWAY_GAP_MS, ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

class IdleMockProvider implements ProviderAdapter {
  id(): string {
    return "mock";
  }

  capabilities(): ProviderCapabilities {
    return {
      nativeResume: true,
      streaming: true,
      thinkingDelta: false,
      toolStreaming: false,
      approvals: false,
      askUser: false,
      attachments: false,
      customMcp: false,
    };
  }

  async health() {
    return { status: "ok" as const };
  }

  async listModels() {
    return [{ id: "mock-model", label: "Mock Model" }];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return {
      segmentId: `seg_${Math.random().toString(36).slice(2, 10)}` as never,
      providerId: "mock",
      ownerId: config.ownerId,
      nativeSessionId: `nat_${Math.random().toString(36).slice(2, 10)}`,
    };
  }

  async resumeSegment(_nativeSessionId: string, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(_segment: ActiveSegment, _input: TurnInput): AsyncIterable<CanonicalEvent> {
    yield { kind: "text_delta", text: "ok" };
    yield { kind: "turn_completed", status: "completed", finalText: "ok" };
  }

  async cancelTurn(): Promise<void> {}
  async disposeSegment(): Promise<void> {}
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("persisted away/catch-up watermark", () => {
  it("latches when non-human entries arrive while away, splits sinceYouLeft vs recentlyDone, and clears on catch-up", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-watermark-e2e-"));
    cleanupDirs.push(dataDir);
    const providers = new ProviderRegistry();
    providers.register(new IdleMockProvider());
    const apiToken = "watermark-test-token";
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
      }),
      providers,
    });

    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    const ws = new WebSocket(`${daemon.baseUrl.replace(/^http/, "ws")}/api/ws?token=${apiToken}`);
    const wsEvents: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => {
      try {
        wsEvents.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      } catch {
        // ignore non-JSON frames
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });

      const t0 = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      const tBefore = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const tWatermark = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const tAfter = new Date(Date.now() - 2 * 60 * 1000).toISOString();

      // Seed an older landed worker BEFORE the watermark.
      const oldThread = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ledger#1",
        role: "worker",
        title: "Older landed task",
        goal: "Earlier work",
        cwd: dataDir,
        wikiCommit: "head0001",
        wikiPaths: [],
        involvement: "deep-pair",
        logPath: "logs/old.jsonl",
      });
      daemon.runtime.store.ledger.updateThread(oldThread.id, {
        status: "landed",
        landSummary: "Done earlier",
        sealedAt: tBefore,
      });

      // Seed baseline active watermark (human was active at tWatermark, seq 1).
      const humanEntry = daemon.runtime.appendMainHumanEntry("Checking in", {});
      daemon.runtime.store.ledger.saveMainAttention({
        ownerId: "main",
        awaitingItemIds: [],
        lastHumanAt: t0,
        lastActiveAt: tWatermark,
        lastActiveSeq: humanEntry.seq,
      });

      // Report idle so no client is active, then append a landed worker entry after watermark.
      const idleRes = await fetch(`${daemon.baseUrl}/api/v1/client/activity`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ clientId: "desktop", state: "idle", surface: "composer" }),
      });
      expect(idleRes.status).toBe(200);
      expect(daemon.runtime.hasActiveClient()).toBe(false);

      const newThread = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ledger#2",
        role: "worker",
        title: "Fresh landed task",
        goal: "Landed while away",
        cwd: dataDir,
        wikiCommit: "head0001",
        wikiPaths: [],
        involvement: "deep-pair",
        logPath: "logs/new.jsonl",
      });
      daemon.runtime.store.ledger.updateThread(newThread.id, {
        status: "landed",
        landSummary: "Landed while away",
        sealedAt: tAfter,
      });
      const landEntry = daemon.runtime.store.ledger.appendEntry({
        kind: "thread_land",
        actor: "main",
        threadId: newThread.id,
        summary: "Landed while away",
        artifacts: [],
      });
      // Re-run via runtime helper by appending a non-human message while idle.
      daemon.runtime.store.ledger.saveMainAttention({
        ...daemon.runtime.store.ledger.getMainAttention("main"),
        lastActiveAt: tWatermark,
        lastActiveSeq: humanEntry.seq,
      });
      // Client returns active after an away gap with latestSeq > lastActiveSeq -> latches!
      const activeRes = await fetch(`${daemon.baseUrl}/api/v1/client/activity`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ clientId: "desktop", state: "active", surface: "composer" }),
      });
      expect(activeRes.status).toBe(200);

      const latched = daemon.runtime.store.ledger.getMainAttention("main");
      expect(latched.awaySinceAt).toBe(tWatermark);
      expect(latched.awaySinceSeq).toBe(humanEntry.seq);

      // Opening/sending another active heartbeat does NOT clear the latched watermark.
      await fetch(`${daemon.baseUrl}/api/v1/client/activity`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ clientId: "desktop", state: "active", surface: "composer" }),
      });
      expect(daemon.runtime.store.ledger.getMainAttention("main").awaySinceAt).toBe(tWatermark);

      // Status board splits sinceYouLeft vs recentlyDone cleanly.
      const boardRes = await fetch(`${daemon.baseUrl}/api/v1/status-board`, {
        headers: authHeaders,
      });
      expect(boardRes.status).toBe(200);
      const board = (await boardRes.json()) as StatusBoardSnapshot;
      expect(board.sinceYouLeftAt).toBe(tWatermark);
      expect(board.sinceYouLeftSeq).toBe(humanEntry.seq);
      expect(board.sinceYouLeft?.map((i) => i.title)).toEqual(["Fresh landed task"]);
      expect(board.recentlyDone.map((i) => i.title)).toEqual([
        "Fresh landed task",
        "Older landed task",
      ]);

      // Reject malformed catch-up payloads cleanly.
      const badSeq = await fetch(`${daemon.baseUrl}/api/v1/attention/catch-up`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ seq: -1 }),
      });
      expect(badSeq.status).toBe(400);

      const badAt = await fetch(`${daemon.baseUrl}/api/v1/attention/catch-up`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ at: "not-a-date" }),
      });
      expect(badAt.status).toBe(400);

      wsEvents.length = 0;

      // Explicit catch-up clears away watermark and broadcasts status_board_updated.
      const catchUpRes = await fetch(`${daemon.baseUrl}/api/v1/attention/catch-up`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(catchUpRes.status).toBe(200);
      const catchUpBody = (await catchUpRes.json()) as {
        ok: boolean;
        lastActiveAt: string | null;
        lastActiveSeq: number | null;
        sinceYouLeftAt: string | null;
        sinceYouLeftSeq: number | null;
      };
      expect(catchUpBody.ok).toBe(true);
      expect(catchUpBody.lastActiveSeq).toBe(landEntry.seq);
      expect(catchUpBody.sinceYouLeftAt).toBeNull();
      expect(catchUpBody.sinceYouLeftSeq).toBeNull();
      expect(catchUpBody.lastActiveAt).toBeTruthy();

      await waitFor(() => wsEvents.some((e) => e["type"] === "status_board_updated"));

      const afterBoardRes = await fetch(`${daemon.baseUrl}/api/v1/status-board`, {
        headers: authHeaders,
      });
      const afterBoard = (await afterBoardRes.json()) as StatusBoardSnapshot;
      expect(afterBoard.sinceYouLeftAt).toBeNull();
      expect(afterBoard.sinceYouLeftSeq).toBeNull();
      expect(afterBoard.sinceYouLeft).toEqual([]);
      expect(afterBoard.recentlyDone).toHaveLength(2);
    } finally {
      ws.close();
      await daemon.close();
    }
  });

  it("latches immediately on non-human Main ledger append when no client is active or gap elapsed", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-watermark-append-"));
    cleanupDirs.push(dataDir);
    const providers = new ProviderRegistry();
    providers.register(new IdleMockProvider());
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "wm-append-token",
        defaultProvider: "mock",
        attention: { awayGapMs: AWAY_GAP_MS },
      }),
      providers,
    });

    try {
      const human = daemon.runtime.appendMainHumanEntry("Start task", {});
      // Client is active right now — no watermark yet.
      daemon.runtime.reportClientActivity({
        clientId: "desktop",
        state: "active",
        surface: "composer",
      });
      expect(daemon.runtime.store.ledger.getMainAttention("main").awaySinceAt).toBeUndefined();

      // Client goes idle and an assistant reply arrives via runtime -> latches watermark!
      daemon.runtime.reportClientActivity({
        clientId: "desktop",
        state: "idle",
        surface: "composer",
      });
      await daemon.runtime.sendMainMessage("Follow up");
      await waitFor(() => daemon.runtime.store.ledger.getMainAttention("main").awaySinceAt != null);

      const attention = daemon.runtime.store.ledger.getMainAttention("main");
      expect(attention.awaySinceSeq).toBeGreaterThanOrEqual(human.seq);
      expect(attention.awaySinceAt).toBeTruthy();

      // Explicit catchUpMain clears it cleanly.
      const cleared = daemon.runtime.catchUpMain();
      expect(cleared.awaySinceAt).toBeUndefined();
      expect(cleared.awaySinceSeq).toBeUndefined();
      expect(cleared.lastActiveSeq).toBe(daemon.runtime.store.ledger.getLatestSeq());

      // Sending a real human message clears a stale awaySinceAt and updates lastActiveAt.
      const staleIso = "2026-12-28T14:52:00.000Z";
      daemon.runtime.store.ledger.saveMainAttention({
        ownerId: "main",
        awaitingItemIds: [],
        lastHumanAt: staleIso,
        lastActiveAt: staleIso,
        lastActiveSeq: 1,
        awaySinceAt: staleIso,
        awaySinceSeq: 1,
      });

      // Typing refreshes lastActiveAt even before the message is sent.
      daemon.runtime.reportClientActivity({
        clientId: "desktop",
        state: "typing",
        surface: "composer",
      });
      const whileTyping = daemon.runtime.store.ledger.getMainAttention("main");
      expect(Date.parse(whileTyping.lastActiveAt!)).toBeGreaterThan(Date.parse(staleIso));
      expect(whileTyping.awaySinceAt).toBe(staleIso);

      // Sending a human message updates lastHumanAt/lastActiveAt and clears stale awaySinceAt.
      const msg = daemon.runtime.appendMainHumanEntry("I am back", {});
      const afterMsg = daemon.runtime.store.ledger.getMainAttention("main");
      expect(afterMsg.awaySinceAt).toBeUndefined();
      expect(afterMsg.awaySinceSeq).toBeUndefined();
      expect(afterMsg.lastHumanAt).toBe(msg.createdAt);
      expect(Date.parse(afterMsg.lastActiveAt!)).toBeGreaterThanOrEqual(Date.parse(msg.createdAt));
    } finally {
      await daemon.close();
    }
  });
});
