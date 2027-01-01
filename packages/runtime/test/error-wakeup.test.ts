import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  PitchforkRuntime,
  ProviderRegistry,
  type RuntimeEvent,
  resolveRuntimeConfig,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-error-wakeup-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

async function settleTicks(ms = 60): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Main 1-shot unclassified failure wakeup", () => {
  it("triggers exactly 1 recovery wakeup on unclassified mid-turn failure without adding a fake human ledger entry and reuses the live segment", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const receivedTurns: { readonly segmentId: string; readonly text: string }[] = [];
    let callCount = 0;

    const adapter = new MockProviderAdapter("codex", async function* ({ segment, input }) {
      callCount++;
      receivedTurns.push({ segmentId: segment.segmentId, text: input.text });
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };

      if (callCount === 1) {
        yield { kind: "text_delta", text: "Starting work..." };
        yield { kind: "error", message: "Unexpected JSON-RPC frame EOF", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }

      yield { kind: "text_delta", text: "Recovered and finished the remaining step." };
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex", autoWakeSupervisors: false }),
    });

    try {
      await runtime.sendMainMessage("Refactor the parser module");

      await waitFor(() => receivedTurns.length >= 2);
      await settleTicks();

      // Exactly 1 recovery wakeup fired on the same live segment (preserving context & KV cache).
      expect(receivedTurns).toHaveLength(2);
      expect(adapter.startedConfigs).toHaveLength(1);
      expect(receivedTurns[1]?.segmentId).toBe(receivedTurns[0]?.segmentId);
      expect(receivedTurns[1]?.text).toBe(
        "[System event: Previous turn failed (codex): Unexpected JSON-RPC frame EOF. Inspect where you left off, finish any incomplete step or adjust your approach, and report to the user if blocked.]",
      );

      // Ledger contains ONLY the original human entry (no fake human message) plus assistant replies.
      const messages = store.ledger.readTail(20, ["message"]);
      const humanMessages = messages.filter((e) => e.kind === "message" && e.role === "human");
      const assistantMessages = messages.filter(
        (e) => e.kind === "message" && e.role === "assistant",
      );
      expect(humanMessages).toHaveLength(1);
      expect(humanMessages[0]?.kind === "message" && humanMessages[0].text).toBe(
        "Refactor the parser module",
      );
      expect(
        assistantMessages.some(
          (e) => e.kind === "message" && e.text === "Recovered and finished the remaining step.",
        ),
      ).toBe(true);

      // Active segment was NOT unnecessarily sealed.
      const segments = store.ledger.listSegments("main");
      expect(segments).toHaveLength(1);
      expect(segments[0]?.status).toBe("active");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("enforces a hard circuit breaker when the recovery wakeup itself fails (zero loops) and surfaces the failure cleanly", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const receivedPrompts: string[] = [];
    const events: RuntimeEvent[] = [];

    const adapter = new MockProviderAdapter("antigravity", async function* ({ input }) {
      receivedPrompts.push(input.text);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield {
        kind: "error",
        message: `Unclassified provider panic #${receivedPrompts.length}`,
        retryable: false,
      };
      yield { kind: "turn_completed", status: "failed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "antigravity" }),
    });
    runtime.onEvent((e) => events.push(e));

    try {
      await runtime.sendMainMessage("Run deployment check");

      await waitFor(() => receivedPrompts.length >= 2);
      await settleTicks(100);

      // Exactly 1 initial turn + 1 recovery wakeup -> zero further auto-wakeups!
      expect(receivedPrompts).toHaveLength(2);
      expect(receivedPrompts[1]).toContain(
        "[System event: Previous turn failed (antigravity): Unclassified provider panic #1.",
      );

      // Failure of the recovery wakeup is surfaced cleanly via turn_finished.
      const finishedEvents = events.filter(
        (e): e is Extract<RuntimeEvent, { type: "turn_finished" }> =>
          e.type === "turn_finished" && e.ownerId === "main",
      );
      expect(finishedEvents).toHaveLength(2);
      expect(finishedEvents[0]).toMatchObject({
        status: "failed",
        error: "Unclassified provider panic #1",
      });
      expect(finishedEvents[1]).toMatchObject({
        status: "failed",
        error: "Unclassified provider panic #2",
      });

      // No fake human message added to ledger.
      const humanMessages = store.ledger
        .readTail(20, ["message"])
        .filter((e) => e.kind === "message" && e.role === "human");
      expect(humanMessages).toHaveLength(1);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("resets the circuit breaker after a subsequent completed Main turn so a later unrelated failure can trigger 1 recovery wakeup again", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const receivedPrompts: string[] = [];
    let mode: "fail" | "succeed" = "fail";

    const adapter = new MockProviderAdapter("codex", async function* ({ input }) {
      receivedPrompts.push(input.text);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (mode === "fail") {
        yield { kind: "error", message: "Stream crashed unexpectedly", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }
      yield { kind: "text_delta", text: "All good." };
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    try {
      // Failure chain #1: initial turn fails + recovery wakeup also fails -> breaker tripped.
      await runtime.sendMainMessage("First task");
      await waitFor(() => receivedPrompts.length === 2);
      await settleTicks();
      expect(receivedPrompts).toHaveLength(2);

      // Another failing turn BEFORE any completed turn stays blocked by the tripped breaker.
      await runtime.sendMainMessage("Still broken task");
      await settleTicks();
      expect(receivedPrompts).toHaveLength(3);

      // Subsequent completed Main turn resets the circuit breaker.
      mode = "succeed";
      await runtime.sendMainMessage("Healthy turn");
      expect(receivedPrompts).toHaveLength(4);

      // Failure chain #2: later unrelated failure triggers 1 recovery wakeup again!
      mode = "fail";
      await runtime.sendMainMessage("Later failing task");
      await waitFor(() => receivedPrompts.length === 6);
      await settleTicks();

      expect(receivedPrompts).toHaveLength(6);
      expect(receivedPrompts[5]).toContain(
        "[System event: Previous turn failed (codex): Stream crashed unexpectedly.",
      );
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("skips recovery wakeup on interrupted turns, auth_required errors, and when turn.after_finish schedules a retry", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const receivedPrompts: string[] = [];
    let retryTestAttempts = 0;

    const adapter = new MockProviderAdapter("pi", async function* ({ input }) {
      receivedPrompts.push(input.text);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };

      if (input.text === "interrupted-case") {
        yield { kind: "turn_completed", status: "interrupted" };
        return;
      }
      if (input.text === "auth-hint-case") {
        yield {
          kind: "recovery_hint",
          hint: "auth_required",
          retryable: false,
          message: "Session needs re-authentication",
        };
        yield { kind: "error", message: "Provider rejected credentials", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }
      if (input.text === "auth-text-401-case") {
        yield { kind: "error", message: "HTTP 401 Unauthorized: login required", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }
      if (input.text === "provider-retry-case") {
        retryTestAttempts++;
        if (retryTestAttempts === 1) {
          yield { kind: "error", message: "503 Service Unavailable", retryable: true };
          yield { kind: "turn_completed", status: "failed" };
          return;
        }
        yield { kind: "text_delta", text: "Succeeded on retry attempt 2" };
        yield { kind: "turn_completed", status: "completed" };
        return;
      }

      yield { kind: "text_delta", text: "ok" };
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "pi" }),
    });

    // Simulate `provider-retry` scheduling a retry on transient errors.
    runtime.onHook(
      "turn.after_finish",
      (ctx) => {
        if (ctx.status === "failed" && ctx.errorCategory === "transient" && ctx.attemptNumber < 2) {
          return { action: "retry", delayMs: 5, reason: "transient (pi)" };
        }
        return undefined;
      },
      "provider-retry",
    );

    try {
      // 1. Interrupted turn -> zero wakeup.
      await runtime.sendMainMessage("interrupted-case");
      await settleTicks();
      expect(receivedPrompts).toEqual(["interrupted-case"]);

      // 2. recovery_hint: auth_required -> zero wakeup.
      await runtime.sendMainMessage("auth-hint-case");
      await settleTicks();
      expect(receivedPrompts).toEqual(["interrupted-case", "auth-hint-case"]);

      // 3. 401 / unauthorized / login required error text -> zero wakeup.
      await runtime.sendMainMessage("auth-text-401-case");
      await settleTicks();
      expect(receivedPrompts).toEqual(["interrupted-case", "auth-hint-case", "auth-text-401-case"]);

      // 4. turn.after_finish (`provider-retry`) schedules a retry -> no double-firing recovery wakeup!
      const reply = await runtime.sendMainMessage("provider-retry-case");
      await settleTicks();
      expect(retryTestAttempts).toBe(2);
      expect(reply.kind === "message" && reply.text).toBe("Succeeded on retry attempt 2");
      expect(receivedPrompts).toEqual([
        "interrupted-case",
        "auth-hint-case",
        "auth-text-401-case",
        "provider-retry-case",
        "provider-retry-case",
      ]);
      expect(receivedPrompts.some((p) => p.startsWith("[System event: Previous turn failed"))).toBe(
        false,
      );
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("seals the expired segment when recovery_hint 'session_expired' accompanies the failure and hydrates a fresh segment from Pitchfork's ledger", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const receivedTurns: {
      readonly segmentId: string;
      readonly nativeSessionId?: string;
      readonly text: string;
    }[] = [];

    const adapter = new MockProviderAdapter("codex", async function* ({ segment, input }) {
      receivedTurns.push({
        segmentId: segment.segmentId,
        ...(segment.nativeSessionId !== undefined
          ? { nativeSessionId: segment.nativeSessionId }
          : {}),
        text: input.text,
      });
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };

      if (input.text === "Continue migration plan") {
        yield {
          kind: "recovery_hint",
          hint: "session_expired",
          retryable: false,
          message: "Remote conversation expired",
        };
        yield { kind: "error", message: "Remote conversation expired", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }

      yield { kind: "text_delta", text: `Handled: ${input.text}` };
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex", defaultModel: "gpt-5.4" }),
    });

    try {
      // Seed conversation history in the first segment.
      await runtime.sendMainMessage("Draft migration plan");
      expect(adapter.startedConfigs).toHaveLength(1);
      const firstSegId = receivedTurns[0]?.segmentId;
      expect(firstSegId).toBeDefined();

      // Second turn fails with recovery_hint: "session_expired".
      await runtime.sendMainMessage("Continue migration plan");

      // Wait for the 1-shot recovery wakeup on a freshly hydrated segment.
      await waitFor(() => receivedTurns.length >= 3);
      await settleTicks();

      expect(receivedTurns).toHaveLength(3);
      const recoveryTurn = receivedTurns[2];
      expect(recoveryTurn).toBeDefined();
      expect(recoveryTurn?.segmentId).not.toBe(firstSegId);
      expect(recoveryTurn?.text).toBe(
        "[System event: Previous turn failed (codex): Remote conversation expired. Inspect where you left off, finish any incomplete step or adjust your approach, and report to the user if blocked.]",
      );

      // Expired segment was sealed with reason `session_error`, and a fresh segment started on the same provider/model.
      const segments = store.ledger.listSegments("main");
      expect(segments).toHaveLength(2);
      expect(segments[0]).toMatchObject({
        id: firstSegId,
        status: "sealed",
        sealReason: "session_error",
      });
      expect(segments[1]).toMatchObject({
        id: recoveryTurn?.segmentId,
        status: "active",
        provider: "codex",
        model: "gpt-5.4",
      });

      // Fresh segment was hydrated from Pitchfork's ledger containing the prior turns.
      expect(adapter.startedConfigs).toHaveLength(2);
      const freshHydration = adapter.startedConfigs[1]?.hydrationInput;
      expect(freshHydration?.recentEntriesText).toContain("Draft migration plan");
      expect(freshHydration?.recentEntriesText).toContain("Continue migration plan");

      // No fake human message was added to the ledger.
      const humanMessages = store.ledger
        .readTail(20, ["message"])
        .filter((e) => e.kind === "message" && e.role === "human");
      expect(humanMessages.map((e) => (e.kind === "message" ? e.text : ""))).toEqual([
        "Draft migration plan",
        "Continue migration plan",
      ]);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("handles thrown mid-turn provider errors, resets breaker after a successful recovery wakeup, and never triggers on worker failures", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const mainPrompts: string[] = [];
    let mainFailCount = 0;

    const adapter = new MockProviderAdapter("opencode", async function* ({ config, input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };

      if (config.ownerId !== "main") {
        yield { kind: "error", message: "Worker exploded", retryable: false };
        yield { kind: "turn_completed", status: "failed" };
        return;
      }

      mainPrompts.push(input.text);
      if (input.text.startsWith("throw-task")) {
        mainFailCount++;
        throw new Error(`Unexpected stream throw #${mainFailCount}`);
      }

      yield { kind: "text_delta", text: "Recovered cleanly." };
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "opencode", autoWakeSupervisors: false }),
    });

    try {
      // 1. Thrown exception on Main triggers 1 recovery wakeup; when recovery succeeds, breaker resets.
      await expect(runtime.sendMainMessage("throw-task-1")).rejects.toThrow(
        "Unexpected stream throw #1",
      );
      await waitFor(() => mainPrompts.length === 2);
      await settleTicks();
      expect(mainPrompts[1]).toContain(
        "[System event: Previous turn failed (opencode): Unexpected stream throw #1.",
      );

      // 2. Because the recovery wakeup completed successfully, a later unrelated failure wakes Main again.
      await expect(runtime.sendMainMessage("throw-task-2")).rejects.toThrow(
        "Unexpected stream throw #2",
      );
      await waitFor(() => mainPrompts.length === 4);
      await settleTicks();
      expect(mainPrompts[3]).toContain(
        "[System event: Previous turn failed (opencode): Unexpected stream throw #2.",
      );

      // 3. A worker thread failure (ownerId !== "main") must NOT trigger Main's error-recovery wakeup.
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const worker = await runtime.forkThread(mainClaims, {
        title: "Failing Worker",
        goal: "Fail on worker thread",
        role: "worker",
        prompt: "do worker task",
        wikiPaths: ["/root.md"],
      });
      await runtime.waitForThreads([worker.id], 3_000);
      await settleTicks();
      expect(store.ledger.getThread(worker.id)?.status).toBe("failed");
      expect(mainPrompts).toHaveLength(4);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});
