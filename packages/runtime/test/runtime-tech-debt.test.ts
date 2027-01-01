import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ActiveSegment,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SteerInput,
  ThreadRecord,
  TurnInput,
} from "@pitchfork/core";
import {
  buildMainHydrationContext,
  buildSystemInstructions,
  buildThreadHydrationContext,
  ConcurrentMainTracker,
  hasWorktreeProgressAsync,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
  shouldWatchLocalWorker,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-rt-debt-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

const MAIN_CLAIMS = { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: [] };

class InjectSteerMockAdapter implements ProviderAdapter {
  readonly steerCalls: SteerInput[] = [];
  readonly sendCalls: TurnInput[] = [];
  #seq = 0;

  constructor(
    private readonly opts: {
      onSend: (input: TurnInput) => AsyncIterable<CanonicalEvent>;
      onSteer: (input: SteerInput) => AsyncIterable<CanonicalEvent>;
    },
  ) {}

  id(): string {
    return "mock-inject";
  }

  capabilities(): ProviderCapabilities {
    return {
      supportsResume: true,
      supportsNativeCompaction: false,
      supportsModelSwitch: true,
      supportsSteer: true,
      steerMode: "inject",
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
      providerId: "mock-inject",
      nativeSessionId: `ses_${++this.#seq}`,
    };
  }

  async resumeSegment(_seg: unknown, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(_active: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    this.sendCalls.push(input);
    yield* this.opts.onSend(input);
  }

  steerTurn(_active: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    this.steerCalls.push(input);
    return this.opts.onSteer(input);
  }

  async resolveInteraction(): Promise<void> {}
  async stopSegment(): Promise<void> {}
}

describe("Runtime tech-debt fixes", () => {
  it("steerThread in inject mode does not spawn a duplicate active turn and cleans up by exact turnId", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const turnStarted = deferred();
    const releaseTurn = deferred();
    const steerAcked = deferred();
    const activeTurnCountsDuringSteer: number[] = [];

    const adapter = new InjectSteerMockAdapter({
      onSend: async function* (input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: "working " };
        turnStarted.resolve();
        await releaseTurn.promise;
        yield { kind: "turn_completed", status: "completed", finalText: "working done" };
      },
      onSteer: async function* (input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: "[steered] " };
        steerAcked.resolve();
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock-inject" }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Inject steer target",
        goal: "Keep one active turn",
        role: "worker",
        prompt: "run long task",
        wikiPaths: [],
      });

      await turnStarted.promise;
      const before = runtime.listActiveTurns();
      expect(before).toHaveLength(1);
      const originalTurnId = before[0]!.turnId!;

      const steerRes = await runtime.steerThread(MAIN_CLAIMS, child.id, "adjust course", true);
      expect(steerRes.mode).toBe("steer");

      await steerAcked.promise;
      activeTurnCountsDuringSteer.push(runtime.listActiveTurns().length);
      expect(activeTurnCountsDuringSteer).toEqual([1]);
      expect(runtime.listActiveTurns()[0]!.turnId).toBe(originalTurnId);

      releaseTurn.resolve();
      await runtime.waitForThreads([child.id], 2_000);
      expect(runtime.listActiveTurns()).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("steerThread falls back to queued delivery when steerTurn throws mid-call", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const turnStarted = deferred();
    const releaseFirst = deferred();

    const adapter = new InjectSteerMockAdapter({
      onSend: async function* (input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text.includes("first")) {
          turnStarted.resolve();
          await releaseFirst.promise;
        }
        yield { kind: "turn_completed", status: "completed", finalText: `ok:${input.text}` };
      },
      onSteer: () => {
        throw new Error("turn already ended");
      },
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock-inject" }),
    });

    try {
      const child = await runtime.forkThread(MAIN_CLAIMS, {
        title: "Steer fallback worker",
        goal: "Fallback cleanly",
        role: "worker",
        prompt: "first turn",
        wikiPaths: [],
      });

      await turnStarted.promise;
      const steerRes = await runtime.steerThread(MAIN_CLAIMS, child.id, "second turn", true);
      expect(steerRes.mode).toBe("queue");

      releaseFirst.resolve();
      await vi.waitFor(() => {
        expect(adapter.sendCalls.some((c) => c.text.includes("second turn"))).toBe(true);
      });
      await runtime.waitForThreads([child.id], 2_000);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("budgets buildThreadHydrationContext and replaces magic sentinel strings with structured fields", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);

    try {
      const mainEmpty = buildMainHydrationContext(
        store.ledger,
        resolveRuntimeConfig({ defaultProvider: "mock" }),
      );
      expect(mainEmpty.recentEntriesText).toBe("");
      expect(mainEmpty.activeThreadsSummary).toBe("");
      expect(mainEmpty.isEmptyLedger).toBe(true);
      expect(mainEmpty.hasActiveThreads).toBe(false);

      const logPath = store.threadLogs.allocateLogPath("thr_budget", "seg_budget");
      const forkEntry = store.ledger.appendEntry({
        kind: "thread_fork",
        actor: "supervisor",
        parentId: "main",
        threadId: "thr_budget" as never,
        role: "worker",
        provider: "mock",
        title: "Chatty worker",
        goal: "Stay within budget",
        wikiPaths: [],
        wikiCommit: "000000000000",
      });
      const thread: ThreadRecord = store.ledger.createThread({
        id: "thr_budget" as never,
        parentId: "main",
        forkRef: forkEntry.id,
        role: "worker",
        title: "Chatty worker",
        goal: "Stay within budget",
        wikiPaths: [],
        wikiCommit: "000000000000",
        involvement: "check-in",
        logPath,
        status: "active",
      });

      const emptyCtx = buildThreadHydrationContext(store.ledger, store.threadLogs, thread);
      expect(emptyCtx.recentEntriesText).toBe("");
      expect(emptyCtx.activeThreadsSummary).toBe("");
      expect(emptyCtx.isNewThread).toBe(true);
      expect(emptyCtx.hasActiveThreads).toBe(false);

      for (let i = 1; i <= 10; i++) {
        store.threadLogs.appendEvent(logPath, {
          kind: "message",
          actor: "assistant",
          text: `msg-${i} ${"x".repeat(40)}`,
        });
      }

      const budgeted = buildThreadHydrationContext(
        store.ledger,
        store.threadLogs,
        thread,
        undefined,
        undefined,
        { hydrationCharBudget: 140 },
      );
      expect(budgeted.isNewThread).toBeUndefined();
      expect(budgeted.omittedHistoryCount).toBeGreaterThan(0);
      expect(budgeted.recentEntriesText).toContain("msg-10");
      expect(budgeted.recentEntriesText).not.toContain("msg-1 ");
      expect(budgeted.recentEntriesText.length).toBeLessThanOrEqual(160);
    } finally {
      store.close();
    }
  });

  it("memoizes treeMap and mounted wiki bundles by wikiCommit in buildSystemInstructions", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const treeSpy = vi.spyOn(wiki, "formatTreeMap");
    const bundleSpy = vi.spyOn(wiki, "composeMountedNodes");

    const first = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    });
    const second = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    });

    expect(first.instructions).toBe(second.instructions);
    expect(treeSpy).toHaveBeenCalledTimes(1);
    expect(bundleSpy).toHaveBeenCalledTimes(1);

    // Committing a wiki change invalidates the cache.
    const existingRaw = wiki.readRaw("/root.md")!;
    wiki.applyCommit("upsert", "/root.md", `${existingRaw}\n- Cache invalidation marker\n`, {
      actor: "test",
      reason: "update root",
      sourceEntries: [],
    });

    const third = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    });
    expect(third.instructions).toContain("Cache invalidation marker");
    expect(treeSpy).toHaveBeenCalledTimes(2);
    expect(bundleSpy).toHaveBeenCalledTimes(2);
  });

  it("ConcurrentMainTracker emits overflow notice, records error replySeq, and recovers unmerged replies on restart", async () => {
    const tracker = new ConcurrentMainTracker(2);
    tracker.recordMerge({
      userSeq: 1,
      userText: "one",
      replySeq: 2,
      replySummary: "r1",
      actions: [],
    });
    tracker.recordMerge({
      userSeq: 3,
      userText: "two",
      replySeq: 4,
      replySummary: "r2",
      actions: [],
    });
    tracker.recordMerge({
      userSeq: 5,
      userText: "three",
      replySeq: 6,
      replySummary: "r3",
      actions: [],
    });

    expect(tracker.pendingCount).toBe(2);
    expect(tracker.omittedCount).toBe(1);
    const prefix = tracker.consumePendingPrefix();
    expect(prefix).toContain("[1 earlier concurrent exchange omitted]");
    expect(prefix).toContain("User (#3): two");
    expect(prefix).toContain("User (#5): three");
    expect(tracker.consumePendingPrefix()).toBe("");

    // Recover unmerged concurrent reply from ledger after simulated restart mid-turn.
    const dir = makeTempDir();
    const store = openDataStore(dir);
    try {
      store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "primary q",
      });
      const forkHuman = store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "concurrent q",
      });
      const forkReply = store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "assistant",
        text: "concurrent answer",
        provider: "mock",
        refs: [{ target: forkHuman.id, relation: "replies_to" }],
      });

      const recovered = tracker.recoverFromLedger(store.ledger);
      expect(recovered).toBe(1);
      const recoveredPrefix = tracker.consumePendingPrefix();
      expect(recoveredPrefix).toContain(`User (#${forkHuman.seq}): concurrent q`);
      expect(recoveredPrefix).toContain(
        `Concurrent Main reply (#${forkReply.seq}): concurrent answer`,
      );
    } finally {
      store.close();
    }

    // Error push in dispatchConcurrentMainTurn includes replySeq.
    const dir2 = makeTempDir();
    const store2 = openDataStore(dir2);
    const providers = new ProviderRegistry();
    const failingAdapter = new InjectSteerMockAdapter({
      onSend: async function* (input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        throw new Error("boom during fork");
      },
      onSteer: async function* () {},
    });
    providers.register(failingAdapter);
    const runtime = new PitchforkRuntime({
      store: store2,
      providers,
      wiki: new GitWikiStore(path.join(dir2, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock-inject" }),
    });
    try {
      const fork = await runtime.dispatchConcurrentMainTurn("failing fork");
      await expect(fork.completion).rejects.toThrow("boom during fork");

      // Next Main turn should receive a merge line with a numeric `#seq` (never `pending`).
      const entries = store2.ledger.readTail(10);
      const errReply = entries.find(
        (e) =>
          e.kind === "message" &&
          e.role === "assistant" &&
          e.refs?.some((r) => r.target === fork.entry.id && r.relation === "replies_to"),
      );
      expect(errReply).toBeDefined();
      expect(errReply!.seq).toBeGreaterThan(fork.entry.seq);
    } finally {
      await runtime.shutdown();
      store2.close();
    }
  });

  it("generalizes shouldWatchLocalWorker to all local providers and checks git progress asynchronously", async () => {
    const baseThread = {
      role: "worker" as const,
      interactive: false,
      host: "local",
    } as ThreadRecord;

    expect(shouldWatchLocalWorker(baseThread, { workerWatchdogEnabled: true })).toBe(true);
    expect(
      shouldWatchLocalWorker(
        { ...baseThread, host: "remote-box" },
        { workerWatchdogEnabled: true },
      ),
    ).toBe(false);
    expect(
      shouldWatchLocalWorker({ ...baseThread, interactive: true }, { workerWatchdogEnabled: true }),
    ).toBe(false);
    expect(
      shouldWatchLocalWorker({ ...baseThread, role: "reviewer" }, { workerWatchdogEnabled: true }),
    ).toBe(false);

    const repo = makeTempDir("pitchfork-wt-async-");
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();

    expect(await hasWorktreeProgressAsync(repo, baseSha)).toBe(false);
    fs.writeFileSync(path.join(repo, "b.txt"), "dirty\n");
    expect(await hasWorktreeProgressAsync(repo, baseSha)).toBe(true);
  });
});
