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

  it("serializes queue-mode steer finalization behind #threadTurnChains even when steer completes before the interrupted turn", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const firstTurnGate = Promise.withResolvers<void>();
    const steerDone = Promise.withResolvers<void>();

    const adapter = makeControlledAdapter("mock-q-order", {
      steerMode: "queue",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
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
        yield { kind: "text_delta", text: "steered early" };
        yield { kind: "turn_completed", status: "completed", finalText: "steered early" };
        steerDone.resolve();
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q-order",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Queue race worker",
        goal: "Serialize finalization",
        prompt: "Initial turn",
        role: "worker",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(true),
      );

      await runtime.steerThread(MAIN_CLAIMS, child.id, "Finish early", true);
      await steerDone.promise;
      // Give the steer background task a tick to queue its finalization behind turn 1.
      await new Promise((r) => setTimeout(r, 30));
      // Turn 1 is still holding #threadTurnChains, so status must remain active.
      expect(store.ledger.getThread(child.id)?.status).toBe("active");

      firstTurnGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
    } finally {
      firstTurnGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("moves an interrupted supervisor to waiting_children when its steered follow-up completes with unsealed children", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const supTurnGate = Promise.withResolvers<void>();
    const workerGate = Promise.withResolvers<void>();
    const supWakeups: string[] = [];

    const adapter = makeControlledAdapter("mock-q-sup", {
      steerMode: "queue",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        const thr = store.ledger.getThread(seg.ownerId as never);
        if (thr?.role === "worker") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await workerGate.promise;
          yield { kind: "turn_completed", status: "completed", finalText: "worker done" };
          return;
        }
        if (input.text.includes("sup-initial")) {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await supTurnGate.promise;
          yield { kind: "turn_completed", status: "interrupted" };
          return;
        }
        supWakeups.push(input.text);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "sup handled wakeup" };
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "sup steered" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q-sup",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const sup = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Sup",
        goal: "Coordinate child",
        prompt: "sup-initial",
        role: "supervisor",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === sup.id)).toBe(true),
      );

      const supClaims = {
        ownerId: sup.id,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const child = await runtime.forkThread(supClaims, {
        title: "Child worker",
        goal: "Do work",
        prompt: "work",
        role: "worker",
        wikiPaths: [],
      });

      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Adjust plan", true);
      supTurnGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(sup.id)?.status).toBe("waiting_children"),
      );

      // Releasing the child must wake the supervisor cleanly without deadlocking #threadTurnChains.
      workerGate.resolve();
      await vi.waitFor(() => expect(supWakeups.some((m) => m.includes(child.id))).toBe(true));
    } finally {
      supTurnGate.resolve();
      workerGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("holds #threadTurnChains and live.inFlight across a live queue-mode steer so child wakeups wait instead of superseding it", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const supTurnGate = Promise.withResolvers<void>();
    const steerStarted = Promise.withResolvers<void>();
    const steerGate = Promise.withResolvers<void>();
    const workerGate = Promise.withResolvers<void>();
    const timeline: string[] = [];

    const adapter = makeControlledAdapter("mock-q-wake-race", {
      steerMode: "queue",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        const thr = store.ledger.getThread(seg.ownerId as never);
        if (thr?.role === "worker") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await workerGate.promise;
          yield { kind: "turn_completed", status: "completed", finalText: "worker done" };
          return;
        }
        if (input.text.includes("sup-initial")) {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await supTurnGate.promise;
          timeline.push("sup-initial-interrupted");
          yield { kind: "turn_completed", status: "interrupted" };
          return;
        }
        timeline.push("wakeup-started");
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "wakeup handled" };
        timeline.push("wakeup-completed");
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        timeline.push("steer-started");
        steerStarted.resolve();
        await steerGate.promise;
        timeline.push("steer-completed");
        yield { kind: "text_delta", text: "steer finished cleanly" };
        yield { kind: "turn_completed", status: "completed", finalText: "steer finished cleanly" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q-wake-race",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const sup = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Sup race",
        goal: "Protect live steer from wakeup",
        prompt: "sup-initial",
        role: "supervisor",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === sup.id)).toBe(true),
      );

      const supClaims = {
        ownerId: sup.id,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const child = await runtime.forkThread(supClaims, {
        title: "Child worker",
        goal: "Finish mid-steer",
        prompt: "work",
        role: "worker",
        wikiPaths: [],
      });

      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Live steer", true);
      await steerStarted.promise;

      // Original turn exits interrupted while replacement steer is still open.
      supTurnGate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("sup-initial-interrupted"));
      // Supervisor must remain active (never flip to interrupted while steer is live).
      expect(store.ledger.getThread(sup.id)?.status).toBe("active");

      // Release the child WHILE the replacement steer is still streaming open.
      workerGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
      await new Promise((r) => setTimeout(r, 60));

      // Wakeup turn must NOT have started or superseded the live steer.
      expect(timeline).not.toContain("wakeup-started");
      expect(store.ledger.getThread(sup.id)?.status).toBe("active");

      // Once the replacement steer finishes, the queued wakeup turn runs next.
      steerGate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("wakeup-completed"));
      expect(timeline.indexOf("steer-completed")).toBeLessThan(timeline.indexOf("wakeup-started"));
      expect(store.ledger.getThread(sup.id)?.status).toBe("waiting_children");
    } finally {
      supTurnGate.resolve();
      steerGate.resolve();
      workerGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("extends the single steer barrier across overlapping steers so a queued wakeup waits for steer #2", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const supTurnGate = Promise.withResolvers<void>();
    const steer1Started = Promise.withResolvers<void>();
    const steer1Gate = Promise.withResolvers<void>();
    const steer2Started = Promise.withResolvers<void>();
    const steer2Gate = Promise.withResolvers<void>();
    const workerGate = Promise.withResolvers<void>();
    const timeline: string[] = [];

    const adapter = makeControlledAdapter("mock-q-overlap", {
      steerMode: "queue",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        const thr = store.ledger.getThread(seg.ownerId as never);
        if (thr?.role === "worker") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await workerGate.promise;
          yield { kind: "turn_completed", status: "completed", finalText: "worker done" };
          return;
        }
        if (input.text.includes("sup-initial")) {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await supTurnGate.promise;
          timeline.push("sup-initial-interrupted");
          yield { kind: "turn_completed", status: "interrupted" };
          return;
        }
        timeline.push("wakeup-started");
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "wakeup handled" };
        timeline.push("wakeup-completed");
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "Steer 1") {
          timeline.push("steer-1-started");
          steer1Started.resolve();
          await steer1Gate.promise;
          timeline.push("steer-1-interrupted");
          yield { kind: "turn_completed", status: "interrupted" };
          return;
        }
        timeline.push("steer-2-started");
        steer2Started.resolve();
        await steer2Gate.promise;
        timeline.push("steer-2-completed");
        yield { kind: "text_delta", text: "steer 2 done" };
        yield { kind: "turn_completed", status: "completed", finalText: "steer 2 done" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q-overlap",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const sup = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Sup overlap",
        goal: "Protect overlapping steers from queued wakeup",
        prompt: "sup-initial",
        role: "supervisor",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === sup.id)).toBe(true),
      );

      const supClaims = {
        ownerId: sup.id,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const child = await runtime.forkThread(supClaims, {
        title: "Child worker",
        goal: "Trigger wakeup between overlapping steers",
        prompt: "work",
        role: "worker",
        wikiPaths: [],
      });

      // 1. Steer #1 opens and original turn unwinds.
      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Steer 1", true);
      await steer1Started.promise;
      supTurnGate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("sup-initial-interrupted"));

      // 2. Child finishes while steer #1 is open, queueing supervisor wakeup behind the barrier.
      workerGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
      await new Promise((r) => setTimeout(r, 30));

      // 3. Steer #2 arrives while steer #1 is still open; it must extend the existing barrier.
      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Steer 2", true);
      await steer2Started.promise;

      // 4. Steer #1 finishes; wakeup MUST still wait for steer #2.
      steer1Gate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("steer-1-interrupted"));
      await new Promise((r) => setTimeout(r, 60));

      expect(timeline).not.toContain("wakeup-started");
      expect(store.ledger.getThread(sup.id)?.status).toBe("active");

      // 5. Steer #2 completes; only now may the queued wakeup turn run.
      steer2Gate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("wakeup-completed"));
      expect(timeline.indexOf("steer-2-completed")).toBeLessThan(
        timeline.indexOf("wakeup-started"),
      );
      expect(store.ledger.getThread(sup.id)?.status).toBe("waiting_children");
    } finally {
      supTurnGate.resolve();
      steer1Gate.resolve();
      steer2Gate.resolve();
      workerGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("re-arms the attached steer barrier when steer #3 starts after activeSteerTurns hits 0 while the original turn is still open", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const supTurnGate = Promise.withResolvers<void>();
    const steer1Started = Promise.withResolvers<void>();
    const steer1Gate = Promise.withResolvers<void>();
    const steer2Started = Promise.withResolvers<void>();
    const steer2Gate = Promise.withResolvers<void>();
    const steer3Started = Promise.withResolvers<void>();
    const steer3Gate = Promise.withResolvers<void>();
    const workerGate = Promise.withResolvers<void>();
    const timeline: string[] = [];

    const adapter = makeControlledAdapter("mock-q-handoff", {
      steerMode: "queue",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        const thr = store.ledger.getThread(seg.ownerId as never);
        if (thr?.role === "worker") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await workerGate.promise;
          yield { kind: "turn_completed", status: "completed", finalText: "worker done" };
          return;
        }
        if (input.text.includes("sup-initial")) {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          await supTurnGate.promise;
          timeline.push("sup-initial-interrupted");
          yield { kind: "turn_completed", status: "interrupted" };
          return;
        }
        timeline.push("wakeup-started");
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "wakeup handled" };
        timeline.push("wakeup-completed");
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "Steer 1") {
          timeline.push("steer-1-started");
          steer1Started.resolve();
          await steer1Gate.promise;
          timeline.push("steer-1-interrupted");
          yield { kind: "turn_completed", status: "interrupted" };
          return;
        }
        if (input.text === "Steer 2") {
          timeline.push("steer-2-started");
          steer2Started.resolve();
          await steer2Gate.promise;
          timeline.push("steer-2-completed");
          yield { kind: "turn_completed", status: "completed", finalText: "steer 2 done" };
          return;
        }
        timeline.push("steer-3-started");
        steer3Started.resolve();
        await steer3Gate.promise;
        timeline.push("steer-3-completed");
        yield { kind: "turn_completed", status: "completed", finalText: "steer 3 done" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q-handoff",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const sup = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Sup handoff",
        goal: "Keep barrier attached until reservation runs",
        prompt: "sup-initial",
        role: "supervisor",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === sup.id)).toBe(true),
      );

      const supClaims = {
        ownerId: sup.id,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const child = await runtime.forkThread(supClaims, {
        title: "Child worker",
        goal: "Trigger wakeup before steer #3",
        prompt: "work",
        role: "worker",
        wikiPaths: [],
      });

      // 1. Keep original turn open; start steer #1.
      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Steer 1", true);
      await steer1Started.promise;

      // 2. Child finishes while steer #1 is open (wakeup queued behind barrier).
      workerGate.resolve();
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
      await new Promise((r) => setTimeout(r, 30));

      // 3. Steer #2 opens, steer #1 exits, and steer #2 completes WHILE original turn is still open.
      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Steer 2", true);
      await steer2Started.promise;
      steer1Gate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("steer-1-interrupted"));
      steer2Gate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("steer-2-completed"));
      // Give steer #2's task a tick to drop activeSteerTurns to 0 before steer #3 arrives.
      await new Promise((r) => setTimeout(r, 20));

      // 4. Steer #3 starts during the handoff window while original turn is still open.
      await runtime.steerThread(MAIN_CLAIMS, sup.id, "Steer 3", true);
      await steer3Started.promise;

      // 5. Original turn finally exits; barrier must stay held for steer #3 ahead of the wakeup.
      supTurnGate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("sup-initial-interrupted"));
      await new Promise((r) => setTimeout(r, 60));

      expect(timeline).not.toContain("wakeup-started");
      expect(store.ledger.getThread(sup.id)?.status).toBe("active");

      // 6. Steer #3 completes; only now may the queued wakeup run.
      steer3Gate.resolve();
      await vi.waitFor(() => expect(timeline).toContain("wakeup-completed"));
      expect(timeline.indexOf("steer-3-completed")).toBeLessThan(
        timeline.indexOf("wakeup-started"),
      );
      expect(store.ledger.getThread(sup.id)?.status).toBe("waiting_children");
    } finally {
      supTurnGate.resolve();
      steer1Gate.resolve();
      steer2Gate.resolve();
      steer3Gate.resolve();
      workerGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("releases the steer barrier cleanly when a thread is discarded mid-steer", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const turnGate = Promise.withResolvers<void>();
    const steerStarted = Promise.withResolvers<void>();
    const steerGate = Promise.withResolvers<void>();

    const adapter = makeControlledAdapter("mock-q-discard", {
      steerMode: "queue",
      async *onSendTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        await turnGate.promise;
        yield { kind: "turn_completed", status: "interrupted" };
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        steerStarted.resolve();
        await steerGate.promise;
        yield { kind: "turn_completed", status: "interrupted" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-q-discard",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Discard mid-steer",
        goal: "Release barrier on discard",
        prompt: "initial",
        role: "worker",
        wikiPaths: [],
      });
      await vi.waitFor(() =>
        expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(true),
      );

      await runtime.steerThread(MAIN_CLAIMS, child.id, "Mid-steer", true);
      await steerStarted.promise;

      const discarded = await runtime.discardThread(MAIN_CLAIMS, child.id, "abandoned mid-steer");
      expect(discarded.status).toBe("discarded");
    } finally {
      turnGate.resolve();
      steerGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("rejects late stream events after discard (sendTurn + inject steer) and completes shutdown promptly on hung open streams", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const sendReady = Promise.withResolvers<void>();
    const lateEventsGate = Promise.withResolvers<void>();
    const steerInjectReady = Promise.withResolvers<void>();
    const lateInjectGate = Promise.withResolvers<void>();
    const hungSendStarted = Promise.withResolvers<void>();
    const neverResolving = new Promise<never>(() => {});

    const adapter = makeControlledAdapter("mock-r5-discard", {
      steerMode: "inject",
      async *onSendTurn(_seg, input) {
        if (input.text === "hung-forever") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "text_delta", text: "before-hang" };
          hungSendStarted.resolve();
          // Intentionally never resolve next() or return() to mimic a hung provider stream.
          try {
            await neverResolving;
          } finally {
            await neverResolving;
          }
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: "initial-ok" };
        sendReady.resolve();
        await lateEventsGate.promise;
        // Late events emitted AFTER discardThread() completes must all be dropped.
        yield { kind: "text_delta", text: "late-ghost-delta" };
        yield { kind: "thinking_delta", text: "late-ghost-thinking" };
        yield { kind: "tool_call", callId: "tc_late", tool: "bash", input: { cmd: "echo late" } };
        yield { kind: "tool_result", callId: "tc_late", tool: "bash", ok: true, summary: "late" };
        yield { kind: "error", message: "late-ghost-error", retryable: false };
        yield { kind: "turn_completed", status: "completed", finalText: "late-ghost-final" };
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: "steer-initial" };
        steerInjectReady.resolve();
        await lateInjectGate.promise;
        yield { kind: "text_delta", text: "late-inject-delta" };
        yield {
          kind: "tool_call",
          callId: "tc_late_inj",
          tool: "bash",
          input: { cmd: "echo inject" },
        };
        yield {
          kind: "tool_result",
          callId: "tc_late_inj",
          tool: "bash",
          ok: true,
          summary: "late inject",
        };
        yield { kind: "error", message: "late-inject-error", retryable: false };
        yield { kind: "turn_completed", status: "completed", finalText: "late-inject-final" };
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-r5-discard",
        wakeupDebounceMs: 10,
      }),
    });

    const emittedAfterDiscard: Array<{ type: string; ownerId?: string; threadId?: string }> = [];
    let capturePostDiscard = false;
    let targetChildId = "";
    const unsubscribe = runtime.onEvent((ev) => {
      if (!capturePostDiscard) return;
      const evOwner = "ownerId" in ev ? ev.ownerId : "threadId" in ev ? ev.threadId : undefined;
      if (evOwner !== targetChildId) return;
      if (
        ev.type === "text_delta" ||
        ev.type === "thinking_delta" ||
        ev.type === "tool_call" ||
        ev.type === "tool_result" ||
        ev.type === "thread_event"
      ) {
        emittedAfterDiscard.push({ type: ev.type, ownerId: evOwner });
      }
    });

    try {
      // Case 1: Late events after discard on both sendTurn and inject steerTurn.
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Late event discard guard",
        goal: "Drop stale events after discard",
        prompt: "run-normal",
        role: "worker",
        wikiPaths: [],
      });
      targetChildId = child.id;
      await sendReady.promise;
      await runtime.steerThread(MAIN_CLAIMS, child.id, "inject-steer", true);
      await steerInjectReady.promise;

      const discarded = await runtime.discardThread(MAIN_CLAIMS, child.id, "discarded mid-stream");
      expect(discarded.status).toBe("discarded");
      expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(false);

      const logCountAtDiscard = store.threadLogs.countEvents(discarded.logPath);
      capturePostDiscard = true;

      // Release late events on BOTH open streams after discard completed.
      lateEventsGate.resolve();
      lateInjectGate.resolve();
      await new Promise((r) => setTimeout(r, 50));

      expect(emittedAfterDiscard).toEqual([]);
      expect(store.threadLogs.countEvents(discarded.logPath)).toBe(logCountAtDiscard);
      const events = store.threadLogs.readEvents(discarded.logPath);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain("late-ghost");
      expect(serialized).not.toContain("late-inject");
      expect(serialized).not.toContain("tc_late");
      expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(false);

      // Case 2: Hung open stream after discard must release active turns and let shutdown() settle promptly.
      capturePostDiscard = false;
      const hung = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Hung open stream",
        goal: "Shutdown must not hang",
        prompt: "hung-forever",
        role: "worker",
        wikiPaths: [],
      });
      await hungSendStarted.promise;
      expect(runtime.listActiveTurns().some((t) => t.ownerId === hung.id)).toBe(true);

      const discardedHung = await runtime.discardThread(MAIN_CLAIMS, hung.id, "hung stream");
      expect(discardedHung.status).toBe("discarded");
      expect(runtime.listActiveTurns().some((t) => t.ownerId === hung.id)).toBe(false);

      const shutdownResult = await Promise.race([
        runtime.shutdown().then(() => "settled" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_500)),
      ]);
      expect(shutdownResult).toBe("settled");
    } finally {
      unsubscribe();
      lateEventsGate.resolve();
      lateInjectGate.resolve();
      store.close();
    }
  });

  it("bounds hanging stopSegment() during shutdown when both stream and stopSegment never resolve", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const streamStarted = Promise.withResolvers<void>();
    const stopCalled = Promise.withResolvers<void>();
    const neverResolving = new Promise<never>(() => {});

    const adapter = makeControlledAdapter("mock-hung-stop", {
      steerMode: "queue",
      async *onSendTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        streamStarted.resolve();
        try {
          await neverResolving;
        } finally {
          await neverResolving;
        }
      },
      async onStopSegment() {
        stopCalled.resolve();
        await neverResolving;
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-hung-stop",
        wakeupDebounceMs: 10,
        stopSegmentTimeoutMs: 120,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Hung stopSegment worker",
        goal: "Shutdown must not hang on stopSegment",
        prompt: "hang-both",
        role: "worker",
        wikiPaths: [],
      });
      await streamStarted.promise;
      expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(true);

      const startedAt = performance.now();
      const shutdownResult = await Promise.race([
        runtime.shutdown().then(() => "settled" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      const elapsedMs = performance.now() - startedAt;

      await stopCalled.promise;
      expect(shutdownResult).toBe("settled");
      expect(elapsedMs).toBeLessThan(900);
      expect(runtime.listActiveTurns()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("bounds hanging stopSegment() on cancelled startup and resume during shutdown", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const startEntered = Promise.withResolvers<void>();
    const startRelease = Promise.withResolvers<void>();
    const startStopCalled = Promise.withResolvers<void>();
    const resumeEntered = Promise.withResolvers<void>();
    const resumeRelease = Promise.withResolvers<void>();
    const resumeStopCalled = Promise.withResolvers<void>();
    const neverResolving = new Promise<never>(() => {});
    let phase: "start" | "resume" = "start";

    const baseAdapter = makeControlledAdapter("mock-hung-startup-stop", {
      steerMode: "queue",
      async *onSendTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      },
      async onStopSegment() {
        if (phase === "start") {
          startStopCalled.resolve();
        } else {
          resumeStopCalled.resolve();
        }
        await neverResolving;
      },
    });
    const origStart = baseAdapter.startSegment.bind(baseAdapter);
    const origResume = baseAdapter.resumeSegment.bind(baseAdapter);
    const adapter: ProviderAdapter = {
      ...baseAdapter,
      async startSegment(config) {
        if (phase === "start") {
          startEntered.resolve();
          await startRelease.promise;
        }
        return origStart(config);
      },
      async resumeSegment(segment, config) {
        if (phase === "resume") {
          resumeEntered.resolve();
          await resumeRelease.promise;
        }
        return origResume(segment, config);
      },
    };

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime1 = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-hung-startup-stop",
        wakeupDebounceMs: 10,
        stopSegmentTimeoutMs: 120,
      }),
    });

    try {
      // Case A: shutdown() cancels an in-flight startSegment() whose cleanup stopSegment() hangs.
      const forkPromise = runtime1.forkThread(MAIN_CLAIMS, {
        title: "Hung startup stop",
        goal: "Bound cancelled startSegment cleanup",
        prompt: "start-me",
        role: "worker",
        wikiPaths: [],
      });
      await startEntered.promise;
      const startShutdown = runtime1.shutdown();
      startRelease.resolve();

      await startStopCalled.promise;
      const startShutdownResult = await Promise.race([
        startShutdown.then(() => "settled" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(startShutdownResult).toBe("settled");
      await expect(forkPromise).rejects.toThrow("Segment startup cancelled");

      // Case B: shutdown() cancels an in-flight resumeSegment() whose cleanup stopSegment() hangs.
      phase = "resume";
      const resumeThreadId = `thr_resume_hung_${Date.now()}` as SegmentRecord["ownerId"] & string;
      const resumeThread = store.ledger.createThread({
        id: resumeThreadId as SegmentRecord["ownerId"] & `thr_${string}`,
        parentId: "main",
        forkRef: "resume-hung",
        title: "Hung resume stop",
        goal: "Bound cancelled resumeSegment cleanup",
        role: "worker",
        status: "ready_to_land",
        wikiCommit: wiki.getHeadCommit(),
        wikiPaths: [],
        involvement: "hands-off",
        logPath: store.threadLogs.allocateLogPath(
          resumeThreadId as SegmentRecord["ownerId"] & `thr_${string}`,
        ),
      });
      store.ledger.createSegment({
        id: `seg_resume_hung_${Date.now()}` as SegmentRecord["id"],
        ownerId: resumeThread.id,
        provider: "mock-hung-startup-stop",
        nativeSessionId: "mock-sess-resume-hung",
        status: "active",
        startedAt: new Date().toISOString(),
        hydrationSummary: "prior segment",
        wikiCommit: resumeThread.wikiCommit,
        wikiPaths: [],
      });

      const runtime2 = new PitchforkRuntime({
        store,
        providers,
        wiki,
        config: resolveRuntimeConfig({
          defaultProvider: "mock-hung-startup-stop",
          wakeupDebounceMs: 10,
          stopSegmentTimeoutMs: 120,
        }),
      });
      await runtime2.sendThreadMessage(resumeThread.id, "resume-me", undefined, "async");
      await resumeEntered.promise;
      const resumeShutdown = runtime2.shutdown();
      resumeRelease.resolve();

      await resumeStopCalled.promise;
      const resumeShutdownResult = await Promise.race([
        resumeShutdown.then(() => "settled" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(resumeShutdownResult).toBe("settled");
    } finally {
      startRelease.resolve();
      resumeRelease.resolve();
      store.close();
    }
  });

  it("drops late rejections from a superseded inject steer stream without failing the newer turn", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const turn1Started = Promise.withResolvers<void>();
    const turn1Gate = Promise.withResolvers<void>();
    const turn2Started = Promise.withResolvers<void>();
    const turn2Gate = Promise.withResolvers<void>();
    const injectStarted = Promise.withResolvers<void>();
    const injectRejectGate = Promise.withResolvers<void>();

    const adapter = makeControlledAdapter("mock-inj-superseded", {
      steerMode: "inject",
      async *onSendTurn(seg, input) {
        if (seg.ownerId === "main") {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed", finalText: "ack" };
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text.includes("turn-1")) {
          turn1Started.resolve();
          await turn1Gate.promise;
          yield { kind: "turn_completed", status: "completed", finalText: "turn-1-ok" };
          return;
        }
        turn2Started.resolve();
        await turn2Gate.promise;
        yield { kind: "turn_completed", status: "completed", finalText: "turn-2-ok" };
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        injectStarted.resolve();
        await injectRejectGate.promise;
        throw new Error("late-superseded-inject-failure");
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-inj-superseded",
        wakeupDebounceMs: 10,
      }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Superseded inject error guard",
        goal: "Protect newer turn from stale inject rejection",
        prompt: "turn-1",
        role: "worker",
        wikiPaths: [],
      });
      await turn1Started.promise;

      await runtime.steerThread(MAIN_CLAIMS, child.id, "inject-steer-old", true);
      await injectStarted.promise;

      // Queue turn-2, finish turn-1, and wait for turn-2 to bump live.turnGeneration.
      const turn2Done = runtime.sendThreadMessage(child.id, "turn-2");
      turn1Gate.resolve();
      await turn2Started.promise;
      expect(store.ledger.getThread(child.id)?.status).toBe("active");

      // Now reject the superseded inject stream; turn-2 must stay active with zero error logged.
      injectRejectGate.resolve();
      await new Promise((r) => setTimeout(r, 50));

      expect(store.ledger.getThread(child.id)?.status).toBe("active");
      const events = store.threadLogs.readEvents(child.logPath);
      expect(JSON.stringify(events)).not.toContain("late-superseded-inject-failure");

      turn2Gate.resolve();
      await turn2Done;
      await vi.waitFor(() =>
        expect(store.ledger.getThread(child.id)?.status).toBe("ready_to_land"),
      );
      const finalEvents = store.threadLogs.readEvents(child.logPath);
      expect(JSON.stringify(finalEvents)).not.toContain("late-superseded-inject-failure");
    } finally {
      turn1Gate.resolve();
      turn2Gate.resolve();
      injectRejectGate.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("synchronously releases ALL overlapping active turns on a live segment when discarded", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const turn1Started = Promise.withResolvers<void>();
    const steer1Started = Promise.withResolvers<void>();
    const steer2Started = Promise.withResolvers<void>();
    const neverResolving = new Promise<never>(() => {});

    const adapter = makeControlledAdapter("mock-multi-turn-abort", {
      steerMode: "queue",
      async *onSendTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        turn1Started.resolve();
        try {
          await neverResolving;
        } finally {
          await neverResolving;
        }
      },
      async *onSteerTurn(_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "steer-1") steer1Started.resolve();
        if (input.text === "steer-2") steer2Started.resolve();
        try {
          await neverResolving;
        } finally {
          await neverResolving;
        }
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({
        defaultProvider: "mock-multi-turn-abort",
        wakeupDebounceMs: 10,
      }),
    });

    const endedTurnIds = new Set<string>();
    const unsubscribe = runtime.onEvent((ev) => {
      if (ev.type === "turn_finished") {
        endedTurnIds.add(ev.turnId);
      }
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Overlapping turns abort",
        goal: "Release all active turns on discard",
        prompt: "turn-1",
        role: "worker",
        wikiPaths: [],
      });
      await turn1Started.promise;
      await runtime.steerThread(MAIN_CLAIMS, child.id, "steer-1", true);
      await steer1Started.promise;
      await runtime.steerThread(MAIN_CLAIMS, child.id, "steer-2", true);
      await steer2Started.promise;

      const beforeDiscard = runtime.listActiveTurns().filter((t) => t.ownerId === child.id);
      expect(beforeDiscard).toHaveLength(3);

      const discarded = await runtime.discardThread(MAIN_CLAIMS, child.id, "abort all 3 turns");
      expect(discarded.status).toBe("discarded");

      // Immediately after discardThread returns, ZERO overlapping turns may remain active.
      expect(runtime.listActiveTurns().filter((t) => t.ownerId === child.id)).toHaveLength(0);
      for (const turn of beforeDiscard) {
        expect(endedTurnIds.has(turn.turnId)).toBe(true);
      }

      const shutdownResult = await Promise.race([
        runtime.shutdown().then(() => "settled" as const),
        new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
      ]);
      expect(shutdownResult).toBe("settled");
    } finally {
      unsubscribe();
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
