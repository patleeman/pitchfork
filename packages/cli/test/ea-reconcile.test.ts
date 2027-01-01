import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { DEFAULT_ATTENTION, deriveInboxReplyTier, newThreadId } from "@pitchfork/core";
import {
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
  scanTestGamingDiff,
  ThrashDetector,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { applyLedgerMigrations, openDataStore, SqliteLedgerStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeBackoffMs,
  createReconcilerExtension,
  DEBOUNCE_MAX_WAIT_MS,
  DEBOUNCE_QUIET_MS,
  isSeverityEscalation,
  isSilentTickOutput,
  ReconcilerStateStore,
  reconcilerControllerFor,
} from "../src/extensions/reconciler.js";
import {
  collectTopicRepoCandidates,
  defaultReadGitRepoState,
  parseGitStatusPorcelain,
  resolveDefaultTrustedRepoRoots,
  scanFkdLogWithCursor,
} from "../src/extensions/topic-sensors.js";
import * as topicsMod from "../src/extensions/topics.js";
import * as triageMod from "../src/extensions/triage.js";
import { handleStatusDismissRoutes } from "../src/routes/status-dismiss.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ea-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTempDbPath(): string {
  return path.join(makeTempDir(), "ledger.db");
}

function makeJsonReq(method: string, url: string, body: unknown): http.IncomingMessage {
  const raw = Buffer.from(JSON.stringify(body), "utf8");
  const req = Readable.from([raw]) as unknown as http.IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    "content-type": "application/json",
    "content-length": String(raw.byteLength),
  };
  return req;
}

function makeMockRes(): {
  res: http.ServerResponse;
  result: () => { status: number; body: Record<string, unknown> };
} {
  let status = 200;
  let raw = "";
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.statusCode = code;
    },
    end(chunk?: string | Buffer) {
      if (chunk) raw += chunk.toString();
      this.headersSent = true;
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    result: () => ({
      status,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    }),
  };
}

function createFakeExtensionApi(runtime: PitchforkRuntime, dbPath: string) {
  const db = new DatabaseSync(dbPath);
  const eventListeners: Array<(ev: unknown) => void> = [];
  const hooks = new Map<string, Array<(ctx: unknown) => unknown>>();
  const services: Array<{ start?: () => void; stop?: () => void }> = [];
  const settings = new Map<string, unknown>();
  const api = {
    extensionId: "reconciler",
    runtime,
    openSqlite: () => db,
    settings: {
      define() {},
      get: () => Object.fromEntries(settings),
      update(patch: Record<string, unknown>) {
        for (const [k, v] of Object.entries(patch)) settings.set(k, v);
      },
      onChange() {
        return () => {};
      },
    },
    onEvent(fn: (ev: unknown) => void) {
      eventListeners.push(fn);
      return () => {};
    },
    onHook(name: string, fn: (ctx: unknown) => unknown) {
      const list = hooks.get(name) ?? [];
      list.push(fn);
      hooks.set(name, list);
      return () => {};
    },
    registerService(s: { start?: () => void; stop?: () => void }) {
      services.push(s);
    },
    registerInboxProvider() {},
    registerTool() {},
    registerAction() {},
    registerCommand() {},
    registerView() {},
    emitUpdate() {},
  };
  return {
    api,
    db,
    hooks,
    services,
    emit(ev: unknown) {
      for (const fn of eventListeners) fn(ev);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("EA Core migration v10 & defaults", () => {
  it("keeps deprecated autoDrip removed from DEFAULT_ATTENTION", () => {
    expect("autoDrip" in DEFAULT_ATTENTION).toBe(false);
  });

  it("supports suspended thread status without counting as active worker slot", () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    try {
      const thread = store.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "test",
        title: "Paused worker",
        goal: "Wait on human reply",
        role: "worker",
        status: "suspended",
        wikiCommit: "abc123",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/test.jsonl",
      });
      expect(thread.status).toBe("suspended");
      expect(store.countActiveThreads()).toBe(0);
      expect(store.getThread(thread.id)?.status).toBe("suspended");
    } finally {
      store.close();
    }
  });

  it("enforces unique waitpoint idempotency_key, atomic resolution, and TTL expiry (Defect 8)", () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    try {
      const wp1 = store.createWaitpoint({
        idempotencyKey: "wp-key-1",
        runId: "run_1",
        ownerId: "main",
        kind: "human",
        ttlAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const wp2 = store.createWaitpoint({
        idempotencyKey: "wp-key-1",
        runId: "run_1",
        ownerId: "main",
        kind: "human",
        ttlAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(wp2.tokenId).toBe(wp1.tokenId);

      // First resolve wins; racing expire finds zero rows.
      const resolved = store.resolveWaitpoint(wp1.tokenId, "resolved", { reply: "go" });
      expect(resolved?.status).toBe("resolved");
      expect(resolved?.resolvedPayload).toEqual({ reply: "go" });

      const second = store.resolveWaitpoint(wp1.tokenId, "expired");
      expect(second).toBeNull();
      expect(store.expireWaitpoints(new Date(Date.now() + 120_000).toISOString())).toEqual([]);

      // Defect 8: an expired waitpoint MUST NEVER resolve and transitions cleanly to 'expired'.
      const expiredWp = store.createWaitpoint({
        idempotencyKey: "wp-expired",
        runId: "run_2",
        ownerId: "main",
        kind: "human",
        ttlAt: new Date(Date.now() - 5_000).toISOString(),
      });
      const lateAttempt = store.resolveWaitpoint(expiredWp.tokenId, "resolved", { reply: "late" });
      expect(lateAttempt).toBeNull();
      expect(store.getWaitpoint(expiredWp.tokenId)?.status).toBe("expired");
    } finally {
      store.close();
    }
  });

  it("orders needs_reply inbox items cleanly above brief_update and rejects duplicate replies", () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    try {
      const update = store.upsertInboxItem({
        sourceKind: "reflection_receipt",
        sourceId: "ref_1",
        priority: 20,
        replyTier: "brief_update",
        title: "Wiki updated: /projects/pitchfork/index.md",
        body: "Auto-applied lint-clean reflection",
      });
      const ask = store.upsertInboxItem({
        sourceKind: "ask_human",
        sourceId: "ask_1",
        priority: 30,
        replyTier: "needs_reply",
        title: "Approve signing?",
        body: "Ready for release signing",
      });

      const list = store.listInboxItems({ ownerId: "main", statuses: ["queued"] });
      expect(list.map((i) => i.id)).toEqual([ask.id, update.id]);

      const replied = store.recordInboxReply(ask.id, { repliedEntrySeq: 42 });
      expect(replied.status).toBe("resolved");
      expect(replied.repliedEntrySeq).toBe(42);
      expect(replied.repliedAt).toBeTruthy();

      expect(() => store.recordInboxReply(ask.id, { repliedEntrySeq: 43 })).toThrow(
        /already handled/i,
      );

      expect(deriveInboxReplyTier({ sourceKind: "breaker", priority: 20 })).toBe("needs_reply");
      expect(deriveInboxReplyTier({ sourceKind: "reflection_receipt", priority: 40 })).toBe(
        "brief_update",
      );
    } finally {
      store.close();
    }
  });

  it("migrates cleanly and preserves foreign key integrity on rerun", () => {
    const dbPath = makeTempDbPath();
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      applyLedgerMigrations(db);
      applyLedgerMigrations(db);
      const versions = db
        .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
        .all() as { version: number }[];
      expect(versions.some((v) => v.version === 10)).toBe(true);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("Inbox reply endpoint safety (Defects 1, 2, 5)", () => {
  it("never grants approvals from plain-text replies (Defect 1)", async () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    const resolveInteraction = vi.fn(async () => ({}));
    const fakeRuntime = {
      store: { ledger: store },
      resolveInteraction,
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
      appendMainHumanEntry: () => ({ seq: 1 }),
    } as unknown as PitchforkRuntime;
    const ctx = { runtime: fakeRuntime, extensions: {} } as never;

    try {
      const apr = store.createApproval({
        threadId: "main",
        source: "provider",
        request: { title: "Run rm -rf?" },
      });
      const inb = store.upsertInboxItem({
        sourceKind: "approval",
        sourceId: apr.id,
        priority: 10,
        replyTier: "needs_reply",
        title: "Approval required",
      });

      // Plain-text "no" with NO explicit action MUST fail with 400 and NEVER approve!
      const req = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { text: "no" });
      const { res } = makeMockRes();
      await expect(
        handleStatusDismissRoutes(ctx, "POST", `/api/v1/inbox/${inb.id}/reply`, req, res),
      ).rejects.toMatchObject({ status: 400 });
      expect(resolveInteraction).not.toHaveBeenCalled();
      expect(store.getInboxItem(inb.id)?.status).toBe("queued");

      // Explicit deny works and resolves.
      const denyReq = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, {
        text: "no",
        action: "deny",
      });
      const denyMock = makeMockRes();
      await handleStatusDismissRoutes(
        ctx,
        "POST",
        `/api/v1/inbox/${inb.id}/reply`,
        denyReq,
        denyMock.res,
      );
      expect(resolveInteraction).toHaveBeenCalledWith(apr.id, {
        kind: "approval",
        decision: "deny",
        reason: "no",
      });
      expect(denyMock.result().status).toBe(200);
      expect(store.getInboxItem(inb.id)?.status).toBe("resolved");
    } finally {
      store.close();
    }
  });

  it("enforces atomic single-winner claim and rolls back cleanly on routing failure (Defect 2)", async () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    const thread = store.createThread({
      id: newThreadId(),
      parentId: "main",
      forkRef: "test",
      title: "Worker",
      goal: "Test routing",
      role: "worker",
      status: "suspended",
      wikiCommit: "abc",
      wikiPaths: ["/root.md"],
      involvement: "hands-off",
      logPath: "threads/t.jsonl",
    });
    const wp = store.createWaitpoint({
      idempotencyKey: "wp-atomic",
      runId: "run_a",
      ownerId: "main",
      kind: "human",
      ttlAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const inb = store.upsertInboxItem({
      sourceKind: "breaker",
      sourceId: "brk_1",
      priority: 10,
      replyTier: "needs_reply",
      title: "Breaker tripped",
      payload: {
        meta: { threadId: thread.id }, // Nested meta.threadId ONLY (Defect 5)
        waitpointTokenId: wp.tokenId,
      },
    });

    let steerCalls = 0;
    let shouldFail = true;
    const steerThread = vi.fn(async (_caller: unknown, targetId: string) => {
      steerCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      if (shouldFail) throw new Error("Simulated steer failure");
      // Real `PitchforkRuntime.steerThread` owns transitioning 'suspended' -> 'active'.
      store.updateThread(targetId as never, { status: "active" });
    });
    const fakeRuntime = {
      store: { ledger: store },
      steerThread,
      appendMainHumanEntry: () => ({ seq: 99 }),
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;
    const ctx = { runtime: fakeRuntime, extensions: {} } as never;

    try {
      // 1. Failing routing rolls back claim, does NOT resolve waitpoint, does NOT mark replied.
      const failReq = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { text: "retry" });
      await expect(
        handleStatusDismissRoutes(
          ctx,
          "POST",
          `/api/v1/inbox/${inb.id}/reply`,
          failReq,
          makeMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(store.getInboxItem(inb.id)?.status).toBe("queued");
      expect(store.getInboxItem(inb.id)?.repliedAt).toBeUndefined();
      expect(store.getWaitpoint(wp.tokenId)?.status).toBe("waiting");

      // 2. Concurrent duplicate replies: second gets 409 Conflict; steer runs ONCE; nested meta.threadId routes & resumes!
      shouldFail = false;
      steerCalls = 0;
      const r1 = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { text: "resume now" });
      const r2 = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { text: "duplicate" });
      const m1 = makeMockRes();
      const m2 = makeMockRes();
      const settled = await Promise.allSettled([
        handleStatusDismissRoutes(ctx, "POST", `/api/v1/inbox/${inb.id}/reply`, r1, m1.res),
        handleStatusDismissRoutes(ctx, "POST", `/api/v1/inbox/${inb.id}/reply`, r2, m2.res),
      ]);
      const fulfilled = settled.filter((s) => s.status === "fulfilled");
      const rejected = settled.filter((s) => s.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
      expect(steerCalls).toBe(1);
      expect(store.getThread(thread.id)?.status).toBe("active");
      expect(store.getWaitpoint(wp.tokenId)?.status).toBe("resolved");
      expect(store.getInboxItem(inb.id)?.status).toBe("resolved");

      // 3. Subsequent replay after resolution also returns 409 Conflict.
      const replay = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { text: "again" });
      await expect(
        handleStatusDismissRoutes(
          ctx,
          "POST",
          `/api/v1/inbox/${inb.id}/reply`,
          replay,
          makeMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      store.close();
    }
  });

  it("preserves threadId on breaker notices stored directly in attention_items", () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    const thrId = newThreadId();
    try {
      const { item } = store.createAttentionItem({
        kind: "notice",
        source: "reconciler",
        threadId: "main",
        title: "Breaker halted",
        body: "Loop detected",
        urgent: true,
        action: { label: "Retry", kind: "retry_thread", target: thrId },
      });
      expect(item.action?.target).toBe(thrId);
      expect(item.urgent).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("Proactive Reconciler dispatch, breaker suspension & helpers (Defects 3, 4, 8)", () => {
  it("dispatches wake_main and dispatch_worker, stays silent on skip, and expires waitpoints (Defects 3 & 8)", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const nowMs = new Date(2026, 11, 30, 12, 0, 0).getTime();
    const wpExpired = store.ledger.createWaitpoint({
      idempotencyKey: "wp-sweep-exp",
      runId: "run_s",
      ownerId: "main",
      kind: "human",
      ttlAt: new Date(nowMs - 10_000).toISOString(),
    });
    const wakeReconciler = vi.fn(async () => {});
    const forkThread = vi.fn(async () => ({ id: newThreadId() }));
    const suspendThread = vi.fn(async () => ({}));
    const fakeRuntime = {
      store,
      wakeReconciler,
      forkThread,
      suspendThread,
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;

    const ext = createReconcilerExtension({ now: () => new Date(nowMs) });
    const harness = createFakeExtensionApi(fakeRuntime, path.join(dir, "reconciler.db"));
    await ext.setup(harness.api as never);
    const ctrl = reconcilerControllerFor(fakeRuntime)!;

    try {
      const evalSpy = vi.fn();
      vi.spyOn(triageMod, "triageControllerFor").mockReturnValue({
        evaluateWakeDelta: evalSpy,
      } as never);

      // 1. skip -> zero wakes, zero forks, zero ledger entries
      evalSpy.mockResolvedValueOnce({ action: "skip", reason: "noise", priority: 30 });
      ctrl.enqueueEvent(
        "ev:skip",
        { kind: "test", title: "Noise", severity: "warn" },
        nowMs - 60_000,
      );
      await ctrl.runSweepNow();
      expect(wakeReconciler).not.toHaveBeenCalled();
      expect(forkThread).not.toHaveBeenCalled();
      expect(store.ledger.getLatestSeq()).toBe(0);
      expect(store.ledger.getWaitpoint(wpExpired.tokenId)?.status).toBe("expired");

      // 2. wake_main -> calls runtime.wakeReconciler
      evalSpy.mockResolvedValueOnce({ action: "wake_main", reason: "real failure", priority: 10 });
      ctrl.enqueueEvent(
        "ev:wake",
        { kind: "thread_failed", title: "Build red", severity: "urgent" },
        nowMs - 60_000,
      );
      await ctrl.runSweepNow();
      expect(wakeReconciler).toHaveBeenCalledTimes(1);

      // 3. dispatch_worker -> calls runtime.forkThread
      evalSpy.mockResolvedValueOnce({ action: "dispatch_worker", reason: "fix it", priority: 20 });
      ctrl.enqueueEvent(
        "ev:fork",
        { kind: "delegated_topic", title: "Repair CI", severity: "urgent" },
        nowMs - 60_000,
      );
      await ctrl.runSweepNow();
      expect(forkThread).toHaveBeenCalledTimes(1);
    } finally {
      harness.db.close();
      store.close();
    }
  });

  it("actually suspends a thrashing worker when the breaker trips (Defect 4)", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const thr = store.ledger.createThread({
      id: newThreadId(),
      parentId: "main",
      forkRef: "test",
      title: "Looping worker",
      goal: "Run checks",
      role: "worker",
      status: "active",
      wikiCommit: "abc",
      wikiPaths: ["/root.md"],
      involvement: "hands-off",
      logPath: "threads/loop.jsonl",
    });
    const suspendThread = vi.fn(async () => ({ ...thr, status: "suspended" as const }));
    const wakeReconciler = vi.fn(async () => {});
    const fakeRuntime = {
      store,
      suspendThread,
      wakeReconciler,
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;

    const ext = createReconcilerExtension({ now: () => new Date(2026, 11, 30, 12, 0, 0) });
    const harness = createFakeExtensionApi(fakeRuntime, path.join(dir, "reconciler-brk.db"));
    await ext.setup(harness.api as never);

    try {
      for (let i = 0; i < 3; i++) {
        harness.emit({
          type: "thread_event",
          threadId: thr.id,
          event: { kind: "tool_result", tool: "run_command", ok: false, summary: "boom deadbeef" },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(suspendThread).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: "main", role: "supervisor" }),
        thr.id,
        expect.stringContaining("run_command"),
      );
      expect(wakeReconciler).toHaveBeenCalledTimes(1);
    } finally {
      harness.db.close();
      store.close();
    }
  });

  it("computes exponential backoff with error/noop caps", () => {
    expect(computeBackoffMs("error", 0)).toBe(60_000);
    expect(computeBackoffMs("error", 1)).toBe(120_000);
    expect(computeBackoffMs("error", 20)).toBe(6 * 60 * 60 * 1000);
    expect(computeBackoffMs("noop", 20)).toBe(24 * 60 * 60 * 1000);
  });

  it("treats non-empty stderr as never silent", () => {
    expect(isSilentTickOutput("", "")).toBe(true);
    expect(isSilentTickOutput('{"wakeAgent": false}', "")).toBe(true);
    expect(isSilentTickOutput('{"wakeAgent": false}', "warning: auth expired")).toBe(false);
    expect(isSilentTickOutput("something changed", "")).toBe(false);
  });

  it("coalesces debounced events behind quiet window and max_wait_at ceiling", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ReconcilerStateStore(db);
      const t0 = 1_700_000_000_000;
      const first = store.enqueueEvent("topic:1", { n: 1 }, t0);
      expect(Date.parse(first.fireAfterAt)).toBe(t0 + DEBOUNCE_QUIET_MS);
      expect(Date.parse(first.maxWaitAt)).toBe(t0 + DEBOUNCE_MAX_WAIT_MS);

      const late = store.enqueueEvent("topic:1", { n: 2 }, t0 + DEBOUNCE_MAX_WAIT_MS - 1_000);
      expect(late.count).toBe(2);
      expect(Date.parse(late.fireAfterAt)).toBe(t0 + DEBOUNCE_MAX_WAIT_MS);

      expect(store.drainDueEvents(t0 + DEBOUNCE_MAX_WAIT_MS - 500)).toEqual([]);
      const drained = store.drainDueEvents(t0 + DEBOUNCE_MAX_WAIT_MS);
      expect(drained).toHaveLength(1);
      expect(drained[0]?.count).toBe(2);
    } finally {
      db.close();
    }
  });

  it("breaks exponential backoff immediately on severity escalation", () => {
    const db = new DatabaseSync(":memory:");
    try {
      const store = new ReconcilerStateStore(db);
      const t0 = 1_700_000_000_000;
      store.recordNoop("auto:nightly", "ok", t0);
      expect(store.canFire("auto:nightly", "ok", t0 + 1000)).toBe(false);
      expect(isSeverityEscalation("ok", "urgent")).toBe(true);
      expect(store.canFire("auto:nightly", "urgent", t0 + 1000)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("Reflection auto-apply provenance validation (Defect 6)", () => {
  it("auto-commits valid supervisor-auto recommendations citing real ledger IDs and rejects fake IDs", async () => {
    const dir = makeTempDir();
    const wikiDir = path.join(dir, "wiki");
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(wikiDir);
    wiki.applyCommit(
      "upsert",
      "/root.md",
      [
        "---",
        "title: Root",
        "summary: Operating contract",
        "involvement: hands-off",
        "---",
        "",
        "## Rules",
        "- Existing rule.",
        "",
      ].join("\n"),
      { reason: "seed", sourceEntries: ["system:bootstrap"] },
    );

    const realEntry = store.ledger.appendEntry({
      kind: "message",
      role: "human",
      actor: "human",
      text: "Prefer simple concrete prose.",
    });

    let callIdx = 0;
    const baseProvider = new MockProviderAdapter("mock", async function* () {
      callIdx += 1;
      const text =
        callIdx === 1
          ? JSON.stringify({
              outcome: "recommendations",
              summary: "Fake provenance test",
              recommendations: [
                {
                  target: "/root.md",
                  action: "patch Rules",
                  draft_rules: ["- Fabricated rule."],
                  why: "Should be blocked",
                  sources: ["ledger:ent_01ZZZZZZZZZZZZZZZZZZZZZZZZ"],
                },
              ],
            })
          : JSON.stringify({
              outcome: "recommendations",
              summary: "Add prose rule",
              recommendations: [
                {
                  target: "/root.md",
                  action: "patch Rules",
                  draft_rules: ["- Write plain concrete prose."],
                  why: "Standing preference",
                  sources: [`ledger:${realEntry.id}`],
                },
              ],
            });
      yield { kind: "text_delta", text };
      yield { kind: "turn_completed", status: "completed", finalText: text };
    });
    const provider = {
      ...baseProvider,
      id: () => "mock",
      capabilities: () => ({ ...baseProvider.capabilities(), supportsToolFreeReflection: true }),
      health: () => baseProvider.health(),
      startSegment: (cfg: Parameters<MockProviderAdapter["startSegment"]>[0]) =>
        baseProvider.startSegment(cfg),
      resumeSegment: (
        seg: Parameters<MockProviderAdapter["resumeSegment"]>[0],
        cfg: Parameters<MockProviderAdapter["resumeSegment"]>[1],
      ) => baseProvider.resumeSegment(seg, cfg),
      sendTurn: (
        seg: Parameters<MockProviderAdapter["sendTurn"]>[0],
        input: Parameters<MockProviderAdapter["sendTurn"]>[1],
      ) => baseProvider.sendTurn(seg, input),
      stopSegment: (
        seg: Parameters<MockProviderAdapter["stopSegment"]>[0],
        intent: Parameters<MockProviderAdapter["stopSegment"]>[1],
      ) => baseProvider.stopSegment(seg, intent),
    };
    const registry = new ProviderRegistry();
    registry.register(provider);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers: registry,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      // 1. Fake source ID -> NOT committed, NOT landed.
      const fakeThread = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Reflection fake",
          goal: "Test fake source rejection",
          role: "worker",
          origin: "reflection",
          wakeTier: "silent",
          prompt: "Reflection trigger: scheduled\ntest",
          wikiPaths: ["/root.md"],
        },
      );
      await runtime.waitForThreads([fakeThread.id], 3000);
      expect(wiki.readNode("/root.md")?.raw).not.toContain("Fabricated rule.");

      // 2. Real source ID -> auto-committed AND brief_update receipt created!
      const validThread = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Reflection valid",
          goal: "Test real source auto-apply",
          role: "worker",
          origin: "reflection",
          wakeTier: "silent",
          prompt: "Reflection trigger: scheduled\ntest",
          wikiPaths: ["/root.md"],
        },
      );
      await runtime.waitForThreads([validThread.id], 3000);
      expect(wiki.readNode("/root.md")?.raw).toContain("Write plain concrete prose.");
      const receipts = store.ledger
        .listInboxItems({ ownerId: "main" })
        .filter((i) => i.sourceKind === "reflection_receipt");
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.replyTier).toBe("brief_update");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});

describe("ThrashDetector & test-gaming guard (Defect 7)", () => {
  it("trips after 3 identical normalized tool errors and resets on passing check", () => {
    const det = new ThrashDetector();
    expect(
      det.recordToolResult("thr_1", "run_command", false, "Error at line 12:34 deadbeef"),
    ).toBeNull();
    expect(
      det.recordToolResult("thr_1", "run_command", false, "Error at line 99:11 cafebabe"),
    ).toBeNull();
    const trip = det.recordToolResult(
      "thr_1",
      "run_command",
      false,
      "Error at line 55:77 01234567",
    );
    expect(trip?.kind).toBe("repeated_error");

    expect(det.recordToolResult("thr_1", "run_test", true, "passed")).toBeNull();
    expect(
      det.recordToolResult("thr_1", "run_command", false, "Error at line 12:34 deadbeef"),
    ).toBeNull();
  });

  it("trips on A -> B -> A diff oscillation and 3 unchanged mutating turns", () => {
    const det = new ThrashDetector();
    expect(det.recordDiffHash("thr_2", "hashA")).toBeNull();
    expect(det.recordDiffHash("thr_2", "hashB")).toBeNull();
    expect(det.recordDiffHash("thr_2", "hashA")?.kind).toBe("diff_oscillation");

    const det2 = new ThrashDetector();
    expect(det2.recordDiffHash("thr_3", "same")).toBeNull();
    expect(det2.recordDiffHash("thr_3", "same")).toBeNull();
    expect(det2.recordDiffHash("thr_3", "same")).toBeNull();
    expect(det2.recordDiffHash("thr_3", "same")?.kind).toBe("stalled_mutations");
  });

  it("catches true test gaming in test files without false-positiving docs or assertion edits", () => {
    const truePositive = [
      "diff --git a/src/foo.test.ts b/src/foo.test.ts",
      "+++ b/src/foo.test.ts",
      "@@ -10,4 +10,6 @@",
      "-  expect(result).toBe(42);",
      "+  it.skip('flaky', () => {});",
      "+  test.only('debug', () => {});",
      "+  expect(true).toBe(true);",
      "diff --git a/app/check_test.py b/app/check_test.py",
      "+++ b/app/check_test.py",
      "@@ -1,1 +1,3 @@",
      "+except:",
      "+    assert True",
    ].join("\n");

    const findings = scanTestGamingDiff(truePositive);
    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has("removed_assertion")).toBe(true);
    expect(rules.has("added_skip")).toBe(true);
    expect(rules.has("added_expect_true")).toBe(true);
    expect(rules.has("added_bare_except")).toBe(true);
    expect(rules.has("added_assert_true")).toBe(true);

    // False-positive guard 1: markdown docs mentioning it.skip or expect(true).toBe(true).
    const docsDiff = [
      "diff --git a/docs/guide.md b/docs/guide.md",
      "+++ b/docs/guide.md",
      "@@ -1,1 +1,3 @@",
      "+Never add it.skip('x', () => {}) or expect(true).toBe(true).",
    ].join("\n");
    expect(scanTestGamingDiff(docsDiff)).toEqual([]);

    // False-positive guard 2: replacing one real assertion with another in the same hunk.
    const editAssertDiff = [
      "diff --git a/src/bar.test.ts b/src/bar.test.ts",
      "+++ b/src/bar.test.ts",
      "@@ -5,1 +5,1 @@",
      "-  expect(result).toBe(1);",
      "+  expect(result).toBe(2);",
    ].join("\n");
    expect(scanTestGamingDiff(editAssertDiff)).toEqual([]);

    // Guard sanity: non-test file with bare except isn't flagged by test-gaming guard.
    const prodDiff = [
      "diff --git a/src/util.ts b/src/util.ts",
      "+++ b/src/util.ts",
      "@@ -1,1 +1,2 @@",
      "+try { ok(); } catch {}",
    ].join("\n");
    expect(scanTestGamingDiff(prodDiff)).toEqual([]);
  });

  it("passes real git diffText into thread.before_land hooks (Defect 7)", async () => {
    const dir = makeTempDir();
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "sample.test.ts"), "expect(1).toBe(1);\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const registry = new ProviderRegistry();
    registry.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "text_delta", text: "done" };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers: registry,
      config: resolveRuntimeConfig({ defaultProvider: "mock", defaultCwd: repoDir }),
    });

    try {
      let seenDiff = "";
      runtime.onHook("thread.before_land", (ctx) => {
        seenDiff = ctx.diffText ?? "";
        return { action: "proceed" };
      });
      const thr = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Diff hook test",
          goal: "Modify test file",
          role: "worker",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "update test",
          wikiPaths: ["/root.md"],
        },
      );
      await runtime.waitForThreads([thr.id], 3000);
      const tRec = store.ledger.getThread(thr.id)!;
      if (tRec.cwd && fs.existsSync(tRec.cwd)) {
        fs.writeFileSync(path.join(tRec.cwd, "sample.test.ts"), "it.skip('bad', () => {});\n");
      }
      await runtime.landThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        { threadId: thr.id, summary: "Done" },
      );
      expect(seenDiff).toContain("it.skip('bad'");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("ignores string literals, multi-line template literals, and comments inside test files", () => {
    const fixtureDiff = [
      "diff --git a/packages/cli/test/ea-reconcile.test.ts b/packages/cli/test/ea-reconcile.test.ts",
      "+++ b/packages/cli/test/ea-reconcile.test.ts",
      "@@ -1,1 +1,12 @@",
      "+const truePositive = [",
      "+  \"+  it.skip('flaky', () => {});\",",
      '+  "+  expect(true).toBe(true);",',
      '+  "+  assert True",',
      "+].join('\\n');",
      "+const multi = `",
      "+  it.skip('inside template', () => {});",
      "+  test.only('inside template', () => {});",
      "+  except:",
      "+`;",
      "+// it.skip('commented out', () => {});",
      "+/* expect(true).toBe(true); */",
    ].join("\n");
    expect(scanTestGamingDiff(fixtureDiff)).toEqual([]);

    const pythonCommentDiff = [
      "diff --git a/tests/test_app.py b/tests/test_app.py",
      "+++ b/tests/test_app.py",
      "@@ -1,1 +1,4 @@",
      "+# assert True",
      "+# except:",
      "+msg = 'assert True'",
      "+assert value == 42",
    ].join("\n");
    expect(scanTestGamingDiff(pythonCommentDiff)).toEqual([]);

    const realGaming = [
      "diff --git a/tests/real.test.ts b/tests/real.test.ts",
      "+++ b/tests/real.test.ts",
      "@@ -1,1 +1,3 @@",
      "+  it.skip('real skip', () => {});",
      "+  expect(true).toBe(true);",
      "diff --git a/tests/real_test.py b/tests/real_test.py",
      "+++ b/tests/real_test.py",
      "@@ -1,1 +1,3 @@",
      "+except: pass",
      "+assert True",
    ].join("\n");
    const rules = new Set(scanTestGamingDiff(realGaming).map((f) => f.rule));
    expect(rules.has("added_skip")).toBe(true);
    expect(rules.has("added_expect_true")).toBe(true);
    expect(rules.has("added_bare_except")).toBe(true);
    expect(rules.has("added_assert_true")).toBe(true);
  });

  it("allows removed_assertion diff only when backed by landed passing tier-3 reviewer or reviewerVerified", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const fakeRuntime = {
      store,
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;
    const ext = createReconcilerExtension();
    const harness = createFakeExtensionApi(fakeRuntime, path.join(dir, "reconciler-guard.db"));
    await ext.setup(harness.api as never);
    const beforeLand = harness.hooks.get("thread.before_land")?.[0];
    expect(beforeLand).toBeDefined();

    const removedAssertionDiff = [
      "diff --git a/src/legacy.test.ts b/src/legacy.test.ts",
      "+++ b/src/legacy.test.ts",
      "@@ -10,2 +10,0 @@",
      "-  expect(legacy).toBe(true);",
    ].join("\n");

    try {
      const worker = store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "worker",
        title: "Retire legacy feature",
        goal: "Remove obsolete code and test",
        role: "worker",
        status: "active",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/worker.jsonl",
      });

      const reviewer = store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "review",
        title: "Tier-3 review of legacy removal",
        goal: "Verify deleted assertions are obsolete",
        role: "reviewer",
        status: "active",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/review.jsonl",
      });
      store.ledger.updateThread(reviewer.id, {
        status: "landed",
        verification: {
          checks: [{ name: "tier3-review", passed: true }],
          reviewedThreadId: worker.id,
          reviewedRevision: "rev-1",
          reviewedBaseTree: "base-sha",
          reviewedTree: "cand-sha",
          wikiPaths: ["/root.md"],
        },
      });

      const activeReviewer = store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "review-active",
        title: "Incomplete review",
        goal: "Still running",
        role: "reviewer",
        status: "active",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/review-active.jsonl",
      });
      store.ledger.updateThread(activeReviewer.id, {
        verification: {
          checks: [{ name: "tier3-review", passed: true }],
          reviewedThreadId: worker.id,
          reviewedRevision: "rev-1",
          reviewedBaseTree: "base-sha",
          reviewedTree: "cand-sha",
          wikiPaths: ["/root.md"],
        },
      });

      // 1. Unreviewed removed_assertion diff is rejected.
      expect(
        beforeLand!({
          thread: worker,
          summary: "Retire legacy feature",
          artifacts: [],
          baseTree: "base-sha",
          candidateTree: "cand-sha",
          diffText: removedAssertionDiff,
        }),
      ).toEqual({
        action: "reject",
        message: expect.stringContaining("Test-gaming guard requires tier-3 review:"),
      });

      // 2. Mismatched candidateTree reviewer is still rejected.
      expect(
        beforeLand!({
          thread: worker,
          summary: "Retire legacy feature",
          artifacts: [],
          baseTree: "base-sha",
          candidateTree: "other-cand-sha",
          diffText: removedAssertionDiff,
          verification: {
            checks: [{ name: "tests", passed: true }],
            reviewerThreadId: reviewer.id,
            wikiPaths: ["/root.md"],
          },
        }),
      ).toEqual({
        action: "reject",
        message: expect.stringContaining("Test-gaming guard requires tier-3 review:"),
      });

      // 3. Mismatched baseTree reviewer is still rejected.
      expect(
        beforeLand!({
          thread: worker,
          summary: "Retire legacy feature",
          artifacts: [],
          baseTree: "other-base-sha",
          candidateTree: "cand-sha",
          diffText: removedAssertionDiff,
          verification: {
            checks: [{ name: "tests", passed: true }],
            reviewerThreadId: reviewer.id,
            wikiPaths: ["/root.md"],
          },
        }),
      ).toEqual({
        action: "reject",
        message: expect.stringContaining("Test-gaming guard requires tier-3 review:"),
      });

      // 4. Non-landed reviewer is still rejected.
      expect(
        beforeLand!({
          thread: worker,
          summary: "Retire legacy feature",
          artifacts: [],
          baseTree: "base-sha",
          candidateTree: "cand-sha",
          diffText: removedAssertionDiff,
          verification: {
            checks: [{ name: "tests", passed: true }],
            reviewerThreadId: activeReviewer.id,
            wikiPaths: ["/root.md"],
          },
        }),
      ).toEqual({
        action: "reject",
        message: expect.stringContaining("Test-gaming guard requires tier-3 review:"),
      });

      // 5. F4 fail-closed: missing/undefined or empty reviewedBaseTree/reviewedTree must be rejected.
      for (const badTrees of [
        { reviewedTree: "cand-sha" },
        { reviewedBaseTree: "base-sha" },
        {},
        { reviewedBaseTree: "", reviewedTree: "cand-sha" },
        { reviewedBaseTree: "base-sha", reviewedTree: "" },
      ]) {
        const missingTreeReviewer = store.ledger.createThread({
          id: newThreadId(),
          parentId: "main",
          forkRef: `review-missing-${Math.random().toString(36).slice(2, 8)}`,
          title: "Missing tree proof review",
          goal: "Verify fail-closed behavior",
          role: "reviewer",
          status: "active",
          wikiCommit: "abc",
          wikiPaths: ["/root.md"],
          involvement: "hands-off",
          logPath: "threads/review-missing.jsonl",
        });
        store.ledger.updateThread(missingTreeReviewer.id, {
          status: "landed",
          verification: {
            checks: [{ name: "tier3-review", passed: true }],
            reviewedThreadId: worker.id,
            reviewedRevision: "rev-1",
            ...badTrees,
            wikiPaths: ["/root.md"],
          },
        });
        expect(
          beforeLand!({
            thread: worker,
            summary: "Retire legacy feature",
            artifacts: [],
            baseTree: "base-sha",
            candidateTree: "cand-sha",
            diffText: removedAssertionDiff,
            verification: {
              checks: [{ name: "tests", passed: true }],
              reviewerThreadId: missingTreeReviewer.id,
              wikiPaths: ["/root.md"],
            },
          }),
        ).toEqual({
          action: "reject",
          message: expect.stringContaining("Test-gaming guard requires tier-3 review:"),
        });
      }

      // 6. Landed passing reviewerThreadId with matching thread and trees proceeds.
      expect(
        beforeLand!({
          thread: worker,
          summary: "Retire legacy feature",
          artifacts: [],
          baseTree: "base-sha",
          candidateTree: "cand-sha",
          diffText: removedAssertionDiff,
          verification: {
            checks: [{ name: "tests", passed: true }],
            reviewerThreadId: reviewer.id,
            wikiPaths: ["/root.md"],
          },
        }),
      ).toEqual({ action: "proceed" });

      // 6. reviewerVerified: true proceeds cleanly.
      expect(
        beforeLand!({
          thread: worker,
          summary: "Retire legacy feature",
          artifacts: [],
          baseTree: "base-sha",
          candidateTree: "cand-sha",
          diffText: removedAssertionDiff,
          reviewerVerified: true,
        }),
      ).toEqual({ action: "proceed" });
    } finally {
      harness.db.close();
      store.close();
    }
  });

  it("rejects expired waitpoints (410) before routing and rolls back suspended thread on failed steer", async () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    const steerThread = vi.fn(async () => {
      throw new Error("steer failed");
    });
    const fakeRuntime = {
      store: { ledger: store },
      steerThread,
      appendMainHumanEntry: () => ({ seq: 1 }),
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;
    const ctx = { runtime: fakeRuntime, extensions: {} } as never;

    try {
      // 1. Expired waitpoint returns 410 and NEVER calls steerThread or resolves the Inbox item.
      const expWp = store.createWaitpoint({
        idempotencyKey: "wp-reply-expired",
        runId: "run_exp",
        ownerId: "main",
        kind: "human",
        ttlAt: new Date(Date.now() - 5_000).toISOString(),
      });
      const expInb = store.upsertInboxItem({
        sourceKind: "ask_human",
        sourceId: "ask_exp",
        priority: 10,
        replyTier: "needs_reply",
        title: "Expired prompt",
        payload: { waitpointTokenId: expWp.tokenId },
      });
      const expReq = makeJsonReq("POST", `/api/v1/inbox/${expInb.id}/reply`, { text: "too late" });
      await expect(
        handleStatusDismissRoutes(
          ctx,
          "POST",
          `/api/v1/inbox/${expInb.id}/reply`,
          expReq,
          makeMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 410, code: "WAITPOINT_EXPIRED" });
      expect(steerThread).not.toHaveBeenCalled();
      expect(store.getInboxItem(expInb.id)?.status).toBe("queued");
      expect(store.getWaitpoint(expWp.tokenId)?.status).toBe("expired");

      // 2. Failed steer restores 'suspended' status so worker is never stranded as 'active'.
      const thr = store.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "test",
        title: "Suspended worker",
        goal: "Wait",
        role: "worker",
        status: "suspended",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/s.jsonl",
      });
      const brkInb = store.upsertInboxItem({
        sourceKind: "breaker",
        sourceId: "brk_rollback",
        priority: 10,
        replyTier: "needs_reply",
        title: "Breaker notice",
        payload: { threadId: thr.id },
      });
      const failReq = makeJsonReq("POST", `/api/v1/inbox/${brkInb.id}/reply`, { text: "go" });
      await expect(
        handleStatusDismissRoutes(
          ctx,
          "POST",
          `/api/v1/inbox/${brkInb.id}/reply`,
          failReq,
          makeMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(store.getThread(thr.id)?.status).toBe("suspended");
      expect(store.getInboxItem(brkInb.id)?.status).toBe("queued");
    } finally {
      store.close();
    }
  });

  it("does not self-trigger retries from failed reconciler workers and reports suspend errors accurately", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const forkThread = vi.fn(async () => ({ id: newThreadId() }));
    const suspendThread = vi.fn(async () => {
      throw new Error("cannot reach worker process");
    });
    const fakeRuntime = {
      store,
      forkThread,
      suspendThread,
      wakeReconciler: vi.fn(async () => {}),
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;
    const ext = createReconcilerExtension({ now: () => new Date(2026, 11, 30, 12, 0, 0) });
    const harness = createFakeExtensionApi(fakeRuntime, path.join(dir, "reconciler-loop.db"));
    await ext.setup(harness.api as never);
    const ctrl = reconcilerControllerFor(fakeRuntime)!;

    try {
      const recThr = store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "test",
        title: "Auto worker",
        goal: "Repair something",
        role: "worker",
        origin: "reconciler",
        status: "failed",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/rec.jsonl",
      });
      harness.emit({ type: "thread_updated", thread: recThr });
      await ctrl.runSweepNow();
      expect(forkThread).not.toHaveBeenCalled();

      // Breaker suspend failure is accurately surfaced instead of falsely saying suspended cleanly.
      const activeThr = store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "test",
        title: "Stuck worker",
        goal: "Run checks",
        role: "worker",
        status: "active",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/stuck.jsonl",
      });
      for (let i = 0; i < 3; i++) {
        harness.emit({
          type: "thread_event",
          threadId: activeThr.id,
          event: { kind: "tool_result", tool: "run_command", ok: false, summary: "fail 1" },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      const notices = harness.db
        .prepare("SELECT title, body, severity FROM breaker_notices WHERE thread_id = ?")
        .all(activeThr.id) as Array<{ title: string; body: string; severity: string }>;
      expect(notices).toHaveLength(1);
      expect(notices[0]?.severity).toBe("urgent");
      expect(notices[0]?.title).toContain("could not suspend");
      expect(notices[0]?.body).toContain("cannot reach worker process");
    } finally {
      harness.db.close();
      store.close();
    }
  });

  it("real PitchforkRuntime.suspendThread interrupts an active turn and settles cleanly to suspended", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let allowFinish!: () => void;
    const gate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });
    const registry = new ProviderRegistry();
    registry.register(
      new MockProviderAdapter("mock", async function* () {
        releaseTurn();
        await gate;
        yield { kind: "turn_completed", status: "interrupted", finalText: "" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers: registry,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const thr = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Real suspend target",
          goal: "Block until suspended",
          role: "worker",
          prompt: "work",
          wikiPaths: ["/root.md"],
        },
      );
      await turnStarted;
      const suspended = await runtime.suspendThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        thr.id,
        "Breaker tripped",
      );
      allowFinish();
      await new Promise((r) => setTimeout(r, 40));
      expect(suspended.status).toBe("suspended");
      expect(store.ledger.getThread(thr.id)?.status).toBe("suspended");
    } finally {
      allowFinish();
      await runtime.shutdown();
      store.close();
    }
  });

  it("propagates interruptOwner failures in suspendThread and never reports suspended", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let allowFinish!: () => void;
    const gate = new Promise<void>((resolve) => {
      allowFinish = resolve;
    });
    const registry = new ProviderRegistry();
    registry.register(
      new MockProviderAdapter("mock", async function* () {
        releaseTurn();
        await gate;
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers: registry,
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });

    try {
      const thr = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          title: "Uninterruptible worker",
          goal: "Simulate failed interrupt",
          role: "worker",
          prompt: "work",
          wikiPaths: ["/root.md"],
        },
      );
      await turnStarted;
      vi.spyOn(runtime, "interruptOwner").mockRejectedValueOnce(new Error("interrupt RPC timeout"));

      await expect(
        runtime.suspendThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          thr.id,
          "Breaker tripped",
        ),
      ).rejects.toThrow("interrupt RPC timeout");
      // Status MUST remain active, never silently persisted as 'suspended'.
      expect(store.ledger.getThread(thr.id)?.status).toBe("active");
    } finally {
      allowFinish();
      await runtime.shutdown();
      store.close();
    }
  });

  it("enforces maxActiveThreads when resuming a suspended worker via Inbox reply (429)", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const registry = new ProviderRegistry();
    registry.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers: registry,
      config: resolveRuntimeConfig({
        defaultProvider: "mock",
        maxActiveThreads: 1,
      }),
    });
    const ctx = { runtime, extensions: {} } as never;

    try {
      // One already-active worker fills maxActiveThreads = 1.
      store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "test",
        title: "Active slot holder",
        goal: "Hold slot",
        role: "worker",
        status: "active",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/holder.jsonl",
      });
      const suspendedThr = store.ledger.createThread({
        id: newThreadId(),
        parentId: "main",
        forkRef: "test",
        title: "Suspended target",
        goal: "Wait for free slot",
        role: "worker",
        status: "suspended",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "threads/susp.jsonl",
      });
      const inb = store.ledger.upsertInboxItem({
        sourceKind: "breaker",
        sourceId: "brk_cap",
        priority: 10,
        replyTier: "needs_reply",
        title: "Resume paused worker",
        payload: { threadId: suspendedThr.id },
      });

      const req = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { text: "continue" });
      await expect(
        handleStatusDismissRoutes(
          ctx,
          "POST",
          `/api/v1/inbox/${inb.id}/reply`,
          req,
          makeMockRes().res,
        ),
      ).rejects.toMatchObject({ status: 429, code: "THREAD_CAPACITY_LIMIT" });
      expect(store.ledger.getThread(suspendedThr.id)?.status).toBe("suspended");
      expect(store.ledger.getInboxItem(inb.id)?.status).toBe("queued");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("rolls back both waitpoint resolution and Inbox reply atomically on failure", () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    try {
      const wp = store.createWaitpoint({
        idempotencyKey: "wp-atomic-rollback",
        runId: "run_rb",
        ownerId: "main",
        kind: "human",
        ttlAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const inb = store.upsertInboxItem({
        sourceKind: "ask_human",
        sourceId: "ask_rb",
        priority: 10,
        replyTier: "needs_reply",
        title: "Atomic test",
        payload: { waitpointTokenId: wp.tokenId },
      });

      // Inject a DB trigger that aborts inbox_items UPDATE to force failure AFTER waitpoint UPDATE.
      store.rawDatabase.exec(`
        CREATE TRIGGER fail_inbox_reply_update
        BEFORE UPDATE OF replied_at ON inbox_items
        WHEN NEW.id = '${inb.id}'
        BEGIN
          SELECT RAISE(ABORT, 'simulated inbox write failure');
        END;
      `);

      expect(() =>
        store.settleInboxReplyAtomic({
          id: inb.id,
          waitpointTokenId: wp.tokenId,
          waitpointPayload: { text: "go" },
        }),
      ).toThrow(/simulated inbox write failure/);

      // BOTH rows MUST have rolled back cleanly — zero half-settled state!
      expect(store.getWaitpoint(wp.tokenId)?.status).toBe("waiting");
      expect(store.getInboxItem(inb.id)?.status).toBe("queued");
      expect(store.getInboxItem(inb.id)?.repliedAt).toBeUndefined();

      store.rawDatabase.exec("DROP TRIGGER fail_inbox_reply_update;");
      const settled = store.settleInboxReplyAtomic({
        id: inb.id,
        waitpointTokenId: wp.tokenId,
        waitpointPayload: { text: "go" },
      });
      expect(settled.waitpoint?.status).toBe("resolved");
      expect(settled.item.status).toBe("resolved");
    } finally {
      store.close();
    }
  });
});

describe("Standing-bar zero-LLM live sensors & defensive idle tracking", () => {
  it("parses git porcelain status accurately and ignores benign untracked metadata", () => {
    const clean = parseGitStatusPorcelain(
      "/repo",
      "## main...origin/main\n?? .DS_Store\n?? .pitchfork-tmp\n",
    );
    expect(clean.dirtyFiles).toBe(0);
    expect(clean.conflicts).toBe(0);
    expect(clean.ahead).toBe(0);

    const messy = parseGitStatusPorcelain(
      "/repo",
      [
        "## feat/sensors...origin/feat/sensors [ahead 2, behind 1]",
        " M src/a.ts",
        "UU src/conflict.ts",
        "?? notes.txt",
      ].join("\n"),
    );
    expect(messy.branch).toBe("feat/sensors");
    expect(messy.ahead).toBe(2);
    expect(messy.behind).toBe(1);
    expect(messy.trackedDirtyFiles).toBe(1);
    expect(messy.untrackedFiles).toBe(1);
    expect(messy.dirtyFiles).toBe(2);
    expect(messy.conflicts).toBe(1);
  });

  it("seeds fkd.log cursor at EOF so historical errors never fire, then detects fresh errors once", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "fkd.log");
    fs.writeFileSync(logPath, "2026-12-28 ERROR old historical failure\n");
    const db = new DatabaseSync(":memory:");
    try {
      const state = new ReconcilerStateStore(db);
      const t0 = Date.parse("2026-12-30T12:00:00.000Z");

      // First scan seeds EOF cursor — historical ERROR does NOT fire.
      expect(scanFkdLogWithCursor(logPath, state, t0)).toEqual({ count: 0 });
      expect(scanFkdLogWithCursor(logPath, state, t0 + 1000)).toEqual({ count: 0 });

      // Fresh errors appended after cursor DO fire once.
      fs.appendFileSync(
        logPath,
        "2026-12-30 INFO ok\n2026-12-30 ERROR SQLITE_BUSY database locked\n",
      );
      const fresh = scanFkdLogWithCursor(logPath, state, t0 + 2000);
      expect(fresh.count).toBe(1);
      expect(fresh.sample).toContain("SQLITE_BUSY");

      // Re-scanning unchanged file returns 0 (never re-fires).
      expect(scanFkdLogWithCursor(logPath, state, t0 + 3000)).toEqual({ count: 0 });

      // Log truncation resets cursor cleanly and catches new errors.
      fs.writeFileSync(logPath, "2026-12-30 FATAL crash after rotate\n");
      const rotated = scanFkdLogWithCursor(logPath, state, t0 + 4000);
      expect(rotated.count).toBe(1);
      expect(rotated.sample).toContain("crash after rotate");
    } finally {
      db.close();
    }
  });

  it("calls runtime.recordHumanActivity on Inbox replies so approvals/done actions clear stale awaySinceAt", async () => {
    const store = new SqliteLedgerStore(makeTempDbPath());
    const recordHumanActivity = vi.fn();
    const resolveInteraction = vi.fn(async () => ({}));
    const fakeRuntime = {
      store: { ledger: store },
      resolveInteraction,
      recordHumanActivity,
      inboxChanged() {},
      cancelOpenBlockingAttentionForThread() {},
      createAttention() {
        return { item: null, created: false, deduped: false };
      },
      emitStatusBoardUpdated() {},
    } as unknown as PitchforkRuntime;
    const ctx = { runtime: fakeRuntime, extensions: {} } as never;

    try {
      const apr = store.createApproval({
        threadId: "main",
        source: "provider",
        request: { title: "Allow deploy?" },
      });
      const inb = store.upsertInboxItem({
        sourceKind: "approval",
        sourceId: apr.id,
        priority: 10,
        replyTier: "needs_reply",
        title: "Approval needed",
      });
      const req = makeJsonReq("POST", `/api/v1/inbox/${inb.id}/reply`, { action: "approve" });
      await handleStatusDismissRoutes(
        ctx,
        "POST",
        `/api/v1/inbox/${inb.id}/reply`,
        req,
        makeMockRes().res,
      );
      expect(resolveInteraction).toHaveBeenCalledTimes(1);
      expect(recordHumanActivity).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
    }
  });

  it("keeps .git/index untouched via --no-optional-locks and rejects untrusted standing-bar paths", async () => {
    const trustedRoot = makeTempDir();
    const untrustedRoot = makeTempDir();
    const repoDir = path.join(trustedRoot, "clean-repo");
    const untrustedRepo = path.join(untrustedRoot, "secret-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(path.join(untrustedRepo, ".git"), { recursive: true });

    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    const trackedFile = path.join(repoDir, "README.md");
    fs.writeFileSync(trackedFile, "hello\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // Bump mtime without changing content: plain `git status` would rewrite `.git/index` stat cache.
    const indexPath = path.join(repoDir, ".git", "index");
    const beforeBytes = fs.readFileSync(indexPath);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(trackedFile, future, future);

    const state = await defaultReadGitRepoState(repoDir);
    expect(state?.dirtyFiles).toBe(0);
    const afterBytes = fs.readFileSync(indexPath);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
    expect(fs.existsSync(`${indexPath}.lock`)).toBe(false);

    // Adding files inside a fresh untracked directory must yield distinct per-file paths and counts.
    const newDir = path.join(repoDir, "new");
    fs.mkdirSync(newDir, { recursive: true });
    fs.writeFileSync(path.join(newDir, "a"), "one\n");
    const stateA = await defaultReadGitRepoState(repoDir);
    expect(stateA?.untrackedFiles).toBe(1);
    expect(stateA?.untrackedPaths).toEqual(["new/a"]);
    fs.writeFileSync(path.join(newDir, "b"), "two\n");
    const stateAB = await defaultReadGitRepoState(repoDir);
    expect(stateAB?.untrackedFiles).toBe(2);
    expect(stateAB?.untrackedPaths).toEqual(["new/a", "new/b"]);

    // Symlink inside trustedRoot pointing to untrustedRepo must also be rejected.
    const escapeLink = path.join(trustedRoot, "escape-link");
    fs.symlinkSync(untrustedRepo, escapeLink);

    const fakeTopic = {
      id: "top_paths",
      title: "Path test",
      status: "active" as const,
      summary: `Check ${untrustedRepo} and ${escapeLink}`,
      standingBar: `Keep ${repoDir} clean.`,
      nextAction: null,
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      designIds: [],
      createdAt: "2026-12-30T12:00:00.000Z",
      updatedAt: "2026-12-30T12:00:00.000Z",
      lastTouchedAt: "2026-12-30T12:00:00.000Z",
      nudgedAt: null,
    };
    const found = collectTopicRepoCandidates(fakeTopic, [], "", [trustedRoot]);
    expect(found).toEqual([path.resolve(repoDir)]);

    // Explicit thread cwd is still trusted when it is a real local git repo.
    const withThreadCwd = collectTopicRepoCandidates(fakeTopic, [untrustedRepo], "", [trustedRoot]);
    expect(withThreadCwd).toContain(path.resolve(untrustedRepo));

    // Default trusted roots fail closed when PITCHFORK_PROJECTS_ROOT is unset and parse absolute entries when set.
    expect(resolveDefaultTrustedRepoRoots({})).toEqual([]);
    expect(
      resolveDefaultTrustedRepoRoots({
        PITCHFORK_PROJECTS_ROOT: ` ${trustedRoot}${path.delimiter}relative/path${path.delimiter} `,
      }),
    ).toEqual([trustedRoot]);
  });
});
