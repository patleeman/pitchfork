import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ThreadRecord } from "@pitchfork/core";
import {
  dispatchOperationalAlert,
  type ExtensionApi,
  type PitchforkExtension,
  resolveOperationalAlert,
  scanTestGamingDiff,
  ThrashDetector,
} from "@pitchfork/runtime";
import { isWithinQuietHours } from "./push-notifications.js";
import { topicsStoreFor } from "./topics.js";
import { triageControllerFor } from "./triage.js";
import { usageGuardFor } from "./usage.js";

export const DEFAULT_SWEEP_INTERVAL_MS = 3 * 60 * 60 * 1000;
export const DEFAULT_QUIET_START = "22:00";
export const DEFAULT_QUIET_END = "08:00";
export const DEBOUNCE_QUIET_MS = 30_000;
export const DEBOUNCE_MAX_WAIT_MS = 5 * 60_000;
const ERROR_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
const NOOP_BACKOFF_CAP_MS = 24 * 60 * 60 * 1000;
const BASE_BACKOFF_MS = 60_000;

export type SeverityLevel = "ok" | "warn" | "urgent";

const SEVERITY_RANK: Record<SeverityLevel, number> = {
  ok: 0,
  warn: 1,
  urgent: 2,
};

export interface TriggerStateRow {
  readonly triggerKey: string;
  readonly lastSeenAt: string;
  readonly lastFiredAt: string | null;
  readonly lastSeverity: SeverityLevel;
  readonly consecutiveNoops: number;
  readonly consecutiveErrors: number;
  readonly sleepUntil: string | null;
  readonly lastError: string | null;
  readonly lastDigest: string | null;
}

export interface PendingEventRow {
  readonly groupKey: string;
  readonly payloadJson: string;
  readonly firstSeenAt: string;
  readonly fireAfterAt: string;
  readonly maxWaitAt: string;
  readonly count: number;
}

export function computeBackoffMs(
  kind: "error" | "noop",
  consecutive: number,
  baseMs = BASE_BACKOFF_MS,
): number {
  const n = Math.max(0, Math.floor(consecutive));
  const raw = baseMs * 2 ** Math.min(n, 16);
  return Math.min(raw, kind === "error" ? ERROR_BACKOFF_CAP_MS : NOOP_BACKOFF_CAP_MS);
}

export function isSilentTickOutput(stdout: string, stderr: string): boolean {
  if (stderr.trim().length > 0) return false;
  const trimmed = stdout.trim();
  if (!trimmed) return true;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last || !last.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(last) as Record<string, unknown>;
    return parsed["wakeAgent"] === false;
  } catch {
    return false;
  }
}

export function isSeverityEscalation(prev: SeverityLevel, next: SeverityLevel): boolean {
  return SEVERITY_RANK[next] > SEVERITY_RANK[prev];
}

export class ReconcilerStateStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS trigger_state (
        trigger_key TEXT PRIMARY KEY,
        last_seen_at TEXT NOT NULL,
        last_fired_at TEXT,
        last_severity TEXT NOT NULL DEFAULT 'ok',
        consecutive_noops INTEGER NOT NULL DEFAULT 0,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        sleep_until TEXT,
        last_error TEXT,
        last_digest TEXT
      );
      CREATE TABLE IF NOT EXISTS sensor_cursors (
        cursor_key TEXT PRIMARY KEY,
        offset_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_events (
        group_key TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        fire_after_at TEXT NOT NULL,
        max_wait_at TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS breaker_notices (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        topic_id TEXT,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        dismissed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
    `);
    const triggerCols = this.#db
      .prepare("PRAGMA table_info(trigger_state)")
      .all()
      .map((c) => String((c as Record<string, unknown>).name));
    if (!triggerCols.includes("last_digest")) {
      this.#db.exec("ALTER TABLE trigger_state ADD COLUMN last_digest TEXT");
    }
    const breakerCols = this.#db
      .prepare("PRAGMA table_info(breaker_notices)")
      .all()
      .map((c) => String((c as Record<string, unknown>).name));
    if (!breakerCols.includes("routed_at")) {
      this.#db.exec("ALTER TABLE breaker_notices ADD COLUMN routed_at TEXT");
    }
  }

  getCursor(key: string): number | null {
    const row = this.#db
      .prepare("SELECT offset_bytes FROM sensor_cursors WHERE cursor_key = ?")
      .get(key) as { offset_bytes?: number } | undefined;
    if (!row || typeof row.offset_bytes !== "number") return null;
    return row.offset_bytes;
  }

  setCursor(key: string, offsetBytes: number, nowIso: string): void {
    this.#db
      .prepare(
        `INSERT INTO sensor_cursors (cursor_key, offset_bytes, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(cursor_key) DO UPDATE SET
           offset_bytes = excluded.offset_bytes,
           updated_at = excluded.updated_at`,
      )
      .run(key, Math.max(0, Math.floor(offsetBytes)), nowIso);
  }

  getTrigger(key: string): TriggerStateRow | null {
    const row = this.#db.prepare("SELECT * FROM trigger_state WHERE trigger_key = ?").get(key) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const sev = String(row.last_severity);
    return {
      triggerKey: String(row.trigger_key),
      lastSeenAt: String(row.last_seen_at),
      lastFiredAt: typeof row.last_fired_at === "string" ? row.last_fired_at : null,
      lastSeverity: sev === "warn" || sev === "urgent" ? sev : "ok",
      consecutiveNoops: Number(row.consecutive_noops ?? 0),
      consecutiveErrors: Number(row.consecutive_errors ?? 0),
      sleepUntil: typeof row.sleep_until === "string" ? row.sleep_until : null,
      lastError: typeof row.last_error === "string" ? row.last_error : null,
      lastDigest: typeof row.last_digest === "string" ? row.last_digest : null,
    };
  }

  canFire(key: string, severity: SeverityLevel, nowMs: number): boolean {
    const prev = this.getTrigger(key);
    if (!prev) return true;
    // Higher severity immediately breaks exponential backoff.
    if (isSeverityEscalation(prev.lastSeverity, severity)) return true;
    if (prev.sleepUntil && Date.parse(prev.sleepUntil) > nowMs) return false;
    return true;
  }

  clearTriggerDigest(key: string): void {
    this.#db
      .prepare(
        `UPDATE trigger_state
         SET last_digest = NULL, last_severity = 'ok', consecutive_noops = 0, sleep_until = NULL
         WHERE trigger_key = ?`,
      )
      .run(key);
  }

  recordNoop(
    key: string,
    severity: SeverityLevel,
    nowMs: number,
    digest?: string | null,
  ): TriggerStateRow {
    const prev = this.getTrigger(key);
    const nextNoops = (prev?.consecutiveNoops ?? 0) + 1;
    const nowIso = new Date(nowMs).toISOString();
    const sleepUntil = new Date(nowMs + computeBackoffMs("noop", nextNoops)).toISOString();
    const nextDigest = digest !== undefined ? digest : (prev?.lastDigest ?? null);
    this.#db
      .prepare(
        `INSERT INTO trigger_state (trigger_key, last_seen_at, last_fired_at, last_severity, consecutive_noops, consecutive_errors, sleep_until, last_error, last_digest)
         VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)
         ON CONFLICT(trigger_key) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           last_severity = excluded.last_severity,
           consecutive_noops = excluded.consecutive_noops,
           consecutive_errors = 0,
           sleep_until = excluded.sleep_until,
           last_error = NULL,
           last_digest = excluded.last_digest`,
      )
      .run(key, nowIso, prev?.lastFiredAt ?? null, severity, nextNoops, sleepUntil, nextDigest);
    return this.getTrigger(key)!;
  }

  recordError(key: string, severity: SeverityLevel, error: string, nowMs: number): TriggerStateRow {
    const prev = this.getTrigger(key);
    const nextErrors = (prev?.consecutiveErrors ?? 0) + 1;
    const nowIso = new Date(nowMs).toISOString();
    const sleepUntil = new Date(nowMs + computeBackoffMs("error", nextErrors)).toISOString();
    this.#db
      .prepare(
        `INSERT INTO trigger_state (trigger_key, last_seen_at, last_fired_at, last_severity, consecutive_noops, consecutive_errors, sleep_until, last_error, last_digest)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(trigger_key) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           last_severity = excluded.last_severity,
           consecutive_noops = 0,
           consecutive_errors = excluded.consecutive_errors,
           sleep_until = excluded.sleep_until,
           last_error = excluded.last_error`,
      )
      .run(
        key,
        nowIso,
        prev?.lastFiredAt ?? null,
        severity,
        nextErrors,
        sleepUntil,
        error.slice(0, 300),
        prev?.lastDigest ?? null,
      );
    return this.getTrigger(key)!;
  }

  recordFired(
    key: string,
    severity: SeverityLevel,
    nowMs: number,
    digest?: string | null,
  ): TriggerStateRow {
    const nowIso = new Date(nowMs).toISOString();
    const nextDigest = digest !== undefined ? digest : null;
    this.#db
      .prepare(
        `INSERT INTO trigger_state (trigger_key, last_seen_at, last_fired_at, last_severity, consecutive_noops, consecutive_errors, sleep_until, last_error, last_digest)
         VALUES (?, ?, ?, ?, 0, 0, NULL, NULL, ?)
         ON CONFLICT(trigger_key) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           last_fired_at = excluded.last_fired_at,
           last_severity = excluded.last_severity,
           consecutive_noops = 0,
           consecutive_errors = 0,
           sleep_until = NULL,
           last_error = NULL,
           last_digest = excluded.last_digest`,
      )
      .run(key, nowIso, nowIso, severity, nextDigest);
    return this.getTrigger(key)!;
  }

  enqueueEvent(
    groupKey: string,
    payload: Record<string, unknown>,
    nowMs: number,
    quietMs = DEBOUNCE_QUIET_MS,
    maxWaitMs = DEBOUNCE_MAX_WAIT_MS,
  ): PendingEventRow {
    const prev = this.#db
      .prepare("SELECT * FROM pending_events WHERE group_key = ?")
      .get(groupKey) as Record<string, unknown> | undefined;
    const nowIso = new Date(nowMs).toISOString();
    const firstSeenAt = typeof prev?.first_seen_at === "string" ? prev.first_seen_at : nowIso;
    const firstSeenMs = Date.parse(firstSeenAt);
    const maxWaitAt =
      typeof prev?.max_wait_at === "string"
        ? prev.max_wait_at
        : new Date(firstSeenMs + maxWaitMs).toISOString();
    const cappedFireMs = Math.min(nowMs + quietMs, Date.parse(maxWaitAt));
    const fireAfterAt = new Date(cappedFireMs).toISOString();
    const count = Number(prev?.count ?? 0) + 1;

    this.#db
      .prepare(
        `INSERT INTO pending_events (group_key, payload_json, first_seen_at, fire_after_at, max_wait_at, count)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(group_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           fire_after_at = excluded.fire_after_at,
           count = excluded.count`,
      )
      .run(groupKey, JSON.stringify(payload), firstSeenAt, fireAfterAt, maxWaitAt, count);

    return {
      groupKey,
      payloadJson: JSON.stringify(payload),
      firstSeenAt,
      fireAfterAt,
      maxWaitAt,
      count,
    };
  }

  drainDueEvents(nowMs: number): PendingEventRow[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.#db
      .prepare(
        `DELETE FROM pending_events
         WHERE fire_after_at <= ? OR max_wait_at <= ?
         RETURNING *`,
      )
      .all(nowIso, nowIso) as Record<string, unknown>[];
    return rows.map((r) => ({
      groupKey: String(r.group_key),
      payloadJson: String(r.payload_json),
      firstSeenAt: String(r.first_seen_at),
      fireAfterAt: String(r.fire_after_at),
      maxWaitAt: String(r.max_wait_at),
      count: Number(r.count ?? 1),
    }));
  }

  recordBreakerNotice(input: {
    threadId?: string;
    topicId?: string;
    severity: "warn" | "urgent";
    title: string;
    body: string;
    nowIso: string;
  }): string {
    const id = `brk_${crypto.randomBytes(5).toString("hex")}`;
    this.#db
      .prepare(
        `INSERT INTO breaker_notices (id, thread_id, topic_id, severity, title, body, dismissed, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      )
      .run(
        id,
        input.threadId ?? null,
        input.topicId ?? null,
        input.severity,
        input.title,
        input.body,
        input.nowIso,
      );
    return id;
  }

  markBreakerNoticeRouted(id: string, nowIso: string): void {
    this.#db.prepare("UPDATE breaker_notices SET routed_at = ? WHERE id = ?").run(nowIso, id);
  }

  listOpenBreakerNotices(options?: { readonly unroutedOnly?: boolean }): Array<{
    id: string;
    threadId?: string;
    topicId?: string;
    severity: "warn" | "urgent";
    title: string;
    body: string;
    createdAt: string;
    routedAt?: string;
  }> {
    const sql = options?.unroutedOnly
      ? "SELECT * FROM breaker_notices WHERE dismissed = 0 AND routed_at IS NULL ORDER BY created_at DESC"
      : "SELECT * FROM breaker_notices WHERE dismissed = 0 ORDER BY created_at DESC";
    const rows = this.#db.prepare(sql).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      severity: r.severity === "urgent" ? "urgent" : "warn",
      title: String(r.title),
      body: String(r.body),
      createdAt: String(r.created_at),
      ...(typeof r.thread_id === "string" ? { threadId: r.thread_id } : {}),
      ...(typeof r.topic_id === "string" ? { topicId: r.topic_id } : {}),
      ...(typeof r.routed_at === "string" ? { routedAt: r.routed_at } : {}),
    }));
  }

  dismissBreakerNoticesForThread(threadId: string): number {
    const res = this.#db
      .prepare("UPDATE breaker_notices SET dismissed = 1 WHERE thread_id = ? AND dismissed = 0")
      .run(threadId);
    return Number(res.changes ?? 0);
  }

  dismissBreakerNotice(id: string): void {
    this.#db.prepare("UPDATE breaker_notices SET dismissed = 1 WHERE id = ?").run(id);
  }
}

export interface ReconcilerSettings {
  readonly enabled: boolean;
  readonly sweepIntervalMinutes: number;
  readonly quietStart: string;
  readonly quietEnd: string;
}

export interface ReconcilerController {
  runSweepNow(): Promise<void>;
  enqueueEvent(
    groupKey: string,
    payload: Record<string, unknown>,
    nowMs?: number,
    quietMs?: number,
    maxWaitMs?: number,
  ): PendingEventRow;
}

const reconcilerControllers = new WeakMap<ExtensionApi["runtime"], ReconcilerController>();

export function reconcilerControllerFor(
  runtime: ExtensionApi["runtime"],
): ReconcilerController | undefined {
  return reconcilerControllers.get(runtime);
}

export function createReconcilerExtension(options?: {
  readonly now?: () => Date;
}): PitchforkExtension {
  const nowFn = options?.now ?? (() => new Date());

  return {
    id: "reconciler",
    name: "Worker Circuit Breakers",
    version: "0.2.0",
    description:
      "Real-time thrash circuit breaker, test-gaming guard, waitpoint expiry, and urgent worker-failure debouncing.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("reconciler");
      const state = new ReconcilerStateStore(db);
      const thrash = new ThrashDetector();

      api.settings.define(
        [
          {
            key: "enabled",
            label: "Enable circuit breakers",
            description:
              "Real-time worker thrash breakers, test-gaming guard, and urgent failure debouncing.",
            type: "boolean",
            default: true,
          },
          {
            key: "sweepIntervalMinutes",
            label: "Sweep interval (minutes)",
            description: "Waitpoint expiry and debounced failure sweep interval.",
            type: "integer",
            min: 15,
            max: 1440,
            default: 180,
          },
          {
            key: "quietStart",
            label: "Quiet hours start",
            description: "Local HH:MM start of quiet hours (urgent failures exempted).",
            type: "string",
            default: DEFAULT_QUIET_START,
          },
          {
            key: "quietEnd",
            label: "Quiet hours end",
            description: "Local HH:MM end of quiet hours (urgent failures exempted).",
            type: "string",
            default: DEFAULT_QUIET_END,
          },
        ],
        "Worker circuit-breaker and quiet-hours settings.",
      );

      const getSettings = (): ReconcilerSettings => {
        const s = api.settings.get<Partial<ReconcilerSettings>>();
        return {
          enabled: typeof s.enabled === "boolean" ? s.enabled : true,
          sweepIntervalMinutes:
            typeof s.sweepIntervalMinutes === "number" && s.sweepIntervalMinutes >= 15
              ? Math.floor(s.sweepIntervalMinutes)
              : 180,
          quietStart: typeof s.quietStart === "string" ? s.quietStart : DEFAULT_QUIET_START,
          quietEnd: typeof s.quietEnd === "string" ? s.quietEnd : DEFAULT_QUIET_END,
        };
      };

      // Deterministic test-gaming guard on `thread.before_land`.
      api.onHook("thread.before_land", (ctx) => {
        const diff = ctx.diffText;
        if (typeof diff !== "string" || !diff.trim()) return { action: "proceed" };
        const findings = scanTestGamingDiff(diff);
        if (findings.length === 0) return { action: "proceed" };
        if (ctx.reviewerVerified === true) return { action: "proceed" };
        const reviewerId = ctx.verification?.reviewerThreadId;
        if (reviewerId && reviewerId !== ctx.thread.id) {
          const reviewer = api.runtime.store.ledger.getThread(reviewerId);
          const revVer = reviewer?.verification;
          const checks = revVer?.checks;
          const baseOk =
            ctx.baseTree === undefined ||
            (typeof revVer?.reviewedBaseTree === "string" &&
              revVer.reviewedBaseTree.length > 0 &&
              revVer.reviewedBaseTree === ctx.baseTree);
          const candidateOk =
            ctx.candidateTree === undefined ||
            (typeof revVer?.reviewedTree === "string" &&
              revVer.reviewedTree.length > 0 &&
              revVer.reviewedTree === ctx.candidateTree);
          if (
            reviewer?.role === "reviewer" &&
            reviewer.status === "landed" &&
            revVer?.reviewedThreadId === ctx.thread.id &&
            Array.isArray(checks) &&
            checks.length > 0 &&
            checks.every((check) => check.passed === true) &&
            baseOk &&
            candidateOk
          ) {
            return { action: "proceed" };
          }
        }
        const summary = findings
          .slice(0, 4)
          .map((f) => `${f.file}:${f.line} (${f.rule})`)
          .join(", ");
        return {
          action: "reject",
          message: `Test-gaming guard requires tier-3 review: ${summary}`,
        };
      });

      const automatedHopCounts = new Map<string, number>();

      const handleThrashTrip = async (thread: ThreadRecord, detail: string): Promise<void> => {
        const nowIso = nowFn().toISOString();
        const topicId = topicsStoreFor(api.runtime)?.findTopicForThread(thread.id)?.id;
        const mainCaller = {
          ownerId: "main" as const,
          role: "supervisor" as const,
          ownedWikiScopes: ["/"],
        };
        // Defect 4: ACTUALLY suspend the runaway thread and accurately report failure instead of swallowing.
        let suspended = thread.status === "suspended";
        let suspendError: string | undefined;
        if (
          !suspended &&
          thread.status !== "landed" &&
          thread.status !== "discarded" &&
          typeof api.runtime.suspendThread === "function"
        ) {
          try {
            const after = await api.runtime.suspendThread(mainCaller, thread.id, detail);
            suspended = after?.status === "suspended";
            if (!suspended) {
              suspendError = `thread remained in status '${after?.status ?? thread.status}'`;
            }
          } catch (err) {
            suspended = false;
            suspendError = err instanceof Error ? err.message : String(err);
          }
        }
        const statusLine = suspended
          ? "Worker suspended cleanly."
          : `Failed to suspend worker (${suspendError ?? "suspend unavailable"}); manual stop required.`;

        // First trip on a local worker triggers a one-shot escalation notice + wake; second trip or suspend failure posts urgent needs_reply.
        if (
          suspended &&
          !thrash.hasEscalated(thread.id) &&
          (thread.host === "local" || !thread.host)
        ) {
          thrash.markEscalated(thread.id);
          state.recordBreakerNotice({
            threadId: thread.id,
            ...(topicId ? { topicId } : {}),
            severity: "warn",
            title: `Escalated stalled worker: ${thread.title}`,
            body: `${detail}\n${statusLine} One-shot escalation triggered (escalated_from=${thread.id}).`,
            nowIso,
          });
          if (typeof api.runtime.wakeReconciler === "function") {
            void api.runtime
              .wakeReconciler(`Escalated stalled worker ${thread.title}: ${detail}`, {
                triggerKey: `breaker:${thread.id}`,
                ...(topicId ? { topicId } : {}),
                reason: `escalated_from=${thread.id}`,
              })
              .catch(() => undefined);
          }
        } else {
          const noticeId = state.recordBreakerNotice({
            threadId: thread.id,
            ...(topicId ? { topicId } : {}),
            severity: "urgent",
            title: suspended
              ? `Circuit breaker halted: ${thread.title}`
              : `Circuit breaker could not suspend: ${thread.title}`,
            body: `${detail}\n${statusLine}`,
            nowIso,
          });
          const routed = dispatchOperationalAlert(api.runtime, {
            key: `breaker:${thread.id}`,
            source: "reconciler",
            threadId: thread.id,
            ...(topicId ? { topicId } : {}),
            severity: "urgent",
            maxAttempts: 2,
            title: suspended
              ? `Circuit breaker halted: ${thread.title}`
              : `Circuit breaker could not suspend: ${thread.title}`,
            detail: `${detail}\n${statusLine}`,
            inspectHint: suspended
              ? `Inspect worker ${thread.id} via thread_read, diagnose the repeated failure, then steer/retry or discard it.`
              : `Worker ${thread.id} could not be suspended automatically. Inspect and stop it manually.`,
            humanTitle: suspended
              ? `Worker paused after repeated errors: ${thread.title}`
              : `Could not pause stuck worker: ${thread.title}`,
            humanBody: suspended
              ? `The background task "${thread.title}" hit the same error repeatedly, so Pitchfork paused it to stop it from looping. Open the task to inspect what went wrong, or retry it once fixed.`
              : `The background task "${thread.title}" kept hitting errors and Pitchfork could not pause it automatically. Open the task and stop it manually so it does not keep failing.`,
            ...(suspended
              ? {
                  fallbackAction: {
                    label: "Retry",
                    kind: "retry_thread" as const,
                    target: thread.id,
                  },
                }
              : {}),
            legacyRef: `brk:${noticeId}`,
            nowMs: nowFn().getTime(),
          });
          if (routed.status === "woke_main" || routed.status === "escalated_to_human") {
            state.markBreakerNoticeRouted(noticeId, nowIso);
          }
        }
        api.runtime.inboxChanged();
      };

      api.onEvent((event) => {
        const now = nowFn();
        const nowMs = now.getTime();
        if (event.type === "thread_event" && event.event.kind === "tool_result") {
          const trip = thrash.recordToolResult(
            event.threadId,
            event.event.tool,
            event.event.ok,
            event.event.summary,
          );
          if (trip) {
            const thread = api.runtime.store.ledger.getThread(event.threadId);
            if (thread) void handleThrashTrip(thread, trip.detail);
            return;
          }
          // Enforce automated hard budget guard before subsequent tool turns.
          const budgetGuard = usageGuardFor(api.runtime);
          if (budgetGuard) {
            const hops = automatedHopCounts.get(event.threadId) ?? 1;
            const check = budgetGuard.checkAutoBudget(event.threadId, hops);
            if (!check.allowed) {
              const thread = api.runtime.store.ledger.getThread(event.threadId);
              if (thread && thread.origin === "reconciler") {
                thrash.markEscalated(thread.id);
                void handleThrashTrip(
                  thread,
                  check.reason ?? "Automated token budget limit exceeded",
                );
              }
            }
          }
          return;
        }
        if (event.type === "thread_updated") {
          const t = event.thread;
          if (t.status === "landed" || t.status === "discarded") {
            thrash.clear(t.id);
            state.dismissBreakerNoticesForThread(t.id);
            resolveOperationalAlert(api.runtime, `breaker:${t.id}`);
            resolveOperationalAlert(api.runtime, `reconciler_failed:${t.id}`);
            return;
          }
          if (t.status === "failed") {
            api.runtime.cancelOpenBlockingAttentionForThread(t.id, `Thread ${t.id} failed`);
            // Never self-trigger reconciler dispatch loops from a failed reconciler worker!
            if (t.origin === "reconciler") {
              const key = `reconciler_failed:${t.id}`;
              if (!thrash.hasEscalated(key)) {
                thrash.markEscalated(key);
                const topicId = topicsStoreFor(api.runtime)?.findTopicForThread(t.id)?.id;
                const noticeId = state.recordBreakerNotice({
                  threadId: t.id,
                  ...(topicId ? { topicId } : {}),
                  severity: "urgent",
                  title: `Reconciler worker failed: ${t.title}`,
                  body: "Auto-retry suppressed to prevent failure loops.",
                  nowIso: now.toISOString(),
                });
                const routed = dispatchOperationalAlert(api.runtime, {
                  key: `reconciler_failed:${t.id}`,
                  source: "reconciler",
                  threadId: t.id,
                  ...(topicId ? { topicId } : {}),
                  severity: "urgent",
                  maxAttempts: 1,
                  title: `Reconciler worker failed: ${t.title}`,
                  detail: `Background reconciler worker ${t.id} failed. Auto-retry is suppressed to prevent failure loops.`,
                  inspectHint: `Inspect ${t.id} with thread_read to see why it failed; do not auto-retry without fixing the root cause.`,
                  humanTitle: `Background maintenance task failed: ${t.title}`,
                  humanBody: `The background task "${t.title}" failed, and automatic retries were stopped to avoid looping. Open the task if you want to check what happened or run it again.`,
                  legacyRef: `brk:${noticeId}`,
                  nowMs,
                });
                if (routed.status === "woke_main" || routed.status === "escalated_to_human") {
                  state.markBreakerNoticeRouted(noticeId, now.toISOString());
                }
                api.runtime.inboxChanged();
              }
              return;
            }
            const key = `thread_failed:${t.id}`;
            if (state.canFire(key, "urgent", nowMs)) {
              state.enqueueEvent(
                key,
                { kind: "thread_failed", threadId: t.id, title: t.title, severity: "urgent" },
                nowMs,
              );
            }
          }
        }
      });

      const dispatchDecision = async (
        decision: { action: "skip" | "dispatch_worker" | "wake_main"; reason: string },
        context: {
          key: string;
          summary: string;
          topicId?: string;
          taskId?: string;
          parentHopCount?: number;
        },
      ): Promise<void> => {
        if (decision.action === "skip") return;
        const currentHops = context.parentHopCount ?? automatedHopCounts.get(context.key) ?? 0;
        const nextHops = currentHops + 1;
        const guard = usageGuardFor(api.runtime);
        if (guard) {
          const check = guard.checkAutoBudget(undefined, currentHops);
          if (!check.allowed) {
            const keyMatch = /\b(thr_[0-9A-HJKMNP-TV-Z]{26})\b/.exec(context.key);
            const extractedThread = keyMatch
              ? api.runtime.store.ledger.getThread(keyMatch[1] as never)
              : null;
            if (
              extractedThread &&
              (extractedThread.status === "landed" || extractedThread.status === "discarded")
            ) {
              return;
            }
            const body = check.reason ?? "Automated token budget or hop cap reached.";
            const title = `Reconciler budget/hop cap reached: ${context.key}`;
            const noticeId = state.recordBreakerNotice({
              ...(extractedThread ? { threadId: extractedThread.id } : {}),
              ...(context.topicId ? { topicId: context.topicId } : {}),
              severity: "urgent",
              title,
              body,
              nowIso: nowFn().toISOString(),
            });
            const routed = dispatchOperationalAlert(api.runtime, {
              key: extractedThread
                ? `breaker:${extractedThread.id}`
                : `breaker_hop_cap:${context.key}`,
              source: "reconciler",
              threadId: extractedThread ? extractedThread.id : "main",
              ...(context.topicId ? { topicId: context.topicId } : {}),
              severity: "urgent",
              maxAttempts: 1,
              title,
              detail: body,
              inspectHint: `Check the usage budget or hop limit for '${context.key}' and stop or resolve any stuck worker before retrying.`,
              humanTitle: extractedThread
                ? `Automatic retries paused: ${extractedThread.title}`
                : "Automatic retries paused at safety limit",
              humanBody:
                "Pitchfork paused automatic recovery because it reached its retry or token budget limit. Check Usage settings or the task before starting more retries.",
              ...(extractedThread
                ? {
                    fallbackAction: {
                      label: "Retry",
                      kind: "retry_thread" as const,
                      target: extractedThread.id,
                    },
                  }
                : {}),
              legacyRef: `brk:${noticeId}`,
              nowMs: nowFn().getTime(),
            });
            if (routed.status === "woke_main" || routed.status === "escalated_to_human") {
              state.markBreakerNoticeRouted(noticeId, nowFn().toISOString());
            }
            api.runtime.inboxChanged();
            return;
          }
        }
        if (decision.action === "wake_main") {
          automatedHopCounts.set(context.key, nextHops);
          if (typeof api.runtime.wakeReconciler === "function") {
            await api.runtime.wakeReconciler(context.summary, {
              triggerKey: context.key,
              ...(context.topicId ? { topicId: context.topicId } : {}),
              reason: decision.reason,
            });
          }
          return;
        }
        if (decision.action === "dispatch_worker" && typeof api.runtime.forkThread === "function") {
          automatedHopCounts.set(context.key, nextHops);
          const mainCaller = {
            ownerId: "main" as const,
            role: "supervisor" as const,
            ownedWikiScopes: ["/"],
          };
          const child = await api.runtime.forkThread(mainCaller, {
            title: `Reconcile: ${context.summary.slice(0, 48)}`,
            goal: context.summary.slice(0, 240),
            role: "worker",
            origin: "reconciler",
            wakeTier: "batched",
            prompt: `Proactive reconciler task (${context.key}, hop ${nextHops}): ${context.summary}\nReason: ${decision.reason}`,
            wikiPaths: ["/root.md"],
            ...(context.topicId ? { topicId: context.topicId } : {}),
          });
          if (child?.id) {
            automatedHopCounts.set(child.id, nextHops);
          }
        }
      };

      let inFlightSweep: Promise<void> | null = null;

      const runSweepInner = async (): Promise<void> => {
        const cfg = getSettings();
        if (!cfg.enabled) return;
        const now = nowFn();
        const nowMs = now.getTime();
        // Defect 8: expire stale waitpoints on every reconciler tick.
        if (typeof api.runtime.store.ledger.expireWaitpoints === "function") {
          api.runtime.store.ledger.expireWaitpoints(now.toISOString());
        }
        const quiet = isWithinQuietHours(now, cfg.quietStart, cfg.quietEnd);
        const triage = triageControllerFor(api.runtime);

        // Drain debounced urgent/normal worker-failure events.
        for (const ev of state.drainDueEvents(nowMs)) {
          try {
            const payload = JSON.parse(ev.payloadJson) as Record<string, unknown>;
            const severity: SeverityLevel =
              payload["severity"] === "urgent"
                ? "urgent"
                : payload["severity"] === "warn"
                  ? "warn"
                  : "ok";
            if (quiet && severity !== "urgent") continue;
            if (!state.canFire(ev.groupKey, severity, nowMs)) continue;

            const summary = String(payload["title"] ?? ev.groupKey);
            const topicId = typeof payload["topicId"] === "string" ? payload["topicId"] : undefined;
            const decision = triage
              ? await triage.evaluateWakeDelta({
                  kind: String(payload["kind"] ?? "event"),
                  key: ev.groupKey,
                  summary,
                  ...(topicId ? { topicId } : {}),
                  severity: severity === "ok" ? "info" : severity,
                })
              : { action: "skip" as const, reason: "no triage", priority: 30 as const };

            if (decision.action === "skip") {
              state.recordNoop(ev.groupKey, severity, nowMs);
              continue;
            }
            await dispatchDecision(decision, {
              key: ev.groupKey,
              summary,
              ...(topicId ? { topicId } : {}),
            });
            state.recordFired(ev.groupKey, severity, nowMs);
          } catch (err) {
            state.recordError(
              ev.groupKey,
              "warn",
              err instanceof Error ? err.message : String(err),
              nowMs,
            );
          }
        }
      };

      const runSweep = async (): Promise<void> => {
        if (inFlightSweep) return;
        const task = runSweepInner();
        inFlightSweep = task;
        try {
          await task;
        } finally {
          if (inFlightSweep === task) inFlightSweep = null;
        }
      };

      const controller: ReconcilerController = {
        runSweepNow: runSweep,
        enqueueEvent: (groupKey, payload, nowMs, quietMs, maxWaitMs) =>
          state.enqueueEvent(groupKey, payload, nowMs ?? nowFn().getTime(), quietMs, maxWaitMs),
      };
      reconcilerControllers.set(api.runtime, controller);

      let timer: ReturnType<typeof setInterval> | null = null;
      api.registerService({
        start() {
          reconcilerControllers.set(api.runtime, controller);
          // Dismiss sealed-thread legacy breaker notices and safely route any unrouted open rows through Main first.
          for (const n of state.listOpenBreakerNotices({ unroutedOnly: true })) {
            const embeddedTid =
              n.threadId ?? /\b(thr_[0-9A-HJKMNP-TV-Z]{26})\b/.exec(n.title)?.[1] ?? undefined;
            const thread = embeddedTid
              ? api.runtime.store.ledger.getThread(embeddedTid as never)
              : null;
            if (thread && (thread.status === "landed" || thread.status === "discarded")) {
              state.dismissBreakerNotice(n.id);
              continue;
            }
            const hasThread = thread !== null;
            const routed = dispatchOperationalAlert(api.runtime, {
              key: hasThread ? `breaker:${thread.id}` : `breaker:${n.id}`,
              source: "reconciler",
              threadId: hasThread ? thread.id : "main",
              ...(n.topicId ? { topicId: n.topicId } : {}),
              severity: n.severity,
              maxAttempts: 1,
              title: n.title,
              detail: n.body,
              inspectHint: hasThread
                ? `Inspect worker ${thread.id} via thread_read and decide whether to resume, retry, or discard it.`
                : "Review this legacy circuit-breaker notice and verify whether the underlying issue is still active.",
              humanTitle: hasThread
                ? `Worker paused after repeated errors: ${thread.title}`
                : "Background task needs review",
              humanBody:
                "A background task stopped before Pitchfork restarted. Open it to check what happened or retry once ready.",
              ...(hasThread
                ? {
                    fallbackAction: {
                      label: "Retry",
                      kind: "retry_thread" as const,
                      target: thread.id,
                    },
                  }
                : {}),
              legacyRef: `brk:${n.id}`,
              nowMs: nowFn().getTime(),
            });
            if (routed.status === "woke_main" || routed.status === "escalated_to_human") {
              state.markBreakerNoticeRouted(n.id, nowFn().toISOString());
            }
          }
          timer = setInterval(() => {
            void runSweep().catch(() => {});
          }, 60_000);
          timer.unref?.();
        },
        stop() {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          if (reconcilerControllers.get(api.runtime) === controller) {
            reconcilerControllers.delete(api.runtime);
          }
        },
      });
    },
  };
}
