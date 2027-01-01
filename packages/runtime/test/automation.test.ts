import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";

const cases = [
  // scenario, configured tier, final status, main turns, inbox items
  ["startup-timeout", "batched", "failed", 1, 0],
  ["startup", "silent", "failed", 1, 0],
  ["shutdown", "silent", "failed", 1, 0],
  ["pass", "urgent", "landed", 0, 0],
  ["resolved", "batched", "ready_to_land", 0, 1],
  ["reuse", "batched", "ready_to_land", 0, 1],
  ["mismatch", "batched", "ready_to_land", 0, 1],
  ["queued-timeout", "silent", "failed", 1, 0],
  ["pending", "batched", "ready_to_land", 0, 1],
  ["failed-tool", "batched", "ready_to_land", 0, 1],
  ["unpaired", "batched", "ready_to_land", 0, 1],
  ["tools", "batched", "landed", 0, 0],
  ["manual", "silent", "ready_to_land", 1, 0],
  ["legacy", "batched", "ready_to_land", 0, 1],
  ["prose", "batched", "ready_to_land", 0, 1],
  ["silent", "silent", "ready_to_land", 0, 0],
  ["urgent", "urgent", "ready_to_land", 1, 0],
  ["reviewer", "batched", "ready_to_land", 0, 1],
  ["approval", "silent", "waiting_approval", 0, 0],
  ["child", "batched", "ready_to_land", 0, 1],
  ["private", "batched", "ready_to_land", 0, 1],
  ["nonrepo", "batched", "landed", 0, 0],
  ["nonrepo-tool", "batched", "ready_to_land", 0, 1],
  ["empty", "batched", "landed", 0, 0],
  ["tracked", "batched", "ready_to_land", 0, 1],
  ["staged", "batched", "ready_to_land", 0, 1],
  ["implicit", "batched", "ready_to_land", 0, 1],
  ["broken", "batched", "ready_to_land", 0, 1],
  ["clean", "batched", "landed", 0, 0],
  ["shared", "batched", "ready_to_land", 0, 1],
  ["hint", "batched", "ready_to_land", 0, 1],
  ["worktree", "batched", "ready_to_land", 0, 1],
  ["reset", "batched", "ready_to_land", 0, 1],
  ["retry", "batched", "ready_to_land", 0, 1],
  ["failed", "silent", "failed", 1, 0],
  ["interrupted", "batched", "failed", 1, 0],
  ["late", "silent", "failed", 1, 0],
  ["timeout", "silent", "failed", 1, 0],
  ["error", "batched", "failed", 1, 0],
  ["truncated", "silent", "failed", 1, 0],
  ["conflict", "batched", "failed", 1, 0],
  ["duplicate", "silent", "failed", 1, 0],
  ["recovery", "batched", "failed", 1, 0],
] as const;

it.each(cases)("routes automation %s", async (scenario, wakeTier, status, wakes, inbox) => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-auto-"));
  const store = openDataStore(dir);
  const cwd = path.join(dir, "repo");
  const statuses: string[] = [];
  const providers = new ProviderRegistry();
  let turns = 0;
  let attempts = 0;
  const adapter = new MockProviderAdapter("mock", async function* ({ segment, config }) {
    if (segment.ownerId === "main") {
      turns++;
      yield { kind: "turn_completed", status: "completed", finalText: "Reviewed" };
      return;
    }
    attempts++;
    if (["tracked", "staged", "implicit"].includes(scenario))
      fs.writeFileSync(path.join(cwd, "tracked"), "changed");
    if (scenario === "staged") execFileSync("git", ["add", "tracked"], { cwd });
    if (scenario === "broken") fs.writeFileSync(path.join(cwd, ".git", "index"), "corrupt");
    if (["worktree", "private", "shared"].includes(scenario))
      fs.writeFileSync(path.join(config.cwd!, "changed"), "edit");
    if (scenario === "child") {
      const parent = store.ledger.getThread(segment.ownerId)!;
      store.ledger.createThread({
        parentId: parent.id,
        title: "Child",
        goal: "Child",
        role: "worker",
        forkRef: "child",
        logPath: "child",
        wikiCommit: parent.wikiCommit,
        wikiPaths: [],
        involvement: "check-in",
      });
    }
    if (scenario === "queued-timeout" && attempts === 1) {
      await runtime.sendThreadMessage(segment.ownerId, "Follow up", undefined, "async");
      await runtime.interruptOwner(segment.ownerId, "automation_timeout");
    }
    if (scenario === "pending" || scenario === "resolved") {
      const approval = store.ledger.createApproval({
        threadId: segment.ownerId,
        source: "ask_human",
        request: { kind: "user_question", question: "Continue?" },
      });
      if (scenario === "resolved") store.ledger.resolveApproval(approval.id, "answered");
    }
    if (scenario === "reuse" || scenario === "mismatch") {
      yield { kind: "tool_call", callId: "1", tool: "read", input: {} };
      yield {
        kind: "tool_result",
        callId: "1",
        tool: scenario === "reuse" ? "read" : "write",
        ok: true,
        summary: "Done",
      };
    }
    if (["tools", "reuse", "failed-tool", "unpaired", "nonrepo-tool"].includes(scenario)) {
      yield { kind: "tool_call", callId: "1", tool: "read", input: {} };
      if (scenario !== "unpaired")
        yield {
          kind: "tool_result",
          callId: "1",
          tool: "read",
          ok: scenario !== "failed-tool",
          summary: "Read",
        };
    }
    if (scenario === "approval")
      yield {
        kind: "interaction_requested",
        interactionId: "edit",
        payload: { kind: "approval", subject: "file_change", title: "Edit?" },
      };
    if (scenario === "late") await runtime.interruptOwner(segment.ownerId, "automation_timeout");
    if (scenario === "timeout") throw new Error("Timed out");
    if (scenario === "error") yield { kind: "error", message: "Oops", retryable: false };
    if (scenario === "hint")
      yield { kind: "recovery_hint", hint: "rate_limited", retryable: true, message: "Retry" };
    if (scenario === "reset") yield { kind: "output_reset" };
    if (scenario === "conflict") yield { kind: "text_delta", text: "Important" };
    if (scenario === "truncated") {
      yield { kind: "text_delta", text: "[PASS]" };
      return;
    }
    if (scenario === "duplicate") yield { kind: "turn_completed", status: "failed" };
    const finalText = ["prose", "urgent", "silent"].includes(scenario)
      ? "Check [PASS] again"
      : "  [PASS]\n";
    yield {
      kind: "turn_completed",
      finalText,
      status:
        scenario === "failed" || scenario === "interrupted"
          ? scenario
          : scenario === "retry" && attempts === 1
            ? "failed"
            : "completed",
    };
  });
  let published = false;
  if (scenario === "startup-timeout") {
    const start = adapter.startSegment.bind(adapter);
    vi.spyOn(adapter, "startSegment").mockImplementationOnce(async (config) => {
      await runtime.interruptOwner(config.ownerId, "automation_timeout");
      return start(config);
    });
  }
  if (scenario === "startup")
    vi.spyOn(adapter, "startSegment").mockRejectedValueOnce(new Error("Startup failed"));
  if (scenario === "shutdown")
    vi.spyOn(adapter, "stopSegment").mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(dir, "repo", "changed"), "edit");
    });
  providers.register(adapter);
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({
      defaultProvider: "mock",
      ...(scenario === "implicit" ? {} : { defaultCwd: cwd }),
      wakeupDebounceMs: 1,
    }),
  });
  try {
    if (scenario === "retry")
      runtime.onHook(
        "turn.after_finish",
        (ctx) =>
          ctx.attemptNumber === 1
            ? { action: "retry", delayMs: 1, reason: "Retry" }
            : { action: "none" },
        "test",
      );
    runtime.onEvent((event) => {
      if (event.type === "thread_updated") statuses.push(event.thread.status);
      if (
        event.type === "ledger_entry" &&
        event.entry.kind === "thread_fork" &&
        event.entry.automationTrigger
      ) {
        published =
          adapter.startedConfigs.length === 0 && !!store.ledger.getThread(event.entry.threadId);
      }
    });
    fs.mkdirSync(cwd);
    if (scenario.startsWith("nonrepo")) fs.writeFileSync(path.join(cwd, "existing"), "data");
    if (
      [
        "worktree",
        "shared",
        "tools",
        "failed-tool",
        "unpaired",
        "tracked",
        "staged",
        "broken",
        "clean",
        "implicit",
      ].includes(scenario)
    ) {
      execFileSync("git", ["init", "-q", cwd]);
      fs.writeFileSync(path.join(cwd, "tracked"), "base");
      execFileSync("git", ["add", "tracked"], { cwd });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.org",
          "commit",
          "--allow-empty",
          "-qm",
          "base",
        ],
        { cwd },
      );
    }
    if (scenario === "implicit") vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const trigger = scenario === "manual" ? "manual" : "schedule";
    const thread =
      scenario === "recovery"
        ? store.ledger.createThread({
            origin: "automation",
            wakeTier,
            parentId: "main",
            title: "Interrupted",
            goal: "Check",
            role: "worker",
            forkRef: "ledger#1",
            logPath: "orphan",
            wikiCommit: "base",
            wikiPaths: [],
            involvement: "check-in",
          })
        : await runtime.forkThread(
            { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
            {
              role: scenario === "reviewer" ? "reviewer" : "worker",
              title: "Check",
              goal: "Check",
              prompt: "Check",
              wikiPaths: ["/root.md"],
              origin: "automation",
              wakeTier,
              ...(scenario === "legacy" ? {} : { automationTrigger: trigger }),
              ...(["empty", "private", "shared", "shutdown"].includes(scenario) ? { cwd } : {}),
              ...(scenario === "worktree" ? { cwd, workspace: "worktree" } : {}),
            },
          );
    await vi.advanceTimersByTimeAsync(20);
    if (scenario === "recovery") {
      runtime.recoverOnStartup();
      await vi.advanceTimersByTimeAsync(20);
    }
    if (scenario !== "legacy" && scenario !== "recovery")
      expect(store.threadLogs.getEvent(thread.logPath, 1)).toMatchObject({
        automationTrigger: trigger,
      });
    expect(published).toBe(scenario !== "legacy" && scenario !== "recovery");
    if (scenario === "startup-timeout") {
      expect(attempts).toBe(0);
      expect(store.ledger.getActiveSegment(thread.id)).toBeFalsy();
    }
    const result = store.ledger.getThread(thread.id)!;
    if (scenario === "queued-timeout") expect(attempts).toBe(1);
    expect(result.status).toBe(status);
    expect(result.wakeTier).toBe(wakes ? "urgent" : wakeTier);
    expect(turns).toBe(wakes);
    expect(store.ledger.listInboxItems()).toHaveLength(inbox);
    if (status === "landed") {
      expect(statuses).not.toContain("ready_to_land");
      expect(
        store.ledger.readRange({ limit: 10, kinds: ["thread_fork", "thread_land"] }),
      ).toMatchObject([
        { kind: "thread_fork", automationTrigger: "schedule", threadId: thread.id },
        { kind: "thread_land", summary: "[PASS]", threadId: thread.id },
      ]);
      expect(result.verification?.checks).toEqual([
        { name: "scheduled-automation-pass", passed: true },
      ]);
      expect(store.ledger.readRange({ limit: 100, kinds: ["message"] })).toEqual([]);
    } else expect(result.verification).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  }
});
