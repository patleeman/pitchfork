import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CanonicalEvent, TurnInput } from "@pitchfork/core";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { describe, expect, it, vi } from "vitest";

const mainClaims = {
  ownerId: "main" as const,
  role: "supervisor" as const,
  ownedWikiScopes: ["/"],
};

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-att-wakeup-"));
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeRuntime(
  dir: string,
  handler?: (ctx: {
    ownerId: string;
    input: TurnInput;
  }) => AsyncGenerator<CanonicalEvent, void, unknown>,
) {
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const calls: Array<{ ownerId: string; text: string }> = [];
  const adapter = new MockProviderAdapter("mock", async function* ({ segment, input }) {
    calls.push({ ownerId: segment.ownerId, text: input.text });
    if (handler) {
      yield* handler({ ownerId: segment.ownerId, input });
      return;
    }
    yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
    yield { kind: "turn_completed", status: "completed", finalText: "Acknowledged by mock" };
  });
  providers.register(adapter);
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({
      defaultProvider: "mock",
      worktreeRoot: path.join(dir, "worktrees"),
      attention: { idleDebounceMs: 0, pushGraceMs: 0 },
    }),
  });
  return { runtime, store, calls };
}

function listMainHumanMessages(store: ReturnType<typeof openDataStore>) {
  return store.ledger.readTail(100).filter((e) => e.kind === "message" && e.role === "human");
}

describe("Attention reply & legacy user_question wakeups", () => {
  it("Test 1: answerAttention on a ::ask / non-blocking decision (optionId, free text, and both) resolves and wakes Main with title + answer + topicId", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      const chipItem = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        topicId: "top_release",
        title: "Push release tag?",
        options: [
          { id: "push_now", label: "Push now" },
          { id: "wait", label: "Wait" },
        ],
        blocking: false,
      }).item;

      const resolvedChip = await runtime.answerAttention(chipItem.id, { optionId: "push_now" });
      expect(resolvedChip.status).toBe("answered");

      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2_000 });
      expect(calls[0]!.ownerId).toBe("main");
      expect(calls[0]!.text).toContain("Push release tag?");
      expect(calls[0]!.text).toContain("Push now");

      const humanMsgs1 = listMainHumanMessages(store);
      expect(humanMsgs1).toHaveLength(1);
      expect(humanMsgs1[0]!.topicId).toBe("top_release");
      expect(humanMsgs1[0]!.text).toBe('[Reply to "Push release tag?"]\nPush now');

      const textItem = runtime.createAttention({
        kind: "decision",
        source: "ask_human",
        threadId: "main",
        title: "Which branch name?",
        blocking: false,
      }).item;

      await runtime.answerAttention(textItem.id, { text: "release/v0.1" });
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
      expect(calls[1]!.text).toContain("Which branch name?");
      expect(calls[1]!.text).toContain("release/v0.1");

      const bothItem = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        title: "Run migration?",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        blocking: false,
      }).item;

      await runtime.answerAttention(bothItem.id, {
        optionId: "yes",
        text: "After backup completes",
      });
      await vi.waitFor(() => expect(calls).toHaveLength(3), { timeout: 2_000 });
      expect(calls[2]!.text).toContain("Yes — After backup completes");
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 2: legacy resolveInteraction (user_question) on a pending ask_human approval with NO waiter resolves both approval & linked attention and dispatches exactly ONE Main turn", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      const { approval, attention } = await runtime.askHuman(mainClaims, {
        question: "Pick deployment target?",
        options: [
          { id: "staging", label: "Staging" },
          { id: "prod", label: "Production" },
        ],
        topicId: "top_deploy",
        blocking: false,
      });
      expect(approval).toBeDefined();
      expect(attention).toBeDefined();

      const resolved = await runtime.resolveInteraction(approval!.id, {
        kind: "user_question",
        answers: ["Staging"],
        freeText: "Smoke test first",
      });
      expect(resolved.status).toBe("answered");
      expect(store.ledger.getAttentionItem(attention!.id)?.status).toBe("answered");

      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2_000 });
      // Give any accidental duplicate a chance to appear.
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.text).toContain("Pick deployment target?");
      expect(calls[0]!.text).toContain("Staging — Smoke test first");
      const humanMsgs = listMainHumanMessages(store);
      expect(humanMsgs).toHaveLength(1);
      expect(humanMsgs[0]!.topicId).toBe("top_deploy");
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 3: answerAttention on a linked ask_human item with NO live waiter dispatches EXACTLY ONE Main turn (no double-wake across answerAttention + resolveInteraction)", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      const { approval, attention } = await runtime.askHuman(mainClaims, {
        question: "Keep old logs?",
        options: [
          { id: "keep", label: "Keep 30 days" },
          { id: "drop", label: "Drop now" },
        ],
        blocking: false,
      });
      expect(approval).toBeDefined();
      expect(attention).toBeDefined();

      const resolved = await runtime.answerAttention(attention!.id, { optionId: "keep" });
      expect(resolved.status).toBe("answered");
      expect(resolved.resolution?.optionId).toBe("keep");
      expect(resolved.resolution?.method).toBe("answer");
      expect(store.ledger.getApproval(approval!.id)?.status).toBe("answered");

      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(1);
      expect(calls[0]!.text).toContain("Keep old logs?");
      expect(calls[0]!.text).toContain("Keep 30 days");
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 4: answering a live blocking ask_human WITH an active #humanWaiters waiter resolves the waiter ONLY and does NOT dispatch a duplicate Main turn", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      const pending = runtime.askHuman(mainClaims, {
        kind: "decision",
        title: "Proceed with release?",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        blocking: true,
      });
      await Promise.resolve();
      const openItem = store.ledger.listAttentionItems({ status: "open" })[0]!;
      await runtime.answerAttention(openItem.id, { optionId: "yes" });
      const result = await pending;
      expect(result.response).toEqual({
        kind: "user_question",
        answers: ["Yes"],
        freeText: "Yes",
      });

      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(0);
      expect(listMainHumanMessages(store)).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 5: applyReplyToAttention (method: 'discuss') resolves the item and does NOT dispatch a duplicate Main turn", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      const { attention } = await runtime.askHuman(mainClaims, {
        question: "Rename widget?",
        blocking: false,
      });
      const res = await runtime.applyReplyToAttention(attention!.id, "Let's call it Orbit");
      expect(res?.resolved).toBe(true);
      expect(res?.item.status).toBe("answered");
      expect(res?.item.resolution?.method).toBe("discuss");

      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(0);
      expect(listMainHumanMessages(store)).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 6: ackAttention on notices/decisions (including linked non-blocking ask_human) does NOT wake Main", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      const notice = runtime.createAttention({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Build succeeded",
        blocking: false,
      }).item;
      const { attention: linkedDec, approval } = await runtime.askHuman(mainClaims, {
        question: "FYI: nightly failed",
        blocking: false,
      });

      const ackedNotice = await runtime.ackAttention(notice.id);
      const ackedDec = await runtime.ackAttention(linkedDec!.id);
      expect(ackedNotice.status).toBe("acknowledged");
      expect(ackedDec.status).toBe("acknowledged");
      expect(store.ledger.getApproval(approval!.id)?.status).toBe("answered");

      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(0);
      expect(listMainHumanMessages(store)).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 7: fulfillAttentionSecret without a live waiter wakes Main with secret name ONLY and NEVER leaks the secret value", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    const saved: Array<{ name: string; value: string }> = [];
    runtime.setSecretFulfillHandler((req) => {
      saved.push({ name: req.name, value: req.value });
    });
    const secretValue = "sk-live-DO_NOT_LEAK_987654321";
    try {
      const res = await runtime.askHuman(mainClaims, {
        kind: "secret",
        title: "Enter API key",
        secret: { name: "OPENAI_API_KEY", injectThreads: false },
      });
      const fulfilled = await runtime.fulfillAttentionSecret(res.attention!.id, secretValue);
      expect(fulfilled.status).toBe("fulfilled");
      expect(saved).toEqual([{ name: "OPENAI_API_KEY", value: secretValue }]);

      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2_000 });
      expect(calls[0]!.text).toBe("[Secret saved: OPENAI_API_KEY]");
      expect(calls[0]!.text).not.toContain(secretValue);

      const ledgerDump = JSON.stringify(store.ledger.readTail(100));
      expect(ledgerDump).not.toContain(secretValue);
      expect(JSON.stringify(fulfilled)).not.toContain(secretValue);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Test 8: answering a decision while Main is mid-turn returns promptly and queues cleanly behind the active turn", async () => {
    const dir = makeTempDir();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    let turnNum = 0;

    const { runtime, store, calls } = makeRuntime(dir, async function* ({ input }) {
      const n = ++turnNum;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (n === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      yield { kind: "turn_completed", status: "completed", finalText: `done-${n}` };
    });

    try {
      const firstTurn = runtime.sendMainMessage("Start long work");
      await firstStarted.promise;

      const dec = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        title: "Use fast mode?",
        options: [
          { id: "fast", label: "Fast" },
          { id: "full", label: "Full" },
        ],
        blocking: false,
      }).item;

      // Must resolve immediately even though Turn 1 is still blocked on releaseFirst.
      const resolved = await runtime.answerAttention(dec.id, { optionId: "fast" });
      expect(resolved.status).toBe("answered");
      expect(calls).toHaveLength(1);

      releaseFirst.resolve();
      await firstTurn;

      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
      expect(calls[1]!.text).toContain("Use fast mode?");
      expect(calls[1]!.text).toContain("Fast");
    } finally {
      releaseFirst.resolve();
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wakes Main on post-restart unawaited ask_human approval (allow/deny + reason) without waking on live waiter", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      // Simulate post-restart orphan ask_human approval (no #humanWaiters entry).
      const orphanApr = store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: { kind: "approval", title: "Delete old branch?" },
      });
      const orphanAtt = runtime.createAttention({
        kind: "approval",
        source: "ask_human",
        threadId: "main",
        title: "Delete old branch?",
        blocking: true,
        urgent: true,
        legacyRef: orphanApr.id,
      }).item;

      await runtime.approveAttention(orphanAtt.id, {
        decision: "deny",
        reason: "Keep for rollback",
      });
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2_000 });
      expect(calls[0]!.text).toBe(
        '[Approval deny for "Delete old branch?"]\nReason: Keep for rollback',
      );

      // Live blocking ask_human approval must only wake its waiter.
      const pending = runtime.askHuman(mainClaims, {
        kind: "approval",
        title: "Publish package?",
      });
      await Promise.resolve();
      const liveAtt = store.ledger
        .listAttentionItems({ status: "open" })
        .find((i) => i.title === "Publish package?")!;
      await runtime.approveAttention(liveAtt.id, { decision: "allow" });
      await pending;

      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(1);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("steers an active worker thread on unawaited reply and falls back to Main when discarded", async () => {
    const dir = makeTempDir();
    const workerStarted = deferred<void>();
    const releaseWorker = deferred<void>();
    const { runtime, store, calls } = makeRuntime(dir, async function* ({ ownerId, input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (ownerId !== "main") {
        workerStarted.resolve();
        await releaseWorker.promise;
      }
      yield { kind: "turn_completed", status: "completed", finalText: "done" };
    });
    try {
      const worker = await runtime.forkThread(mainClaims, {
        title: "Helper",
        goal: "Test worker steer",
        role: "worker",
        prompt: "Initial prompt",
        wikiPaths: [],
      });
      await workerStarted.promise;

      const workerDec = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: worker.id,
        title: "Keep fixture?",
        options: [{ id: "yes", label: "Yes" }],
        blocking: false,
      }).item;

      await runtime.answerAttention(workerDec.id, { optionId: "yes" });
      await vi.waitFor(
        () => {
          const events = store.threadLogs.readEvents(worker.logPath);
          expect(
            events.some(
              (e) =>
                e.kind === "message" &&
                e.actor === "supervisor" &&
                typeof e.text === "string" &&
                e.text.includes("Keep fixture?") &&
                e.text.includes("Yes"),
            ),
          ).toBe(true);
        },
        { timeout: 2_000 },
      );
      expect(calls.some((c) => c.ownerId === "main")).toBe(false);

      // Now discard the worker and answer a second decision -> falls back to Main cleanly.
      const fallbackDec = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: worker.id,
        title: "Late choice?",
        options: [{ id: "skip", label: "Skip" }],
        blocking: false,
      }).item;
      releaseWorker.resolve();
      await runtime.discardThread(mainClaims, worker.id, "Done early");
      await runtime.answerAttention(fallbackDec.id, { optionId: "skip" });

      await vi.waitFor(
        () =>
          expect(
            calls.some(
              (c) =>
                c.ownerId === "main" &&
                c.text.includes(worker.id) &&
                c.text.includes("Late choice?") &&
                c.text.includes("Skip"),
            ),
          ).toBe(true),
        { timeout: 2_000 },
      );
    } finally {
      releaseWorker.resolve();
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never lets askHuman metadata.source forge 'ext:' or 'provider' (no stranded waiter or double-wake)", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      // 1. Blocking askHuman with metadata.source: "ext:example" must still sync linked approval and unblock waiter with 0 extra Main turns.
      const blockingPromise = runtime.askHuman(mainClaims, {
        kind: "decision",
        title: "Approve forged ext blocking?",
        options: [{ id: "yes", label: "Yes" }],
        blocking: true,
        metadata: { source: "ext:example" },
      });
      await Promise.resolve();
      const blockingItem = store.ledger
        .listAttentionItems({ status: "open" })
        .find((i) => i.title === "Approve forged ext blocking?")!;
      expect(blockingItem.source).toBe("ask_human");
      expect(blockingItem.legacyRef).toMatch(/^apr_/);

      await runtime.answerAttention(blockingItem.id, { optionId: "yes" });
      const blockingRes = await blockingPromise;
      expect(blockingRes.response).toEqual({
        kind: "user_question",
        answers: ["Yes"],
        freeText: "Yes",
      });
      expect(store.ledger.getApproval(blockingItem.legacyRef as never)?.status).toBe("answered");

      // Legacy endpoint must reject double resolution now that the linked approval is already answered.
      await expect(
        runtime.resolveInteraction(blockingItem.legacyRef as never, {
          kind: "user_question",
          answers: ["Yes again"],
        }),
      ).rejects.toThrow(/already answered/i);

      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(0);

      // 2. Non-blocking askHuman with forged "EXT:upper" and "provider" sources must fall back to "ask_human",
      //    sync the linked approval, and wake Main EXACTLY ONCE.
      for (const forged of ["EXT:upper", "provider"]) {
        const res = await runtime.askHuman(mainClaims, {
          question: `Non-blocking ${forged}?`,
          blocking: false,
          metadata: { source: forged },
        });
        expect(res.attention!.source).toBe("ask_human");
        expect(res.approval).toBeDefined();

        const resolved = await runtime.answerAttention(res.attention!.id, { text: "Proceed" });
        expect(resolved.status).toBe("answered");
        expect(store.ledger.getApproval(res.approval!.id)?.status).toBe("answered");
        await expect(
          runtime.resolveInteraction(res.approval!.id, {
            kind: "user_question",
            answers: ["Duplicate"],
          }),
        ).rejects.toThrow(/already answered/i);
      }

      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(2);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wakes Main when fulfilling a non-blocking askHuman secret with benign metadata.source (e.g. 'setup') without leaking value or waking on ext:/provider", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    runtime.setSecretFulfillHandler(() => {});
    const secretValue = "sk-setup-NEVER_LEAK_123456";
    try {
      const res = await runtime.askHuman(mainClaims, {
        kind: "secret",
        title: "Setup API token",
        secret: { name: "SETUP_API_TOKEN", injectThreads: false },
        metadata: { source: "setup" },
      });
      expect(res.attention!.source).toBe("setup");

      const fulfilled = await runtime.fulfillAttentionSecret(res.attention!.id, secretValue);
      expect(fulfilled.status).toBe("fulfilled");

      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 2_000 });
      expect(calls[0]!.text).toBe("[Secret saved: SETUP_API_TOKEN]");
      expect(calls[0]!.text).not.toContain(secretValue);

      const ledgerDump = JSON.stringify(store.ledger.readTail(100));
      expect(ledgerDump).not.toContain(secretValue);
      expect(JSON.stringify(fulfilled)).not.toContain(secretValue);

      // Isolated ExtensionHost-style secret item ("ext:demo") must NOT wake Main on fulfillment.
      const extSecret = runtime.createAttention({
        kind: "secret",
        source: "ext:demo",
        threadId: "main",
        title: "Extension token",
        secretMeta: { name: "EXT_DEMO_TOKEN", injectThreads: false },
        blocking: false,
      }).item;
      await runtime.fulfillAttentionSecret(extSecret.id, "ext-val-do-not-leak");
      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(1);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels secret, blocking decision, non-blocking decision, and notice cleanly; rejects approvals (409) and never discards live threads", async () => {
    const dir = makeTempDir();
    const { runtime, store, calls } = makeRuntime(dir);
    try {
      // 1. Secret item cancels with status 'cancelled', actor 'human', method 'cancel'
      const secretRes = await runtime.askHuman(mainClaims, {
        kind: "secret",
        title: "Optional phone number",
        secret: { name: "CONTACT_PHONE", injectThreads: false },
      });
      const cancelledSecret = await runtime.cancelAttention(secretRes.attention!.id, {
        reason: "Not a secret",
      });
      expect(cancelledSecret.status).toBe("cancelled");
      expect(cancelledSecret.resolution).toMatchObject({
        actor: "human",
        method: "cancel",
        reason: "Not a secret",
      });

      // 2. Blocking decision with live waiter unblocks cleanly without discarding thread
      const workerThread = store.ledger.createThread({
        parentId: "main",
        rootAncestorId: "main",
        depth: 1,
        forkRef: "ent_cancel_test",
        role: "worker",
        title: "Live worker waiting on decision",
        goal: "Test cancel invariant",
        status: "active",
        host: "local",
        wikiCommit: runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: path.join(dir, "threads", "thr_cancel_test.jsonl"),
        createdAt: new Date().toISOString(),
      });
      const blockingPromise = runtime.askHuman(
        { ownerId: workerThread.id, role: "supervisor", ownedWikiScopes: ["/"] },
        {
          kind: "decision",
          title: "Choose deploy window?",
          options: [
            { id: "now", label: "Now" },
            { id: "later", label: "Later" },
          ],
          blocking: true,
        },
      );
      await Promise.resolve();
      const blockingItem = store.ledger
        .listAttentionItems({ status: "open" })
        .find((i) => i.title === "Choose deploy window?")!;
      expect(blockingItem.blocking).toBe(true);
      const cancelledBlocking = await runtime.cancelAttention(blockingItem.id);
      expect(cancelledBlocking.status).toBe("cancelled");
      expect(cancelledBlocking.resolution).toMatchObject({ actor: "human", method: "cancel" });

      const unblocked = await blockingPromise;
      expect(unblocked.response).toEqual({
        kind: "user_question",
        answers: ["Dismissed"],
        freeText: "Dismissed",
      });
      expect(store.ledger.getThread(workerThread.id)?.status).not.toBe("discarded");

      // 3. Non-blocking decision and notice cancel cleanly without waking Main
      const nonBlocking = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        title: "Optional refactor?",
        blocking: false,
      }).item;
      expect((await runtime.cancelAttention(nonBlocking.id)).status).toBe("cancelled");

      const notice = runtime.createAttention({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Sweep paused",
        blocking: false,
      }).item;
      expect((await runtime.cancelAttention(notice.id)).status).toBe("cancelled");

      // 4. Approval gates remain strictly fail-closed
      const approval = runtime.createAttention({
        kind: "approval",
        source: "ask_human",
        threadId: "main",
        title: "Approve destructive push?",
        blocking: true,
      }).item;
      await expect(runtime.cancelAttention(approval.id)).rejects.toMatchObject({
        name: "AttentionConflictError",
        status: 409,
      });
      expect(store.ledger.getAttentionItem(approval.id)?.status).toBe("open");

      // 5. Invalid reason (non-string or >500 chars) rejects before mutating state
      const guarded = runtime.createAttention({
        kind: "decision",
        source: "ask_human",
        threadId: "main",
        title: "Validation target",
        blocking: false,
      }).item;
      await expect(
        runtime.cancelAttention(guarded.id, { reason: 42 as unknown as string }),
      ).rejects.toThrow(/reason must be a string/i);
      expect(store.ledger.getAttentionItem(guarded.id)?.status).toBe("open");
      await expect(
        runtime.cancelAttention(guarded.id, { reason: "a".repeat(501) }),
      ).rejects.toThrow(/at most 500/i);
      expect(store.ledger.getAttentionItem(guarded.id)?.status).toBe("open");

      await new Promise((r) => setTimeout(r, 40));
      expect(calls).toHaveLength(0);
    } finally {
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
