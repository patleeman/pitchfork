import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import type {
  ExtensionInboxItem,
  ExtensionViewItem,
  ExtensionViewPayload,
  ProposalId,
} from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, RuntimeEvent } from "@pitchfork/runtime";
import { ownsAutomationFailure } from "./automations.js";
import { type Deliver, type InboxNotification, registerInboxPush } from "./inbox-push.js";

export type AlertSeverity = "info" | "warn" | "urgent";

export interface AlertRecord {
  readonly id: string;
  readonly severity: AlertSeverity;
  readonly category: string;
  readonly title: string;
  readonly body: string;
  readonly refId?: string;
  readonly refIds?: readonly string[];
  readonly groupKey?: string;
  readonly read: boolean;
  readonly dispatched: boolean;
  readonly dispatchNote?: string;
  readonly createdAt: string;
}

export interface AlertsConfig {
  readonly minSeverity: AlertSeverity;
  readonly webhookUrl: string;
  readonly command: string;
  readonly quietStart: string;
  readonly quietEnd: string;
  readonly cooldownSec: number;
  readonly bell: boolean;
}

interface RawAlertRow {
  readonly id: string;
  readonly severity: string;
  readonly category: string;
  readonly title: string;
  readonly body: string;
  readonly ref_id: string | null;
  readonly ref_ids_json?: string | null;
  readonly group_key?: string | null;
  readonly read: number;
  readonly dispatched: number;
  readonly dispatch_note: string | null;
  readonly created_at: string;
}

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  info: 1,
  warn: 2,
  urgent: 3,
};

const MAX_RETAINED_ALERTS = 500;
const COMMAND_TIMEOUT_MS = 10_000;
const WEBHOOK_TIMEOUT_MS = 5_000;

export function normalizeSeverity(raw: unknown, fallback: AlertSeverity = "info"): AlertSeverity {
  if (raw === "info" || raw === "warn" || raw === "urgent") return raw;
  return fallback;
}

function parseClockMinutes(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Checks whether local time `now` falls inside `[quietStart, quietEnd)`.
 * Supports both same-day windows (for example `13:00`..`14:30`) and overnight windows (`22:00`..`08:00`).
 */
export function isWithinQuietHours(now: Date, quietStart: string, quietEnd: string): boolean {
  const start = parseClockMinutes(quietStart);
  const end = parseClockMinutes(quietEnd);
  if (start === null || end === null || start === end) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  return cur >= start || cur < end;
}

function parseRefIdsJson(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
      return ids.length > 0 ? ids : undefined;
    }
  } catch {
    // ignore malformed json
  }
  return undefined;
}

function hydrateAlert(row: RawAlertRow): AlertRecord {
  const refIds = parseRefIdsJson(row.ref_ids_json);
  return {
    id: row.id,
    severity: normalizeSeverity(row.severity),
    category: row.category,
    title: row.title,
    body: row.body,
    read: row.read === 1,
    dispatched: row.dispatched === 1,
    createdAt: row.created_at,
    ...(row.ref_id !== null ? { refId: row.ref_id } : {}),
    ...(refIds !== undefined ? { refIds } : {}),
    ...(row.group_key ? { groupKey: row.group_key } : {}),
    ...(row.dispatch_note !== null ? { dispatchNote: row.dispatch_note } : {}),
  };
}

function killProcessGroup(proc: ChildProcess, sig: NodeJS.Signals): void {
  if (proc.pid !== undefined && proc.pid > 0) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    proc.kill(sig);
  } catch {
    // already exited
  }
}

export interface CreateAlertsExtensionOptions {
  /** Optional clock override for deterministic quiet-hours testing. */
  readonly now?: () => Date;
}

/**
 * Built-in `alerts` extension:
 * - Subscribes to `fkd` runtime events 24/7 (task landings, failures, wiki proposals, approvals/questions).
 * - Stores unread/read alert inbox in isolated SQLite (`<dataDir>/ext/alerts/alerts.db`).
 * - Dispatches external notifications via webhook POST and/or custom shell command respecting quiet hours,
 *   minimum severity, and per-category cooldown throttling.
 * - Exposes MCP tools (`alerts_list`, `alerts_send`, `alerts_config`), declarative TUI/Desktop/Mobile
 *   view (`Ctrl+E`), and CLI command (`fk alerts`).
 */
export function createAlertsExtension(options?: CreateAlertsExtensionOptions): PitchforkExtension {
  const nowFn = options?.now ?? (() => new Date());

  return {
    id: "alerts",
    name: "Alerts",
    version: "0.1.0",
    description: "Worker inbox, unread badge, quiet hours, webhook POST, and custom alert command",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("alerts");
      db.exec(`
        CREATE TABLE IF NOT EXISTS alerts (
          id TEXT PRIMARY KEY,
          severity TEXT NOT NULL,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          ref_id TEXT,
          ref_ids_json TEXT,
          group_key TEXT,
          read INTEGER NOT NULL DEFAULT 0,
          dispatched INTEGER NOT NULL DEFAULT 0,
          manual INTEGER NOT NULL DEFAULT 0,
          dispatch_note TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_alerts_read_created ON alerts (read, created_at DESC);
      `);
      // Online migration for existing alerts.db files created before change-set coalescing.
      const existingCols = new Set(
        (db.prepare("PRAGMA table_info(alerts)").all() as unknown as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      if (!existingCols.has("manual")) {
        // Pre-upgrade rows have already passed through the old direct dispatcher.
        db.exec("ALTER TABLE alerts ADD COLUMN manual INTEGER NOT NULL DEFAULT 1;");
      }
      if (!existingCols.has("ref_ids_json")) {
        db.exec("ALTER TABLE alerts ADD COLUMN ref_ids_json TEXT;");
      }
      if (!existingCols.has("group_key")) {
        db.exec("ALTER TABLE alerts ADD COLUMN group_key TEXT;");
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_alerts_group_read ON alerts (group_key, read, created_at DESC);",
      );

      api.settings.define(
        [
          {
            key: "minSeverity",
            label: "Minimum severity",
            description: "Lowest alert severity dispatched to webhooks or commands.",
            type: "enum",
            enum: ["info", "warn", "urgent"],
            default: "info",
          },
          {
            key: "webhookUrl",
            label: "Webhook URL",
            description: "Optional HTTP(S) webhook URL for outgoing alerts.",
            type: "string",
            default: "",
          },
          {
            key: "command",
            label: "Alert command",
            description: "Optional shell command invoked when an alert fires.",
            type: "string",
            default: "",
          },
          {
            key: "quietStart",
            label: "Quiet hours start",
            description: "Start of quiet window in 24-hour HH:MM format.",
            type: "string",
            default: "",
          },
          {
            key: "quietEnd",
            label: "Quiet hours end",
            description: "End of quiet window in 24-hour HH:MM format.",
            type: "string",
            default: "",
          },
          {
            key: "cooldownSec",
            label: "Cooldown (seconds)",
            description: "Minimum seconds between repeated alert dispatches per category.",
            type: "integer",
            min: 0,
            max: 86_400,
            default: 30,
          },
          {
            key: "bell",
            label: "Terminal bell",
            description: "Ring terminal bell when an urgent alert arrives.",
            type: "boolean",
            default: true,
          },
        ],
        "Alert dispatch and quiet-hours settings stored in settings.json.",
      );
      api.settings.onChange(() => api.emitUpdate("alerts"));

      let closed = false;
      const activeProcs = new Set<ChildProcess>();
      const lastDispatchedByCategory = new Map<string, number>();
      const recentFailedThreads = new Map<string, number>();

      const getConfig = (): AlertsConfig => {
        const s = api.settings.get<Partial<AlertsConfig>>();
        const rawCooldown = Number(s.cooldownSec ?? 30);
        return {
          minSeverity: normalizeSeverity(s.minSeverity, "info"),
          webhookUrl: typeof s.webhookUrl === "string" ? s.webhookUrl : "",
          command: typeof s.command === "string" ? s.command : "",
          quietStart: typeof s.quietStart === "string" ? s.quietStart : "",
          quietEnd: typeof s.quietEnd === "string" ? s.quietEnd : "",
          cooldownSec:
            Number.isFinite(rawCooldown) && rawCooldown >= 0 ? Math.floor(rawCooldown) : 30,
          bell: s.bell !== false,
        };
      };

      const setConfig = (patch: Partial<AlertsConfig>): AlertsConfig => {
        const next: Record<string, unknown> = {};
        if (patch.minSeverity !== undefined) {
          next["minSeverity"] = normalizeSeverity(patch.minSeverity, "info");
        }
        if (patch.webhookUrl !== undefined) {
          const url = patch.webhookUrl.trim();
          if (url.length > 0 && !/^https?:\/\//i.test(url)) {
            throw new Error("webhook_url must start with http:// or https://");
          }
          next["webhookUrl"] = url;
        }
        if (patch.command !== undefined) {
          next["command"] = patch.command.trim();
        }
        if (patch.quietStart !== undefined) {
          const qs = patch.quietStart.trim();
          if (qs.length > 0 && parseClockMinutes(qs) === null) {
            throw new Error("quiet_start must be HH:MM (24-hour, for example 22:00)");
          }
          next["quietStart"] = qs;
        }
        if (patch.quietEnd !== undefined) {
          const qe = patch.quietEnd.trim();
          if (qe.length > 0 && parseClockMinutes(qe) === null) {
            throw new Error("quiet_end must be HH:MM (24-hour, for example 08:00)");
          }
          next["quietEnd"] = qe;
        }
        if (patch.cooldownSec !== undefined) {
          next["cooldownSec"] = Math.max(
            0,
            Math.min(86_400, Math.floor(Number(patch.cooldownSec) || 0)),
          );
        }
        if (patch.bell !== undefined) {
          next["bell"] = Boolean(patch.bell);
        }
        api.settings.update(next);
        api.emitUpdate("alerts");
        return getConfig();
      };

      const countUnread = (): number => {
        const row = db.prepare("SELECT COUNT(*) AS c FROM alerts WHERE read = 0").get() as
          | { c: number }
          | undefined;
        return Number(row?.c ?? 0);
      };

      const listAlerts = (opts?: {
        readonly unreadOnly?: boolean;
        readonly limit?: number;
      }): AlertRecord[] => {
        const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
        const sql = opts?.unreadOnly
          ? "SELECT * FROM alerts WHERE read = 0 ORDER BY created_at DESC LIMIT ?"
          : "SELECT * FROM alerts ORDER BY read ASC, created_at DESC LIMIT ?";
        const rows = db.prepare(sql).all(limit) as unknown as RawAlertRow[];
        return rows.map(hydrateAlert);
      };

      const pruneOldAlerts = (): void => {
        const row = db.prepare("SELECT COUNT(*) AS c FROM alerts").get() as
          | { c: number }
          | undefined;
        const total = Number(row?.c ?? 0);
        if (total <= MAX_RETAINED_ALERTS) return;
        const excess = total - MAX_RETAINED_ALERTS;
        db.prepare(
          "DELETE FROM alerts WHERE id IN (SELECT id FROM alerts ORDER BY read DESC, created_at ASC LIMIT ?)",
        ).run(excess);
      };

      const runExternalCommand = (cmd: string, alert: AlertRecord): Promise<string> =>
        new Promise((resolve) => {
          const proc = spawn("/bin/sh", ["-c", cmd], {
            detached: true,
            stdio: ["ignore", "ignore", "pipe"],
            env: {
              ...process.env,
              PITCHFORK_ALERT_ID: alert.id,
              PITCHFORK_ALERT_SEVERITY: alert.severity,
              PITCHFORK_ALERT_CATEGORY: alert.category,
              PITCHFORK_ALERT_TITLE: alert.title,
              PITCHFORK_ALERT_BODY: alert.body,
              PITCHFORK_ALERT_REF_ID: alert.refId ?? "",
            },
          });
          activeProcs.add(proc);
          let stderr = "";
          let settled = false;

          proc.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < 512) stderr += chunk.toString("utf8");
          });

          const finish = (note: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(killTimer);
            activeProcs.delete(proc);
            resolve(note);
          };

          const killTimer = setTimeout(() => {
            killProcessGroup(proc, "SIGKILL");
            finish("command:timeout");
          }, COMMAND_TIMEOUT_MS);
          killTimer.unref?.();

          proc.on("error", (err) => finish(`command:err(${err.message})`));
          proc.on("close", (code) => {
            if (code === 0) finish("command:ok");
            else
              finish(
                `command:exit(${code ?? -1})${stderr.trim() ? `:${stderr.trim().slice(0, 80)}` : ""}`,
              );
          });
        });

      const dispatchExternal = async (
        alert: AlertRecord,
        cfg: AlertsConfig,
        forceDispatch: boolean,
        automatic?: { payload: InboxNotification; deliver: Deliver; resuming: boolean },
      ): Promise<{ readonly dispatched: boolean; readonly note: string }> => {
        const hasChannel = cfg.webhookUrl.length > 0 || cfg.command.length > 0;
        if (!hasChannel) {
          return { dispatched: false, note: "inbox-only" };
        }
        if (!forceDispatch) {
          if (SEVERITY_RANK[alert.severity] < SEVERITY_RANK[cfg.minSeverity]) {
            return { dispatched: false, note: `below-min(${cfg.minSeverity})` };
          }
          const now = nowFn();
          if (isWithinQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
            return { dispatched: false, note: `quiet-hours(${cfg.quietStart}-${cfg.quietEnd})` };
          }
          // Cooldown limits new alerts. A partial delivery already passed that check.
          if (!automatic?.resuming && cfg.cooldownSec > 0 && alert.severity !== "urgent") {
            const prev = lastDispatchedByCategory.get(alert.category) ?? 0;
            if (now.getTime() - prev < cfg.cooldownSec * 1000) {
              return { dispatched: false, note: `cooldown(${cfg.cooldownSec}s)` };
            }
          }
          if (!automatic) lastDispatchedByCategory.set(alert.category, now.getTime());
        }

        const notes: string[] = [];
        let anyOk = false;
        let startCooldown = automatic && !automatic.resuming && !forceDispatch;

        const attempt = async (id: string, send: () => Promise<string>) => {
          const run = async () => {
            if (startCooldown) {
              lastDispatchedByCategory.set(alert.category, nowFn().getTime());
              startCooldown = false;
            }
            try {
              notes.push(await send());
              anyOk = true;
            } catch (error) {
              notes.push(`${id}:err(${error instanceof Error ? error.message : String(error)})`);
              if (automatic) throw error;
            }
          };
          if (automatic) await automatic.deliver(id, run);
          else await run();
        };
        if (cfg.webhookUrl.length > 0) {
          await attempt("webhook", async () => {
            const res = await fetch(cfg.webhookUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                source: "pitchfork",
                ...(automatic ? { data: automatic.payload.data } : {}),
                id: alert.id,
                severity: alert.severity,
                category: alert.category,
                title: alert.title,
                body: alert.body,
                ...(alert.refId !== undefined ? { refId: alert.refId } : {}),
                createdAt: alert.createdAt,
              }),
              signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return `webhook:${res.status}`;
          });
        }
        if (cfg.command.length > 0) {
          await attempt("command", async () => {
            const note = await runExternalCommand(cfg.command, alert);
            if (note !== "command:ok") throw new Error(note);
            return note;
          });
        }

        return { dispatched: anyOk, note: notes.join(", ") };
      };

      const recordAlert = (input: {
        readonly severity: AlertSeverity;
        readonly category: string;
        readonly title: string;
        readonly body: string;
        readonly refId?: string;
        readonly refIds?: readonly string[];
        readonly groupKey?: string;
        readonly manual?: boolean;
        readonly forceDispatch?: boolean;
        readonly silent?: boolean;
      }): { readonly alert: AlertRecord; readonly dispatchPromise: Promise<AlertRecord> } => {
        const id = `alt_${crypto.randomBytes(6).toString("hex")}`;
        const createdAt = nowFn().toISOString();
        const refIdsJson =
          input.refIds && input.refIds.length > 0
            ? JSON.stringify(input.refIds)
            : input.refId
              ? JSON.stringify([input.refId])
              : null;

        db.prepare(
          `INSERT INTO alerts (id, severity, category, title, body, ref_id, ref_ids_json, group_key, read, dispatched, manual, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        ).run(
          id,
          input.severity,
          input.category,
          input.title,
          input.body,
          input.refId ?? null,
          refIdsJson,
          input.groupKey ?? null,
          input.silent ? 1 : 0,
          input.manual || input.forceDispatch ? 1 : 0,
          createdAt,
        );
        pruneOldAlerts();

        const initial: AlertRecord = {
          id,
          severity: input.severity,
          category: input.category,
          title: input.title,
          body: input.body,
          read: input.silent === true,
          dispatched: false,
          createdAt,
          ...(input.refId !== undefined ? { refId: input.refId } : {}),
          ...(input.refIds !== undefined ? { refIds: input.refIds } : {}),
          ...(input.groupKey !== undefined ? { groupKey: input.groupKey } : {}),
        };
        if (input.silent) return { alert: initial, dispatchPromise: Promise.resolve(initial) };
        api.emitUpdate("alerts");

        if (!input.manual && !input.forceDispatch)
          return { alert: initial, dispatchPromise: Promise.resolve(initial) };
        const dispatchPromise = dispatchExternal(
          initial,
          getConfig(),
          input.forceDispatch === true,
        ).then((res) => {
          if (!closed) {
            db.prepare("UPDATE alerts SET dispatched = ?, dispatch_note = ? WHERE id = ?").run(
              res.dispatched ? 1 : 0,
              res.note,
              id,
            );
            api.emitUpdate("alerts");
          }
          return {
            ...initial,
            dispatched: res.dispatched,
            dispatchNote: res.note,
          };
        });

        return { alert: initial, dispatchPromise };
      };

      registerInboxPush(api, db, async (item, payload, deliver, resuming) => {
        // Explicit sends already used the manual path, including quiet-hours suppression.
        if (
          item.sourceKind === "alert" &&
          db.prepare("SELECT manual FROM alerts WHERE id=?").get(item.sourceId)?.manual
        )
          return;
        const alert: AlertRecord = {
          id: item.id,
          category: item.sourceKind,
          refId: item.sourceId,
          createdAt: item.createdAt,
          title: payload.title,
          body: payload.body,
          severity: payload.severity,
          dispatched: false,
          read: false,
        };
        const result = await dispatchExternal(alert, getConfig(), false, {
          payload,
          deliver,
          resuming,
        });
        if (result.note && !closed) {
          db.prepare(`UPDATE alerts SET dispatched=MAX(dispatched, ?), dispatch_note=?
            WHERE (id=? OR ref_id=?) AND read=0 AND manual=0`).run(
            result.dispatched ? 1 : 0,
            result.note,
            item.sourceId,
            item.sourceId,
          );
        }
      });

      // Keep the local alert history. Only canonical Inbox rows trigger automatic delivery.
      function refreshWikiAlert(alertId: string, ids: readonly string[]) {
        const pending = ids.flatMap((id) => {
          const proposal = api.runtime.store.ledger.getWikiProposal(id as ProposalId);
          return proposal?.status === "pending" ? [proposal] : [];
        });
        const first = pending[0];
        if (!first) {
          db.prepare("UPDATE alerts SET read = 1, ref_ids_json = '[]' WHERE id = ?").run(alertId);
          return;
        }
        const single = pending.length === 1;
        const title = single
          ? `Wiki proposal: ${first.action} ${first.path}`
          : `Wiki change set (${pending.length} files)`;
        const body = single
          ? first.reason
          : pending.map((p) => `- ${p.action} ${p.path}`).join("\n");
        db.prepare(
          "UPDATE alerts SET title = ?, body = ?, ref_id = ?, ref_ids_json = ? WHERE id = ?",
        ).run(title, body, first.id, JSON.stringify(pending.map((p) => p.id)), alertId);
      }

      api.onEvent((event: RuntimeEvent) => {
        if (closed) return;
        if (
          event.type === "ledger_entry" &&
          (event.entry.kind === "thread_land" || event.entry.kind === "thread_discard")
        ) {
          db.prepare("UPDATE alerts SET read = 1 WHERE ref_id = ? AND read = 0").run(
            event.entry.threadId,
          );
          if (event.entry.kind === "thread_discard") return;
          const thread = api.runtime.store.ledger.getThread(event.entry.threadId);
          const label = thread?.title ?? event.entry.threadId;
          void recordAlert({
            severity: "info",
            category: "thread_land",
            silent: true,
            title: `Worker landed: ${label}`,
            body: event.entry.summary,
            refId: event.entry.threadId,
          }).dispatchPromise;
          return;
        }
        if (event.type === "thread_updated" && event.thread.status === "failed") {
          const owned =
            event.thread.origin === "automation" &&
            ownsAutomationFailure(api.runtime, event.thread.id);
          // Supervisor-forked workers wake Main automatically to retry, discard, or escalate.
          // Keep the failure in the audit log without creating a passive Needs-you card with no human action.
          const handledBySupervisor = event.thread.origin === "supervisor";
          const nowMs = nowFn().getTime();
          const prev = recentFailedThreads.get(event.thread.id) ?? 0;
          if (nowMs - prev < 60_000) return;
          if (!owned) recentFailedThreads.set(event.thread.id, nowMs);
          void recordAlert({
            severity: "warn",
            category: "thread_failed",
            silent: owned || handledBySupervisor || event.thread.wakeTier === "silent",
            title: `Worker failed: ${event.thread.title}`,
            body: `${event.thread.goal} (${event.thread.id})`,
            refId: event.thread.id,
          }).dispatchPromise;
          return;
        }
        if (event.type === "wiki_proposal_created") {
          const prop = event.proposal;
          const primarySource = prop.sourceEntries[0] || prop.threadId;
          const groupKey = `wiki:${prop.threadId}:${primarySource}`;
          const nowMs = nowFn().getTime();
          const existing = db
            .prepare(
              "SELECT * FROM alerts WHERE group_key = ? AND read = 0 ORDER BY created_at DESC LIMIT 1",
            )
            .get(groupKey) as unknown as RawAlertRow | undefined;

          if (existing && nowMs - Date.parse(existing.created_at) <= 5 * 60_000) {
            const prevIds =
              parseRefIdsJson(existing.ref_ids_json) ?? (existing.ref_id ? [existing.ref_id] : []);
            const nextIds = prevIds.includes(prop.id) ? prevIds : [...prevIds, prop.id];
            refreshWikiAlert(existing.id, nextIds);
            api.emitUpdate("alerts");
            return;
          }

          void recordAlert({
            severity: "info",
            category: "wiki_proposal",
            title: `Wiki proposal: ${prop.action} ${prop.path}`,
            body: prop.reason,
            refId: prop.id,
            refIds: [prop.id],
            groupKey,
          }).dispatchPromise;
          return;
        }
        if (event.type === "approval_created") {
          const req = event.approval.request;
          const promptText =
            typeof req["question"] === "string"
              ? req["question"]
              : typeof req["title"] === "string"
                ? req["title"]
                : "Action requires confirmation";
          void recordAlert({
            severity: "urgent",
            category: "approval",
            title: event.approval.source === "ask_human" ? "Needs your answer" : "Approval needed",
            body: promptText,
            refId: event.approval.id,
          }).dispatchPromise;
          return;
        }
        if (event.type === "approval_resolved") {
          const res = db
            .prepare("UPDATE alerts SET read = 1 WHERE ref_id = ? AND read = 0")
            .run(event.approval.id);
          if (Number(res.changes) > 0) api.emitUpdate("alerts");
          return;
        }
        if (event.type === "wiki_proposal_resolved") {
          const resolvedId = event.proposal.id;
          let changed = false;
          const direct = db
            .prepare(
              "UPDATE alerts SET read = 1 WHERE ref_id = ? AND ref_ids_json IS NULL AND read = 0",
            )
            .run(resolvedId);
          if (Number(direct.changes) > 0) changed = true;

          const grouped = db
            .prepare(
              "SELECT id, ref_ids_json FROM alerts WHERE category = 'wiki_proposal' AND read = 0 AND ref_ids_json IS NOT NULL",
            )
            .all() as unknown as Array<{ id: string; ref_ids_json: string }>;
          for (const row of grouped) {
            const ids = parseRefIdsJson(row.ref_ids_json) ?? [];
            if (!ids.includes(resolvedId)) continue;
            refreshWikiAlert(
              row.id,
              ids.filter((id) => id !== resolvedId),
            );
            changed = true;
          }
          if (changed) api.emitUpdate("alerts");
        }
      });

      api.registerService({
        start() {},
        stop() {
          closed = true;
          for (const proc of Array.from(activeProcs)) {
            killProcessGroup(proc, "SIGKILL");
          }
          activeProcs.clear();
        },
      });

      api.registerInboxProvider(
        (): ExtensionInboxItem[] =>
          (
            db
              .prepare("SELECT * FROM alerts WHERE read = 0 ORDER BY created_at DESC")
              .all() as unknown as RawAlertRow[]
          )
            .map(hydrateAlert)
            .map((a) => ({
              id: a.id,
              extensionId: "alerts",
              severity: a.severity,
              category: a.category,
              title: a.title,
              body: a.body,
              timestamp: a.createdAt,
              ...(a.refId !== undefined ? { refId: a.refId } : {}),
              ...(a.refIds !== undefined ? { refIds: a.refIds } : {}),
              actions: [{ id: "ack", label: "Mark read", key: "a", payload: { id: a.id } }],
            })),
        { complete: true },
      );

      // 1. Supervisor MCP tools
      api.registerTool(
        {
          name: "alerts_list",
          description:
            "List Pitchfork alerts (unread or all) along with current notification channel settings.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              unread_only: { type: "boolean" },
              limit: { type: "integer" },
            },
          },
        },
        (_claims, args) => ({
          unreadCount: countUnread(),
          config: getConfig(),
          alerts: listAlerts({
            unreadOnly: args["unread_only"] === true,
            ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
          }),
        }),
      );

      api.registerTool(
        {
          name: "alerts_send",
          description:
            "Record and optionally dispatch a user alert via Pitchfork's configured notification channels.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["title", "body"],
            properties: {
              title: { type: "string" },
              body: { type: "string" },
              severity: { type: "string", enum: ["info", "warn", "urgent"] },
              category: { type: "string" },
              ref_id: { type: "string" },
            },
          },
        },
        async (_claims, args) => {
          const title = String(args["title"] ?? "").trim();
          const body = String(args["body"] ?? "").trim();
          if (!title || !body) {
            throw new Error("alerts_send requires non-empty title and body");
          }
          const severity = normalizeSeverity(args["severity"], "info");
          const category =
            typeof args["category"] === "string" && args["category"].trim().length > 0
              ? args["category"].trim()
              : "agent";
          const refId =
            typeof args["ref_id"] === "string" && args["ref_id"].trim().length > 0
              ? args["ref_id"].trim()
              : undefined;
          const { dispatchPromise } = recordAlert({
            manual: true,
            severity,
            category,
            title,
            body,
            ...(refId !== undefined ? { refId } : {}),
          });
          const alert = await dispatchPromise;
          return { alert };
        },
      );

      api.registerTool(
        {
          name: "alerts_config",
          description:
            "Read or update Pitchfork alert settings (min_severity, webhook_url, command, quiet hours, cooldown_sec, bell).",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              min_severity: { type: "string", enum: ["info", "warn", "urgent"] },
              webhook_url: { type: "string" },
              command: { type: "string" },
              quiet_start: { type: "string" },
              quiet_end: { type: "string" },
              cooldown_sec: { type: "integer" },
              bell: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const hasPatch =
            args["min_severity"] !== undefined ||
            args["webhook_url"] !== undefined ||
            args["command"] !== undefined ||
            args["quiet_start"] !== undefined ||
            args["quiet_end"] !== undefined ||
            args["cooldown_sec"] !== undefined ||
            args["bell"] !== undefined;
          const config = hasPatch
            ? setConfig({
                ...(args["min_severity"] !== undefined
                  ? { minSeverity: normalizeSeverity(args["min_severity"]) }
                  : {}),
                ...(typeof args["webhook_url"] === "string"
                  ? { webhookUrl: args["webhook_url"] }
                  : {}),
                ...(typeof args["command"] === "string" ? { command: args["command"] } : {}),
                ...(typeof args["quiet_start"] === "string"
                  ? { quietStart: args["quiet_start"] }
                  : {}),
                ...(typeof args["quiet_end"] === "string" ? { quietEnd: args["quiet_end"] } : {}),
                ...(typeof args["cooldown_sec"] === "number"
                  ? { cooldownSec: args["cooldown_sec"] }
                  : {}),
                ...(typeof args["bell"] === "boolean" ? { bell: args["bell"] } : {}),
              })
            : getConfig();
          return { config };
        },
      );

      // 2. Client-agnostic declarative view + actions
      api.registerView(
        {
          id: "alerts",
          title: "Alerts",
          description: "Worker alerts, quiet hours, webhook, and command notifications",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const cfg = getConfig();
          const all = listAlerts({ limit: 50 });
          const unread = countUnread();

          const items: ExtensionViewItem[] = all.map((a) => ({
            id: a.id,
            label: a.title,
            badge: `${a.read ? "read" : "unread"} · ${a.severity}`,
            description: `${a.category} · ${a.createdAt.slice(0, 19)}Z`,
            detailMarkdown: [
              `- **Severity**: ${a.severity} (${a.read ? "read" : "unread"})`,
              `- **Category**: \`${a.category}\``,
              `- **Time**: \`${a.createdAt.slice(0, 19)}Z\``,
              ...(a.refId ? [`- **Ref**: \`${a.refId}\``] : []),
              `- **External dispatch**: ${a.dispatched ? "sent" : "not sent"}${a.dispatchNote ? ` (${a.dispatchNote})` : ""}`,
              "",
              a.body,
            ].join("\n"),
            actions: [
              ...(!a.read
                ? [
                    {
                      id: "ack",
                      label: "Mark read",
                      key: "a",
                      style: "primary" as const,
                      payload: {
                        id: a.id,
                        ...(a.refId ? { refId: a.refId } : {}),
                        ...(a.refIds && a.refIds.length > 0 ? { refIds: a.refIds } : {}),
                      },
                    },
                  ]
                : []),
              {
                id: "delete",
                label: "Delete",
                key: "d",
                style: "danger",
                confirm: `Delete alert '${a.title}'?`,
                payload: { id: a.id },
              },
            ],
          }));

          const quietLabel =
            cfg.quietStart && cfg.quietEnd ? ` · quiet:${cfg.quietStart}-${cfg.quietEnd}` : "";
          const channels: string[] = [];
          if (cfg.webhookUrl) channels.push("webhook");
          if (cfg.command) channels.push("command");
          const channelLabel =
            channels.length > 0 ? ` · channels:${channels.join("+")}` : " · inbox-only";

          return {
            kind: "list_detail",
            title: "Alerts",
            summary: `${unread} unread · ${all.length} shown · min:${cfg.minSeverity} · bell:${cfg.bell ? "on" : "off"}${quietLabel}${channelLabel}`,
            emptyMessage:
              "No alerts yet. Worker landings, failures, wiki proposals, and questions appear here. Press [c] to add a webhook or command.",
            items,
            globalActions: [
              { id: "ack_all", label: "Mark all read", key: "r" },
              { id: "test", label: "Test alert", key: "t", style: "primary" },
              {
                id: "configure",
                label: "Configure",
                key: "c",
                fields: [
                  {
                    name: "min_severity",
                    label: "Minimum dispatch severity",
                    kind: "select",
                    options: ["info", "warn", "urgent"],
                    defaultValue: cfg.minSeverity,
                  },
                  {
                    name: "webhook_url",
                    label: "Webhook URL (POST JSON)",
                    kind: "text",
                    placeholder: "https://ntfy.sh/my-topic",
                    defaultValue: cfg.webhookUrl,
                  },
                  {
                    name: "command",
                    label: "Alert shell command",
                    kind: "text",
                    placeholder: 'notify-send "$PITCHFORK_ALERT_TITLE" "$PITCHFORK_ALERT_BODY"',
                    defaultValue: cfg.command,
                  },
                  {
                    name: "quiet_start",
                    label: "Quiet hours start (HH:MM)",
                    kind: "text",
                    placeholder: "22:00",
                    defaultValue: cfg.quietStart,
                  },
                  {
                    name: "quiet_end",
                    label: "Quiet hours end (HH:MM)",
                    kind: "text",
                    placeholder: "08:00",
                    defaultValue: cfg.quietEnd,
                  },
                  {
                    name: "cooldown_sec",
                    label: "Cooldown seconds",
                    kind: "number",
                    defaultValue: cfg.cooldownSec,
                  },
                  {
                    name: "bell",
                    label: "Terminal bell on urgent alert",
                    kind: "boolean",
                    defaultValue: cfg.bell,
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("ack", (payload) => {
        const id = String(payload["id"] ?? "");
        const res = db.prepare("UPDATE alerts SET read = 1 WHERE id = ?").run(id);
        if (Number(res.changes) === 0) {
          return { ok: false, message: `Alert not found: ${id}`, refresh: false };
        }
        api.emitUpdate("alerts");
        return { ok: true, message: `Marked ${id} read.`, refresh: true };
      });

      api.registerAction("ack_all", () => {
        const res = db.prepare("UPDATE alerts SET read = 1 WHERE read = 0").run();
        api.emitUpdate("alerts");
        return { ok: true, message: `Marked ${res.changes} alert(s) read.`, refresh: true };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare("DELETE FROM alerts WHERE id = ?").run(id);
        api.emitUpdate("alerts");
        return { ok: true, message: `Deleted alert ${id}.`, refresh: true };
      });

      api.registerAction("test", async () => {
        const { dispatchPromise } = recordAlert({
          severity: "urgent",
          category: "test",
          title: "Pitchfork test alert",
          body: "Alert delivery check triggered by user.",
          forceDispatch: true,
        });
        const alert = await dispatchPromise;
        return {
          ok: true,
          message: `Test alert sent (${alert.dispatchNote ?? "inbox-only"}).`,
          data: alert,
          refresh: true,
        };
      });

      api.registerAction("configure", (payload) => {
        const updated = setConfig({
          ...(payload["min_severity"] !== undefined
            ? { minSeverity: normalizeSeverity(payload["min_severity"]) }
            : {}),
          ...(typeof payload["webhook_url"] === "string"
            ? { webhookUrl: payload["webhook_url"] }
            : {}),
          ...(typeof payload["command"] === "string" ? { command: payload["command"] } : {}),
          ...(typeof payload["quiet_start"] === "string"
            ? { quietStart: payload["quiet_start"] }
            : {}),
          ...(typeof payload["quiet_end"] === "string" ? { quietEnd: payload["quiet_end"] } : {}),
          ...(payload["cooldown_sec"] !== undefined
            ? { cooldownSec: Number(payload["cooldown_sec"]) }
            : {}),
          ...(typeof payload["bell"] === "boolean" ? { bell: payload["bell"] } : {}),
        });
        return {
          ok: true,
          message: `Saved alert settings (min:${updated.minSeverity}, bell:${updated.bell ? "on" : "off"}).`,
          data: updated,
          refresh: true,
        };
      });

      // 3. Dynamic CLI subcommand (`fk alerts ...`)
      api.registerCommand(
        {
          name: "alerts",
          description: "Inspect, acknowledge, test, or configure Pitchfork alerts.",
          usage:
            "fk alerts [list | unread | ack [id] | test [message] | config [--min-severity info|warn|urgent] [--webhook <url>] [--command <cmd>] [--quiet HH:MM-HH:MM|off] [--cooldown <sec>] [--bell on|off]]",
        },
        async (args) => {
          const sub = args[0] ?? "list";
          const rest = args.slice(1);

          if (sub === "list" || sub === "unread") {
            const items = listAlerts({ unreadOnly: sub === "unread", limit: 30 });
            if (items.length === 0) {
              return {
                ok: true,
                output: sub === "unread" ? "No unread alerts." : "No alerts recorded.",
                data: { unreadCount: countUnread(), alerts: [] },
              };
            }
            const lines = items.map(
              (a) =>
                `${a.id}  ${a.read ? "read  " : "UNREAD"}  ${a.severity.padEnd(6)}  ${a.createdAt.slice(0, 19)}Z  ${a.title} — ${a.body}`,
            );
            return {
              ok: true,
              output: lines.join("\n"),
              data: { unreadCount: countUnread(), alerts: items },
            };
          }

          if (sub === "ack") {
            const targetId = rest[0];
            if (targetId) {
              const res = db.prepare("UPDATE alerts SET read = 1 WHERE id = ?").run(targetId);
              if (Number(res.changes) === 0) {
                return { ok: false, output: `Alert not found: ${targetId}` };
              }
              api.emitUpdate("alerts");
              return { ok: true, output: `Marked ${targetId} read.` };
            }
            const res = db.prepare("UPDATE alerts SET read = 1 WHERE read = 0").run();
            api.emitUpdate("alerts");
            return { ok: true, output: `Marked ${res.changes} alert(s) read.` };
          }

          if (sub === "test") {
            const customBody = rest.join(" ").trim() || "Alert delivery check triggered via CLI.";
            const { dispatchPromise } = recordAlert({
              severity: "urgent",
              category: "test",
              title: "Pitchfork test alert",
              body: customBody,
              forceDispatch: true,
            });
            const alert = await dispatchPromise;
            return {
              ok: true,
              output: `Sent test alert ${alert.id} (${alert.dispatchNote ?? "inbox-only"}).`,
              data: { alert },
            };
          }

          if (sub === "config") {
            const patch: {
              minSeverity?: AlertSeverity;
              webhookUrl?: string;
              command?: string;
              quietStart?: string;
              quietEnd?: string;
              cooldownSec?: number;
              bell?: boolean;
            } = {};
            let hasPatch = false;
            for (let i = 0; i < rest.length; i++) {
              const flag = rest[i]!;
              if (flag === "--min-severity" && rest[i + 1] !== undefined) {
                patch.minSeverity = normalizeSeverity(rest[++i]!);
                hasPatch = true;
              } else if (flag === "--webhook" && rest[i + 1] !== undefined) {
                const v = rest[++i]!;
                patch.webhookUrl = v === "off" || v === "none" ? "" : v;
                hasPatch = true;
              } else if (flag === "--command" && rest[i + 1] !== undefined) {
                const v = rest[++i]!;
                patch.command = v === "off" || v === "none" ? "" : v;
                hasPatch = true;
              } else if (flag === "--quiet" && rest[i + 1] !== undefined) {
                const v = rest[++i]!;
                if (v === "off" || v === "none" || v === "") {
                  patch.quietStart = "";
                  patch.quietEnd = "";
                } else {
                  const parts = v.split("-");
                  if (parts.length !== 2) {
                    return { ok: false, output: "Usage: --quiet HH:MM-HH:MM (or --quiet off)" };
                  }
                  patch.quietStart = parts[0]!;
                  patch.quietEnd = parts[1]!;
                }
                hasPatch = true;
              } else if (flag === "--cooldown" && rest[i + 1] !== undefined) {
                patch.cooldownSec = Number(rest[++i]!);
                hasPatch = true;
              } else if (flag === "--bell" && rest[i + 1] !== undefined) {
                const v = rest[++i]!.toLowerCase();
                patch.bell = v !== "off" && v !== "false" && v !== "0";
                hasPatch = true;
              }
            }
            const cfg = hasPatch ? setConfig(patch) : getConfig();
            return {
              ok: true,
              output: [
                `min_severity: ${cfg.minSeverity}`,
                `webhook_url:  ${cfg.webhookUrl || "(none)"}`,
                `command:      ${cfg.command || "(none)"}`,
                `quiet_hours:  ${cfg.quietStart && cfg.quietEnd ? `${cfg.quietStart}-${cfg.quietEnd}` : "(off)"}`,
                `cooldown_sec: ${cfg.cooldownSec}`,
                `bell:         ${cfg.bell ? "on" : "off"}`,
              ].join("\n"),
              data: { config: cfg },
            };
          }

          return {
            ok: false,
            output: "Usage: fk alerts [list | unread | ack [id] | test [message] | config ...]",
          };
        },
      );
    },
  };
}
