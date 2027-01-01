import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  ThreadEvent,
  TurnInput,
} from "@pitchfork/core";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const tracePath = path.resolve(__dirname, "../../../formal/traces/turn-lifecycle.itf.json");
const MAIN_CLAIMS = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
const MAX_STOP_STEPS = 4;

type ItfValue = Record<string, unknown>;
type ItfState = ItfValue & { "#meta": { index: number } };

function num(v: unknown): number {
  return Number((v as { "#bigint": string })["#bigint"]);
}
function itfSet(v: unknown): Set<number> {
  const raw = (v as { "#set"?: unknown[] })["#set"] ?? [];
  return new Set(raw.map((x) => num(x)));
}
function itfMap(v: unknown): Map<number, number> {
  const raw = (v as { "#map"?: [unknown, unknown][] })["#map"] ?? [];
  return new Map(raw.map(([k, val]) => [num(k), num(val)]));
}

function assertQuintInvariants(state: ItfState): void {
  const activeTurnOwner = itfMap(state.activeTurnOwner);
  const activeTurnSeg = itfMap(state.activeTurnSeg);
  const ownerSeg = itfMap(state.ownerSeg);
  const stoppedSegs = itfSet(state.stoppedSegs);
  const stoppingOwners = itfSet(state.stoppingOwners);
  const stoppingSteps = itfMap(state.stoppingSteps);
  const turnOwner = itfMap(state.turnOwner);
  const turnSeg = itfMap(state.turnSeg);
  const persistedTurns = itfSet(state.persistedTurns);
  const completedWrites = num(state.completedWrites);
  const staleDropped = num(state.staleDropped);
  const staleAttemptTurns = itfSet(state.staleAttemptTurns);
  const nextTurn = num(state.nextTurn);
  const nextSeg = num(state.nextSeg);
  const shutdown = state.shutdown === true;

  // invNoStaleWritePersisted
  expect(completedWrites).toBe(persistedTurns.size);
  expect(staleDropped).toBeGreaterThanOrEqual(staleAttemptTurns.size);
  for (const t of staleAttemptTurns) {
    expect(turnOwner.has(t)).toBe(true);
    expect(turnSeg.has(t)).toBe(true);
  }
  for (const t of persistedTurns) {
    expect(activeTurnOwner.has(t)).toBe(false);
  }
  for (const seg of activeTurnSeg.values()) {
    expect(stoppedSegs.has(seg)).toBe(false);
  }

  // invPersistedWritesPreserved
  expect(completedWrites).toBeLessThanOrEqual(nextTurn);
  for (const t of persistedTurns) {
    expect(turnOwner.has(t)).toBe(true);
    expect(turnSeg.has(t)).toBe(true);
    const seg = turnSeg.get(t)!;
    expect(seg).toBeGreaterThanOrEqual(0);
    expect(seg).toBeLessThan(nextSeg);
  }

  // invBoundedStopProgress
  expect([...stoppingSteps.keys()].sort((a, b) => a - b)).toEqual(
    [...stoppingOwners].sort((a, b) => a - b),
  );
  const stopStepVals = new Set<number>();
  for (const o of stoppingOwners) {
    const steps = stoppingSteps.get(o)!;
    expect(steps).toBeGreaterThanOrEqual(0);
    expect(steps).toBeLessThanOrEqual(MAX_STOP_STEPS);
    expect(stopStepVals.has(steps)).toBe(false);
    stopStepVals.add(steps);
    if (!shutdown) {
      expect([...activeTurnOwner.values()].includes(o)).toBe(false);
      expect(ownerSeg.has(o)).toBe(true);
      expect(stoppedSegs.has(ownerSeg.get(o)!)).toBe(true);
    }
  }

  // invShutdownDrainsActiveTurns
  if (shutdown) {
    expect(activeTurnOwner.size).toBe(0);
    expect(activeTurnSeg.size).toBe(0);
    expect(ownerSeg.size).toBe(0);
    expect(stoppingOwners.size).toBe(0);
  }

  // invActiveTurnBelongsToCurrentSegment
  expect([...activeTurnOwner.keys()].sort((a, b) => a - b)).toEqual(
    [...activeTurnSeg.keys()].sort((a, b) => a - b),
  );
  const activeOwners = new Set<number>();
  for (const [t, o] of activeTurnOwner) {
    expect(o === 0 || o === 1).toBe(true);
    expect(ownerSeg.has(o)).toBe(true);
    expect(activeTurnSeg.get(t)).toBe(ownerSeg.get(o));
    expect(stoppedSegs.has(activeTurnSeg.get(t)!)).toBe(false);
    expect(activeOwners.has(o)).toBe(false);
    activeOwners.add(o);
  }
  const liveSegIds = [...ownerSeg.values()];
  expect(new Set(liveSegIds).size).toBe(liveSegIds.length);
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-turn-lifecycle-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function flushTicks(ms = 10): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

interface LateDeltaOutcome {
  readonly text: string;
  readonly deliveredToRuntime: boolean;
  readonly consumerDetachedBefore: boolean;
  readonly consumerDetachedAfter: boolean;
  readonly returnCalled: boolean;
  readonly doneReturned: boolean;
}

interface TurnHandle {
  readonly key: string;
  readonly segment: ActiveSegment;
  readonly input: TurnInput;
  readonly started: Promise<void>;
  readonly chunks: string[];
  returnCalled: boolean;
  doneReturned: boolean;
  readonly consumerDetached: boolean;
  lateEventsPushed: number;
  lateEventsResolvedOnNext: number;
  readonly lateEventOutcomes: LateDeltaOutcome[];
  pushEvent(event: CanonicalEvent): void;
  pushLateDelta(text: string): Promise<LateDeltaOutcome>;
  complete(finalText: string): void;
  close(): void;
}

/**
 * Controllable adapter WITHOUT interruptTurn so interruptOwner exercises the real
 * #sealActiveSegment -> #abortLiveSegment -> #stopSegmentBounded fallback path.
 * stopSegment hangs until releaseStops() is called in cleanup, proving bounded timeout.
 * Iterator return() intentionally does NOT cancel pending next() promises, simulating
 * an uncooperative provider stream that keeps emitting stale/late chunks after abort.
 */
class ControllableLifecycleAdapter implements ProviderAdapter {
  readonly #id: string;
  readonly stoppedSegments: Array<{ segment: ActiveSegment; intent: StopIntent }> = [];
  readonly #stopGates: Array<PromiseWithResolvers<void>> = [];
  readonly #handlesByKey = new Map<string, TurnHandle>();
  readonly #waitersByKey = new Map<string, PromiseWithResolvers<TurnHandle>>();
  #sessionCounter = 0;

  constructor(id: string) {
    this.#id = id;
  }

  id(): string {
    return this.#id;
  }

  capabilities(): ProviderCapabilities {
    return {
      steerMode: "queue",
      supportsToolFreeReflection: false,
      supportsResume: true,
      supportsUsage: false,
      permissionModes: ["ask", "auto", "full"],
      reasoningLevels: ["low", "medium", "high"],
    };
  }

  async health(): Promise<HealthStatus> {
    return { status: "ready", version: "mock-lifecycle-1.0.0" };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return [{ id: `${this.#id}-default`, label: `${this.#id} Default`, isDefault: true }];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: this.#id,
      nativeSessionId: `${this.#id}_ses_${++this.#sessionCounter}`,
      restorable: true,
    };
  }

  async resumeSegment(segment: SegmentRecord): Promise<ActiveSegment> {
    return {
      segmentId: segment.id,
      ownerId: segment.ownerId,
      provider: this.#id,
      ...(segment.nativeSessionId !== undefined
        ? { nativeSessionId: segment.nativeSessionId }
        : {}),
      restorable: true,
    };
  }

  waitForHandle(key: string): Promise<TurnHandle> {
    const existing = this.#handlesByKey.get(key);
    if (existing) return Promise.resolve(existing);
    let waiter = this.#waitersByKey.get(key);
    if (!waiter) {
      waiter = Promise.withResolvers<TurnHandle>();
      this.#waitersByKey.set(key, waiter);
    }
    return waiter.promise;
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    if (segment.ownerId === "main") {
      return (async function* () {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
      })();
    }
    const key = input.text.trim();
    const queue: Array<IteratorResult<CanonicalEvent>> = [];
    const pendingNexts: Array<(res: IteratorResult<CanonicalEvent>) => void> = [];
    const started = Promise.withResolvers<void>();
    let ended = false;
    let firstNext = true;

    const deliver = (res: IteratorResult<CanonicalEvent>) => {
      const waiter = pendingNexts.shift();
      if (waiter) waiter(res);
      else queue.push(res);
    };

    const handle: TurnHandle = {
      key,
      segment,
      input,
      started: started.promise,
      chunks: [],
      returnCalled: false,
      doneReturned: false,
      get consumerDetached(): boolean {
        return handle.returnCalled || handle.doneReturned;
      },
      lateEventsPushed: 0,
      lateEventsResolvedOnNext: 0,
      lateEventOutcomes: [],
      pushEvent(event: CanonicalEvent) {
        if (event.kind === "text_delta") handle.chunks.push(event.text);
        deliver({ value: event, done: false });
      },
      async pushLateDelta(text: string): Promise<LateDeltaOutcome> {
        handle.lateEventsPushed += 1;
        const consumerDetachedBefore = handle.consumerDetached;
        const hadPendingWaiter = pendingNexts.length > 0;
        deliver({ value: { kind: "text_delta", text }, done: false });
        if (hadPendingWaiter) handle.lateEventsResolvedOnNext += 1;
        await flushTicks(5);
        const outcome: LateDeltaOutcome = {
          text,
          deliveredToRuntime: hadPendingWaiter,
          consumerDetachedBefore,
          consumerDetachedAfter: handle.consumerDetached,
          returnCalled: handle.returnCalled,
          doneReturned: handle.doneReturned,
        };
        handle.lateEventOutcomes.push(outcome);
        return outcome;
      },
      complete(finalText: string) {
        deliver({
          value: { kind: "turn_completed", status: "completed", finalText },
          done: false,
        });
        ended = true;
        deliver({ value: undefined, done: true });
      },
      close() {
        ended = true;
        while (pendingNexts.length > 0) {
          pendingNexts.shift()!({ value: undefined, done: true });
        }
      },
    };

    this.#handlesByKey.set(key, handle);
    this.#waitersByKey.get(key)?.resolve(handle);
    this.#waitersByKey.delete(key);

    // Emit turn_accepted immediately so active turn transitions cleanly into streaming.
    queue.push({
      value: { kind: "turn_accepted", clientRequestId: input.clientRequestId },
      done: false,
    });

    return {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<CanonicalEvent>> => {
          if (firstNext) {
            firstNext = false;
            started.resolve();
          }
          if (queue.length > 0) {
            const next = queue.shift()!;
            if (next.done) handle.doneReturned = true;
            return Promise.resolve(next);
          }
          if (ended) {
            handle.doneReturned = true;
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<CanonicalEvent>>((resolve) => {
            pendingNexts.push((res) => {
              if (res.done) handle.doneReturned = true;
              resolve(res);
            });
          });
        },
        return: (): Promise<IteratorResult<CanonicalEvent>> => {
          handle.returnCalled = true;
          // Intentionally keep pending next() unresolved to simulate a hung/late stream
          // whose output must be discarded by PitchforkRuntime's stale guards.
          return Promise.resolve({ value: undefined, done: true });
        },
      }),
    };
  }

  async *steerTurn(_segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
    yield { kind: "turn_completed", status: "completed", finalText: "steered" };
  }

  async resolveInteraction(
    _segment: ActiveSegment,
    _interactionId: string,
    _response: InteractionResponse,
  ): Promise<void> {}

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    this.stoppedSegments.push({ segment, intent });
    const gate = Promise.withResolvers<void>();
    this.#stopGates.push(gate);
    await gate.promise;
  }

  releaseAll(): void {
    for (const handle of this.#handlesByKey.values()) handle.close();
    for (const gate of this.#stopGates) gate.resolve();
    this.#stopGates.length = 0;
  }
}

function assistantMessages(events: readonly ThreadEvent[]): ThreadEvent[] {
  return events.filter((ev) => ev.kind === "message" && ev.actor === "assistant");
}

describe("FV-4 TurnLifecycle Quint ITF action-driven replay", () => {
  it("replays every action of turn-lifecycle.itf.json against a real PitchforkRuntime", async () => {
    const trace = JSON.parse(fs.readFileSync(tracePath, "utf8")) as {
      "#meta": { status: string };
      states: ItfState[];
    };
    expect(trace["#meta"].status).toBe("ok");
    expect(trace.states.length).toBeGreaterThan(20);

    // Ensure the trace itself is high-signal (not an empty/trivial walk).
    const finalState = trace.states[trace.states.length - 1]!;
    expect(num(finalState.validWrites)).toBeGreaterThanOrEqual(3);
    expect(num(finalState.completedWrites)).toBeGreaterThanOrEqual(3);
    expect(num(finalState.staleDropped)).toBeGreaterThanOrEqual(3);
    expect(num(finalState.staleDuringReplacement)).toBeGreaterThanOrEqual(1);
    expect(finalState.overlapSeen).toBe(true);
    expect(num(finalState.interruptCount)).toBeGreaterThanOrEqual(1);
    expect(num(finalState.timeoutCount)).toBeGreaterThanOrEqual(1);
    expect(finalState.shutdown).toBe(true);

    // Verify shutdown executes while at least one active turn is running in the trace.
    const shutdownStepIdx = trace.states.findIndex((s) => s.lastAction === "shutdown");
    expect(shutdownStepIdx).toBeGreaterThan(0);
    expect(itfMap(trace.states[shutdownStepIdx - 1]!.activeTurnOwner).size).toBeGreaterThanOrEqual(
      1,
    );
    expect(itfMap(trace.states[shutdownStepIdx]!.activeTurnOwner).size).toBe(0);

    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const adapter = new ControllableLifecycleAdapter("mock-fv4");
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock-fv4", stopSegmentTimeoutMs: 80 }),
    });

    const emittedTextDeltas: Array<{ ownerId: string; text: string }> = [];
    const unsubscribe = runtime.onEvent((ev) => {
      if (ev.type === "text_delta") {
        emittedTextDeltas.push({ ownerId: ev.ownerId, text: ev.text });
      }
    });

    let shutDown = false;
    try {
      const thread0 = await runtime.forkThread(MAIN_CLAIMS, {
        title: "FV-4 owner 0",
        goal: "Replay owner 0 lifecycle actions",
        prompt: "warmup:0",
        role: "worker",
        wakeTier: "silent",
        wikiPaths: [],
      });
      const thread1 = await runtime.forkThread(MAIN_CLAIMS, {
        title: "FV-4 owner 1",
        goal: "Replay owner 1 lifecycle actions",
        prompt: "warmup:1",
        role: "worker",
        wakeTier: "silent",
        wikiPaths: [],
      });
      const ownerThreads = [thread0, thread1] as const;
      const ownerIds = [thread0.id, thread1.id] as const;

      for (const idx of [0, 1] as const) {
        const warmup = await adapter.waitForHandle(`warmup:${idx}`);
        await warmup.started;
        warmup.complete(`warmup-done:${idx}`);
      }
      await viWaitFor(() => runtime.listActiveTurns().length === 0);

      const handlesByTurn = new Map<number, TurnHandle>();
      const turnChunks = new Map<number, string[]>();
      const segModelToReal = new Map<number, string>();
      const usedRealSegs = new Set<string>();
      const persistedByTurn = new Map<number, { owner: number; seg: number; text: string }>();
      const stoppingPromises = new Map<
        number,
        { startedAt: number; promise: Promise<{ readonly interrupted: boolean }> }
      >();
      const allStaleMarkers: string[] = [];
      let staleSeq = 0;
      let staleDeliveredAndDiscarded = 0;
      let staleOnDetachedConsumer = 0;
      let staleUnhandledQueued = 0;
      let activeTurnsBeforeShutdown = -1;
      let activeTurnsAfterShutdown = -1;

      const assertRuntimeMatchesModel = (state: ItfState, stepIndex: number) => {
        const activeTurnOwner = itfMap(state.activeTurnOwner);
        const activeTurnSeg = itfMap(state.activeTurnSeg);
        const persistedTurns = itfSet(state.persistedTurns);

        const runtimeActive = runtime
          .listActiveTurns()
          .filter((t) => t.ownerId === thread0.id || t.ownerId === thread1.id);

        // Active owner set matches model 1:1.
        const expectedActiveOwnerIds = [...activeTurnOwner.values()]
          .map((o) => ownerIds[o]!)
          .sort();
        const actualActiveOwnerIds = runtimeActive.map((t) => t.ownerId).sort();
        expect(actualActiveOwnerIds, `step ${stepIndex} active owners`).toEqual(
          expectedActiveOwnerIds,
        );

        // Active turn's real segment matches the mapped model segment.
        for (const [modelTurn, modelOwner] of activeTurnOwner) {
          const modelSeg = activeTurnSeg.get(modelTurn)!;
          const realSeg = store.ledger.getActiveSegment(ownerIds[modelOwner]!)?.id;
          expect(realSeg, `step ${stepIndex} active seg for turn ${modelTurn}`).toBe(
            segModelToReal.get(modelSeg),
          );
        }

        // Check both thread logs for exact persisted writes and zero stale leakage.
        const allLogEvents = [
          ...store.threadLogs.readEvents(thread0.logPath),
          ...store.threadLogs.readEvents(thread1.logPath),
        ];
        const allSerialized = JSON.stringify(allLogEvents);
        for (const staleMarker of allStaleMarkers) {
          expect(allSerialized, `step ${stepIndex} stale marker leaked to logs`).not.toContain(
            staleMarker,
          );
          for (const turn of runtimeActive) {
            expect(
              turn.streamingText,
              `step ${stepIndex} stale marker leaked to streamingText`,
            ).not.toContain(staleMarker);
          }
          for (const delta of emittedTextDeltas) {
            expect(delta.text, `step ${stepIndex} stale marker emitted`).not.toContain(staleMarker);
          }
        }

        // Every persisted model turn remains intact (plus the 2 initial warmup messages).
        const thread0Msgs = assistantMessages(store.threadLogs.readEvents(thread0.logPath));
        const thread1Msgs = assistantMessages(store.threadLogs.readEvents(thread1.logPath));
        expect(thread0Msgs.length + thread1Msgs.length, `step ${stepIndex} persisted count`).toBe(
          2 + persistedTurns.size,
        );
        for (const t of persistedTurns) {
          const info = persistedByTurn.get(t)!;
          const msgs = info.owner === 0 ? thread0Msgs : thread1Msgs;
          const realSeg = segModelToReal.get(info.seg)!;
          expect(
            msgs.some(
              (m) => m.kind === "message" && m.text === info.text && m.segmentId === realSeg,
            ),
            `step ${stepIndex} persisted turn ${t} missing or wrong segment`,
          ).toBe(true);
        }
      };

      // Step 0: init
      assertQuintInvariants(trace.states[0]!);
      assertRuntimeMatchesModel(trace.states[0]!, 0);

      for (let i = 1; i < trace.states.length; i++) {
        const state = trace.states[i]!;
        assertQuintInvariants(state);

        const action = String(state.lastAction);
        const owner = num(state.lastOwner);
        const turn = num(state.lastTurn);
        const seg = num(state.lastSeg);

        switch (action) {
          case "startTurn": {
            const threadId = ownerIds[owner]!;
            await runtime.sendThreadMessage(threadId, `turn:${turn}`, undefined, "async");
            const handle = await adapter.waitForHandle(`turn:${turn}`);
            await handle.started;
            await viWaitFor(() => runtime.listActiveTurns().some((t) => t.ownerId === threadId));
            handlesByTurn.set(turn, handle);
            turnChunks.set(turn, []);

            const existingRealSeg = segModelToReal.get(seg);
            if (existingRealSeg !== undefined) {
              expect(handle.segment.segmentId).toBe(existingRealSeg);
            } else {
              expect(usedRealSegs.has(handle.segment.segmentId)).toBe(false);
              segModelToReal.set(seg, handle.segment.segmentId);
              usedRealSegs.add(handle.segment.segmentId);
            }
            break;
          }

          case "emitChunk": {
            const handle = handlesByTurn.get(turn)!;
            const chunks = turnChunks.get(turn)!;
            const chunkText = `chunk:t${turn}:s${seg}:${chunks.length + 1}`;
            chunks.push(chunkText);
            handle.pushEvent({ kind: "text_delta", text: chunkText });
            await viWaitFor(() => {
              const snap = runtime.listActiveTurns().find((t) => t.ownerId === ownerIds[owner]);
              return snap !== undefined && snap.streamingText.includes(chunkText);
            });
            break;
          }

          case "completeTurn": {
            const handle = handlesByTurn.get(turn)!;
            const chunks = turnChunks.get(turn)!;
            const finalText =
              chunks.length > 0 ? `${chunks.join("|")}|done:t${turn}` : `done:t${turn}`;
            persistedByTurn.set(turn, { owner, seg, text: finalText });
            handle.complete(finalText);
            await viWaitFor(() => {
              const msgs = assistantMessages(
                store.threadLogs.readEvents(ownerThreads[owner]!.logPath),
              );
              return msgs.some((m) => m.kind === "message" && m.text === finalText);
            });
            await viWaitFor(
              () => !runtime.listActiveTurns().some((t) => t.ownerId === ownerIds[owner]),
            );
            break;
          }

          case "emitStaleChunk": {
            const handle = handlesByTurn.get(turn)!;
            const staleText = `stale:t${turn}:s${seg}:${++staleSeq}`;
            allStaleMarkers.push(staleText);
            const outcome = await handle.pushLateDelta(staleText);
            if (outcome.deliveredToRuntime) {
              staleDeliveredAndDiscarded += 1;
              expect(
                outcome.consumerDetachedAfter,
                `step ${i} delivered stale chunk ${staleText} must leave consumer detached`,
              ).toBe(true);
            } else if (outcome.consumerDetachedBefore) {
              staleOnDetachedConsumer += 1;
            } else {
              staleUnhandledQueued += 1;
            }
            expect(
              outcome.deliveredToRuntime || outcome.consumerDetachedBefore,
              `step ${i} stale chunk ${staleText} was neither delivered nor sent to an already-detached consumer`,
            ).toBe(true);
            break;
          }

          case "interrupt": {
            const threadId = ownerIds[owner]!;
            const startedAt = Date.now();
            const promise = runtime.interruptOwner(threadId);
            stoppingPromises.set(owner, { startedAt, promise });
            // #abortLiveSegment runs synchronously before #stopSegmentBounded awaits.
            await viWaitFor(() => !runtime.listActiveTurns().some((t) => t.ownerId === threadId));
            expect(
              adapter.stoppedSegments.some((s) => s.segment.segmentId === segModelToReal.get(seg)),
            ).toBe(true);
            break;
          }

          case "stopSegmentTimeout": {
            const pending = stoppingPromises.get(owner)!;
            stoppingPromises.delete(owner);
            const result = await pending.promise;
            const elapsed = Date.now() - pending.startedAt;
            expect(result.interrupted).toBe(true);
            expect(elapsed).toBeLessThan(1_000);
            expect(store.ledger.getActiveSegment(ownerIds[owner]!)).toBeNull();
            break;
          }

          case "shutdown": {
            activeTurnsBeforeShutdown = runtime
              .listActiveTurns()
              .filter((t) => t.ownerId === thread0.id || t.ownerId === thread1.id).length;
            const startedAt = Date.now();
            await runtime.shutdown();
            shutDown = true;
            activeTurnsAfterShutdown = runtime.listActiveTurns().length;
            expect(Date.now() - startedAt).toBeLessThan(1_000);
            expect(activeTurnsBeforeShutdown).toBeGreaterThanOrEqual(1);
            expect(activeTurnsAfterShutdown).toBe(0);
            expect(runtime.listActiveTurns()).toEqual([]);
            break;
          }

          default:
            throw new Error(`Unknown ITF action: ${action}`);
        }

        assertRuntimeMatchesModel(state, i);
      }

      // Verify every stale emission was either delivered-and-discarded or hit an already-detached
      // consumer, with zero ambiguous unhandled queue drops, and shutdown drained active work.
      expect(staleDeliveredAndDiscarded).toBeGreaterThanOrEqual(1);
      expect(staleUnhandledQueued).toBe(0);
      expect(staleDeliveredAndDiscarded + staleOnDetachedConsumer).toBe(allStaleMarkers.length);
      expect(activeTurnsBeforeShutdown).toBeGreaterThanOrEqual(1);
      expect(activeTurnsAfterShutdown).toBe(0);
    } finally {
      unsubscribe();
      adapter.releaseAll();
      if (!shutDown) await runtime.shutdown();
      store.close();
    }
  });

  it("keeps interrupted turn hanging while replacement streams, drops late:hang, and unblocks within stopSegmentTimeoutMs", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const adapter = new ControllableLifecycleAdapter("mock-adv");
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock-adv", stopSegmentTimeoutMs: 50 }),
    });

    const emittedDeltas: string[] = [];
    const unsubscribe = runtime.onEvent((ev) => {
      if (ev.type === "text_delta") emittedDeltas.push(ev.text);
    });

    let shutDown = false;
    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Adversarial stale stream worker",
        goal: "Drop late chunks while replacement turn runs on new segment",
        prompt: "warmup",
        role: "worker",
        wakeTier: "silent",
        wikiPaths: [],
      });

      const warmup = await adapter.waitForHandle("warmup");
      await warmup.started;
      warmup.complete("warmup:done");
      await viWaitFor(() => {
        const msgs = assistantMessages(store.threadLogs.readEvents(child.logPath));
        return msgs.some((m) => m.kind === "message" && m.text === "warmup:done");
      });
      await viWaitFor(() => runtime.listActiveTurns().length === 0);

      const seg1 = store.ledger.getActiveSegment(child.id)?.id;
      expect(seg1).toBeDefined();

      // Start a turn that streams partial output and then hangs indefinitely.
      await runtime.sendThreadMessage(child.id, "hang-1", undefined, "async");
      const hangHandle = await adapter.waitForHandle("hang-1");
      await hangHandle.started;
      hangHandle.pushEvent({ kind: "text_delta", text: "partial:hang" });
      await viWaitFor(() => {
        const snap = runtime.listActiveTurns().find((t) => t.ownerId === child.id);
        return snap?.streamingText.includes("partial:hang") === true;
      });

      // Interrupt must unblock promptly via stopSegmentTimeoutMs (50ms) even though
      // both the stream and stopSegment hang forever.
      const interruptStart = Date.now();
      const interruptRes = await runtime.interruptOwner(child.id);
      const interruptElapsed = Date.now() - interruptStart;
      expect(interruptRes.interrupted).toBe(true);
      expect(interruptElapsed).toBeLessThan(1_000);
      expect(runtime.listActiveTurns().some((t) => t.ownerId === child.id)).toBe(false);
      expect(store.ledger.getActiveSegment(child.id)).toBeNull();
      expect(adapter.stoppedSegments.some((s) => s.segment.segmentId === seg1)).toBe(true);

      // DO NOT release or await hangHandle: start the replacement turn while it stays hung!
      await runtime.sendThreadMessage(child.id, "replace-2", undefined, "async");
      const replaceHandle = await adapter.waitForHandle("replace-2");
      await replaceHandle.started;
      await viWaitFor(() => runtime.listActiveTurns().some((t) => t.ownerId === child.id));
      const seg2 = store.ledger.getActiveSegment(child.id)?.id;
      expect(seg2).toBeDefined();
      expect(seg2).not.toBe(seg1);

      // Emit stale chunk from the OLD hung segment WHILE the replacement turn is active.
      const duringOutcome = await hangHandle.pushLateDelta("late:hang:during");
      expect(duringOutcome.deliveredToRuntime).toBe(true);
      expect(duringOutcome.consumerDetachedAfter).toBe(true);
      const activeDuringReplace = runtime.listActiveTurns().find((t) => t.ownerId === child.id);
      expect(activeDuringReplace?.streamingText).not.toContain("late:hang");

      // Stream valid text on replacement turn and complete it.
      replaceHandle.pushEvent({ kind: "text_delta", text: "valid:replace-2" });
      await viWaitFor(() => {
        const snap = runtime.listActiveTurns().find((t) => t.ownerId === child.id);
        return snap?.streamingText.includes("valid:replace-2") === true;
      });
      replaceHandle.complete("valid:replace-2");
      await viWaitFor(() => {
        const msgs = assistantMessages(store.threadLogs.readEvents(child.logPath));
        return msgs.some((m) => m.kind === "message" && m.text === "valid:replace-2");
      });

      // Emit another stale chunk from the OLD hung segment AFTER the replacement finishes.
      const afterOutcome = await hangHandle.pushLateDelta("late:hang:after");
      expect(afterOutcome.consumerDetachedBefore).toBe(true);
      expect(afterOutcome.consumerDetachedAfter).toBe(true);
      expect(afterOutcome.deliveredToRuntime).toBe(false);

      const finalEvents = store.threadLogs.readEvents(child.logPath);
      const finalMsgs = assistantMessages(finalEvents);
      expect(finalMsgs.some((m) => m.kind === "message" && m.text === "warmup:done")).toBe(true);
      expect(
        finalMsgs.some(
          (m) => m.kind === "message" && m.text === "valid:replace-2" && m.segmentId === seg2,
        ),
      ).toBe(true);

      const serialized = JSON.stringify(finalEvents);
      expect(serialized).not.toContain("partial:hang");
      expect(serialized).not.toContain("late:hang");
      expect(serialized).not.toContain("late:hang:after");
      expect(emittedDeltas.some((d) => d.includes("late:hang"))).toBe(false);

      // Shutdown with a hanging stopSegment must return in bounded time.
      const shutdownStart = Date.now();
      await runtime.shutdown();
      shutDown = true;
      expect(Date.now() - shutdownStart).toBeLessThan(1_000);
      expect(runtime.listActiveTurns()).toEqual([]);
    } finally {
      unsubscribe();
      adapter.releaseAll();
      if (!shutDown) await runtime.shutdown();
      store.close();
    }
  });
});

async function viWaitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await flushTicks(5);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for runtime condition`);
}
