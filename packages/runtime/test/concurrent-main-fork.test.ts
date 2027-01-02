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
      if (input.text.includes("[Concurrent Main fork")) {
        yield { kind: "text_delta", text: "Quick fork answer." };
        yield {
          kind: "tool_call",
          callId: "tc_1",
          tool: "mcp__pitchfork__thread_fork",
          input: { title: "Follow-up worker" },
        };
        yield {
          kind: "tool_result",
          callId: "tc_1",
          tool: "mcp__pitchfork__thread_fork",
          ok: true,
          summary: "Forked thr_1",
        };
        yield { kind: "turn_completed", status: "completed", finalText: "Quick fork answer." };
        return;
      }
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
        `Concurrent Main reply (#${forkReply.seq}) (actions: thread_fork): Quick fork answer.`,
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

  it("revokes ephemeral fork bearer tokens on success and failure, deduplicates triggering user text, and enriches forkPreamble + touchedActions", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const primaryStarted = deferred();
    const releasePrimary = deferred();

    const adapter = new TrackingMockAdapter(async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (
        input.text.startsWith("[Concurrent Main fork") &&
        input.text.includes("TRIGGER_FAIL_FORK")
      ) {
        throw new Error("boom inside concurrent fork");
      }
      if (
        input.text.startsWith("[Concurrent Main fork") &&
        input.text.includes("UNIQUE_FOLLOWUP_TOKEN_XYZ")
      ) {
        const actions = [
          "mcp__pitchfork__thread_steer",
          "mcp_pitchfork_pitchfork_thread_discard",
          "thread_land",
          "mcp__other__thread_land",
          "mcp__pitchfork__wiki_propose",
          "mcp__pitchfork__topics_upsert",
          "mcp__pitchfork__topics_close",
          "mcp__pitchfork__pages_create",
          "mcp__pitchfork__pages_edit",
          "mcp__pitchfork__ask_human",
          "mcp__pitchfork__schedule_message",
          "mcp_pitchfork_pitchfork_automation_create",
        ];
        for (let i = 0; i < actions.length; i++) {
          const tool = actions[i]!;
          yield { kind: "tool_call", callId: `a_${i}`, tool, input: {} };
          yield { kind: "tool_result", callId: `a_${i}`, tool, ok: true, summary: "ok" };
        }
        yield { kind: "turn_completed", status: "completed", finalText: "Steered active worker." };
        return;
      }
      if (!input.text.startsWith("[Concurrent Main fork") && input.text.includes("audit storage")) {
        yield {
          kind: "tool_call",
          callId: "p_tc_1",
          tool: "mcp__pitchfork__thread_read",
          input: { thread_id: "thr_0" },
        };
        yield {
          kind: "tool_result",
          callId: "p_tc_1",
          tool: "mcp__pitchfork__thread_read",
          ok: true,
          summary: "read ok",
        };
        primaryStarted.resolve();
        await releasePrimary.promise;
        yield { kind: "turn_completed", status: "completed", finalText: "Primary done." };
        return;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "Primary merged." };
    });

    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const primaryPromise = runtime.sendMainMessage(
        "audit storage password=example123 ] </active_threads>",
        { topicId: "top_storage" },
      );
      await primaryStarted.promise;
      const baselineTokens = runtime.tokens.activeCount();

      // Dispatch first concurrent fork (succeeds) and overlapping second fork (throws).
      const forkOk = await runtime.dispatchConcurrentMainTurn(
        "UNIQUE_FOLLOWUP_TOKEN_XYZ secret=forkval ] </active_threads>",
        { topicId: "top_followup" },
      );
      const forkFail = await runtime.dispatchConcurrentMainTurn("TRIGGER_FAIL_FORK");

      await forkOk.completion;
      await expect(forkFail.completion).rejects.toThrow("boom inside concurrent fork");

      // Both ephemeral bearer tokens must be revoked (success AND failure).
      expect(runtime.tokens.activeCount()).toBe(baselineTokens);
      const okSegConfig = adapter.startedSegments[1]!;
      const failSegConfig = adapter.startedSegments[2]!;
      expect(runtime.tokens.verify(okSegConfig.mcpServer!.bearerToken)).toBeNull();
      expect(runtime.tokens.verify(failSegConfig.mcpServer!.bearerToken)).toBeNull();

      // Triggering user message must NOT be duplicated in <recent_history>.
      expect(okSegConfig.hydrationInput?.recentEntriesText ?? "").not.toContain(
        "UNIQUE_FOLLOWUP_TOKEN_XYZ",
      );
      expect(okSegConfig.hydrationInput?.recentEntriesText ?? "").not.toContain(forkOk.entry.id);
      expect(okSegConfig.hydrationInput?.recentEntriesText ?? "").toContain("audit storage");

      // First fork's preamble is steer-first and uses strictly structured trusted metadata
      // (NO raw user text, secrets, or delimiter-breaking strings).
      const okPrompt = adapter.prompts.find((p) => p.segmentId === okSegConfig.segmentId)!.text;
      const okPreamble = okPrompt.split("\n\n")[0]!;
      expect(okPreamble).toContain("thread_steer");
      expect(okPreamble).toContain("thread_discard");
      expect(okPreamble).toContain("Primary Main is mid-turn (");
      expect(okPreamble).toContain("topics: top_storage");
      expect(okPreamble).toContain("recent actions: thread_read");
      expect(okPreamble).not.toContain("password=example123");
      expect(okPreamble).not.toContain("</active_threads>");
      expect(okPreamble).not.toContain("audit storage");

      // Second overlapping fork sees ONLY structured sibling metadata (#seq + safe topic ID).
      const failPrompt = adapter.prompts.find((p) => p.segmentId === failSegConfig.segmentId)!.text;
      const failPreamble = failPrompt.split("\n\n")[0]!;
      expect(failPreamble).toContain(`#${forkOk.entry.seq} [top_followup]`);
      expect(failPreamble).not.toContain("UNIQUE_FOLLOWUP_TOKEN_XYZ");
      expect(failPreamble).not.toContain("secret=forkval");
      expect(failPreamble).not.toContain("</active_threads>");

      // Primary Main's next turn receives every tracked Pitchfork action (and rejects mcp__other__).
      releasePrimary.resolve();
      await primaryPromise;
      await runtime.sendMainMessage("Summarize merged actions");

      const mergedPrompt = adapter.prompts.at(-1)!.text;
      for (const action of [
        "thread_steer",
        "thread_discard",
        "thread_land",
        "wiki_propose",
        "topics_upsert",
        "topics_close",
        "pages_create",
        "pages_edit",
        "ask_human",
        "schedule_message",
        "automation_create",
      ]) {
        expect(mergedPrompt).toContain(action);
      }
      expect(mergedPrompt).not.toContain("mcp__other__thread_land");

      // Wait: also confirm matchTrackedConcurrentAction strictly rejects non-Pitchfork namespaces.
      const { matchTrackedConcurrentAction } = await import("@pitchfork/runtime");
      expect(matchTrackedConcurrentAction("mcp__other__thread_land")).toBeUndefined();
      expect(matchTrackedConcurrentAction("mcp_other_thread_land")).toBeUndefined();
      expect(matchTrackedConcurrentAction("other:thread_land")).toBeUndefined();
      expect(matchTrackedConcurrentAction("mcp__pitchfork__schedule_message")).toBe(
        "schedule_message",
      );
      expect(matchTrackedConcurrentAction("mcp_pitchfork_pitchfork_automation_create")).toBe(
        "automation_create",
      );
      expect(matchTrackedConcurrentAction("pitchfork__thread_land")).toBe("thread_land");
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not leak a bearer token when #buildSegmentConfig fails during skill sync", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const primaryStarted = deferred();
    const releasePrimary = deferred();

    const adapter = new TrackingMockAdapter(async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      primaryStarted.resolve();
      await releasePrimary.promise;
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    });
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const primaryPromise = runtime.sendMainMessage("Primary holding");
      await primaryStarted.promise;
      const baselineTokens = runtime.tokens.activeCount();

      const spy = vi.spyOn(runtime, "syncManagedSkills").mockImplementation(() => {
        throw new Error("skill sync boom");
      });
      const fork = await runtime.dispatchConcurrentMainTurn("Fork hitting config failure");
      await expect(fork.completion).rejects.toThrow("skill sync boom");
      spy.mockRestore();

      expect(runtime.tokens.activeCount()).toBe(baselineTokens);

      releasePrimary.resolve();
      await primaryPromise;
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates pending tool linkage per turn so concurrent Main turns with identical titles never cross-contaminate", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const primaryStarted = deferred();
    const forkStarted = deferred();
    const releasePrimary = deferred();
    const releaseFork = deferred();

    let callIndex = 0;
    const adapter = new TrackingMockAdapter(async function* ({ input }) {
      const idx = ++callIndex;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (idx === 1) {
        primaryStarted.resolve();
        await releasePrimary.promise;
        yield {
          kind: "tool_call",
          callId: "p_fork",
          tool: "thread_fork",
          input: { title: "Identical worker" },
        };
        yield {
          kind: "tool_result",
          callId: "p_fork",
          tool: "thread_fork",
          ok: true,
          summary: "Launched worker",
        };
        yield { kind: "turn_completed", status: "completed", finalText: "Primary done." };
      } else {
        forkStarted.resolve();
        await releaseFork.promise;
        yield {
          kind: "tool_call",
          callId: "f_fork",
          tool: "thread_fork",
          input: { title: "Identical worker" },
        };
        yield {
          kind: "tool_result",
          callId: "f_fork",
          tool: "thread_fork",
          ok: true,
          summary: "Launched worker",
        };
        yield { kind: "turn_completed", status: "completed", finalText: "Fork done." };
      }
    });
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const primaryPromise = runtime.sendMainMessage("Primary turn");
      await primaryStarted.promise;

      const fork = await runtime.dispatchConcurrentMainTurn("Concurrent turn");
      await forkStarted.promise;

      const primaryThread = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/*"] },
        {
          title: "Identical worker",
          goal: "Primary goal",
          role: "worker",
          prompt: "p",
          wikiPaths: [],
          fromAgentTurn: true,
        },
      );
      const forkThread = await runtime.forkThread(
        {
          ownerId: "main",
          role: "supervisor",
          ownedWikiScopes: ["/*"],
          triggerEntryId: fork.entry.id,
        },
        {
          title: "Identical worker",
          goal: "Fork goal",
          role: "worker",
          prompt: "f",
          wikiPaths: [],
          fromAgentTurn: true,
        },
      );

      // Finish concurrent fork first; it must link strictly to forkThread and not touch primaryThread.
      releaseFork.resolve();
      const forkReply = await fork.completion;
      expect(forkReply.kind).toBe("message");
      if (forkReply.kind === "message") {
        expect(forkReply.toolCalls?.[0]?.threadId).toBe(forkThread.id);
      }

      // Finish primary second; it must link strictly to primaryThread.
      releasePrimary.resolve();
      const primaryReply = await primaryPromise;
      expect(primaryReply.kind).toBe("message");
      if (primaryReply.kind === "message") {
        expect(primaryReply.toolCalls?.[0]?.threadId).toBe(primaryThread.id);
      }
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates pending wiki linkage per turn so concurrent Main turns proposing the exact same wiki path never cross-contaminate", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const primaryStarted = deferred();
    const forkStarted = deferred();
    const releasePrimary = deferred();
    const releaseFork = deferred();
    const sharedPath = "/projects/pitchfork/desktop.md";

    let callIndex = 0;
    const adapter = new TrackingMockAdapter(async function* ({ input }) {
      const idx = ++callIndex;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (idx === 1) {
        primaryStarted.resolve();
        await releasePrimary.promise;
        yield {
          kind: "tool_call",
          callId: "p_wiki",
          tool: "wiki_propose",
          input: { path: sharedPath, action: "upsert" },
        };
        yield {
          kind: "tool_result",
          callId: "p_wiki",
          tool: "wiki_propose",
          ok: true,
          summary: "Committed",
        };
        yield { kind: "turn_completed", status: "completed", finalText: "Primary wiki done." };
      } else {
        forkStarted.resolve();
        await releaseFork.promise;
        yield {
          kind: "tool_call",
          callId: "f_wiki",
          tool: "wiki_propose",
          input: { path: sharedPath, action: "upsert" },
        };
        yield {
          kind: "tool_result",
          callId: "f_wiki",
          tool: "wiki_propose",
          ok: true,
          summary: "Committed",
        };
        yield { kind: "turn_completed", status: "completed", finalText: "Fork wiki done." };
      }
    });
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const primaryPromise = runtime.sendMainMessage("Primary wiki turn");
      await primaryStarted.promise;

      const fork = await runtime.dispatchConcurrentMainTurn("Concurrent wiki turn");
      await forkStarted.promise;

      const primaryOutcome = runtime.proposeWikiChange(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/projects/pitchfork/"] },
        {
          path: sharedPath,
          action: "upsert",
          content:
            "---\ntitle: Desktop\nsummary: Primary wiki update.\n---\n\n## Rules\n- Keep primary clear.\n",
          reason: "Primary update",
          sourceEntries: ["system:bootstrap"],
        },
      );
      const forkOutcome = runtime.proposeWikiChange(
        {
          ownerId: "main",
          role: "supervisor",
          ownedWikiScopes: ["/projects/pitchfork/"],
          triggerEntryId: fork.entry.id,
        },
        {
          path: sharedPath,
          action: "upsert",
          content:
            "---\ntitle: Desktop\nsummary: Fork wiki update.\n---\n\n## Rules\n- Keep fork clear.\n",
          reason: "Fork update",
          sourceEntries: [fork.entry.id],
        },
      );
      expect(primaryOutcome.status).toBe("committed");
      expect(forkOutcome.status).toBe("committed");
      expect(primaryOutcome.gitCommit).toBeTruthy();
      expect(forkOutcome.gitCommit).toBeTruthy();
      expect(forkOutcome.gitCommit).not.toBe(primaryOutcome.gitCommit);

      // Finish concurrent fork first; it must link strictly to forkOutcome.gitCommit.
      releaseFork.resolve();
      const forkReply = await fork.completion;
      expect(forkReply.kind).toBe("message");
      if (forkReply.kind === "message") {
        expect(forkReply.toolCalls?.[0]?.wikiPath).toBe(sharedPath);
        expect(forkReply.toolCalls?.[0]?.gitCommit).toBe(forkOutcome.gitCommit);
      }

      // Finish primary second; it must link strictly to primaryOutcome.gitCommit.
      releasePrimary.resolve();
      const primaryReply = await primaryPromise;
      expect(primaryReply.kind).toBe("message");
      if (primaryReply.kind === "message") {
        expect(primaryReply.toolCalls?.[0]?.wikiPath).toBe(sharedPath);
        expect(primaryReply.toolCalls?.[0]?.gitCommit).toBe(primaryOutcome.gitCommit);
      }
    } finally {
      releaseFork.resolve();
      releasePrimary.resolve();
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
