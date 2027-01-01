import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  TurnInput,
} from "@pitchfork/core";
import {
  PitchforkRuntime,
  ProviderRegistry,
  type RuntimeEvent,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { describe, expect, it, vi } from "vitest";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-concurrent-main-"));
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

class TrackingMockAdapter implements ProviderAdapter {
  readonly startedSegments: SegmentConfig[] = [];
  readonly stoppedSegments: { segmentId: string; intent: string }[] = [];
  readonly interruptedSegments: string[] = [];
  readonly prompts: { segmentId: string; text: string }[] = [];
  #counter = 0;

  constructor(
    private readonly handler: (ctx: {
      segment: ActiveSegment;
      config: SegmentConfig;
      input: TurnInput;
      signal: AbortSignal;
    }) => AsyncIterable<CanonicalEvent>,
  ) {}

  #configs = new Map<string, SegmentConfig>();
  #aborts = new Map<string, AbortController>();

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
    this.startedSegments.push(config);
    const id = `seg_mock_${++this.#counter}`;
    const seg: ActiveSegment = {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      providerId: "mock",
      nativeSessionId: id,
    };
    this.#configs.set(config.segmentId, config);
    this.#aborts.set(config.segmentId, new AbortController());
    return seg;
  }

  async resumeSegment(_record: unknown, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(active: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    this.prompts.push({ segmentId: active.segmentId, text: input.text });
    const config = this.#configs.get(active.segmentId)!;
    const signal = this.#aborts.get(active.segmentId)!.signal;
    yield* this.handler({ segment: active, config, input, signal });
  }

  async interruptTurn(active: ActiveSegment): Promise<void> {
    this.interruptedSegments.push(active.segmentId);
    this.#aborts.get(active.segmentId)?.abort();
  }

  async resolveInteraction(): Promise<void> {}

  async stopSegment(active: ActiveSegment, intent: "interrupt" | "release"): Promise<void> {
    this.stoppedSegments.push({ segmentId: active.segmentId, intent });
    this.#aborts.get(active.segmentId)?.abort();
  }
}

describe("Always-Immediate Concurrent Main Fork-and-Merge", () => {
  it("forks immediately while Primary Main is blocked, uses distinct turnIds, closes the ephemeral segment, and merges into Primary Main's next turn", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const primaryStarted = deferred();
    const releasePrimary = deferred();

    const adapter = new TrackingMockAdapter(async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (input.text.includes("long primary task")) {
        yield { kind: "text_delta", text: "Primary working..." };
        primaryStarted.resolve();
        await releasePrimary.promise;
        yield { kind: "text_delta", text: " done." };
        yield {
          kind: "turn_completed",
          status: "completed",
          finalText: "Primary working... done.",
        };
        return;
      }
      if (input.text.includes("[Concurrent Main fork")) {
        yield { kind: "text_delta", text: "Quick fork answer." };
        yield {
          kind: "tool_call",
          callId: "tc_1",
          tool: "mcp__pitchfork__tasks_create",
          input: { title: "Follow-up task" },
        };
        yield {
          kind: "tool_result",
          callId: "tc_1",
          tool: "mcp__pitchfork__tasks_create",
          ok: true,
          summary: "Created tsk_1",
        };
        yield { kind: "turn_completed", status: "completed", finalText: "Quick fork answer." };
        return;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "Merged ok." };
    });

    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const events: RuntimeEvent[] = [];
    const explicitTopics: (string | undefined)[] = [];
    runtime.onEvent((e) => {
      events.push(e);
      if (e.type === "ledger_entry") explicitTopics.push(e.explicitTopicId);
    });

    try {
      const primaryPromise = runtime.sendMainMessage("Run long primary task");
      await primaryStarted.promise;

      const beforeTurns = runtime.listActiveTurns();
      expect(beforeTurns).toHaveLength(1);
      const primaryTurnId = beforeTurns[0]!.turnId!;
      expect(beforeTurns[0]!.concurrentFork).toBeUndefined();

      // Primary Main is blocked mid-turn. Dispatch a concurrent fork.
      const fork = await runtime.dispatchConcurrentMainTurn("Quick status check", {
        topicId: "top_alpha",
      });
      expect(fork.turnId).toBeDefined();
      expect(fork.turnId).not.toBe(primaryTurnId);
      expect(fork.entry.kind).toBe("message");
      if (fork.entry.kind === "message") {
        expect(fork.entry.role).toBe("human");
        expect(fork.entry.text).toBe("Quick status check");
      }

      // Both turns appear in listActiveTurns with distinct turnIds.
      const concurrentTurns = runtime.listActiveTurns();
      expect(concurrentTurns).toHaveLength(2);
      expect(concurrentTurns.some((t) => t.turnId === primaryTurnId && !t.concurrentFork)).toBe(
        true,
      );
      expect(
        concurrentTurns.some((t) => t.turnId === fork.turnId && t.concurrentFork === true),
      ).toBe(true);

      // Concurrent fork finishes while Primary Main is still blocked!
      const forkReply = await fork.completion;
      expect(forkReply.kind).toBe("message");
      if (forkReply.kind === "message") {
        expect(forkReply.text).toBe("Quick fork answer.");
      }
      expect(forkReply.refs).toEqual([{ target: fork.entry.id, relation: "replies_to" }]);
      expect(explicitTopics.filter((t) => t === "top_alpha")).toHaveLength(2);

      // Primary Main's active turn MUST still be present!
      const afterForkTurns = runtime.listActiveTurns();
      expect(afterForkTurns).toHaveLength(1);
      expect(afterForkTurns[0]!.turnId).toBe(primaryTurnId);

      // Ephemeral segment had Main supervisor MCP token, concurrent preamble, and was stopped cleanly.
      expect(adapter.startedSegments).toHaveLength(2);
      const forkSegConfig = adapter.startedSegments[1]!;
      expect(forkSegConfig.ownerId).toBe("main");
      expect(forkSegConfig.role).toBe("supervisor");
      expect(forkSegConfig.mcpServer?.bearerToken).toBeTruthy();
      expect(adapter.stoppedSegments.some((s) => s.segmentId === forkSegConfig.segmentId)).toBe(
        true,
      );
      expect(
        adapter.prompts.some(
          (p) =>
            p.segmentId === forkSegConfig.segmentId &&
            p.text.includes(`[Concurrent Main fork at ledger #${fork.entry.seq}:`),
        ),
      ).toBe(true);

      // Only the single persistent Primary Main segment exists in SQLite.
      const persistedSeg = store.ledger.getActiveSegment("main");
      expect(persistedSeg?.id).toBe(adapter.startedSegments[0]!.segmentId);

      // Concurrent turn events all carried the fork's turnId & concurrentFork flag.
      const forkDeltas = events.filter(
        (e) => e.type === "text_delta" && e.turnId === fork.turnId && e.concurrentFork === true,
      );
      expect(forkDeltas.length).toBeGreaterThan(0);

      // Release Primary Main and send the next message — it MUST receive the merged exchange!
      releasePrimary.resolve();
      await primaryPromise;
      await runtime.sendMainMessage("What did we just decide?");

      const thirdPrompt = adapter.prompts.at(-1)!.text;
      expect(thirdPrompt).toContain("[Merged concurrent Main exchange(s) while you were busy:");
      expect(thirdPrompt).toContain(`User (#${fork.entry.seq}): Quick status check`);
      expect(thirdPrompt).toContain(
        `Concurrent Main reply (#${forkReply.seq}) (actions: tasks_create): Quick fork answer.`,
      );
      expect(thirdPrompt).toContain("What did we just decide?");

      // Merge buffer is cleared after being consumed once.
      await runtime.sendMainMessage("One more follow-up");
      const fourthPrompt = adapter.prompts.at(-1)!.text;
      expect(fourthPrompt).not.toContain("[Merged concurrent Main exchange(s)");
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("interruptOwner('main') interrupts both Primary Main and an active concurrent fork", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const bothStarted = deferred();
    let startedCount = 0;

    const adapter = new TrackingMockAdapter(async function* ({ input, signal }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      startedCount += 1;
      if (startedCount === 2) bothStarted.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { kind: "turn_completed", status: "interrupted", finalText: "" };
    });

    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const primaryPromise = runtime.sendMainMessage("Primary blocking");
      await vi.waitFor(() => expect(runtime.hasActiveTurn("main")).toBe(true));
      const fork = await runtime.dispatchConcurrentMainTurn("Fork blocking");
      await bothStarted.promise;

      expect(runtime.listActiveTurns()).toHaveLength(2);
      const res = await runtime.interruptOwner("main");
      expect(res.interrupted).toBe(true);

      await Promise.all([primaryPromise, fork.completion]);
      expect(runtime.listActiveTurns()).toHaveLength(0);
      expect(adapter.interruptedSegments.length).toBeGreaterThanOrEqual(2);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
