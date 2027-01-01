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
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { describe, expect, it, vi } from "vitest";
import { parseOptionalTurnIds } from "../src/routes/context.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

class BlockingMainAdapter implements ProviderAdapter {
  #counter = 0;
  constructor(private readonly onTurn: (input: TurnInput) => AsyncIterable<CanonicalEvent>) {}

  id(): string {
    return "mock";
  }

  capabilities(): ProviderCapabilities {
    return {
      supportsResume: true,
      supportsNativeCompaction: false,
      supportsModelSwitch: true,
      supportsSteer: false,
      supportsApprovals: false,
      supportsReasoningLevels: false,
      supportsTranscriptRead: false,
    };
  }

  async health() {
    return { status: "ok" as const };
  }

  async listModels() {
    return [];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      providerId: "mock",
      nativeSessionId: `seg_${++this.#counter}`,
    };
  }

  async resumeSegment(_record: unknown, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(_active: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    yield* this.onTurn(input);
  }

  async resolveInteraction(): Promise<void> {}

  async stopSegment(): Promise<void> {}
}

describe("POST /api/v1/main/message concurrent fork-and-merge", () => {
  it("returns concurrent_forked by default while Main is busy and honors explicit mode: 'queue'", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-concurrent-http-"));
    const apiToken = "concurrent-secret";
    const primaryStarted = deferred();
    const releasePrimary = deferred();

    const providers = new ProviderRegistry();
    providers.register(
      new BlockingMainAdapter(async function* (input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text.includes("block primary")) {
          primaryStarted.resolve();
          await releasePrimary.promise;
          yield { kind: "turn_completed", status: "completed", finalText: "Primary done." };
          return;
        }
        yield { kind: "text_delta", text: "Immediate reply" };
        yield { kind: "turn_completed", status: "completed", finalText: "Immediate reply" };
      }),
    );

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
    const headers = {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    };

    try {
      // Kick off a blocking Primary Main turn.
      const primaryRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "block primary", async: true }),
      });
      expect(primaryRes.status).toBe(202);
      await primaryStarted.promise;

      // Async send while busy defaults to concurrent_forked immediately.
      const asyncForkRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "quick async question", async: true }),
      });
      expect(asyncForkRes.status).toBe(202);
      const asyncForkBody = (await asyncForkRes.json()) as Record<string, unknown>;
      expect(asyncForkBody["action"]).toBe("concurrent_forked");
      expect(asyncForkBody["concurrentForked"]).toBe(true);
      expect(typeof asyncForkBody["turnId"]).toBe("string");
      expect(asyncForkBody["entry"]).toBeTruthy();

      // Sync send while busy returns 200 concurrent_forked with reply entry + userEntry.
      const syncForkRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "quick sync question" }),
      });
      expect(syncForkRes.status).toBe(200);
      const syncForkBody = (await syncForkRes.json()) as {
        action: string;
        concurrentForked: boolean;
        turnId: string;
        entry: { text: string };
        userEntry: { text: string };
      };
      expect(syncForkBody.action).toBe("concurrent_forked");
      expect(syncForkBody.concurrentForked).toBe(true);
      expect(syncForkBody.entry.text).toBe("Immediate reply");
      expect(syncForkBody.userEntry.text).toBe("quick sync question");
      expect(syncForkBody.turnId).not.toBe(asyncForkBody["turnId"]);

      // Explicit mode: "queue" still enqueues cleanly.
      const queuedRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "save for later", mode: "queue" }),
      });
      expect(queuedRes.status).toBe(202);
      const queuedBody = (await queuedRes.json()) as {
        action: string;
        queued: boolean;
        item: { text: string };
      };
      expect(queuedBody.action).toBe("queued");
      expect(queuedBody.queued).toBe(true);
      expect(queuedBody.item.text).toBe("save for later");

      // Malformed turnIds payloads return HTTP 400 and never trigger an unscoped interrupt-all.
      for (const badPayload of [
        { turnIds: null },
        { turnIds: "A" },
        { turnIds: [123] },
        { turnIds: [""] },
        { turnIds: ["   "] },
      ]) {
        const badRes = await fetch(`${daemon.baseUrl}/api/v1/main/interrupt`, {
          method: "POST",
          headers,
          body: JSON.stringify(badPayload),
        });
        expect(badRes.status).toBe(400);
        const healthStillBusy = (await (
          await fetch(`${daemon.baseUrl}/health`, { headers })
        ).json()) as {
          activeTurns: number;
        };
        expect(healthStillBusy.activeTurns).toBeGreaterThan(0);
      }

      releasePrimary.resolve();
      await vi.waitFor(async () => {
        const health = (await (await fetch(`${daemon.baseUrl}/health`, { headers })).json()) as {
          activeTurns: number;
        };
        expect(health.activeTurns).toBe(0);
      });
    } finally {
      releasePrimary.resolve();
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("validates turnIds strictly in parseOptionalTurnIds (shared by HTTP and RPC)", () => {
    expect(parseOptionalTurnIds({})).toBeUndefined();
    expect(parseOptionalTurnIds({ turnIds: undefined })).toBeUndefined();
    expect(parseOptionalTurnIds({ turnIds: [] })).toEqual([]);
    expect(parseOptionalTurnIds({ turnIds: ["turn_a", " turn_b "] })).toEqual(["turn_a", "turn_b"]);

    for (const invalid of [
      { turnIds: null },
      { turnIds: "A" },
      { turnIds: [123] },
      { turnIds: [""] },
      { turnIds: ["   "] },
      { turnIds: ["ok", 42] },
    ]) {
      expect(() => parseOptionalTurnIds(invalid)).toThrow(/turnIds/);
    }
  });
});
