import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ThreadId } from "@pitchfork/core";
import {
  buildSystemInstructions,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-runtime-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeSampleRepo(dir: string): string {
  const repoDir = path.join(dir, "sample-repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  return repoDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@pitchfork/runtime and PitchforkMcpServer", () => {
  it("interrupts an in-flight turn in place, keeping the same segment active for the next turn", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    let releaseTurn: (() => void) | null = null;
    let turns = 0;
    const mock = new MockProviderAdapter("mock", async function* ({ input }) {
      turns++;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (input.text === "hang") {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
        yield { kind: "turn_completed", status: "completed" };
        return;
      }
      yield { kind: "text_delta", text: `echo:${input.text}` };
      yield { kind: "turn_completed", status: "completed", finalText: `echo:${input.text}` };
    });
    providers.register(mock);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    try {
      await runtime.sendMainMessage("warmup");
      const segmentId = store.ledger.getActiveSegment("main")?.id;
      expect(segmentId).toBeDefined();
      expect(store.ledger.readTail(50, ["segment_sealed"])).toHaveLength(0);

      const hung = runtime.sendMainMessage("hang");
      await new Promise((resolve) => setTimeout(resolve, 20));
      const result = await runtime.interruptOwner("main");
      expect(result.interrupted).toBe(true);
      expect(mock.interruptedTurns).toHaveLength(1);
      releaseTurn?.();
      await hung;

      // The segment stays untouched: still active, never stopped, and no seal entry.
      expect(store.ledger.getActiveSegment("main")?.id).toBe(segmentId);
      expect(store.ledger.readTail(50, ["segment_sealed"])).toHaveLength(0);
      expect(mock.stoppedSegments).toHaveLength(0);

      // The next message continues on the same segment without re-hydration.
      const after = await runtime.sendMainMessage("again");
      expect(after.kind === "message" && after.text).toBe("echo:again");
      expect(store.ledger.getActiveSegment("main")?.id).toBe(segmentId);
      expect(mock.startedConfigs).toHaveLength(1);
      expect(turns).toBe(3);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("resolves concurrent fork references and tree capacity after before_fork yields", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock", maxDescendantsPerTree: 3 }),
    });
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    const input = {
      role: "supervisor",
      title: "",
      goal: "",
      interactive: true,
      prompt: "",
      wikiPaths: [],
    } as const;
    // Both calls enter the hook before either continuation can run.
    runtime.onHook("thread.before_fork", async () => undefined);
    try {
      const roots = await Promise.all([
        runtime.forkThread(main, input),
        runtime.forkThread(main, input),
      ]);
      for (const root of roots) {
        const seq = Number(root.forkRef.split("#")[1]);
        expect(root.forkRef).toBe(`ledger#${seq}`);
        expect(store.ledger.getEntryBySeq(seq)).toMatchObject({
          kind: "thread_fork",
          threadId: root.id,
        });
      }

      const parent = roots[0];
      const caller = { ...main, ownerId: parent.id };
      const results = await Promise.allSettled(
        Array.from({ length: 3 }, () => runtime.forkThread(caller, input)),
      );
      const children = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      expect(children).toHaveLength(2);
      expect(results).toContainEqual({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("Max descendants per tree reached"),
        }),
      });
      expect(store.ledger.listSubtree(parent.id)).toHaveLength(3);
      const events = store.threadLogs.readEvents(parent.logPath);
      expect(events.filter((event) => event.kind === "thread_fork")).toHaveLength(2);
      for (const child of children) {
        const event = events.find(
          (event) => event.kind === "thread_fork" && event.childId === child.id,
        );
        expect(child.forkRef).toBe(`${parent.id}#${event?.seq}`);
      }
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("keeps overlapping sends active through the last turn and frees idle chat capacity", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "first") await first.promise;
        else {
          started.resolve();
          await second.promise;
        }
        yield { kind: "turn_completed", status: "completed" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock", maxActiveThreads: 1 }),
    });
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    const input = {
      role: "worker",
      title: "",
      goal: "",
      interactive: true,
      prompt: "",
      wikiPaths: [],
    } as const;
    try {
      const chat = await runtime.forkThread(main, input);
      const idle = await runtime.forkThread(main, input);
      expect(store.ledger.countActiveThreads()).toBe(0);
      const unsubscribe = runtime.onHook("thread.before_fork", async () => {
        await runtime.sendThreadMessage(chat.id, "first", undefined, "async");
        return undefined;
      });
      await expect(runtime.forkThread(main, { ...input, prompt: "race" })).rejects.toThrow(
        "Active thread limit",
      );
      unsubscribe();
      expect(store.ledger.listThreads()).toHaveLength(2);
      const events = store.threadLogs.countEvents(idle.logPath);
      await expect(runtime.sendThreadMessage(idle.id, "blocked")).rejects.toThrow(
        "Active thread limit",
      );
      await expect(runtime.steerThread(main, idle.id, "blocked")).rejects.toThrow(
        "Active thread limit",
      );
      expect(store.threadLogs.countEvents(idle.logPath)).toBe(events);
      expect(store.ledger.getThread(idle.id)?.status).toBe("waiting_human");
      await runtime.sendThreadMessage(chat.id, "second", undefined, "async");
      const waiter = runtime.waitForThreads([chat.id]);
      first.resolve();
      await started.promise;
      expect(store.ledger.getThread(chat.id)?.status).toBe("active");
      await expect(runtime.forkThread(main, input)).rejects.toThrow("Active thread limit");
      second.resolve();
      expect(await waiter).toMatchObject([{ status: "ready_to_land" }]);
      expect(store.ledger.countActiveThreads()).toBe(0);
      await runtime.forkThread(main, input);
    } finally {
      first.resolve();
      second.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("records idle steering failures and warns when failure recording itself fails", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        throw new Error("steering failed");
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const chat = await runtime.forkThread(main, {
        role: "worker",
        title: "",
        goal: "",
        interactive: true,
        prompt: "",
        wikiPaths: [],
      });
      await runtime.steerThread(main, chat.id, "continue");
      expect(await runtime.waitForThreads([chat.id])).toMatchObject([{ status: "failed" }]);
      expect(store.threadLogs.readEvents(chat.logPath)).toContainEqual(
        expect.objectContaining({ kind: "error", message: "steering failed" }),
      );
      const update = store.ledger.updateThread.bind(store.ledger);
      vi.spyOn(store.ledger, "updateThread").mockImplementation((id, patch) => {
        if (patch.status === "failed") throw new Error("write failed");
        return update(id, patch);
      });
      await runtime.steerThread(main, chat.id, "retry");
      await vi.waitFor(() =>
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("write failed")),
      );
    } finally {
      warning.mockRestore();
      await runtime.shutdown();
      store.close();
    }
  });

  it("keeps blank interactive threads idle across restart and runs silent follow-ups until sealed", async () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    const mock = new MockProviderAdapter("mock");
    providers.register(mock);
    const config = resolveRuntimeConfig({ defaultProvider: "mock", wakeupDebounceMs: 0 });
    const start = () =>
      new PitchforkRuntime({ store: openDataStore(dir), wiki, providers, config });
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    const input = {
      role: "worker",
      title: "",
      goal: "",
      interactive: true,
      prompt: "",
      model: "side",
      wikiPaths: ["/root.md"],
      wakeTier: "urgent",
      origin: "reflection",
    } as const;
    let runtime = start();
    try {
      await expect(runtime.forkThread(main, { ...input, interactive: false })).rejects.toThrow(
        "required",
      );
      const blank = await runtime.forkThread(main, input);
      expect(blank).toMatchObject({
        interactive: true,
        status: "waiting_human",
        wakeTier: "silent",
        origin: "interactive",
      });
      expect(runtime.store.threadLogs.countEvents(blank.logPath)).toBe(0);
      expect(runtime.store.ledger.getActiveSegment(blank.id)).toMatchObject({
        model: "side",
        provider: "mock",
      });
      await runtime.shutdown();
      runtime.store.close();
      runtime = start();
      expect(runtime.recoverOnStartup().interruptedThreads).toBe(0);
      expect(runtime.store.ledger.getThread(blank.id)).toEqual(blank);
      await runtime.sendThreadMessage(blank.id, "first");
      await runtime.sendThreadMessage(blank.id, "second");
      expect(mock.resumedSegments).toHaveLength(1);
      expect(
        runtime.store.threadLogs
          .readEvents(blank.logPath)
          .filter((e) => e.kind === "message")
          .map((e) => e.text),
      ).toEqual(["first", "[mock] echo: first", "second", "[mock] echo: second"]);
      const prompted = await runtime.forkThread(main, {
        ...input,
        prompt: " First line\nSecond line ",
      });
      expect(prompted).toMatchObject({
        title: "First line",
        wakeTier: "silent",
        origin: "interactive",
      });
      await vi.waitFor(() =>
        expect(runtime.store.ledger.getThread(prompted.id)?.status).toBe("ready_to_land"),
      );
      expect(runtime.store.threadLogs.readEvents(prompted.logPath)[0]).toMatchObject({
        actor: "human",
        text: "First line\nSecond line",
      });
      expect(runtime.store.ledger.getThread(blank.id)?.status).toBe("ready_to_land");
      expect(runtime.store.ledger.getActiveSegment("main")).toBeNull();
      runtime.store.threadLogs.appendEvent(prompted.logPath, {
        kind: "tool_result",
        callId: "last",
        tool: "status",
        ok: true,
        summary: "Done",
      });
      const landed = await runtime.closeInteractiveThread(prompted.id);
      expect(landed).toMatchObject({
        status: "landed",
        landSummary: "[mock] echo: First line Second line",
      });
      expect(runtime.store.threadLogs.isSealed(prompted.logPath)).toBe(true);
      await expect(runtime.closeInteractiveThread(prompted.id)).rejects.toThrow("already sealed");
      expect(runtime.store.ledger.readTail(10, ["thread_land"])).toMatchObject([
        { threadId: prompted.id, summary: landed.landSummary },
      ]);
      expect(runtime.store.ledger.listInboxItems()).toEqual([]);
      expect(runtime.store.ledger.getActiveSegment("main")).toBeNull();
      await runtime.discardThread(main, blank.id, "done");
      await expect(runtime.sendThreadMessage(blank.id, "after discard")).rejects.toThrow("sealed");
      const worker = await runtime.forkThread(main, {
        role: "worker",
        title: "Review",
        goal: "Review",
        prompt: "Review",
        wikiPaths: [],
      });
      await expect(runtime.closeInteractiveThread(worker.id)).rejects.toThrow("Only interactive");
      await runtime.discardThread(main, worker.id, "done");
    } finally {
      await runtime.shutdown();
      runtime.store.close();
    }
  });

  it("defaults interactive Branches to supervisor, exposes interactive in before_fork, and requires child workers sealed before closing", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", autoWakeSupervisors: false }),
    });
    const seenContexts: { readonly role: string; readonly interactive?: boolean }[] = [];
    const unsub = runtime.onHook("thread.before_fork", (ctx) => {
      seenContexts.push({
        role: ctx.role,
        ...(ctx.interactive !== undefined ? { interactive: ctx.interactive } : {}),
      });
      return undefined;
    });
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    try {
      const branch = await runtime.forkThread(main, {
        interactive: true,
        prompt: "",
        wikiPaths: ["/root.md"],
      });
      expect(branch.role).toBe("supervisor");
      expect(branch.interactive).toBe(true);
      expect(seenContexts[0]).toEqual({ role: "supervisor", interactive: true });

      const branchClaims = {
        ownerId: branch.id,
        role: branch.role,
        ownedWikiScopes: ["/"],
      } as const;
      const child = await runtime.forkThread(branchClaims, {
        role: "worker",
        title: "Branch child",
        goal: "Run subtask",
        prompt: "Do the work",
        wikiPaths: ["/root.md"],
      });
      expect(child.parentId).toBe(branch.id);
      expect(child.role).toBe("worker");
      expect(seenContexts[1]).toEqual({ role: "worker" });
      await runtime.waitForThreads([child.id], 3_000);

      await expect(runtime.closeInteractiveThread(branch.id, "Too early")).rejects.toThrow(
        "still unsealed",
      );
      expect(store.ledger.getThread(branch.id)?.status).not.toBe("landed");

      await runtime.landThread(branchClaims, {
        threadId: child.id,
        summary: "Subtask verified",
      });

      const closed = await runtime.closeInteractiveThread(branch.id, "All done");
      expect(closed).toMatchObject({
        id: branch.id,
        role: "supervisor",
        status: "landed",
        landSummary: "All done",
      });
      expect(store.threadLogs.isSealed(branch.logPath)).toBe(true);
    } finally {
      unsub();
      await runtime.shutdown();
      store.close();
    }
  });

  it("runs continuous main chat, isolates main tool traces to Tier B, and hydrates deterministically across provider switches and /new", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();

    const agy = new MockProviderAdapter("antigravity", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "tool_call", callId: "tc_1", tool: "wiki_tree", input: {} };
      yield {
        kind: "tool_result",
        callId: "tc_1",
        tool: "wiki_tree",
        ok: true,
        summary: "2 wiki nodes",
        output: "/root.md\n/skills/wiki-maintenance.md",
      };
      yield { kind: "text_delta", text: `Handled on antigravity: ${input.text}` };
      yield { kind: "turn_completed", status: "completed" };
    });
    const codex = new MockProviderAdapter("codex");
    providers.register(agy);
    providers.register(codex);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "antigravity" }),
    });

    const reply1 = await runtime.sendMainMessage("Check the wiki structure.");
    expect(reply1.kind).toBe("message");
    if (reply1.kind !== "message") throw new Error("unexpected");
    expect(reply1.role).toBe("assistant");
    expect(reply1.text).toBe("Handled on antigravity: Check the wiki structure.");
    expect(reply1.traceRef).toMatch(/^segments\/\d{4}\/\d{2}\/seg_.*\.jsonl#1-2$/);

    // Main ledger holds ONLY human + assistant messages, zero raw tool calls.
    const mainEntries = store.ledger.readTail(10);
    expect(mainEntries.map((e) => e.kind)).toEqual(["message", "message"]);

    // Switch provider from antigravity -> codex: seals old segment and deterministically hydrates Codex.
    await runtime.switchProvider("main", "codex", "gpt-5.4");
    const reply2 = await runtime.sendMainMessage("Continue on codex.");
    expect(reply2.kind === "message" && reply2.provider).toBe("codex");

    expect(codex.startedConfigs).toHaveLength(1);
    const codexHydration = codex.startedConfigs[0]!.hydrationInput!;
    expect(codexHydration.recentEntriesText).toContain("Check the wiki structure.");
    expect(codexHydration.recentEntriesText).toContain("Handled on antigravity");
    expect(codex.startedConfigs[0]!.systemInstructions).toContain("/root.md");
    expect(codex.startedConfigs[0]!.systemInstructions).toContain("/skills/wiki-maintenance.md");

    // Manual reset (/new or /clear) seals current Codex segment and starts a fresh hydrated Codex segment.
    await runtime.resetSegment("main");
    expect(store.ledger.listSegments("main")).toHaveLength(3);
    expect(store.ledger.readTail(10, ["segment_sealed"])).toHaveLength(2);

    await runtime.shutdown();
    store.close();
  });

  it("resumes native sessions on daemon restart first, expires orphaned provider approvals, and falls back to fresh hydration if resume fails", async () => {
    const dir = makeTempDir();
    const store1 = openDataStore(dir);
    const wiki1 = new GitWikiStore(path.join(dir, "wiki"));
    const providers1 = new ProviderRegistry();
    providers1.register(new MockProviderAdapter("codex"));

    const rt1 = new PitchforkRuntime({
      store: store1,
      wiki: wiki1,
      providers: providers1,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    await rt1.sendMainMessage("Before restart.");
    const activeSeg = store1.ledger.getActiveSegment("main")!;
    expect(activeSeg.nativeSessionId).toBe("codex_ses_1");

    // Simulate an orphaned pending provider approval left behind by a crash.
    const orphanApproval = store1.ledger.createApproval({
      threadId: "main",
      segmentId: activeSeg.id,
      source: "provider",
      request: { kind: "approval", subject: "command", title: "Restart service" },
    });
    store1.close();

    // Cold restart #1: resume succeeds -> keeps exact same segment and expires orphaned approval.
    const store2 = openDataStore(dir);
    const wiki2 = new GitWikiStore(path.join(dir, "wiki"));
    const codex2 = new MockProviderAdapter("codex");
    const providers2 = new ProviderRegistry();
    providers2.register(codex2);

    const rt2 = new PitchforkRuntime({
      store: store2,
      wiki: wiki2,
      providers: providers2,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    const recovery = rt2.recoverOnStartup();
    expect(recovery.expiredApprovals).toBe(1);
    expect(store2.ledger.getApproval(orphanApproval.id)?.status).toBe("expired");

    await rt2.sendMainMessage("After clean restart.");
    expect(codex2.resumedSegments).toHaveLength(1);
    expect(codex2.resumedSegments[0]!.segment.nativeSessionId).toBe("codex_ses_1");
    expect(codex2.startedConfigs).toHaveLength(0);
    store2.close();

    // Cold restart #2: resume fails -> seals old segment and deterministically hydrates fresh segment.
    const store3 = openDataStore(dir);
    const wiki3 = new GitWikiStore(path.join(dir, "wiki"));
    const codex3 = new MockProviderAdapter("codex");
    codex3.failResume = true;
    const providers3 = new ProviderRegistry();
    providers3.register(codex3);

    const rt3 = new PitchforkRuntime({
      store: store3,
      wiki: wiki3,
      providers: providers3,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    await rt3.sendMainMessage("After stale session.");
    expect(codex3.resumedSegments).toHaveLength(1);
    expect(codex3.startedConfigs).toHaveLength(1);
    expect(store3.ledger.getSegment(activeSeg.id)?.sealReason).toBe("resume_failed");
    expect(codex3.startedConfigs[0]!.hydrationInput?.recentEntriesText).toContain(
      "Before restart.",
    );

    await rt3.shutdown();
    store3.close();
  });

  it("requires a landed sibling reviewer with passing checks for the specific target", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const release = Promise.withResolvers<void>();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "hold") await release.promise;
        yield { kind: "turn_completed", status: "completed" };
      }),
    );
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    const input = {
      title: "audit",
      goal: "audit",
      prompt: "audit",
      wikiPaths: [],
      role: "reviewer",
    } as const;
    const checks = [{ name: "audit", passed: true }];
    try {
      const parent = await runtime.forkThread(main, { ...input, role: "supervisor" });
      const lead = { ...main, ownerId: parent.id };
      const target = await runtime.forkThread(lead, { ...input, role: "worker" });
      const cite = (reviewerThreadId: ThreadId, threadId = target.id) =>
        runtime.landThread(lead, {
          threadId,
          summary: "verified",
          verification: { checks: [], wikiPaths: [], reviewerThreadId },
        });
      const reviewer = await runtime.forkThread(lead, { ...input, prompt: "hold" });
      expect(store.ledger.getThread(reviewer.id)?.status).toBe("active");
      await expect(cite(reviewer.id)).rejects.toThrow("Invalid reviewerThreadId");
      release.resolve();
      await runtime.waitForThreads([target.id, reviewer.id]);
      await expect(cite(reviewer.id, reviewer.id)).rejects.toThrow("Invalid reviewerThreadId");
      await expect(cite(reviewer.id)).rejects.toThrow("Invalid reviewerThreadId");
      await runtime.discardThread(lead, reviewer.id, "abandoned");
      await expect(cite(reviewer.id)).rejects.toThrow("Invalid reviewerThreadId");

      const outside = await runtime.forkThread(main, input);
      await runtime.waitForThreads([outside.id]);
      await expect(
        runtime.landThread(main, {
          threadId: outside.id,
          summary: "unrelated",
          verification: {
            checks,
            wikiPaths: [],
            reviewedThreadId: target.id,
            reviewedRevision: runtime.getThreadReview(target.id).revision,
          },
        }),
      ).rejects.toThrow("Invalid reviewedThreadId");
      await runtime.landThread(main, {
        threadId: outside.id,
        summary: "other review",
        verification: { checks, wikiPaths: [] },
      });
      await expect(cite(outside.id)).rejects.toThrow("Invalid reviewerThreadId");

      for (const proof of [
        { checks, reviewedThreadId: reviewer.id },
        { checks: [], reviewedThreadId: target.id },
        { checks: [...checks, { name: "failed", passed: false }], reviewedThreadId: target.id },
      ]) {
        const invalid = await runtime.forkThread(lead, input);
        await runtime.waitForThreads([invalid.id]);
        await runtime.landThread(lead, {
          threadId: invalid.id,
          summary: "record findings",
          verification: {
            ...proof,
            wikiPaths: [],
            reviewedRevision: runtime.getThreadReview(proof.reviewedThreadId).revision,
          },
        });
        await expect(cite(invalid.id)).rejects.toThrow("Invalid reviewerThreadId");
      }
      expect(store.threadLogs.isSealed(target.logPath)).toBe(false);
      const stale = await runtime.forkThread(lead, input);
      await runtime.waitForThreads([stale.id]);
      const inspected = await runtime.readThreadFormatted(target.id, { includeRevision: true });
      expect(inspected.revision).toBe(runtime.getThreadReview(target.id).revision);
      const approve = (reviewedRevision?: string) =>
        runtime.landThread(lead, {
          threadId: stale.id,
          summary: "review",
          verification: {
            checks,
            wikiPaths: [],
            reviewedThreadId: target.id,
            ...(reviewedRevision !== undefined ? { reviewedRevision } : {}),
          },
        });
      await expect(approve()).rejects.toThrow("reviewedRevision");
      await expect(approve("forged")).rejects.toThrow("Stale review");
      store.threadLogs.appendEvent(target.logPath, {
        kind: "message",
        actor: "assistant",
        text: "changed before reviewer landing",
      });
      await expect(approve(inspected.revision)).rejects.toThrow("Stale review");
      expect(store.threadLogs.isSealed(stale.logPath)).toBe(false);
      const before = runtime.getThreadReview(target.id);
      const landed = await approve(before.revision);
      expect(landed.verification?.reviewedRevision).toBe(before.revision);
      store.threadLogs.appendEvent(target.logPath, {
        kind: "message",
        actor: "assistant",
        text: "new evidence",
      });
      const after = runtime.getThreadReview(target.id);
      expect(after.thread).toEqual(before.thread);
      expect(after.summary).toBe("new evidence");
      expect(after.revision).not.toBe(before.revision);
      await expect(cite(stale.id)).rejects.toThrow("Stale review");
      await expect(
        runtime.landThread(lead, {
          threadId: target.id,
          summary: "fresh UI",
          expectedRevision: after.revision,
          verification: { checks: [], wikiPaths: [], reviewerThreadId: stale.id },
        }),
      ).rejects.toThrow("Stale review");
      expect(store.threadLogs.isSealed(target.logPath)).toBe(false);

      const valid = await runtime.forkThread(lead, input);
      await runtime.waitForThreads([valid.id]);
      await runtime.landThread(lead, {
        threadId: valid.id,
        summary: "approved",
        verification: {
          checks,
          wikiPaths: [],
          reviewedThreadId: target.id,
          reviewedRevision: after.revision,
        },
      });
      const mounted = wiki.composeMountedNodes([]);
      vi.spyOn(wiki, "composeMountedNodes").mockReturnValue({
        ...mounted,
        requiresVerification: true,
      });
      await expect(
        runtime.landThread(lead, { threadId: target.id, summary: "no proof" }),
      ).rejects.toThrow("Verification required");
      await expect(cite(valid.id)).resolves.toMatchObject({
        status: "landed",
        verification: { reviewerThreadId: valid.id },
      });
    } finally {
      release.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it("binds git worktree reviewer verdicts to both baseTree and candidateTree SHAs and allows only structured humanOverride", async () => {
    const dir = makeTempDir();
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", defaultCwd: repoDir }),
    });
    const main = { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: ["/"] };
    try {
      const target = await runtime.forkThread(main, {
        title: "Worktree change",
        goal: "Edit app.ts",
        role: "worker",
        prompt: "Change v to 2",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([target.id]);
      const wtDir = runtime.getManagedWorktree(target.id)!.worktreeDir;
      fs.writeFileSync(path.join(wtDir, "app.ts"), "export const v = 2;\n", "utf8");

      const inspected = await runtime.readThreadFormatted(target.id, { includeRevision: true });
      expect(inspected.baseTree).toMatch(/^[0-9a-f]{40,64}$/);
      expect(inspected.candidateTree).toMatch(/^[0-9a-f]{40,64}$/);
      expect(inspected.baseTree).not.toBe(inspected.candidateTree);

      const reviewer = await runtime.forkThread(main, {
        title: "Review change",
        goal: "Inspect diff",
        role: "reviewer",
        prompt: "Review",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
      });
      await runtime.waitForThreads([reviewer.id]);

      // Missing tree SHAs must fail for Git worktree reviews.
      await expect(
        runtime.landThread(main, {
          threadId: reviewer.id,
          summary: "missing trees",
          verification: {
            checks: [{ name: "review", passed: true }],
            wikiPaths: ["/root.md"],
            reviewedThreadId: target.id,
            reviewedRevision: inspected.revision!,
          },
        }),
      ).rejects.toThrow("reviewedBaseTree and reviewedTree");

      // Wrong baseTree must fail.
      await expect(
        runtime.landThread(main, {
          threadId: reviewer.id,
          summary: "bad base tree",
          verification: {
            checks: [{ name: "review", passed: true }],
            wikiPaths: ["/root.md"],
            reviewedThreadId: target.id,
            reviewedRevision: inspected.revision!,
            reviewedBaseTree: "0".repeat(40),
            reviewedTree: inspected.candidateTree!,
          },
        }),
      ).rejects.toThrow("Base or candidate tree SHA");

      // Valid baseTree + candidateTree succeeds.
      await runtime.landThread(main, {
        threadId: reviewer.id,
        summary: "approved",
        verification: {
          checks: [{ name: "review", passed: true }],
          wikiPaths: ["/root.md"],
          reviewedThreadId: target.id,
          reviewedRevision: inspected.revision!,
          reviewedBaseTree: inspected.baseTree!,
          reviewedTree: inspected.candidateTree!,
        },
      });

      const mounted = wiki.composeMountedNodes(["/root.md"]);
      vi.spyOn(wiki, "composeMountedNodes").mockReturnValue({
        ...mounted,
        requiresVerification: true,
      });

      // Raw free-text waivedByHuman cannot bypass verification even when bypassing MCP.
      await expect(
        runtime.landThread(main, {
          threadId: target.id,
          summary: "try bypass",
          verification: {
            checks: [],
            wikiPaths: ["/root.md"],
            waivedByHuman: "just trust me",
          },
        }),
      ).rejects.toThrow("waivedByHuman is no longer supported");

      // Structured out-of-band humanOverride with wrong revision fails.
      await expect(
        runtime.landThread(main, {
          threadId: target.id,
          summary: "stale override",
          humanOverride: {
            revision: "stale",
            action: "agent.land",
            reason: "hotfix",
            actor: "human:test",
            recordedAt: new Date().toISOString(),
          },
        }),
      ).rejects.toThrow("Stale human override");

      // Candidate edit invalidates reviewer tree SHA binding.
      fs.writeFileSync(path.join(wtDir, "app.ts"), "export const v = 3;\n", "utf8");
      await expect(
        runtime.landThread(main, {
          threadId: target.id,
          summary: "stale candidate",
          verification: { checks: [], wikiPaths: ["/root.md"], reviewerThreadId: reviewer.id },
        }),
      ).rejects.toThrow("Stale review");

      // Structured out-of-band humanOverride bound to exact current revision succeeds
      // and is recorded explicitly as humanOverride (checks remain empty).
      const latest = runtime.getThreadReview(target.id);
      const landed = await runtime.landThread(main, {
        threadId: target.id,
        summary: "override land",
        humanOverride: {
          revision: latest.revision,
          action: "agent.land",
          reason: "approved incident fix",
          actor: "human:test",
          recordedAt: new Date().toISOString(),
        },
      });
      expect(landed.status).toBe("landed");
      expect(landed.verification?.checks).toEqual([]);
      expect(landed.verification?.waivedByHuman).toBeUndefined();
      expect(landed.verification?.humanOverride).toMatchObject({
        revision: latest.revision,
        action: "agent.land",
        reason: "approved incident fix",
        actor: "human:test",
      });
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("recomputes baseTree via git merge-base after rebasing a worktree and fails closed when merge-base cannot be resolved", async () => {
    const dir = makeTempDir();
    const repoDir = path.join(dir, "repo-rebase");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "m0"], { cwd: repoDir });
    const m0Tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", defaultCwd: repoDir }),
    });
    const main = { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: ["/"] };
    try {
      const target = await runtime.forkThread(main, {
        title: "Rebased worktree",
        goal: "Edit app.ts after main moves",
        role: "worker",
        prompt: "Change v to 2",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([target.id]);
      const wtDir = runtime.getManagedWorktree(target.id)!.worktreeDir;

      // Advance main with an unrelated commit M1.
      fs.writeFileSync(path.join(repoDir, "other.ts"), "export const other = true;\n", "utf8");
      execFileSync("git", ["add", "other.ts"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "m1"], { cwd: repoDir });
      const m1Sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim();
      const m1Tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim();
      expect(m1Tree).not.toBe(m0Tree);

      // Commit worker change and rebase onto M1.
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wtDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: wtDir });
      fs.writeFileSync(path.join(wtDir, "app.ts"), "export const v = 2;\n", "utf8");
      execFileSync("git", ["add", "app.ts"], { cwd: wtDir });
      execFileSync("git", ["commit", "-q", "-m", "w1"], { cwd: wtDir });
      execFileSync("git", ["rebase", "-q", m1Sha], { cwd: wtDir });
      const rebasedHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: wtDir,
        encoding: "utf8",
      }).trim();
      const rebasedTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
        cwd: wtDir,
        encoding: "utf8",
      }).trim();
      const mergeBase = execFileSync("git", ["merge-base", rebasedHead, m1Sha], {
        cwd: wtDir,
        encoding: "utf8",
      }).trim();
      expect(mergeBase).toBe(m1Sha);

      // thread_read must report the rebased merge-base tree (M1^{tree}), not creation baseSha (M0^{tree}),
      // and the review diff must only contain the worker's app.ts change.
      const inspected = await runtime.readThreadFormatted(target.id, { includeRevision: true });
      expect(inspected.baseTree).toBe(m1Tree);
      expect(inspected.baseTree).not.toBe(m0Tree);
      expect(inspected.candidateTree).toBe(rebasedTree);
      const review = runtime.getThreadReview(target.id);
      expect(review.files.map((f) => f.path)).toEqual(["app.ts"]);

      const reviewer = await runtime.forkThread(main, {
        title: "Review rebased change",
        goal: "Inspect rebased diff",
        role: "reviewer",
        prompt: "Review",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
      });
      await runtime.waitForThreads([reviewer.id]);

      // Pre-rebase creation baseTree must be rejected as stale.
      await expect(
        runtime.landThread(main, {
          threadId: reviewer.id,
          summary: "stale creation baseTree",
          verification: {
            checks: [{ name: "review", passed: true }],
            wikiPaths: ["/root.md"],
            reviewedThreadId: target.id,
            reviewedRevision: inspected.revision!,
            reviewedBaseTree: m0Tree,
            reviewedTree: rebasedTree,
          },
        }),
      ).rejects.toThrow("Base or candidate tree SHA");

      // Post-rebase merge-base tree agrees between thread_read and thread_land.
      await runtime.landThread(main, {
        threadId: reviewer.id,
        summary: "approved after rebase",
        verification: {
          checks: [{ name: "review", passed: true }],
          wikiPaths: ["/root.md"],
          reviewedThreadId: target.id,
          reviewedRevision: inspected.revision!,
          reviewedBaseTree: m1Tree,
          reviewedTree: rebasedTree,
        },
      });

      const landed = await runtime.landThread(main, {
        threadId: target.id,
        summary: "land rebased",
        merge: "ff-only",
        verification: {
          checks: [],
          wikiPaths: ["/root.md"],
          reviewerThreadId: reviewer.id,
        },
      });
      expect(landed.status).toBe("landed");

      // Fail-closed: an orphan worktree branch with no merge-base must throw.
      const orphan = await runtime.forkThread(main, {
        title: "Orphan worktree",
        goal: "Trigger missing merge-base",
        role: "worker",
        prompt: "orphan",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([orphan.id]);
      const orphanWt = runtime.getManagedWorktree(orphan.id)!.worktreeDir;
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: orphanWt });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: orphanWt });
      execFileSync("git", ["checkout", "-q", "--orphan", "unrelated"], { cwd: orphanWt });
      fs.writeFileSync(path.join(orphanWt, "orphan.txt"), "hi\n", "utf8");
      execFileSync("git", ["add", "orphan.txt"], { cwd: orphanWt });
      execFileSync("git", ["commit", "-q", "-m", "orphan"], { cwd: orphanWt });

      await expect(
        runtime.readThreadFormatted(orphan.id, { includeRevision: true }),
      ).rejects.toThrow("merge-base");

      // Fail-closed: mismatched repoTop (even a clone sharing commit history) must be rejected.
      const cloneDir = path.join(dir, "repo-clone");
      execFileSync("git", ["clone", "-q", repoDir, cloneDir]);
      const mismatched = await runtime.forkThread(main, {
        title: "Mismatched repo worktree",
        goal: "Trigger git common-dir mismatch",
        role: "worker",
        prompt: "mismatch",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([mismatched.id]);
      const wtInfo = runtime.getManagedWorktree(mismatched.id)!;
      const metaPath = path.join(path.dirname(wtInfo.worktreeDir), `${mismatched.id}.meta.json`);
      fs.writeFileSync(
        metaPath,
        JSON.stringify({ repoTop: cloneDir, worktreeDir: wtInfo.worktreeDir }),
        "utf8",
      );
      const reloaded = new PitchforkRuntime({
        store,
        wiki,
        providers,
        config: resolveRuntimeConfig({ defaultProvider: "mock", defaultCwd: repoDir }),
      });
      try {
        await expect(
          reloaded.readThreadFormatted(mismatched.id, { includeRevision: true }),
        ).rejects.toThrow("common dir");
      } finally {
        await reloaded.shutdown();
      }
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("enforces recursive forking, locality, MCP role gates, verification on land, full blob drill-down, and upward-only wiki stewardship", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir, { spillThresholdBytes: 120 });
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();

    // Seed a project wiki node that defines `## Verification`.
    const seedEntry = store.ledger.appendEntry({
      kind: "message",
      role: "human",
      actor: "human",
      text: "Let us build the Pitchfork storage layer with full verification.",
    });
    wiki.applyCommit(
      "upsert",
      "/projects/pitchfork/index.md",
      `---
title: Pitchfork Project
summary: Core architecture and verification standards for Pitchfork.
involvement: deep-pair
---

## Rules
- Keep packages strictly unidirectional.

## Verification
- Run pnpm test and verify all tests pass before landing.
`,
      { reason: "Seed Pitchfork project page", sourceEntries: [`ledger:${seedEntry.id}`] },
    );

    const tokensSeen = new Map<string, string>();
    const spilledStdout = `TEST_PASS_TOKEN_9981\n${"line\n".repeat(60)}`;

    const pi = new MockProviderAdapter("pi", async function* ({ segment, config, input }) {
      tokensSeen.set(segment.ownerId, config.mcpServer.bearerToken);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (config.role === "worker") {
        yield { kind: "tool_call", callId: "tc_test", tool: "bash", input: { cmd: "pnpm test" } };
        yield {
          kind: "tool_result",
          callId: "tc_test",
          tool: "bash",
          ok: true,
          summary: "exit 0 (all tests passed)",
          output: spilledStdout,
        };
      }
      yield { kind: "text_delta", text: `Completed ${config.role} work.` };
      yield { kind: "turn_completed", status: "completed" };
    });
    providers.register(pi);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "pi", maxDepth: 2 }),
    });
    const mcp = new PitchforkMcpServer(runtime);

    // Kick off main so main has a valid supervisor token.
    await runtime.sendMainMessage("Start storage effort.");
    const mainToken = tokensSeen.get("main")!;

    // Main token sees all 15 MCP tools (5 retired inbox_* tools removed; ask_human is eager).
    const mainToolsRes = await mcp.handleRequest(mainToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const mainTools = (mainToolsRes.result as { tools: { name: string }[] }).tools.map(
      (t) => t.name,
    );
    expect(mainTools).toHaveLength(15);

    // Depth 1: main forks a Project Lead supervisor scoped to /projects/pitchfork/index.md.
    const forkLeadRes = await mcp.handleRequest(mainToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "thread_fork",
        arguments: {
          title: "Storage Project Lead",
          goal: "Coordinate storage implementation",
          role: "supervisor",
          prompt: "Fork worker and verify storage tests.",
          wiki_paths: ["/projects/pitchfork/index.md"],
        },
      },
    });
    const forkLeadPayload = (
      forkLeadRes.result as { structuredContent: { thread: { id: ThreadId }; note?: string } }
    ).structuredContent;
    expect(forkLeadPayload.note).toContain("Do NOT poll thread_read");
    const leadThread = forkLeadPayload.thread;
    const leadToken = tokensSeen.get(leadThread.id)!;

    // Depth 2: Project Lead forks a worker thread.
    const forkWorkerRes = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "thread_fork",
        arguments: {
          title: "Implement SQLite store",
          goal: "Write store and pass tests",
          role: "worker",
          prompt: "Run tests and finish.",
          wiki_paths: ["/projects/pitchfork/index.md"],
        },
      },
    });
    const workerThread = (
      forkWorkerRes.result as { structuredContent: { thread: { id: ThreadId } } }
    ).structuredContent.thread;

    // Wait for worker to finish via MCP `thread_wait`.
    const waitRes = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "thread_wait", arguments: { thread_ids: [workerThread.id], timeout_sec: 5 } },
    });
    const waited = (waitRes.result as { structuredContent: { threads: { status: string }[] } })
      .structuredContent.threads;
    expect(waited[0]?.status).toBe("ready_to_land");

    // Locality check: main ledger has depth-1 fork ONLY, NOT depth-2 worker fork.
    const mainForks = store.ledger.readTail(20, ["thread_fork"]);
    expect(mainForks).toHaveLength(1);
    expect(mainForks[0]?.kind === "thread_fork" && mainForks[0].threadId).toBe(leadThread.id);
    // Yet Tier A tracks the whole recursive tree.
    expect(store.ledger.listSubtree(leadThread.id).map((t) => t.id)).toEqual([
      leadThread.id,
      workerThread.id,
    ]);

    // Worker capability boundary: sees ONLY 7 non-supervisor tools (5 read-only + thread_peers + thread_send)
    // and is FORBIDDEN from wiki_propose & thread_land.
    const workerToken = tokensSeen.get(workerThread.id)!;
    const workerToolsRes = await mcp.handleRequest(workerToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/list",
    });
    expect((workerToolsRes.result as { tools: unknown[] }).tools).toHaveLength(7);

    const workerWikiAttempt = await mcp.handleRequest(workerToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "wiki_propose",
        arguments: {
          path: "/projects/pitchfork/hack.md",
          action: "upsert",
          content: "x",
          reason: "r",
          source_entries: [],
        },
      },
    });
    expect(workerWikiAttempt.error?.code).toBe(-32003);

    // Circuit breaker check: maxDepth=2 blocks a depth-3 fork under a depth-2 supervisor.
    const depth2SupRes = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "thread_fork",
        arguments: {
          title: "Sub-lead",
          goal: "Test maxDepth",
          role: "supervisor",
          prompt: "Try forking deeper.",
          wiki_paths: ["/projects/pitchfork/index.md"],
        },
      },
    });
    const subLeadId = (depth2SupRes.result as { structuredContent: { thread: { id: ThreadId } } })
      .structuredContent.thread.id;
    const subLeadToken = tokensSeen.get(subLeadId)!;
    const depth3Attempt = await mcp.handleRequest(subLeadToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "thread_fork",
        arguments: {
          title: "Too deep",
          goal: "Should fail",
          role: "worker",
          prompt: "Nope",
          wiki_paths: ["/projects/pitchfork/index.md"],
        },
      },
    });
    expect((depth3Attempt.result as { isError?: boolean }).isError).toBe(true);
    expect((depth3Attempt.result as { content: { text: string }[] }).content[0]?.text).toContain(
      "Max thread depth",
    );

    // Discard sub-lead cleanly.
    await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "thread_discard", arguments: { thread_id: subLeadId, reason: "Not needed" } },
    });
    expect(store.ledger.getThread(subLeadId)?.status).toBe("discarded");

    // Supervisor audits worker via `thread_read` (tools summary first, then exact full blob drill-down).
    const toolsView = await runtime.readThreadFormatted(workerThread.id, { detail: "tools" });
    const toolResultRow = toolsView.events.find((e) => e["kind"] === "tool_result")!;
    expect(toolResultRow["hasFullOutput"]).toBe(true);
    expect(toolResultRow["output"]).toBeUndefined();

    const fullView = await runtime.readThreadFormatted(workerThread.id, {
      detail: "full",
      eventId: toolResultRow["seq"] as number,
    });
    expect(fullView.events[0]?.["output"]).toContain("TEST_PASS_TOKEN_9981");

    // Verification gate: landing worker WITHOUT verification fails because `/projects/pitchfork/index.md` defines `## Verification`.
    const unverifiedLand = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "thread_land",
        arguments: { thread_id: workerThread.id, summary: "Done without proof" },
      },
    });
    expect((unverifiedLand.result as { isError?: boolean }).isError).toBe(true);
    expect((unverifiedLand.result as { content: { text: string }[] }).content[0]?.text).toContain(
      "Verification required",
    );

    for (const reviewerThreadId of [null, "", " ", workerThread.id]) {
      await expect(
        runtime.landThread(runtime.tokens.verify(leadToken)!, {
          threadId: workerThread.id,
          summary: "Malformed proof",
          verification: {
            checks: [],
            wikiPaths: [],
            reviewerThreadId: reviewerThreadId as typeof workerThread.id,
          },
        }),
      ).rejects.toThrow("Invalid reviewerThreadId");
    }

    for (const verification of [
      { checks: [{ name: "test", passed: true }], reviewerThreadId: null },
      { checks: [{ passed: true }] },
      { checks: [null, { name: "test", passed: true }] },
      { checks: [{ name: "test", passed: "true" }] },
      { waivedByHuman: "approved", wikiPaths: [42] },
      { waivedByHuman: "approved" },
      { waivedByHuman: 42 },
    ]) {
      const rejected = await mcp.handleRequest(leadToken, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "thread_land",
          arguments: { thread_id: workerThread.id, summary: "Malformed proof", verification },
        },
      });
      expect(rejected.result).toMatchObject({ isError: true });
      expect(JSON.stringify(rejected.result)).toMatch(
        /Invalid .*verification|waivedByHuman is no longer supported/i,
      );
    }
    expect(store.threadLogs.isSealed(store.ledger.getThread(workerThread.id)!.logPath)).toBe(false);
    expect(runtime.tokens.verify(workerToken)).not.toBeNull();

    // Landing WITH passing verification succeeds and revokes worker token.
    const verifiedLand = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "thread_land",
        arguments: {
          thread_id: workerThread.id,
          summary: "Implemented store and verified tests.",
          verification: {
            checks: [{ name: "pnpm test", passed: true, detail: "exit 0" }],
            wikiPaths: ["/projects/pitchfork/index.md"],
          },
        },
      },
    });
    expect((verifiedLand.result as { isError?: boolean }).isError).toBeUndefined();
    expect(store.ledger.getThread(workerThread.id)?.status).toBe("landed");
    expect(store.threadLogs.isSealed(store.ledger.getThread(workerThread.id)!.logPath)).toBe(true);
    expect(runtime.tokens.verify(workerToken)).toBeNull();

    // Upward-only Wiki stewardship: Project Lead cannot propose outside `/projects/pitchfork/`.
    const outOfScopePropose = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "wiki_propose",
        arguments: {
          path: "/root.md",
          action: "upsert",
          content: `---\ntitle: Hijack\nsummary: Should fail.\nsources:\n  - ledger:${seedEntry.id}\n---\n\n## Rules\n- No.\n`,
          reason: "Out of scope",
          source_entries: [`ledger:${seedEntry.id}`],
        },
      },
    });
    expect((outOfScopePropose.result as { isError?: boolean }).isError).toBe(true);
    expect(
      (outOfScopePropose.result as { content: { text: string }[] }).content[0]?.text,
    ).toContain("does not own wiki scope");

    // Project Lead CAN propose inside `/projects/pitchfork/` -> pending human approval -> approve commits to Git + `wiki_commit` on main!
    const validPropose = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "wiki_propose",
        arguments: {
          path: "/projects/pitchfork/storage.md",
          action: "upsert",
          content: `---
title: Pitchfork Storage
summary: SQLite WAL and partitioned JSONL invariants.
---

## Rules
- Never use OFFSET pagination on ledger_entries.
`,
          reason: "Record storage pagination invariant",
          source_entries: [`ledger:${seedEntry.id}`, `thread:${workerThread.id}`],
        },
      },
    });
    const proposeOutcome = (
      validPropose.result as { structuredContent: { status: string; gitCommit: string } }
    ).structuredContent;
    expect(proposeOutcome.status).toBe("committed");
    expect(proposeOutcome.gitCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(wiki.readNode("/projects/pitchfork/storage.md")?.frontmatter.title).toBe(
      "Pitchfork Storage",
    );
    expect(store.ledger.readTail(10, ["wiki_commit"])).toHaveLength(1);

    // wiki_propose description advertises optional mounts, and wiki_read(inherit=true)
    // automatically includes transitively mounted domain nodes.
    const supToolsRes = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 14,
      method: "tools/list",
    });
    const wikiProposeTool = (
      supToolsRes.result as { tools: { name: string; description: string }[] }
    ).tools.find((t) => t.name === "wiki_propose");
    expect(wikiProposeTool?.description).toContain("mounts");
    expect(wikiProposeTool?.description).toContain("/dir/*");

    wiki.applyCommit(
      "upsert",
      "/domains/ui/index.md",
      `---\ntitle: UI Domain\nsummary: Shared UI craft.\n---\n\n## Rules\n- Keep spacing crisp.\n`,
      { reason: "Seed UI domain", sourceEntries: [`ledger:${seedEntry.id}`] },
    );
    const mountPropose = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: {
        name: "wiki_propose",
        arguments: {
          path: "/projects/pitchfork/ui.md",
          action: "upsert",
          content: `---\ntitle: Pitchfork UI\nsummary: UI rules auto-mounting shared domain.\nmounts:\n  - /domains/ui/*\n---\n\n## Rules\n- Follow shared hierarchy.\n`,
          reason: "Mount shared UI domain",
          source_entries: [`ledger:${seedEntry.id}`],
        },
      },
    });
    expect(
      (mountPropose.result as { structuredContent: { status: string } }).structuredContent.status,
    ).toBe("committed");

    const inheritRead = await mcp.handleRequest(leadToken, {
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: {
        name: "wiki_read",
        arguments: { path: "/projects/pitchfork/ui.md", inherit: true },
      },
    });
    const inheritNodes = (
      inheritRead.result as { structuredContent: { nodes: { path: string }[] } }
    ).structuredContent.nodes.map((n) => n.path);
    expect(inheritNodes).toContain("/domains/ui/index.md");
    expect(inheritNodes).toContain("/projects/pitchfork/ui.md");

    await runtime.shutdown();
    store.close();
  });

  it("handles live provider approvals, cancellation, zoom-in messaging, and external session attachment", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();

    const interactiveProvider = new MockProviderAdapter(
      "codex",
      async function* ({ input, waitForInteraction }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text.includes("needs-approval")) {
          yield {
            kind: "interaction_requested",
            interactionId: "prov_apr_1",
            payload: { kind: "approval", subject: "command", title: "Run systemctl restart" },
          };
          const decision = await waitForInteraction("prov_apr_1");
          yield {
            kind: "text_delta",
            text: `Approval result: ${decision.kind === "approval" ? decision.decision : "other"}`,
          };
        } else {
          yield { kind: "text_delta", text: `Direct reply: ${input.text}` };
        }
        yield { kind: "turn_completed", status: "completed" };
      },
    );
    providers.register(interactiveProvider);
    providers.registerExternalResolver({
      canResolve: (uri) => uri.startsWith("external:pi:"),
      async readEvents() {
        return [
          {
            seq: 1,
            ts: "2026-12-24T12:00:00.000Z",
            kind: "message",
            actor: "human",
            text: "External pi turn",
          },
        ];
      },
    });

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    // Live provider approval round-trip.
    const approvalCreated = new Promise<string>((resolve) => {
      const off = runtime.onEvent((ev) => {
        if (ev.type === "approval_created") {
          off();
          resolve(ev.approval.id);
        }
      });
    });

    const turnPromise = runtime.sendMainMessage("Run deploy that needs-approval.");
    const approvalId = await approvalCreated;
    await runtime.resolveInteraction(approvalId as never, { kind: "approval", decision: "allow" });

    const reply = await turnPromise;
    expect(reply.kind === "message" && reply.text).toBe("Approval result: allow");
    expect(interactiveProvider.resolvedInteractions).toHaveLength(1);

    // External session attachment + `thread_read` resolution.
    const attached = runtime.attachExternalSession({
      uri: "external:pi:ses_manual_1",
      provider: "pi",
      title: "Manual terminal session",
      summary: "Tested DNS rules on box5",
    });
    expect(attached.entry.kind).toBe("thread_attach");

    const extRead = await runtime.readThreadFormatted("external:pi:ses_manual_1");
    expect(extRead.external).toBe(true);
    expect(extRead.events).toHaveLength(1);
    expect(extRead.events[0]?.["text"]).toBe("External pi turn");

    await runtime.shutdown();
    store.close();
  });

  it("applies provider and model selection per message without spawning extra sealed segments", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    const startedModels: Array<{ provider: string; model?: string }> = [];
    const makeEcho = (id: string) =>
      new MockProviderAdapter(id, async function* ({ config, input }) {
        startedModels.push({
          provider: id,
          ...(config.options.model !== undefined ? { model: config.options.model } : {}),
        });
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: `${id}:${config.options.model ?? "default"}` };
        yield { kind: "turn_completed", status: "completed" };
      });

    const providers = new ProviderRegistry();
    providers.register(makeEcho("codex"));
    providers.register(makeEcho("pi"));

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    // First message starts directly on chosen provider + model (zero prior sealed segments).
    const first = await runtime.sendMainMessage("First", {
      provider: "codex",
      model: "gpt-6.3-astra",
    });
    expect(first.kind === "message" && first.model).toBe("gpt-6.3-astra");
    expect(store.ledger.readTail(20, ["segment_sealed"])).toHaveLength(0);

    // Same provider + new model seals segment 1 and starts segment 2 on the new model.
    const second = await runtime.sendMainMessage("Second", {
      provider: "codex",
      model: "gpt-6.2-sol",
    });
    expect(second.kind === "message" && second.model).toBe("gpt-6.2-sol");
    expect(store.ledger.readTail(20, ["segment_sealed"])).toHaveLength(1);

    // Cross-provider + explicit model switches in one step.
    const third = await runtime.sendMainMessage("Third", {
      provider: "pi",
      model: "llmgw/qwen4-35b-a3b",
    });
    expect(third.kind === "message" && third.provider).toBe("pi");
    expect(third.kind === "message" && third.model).toBe("llmgw/qwen4-35b-a3b");

    // Cross-provider WITHOUT specifying `model` MUST reset to the new provider's default (never leak old provider's model ID!).
    const crossNoModel = await runtime.sendMainMessage("CrossNoModel", { provider: "codex" });
    expect(crossNoModel.kind === "message" && crossNoModel.provider).toBe("codex");
    expect(crossNoModel.kind === "message" && crossNoModel.model).toBeUndefined();

    // Switch back to pi with an explicit model, then empty string clears override back to provider default.
    const backPi = await runtime.sendMainMessage("BackPi", {
      provider: "pi",
      model: "llmgw/qwen4-35b-a3b",
    });
    expect(backPi.kind === "message" && backPi.model).toBe("llmgw/qwen4-35b-a3b");

    const fourth = await runtime.sendMainMessage("Fourth", { provider: "pi", model: "" });
    expect(fourth.kind === "message" && fourth.model).toBeUndefined();
    expect(startedModels.map((s) => `${s.provider}:${s.model ?? "default"}`)).toEqual([
      "codex:gpt-6.3-astra",
      "codex:gpt-6.2-sol",
      "pi:llmgw/qwen4-35b-a3b",
      "codex:default",
      "pi:llmgw/qwen4-35b-a3b",
      "pi:default",
    ]);

    await runtime.shutdown();
    store.close();
  });

  it("runs multiple parallel background tasks, batches completions into one main wakeup without fake human entries, and skips wakeup when thread_wait is active", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();

    const mainPrompts: string[] = [];
    const tokensSeen = new Map<string, string>();
    let runtimeRef: PitchforkRuntime | null = null;
    let mcpRef: PitchforkMcpServer | null = null;

    const codex = new MockProviderAdapter("codex", async function* ({ segment, config, input }) {
      tokensSeen.set(segment.ownerId, config.mcpServer.bearerToken);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };

      if (segment.ownerId === "main") {
        mainPrompts.push(input.text);
        // When woken by background completions, inspect & land every ready_to_land child via MCP!
        if (input.text.startsWith("[System event:")) {
          const ready = store.ledger.listThreads({ parentId: "main", statuses: ["ready_to_land"] });
          for (const child of ready) {
            await mcpRef!.handleRequest(config.mcpServer.bearerToken, {
              jsonrpc: "2.0",
              id: `land-${child.id}`,
              method: "tools/call",
              params: {
                name: "thread_land",
                arguments: { thread_id: child.id, summary: `Verified and landed ${child.title}` },
              },
            });
          }
          yield { kind: "text_delta", text: `Landed ${ready.length} parallel task(s).` };
        } else {
          yield { kind: "text_delta", text: `Main ack: ${input.text}` };
        }
      } else {
        // Stagger parallel worker finishes slightly within the 60ms debounce window
        const delayMs = input.text.includes("w1") ? 15 : input.text.includes("w2") ? 25 : 35;
        await new Promise((r) => setTimeout(r, delayMs));
        yield { kind: "text_delta", text: `Worker finished: ${input.text}` };
      }

      yield { kind: "turn_completed", status: "completed" };
    });
    providers.register(codex);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "codex",
        autoWakeSupervisors: true,
        wakeupDebounceMs: 60,
      }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    runtimeRef = runtime;
    mcpRef = mcp;
    void runtimeRef;

    try {
      await runtime.sendMainMessage("Kick off 3 parallel background tasks");
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };

      // Fork 3 workers concurrently without calling thread_wait
      const [w1, w2, w3] = await Promise.all([
        runtime.forkThread(mainClaims, {
          title: "Task One",
          goal: "First parallel job",
          role: "worker",
          prompt: "run w1",
          wikiPaths: ["/root.md"],
        }),
        runtime.forkThread(mainClaims, {
          title: "Task Two",
          goal: "Second parallel job",
          role: "worker",
          prompt: "run w2",
          wikiPaths: ["/root.md"],
        }),
        runtime.forkThread(mainClaims, {
          title: "Task Three",
          goal: "Third parallel job",
          role: "worker",
          prompt: "run w3",
          wikiPaths: ["/root.md"],
        }),
      ]);

      // Wait for batched automatic wakeup on main to verify and land all 3!
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const landedCount = [w1.id, w2.id, w3.id].filter(
          (id) => store.ledger.getThread(id)?.status === "landed",
        ).length;
        if (landedCount === 3 && mainPrompts.length >= 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(store.ledger.getThread(w1.id)?.status).toBe("landed");
      expect(store.ledger.getThread(w2.id)?.status).toBe("landed");
      expect(store.ledger.getThread(w3.id)?.status).toBe("landed");

      // All 3 workers were batched into ONE single system wakeup turn on main!
      expect(mainPrompts).toHaveLength(2);
      expect(mainPrompts[1]).toContain(w1.id);
      expect(mainPrompts[1]).toContain(w2.id);
      expect(mainPrompts[1]).toContain(w3.id);

      // Ledger contains ONLY 1 human message (never a fake human prompt for the system wakeup!)
      const humanMsgs = store.ledger
        .readTail(50, ["message"])
        .filter((e) => e.kind === "message" && e.role === "human");
      expect(humanMsgs).toHaveLength(1);

      const assistantMsgs = store.ledger
        .readTail(50, ["message"])
        .filter((e) => e.kind === "message" && e.role === "assistant");
      expect(
        assistantMsgs.some(
          (m) => m.kind === "message" && m.text.includes("Landed 3 parallel task(s)"),
        ),
      ).toBe(true);

      // Now verify NO duplicate auto-wakeup fires when the parent IS blocking on `thread_wait`!
      const promptCountBeforeWait = mainPrompts.length;
      const waitedWorker = await runtime.forkThread(mainClaims, {
        title: "Awaited Task",
        goal: "Explicitly waited job",
        role: "worker",
        prompt: "run w3",
        wikiPaths: ["/root.md"],
      });
      const waitResult = await runtime.waitForThreads([waitedWorker.id], 2000);
      expect(waitResult[0]?.status).toBe("ready_to_land");
      await new Promise((r) => setTimeout(r, 140));
      expect(mainPrompts.length).toBe(promptCountBeforeWait);
      // Verify loose LLM-supplied verification objects (missing `checks`) do not crash thread_land or FTS5 indexing!
      const looseLand = await mcp.handleRequest(tokensSeen.get("main")!, {
        jsonrpc: "2.0",
        id: "loose-land",
        method: "tools/call",
        params: {
          name: "thread_land",
          arguments: {
            thread_id: waitedWorker.id,
            summary: "Manual land with loose verification object",
            verification: { exit: 0, outputMatched: true },
          },
        },
      });
      expect((looseLand.result as { isError?: boolean }).isError).toBeUndefined();
      expect(store.ledger.getThread(waitedWorker.id)?.status).toBe("landed");
      expect(store.search.rebuild(store.ledger, store.threadLogs).indexedDocs).toBeGreaterThan(0);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("recursively wakes nested supervisors (worker -> project lead -> main) and wakes parent on worker failure", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();

    const wokenOwners: string[] = [];
    let mcpRef: PitchforkMcpServer | null = null;

    const codex = new MockProviderAdapter("codex", async function* ({ segment, config, input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };

      if (segment.ownerId === "main") {
        if (input.text.startsWith("[System event:")) {
          wokenOwners.push(`main:${input.text.includes("FAILED") ? "failed" : "ready"}`);
          const open = store.ledger.listThreads({
            parentId: "main",
            statuses: ["ready_to_land", "failed"],
          });
          for (const c of open) {
            if (c.status === "ready_to_land") {
              await mcpRef!.handleRequest(config.mcpServer.bearerToken, {
                jsonrpc: "2.0",
                id: `main-land-${c.id}`,
                method: "tools/call",
                params: {
                  name: "thread_land",
                  arguments: { thread_id: c.id, summary: `Main landed ${c.title}` },
                },
              });
            }
          }
          yield { kind: "text_delta", text: "Main processed wakeup." };
        } else {
          yield { kind: "text_delta", text: "Main started." };
        }
      } else if (config.role === "supervisor") {
        if (input.text.startsWith("[System event:")) {
          wokenOwners.push(`lead:${segment.ownerId}`);
          // Land all finished leaf workers so this supervisor now has 0 unsealed children -> becomes ready_to_land -> wakes main!
          const children = store.ledger.listThreads({
            parentId: segment.ownerId,
            statuses: ["ready_to_land"],
          });
          for (const child of children) {
            await mcpRef!.handleRequest(config.mcpServer.bearerToken, {
              jsonrpc: "2.0",
              id: `lead-land-${child.id}`,
              method: "tools/call",
              params: {
                name: "thread_land",
                arguments: { thread_id: child.id, summary: `Lead verified ${child.title}` },
              },
            });
          }
          yield { kind: "text_delta", text: "Lead landed leaf worker and completed." };
        } else {
          // Initial lead turn: fork a depth-2 leaf worker and return!
          await mcpRef!.handleRequest(config.mcpServer.bearerToken, {
            jsonrpc: "2.0",
            id: "lead-fork-leaf",
            method: "tools/call",
            params: {
              name: "thread_fork",
              arguments: {
                title: "Leaf Worker",
                goal: "Do depth-2 work",
                role: "worker",
                prompt: "leaf work",
                wiki_paths: ["/root.md"],
              },
            },
          });
          yield { kind: "text_delta", text: "Lead delegated to leaf worker." };
        }
      } else {
        // Worker role
        await new Promise((r) => setTimeout(r, 20));
        if (input.text.includes("explode")) {
          yield { kind: "error", message: "Simulated worker failure", retryable: false };
          yield { kind: "turn_completed", status: "failed" };
          return;
        }
        yield { kind: "text_delta", text: "Leaf work complete." };
      }

      yield { kind: "turn_completed", status: "completed" };
    });
    providers.register(codex);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "codex",
        autoWakeSupervisors: true,
        wakeupDebounceMs: 40,
      }),
    });
    mcpRef = new PitchforkMcpServer(runtime);

    try {
      await runtime.sendMainMessage("Start recursive tree");
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };

      const lead = await runtime.forkThread(mainClaims, {
        title: "Feature Lead",
        goal: "Delegate to worker and roll up",
        role: "supervisor",
        prompt: "Coordinate leaf work",
        wikiPaths: ["/root.md"],
      });

      // Wait for leaf -> lead wakeup -> lead lands leaf -> lead ready_to_land -> main wakeup -> main lands lead!
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (store.ledger.getThread(lead.id)?.status === "landed") break;
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(store.ledger.getThread(lead.id)?.status).toBe("landed");
      const children = store.ledger.listThreads({ parentId: lead.id });
      expect(children).toHaveLength(1);
      expect(children[0]?.status).toBe("landed");
      expect(wokenOwners).toEqual([`lead:${lead.id}`, "main:ready"]);

      // Verify failed worker also wakes main with FAILED status!
      const failingWorker = await runtime.forkThread(mainClaims, {
        title: "Failing Job",
        goal: "Trigger failure wakeup",
        role: "worker",
        prompt: "please explode",
        wikiPaths: ["/root.md"],
      });
      const failDeadline = Date.now() + 2000;
      while (Date.now() < failDeadline) {
        if (wokenOwners.includes("main:failed")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(store.ledger.getThread(failingWorker.id)?.status).toBe("failed");
      expect(wokenOwners).toContain("main:failed");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it.each(["reset", "switch"])("serializes a thread %s followed by a reset", async (phase) => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const mock = new MockProviderAdapter("mock");
    const fallback = new MockProviderAdapter("fallback");
    providers.register(mock);
    providers.register(fallback);
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const stoppingReplacement = Promise.withResolvers<void>();
    try {
      const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
      const { id } = await runtime.forkThread(main, {
        role: "worker",
        title: "",
        goal: "",
        interactive: true,
        prompt: "",
        wikiPaths: [],
      });
      const original = store.ledger.getActiveSegment(id)!;
      const stop = vi.spyOn(mock, "stopSegment").mockImplementationOnce(() => first.promise);
      const next = phase === "switch" ? vi.spyOn(fallback, "stopSegment") : stop;
      next.mockImplementationOnce(() => {
        stoppingReplacement.resolve();
        return second.promise;
      });
      const change =
        phase === "switch"
          ? runtime.switchProvider(id, "fallback", "special")
          : runtime.resetSegment(id);
      const reset = runtime.resetSegment(id);
      expect(stop.mock.calls.map(([handle]) => handle.segmentId)).toEqual([original.id]);
      first.resolve();
      const replacement = await change;
      await stoppingReplacement.promise;
      expect(next.mock.calls.at(-1)![0].segmentId).toBe(replacement.id);
      expect(store.ledger.getActiveSegment(id)?.id).toBe(replacement.id);
      second.resolve();
      const latest = await reset;
      expect(latest.provider).toBe(replacement.provider);
      expect(latest.model).toBe(replacement.model);
      expect(store.ledger.getActiveSegment(id)?.id).toBe(latest.id);
      expect(
        store.ledger.listSegments(id).filter((segment) => segment.status === "sealed"),
      ).toHaveLength(2);
    } finally {
      first.resolve();
      second.resolve();
      await runtime.shutdown();
      store.close();
    }
  });

  it.each(["start", "resume", "stop"])(
    "protects thread state during provider %s",
    async (phase) => {
      const dir = makeTempDir();
      const store = openDataStore(dir);
      const providers = new ProviderRegistry();
      const mock = new MockProviderAdapter("mock");
      providers.register(mock);
      const options = {
        store,
        providers,
        wiki: new GitWikiStore(path.join(dir, "wiki")),
        config: resolveRuntimeConfig({ defaultProvider: "mock" }),
      };
      let runtime = new PitchforkRuntime(options);
      const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
      const send = vi.spyOn(mock, "sendTurn");
      try {
        if (phase === "start") {
          const start = mock.startSegment.bind(mock);
          vi.spyOn(mock, "startSegment").mockImplementationOnce(async (config) => {
            const active = await start(config);
            await runtime.discardThread(main, config.ownerId as ThreadId, "race");
            return active;
          });
        }
        const chat = await runtime.forkThread(main, {
          role: "worker",
          title: "",
          goal: "",
          interactive: true,
          prompt: "",
          wikiPaths: [],
        });
        if (phase === "resume") {
          await runtime.shutdown();
          mock.stoppedSegments.length = 0;
          runtime = new PitchforkRuntime(options);
          const resume = mock.resumeSegment.bind(mock);
          vi.spyOn(mock, "resumeSegment").mockImplementationOnce(async (record, config) => {
            const active = await resume(record, config);
            await runtime.discardThread(main, chat.id, "race");
            return active;
          });
          await expect(runtime.sendThreadMessage(chat.id, "resume")).rejects.toThrow(
            "resume cancelled",
          );
        }
        if (phase === "stop") {
          vi.spyOn(mock, "stopSegment").mockRejectedValueOnce(new Error("provider still running"));
          await expect(runtime.discardThread(main, chat.id, "stop")).rejects.toThrow(
            "provider still running",
          );
          expect(store.ledger.getActiveSegment(chat.id)).toBeDefined();
          expect(store.threadLogs.isSealed(chat.logPath)).toBe(false);
          await runtime.discardThread(main, chat.id, "retry");
        }
        expect(store.ledger.getThread(chat.id)?.status).toBe("discarded");
        expect(store.ledger.listSegments(chat.id)).toMatchObject([
          { status: "sealed", sealReason: "thread_sealed" },
        ]);
        expect(mock.stoppedSegments).toMatchObject([{ intent: "interrupt" }]);
        expect(send).not.toHaveBeenCalled();
      } finally {
        await runtime.shutdown();
        store.close();
      }
      expect(mock.stoppedSegments).toHaveLength(1);
    },
  );

  it.each(["child", "parent", "landing", "child worktree"])(
    "preserves the subtree on edits during %s shutdown",
    async (phase) => {
      const dir = makeTempDir();
      const repoDir = makeSampleRepo(dir);

      const store = openDataStore(path.join(dir, "data"));
      const providers = new ProviderRegistry();
      const mock = new MockProviderAdapter("mock");
      providers.register(mock);
      providers.register(new MockProviderAdapter("fallback"));
      const runtime = new PitchforkRuntime({
        store,
        providers,
        wiki: new GitWikiStore(path.join(dir, "wiki")),
        config: resolveRuntimeConfig({ defaultProvider: "fallback" }),
      });
      const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
      const input = {
        provider: "mock",
        model: "special",
        title: "review",
        goal: "review",
        prompt: "",
        interactive: true,
        wikiPaths: ["/root.md"],
      } as const;
      try {
        const parent = await runtime.forkThread(main, {
          ...input,
          role: "supervisor",
          cwd: repoDir,
          workspace: "worktree",
        });
        const lead = { ...main, ownerId: parent.id };
        const beforeFork = runtime.getThreadReview(parent.id).revision;
        const child =
          phase === "landing"
            ? undefined
            : await runtime.forkThread(lead, {
                ...input,
                role: "worker",
                ...(phase === "child worktree"
                  ? { cwd: repoDir, workspace: "worktree" as const }
                  : {}),
              });
        if (phase === "child worktree") {
          expect(child!.cwd).not.toBe(parent.cwd);
          await expect(
            runtime.discardThread(main, parent.id, "old membership", {
              expectedRevision: beforeFork,
            }),
          ).rejects.toThrow("Stale review");
          expect(mock.stoppedSegments).toHaveLength(0);
        }
        const approval = store.ledger.createApproval({
          threadId: parent.id,
          source: "ask_human",
          request: { kind: "user_question", question: "Continue?" },
        });
        const expectedRevision = runtime.getThreadReview(parent.id).revision;
        const file = path.join(phase === "child worktree" ? child!.cwd! : parent.cwd!, "README.md");
        if (phase === "child worktree") {
          const original = fs.readFileSync(file);
          fs.writeFileSync(file, "edit after review");
          await expect(
            runtime.discardThread(main, parent.id, "old contents", {
              expectedRevision,
            }),
          ).rejects.toThrow("Stale review");
          expect(mock.stoppedSegments).toHaveLength(0);
          fs.writeFileSync(file, original);
        }
        let stops = 0;
        vi.spyOn(mock, "stopSegment").mockImplementation(async () => {
          if (++stops === (phase === "parent" ? 2 : 1)) fs.writeFileSync(file, "concurrent edit");
        });
        const pending = child
          ? runtime.discardThread(main, parent.id, "discard", { expectedRevision })
          : runtime.landThread(main, { threadId: parent.id, summary: "land", expectedRevision });
        const conflict = child
          ? runtime.landThread(lead, { threadId: child.id, summary: "race" })
          : runtime.discardThread(main, parent.id, "race");
        await Promise.all([
          expect(conflict).rejects.toThrow("already being sealed"),
          expect(runtime.resetSegment(parent.id)).rejects.toThrow("already being sealed"),
          expect(runtime.switchProvider(parent.id, "fallback")).rejects.toThrow(
            "already being sealed",
          ),
          expect(pending).rejects.toThrow("Stale review"),
        ]);
        expect(fs.readFileSync(file, "utf8")).toBe("concurrent edit");
        expect(store.ledger.listApprovals("pending")).toContainEqual(approval);
        for (const member of child ? [child, parent] : [parent]) {
          expect(store.ledger.getThread(member.id)?.sealedAt).toBeUndefined();
          expect(store.threadLogs.isSealed(member.logPath)).toBe(false);
          const segment = store.ledger.getActiveSegment(member.id);
          expect(segment).toMatchObject({ provider: "mock", model: "special" });
          await runtime.sendThreadMessage(member.id, "continue");
          expect(mock.resumedSegments.at(-1)?.segment.id).toBe(segment!.id);
        }
        const hooks: string[] = [];
        runtime.onHook("thread.after_seal", ({ thread }) => {
          hooks.push(`${thread.id}:${store.ledger.getThread(parent.id)?.status}`);
        });
        await runtime.discardThread(main, parent.id, "retry", {
          expectedRevision: runtime.getThreadReview(parent.id).revision,
        });
        expect(hooks).toEqual(
          (child ? [child, parent] : [parent]).map((member) => `${member.id}:discarded`),
        );
        if (child) expect(store.ledger.getThread(child.id)?.status).toBe("discarded");
      } finally {
        await runtime.shutdown();
        store.close();
      }
    },
  );

  it("isolates parallel coding workers in opt-in git worktrees, cleans up on land/discard, and applies wiki/router/explicit provider routing precedence", async () => {
    const dir = makeTempDir();
    const repoDir = makeSampleRepo(dir);

    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    // Seed a clean project page (no dead provider/model YAML frontmatter routing hints).
    wiki.applyCommit(
      "upsert",
      "/projects/sample/index.md",
      [
        "---",
        "title: Sample Project",
        "summary: Project page for isolated worktree tests.",
        "---",
        "",
        "## Rules",
        "- Keep worktrees clean.",
      ].join("\n"),
      { reason: "Seed sample project", sourceEntries: ["system:bootstrap"] },
    );

    const startedSpecs: Array<{ ownerId: string; provider: string; model?: string; cwd?: string }> =
      [];
    const makeTrack = (id: string) =>
      new MockProviderAdapter(id, async function* ({ config, input }) {
        startedSpecs.push({
          ownerId: config.ownerId,
          provider: id,
          ...(config.options.model !== undefined ? { model: config.options.model } : {}),
          ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        });
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: `ok:${id}` };
        yield { kind: "turn_completed", status: "completed" };
      });

    const providers = new ProviderRegistry();
    providers.register(makeTrack("codex"));
    providers.register(makeTrack("pi"));
    providers.register(makeTrack("antigravity"));
    providers.register(makeTrack("remotebox:codex"));

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex", autoWakeSupervisors: false }),
    });

    // Register a `thread.before_fork` hook routing reviewers to antigravity
    const unsubRouter = runtime.onHook("thread.before_fork", (ctx) => {
      if (ctx.role === "reviewer") {
        return { action: "proceed", overrides: { provider: "antigravity", model: "review-pro" } };
      }
      if (ctx.title.includes("Remote")) {
        return { action: "proceed", overrides: { host: "remotebox", provider: "codex" } };
      }
      return undefined;
    });

    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };

    try {
      // 1. Two parallel workers with workspace='worktree' get distinct clean worktrees on the same repo!
      const [w1, w2] = await Promise.all([
        runtime.forkThread(mainClaims, {
          title: "Worker A",
          goal: "Edit file A",
          role: "worker",
          prompt: "work A",
          wikiPaths: ["/projects/sample/index.md"],
          cwd: repoDir,
          workspace: "worktree",
        }),
        runtime.forkThread(mainClaims, {
          title: "Worker B",
          goal: "Edit file B",
          role: "worker",
          prompt: "work B",
          wikiPaths: ["/projects/sample/index.md"],
          cwd: repoDir,
          workspace: "worktree",
        }),
      ]);

      expect(w1.cwd).toBeDefined();
      expect(w2.cwd).toBeDefined();
      expect(w1.cwd).not.toBe(repoDir);
      expect(w2.cwd).not.toBe(repoDir);
      expect(w1.cwd).not.toBe(w2.cwd);
      expect(fs.existsSync(path.join(w1.cwd!, "README.md"))).toBe(true);
      expect(fs.existsSync(path.join(w2.cwd!, "README.md"))).toBe(true);
      // Zero untracked Pitchfork metadata files inside the worktree!
      expect(
        execFileSync("git", ["-C", w1.cwd!, "status", "--porcelain"], { encoding: "utf8" }).trim(),
      ).toBe("");

      // Workers inherit default provider when no hook overrides them (YAML routing removed).
      const w1Spec = startedSpecs.find((s) => s.ownerId === w1.id);
      expect(w1Spec?.provider).toBe("codex");

      // 2. `thread.before_fork` hook overrides wiki frontmatter for reviewer role -> antigravity / review-pro!
      const rev = await runtime.forkThread(mainClaims, {
        title: "Audit changes",
        goal: "Review code",
        role: "reviewer",
        prompt: "review",
        wikiPaths: ["/projects/sample/index.md"],
      });
      const revSpec = startedSpecs.find((s) => s.ownerId === rev.id);
      expect(revSpec?.provider).toBe("antigravity");
      expect(revSpec?.model).toBe("review-pro");

      // 3. Host routing auto-composes `remotebox:codex`!
      const rem = await runtime.forkThread(mainClaims, {
        title: "Remote build",
        goal: "Build on remote host",
        role: "worker",
        prompt: "build remotely",
        wikiPaths: ["/root.md"],
      });
      expect(rem.host).toBe("remotebox");
      expect(startedSpecs.find((s) => s.ownerId === rem.id)?.provider).toBe("remotebox:codex");

      // 4. Landing w1 and discarding w2 clean up both worktrees cleanly!
      await runtime.waitForThreads([w1.id, w2.id], 3000);
      await runtime.landThread(mainClaims, { threadId: w1.id, summary: "Landed A" });
      await runtime.discardThread(mainClaims, w2.id, "Discarded B");
      expect(fs.existsSync(w1.cwd!)).toBe(false);
      expect(fs.existsSync(w2.cwd!)).toBe(false);
      const remainingWt = execFileSync("git", ["-C", repoDir, "worktree", "list", "--porcelain"], {
        encoding: "utf8",
      });
      expect(remainingWt).not.toContain(w1.id);
      expect(remainingWt).not.toContain(w2.id);
    } finally {
      unsubRouter();
      await runtime.shutdown();
      store.close();
    }
  });

  it("enforces all 7 core lifecycle hooks and subtree-scoped inter-worker communication with anti-ping-pong caps", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    const seenConfigs: SegmentConfig[] = [];
    const seenPromptsByOwner = new Map<string, string[]>();
    const tokensSeen = new Map<string, string>();
    let failFirstMain = true;
    let mainAttempts = 0;

    const adapter = new MockProviderAdapter("codex", async function* ({ config, input }) {
      seenConfigs.push(config);
      tokensSeen.set(config.ownerId, config.mcpServer.bearerToken);
      const list = seenPromptsByOwner.get(config.ownerId) ?? [];
      list.push(input.text);
      seenPromptsByOwner.set(config.ownerId, list);

      if (config.ownerId === "main") {
        mainAttempts++;
        if (failFirstMain) {
          failFirstMain = false;
          yield { kind: "error", message: "HTTP 503 service unavailable", retryable: true };
          yield { kind: "turn_completed", status: "failed" };
          return;
        }
      }
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: `ok:${config.ownerId}:${input.text}` };
      yield {
        kind: "turn_completed",
        status: "completed",
        finalText: `ok:${config.ownerId}:${input.text}`,
      };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "codex",
        autoWakeSupervisors: false,
        maxPeerMessagesPerSubtree: 2,
      }),
    });
    const mcp = new PitchforkMcpServer(runtime);

    // Register all 7 hooks to prove end-to-end orchestration.
    let gateOpen = false;
    const sealedLog: string[] = [];

    runtime.onHook(
      "turn.before_dispatch",
      (ctx) => {
        if (ctx.ownerId === "main" && ctx.prompt.includes("BLOCKED_PROMPT")) {
          return { action: "reject", message: "blocked by policy" };
        }
        if (ctx.ownerId === "main" && ctx.prompt.includes("GATED_PROMPT") && !gateOpen) {
          return { action: "wait", reason: "waiting for gate" };
        }
        return { action: "proceed", options: { envVars: { HOOK_DISPATCHED: "1" } } };
      },
      "test-gate",
    );

    runtime.onHook(
      "turn.after_finish",
      (ctx) => {
        if (ctx.status === "failed" && ctx.errorCategory === "transient" && ctx.attemptNumber < 2) {
          return { action: "retry", delayMs: 10, reason: "transient retry" };
        }
        return { action: "none" };
      },
      "test-retry",
    );

    runtime.onHook(
      "thread.before_fork",
      (ctx) => {
        if (ctx.title.includes("FORBIDDEN_FORK")) {
          return { action: "reject", message: "fork denied" };
        }
        return { action: "proceed", overrides: { envVars: { FORK_TAG: ctx.threadId } } };
      },
      "test-fork",
    );

    runtime.onHook(
      "hydration.extend",
      () => ({
        sections: ["# Extra Hook Section\n- Hook injected guidance."],
        envVars: { HYDRATION_EXT: "yes" },
      }),
      "test-hydrate",
    );

    runtime.onHook(
      "thread.before_land",
      (ctx) => {
        if (ctx.summary.includes("REJECT_LAND")) {
          return { action: "reject", message: "land gate failed" };
        }
        return {
          action: "proceed",
          artifacts: [
            ...ctx.artifacts,
            { kind: "url", value: "https://example.test/landed", label: "hook-artifact" },
          ],
        };
      },
      "test-land",
    );

    runtime.onHook(
      "thread.after_seal",
      (ctx) => {
        sealedLog.push(`${ctx.thread.id}:${ctx.outcome}`);
      },
      "test-seal",
    );

    runtime.onHook(
      "tool.before_call",
      (ctx) => {
        if (ctx.tool === "wiki_tree" && ctx.args["prefix"] === "/forbidden") {
          return { action: "reject", message: "prefix forbidden" };
        }
        return { action: "proceed" };
      },
      "test-tool",
    );

    try {
      // 1. `turn.after_finish` retries transient 503 without duplicating the human ledger entry!
      const reply = await runtime.sendMainMessage("Run retry check");
      expect(mainAttempts).toBe(2);
      expect(reply.kind === "message" && reply.text).toContain("ok:main:Run retry check");
      const humanEntries = store.ledger
        .readTail(20, ["message"])
        .filter((e) => e.kind === "message" && e.role === "human");
      expect(humanEntries).toHaveLength(1);

      // Verify `hydration.extend` injected extra prompt section & envVars.
      const mainCfg = seenConfigs.find((c) => c.ownerId === "main");
      expect(mainCfg?.systemInstructions).toContain("Extra Hook Section");
      expect(mainCfg?.options.envVars?.["HYDRATION_EXT"]).toBe("yes");

      // 2. `turn.before_dispatch` reject & wait/recheck!
      await expect(runtime.sendMainMessage("BLOCKED_PROMPT")).rejects.toThrow(/blocked by policy/);
      const gatedPromise = runtime.sendMainMessage("GATED_PROMPT");
      await new Promise((r) => setTimeout(r, 20));
      expect(runtime.listQueuedTurns().some((q) => q.reason === "waiting for gate")).toBe(true);
      gateOpen = true;
      runtime.recheckHook("turn.before_dispatch");
      const gatedRes = await gatedPromise;
      expect(gatedRes.kind === "message" && gatedRes.text).toContain("ok:main:GATED_PROMPT");

      // 3. `thread.before_fork` reject & env override!
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      await expect(
        runtime.forkThread(mainClaims, {
          title: "FORBIDDEN_FORK",
          goal: "nope",
          role: "worker",
          prompt: "nope",
          wikiPaths: ["/root.md"],
        }),
      ).rejects.toThrow(/fork denied/);

      // 4. `tool.before_call` rejects forbidden MCP tool arguments cleanly.
      const mainTok = tokensSeen.get("main")!;
      const blockedTool = await mcp.handleRequest(mainTok, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "wiki_tree", arguments: { prefix: "/forbidden" } },
      });
      expect((blockedTool.result as { isError?: boolean }).isError).toBe(true);

      // 5. Inter-worker communication: Lead supervisor forks Worker A & Worker B in same subtree;
      //    separate Branch C is outside their subtree!
      const lead = await runtime.forkThread(mainClaims, {
        title: "Lead",
        goal: "Coordinate A & B",
        role: "supervisor",
        prompt: "lead start",
        wikiPaths: ["/root.md"],
      });
      const leadClaims = { ownerId: lead.id, role: "supervisor" as const, ownedWikiScopes: ["/"] };
      const workerA = await runtime.forkThread(leadClaims, {
        title: "Worker A",
        goal: "Build API",
        role: "worker",
        prompt: "a start",
        wikiPaths: ["/root.md"],
      });
      const workerB = await runtime.forkThread(leadClaims, {
        title: "Worker B",
        goal: "Build UI",
        role: "worker",
        prompt: "b start",
        wikiPaths: ["/root.md"],
      });
      const otherBranch = await runtime.forkThread(mainClaims, {
        title: "Other Branch",
        goal: "Unrelated work",
        role: "worker",
        prompt: "c start",
        wikiPaths: ["/root.md"],
      });
      await runtime.waitForThreads([workerA.id, workerB.id, otherBranch.id], 3000);

      // Verify `thread.before_fork` injected FORK_TAG env var.
      expect(seenConfigs.find((c) => c.ownerId === workerA.id)?.options.envVars?.["FORK_TAG"]).toBe(
        workerA.id,
      );

      // Worker A discovers sibling peers via `thread_peers` MCP tool.
      const tokA = tokensSeen.get(workerA.id)!;
      const peersRes = await mcp.handleRequest(tokA, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "thread_peers", arguments: {} },
      });
      const peerIds = (
        peersRes.result as { structuredContent: { peers: { id: string }[] } }
      ).structuredContent.peers.map((p) => p.id);
      expect(peerIds).toContain(workerB.id);
      expect(peerIds).toContain(lead.id);
      expect(peerIds).not.toContain(otherBranch.id);

      // Worker A messages Worker B via `thread_send` -> delivered to B's log, main ledger stays clean!
      const send1 = await mcp.handleRequest(tokA, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "thread_send",
          arguments: { thread_id: workerB.id, message: "Schema is ready: v1" },
        },
      });
      expect(
        (send1.result as { structuredContent: { delivered: boolean } }).structuredContent.delivered,
      ).toBe(true);
      await runtime.waitForThreads([workerB.id], 3000);
      await new Promise((r) => setTimeout(r, 30));

      const bPrompts = seenPromptsByOwner.get(workerB.id) ?? [];
      expect(
        bPrompts.some((p) => p.includes("Peer message from") && p.includes("Schema is ready: v1")),
      ).toBe(true);
      const bEvents = store.threadLogs.readEvents(workerB.logPath);
      expect(
        bEvents.some(
          (e) => e.kind === "message" && e.actor === "peer" && e.senderThreadId === workerA.id,
        ),
      ).toBe(true);

      // Cross-subtree peer message is FORBIDDEN!
      const crossSend = await mcp.handleRequest(tokA, {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "thread_send", arguments: { thread_id: otherBranch.id, message: "leak" } },
      });
      expect((crossSend.result as { isError?: boolean }).isError).toBe(true);

      // Anti-ping-pong cap (`maxPeerMessagesPerSubtree: 2`): 2nd message passes, 3rd is rejected!
      const send2 = await mcp.handleRequest(tokA, {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "thread_send",
          arguments: { thread_id: workerB.id, message: "Second ping" },
        },
      });
      expect((send2.result as { isError?: boolean }).isError).not.toBe(true);
      const send3 = await mcp.handleRequest(tokA, {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "thread_send",
          arguments: { thread_id: workerB.id, message: "Third ping blocked" },
        },
      });
      expect((send3.result as { isError?: boolean }).isError).toBe(true);

      // 6. `thread.before_land` reject + artifact augmentation + `thread.after_seal`!
      await expect(
        runtime.landThread(leadClaims, { threadId: workerA.id, summary: "REJECT_LAND" }),
      ).rejects.toThrow(/land gate failed/);
      await runtime.landThread(leadClaims, { threadId: workerA.id, summary: "Worker A done" });
      await runtime.discardThread(leadClaims, workerB.id, "No longer needed");
      await runtime.landThread(mainClaims, { threadId: otherBranch.id, summary: "Branch C done" });
      expect(sealedLog).toContain(`${workerA.id}:landed`);
      expect(sealedLog).toContain(`${workerB.id}:discarded`);
      const landEntry = store.ledger
        .readTail(10, ["thread_land"])
        .find((e) => e.kind === "thread_land" && e.threadId === otherBranch.id);
      expect(
        landEntry?.kind === "thread_land" &&
          landEntry.artifacts?.some((a) => a.label === "hook-artifact"),
      ).toBe(true);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});

describe("attention scheduling", () => {
  afterEach(() => vi.useRealTimers());

  it.each(['{"outcome":"noop"}', "No wiki updates needed."])(
    "verifies scheduled reflection %s without chat",
    async (finalText) => {
      vi.useFakeTimers();
      const dir = makeTempDir();
      const store = openDataStore(dir);
      const providers = new ProviderRegistry();
      const turns: string[] = [];
      providers.register(
        new MockProviderAdapter("mock", async function* ({ segment }) {
          turns.push(segment.ownerId);
          yield { kind: "turn_completed", status: "completed", finalText };
        }),
      );
      const runtime = new PitchforkRuntime({
        store,
        providers,
        wiki: new GitWikiStore(path.join(dir, "wiki")),
        config: resolveRuntimeConfig({ defaultProvider: "mock" }),
      });
      const child = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          origin: "reflection",
          wakeTier: "silent",
          title: "Scheduled reflection",
          goal: "Review",
          role: "worker",
          prompt: "Reflect",
          wikiPaths: ["/root.md"],
        },
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(turns).toEqual([child.id]);
      expect(store.ledger.readTail(50, ["message"])).toEqual([]);
      expect(store.ledger.getThread(child.id)).toMatchObject({
        status: "landed",
        verification: { checks: [{ name: "structured-noop-housekeeping", passed: true }] },
      });
      expect(store.ledger.listInboxItems()).toEqual([]);
      await runtime.shutdown();
      store.close();
    },
  );

  it("announces expiry cleanly without automatic routine Inbox drip", async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const runtime = new PitchforkRuntime({
      store,
      providers: new ProviderRegistry(),
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    store.ledger.upsertInboxItem({
      sourceKind: "test",
      sourceId: "b",
      id: "b",
      priority: 10,
      title: "b",
    });
    store.ledger.setInboxStatus("b", "snoozed", new Date(Date.now() + 100).toISOString());
    runtime.recoverOnStartup();
    const updates = vi.fn();
    runtime.onEvent((event) => {
      if (event.type === "inbox_updated") updates();
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(updates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(updates).toHaveBeenCalledTimes(1);
    await runtime.shutdown();
    store.close();
  });
});

it("scopes Inbox MCP actions, honors ask_human and permits single or grouped manual claims", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock", attention: { idleDebounceMs: 0 } }),
  });
  const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
  const token = runtime.tokens.issue(main);
  const worker = runtime.tokens.issue({ ...main, role: "worker" });
  const mcp = new PitchforkMcpServer(runtime);
  const call = (name: string, args = {}, auth = token) =>
    mcp.handleRequest(auth, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
  // Retired inbox_* MCP tools are completely removed; ask_human replaces them and stays supervisor-only.
  for (const retired of [
    "inbox_list",
    "inbox_enqueue",
    "inbox_claim",
    "inbox_snooze",
    "inbox_resolve",
  ]) {
    expect((await call(retired, {}, worker)).error?.code).toBe(-32601);
    expect((await call(retired, {}, token)).error?.code).toBe(-32601);
  }
  expect(
    (await call("ask_human", { kind: "decision", title: "Worker?" }, worker)).error?.code,
  ).toBe(-32003);
  expect(
    (await call("ask_human", { kind: "decision", title: "Proceed?" }, token)).error,
  ).toBeUndefined();
  expect(store.ledger.listAttentionItems({ status: "open" })).toHaveLength(1);
  await runtime.shutdown();
  store.close();
});

it("commits supervisor wiki edits autonomously and rejects invalid lint", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const runtime = new PitchforkRuntime({
    store,
    providers: new ProviderRegistry(),
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  try {
    const main = { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] } as const;
    const input = {
      path: "/projects/demo.md",
      action: "upsert",
      reason: "Document demo",
      sourceEntries: ["system:bootstrap"],
      content: "---\ntitle: Demo\nsummary: Demo rules.\n---\n\n## Rules\n- Keep it simple.\n",
    } as const;
    expect(runtime.proposeWikiChange(main, { ...input, content: "invalid" }).status).toBe(
      "lint_failed",
    );
    const committed = runtime.proposeWikiChange(main, input);
    expect(committed.status).toBe("committed");
    expect(runtime.wiki.readRaw(input.path)).toBe(input.content);
  } finally {
    await runtime.shutdown();
    store.close();
  }
});

it("rejects approving stale manual wiki proposals after intervening human edits", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const runtime = new PitchforkRuntime({
    store,
    providers: new ProviderRegistry(),
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({ defaultProvider: "mock" }),
  });
  try {
    const page = "/projects/demo.md";
    const content = "---\ntitle: Demo\nsummary: Demo rules.\n---\n\n## Rules\n- Keep it simple.\n";
    runtime.writeWikiNodeHuman(page, content);
    const preview = runtime.wiki.previewProposal("upsert", page, content + "- Proposed.\n");
    const proposal = store.ledger.createWikiProposal({
      threadId: "main",
      path: page,
      action: "upsert",
      diffText: preview.diffText,
      contentText: content + "- Proposed.\n",
      reason: "Revise demo",
      sourceEntries: ["system:bootstrap"],
    });
    const updated = content + "- Human edit.\n";
    const { gitCommit } = runtime.writeWikiNodeHuman(page, updated);
    expect(() => runtime.approveWikiProposal(proposal.id)).toThrow(/stale wiki proposal/i);
    expect(runtime.wiki.getHeadCommit()).toBe(gitCommit);
    expect(runtime.wiki.readRaw(page)).toBe(updated);
  } finally {
    await runtime.shutdown();
    store.close();
  }
});

it("hydrates system instructions cleanly when a glob-mounted dir contains malformed filenames", () => {
  const dir = makeTempDir();
  const wiki = new GitWikiStore(path.join(dir, "wiki"));
  wiki.applyCommit(
    "upsert",
    "/big/good.md",
    "---\ntitle: Good Node\nsummary: Valid mounted node.\n---\n\n## Rules\n- Keep clean.\n",
    { reason: "Seed valid node", sourceEntries: ["system:bootstrap"] },
  );
  wiki.applyCommit(
    "upsert",
    "/projects/glob-safe/index.md",
    "---\ntitle: Glob Safe\nsummary: Mounts directory with stray file.\nmounts:\n  - /big/*\n---\n\n## Rules\n- Hydrate safely.\n",
    { reason: "Seed glob-safe project", sourceEntries: ["system:bootstrap"] },
  );
  fs.writeFileSync(path.join(wiki.repoDir, "big", "Bad.md"), "# Not valid\n", "utf8");

  expect(wiki.buildTreeMap().map((entry) => entry.path)).not.toContain("/big/Bad.md");
  const { instructions, bundle } = buildSystemInstructions(wiki, {
    ownerId: "main",
    role: "supervisor",
    wikiPaths: ["/projects/glob-safe/index.md"],
  });
  expect(bundle.nodes.map((n) => n.path)).toContain("/big/good.md");
  expect(bundle.nodes.map((n) => n.path)).not.toContain("/big/Bad.md");
  expect(instructions).toContain("<!-- wiki:/big/good.md -->");
  expect(instructions).not.toContain("/big/Bad.md");
});
