import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { runFrameProviderHost } from "@pitchfork/providers";
import { ProviderRegistry } from "@pitchfork/runtime";
import {
  createHttpPitchforkClient,
  createWebSocketFrameTransport,
  discoverRunningDaemon,
  ensureDaemonRunning,
  loadDaemonConfig,
  startPitchforkDaemon,
  stopDaemon,
} from "@pitchfork/cli";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-daemon-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeEchoAdapter(id: string): ProviderAdapter {
  let n = 0;
  return {
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: "inject",
      supportsResume: true,
      supportsUsage: false,
      permissionModes: ["ask", "auto"],
      reasoningLevels: ["low", "high"],
    }),
    health: async (): Promise<HealthStatus> => ({ status: "ready", version: "test-1.0" }),
    listModels: async (): Promise<readonly ModelInfo[]> => [
      { id: `${id}-m1`, label: `${id} M1`, isDefault: true },
    ],
    startSegment: async (config: SegmentConfig): Promise<ActiveSegment> => ({
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: id,
      nativeSessionId: `${id}_s${++n}`,
      restorable: true,
    }),
    resumeSegment: async (seg: SegmentRecord): Promise<ActiveSegment> => ({
      segmentId: seg.id,
      ownerId: seg.ownerId,
      provider: id,
      ...(seg.nativeSessionId !== undefined ? { nativeSessionId: seg.nativeSessionId } : {}),
      restorable: true,
    }),
    sendTurn: async function* (
      _seg: ActiveSegment,
      input: TurnInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: `[${id}] ${input.text}` };
      yield { kind: "turn_completed", status: "completed", finalText: `[${id}] ${input.text}` };
    },
    steerTurn: async function* (
      _seg: ActiveSegment,
      input: SteerInput,
    ): AsyncIterable<CanonicalEvent> {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed" };
    },
    resolveInteraction: async () => {},
    stopSegment: async (_seg: ActiveSegment, _intent: StopIntent) => {},
  };
}

describe("fkd HTTP/WS/MCP server and WebSocket FrameTransport bridge", () => {
  it("lands a branch over HTTP and updates its topic without starting main or adding Inbox items", async () => {
    const providers = new ProviderRegistry();
    providers.register(makeEchoAdapter("local-pi"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: makeTempDir(),
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "local-pi",
      }),
      providers,
    });
    const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl });
    try {
      const side = await client.forkThread!({ interactive: true });
      await client.mcpCallTool!("topics_upsert", {
        title: "Release",
        status: "parked",
        summary: "Draft",
        thread_ids: [side.id],
      });
      const summary = "Ship on Friday";
      await expect(client.closeInteractiveThread!(side.id, summary)).resolves.toMatchObject({
        status: "landed",
        wakeTier: "silent",
        landSummary: summary,
      });
      const ledger = daemon.runtime.store.ledger;
      expect(ledger.readTail(1, ["thread_land"])).toMatchObject([{ threadId: side.id, summary }]);
      expect(await client.mcpCallTool!("topics_list")).toMatchObject({
        topics: [{ title: "Release", status: "parked", summary }],
      });
      expect(ledger.getActiveSegment("main")).toBeNull();
      expect(ledger.listInboxItems()).toEqual([]);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("enforces bearer auth, serves headless REST + MCP, streams live WS events, and runs remote providers over /hosts/ws", async () => {
    const dir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(makeEchoAdapter("local-pi"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "secret-test-token",
        defaultProvider: "local-pi",
      }),
      providers,
    });

    try {
      // 1. Health endpoint is open; API endpoints reject missing/wrong bearer token.
      const healthRes = await fetch(`${daemon.baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const unauthRes = await fetch(`${daemon.baseUrl}/api/v1/status`);
      expect(unauthRes.status).toBe(401);

      const authHeader = {
        Authorization: "Bearer secret-test-token",
        "Content-Type": "application/json",
      };

      const fork = await fetch(`${daemon.baseUrl}/api/v1/threads/fork`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ interactive: true }),
      });
      expect(fork.status).toBe(200);
      expect(await fork.json()).toMatchObject({
        thread: {
          interactive: true,
          origin: "interactive",
          wakeTier: "silent",
          status: "waiting_human",
        },
      });

      // 2. Connect a live UI WebSocket client and verify real-time event streaming.
      const wsEvents: Record<string, unknown>[] = [];
      const uiWs = new WebSocket(`ws://127.0.0.1:${daemon.port}/api/ws?token=secret-test-token`);
      await new Promise<void>((resolve, reject) => {
        uiWs.once("open", () => resolve());
        uiWs.once("error", reject);
      });
      uiWs.on("message", (raw) =>
        wsEvents.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>),
      );

      // 3. Send a message on `main` via REST API.
      const msgRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ text: "hello pitchfork daemon" }),
      });
      expect(msgRes.status).toBe(200);
      const msgJson = (await msgRes.json()) as { entry: { text: string } };
      expect(msgJson.entry.text).toBe("[local-pi] hello pitchfork daemon");

      await new Promise((r) => setTimeout(r, 40));
      expect(wsEvents.some((e) => e["type"] === "text_delta")).toBe(true);
      expect(wsEvents.some((e) => e["type"] === "ledger_entry")).toBe(true);

      // 4. Connect a simulated remote `Builder` provider over `/hosts/ws` using the shared `FrameTransport`!
      const hostWs = new WebSocket(
        `ws://127.0.0.1:${daemon.port}/hosts/ws?host=builder&provider=codex`,
        { headers: { Authorization: "Bearer secret-test-token" } },
      );
      await new Promise<void>((resolve, reject) => {
        hostWs.once("open", () => resolve());
        hostWs.once("error", reject);
      });
      const hostTransport = createWebSocketFrameTransport(hostWs);
      runFrameProviderHost(makeEchoAdapter("builder-remote-codex"), hostTransport);

      await new Promise((r) => setTimeout(r, 30));

      // Switch `main` to the WebSocket-connected remote provider `builder:codex` and run a real turn!
      const switchRes = await fetch(`${daemon.baseUrl}/api/v1/main/switch`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ provider: "builder:codex" }),
      });
      expect(switchRes.status).toBe(200);

      const remoteMsgRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers: authHeader,
        body: JSON.stringify({ text: "build xcode target" }),
      });
      expect(remoteMsgRes.status).toBe(200);
      const remoteJson = (await remoteMsgRes.json()) as {
        entry: { text: string; provider: string };
      };
      expect(remoteJson.entry.provider).toBe("builder:codex");
      expect(remoteJson.entry.text).toBe("[builder-remote-codex] build xcode target");

      // 5. Verify `/mcp` JSON-RPC endpoint rejects unauthorized tokens and accepts issued thread tokens.
      const badMcp = await fetch(`${daemon.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer invalid" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(badMcp.status).toBe(401);

      const validToken = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const goodMcp = await fetch(`${daemon.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${validToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "wiki_tree", arguments: {} },
        }),
      });
      expect(goodMcp.status).toBe(200);
      const mcpJson = (await goodMcp.json()) as {
        result: { structuredContent: { entries: unknown[] } };
      };
      expect(mcpJson.result.structuredContent.entries).toHaveLength(7);

      uiWs.close();
      hostWs.close();
    } finally {
      await daemon.close();
    }
  });

  it("keeps an async turn running on fkd when Client 1 detaches and hydrates live activeTurns when Client 2 attaches mid-turn", async () => {
    const dir = makeTempDir();
    let releaseSecondHalf!: () => void;
    const secondHalfGate = new Promise<void>((resolve) => {
      releaseSecondHalf = resolve;
    });

    const slowAdapter: ProviderAdapter = {
      ...makeEchoAdapter("slow-agent"),
      sendTurn: async function* (
        _seg: ActiveSegment,
        input: TurnInput,
      ): AsyncIterable<CanonicalEvent> {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "tool_call", callId: "tc_bg_1", tool: "shell", input: { cmd: "pnpm build" } };
        yield { kind: "text_delta", text: "Part 1: compiling... " };
        await secondHalfGate;
        yield {
          kind: "tool_result",
          callId: "tc_bg_1",
          tool: "shell",
          ok: true,
          summary: "build ok",
          output: "ok",
        };
        yield { kind: "text_delta", text: "Part 2: finished independently." };
        yield {
          kind: "turn_completed",
          status: "completed",
          finalText: "Part 1: compiling... Part 2: finished independently.",
        };
      },
    };

    const providers = new ProviderRegistry();
    providers.register(slowAdapter);

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "slow-agent",
      }),
      providers,
      enableUnixSocket: true,
    });

    try {
      expect(daemon.socketPath).toBeDefined();
      if (process.platform !== "win32" && daemon.socketPath) {
        const mode = fs.statSync(daemon.socketPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // Client 1 connects over the Unix domain socket, starts an async turn, and detaches mid-turn.
      const client1 = createHttpPitchforkClient(
        daemon.socketPath ? { socketPath: daemon.socketPath } : { baseUrl: daemon.baseUrl },
      );
      const accepted = await client1.sendMain("build in background", { async: true });
      expect(accepted.accepted).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      await client1.close();

      // Client 2 attaches over the Unix domain socket (HTTP + ws+unix://) while the turn is STILL running on fkd.
      const client2 = createHttpPitchforkClient(
        daemon.socketPath ? { socketPath: daemon.socketPath } : { baseUrl: daemon.baseUrl },
      );
      const liveEvents: string[] = [];
      let finishedResolve!: () => void;
      const finishedPromise = new Promise<void>((resolve) => {
        finishedResolve = resolve;
      });
      client2.subscribe((ev) => {
        liveEvents.push(ev.type);
        if (ev.type === "turn_finished") finishedResolve();
      });

      const statusMidTurn = await client2.status();
      expect(statusMidTurn.activeTurns).toHaveLength(1);
      expect(statusMidTurn.activeTurns?.[0]?.ownerId).toBe("main");
      expect(statusMidTurn.activeTurns?.[0]?.streamingText).toContain("Part 1: compiling...");
      expect(statusMidTurn.activeTurns?.[0]?.tools[0]?.tool).toBe("shell");
      expect(statusMidTurn.activeTurns?.[0]?.tools[0]?.status).toBe("pending");

      // Wait briefly for client2's WS open, then let the background turn complete!
      await new Promise((r) => setTimeout(r, 40));
      releaseSecondHalf();
      await finishedPromise;

      expect(liveEvents).toContain("text_delta");
      expect(liveEvents).toContain("turn_finished");

      const statusAfter = await client2.status();
      expect(statusAfter.activeTurns).toHaveLength(0);
      const ledger = await client2.readLedger({ limit: 10 });
      expect(
        ledger.entries.some(
          (e) =>
            e.kind === "message" &&
            e.role === "assistant" &&
            e.text.includes("Part 2: finished independently."),
        ),
      ).toBe(true);

      await client2.close();
    } finally {
      await daemon.close();
    }
  });

  it("auto-starts detached fkd via ensureDaemonRunning, reuses the same PID, blocks duplicate daemons, and stops cleanly", async () => {
    const dir = makeTempDir();
    try {
      const first = await ensureDaemonRunning({ dataDir: dir });
      expect(first.startedByCall).toBe(true);
      expect(first.health.ok).toBe(true);
      expect(first.record.pid).toBeGreaterThan(0);
      if (process.platform !== "win32") {
        expect(first.record.socketPath).toBeDefined();
        expect(fs.existsSync(first.record.socketPath!)).toBe(true);
      }

      // Second call discovers and reuses the exact same background daemon.
      const second = await ensureDaemonRunning({ dataDir: dir });
      expect(second.startedByCall).toBe(false);
      expect(second.record.pid).toBe(first.record.pid);
      expect(second.record.url).toBe(first.record.url);

      // Starting another registered daemon on the same dataDir is rejected.
      await expect(
        startPitchforkDaemon({
          config: loadDaemonConfig({ dataDir: dir, host: "127.0.0.1", port: 0 }),
          registerDiscovery: true,
        }),
      ).rejects.toThrow("already running");

      const stopped = await stopDaemon(dir);
      expect(stopped.stopped).toBe(true);
      expect(stopped.pid).toBe(first.record.pid);
      expect(await discoverRunningDaemon(dir)).toBeNull();
    } finally {
      await stopDaemon(dir);
    }
  });

  it("emits live context_window updates and hydrates persisted usage on /api/v1/status and /api/v1/snapshot across reconnects and restarts", async () => {
    const dir = makeTempDir();

    const makeUsageProvider = () => {
      let turn = 0;
      const adapter: ProviderAdapter = {
        id: () => "antigravity",
        capabilities: () => ({
          steerMode: "queue",
          supportsResume: true,
          supportsUsage: true,
          permissionModes: ["ask", "auto", "full"],
          reasoningLevels: ["low", "medium", "high"],
        }),
        health: async () => ({ status: "ready" }),
        listModels: async () => [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon" }],
        startSegment: async (cfg) => ({
          segmentId: cfg.segmentId,
          ownerId: cfg.ownerId,
          provider: "antigravity",
          nativeSessionId: "agy_conv_persist_1",
          restorable: true,
        }),
        resumeSegment: async (seg) => ({
          segmentId: seg.id,
          ownerId: seg.ownerId,
          provider: "antigravity",
          ...(seg.nativeSessionId !== undefined ? { nativeSessionId: seg.nativeSessionId } : {}),
          restorable: true,
        }),
        sendTurn: (_seg, input) => ({
          async *[Symbol.asyncIterator]() {
            turn += 1;
            yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
            yield {
              kind: "session_bound",
              nativeSessionId: "agy_conv_persist_1",
              restorable: true,
            };
            yield { kind: "text_delta", text: `reply-${turn}` };
            yield {
              kind: "usage",
              total: {
                inputTokens: 24_569,
                outputTokens: 229,
                cachedInputTokens: 45_831,
                reasoningTokens: 165,
              },
              last: {
                inputTokens: 2_711,
                outputTokens: 34,
                cachedInputTokens: 15_564,
                reasoningTokens: 31,
                contextTokens: 18_275,
              },
            };
            yield { kind: "turn_completed", status: "completed", finalText: `reply-${turn}` };
          },
        }),
        steerTurn: (_seg, input) => ({
          async *[Symbol.asyncIterator]() {
            yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
            yield { kind: "turn_completed", status: "completed", finalText: "steered" };
          },
        }),
        resolveInteraction: async () => {},
        stopSegment: async () => {},
      };
      const providers = new ProviderRegistry();
      providers.register(adapter);
      return providers;
    };

    // Daemon 1: run a turn and verify live WS events + immediate snapshot/status hydration.
    const daemon1 = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "antigravity",
      }),
      providers: makeUsageProvider(),
      enableUnixSocket: false,
    });

    let activeSegId: string | undefined;
    try {
      const client1 = createHttpPitchforkClient({ baseUrl: daemon1.baseUrl });
      const liveContextEvents: Array<{
        ownerId: string;
        usedTokens: number;
        maxTokens?: number;
      }> = [];
      client1.subscribe((ev) => {
        if (ev.type === "context_window") {
          liveContextEvents.push({
            ownerId: ev.ownerId,
            usedTokens: ev.usedTokens,
            ...(ev.maxTokens !== undefined ? { maxTokens: ev.maxTokens } : {}),
          });
        }
      });
      await new Promise((r) => setTimeout(r, 40));

      await client1.sendMain("hello antigravity");
      await new Promise((r) => setTimeout(r, 40));

      expect(liveContextEvents).toContainEqual({
        ownerId: "main",
        usedTokens: 18_275,
      });
      expect(liveContextEvents.some((ev) => ev.maxTokens === 0)).toBe(false);

      // Fresh client connects and hydrates immediately from /api/v1/status and /api/v1/snapshot.
      const status = await client1.status();
      activeSegId = status.activeMainSegment?.id;
      expect(activeSegId).toBeDefined();
      expect(status.contextUsage).toContainEqual({
        ownerId: "main",
        segmentId: activeSegId,
        contextTokens: 18_275,
      });
      expect(status.usage?.["main"]).toMatchObject({
        segmentId: activeSegId,
        contextTokens: 18_275,
        inputTokens: 24_569,
        outputTokens: 229,
        cachedInputTokens: 45_831,
        reasoningTokens: 165,
      });
      expect(typeof status.usage?.["main"]?.updatedAt).toBe("string");

      const snap = await client1.snapshot!({ ledgerLimit: 20 });
      expect(snap.status.contextUsage).toContainEqual({
        ownerId: "main",
        segmentId: activeSegId,
        contextTokens: 18_275,
      });
      expect(snap.usage?.["main"]).toMatchObject({
        segmentId: activeSegId,
        contextTokens: 18_275,
        inputTokens: 24_569,
        outputTokens: 229,
        cachedInputTokens: 45_831,
        reasoningTokens: 165,
      });

      await client1.close();
    } finally {
      await daemon1.close();
    }

    // Daemon 2: restart on the SAME dataDir; before any new turn runs, snapshot/status must hydrate usage!
    const daemon2 = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "antigravity",
      }),
      providers: makeUsageProvider(),
      enableUnixSocket: false,
    });

    try {
      const client2 = createHttpPitchforkClient({ baseUrl: daemon2.baseUrl });
      const hydratedStatus = await client2.status();
      expect(hydratedStatus.contextUsage).toContainEqual({
        ownerId: "main",
        segmentId: activeSegId,
        contextTokens: 18_275,
      });
      expect(hydratedStatus.usage?.["main"]).toMatchObject({
        segmentId: activeSegId,
        contextTokens: 18_275,
        inputTokens: 24_569,
        outputTokens: 229,
        cachedInputTokens: 45_831,
        reasoningTokens: 165,
      });

      const hydratedSnap = await client2.snapshot!({ ledgerLimit: 20 });
      expect(hydratedSnap.usage?.["main"]?.contextTokens).toBe(18_275);
      expect(hydratedSnap.status.contextUsage?.[0]?.contextTokens).toBe(18_275);

      // Resetting main (/new) clears persisted usage cleanly.
      await client2.resetMain();
      const afterReset = await client2.status();
      expect(afterReset.contextUsage).toEqual([]);
      expect(afterReset.usage).toEqual({});

      await client2.close();
    } finally {
      await daemon2.close();
    }
  });
});
