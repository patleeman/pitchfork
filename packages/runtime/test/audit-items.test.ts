import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  TurnInput,
} from "@pitchfork/core";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildThreadHydrationContext,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-audit-items-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const MAIN_CLAIMS = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;

function makeControlledAdapter(
  id: string,
  opts: {
    readonly steerMode: "inject" | "queue";
    readonly onSendTurn: (
      seg: ActiveSegment,
      input: TurnInput,
      config: SegmentConfig,
    ) => AsyncIterable<CanonicalEvent>;
    readonly onSteerTurn?: (
      seg: ActiveSegment,
      input: SteerInput,
      config: SegmentConfig,
    ) => AsyncIterable<CanonicalEvent>;
    readonly onInterruptTurn?: (seg: ActiveSegment) => Promise<void>;
    readonly onStopSegment?: (seg: ActiveSegment) => Promise<void>;
  },
): ProviderAdapter & {
  readonly startedConfigs: SegmentConfig[];
  readonly steeredInputs: SteerInput[];
  readonly interrupted: ActiveSegment[];
  readonly stopped: ActiveSegment[];
} {
  const startedConfigs: SegmentConfig[] = [];
  const steeredInputs: SteerInput[] = [];
  const interrupted: ActiveSegment[] = [];
  const stopped: ActiveSegment[] = [];
  const configs = new Map<string, SegmentConfig>();
  let sessionCounter = 0;

  return {
    startedConfigs,
    steeredInputs,
    interrupted,
    stopped,
    id: () => id,
    capabilities: (): ProviderCapabilities => ({
      steerMode: opts.steerMode,
      supportsResume: true,
      supportsUsage: true,
      permissionModes: ["full"],
      reasoningLevels: ["low", "medium", "high"],
    }),
    health: async () => ({ status: "ready" }),
    listModels: async () => [],
    async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
      startedConfigs.push(config);
      configs.set(config.segmentId, config);
      return {
        segmentId: config.segmentId,
        ownerId: config.ownerId,
        provider: id,
        nativeSessionId: `${id}_sess_${++sessionCounter}`,
        restorable: true,
      };
    },
    async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
      configs.set(config.segmentId, config);
      return {
        segmentId: config.segmentId,
        ownerId: config.ownerId,
        provider: id,
        ...(segment.nativeSessionId !== undefined
          ? { nativeSessionId: segment.nativeSessionId }
          : {}),
        restorable: true,
      };
    },
    sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
      return opts.onSendTurn(segment, input, configs.get(segment.segmentId)!);
    },
    steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
      steeredInputs.push(input);
      if (opts.onSteerTurn) {
        return opts.onSteerTurn(segment, input, configs.get(segment.segmentId)!);
      }
      return (async function* () {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      })();
    },
    async resolveInteraction() {},
    async interruptTurn(segment: ActiveSegment): Promise<void> {
      interrupted.push(segment);
      await opts.onInterruptTurn?.(segment);
    },
    async stopSegment(segment: ActiveSegment): Promise<void> {
      stopped.push(segment);
      await opts.onStopSegment?.(segment);
    },
  };
}

describe("Item #1: non-blocking steerThread", () => {
  it("returns immediately while an in-flight inject turn is blocked, delivers steer, and still wakes parent on completion", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const workerGate = Promise.withResolvers<void>();
    const mainWakeups: string[] = [];

    const adapter = makeControlledAdapter("mock", {
      steerMode: "inject",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          mainWakeups.push(input.text);
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        await workerGate.promise;
        yield { kind: "text_delta", text: "finished after steer" };
        yield { kind: "turn_completed", status: "completed", finalText: "finished after steer" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Long running worker",
        goal: "Execute slow task",
        prompt: "Start working",
        role: "worker",
        wikiPaths: [],
      });

      // Wait until the worker's turn is actually in flight.
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(true),
      );

      const start = performance.now();
      const res = await runtime.steerThread(MAIN_CLAIMS, child.id, "Adjust approach", true);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(100);
      expect(res.steered).toBe(true);
      expect(res.queued).toBe(true);
      expect(res.mode).toBe("steer");
      expect(res.thread.id).toBe(child.id);
      expect(adapter.steeredInputs.map((s) => s.text)).toContain("Adjust approach");
      // Worker must NOT be prematurely finalized by the immediate inject ack stream.
      expect(store.ledger.getThread(child.id)?.status).toBe("active");

      // Release blocked worker turn and verify completion + parent wakeup.
      workerGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
      await vi.waitFor(() => expect(mainWakeups.some((m) => m.includes(child.id))).toBe(true));
    } finally {
      workerGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("returns immediately while an in-flight queue-mode steer turn is blocked and still wakes parent", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const firstTurnGate = Promise.withResolvers<void>();
    const steerTurnGate = Promise.withResolvers<void>();
    const mainWakeups: string[] = [];

    const adapter = makeControlledAdapter("mock-q", {
      steerMode: "queue",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          mainWakeups.push(input.text);
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        await firstTurnGate.promise;
        yield { kind: "turn_completed", status: "interrupted" };
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        await steerTurnGate.promise;
        yield { kind: "text_delta", text: "steered reply" };
        yield { kind: "turn_completed", status: "completed", finalText: "steered reply" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Queue worker",
        goal: "Run queued work",
        prompt: "Initial turn",
        role: "worker",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(true),
      );

      const start = performance.now();
      const res = await runtime.steerThread(MAIN_CLAIMS, child.id, "Pivot now", true);
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(100);
      expect(res.mode).toBe("queue");
      expect(res.steered).toBe(true);
      expect(res.queued).toBe(true);

      firstTurnGate.resolve();
      steerTurnGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
      await vi.waitFor(() => expect(mainWakeups.some((m) => m.includes(child.id))).toBe(true));
    } finally {
      firstTurnGate.resolve();
      steerTurnGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });
});

describe("Item #4: local Pi worker stall and context watchdog", () => {
  it("interrupts a local pi worker after consecutive output-limit truncations and wakes parent with diagnostic reason", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const mainWakeups: string[] = [];
    let workerTurnCount = 0;

    const adapter = makeControlledAdapter("pi", {
      steerMode: "inject",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          mainWakeups.push(input.text);
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        workerTurnCount += 1;
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "error", message: "Incomplete Pi turn (length)", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "pi",
        workerMaxConsecutiveTruncations: 2,
        wakeupDebounceMs: 10,
      }),
    });
    // Register a retry hook that would otherwise keep retrying forever.
    runtime.onHook(
      "turn.after_finish",
      (ctx) => {
        if (ctx.ownerId !== "main" && ctx.status === "failed") {
          return { action: "retry", delayMs: 5, reason: "test-retry" };
        }
        return undefined;
      },
      "test",
    );

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Local truncating worker",
        goal: "Test truncation watchdog",
        prompt: "Do work",
        role: "worker",
        wikiPaths: [],
      });

      await vi.waitFor(() => expect(store.ledger.getThread(child.id)?.status).toBe("failed"));
      expect(workerTurnCount).toBe(2);
      expect(adapter.interrupted.length).toBeGreaterThanOrEqual(1);
      const events = store.threadLogs.readEvents(child.logPath);
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "error",
          code: "worker_watchdog",
          message: expect.stringContaining("consecutive output-limit truncations"),
        }),
      );
      await vi.waitFor(() =>
        expect(
          mainWakeups.some((m) => m.includes("Watchdog interrupted stalled local worker")),
        ).toBe(true),
      );
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("interrupts on >= 80% context usage with zero commits/file changes, but allows progress after a write tool", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const mainWakeups: string[] = [];

    const adapter = makeControlledAdapter("pi", {
      steerMode: "inject",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          mainWakeups.push(input.text);
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text.includes("make-progress")) {
          yield { kind: "tool_call", callId: "tc_1", tool: "write", input: { path: "a.ts" } };
          yield {
            kind: "tool_result",
            callId: "tc_1",
            tool: "write",
            ok: true,
            summary: "wrote a.ts",
          };
        }
        yield { kind: "context_window", usedTokens: 85_000, maxTokens: 100_000 };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "pi",
        workerContextStallRatio: 0.8,
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const stalled = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Stalled context worker",
        goal: "Burn context without writes",
        prompt: "no-progress",
        role: "worker",
        wikiPaths: [],
      });
      await vi.waitFor(() => expect(store.ledger.getThread(stalled.id)?.status).toBe("failed"));
      expect(store.threadLogs.readEvents(stalled.logPath)).toContainEqual(
        expect.objectContaining({
          kind: "error",
          code: "worker_watchdog",
          message: expect.stringContaining("context usage at 85%"),
        }),
      );
      await vi.waitFor(() =>
        expect(mainWakeups.some((m) => m.includes("context usage at 85%"))).toBe(true),
      );

      const healthy = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Healthy worker",
        goal: "Write files and finish",
        prompt: "make-progress",
        role: "worker",
        wikiPaths: [],
      });
      const [healthyRes] = await runtime.waitForThreads([healthy.id], 2_000);
      expect(healthyRes?.status).toBe("ready_to_land");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("interrupts a hung local pi worker when wall-clock stall timeout expires with zero progress", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const mainWakeups: string[] = [];

    const adapter = makeControlledAdapter("pi", {
      steerMode: "inject",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          mainWakeups.push(input.text);
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        await new Promise(() => {});
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "pi",
        workerStallTimeoutMs: 60,
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Hung local worker",
        goal: "Hang forever",
        prompt: "Never finish",
        role: "worker",
        wikiPaths: [],
      });
      await vi.waitFor(() => expect(store.ledger.getThread(child.id)?.status).toBe("failed"));
      expect(adapter.interrupted.length).toBeGreaterThanOrEqual(1);
      expect(store.threadLogs.readEvents(child.logPath)).toContainEqual(
        expect.objectContaining({
          kind: "error",
          code: "worker_watchdog",
          message: expect.stringContaining("no forward progress"),
        }),
      );
      await vi.waitFor(() =>
        expect(
          mainWakeups.some((m) => m.includes("Watchdog interrupted stalled local worker")),
        ).toBe(true),
      );
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});

describe("Item #5: launch hydration deduplication", () => {
  it("excludes the launch trigger prompt from <recent_history> on fresh forkThread launches", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const adapter = makeControlledAdapter("mock", {
      steerMode: "inject",
      async *onSendTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      },
    });
    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const uniquePrompt = "UNIQUE_LAUNCH_PROMPT_PAYLOAD_1234567890";
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Fresh worker",
        goal: "Verify deduped hydration",
        prompt: uniquePrompt,
        role: "worker",
        wikiPaths: [],
      });
      await runtime.waitForThreads([child.id], 2_000);

      const startedConfig = adapter.startedConfigs.find((c) => c.ownerId === child.id)!;
      expect(startedConfig.hydrationInput?.recentEntriesText).toBe("");
      expect(
        (startedConfig.hydrationInput as { isNewThread?: boolean } | undefined)?.isNewThread,
      ).toBe(true);
      expect(startedConfig.hydrationInput?.recentEntriesText).not.toContain(uniquePrompt);

      // Direct helper check: excludeTriggerSeq and excludeTrailingPrompt preserve earlier history.
      store.threadLogs.appendEvent(child.logPath, {
        kind: "message",
        actor: "supervisor",
        text: "SECOND_TRIGGER_PROMPT",
      });
      const events = store.threadLogs.readEvents(child.logPath);
      const lastSeq = events[events.length - 1]!.seq;
      const bySeq = buildThreadHydrationContext(
        store.ledger,
        store.threadLogs,
        child,
        undefined,
        undefined,
        { excludeTriggerSeq: lastSeq },
      );
      expect(bySeq.recentEntriesText).toContain(uniquePrompt);
      expect(bySeq.recentEntriesText).not.toContain("SECOND_TRIGGER_PROMPT");

      const byPrompt = buildThreadHydrationContext(
        store.ledger,
        store.threadLogs,
        child,
        undefined,
        undefined,
        { excludeTrailingPrompt: "SECOND_TRIGGER_PROMPT" },
      );
      expect(byPrompt.recentEntriesText).toContain(uniquePrompt);
      expect(byPrompt.recentEntriesText).not.toContain("SECOND_TRIGGER_PROMPT");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});
