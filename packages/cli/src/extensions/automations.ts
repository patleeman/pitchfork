import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  ExtensionViewItem,
  ExtensionViewPayload,
  ThreadId,
  ThreadRecord,
  ThreadRole,
  WakeTier,
} from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";
import {
  deriveOwnedWikiScopes,
  dispatchOperationalAlert,
  redactOperationalText,
} from "@pitchfork/runtime";
import { nextCronTime, parseCronExpression } from "./cron.js";
import { topicsStoreFor } from "./topics.js";

function summarizeQuietUpdate(text: string, maxLen = 240): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= maxLen ? flat : `${flat.slice(0, maxLen - 1).trimEnd()}…`;
}

export type AutomationScheduleKind = "cron" | "once" | "manual";
export type AutomationMode = "script" | "agent";
export type AutomationDelivery = "attention" | "chat" | "silent";
export type AutomationSingletonMode = "skip" | "cancel" | "queue";
export type AutomationRunStatus = "running" | "succeeded" | "skipped" | "failed" | "timed_out";

// Alerts can run before or after the run observer on the same runtime event.
const ownedFailures = new WeakMap<ExtensionApi["runtime"], Set<ThreadId>>();

export function ownsAutomationFailure(runtime: ExtensionApi["runtime"], id: ThreadId): boolean {
  return ownedFailures.get(runtime)?.has(id) === true;
}

export function isScheduledPass(thread: ThreadRecord | null): boolean {
  return (
    thread?.origin === "automation" &&
    thread.parentId === "main" &&
    thread.role === "worker" &&
    thread.status === "landed" &&
    thread.landSummary === "[PASS]" &&
    thread.verification?.checks.some(
      (check) => check.name === "scheduled-automation-pass" && check.passed,
    ) === true
  );
}

const wakeTiers: WakeTier[] = ["silent", "batched", "urgent"];
const deliveryModes: AutomationDelivery[] = ["attention", "chat", "silent"];

function parseWakeTier(value: unknown): WakeTier {
  const tier = wakeTiers.find((candidate) => candidate === value);
  if (!tier) throw new Error("wake_tier must be silent, batched or urgent");
  return tier;
}

function normalizeLegacyDelivery(value: unknown): unknown {
  if (value === "inbox") return "attention";
  if (value === "feed") return "chat";
  return value;
}

function parseDelivery(value: unknown): AutomationDelivery {
  const normalized = normalizeLegacyDelivery(value);
  const mode = deliveryModes.find((candidate) => candidate === normalized);
  if (!mode) throw new Error("delivery must be attention, chat or silent");
  return mode;
}

const ESCALATION_MARKER_RE = /(?:^|\n)\s*(?:[-*#>]\s*)?\[(?:escalate|alert)\]/i;

export function hasEscalationMarker(text: string): boolean {
  return ESCALATION_MARKER_RE.test(text);
}

function readFinalAssistantMessage(runtime: ExtensionApi["runtime"], thread: ThreadRecord): string {
  const logs = runtime.store?.threadLogs;
  if (!logs || typeof logs.countEvents !== "function" || typeof logs.getEvent !== "function") {
    return "";
  }
  try {
    const count = logs.countEvents(thread.logPath);
    const floor = Math.max(1, count - 30);
    for (let i = count; i >= floor; i--) {
      const event = logs.getEvent(thread.logPath, i);
      if (
        event &&
        event.kind === "message" &&
        event.actor === "assistant" &&
        typeof event.text === "string" &&
        event.text.trim().length > 0
      ) {
        return event.text;
      }
    }
  } catch (err) {
    console.warn(
      `[automations] could not read thread log ${thread.logPath}:`,
      err instanceof Error ? err.message : String(err),
    );
    return "";
  }
  return "";
}

export interface AutomationRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly mode: AutomationMode;
  readonly scheduleKind: AutomationScheduleKind;
  readonly cronExpr?: string;
  readonly runAt?: string;
  readonly scriptPath: string;
  readonly prompt?: string;
  readonly role: ThreadRole;
  readonly wikiPaths: readonly string[];
  readonly cwd?: string;
  readonly timeoutSec: number;
  readonly enabled: boolean;
  readonly wakeTier: WakeTier;
  readonly delivery?: AutomationDelivery;
  readonly singletonMode?: AutomationSingletonMode;
  readonly notifyOnError: boolean;
  readonly lastRunAt?: string;
  readonly nextRunAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AutomationRunRecord {
  readonly id: string;
  readonly automationId: string;
  readonly trigger: "schedule" | "manual";
  readonly status: AutomationRunStatus;
  readonly exitCode?: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
}

interface RawAutomationRow {
  id: string;
  name: string;
  description: string;
  mode?: AutomationMode | null;
  schedule_kind: AutomationScheduleKind;
  cron_expr: string | null;
  run_at: string | null;
  script_path: string;
  prompt?: string | null;
  role: ThreadRole;
  wiki_paths_json: string;
  cwd: string | null;
  timeout_sec: number;
  enabled: number;
  wake_tier: WakeTier;
  delivery?: AutomationDelivery | null;
  singleton_mode?: AutomationSingletonMode | null;
  notify_on_error: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawRunPreviewRow {
  readonly id: string;
  readonly automation_id: string;
  readonly trigger: "schedule" | "manual";
  readonly status: AutomationRunStatus;
  readonly exit_code: number | null;
  readonly output_preview: string;
  readonly started_at: string;
  readonly duration_ms: number | null;
}

interface RawRunRow {
  thread_id: ThreadId | null;
  id: string;
  automation_id: string;
  trigger: "schedule" | "manual";
  status: AutomationRunStatus;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
}

const MAX_CAPTURED_OUTPUT_CHARS = 64 * 1024;

function hydrateAutomation(r: RawAutomationRow): AutomationRecord {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    mode: r.mode === "agent" ? "agent" : "script",
    scheduleKind: r.schedule_kind,
    scriptPath: r.script_path,
    ...(r.prompt !== null && r.prompt !== undefined ? { prompt: r.prompt } : {}),
    role: r.role,
    wikiPaths: JSON.parse(r.wiki_paths_json) as string[],
    timeoutSec: r.timeout_sec,
    enabled: r.enabled === 1,
    wakeTier: r.wake_tier,
    ...(r.delivery === "attention" || (r.delivery as string) === "inbox"
      ? { delivery: "attention" as const }
      : r.delivery === "chat" || (r.delivery as string) === "feed"
        ? { delivery: "chat" as const }
        : r.delivery === "silent"
          ? { delivery: "silent" as const }
          : {}),
    singletonMode:
      r.singleton_mode === "cancel" || r.singleton_mode === "queue" ? r.singleton_mode : "skip",
    notifyOnError: r.notify_on_error === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.cron_expr !== null ? { cronExpr: r.cron_expr } : {}),
    ...(r.run_at !== null ? { runAt: r.run_at } : {}),
    ...(r.cwd !== null ? { cwd: r.cwd } : {}),
    ...(r.last_run_at !== null ? { lastRunAt: r.last_run_at } : {}),
    ...(r.next_run_at !== null ? { nextRunAt: r.next_run_at } : {}),
  };
}

function isSilentTickOutput(stdout: string, stderr: string): boolean {
  const out = stdout.trim();
  const err = stderr.trim();
  if (out.length === 0 && err.length === 0) return true;
  if (err.length > 0) return false;
  const lines = out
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

function hydrateRun(r: RawRunRow): AutomationRunRecord {
  return {
    id: r.id,
    automationId: r.automation_id,
    trigger: r.trigger,
    status: r.status,
    stdout: r.stdout,
    stderr: r.stderr,
    startedAt: r.started_at,
    ...(r.exit_code !== null ? { exitCode: r.exit_code } : {}),
    ...(r.ended_at !== null ? { endedAt: r.ended_at } : {}),
    ...(r.duration_ms !== null ? { durationMs: r.duration_ms } : {}),
  };
}

function sanitizeSlug(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) throw new Error("Automation name must contain alphanumeric characters");
  return clean;
}

function computeNextRunAt(
  kind: AutomationScheduleKind,
  enabled: boolean,
  cronExpr?: string,
  runAt?: string,
  now: Date = new Date(),
): string | null {
  if (!enabled || kind === "manual") return null;
  if (kind === "cron") {
    if (!cronExpr) throw new Error("cron_expr is required when schedule_kind is 'cron'");
    return nextCronTime(cronExpr, now).toISOString();
  }
  if (!runAt) throw new Error("run_at ISO timestamp is required when schedule_kind is 'once'");
  const parsed = Date.parse(runAt);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid ISO timestamp for run_at: ${runAt}`);
  return new Date(parsed).toISOString();
}

function inferScriptExtension(content: string): string {
  const firstLine = content.split("\n", 1)[0] ?? "";
  if (!firstLine.startsWith("#!")) return ".sh";
  const shebang = firstLine.toLowerCase();
  if (/\b(?:tsx|ts-node|deno|bun)\b/.test(shebang)) return ".ts";
  if (/\bnode\b/.test(shebang)) {
    const usesRequire = /\brequire\s*\(/.test(content);
    const usesEsm = /^\s*(?:import|export)\b/m.test(content);
    return usesRequire && !usesEsm ? ".cjs" : ".mjs";
  }
  if (/\bpython\d*\b/.test(shebang)) return ".py";
  if (/\bruby\b/.test(shebang)) return ".rb";
  if (/\bperl\b/.test(shebang)) return ".pl";
  return ".sh";
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function formatScheduleLabel(a: AutomationRecord): string {
  if (a.scheduleKind === "cron") return a.cronExpr ?? "cron";
  if (a.scheduleKind === "once") return a.runAt ? `once @ ${a.runAt.slice(0, 16)}Z` : "once";
  return "manual";
}

function killProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group already gone or not detached; fall back to direct child kill.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

export interface AutomationsExtensionOptions {
  /** Max simultaneously executing automation scripts (default 16 or PITCHFORK_AUTOMATIONS_MAX_CONCURRENT). */
  readonly maxConcurrent?: number;
  /** Max retained run history rows per automation (default 200). */
  readonly maxRunsPerAutomation?: number;
  /** Background scheduler polling interval in milliseconds (default 1000). */
  readonly tickIntervalMs?: number;
}

/**
 * Built-in `automations` extension:
 * - Script-first execution (zero LLM tokens until the script calls Pitchfork MCP or CLI).
 * - Injects a short-lived, capability-scoped `PITCHFORK_MCP_TOKEN` + `PITCHFORK_MCP_URL`
 *   + `PITCHFORK_SOCKET` + `PITCHFORK_STATE_FILE` into every script run, revoking the token on exit.
 * - Exposes supervisor MCP tools, a client-agnostic `list_detail` view, CLI commands, and a daemon tick loop.
 */
export function createAutomationsExtension(
  options: AutomationsExtensionOptions = {},
): PitchforkExtension {
  const envConcurrent = Number(process.env["PITCHFORK_AUTOMATIONS_MAX_CONCURRENT"]);
  const maxConcurrent = Math.max(
    1,
    Math.min(
      128,
      Math.floor(
        options.maxConcurrent ??
          (Number.isFinite(envConcurrent) && envConcurrent > 0 ? envConcurrent : 16),
      ),
    ),
  );
  const maxRunsPerAutomation = Math.max(
    10,
    Math.min(5000, Math.floor(options.maxRunsPerAutomation ?? 200)),
  );
  const tickIntervalMs = Math.max(50, Math.min(60_000, Math.floor(options.tickIntervalMs ?? 1000)));

  return {
    id: "automations",
    name: "Automations",
    version: "0.1.0",
    description: "Scheduled scripts and agent prompts.",

    setup(api: ExtensionApi) {
      const db: DatabaseSync = api.openSqlite("automations");
      const scriptsDir = path.join(api.dataDir, "scripts");
      const stateDir = path.join(api.dataDir, "state");
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.mkdirSync(stateDir, { recursive: true });

      db.exec(`
        CREATE TABLE IF NOT EXISTS automations (
          id              TEXT PRIMARY KEY,
          name            TEXT NOT NULL UNIQUE,
          description     TEXT NOT NULL DEFAULT '',
          mode            TEXT NOT NULL DEFAULT 'script' CHECK (mode IN ('script', 'agent')),
          schedule_kind   TEXT NOT NULL CHECK (schedule_kind IN ('cron', 'once', 'manual')),
          cron_expr       TEXT NULL,
          run_at          TEXT NULL,
          script_path     TEXT NOT NULL DEFAULT '',
          prompt          TEXT NULL,
          role            TEXT NOT NULL CHECK (role IN ('supervisor', 'worker', 'reviewer')) DEFAULT 'supervisor',
          wiki_paths_json TEXT NOT NULL DEFAULT '["/root.md"]',
          cwd             TEXT NULL,
          timeout_sec     INTEGER NOT NULL DEFAULT 300,
          enabled         INTEGER NOT NULL DEFAULT 1,
          notify_on_error INTEGER NOT NULL DEFAULT 0,
          last_run_at     TEXT NULL,
          next_run_at     TEXT NULL,
          created_at      TEXT NOT NULL,
          updated_at      TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_automations_due
          ON automations(enabled, next_run_at);

        CREATE TABLE IF NOT EXISTS automation_runs (
          id             TEXT PRIMARY KEY,
          automation_id  TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
          trigger        TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
          status         TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'skipped', 'failed', 'timed_out')),
          exit_code      INTEGER NULL,
          stdout         TEXT NOT NULL DEFAULT '',
          stderr         TEXT NOT NULL DEFAULT '',
          output_preview TEXT NOT NULL DEFAULT '',
          started_at     TEXT NOT NULL,
          ended_at       TEXT NULL,
          duration_ms    INTEGER NULL
        );

        CREATE INDEX IF NOT EXISTS idx_automation_runs_auto_started
          ON automation_runs(automation_id, started_at DESC);
      `);

      // Online migrations for existing automations.db files.
      const autoCols = db.prepare("PRAGMA table_info(automations)").all() as unknown as {
        readonly name: string;
      }[];
      if (!autoCols.some((c) => c.name === "mode")) {
        db.exec("ALTER TABLE automations ADD COLUMN mode TEXT NOT NULL DEFAULT 'script';");
      }
      if (!autoCols.some((c) => c.name === "prompt")) {
        db.exec("ALTER TABLE automations ADD COLUMN prompt TEXT NULL;");
      }

      if (!autoCols.some((c) => c.name === "wake_tier")) {
        db.exec(
          "ALTER TABLE automations ADD COLUMN wake_tier TEXT NOT NULL DEFAULT 'batched' CHECK (wake_tier IN ('silent', 'batched', 'urgent'));",
        );
      }
      if (!autoCols.some((c) => c.name === "delivery")) {
        db.exec("ALTER TABLE automations ADD COLUMN delivery TEXT NULL;");
      }
      // Migrate legacy delivery enum values ('inbox' -> 'attention', 'feed' -> 'chat').
      db.exec("UPDATE automations SET delivery = 'attention' WHERE delivery = 'inbox';");
      db.exec("UPDATE automations SET delivery = 'chat' WHERE delivery = 'feed';");

      const runTableSql = (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'automation_runs'",
          )
          .get() as { sql?: string } | undefined
      )?.sql;
      if (runTableSql && !runTableSql.includes("'skipped'")) {
        db.exec(`
          PRAGMA foreign_keys = OFF;
          CREATE TABLE automation_runs_v2 (
            id             TEXT PRIMARY KEY,
            automation_id  TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
            trigger        TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
            status         TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'skipped', 'failed', 'timed_out')),
            exit_code      INTEGER NULL,
            stdout         TEXT NOT NULL DEFAULT '',
            stderr         TEXT NOT NULL DEFAULT '',
            output_preview TEXT NOT NULL DEFAULT '',
            started_at     TEXT NOT NULL,
            ended_at       TEXT NULL,
            duration_ms    INTEGER NULL
          );
          INSERT INTO automation_runs_v2 (id, automation_id, trigger, status, exit_code, stdout, stderr, output_preview, started_at, ended_at, duration_ms)
          SELECT id, automation_id, trigger, status, exit_code, stdout, stderr,
                 COALESCE(output_preview, SUBSTR(CASE WHEN LENGTH(stderr) > 0 THEN stderr ELSE stdout END, 1, 120)),
                 started_at, ended_at, duration_ms
          FROM automation_runs;
          DROP TABLE automation_runs;
          ALTER TABLE automation_runs_v2 RENAME TO automation_runs;
          CREATE INDEX IF NOT EXISTS idx_automation_runs_auto_started ON automation_runs(automation_id, started_at DESC);
          PRAGMA foreign_keys = ON;
        `);
      }

      // Seamless online migration for existing automations.db files without `output_preview`.
      const runCols = db.prepare("PRAGMA table_info(automation_runs)").all() as unknown as {
        readonly name: string;
      }[];
      if (!runCols.some((c) => c.name === "thread_id")) {
        db.exec("ALTER TABLE automation_runs ADD COLUMN thread_id TEXT;");
      }
      if (!runCols.some((c) => c.name === "output_preview")) {
        db.exec("ALTER TABLE automation_runs ADD COLUMN output_preview TEXT NOT NULL DEFAULT '';");
        db.exec(
          `UPDATE automation_runs
           SET output_preview = SUBSTR(CASE WHEN LENGTH(stderr) > 0 THEN stderr ELSE stdout END, 1, 120)
           WHERE output_preview = ''`,
        );
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_automation_runs_view
          ON automation_runs(automation_id, started_at DESC, id, trigger, status, exit_code, duration_ms, output_preview);
      `);

      const runningIds = new Set<string>();
      const queuedSingletonIds = new Set<string>();
      const autoColumns = db
        .prepare("PRAGMA table_info(automations)")
        .all()
        .map((c) => String((c as Record<string, unknown>).name));
      if (!autoColumns.includes("singleton_mode")) {
        db.exec(
          "ALTER TABLE automations ADD COLUMN singleton_mode TEXT NOT NULL DEFAULT 'skip' CHECK (singleton_mode IN ('skip','cancel','queue'))",
        );
      }
      const owned = new Set<ThreadId>();
      ownedFailures.set(api.runtime, owned);
      const activeProcsByAutoId = new Map<string, ReturnType<typeof spawn>>();
      const snippetCache = new Map<
        string,
        { readonly mtimeMs: number; readonly size: number; readonly snippet: string }
      >();
      let cachedView: { readonly builtAt: number; readonly payload: ExtensionViewPayload } | null =
        null;
      const VIEW_CACHE_TTL_MS = 2000;
      let tickTimer: ReturnType<typeof setInterval> | null = null;
      let closed = false;

      const notifyViewChanged = (): void => {
        cachedView = null;
        api.emitUpdate("automations");
      };

      const selectRecentRunsPreviewStmt = db.prepare(
        `SELECT id, automation_id, trigger, status, exit_code, output_preview, started_at, duration_ms
         FROM automation_runs
         WHERE automation_id = ?
         ORDER BY started_at DESC
         LIMIT 5`,
      );

      const readScriptSnippet = (filePath: string): string => {
        try {
          const st = fs.statSync(filePath);
          const cached = snippetCache.get(filePath);
          if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
            return cached.snippet;
          }
          const fd = fs.openSync(filePath, "r");
          try {
            const buf = Buffer.alloc(Math.min(2048, st.size));
            const bytesRead = buf.length > 0 ? fs.readSync(fd, buf, 0, buf.length, 0) : 0;
            const snippet = buf
              .subarray(0, bytesRead)
              .toString("utf8")
              .split("\n")
              .slice(0, 12)
              .join("\n");
            snippetCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, snippet });
            return snippet;
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          snippetCache.delete(filePath);
          return "(script file missing)";
        }
      };

      const listRecentRunsPreview = (automationId: string): RawRunPreviewRow[] => {
        return selectRecentRunsPreviewStmt.all(automationId) as unknown as RawRunPreviewRow[];
      };

      const listAutomations = (): AutomationRecord[] => {
        const rows = db
          .prepare("SELECT * FROM automations ORDER BY enabled DESC, name ASC")
          .all() as unknown as RawAutomationRow[];
        return rows.map(hydrateAutomation);
      };

      const findAutomation = (idOrName: string): AutomationRecord | null => {
        const row = db
          .prepare("SELECT * FROM automations WHERE id = ? OR name = ?")
          .get(idOrName, idOrName) as RawAutomationRow | undefined;
        return row ? hydrateAutomation(row) : null;
      };

      const listRuns = (automationId: string, limit = 15): AutomationRunRecord[] => {
        const rows = db
          .prepare(
            "SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT ?",
          )
          .all(automationId, Math.max(1, Math.min(100, limit))) as unknown as RawRunRow[];
        return rows.map(hydrateRun);
      };

      const createAutomation = (input: {
        name: string;
        description?: string;
        mode?: AutomationMode;
        scheduleKind: AutomationScheduleKind;
        cronExpr?: string;
        runAt?: string;
        script?: string;
        scriptPath?: string;
        prompt?: string;
        role?: ThreadRole;
        wikiPaths?: readonly string[];
        cwd?: string;
        timeoutSec?: number;
        enabled?: boolean;
        notifyOnError?: boolean;
        wakeTier?: WakeTier;
        delivery?: AutomationDelivery;
      }): AutomationRecord => {
        const slug = sanitizeSlug(input.name);
        if (findAutomation(slug)) {
          throw new Error(`Automation '${slug}' already exists`);
        }

        if (input.scheduleKind === "cron") {
          if (!input.cronExpr) throw new Error("cron_expr is required for cron schedules");
          parseCronExpression(input.cronExpr);
        }

        const mode: AutomationMode = input.mode === "agent" ? "agent" : "script";
        const id = `auto_${crypto.randomBytes(8).toString("hex")}`;
        let resolvedScriptPath = "";
        let resolvedPrompt: string | null = null;

        if (mode === "agent") {
          const cleanPrompt = (input.prompt ?? "").trim();
          if (!cleanPrompt) {
            throw new Error("'prompt' is required when mode is 'agent'");
          }
          resolvedPrompt = cleanPrompt;
        } else if (typeof input.script === "string" && input.script.trim().length > 0) {
          const content = input.script.startsWith("#!")
            ? input.script
            : `#!/usr/bin/env bash\nset -euo pipefail\n${input.script}`;
          const ext = inferScriptExtension(content);
          resolvedScriptPath = path.join(scriptsDir, `${slug}${ext}`);
          fs.writeFileSync(resolvedScriptPath, content.endsWith("\n") ? content : `${content}\n`, {
            encoding: "utf8",
            mode: 0o700,
          });
        } else if (typeof input.scriptPath === "string" && input.scriptPath.trim().length > 0) {
          resolvedScriptPath = path.resolve(input.scriptPath.trim());
          if (!fs.existsSync(resolvedScriptPath)) {
            throw new Error(`Script file does not exist: ${resolvedScriptPath}`);
          }
        } else {
          throw new Error(
            "Either 'script' (inline content) or 'script_path' (existing file) is required",
          );
        }

        const enabled = input.enabled !== false;
        const role: ThreadRole = input.role ?? "supervisor";
        if (role !== "supervisor" && role !== "worker" && role !== "reviewer") {
          throw new Error(`Invalid role '${String(role)}'`);
        }
        const wikiPaths =
          input.wikiPaths && input.wikiPaths.length > 0 ? [...input.wikiPaths] : ["/root.md"];
        const timeoutSec = Math.max(1, Math.min(3600, Math.floor(input.timeoutSec ?? 300)));
        const now = new Date();
        const nowIso = now.toISOString();
        const nextRunAt = computeNextRunAt(
          input.scheduleKind,
          enabled,
          input.cronExpr,
          input.runAt,
          now,
        );

        db.prepare(
          `INSERT INTO automations (
             id, name, description, mode, schedule_kind, cron_expr, run_at, script_path, prompt,
             role, wiki_paths_json, cwd, timeout_sec, enabled, notify_on_error, wake_tier, delivery,
             next_run_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          slug,
          input.description ?? "",
          mode,
          input.scheduleKind,
          input.cronExpr ?? null,
          input.runAt ?? null,
          resolvedScriptPath,
          resolvedPrompt,
          role,
          JSON.stringify(wikiPaths),
          input.cwd ?? null,
          timeoutSec,
          enabled ? 1 : 0,
          input.notifyOnError ? 1 : 0,
          input.wakeTier ?? "batched",
          input.delivery ?? null,
          nextRunAt,
          nowIso,
          nowIso,
        );

        notifyViewChanged();
        return findAutomation(id)!;
      };

      const updateAutomation = (
        idOrName: string,
        patch: {
          description?: string;
          scheduleKind?: AutomationScheduleKind;
          cronExpr?: string;
          runAt?: string;
          script?: string;
          scriptPath?: string;
          enabled?: boolean;
          timeoutSec?: number;
          notifyOnError?: boolean;
          wakeTier?: WakeTier;
          delivery?: AutomationDelivery;
        },
      ): AutomationRecord => {
        const cur = findAutomation(idOrName);
        if (!cur) throw new Error(`Automation not found: ${idOrName}`);

        const nextKind = patch.scheduleKind ?? cur.scheduleKind;
        const nextCron = patch.cronExpr !== undefined ? patch.cronExpr : cur.cronExpr;
        const nextRunAtInput = patch.runAt !== undefined ? patch.runAt : cur.runAt;
        const nextEnabled = patch.enabled !== undefined ? patch.enabled : cur.enabled;
        const nextTimeout =
          patch.timeoutSec !== undefined
            ? Math.max(1, Math.min(3600, Math.floor(patch.timeoutSec)))
            : cur.timeoutSec;
        const nextNotify =
          patch.notifyOnError !== undefined ? patch.notifyOnError : cur.notifyOnError;

        let nextScriptPath = cur.scriptPath;
        if (typeof patch.script === "string" && patch.script.trim().length > 0) {
          const content = patch.script.startsWith("#!")
            ? patch.script
            : `#!/usr/bin/env bash\nset -euo pipefail\n${patch.script}`;
          const ext = inferScriptExtension(content);
          nextScriptPath = path.join(scriptsDir, `${cur.name}${ext}`);
          if (cur.scriptPath !== nextScriptPath && cur.scriptPath.startsWith(scriptsDir)) {
            try {
              fs.rmSync(cur.scriptPath, { force: true });
            } catch {
              // ignore
            }
          }
          fs.writeFileSync(nextScriptPath, content.endsWith("\n") ? content : `${content}\n`, {
            encoding: "utf8",
            mode: 0o700,
          });
        } else if (typeof patch.scriptPath === "string" && patch.scriptPath.trim().length > 0) {
          nextScriptPath = path.resolve(patch.scriptPath.trim());
          if (!fs.existsSync(nextScriptPath)) {
            throw new Error(`Script file does not exist: ${nextScriptPath}`);
          }
        }

        const nextScheduled = computeNextRunAt(nextKind, nextEnabled, nextCron, nextRunAtInput);
        const nowIso = new Date().toISOString();

        db.prepare(
          `UPDATE automations
           SET description = ?, schedule_kind = ?, cron_expr = ?, run_at = ?, script_path = ?,
               timeout_sec = ?, enabled = ?, notify_on_error = ?, wake_tier = ?, delivery = ?, next_run_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          patch.description ?? cur.description,
          nextKind,
          nextCron ?? null,
          nextRunAtInput ?? null,
          nextScriptPath,
          nextTimeout,
          nextEnabled ? 1 : 0,
          nextNotify ? 1 : 0,
          patch.wakeTier ?? cur.wakeTier,
          patch.delivery !== undefined ? patch.delivery : (cur.delivery ?? null),
          nextScheduled,
          nowIso,
          cur.id,
        );

        notifyViewChanged();
        return findAutomation(cur.id)!;
      };

      const deleteAutomation = (idOrName: string): AutomationRecord => {
        const cur = findAutomation(idOrName);
        if (!cur) throw new Error(`Automation not found: ${idOrName}`);
        for (const [threadId, entry] of pending) {
          if (entry.autoId !== cur.id) continue;
          clearTimeout(entry.timer);
          pending.delete(threadId);
          owned.delete(threadId);
          runningIds.delete(cur.id);
        }
        const liveProc = activeProcsByAutoId.get(cur.id);
        if (liveProc) {
          killProcessTree(liveProc, "SIGTERM");
        }
        db.prepare("DELETE FROM automations WHERE id = ?").run(cur.id);
        snippetCache.delete(cur.scriptPath);
        // Clean up managed inline script if stored inside our extension directory.
        if (cur.scriptPath.startsWith(scriptsDir)) {
          try {
            fs.rmSync(cur.scriptPath, { force: true });
          } catch {
            // ignore
          }
        }
        notifyViewChanged();
        return cur;
      };

      const finishRun = (
        auto: AutomationRecord,
        runId: string,
        trigger: AutomationRunRecord["trigger"],
        startedIso: string,
        status: AutomationRunStatus,
        exitCode: number | null,
        stdout: string,
        stderr: string,
        options?: { readonly forceAlert?: boolean },
      ): AutomationRunRecord => {
        runningIds.delete(auto.id);
        const endedAt = new Date();
        const endedIso = endedAt.toISOString();
        const durationMs = endedAt.getTime() - Date.parse(startedIso);
        const syntheticRun: AutomationRunRecord = {
          id: runId,
          automationId: auto.id,
          trigger,
          status,
          stdout,
          stderr,
          startedAt: startedIso,
          endedAt: endedIso,
          durationMs,
          ...(exitCode !== null ? { exitCode } : {}),
        };

        if (closed) {
          return syntheticRun;
        }

        const outputPreview = (stderr || stdout).replace(/\s+/g, " ").trim().slice(0, 120);
        try {
          const updated = db
            .prepare(
              `UPDATE automation_runs
             SET status = ?, exit_code = ?, stdout = ?, stderr = ?, output_preview = ?, ended_at = ?, duration_ms = ?
             WHERE id = ? AND status = 'running'`,
            )
            .run(status, exitCode, stdout, stderr, outputPreview, endedIso, durationMs, runId);
          if (!updated.changes) return syntheticRun;

          // Enforce bounded run retention per automation so SQLite never grows unbounded.
          db.prepare(
            `DELETE FROM automation_runs
             WHERE automation_id = ?
               AND id NOT IN (
                 SELECT id FROM automation_runs
                 WHERE automation_id = ?
                 ORDER BY started_at DESC
                 LIMIT ?
               )`,
          ).run(auto.id, auto.id, maxRunsPerAutomation);
        } catch {
          // Automation may have been cascade-deleted or daemon shutting down mid-run.
          return syntheticRun;
        }

        if (
          (status === "failed" || status === "timed_out") &&
          (auto.notifyOnError || options?.forceAlert)
        ) {
          const errPreview = redactOperationalText(
            (stderr || stdout || `exit ${String(exitCode)}`).trim(),
            300,
          );
          dispatchOperationalAlert(api.runtime, {
            key: `automation:${auto.id}:${status}`,
            source: "automation",
            threadId: "main",
            severity: "urgent",
            maxAttempts: 2,
            title: `Automation '${auto.name}' ${status}`,
            detail: `Automation '${auto.name}' (${auto.id}) ${status} after ${durationMs}ms: ${errPreview}`,
            inspectHint: `Inspect recent runs for automation '${auto.name}' (${auto.id}), diagnose the failure or timeout, fix or pause it if needed.`,
            humanTitle:
              status === "timed_out"
                ? `Scheduled job timed out: ${auto.name}`
                : `Scheduled job failed: ${auto.name}`,
            humanBody:
              status === "timed_out"
                ? `The "${auto.name}" automation ran past its time limit and was stopped. Open Automations to review the last run and adjust its timeout or schedule.`
                : `The "${auto.name}" automation failed and could not be recovered automatically. Open Automations to review the last run, fix it, or pause it.`,
            metadata: { automationId: auto.id, runId, status, durationMs },
          });
        }

        notifyViewChanged();
        const finished = db
          .prepare("SELECT * FROM automation_runs WHERE id = ?")
          .get(runId) as unknown as RawRunRow | undefined;
        return finished ? hydrateRun(finished) : syntheticRun;
      };

      // Persist the fork link before observing completion. A fast worker may
      // already have landed by the time forkThread returns.
      const pending = new Map<
        ThreadId,
        {
          autoId: string;
          timer: NodeJS.Timeout;
          observe: (thread: ThreadRecord) => void;
        }
      >();

      const handlingFeedThreads = new Set<ThreadId>();

      const resolveThreadInboxItems = (threadId: ThreadId): void => {
        const ledger = api.runtime.store?.ledger;
        if (
          !ledger ||
          typeof ledger.listInboxItems !== "function" ||
          typeof ledger.setInboxStatus !== "function"
        ) {
          return;
        }
        try {
          const rows = ledger.listInboxItems({
            ownerId: "main",
            statuses: ["queued", "presented", "snoozed"],
          });
          let changed = false;
          for (const item of rows) {
            if (item.sourceKind === "thread" && item.sourceId === threadId) {
              ledger.setInboxStatus(item.id, "resolved");
              changed = true;
            }
          }
          if (changed && typeof api.runtime.inboxChanged === "function") {
            api.runtime.inboxChanged();
          }
        } catch (err) {
          console.warn(
            `[automations] inbox cleanup failed for ${threadId}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      };

      const watchAgent = (auto: AutomationRecord, row: RawRunRow, threadId: ThreadId): void => {
        runningIds.add(auto.id);
        owned.add(threadId);
        const mainCaller = {
          ownerId: "main" as const,
          role: "supervisor" as const,
          ownedWikiScopes: ["/"],
        };
        const finish = (
          status: AutomationRunStatus,
          message: string,
          opts?: { readonly forceAlert?: boolean },
        ): void => {
          const entry = pending.get(threadId);
          if (!entry) return;
          clearTimeout(entry.timer);
          pending.delete(threadId);
          handlingFeedThreads.delete(threadId);
          if (status !== "timed_out") queueMicrotask(() => owned.delete(threadId));
          const ok = status === "succeeded";
          finishRun(
            auto,
            row.id,
            row.trigger,
            row.started_at,
            status,
            ok ? 0 : -1,
            ok ? message + "\n" + row.stdout : row.stdout,
            ok ? "" : message,
            opts,
          );
        };
        const handleFeedDelivery = async (thread: ThreadRecord): Promise<void> => {
          if (handlingFeedThreads.has(threadId) || closed) return;
          handlingFeedThreads.add(threadId);
          try {
            if (row.trigger === "schedule" && isScheduledPass(thread)) {
              resolveThreadInboxItems(threadId);
              finish("succeeded", "[PASS] Auto-landed");
              return;
            }
            const finalText = readFinalAssistantMessage(api.runtime, thread);
            const trimmed = finalText.trim();

            if (trimmed === "[PASS]") {
              if (thread.status !== "landed" && typeof api.runtime.landThread === "function") {
                await api.runtime.landThread(mainCaller, {
                  threadId,
                  summary: "[PASS]",
                  merge: "none",
                  verification: {
                    wikiPaths: thread.wikiPaths ?? ["/root.md"],
                    checks: [{ name: "scheduled-automation-pass", passed: true }],
                  },
                });
              }
              resolveThreadInboxItems(threadId);
              finish("succeeded", "[PASS] Auto-landed");
              return;
            }

            if (hasEscalationMarker(finalText)) {
              const sanitizedPreview = redactOperationalText(
                summarizeQuietUpdate(finalText, 240),
                240,
              );
              dispatchOperationalAlert(api.runtime, {
                key: `automation:${auto.id}:escalate`,
                source: "automation",
                threadId,
                severity: "urgent",
                maxAttempts: 1,
                title: `Automation '${auto.name}' flagged an escalation`,
                detail: sanitizedPreview,
                inspectHint: `Inspect automation '${auto.name}' (${auto.id}) run ${row.id} and thread ${threadId}. Handle it autonomously if safe, or ask the user in plain Simple English.`,
                humanTitle: `Automation needs attention: ${auto.name}`,
                humanBody: `The "${auto.name}" automation flagged an item for review. Open Automations to inspect the latest run and decide what to do next.`,
                metadata: { automationId: auto.id, runId: row.id, threadId },
              });
              finish("succeeded", "[ESCALATE] Sent to Main");
              return;
            }

            // Route routine automation output to a Project-scoped quiet update instead of Feed/Inbox.
            const preview = summarizeQuietUpdate(finalText || thread.landSummary || "", 400);
            const matchedTopic =
              topicsStoreFor(api.runtime)?.findTopicForThread(threadId) ??
              topicsStoreFor(api.runtime)?.listTopics({ includeClosed: false })[0];
            if (preview && matchedTopic && typeof api.runtime.appendQuietUpdate === "function") {
              api.runtime.appendQuietUpdate({
                topicId: matchedTopic.id,
                actor: `automation:${auto.name}`,
                text: `[${auto.name}] ${preview}`,
              });
            }

            if (thread.status !== "landed" && typeof api.runtime.landThread === "function") {
              await api.runtime.landThread(mainCaller, {
                threadId,
                summary: "Auto-landed as quiet update",
                merge: "none",
                verification: {
                  wikiPaths: thread.wikiPaths ?? ["/root.md"],
                  checks: [{ name: "automation-quiet-delivery", passed: true }],
                },
              });
            }
            resolveThreadInboxItems(threadId);
            finish("succeeded", "Auto-landed as quiet update");
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            handlingFeedThreads.delete(threadId);
            finish("failed", `Quiet delivery failed for ${threadId}: ${msg}`, { forceAlert: true });
          }
        };
        const observe = (thread: ThreadRecord): void => {
          if (thread.status === "landed" || thread.status === "ready_to_land") {
            if (auto.delivery === "chat") {
              void handleFeedDelivery(thread);
              return;
            }
            const pass = row.trigger === "schedule" && isScheduledPass(thread);
            finish("succeeded", pass ? "[PASS] Auto-landed" : `Worker ${thread.status}`);
          } else if (["failed", "interrupted", "discarded"].includes(thread.status)) {
            finish("failed", `Worker ${threadId} ${thread.status}`);
          }
        };
        const remaining = Date.parse(row.started_at) + auto.timeoutSec * 1000 - Date.now();
        const timer = setTimeout(
          () => {
            finish("timed_out", `Worker ${threadId} timed out after ${auto.timeoutSec}s`);
            void api.runtime
              .interruptOwner(threadId, "automation_timeout")
              .catch(() => {})
              .finally(() => owned.delete(threadId));
          },
          Math.max(0, remaining),
        );
        pending.set(threadId, { autoId: auto.id, timer: timer.unref(), observe });
        const current = api.runtime.store.ledger.getThread(threadId);
        if (current) observe(current);
        else {
          const error = `Missing worker ${threadId}`;
          finish("failed", error, { forceAlert: true });
        }
      };

      api.onEvent((event) => {
        if (event.type === "thread_updated") pending.get(event.thread.id)?.observe(event.thread);
      });

      const executeAutomation = async (
        auto: AutomationRecord,
        trigger: "schedule" | "manual",
      ): Promise<AutomationRunRecord> => {
        if (closed) {
          throw new Error("Automations extension is stopped");
        }
        if (runningIds.has(auto.id)) {
          const mode = auto.singletonMode ?? "skip";
          if (mode === "cancel") {
            const liveProc = activeProcsByAutoId.get(auto.id);
            if (liveProc) killProcessTree(liveProc, "SIGTERM");
            runningIds.delete(auto.id);
          } else if (mode === "queue") {
            queuedSingletonIds.add(auto.id);
            throw new Error(`Automation '${auto.name}' queued behind active run`);
          } else {
            throw new Error(`Automation '${auto.name}' is already running`);
          }
        }

        runningIds.add(auto.id);
        const runId = `run_${crypto.randomBytes(8).toString("hex")}`;
        const startedAt = new Date();
        const startedIso = startedAt.toISOString();

        // Advance schedule immediately so a long run does not re-trigger on the next tick.
        const nextAfterStart =
          auto.scheduleKind === "cron"
            ? computeNextRunAt("cron", auto.enabled, auto.cronExpr, undefined, startedAt)
            : null;
        const stillEnabled =
          auto.scheduleKind === "once" && trigger === "schedule" ? 0 : auto.enabled ? 1 : 0;

        db.prepare(
          "UPDATE automations SET last_run_at = ?, next_run_at = ?, enabled = ?, updated_at = ? WHERE id = ?",
        ).run(startedIso, stillEnabled ? nextAfterStart : null, stillEnabled, startedIso, auto.id);

        db.prepare(
          `INSERT INTO automation_runs (id, automation_id, trigger, status, started_at)
           VALUES (?, ?, ?, 'running', ?)`,
        ).run(runId, auto.id, trigger, startedIso);

        notifyViewChanged();

        let mcpToken: string | undefined;
        let stdout = "";
        let stderr = "";
        let status: AutomationRunStatus = "succeeded";
        let exitCode: number | null = null;
        let timedOut = false;

        let forceFailureAlert = false;
        try {
          if (auto.mode === "agent") {
            const prompt = (auto.prompt ?? "").trim();
            if (!prompt) throw new Error(`Agent automation '${auto.name}' has no prompt`);
            const published = Promise.withResolvers<ThreadRecord>();
            const startup = api.runtime.forkThread(
              { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
              {
                title: `Automation: ${auto.name}`,
                goal: auto.description || `Scheduled agent run for ${auto.name}`,
                role: auto.role,
                origin: "automation",
                automationTrigger: trigger,
                onAutomationCreated(thread) {
                  if (!closed) owned.add(thread.id);
                  published.resolve(thread);
                },
                wakeTier:
                  auto.delivery === "chat" && trigger === "schedule" && auto.wakeTier !== "urgent"
                    ? "silent"
                    : trigger === "manual"
                      ? "urgent"
                      : auto.wakeTier,
                prompt,
                wikiPaths: auto.wikiPaths,
                ...(auto.cwd ? { cwd: auto.cwd } : {}),
              },
            );
            const forked = await Promise.race([published.promise, startup]);
            stdout = `Spawned worker ${forked.id} (${forked.role})\n`;
            if (!closed) {
              const row = db
                .prepare(
                  "UPDATE automation_runs SET thread_id = ?, stdout = ? WHERE id = ? RETURNING *",
                )
                .get(forked.id, stdout, runId) as unknown as RawRunRow | undefined;
              if (row) {
                watchAgent(auto, row, forked.id);
                // Manual callers receive the existing immediate launch receipt.
                // The durable run stays open until the agent actually finishes.
                if (trigger === "manual" && pending.has(forked.id)) {
                  return { ...hydrateRun(row), status: "succeeded", exitCode: 0 };
                }
                return hydrateRun(
                  db
                    .prepare("SELECT * FROM automation_runs WHERE id = ?")
                    .get(runId) as unknown as RawRunRow,
                );
              }
            }
            owned.delete(forked.id);
            exitCode = 0;
          } else {
            // Mint an ephemeral capability-scoped MCP bearer token for this exact script execution.
            const ownedScopes =
              auto.role !== "supervisor"
                ? []
                : auto.wikiPaths.includes("/root.md")
                  ? ["/"]
                  : deriveOwnedWikiScopes(`thr_auto_${auto.id}` as ThreadId, auto.wikiPaths);
            mcpToken = api.issueEphemeralToken({
              ownerId: "main",
              role: auto.role,
              ownedWikiScopes: ownedScopes,
              automated: true,
            });
            const rawPath = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
            const extraBins = [
              path.dirname(process.execPath),
              path.join(os.homedir(), ".local", "bin"),
            ];
            const pathEntries = [...new Set([...extraBins, ...rawPath.split(path.delimiter)])];

            const socketPath = api.getSocketPath();
            const env: NodeJS.ProcessEnv = {
              ...process.env,
              PATH: pathEntries.join(path.delimiter),
              PITCHFORK_MCP_URL: api.getMcpUrl(),
              PITCHFORK_MCP_TOKEN: mcpToken,
              PITCHFORK_AUTOMATION_ID: auto.id,
              PITCHFORK_AUTOMATION_NAME: auto.name,
              PITCHFORK_RUN_ID: runId,
              PITCHFORK_STATE_FILE: path.join(stateDir, `${auto.name}.json`),
              ...(socketPath ? { PITCHFORK_SOCKET: socketPath } : {}),
            };

            const useDirect = isExecutableFile(auto.scriptPath);
            const cmd = useDirect ? auto.scriptPath : "/bin/sh";
            const cmdArgs = useDirect ? [] : [auto.scriptPath];

            await new Promise<void>((resolve) => {
              let settled = false;
              let killTimer: ReturnType<typeof setTimeout> | null = null;
              let hardCloseTimer: ReturnType<typeof setTimeout> | null = null;

              const child = spawn(cmd, cmdArgs, {
                cwd: auto.cwd ?? os.homedir(),
                env,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "pipe"],
              });
              activeProcsByAutoId.set(auto.id, child);

              const settle = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (killTimer) clearTimeout(killTimer);
                if (hardCloseTimer) clearTimeout(hardCloseTimer);
                if (activeProcsByAutoId.get(auto.id) === child) {
                  activeProcsByAutoId.delete(auto.id);
                }
                resolve();
              };

              const timer = setTimeout(() => {
                timedOut = true;
                killProcessTree(child, "SIGTERM");
                killTimer = setTimeout(() => {
                  killProcessTree(child, "SIGKILL");
                  // Guard against an uncooperative grandchild holding pipe FDs open past SIGKILL.
                  hardCloseTimer = setTimeout(() => {
                    try {
                      child.stdout?.destroy();
                      child.stderr?.destroy();
                    } catch {
                      // ignore
                    }
                    exitCode = -1;
                    status = "timed_out";
                    settle();
                  }, 500);
                  hardCloseTimer.unref();
                }, 1500);
                killTimer.unref();
              }, auto.timeoutSec * 1000);
              timer.unref();

              child.stdout?.on("data", (chunk: Buffer) => {
                if (stdout.length < MAX_CAPTURED_OUTPUT_CHARS) {
                  stdout = (stdout + chunk.toString("utf8")).slice(0, MAX_CAPTURED_OUTPUT_CHARS);
                }
              });
              child.stderr?.on("data", (chunk: Buffer) => {
                if (stderr.length < MAX_CAPTURED_OUTPUT_CHARS) {
                  stderr = (stderr + chunk.toString("utf8")).slice(0, MAX_CAPTURED_OUTPUT_CHARS);
                }
              });
              child.on("error", (err) => {
                stderr = `${stderr}\n${err.message}`.trim().slice(0, MAX_CAPTURED_OUTPUT_CHARS);
                status = "failed";
                exitCode = -1;
                settle();
              });
              child.on("close", (code) => {
                exitCode = code ?? -1;
                status = timedOut
                  ? "timed_out"
                  : exitCode === 0
                    ? isSilentTickOutput(stdout, stderr)
                      ? "skipped"
                      : "succeeded"
                    : "failed";
                settle();
              });
            });
          }
        } catch (err) {
          stderr = `${stderr}\n${err instanceof Error ? err.message : String(err)}`
            .trim()
            .slice(0, MAX_CAPTURED_OUTPUT_CHARS);
          status = "failed";
          exitCode = -1;
          if (auto.mode === "agent") {
            forceFailureAlert = true;
          }
        } finally {
          // Immediately revoke the ephemeral MCP token once the script finishes.
          if (mcpToken) api.revokeToken(mcpToken);
        }

        return finishRun(auto, runId, trigger, startedIso, status, exitCode, stdout, stderr, {
          forceAlert: forceFailureAlert,
        });
      };

      // -----------------------------------------------------------------------
      // 1. Background Cron / One-Shot Scheduler Service
      // -----------------------------------------------------------------------
      api.registerService({
        start() {
          closed = false;
          if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
          }
          const interrupted = db
            .prepare("SELECT * FROM automation_runs WHERE status = 'running'")
            .all() as unknown as RawRunRow[];
          for (const row of interrupted) {
            const auto = findAutomation(row.automation_id);
            if (!auto) continue;
            if (row.thread_id) watchAgent(auto, row, row.thread_id);
            else {
              finishRun(
                auto,
                row.id,
                row.trigger,
                row.started_at,
                "failed",
                null,
                row.stdout,
                row.stderr + "\n[daemon restarted before fork publication]",
                { forceAlert: auto.mode === "agent" },
              );
            }
          }
          tickTimer = setInterval(() => {
            if (closed) return;
            const availableSlots = maxConcurrent - runningIds.size;
            if (availableSlots <= 0) return;
            const nowIso = new Date().toISOString();
            const due = db
              .prepare(
                `SELECT * FROM automations
                 WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
                 ORDER BY next_run_at ASC
                 LIMIT ?`,
              )
              .all(nowIso, availableSlots + runningIds.size) as unknown as RawAutomationRow[];
            let launched = 0;
            for (const row of due) {
              if (launched >= availableSlots) break;
              const auto = hydrateAutomation(row);
              if (runningIds.has(auto.id)) {
                const mode = auto.singletonMode ?? "skip";
                if (mode === "queue") {
                  queuedSingletonIds.add(auto.id);
                } else if (mode === "cancel") {
                  const liveProc = activeProcsByAutoId.get(auto.id);
                  if (liveProc) killProcessTree(liveProc, "SIGTERM");
                  runningIds.delete(auto.id);
                } else {
                  continue;
                }
                if (runningIds.has(auto.id)) continue;
              }
              launched++;
              void executeAutomation(auto, "schedule").catch((err) => {
                console.error(`[automations] Scheduled run failed for '${auto.name}':`, err);
              });
            }
          }, tickIntervalMs);
          tickTimer.unref();
        },
        stop() {
          closed = true;
          if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
          }
          for (const proc of activeProcsByAutoId.values()) {
            killProcessTree(proc, "SIGTERM");
          }
          for (const entry of pending.values()) clearTimeout(entry.timer);
          pending.clear();
          handlingFeedThreads.clear();
          owned.clear();
          activeProcsByAutoId.clear();
          snippetCache.clear();
          cachedView = null;
        },
      });

      // -----------------------------------------------------------------------
      // 2. Supervisor MCP Tools (agents can author & operate script automations)
      // -----------------------------------------------------------------------
      api.registerTool(
        {
          name: "automation_create",
          description:
            "Create a script or agent automation (cron, once, or manual). Scripts receive PITCHFORK_MCP_URL, PITCHFORK_MCP_TOKEN, PITCHFORK_SOCKET, and PITCHFORK_STATE_FILE and can invoke `fk mcp call` to trigger agents.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["name", "schedule_kind"],
            properties: {
              name: { type: "string" },
              description: { type: "string" },
              mode: {
                type: "string",
                enum: ["script", "agent"],
                description:
                  "Default 'script'; use 'agent' to fork a scheduled agent prompt directly.",
              },
              schedule_kind: { type: "string", enum: ["cron", "once", "manual"] },
              cron_expr: { type: "string" },
              run_at: { type: "string" },
              script: { type: "string" },
              script_path: { type: "string" },
              prompt: { type: "string", description: "Prompt to send when mode='agent'." },
              role: { type: "string", enum: ["supervisor", "worker", "reviewer"] },
              wiki_paths: { type: "array", items: { type: "string" } },
              cwd: { type: "string" },
              timeout_sec: { type: "integer" },
              enabled: { type: "boolean" },
              wake_tier: {
                type: "string",
                enum: wakeTiers,
                description: "Scheduled agent wake tier (default batched). Manual runs are urgent.",
              },
              delivery: {
                type: "string",
                enum: deliveryModes,
                description:
                  "Delivery mode for completed runs: attention (default, legacy alias: inbox), chat (Project-scoped quiet update, legacy alias: feed), or silent.",
              },
              notify_on_error: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const scheduleKind = String(args["schedule_kind"] ?? "") as AutomationScheduleKind;
          const auto = createAutomation({
            name: String(args["name"] ?? ""),
            scheduleKind,
            ...(typeof args["mode"] === "string" ? { mode: args["mode"] as AutomationMode } : {}),
            ...(typeof args["description"] === "string"
              ? { description: args["description"] }
              : {}),
            ...(typeof args["cron_expr"] === "string" ? { cronExpr: args["cron_expr"] } : {}),
            ...(typeof args["run_at"] === "string" ? { runAt: args["run_at"] } : {}),
            ...(typeof args["script"] === "string" ? { script: args["script"] } : {}),
            ...(typeof args["script_path"] === "string" ? { scriptPath: args["script_path"] } : {}),
            ...(typeof args["prompt"] === "string" ? { prompt: args["prompt"] } : {}),
            ...(typeof args["role"] === "string" ? { role: args["role"] as ThreadRole } : {}),
            ...(Array.isArray(args["wiki_paths"])
              ? { wikiPaths: args["wiki_paths"].filter((s): s is string => typeof s === "string") }
              : {}),
            ...(typeof args["cwd"] === "string" ? { cwd: args["cwd"] } : {}),
            ...(args["wake_tier"] !== undefined
              ? { wakeTier: parseWakeTier(args["wake_tier"]) }
              : {}),
            ...(args["delivery"] !== undefined
              ? { delivery: parseDelivery(args["delivery"]) }
              : {}),
            ...(typeof args["timeout_sec"] === "number" ? { timeoutSec: args["timeout_sec"] } : {}),
            ...(typeof args["enabled"] === "boolean" ? { enabled: args["enabled"] } : {}),
            ...(typeof args["notify_on_error"] === "boolean"
              ? { notifyOnError: args["notify_on_error"] }
              : {}),
          });
          return { automation: auto };
        },
      );

      api.registerTool(
        {
          name: "automation_list",
          description: "List all configured automations and their schedules.",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => ({ automations: listAutomations() }),
      );

      api.registerTool(
        {
          name: "automation_get",
          description: "Read one automation's config, script contents, and recent runs.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
        (_claims, args) => {
          const auto = findAutomation(String(args["id"] ?? ""));
          if (!auto) throw new Error(`Automation not found: ${String(args["id"] ?? "")}`);
          const scriptContent = fs.existsSync(auto.scriptPath)
            ? fs.readFileSync(auto.scriptPath, "utf8")
            : "";
          return { automation: auto, scriptContent, recentRuns: listRuns(auto.id, 10) };
        },
      );

      api.registerTool(
        {
          name: "automation_update",
          description: "Enable/disable or modify an existing automation's schedule or script.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              description: { type: "string" },
              schedule_kind: { type: "string", enum: ["cron", "once", "manual"] },
              cron_expr: { type: "string" },
              run_at: { type: "string" },
              script: { type: "string" },
              script_path: { type: "string" },
              enabled: { type: "boolean" },
              timeout_sec: { type: "integer" },
              wake_tier: {
                type: "string",
                enum: wakeTiers,
                description: "Scheduled agent wake tier (default batched). Manual runs are urgent.",
              },
              delivery: {
                type: "string",
                enum: deliveryModes,
                description:
                  "Delivery mode for completed runs: attention (default, legacy alias: inbox), chat (Project-scoped quiet update, legacy alias: feed), or silent.",
              },
              notify_on_error: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const updated = updateAutomation(String(args["id"] ?? ""), {
            ...(typeof args["description"] === "string"
              ? { description: args["description"] }
              : {}),
            ...(typeof args["schedule_kind"] === "string"
              ? { scheduleKind: args["schedule_kind"] as AutomationScheduleKind }
              : {}),
            ...(typeof args["cron_expr"] === "string" ? { cronExpr: args["cron_expr"] } : {}),
            ...(typeof args["run_at"] === "string" ? { runAt: args["run_at"] } : {}),
            ...(typeof args["script"] === "string" ? { script: args["script"] } : {}),
            ...(typeof args["script_path"] === "string" ? { scriptPath: args["script_path"] } : {}),
            ...(typeof args["enabled"] === "boolean" ? { enabled: args["enabled"] } : {}),
            ...(args["wake_tier"] !== undefined
              ? { wakeTier: parseWakeTier(args["wake_tier"]) }
              : {}),
            ...(args["delivery"] !== undefined
              ? { delivery: parseDelivery(args["delivery"]) }
              : {}),
            ...(typeof args["timeout_sec"] === "number" ? { timeoutSec: args["timeout_sec"] } : {}),
            ...(typeof args["notify_on_error"] === "boolean"
              ? { notifyOnError: args["notify_on_error"] }
              : {}),
          });
          return { automation: updated };
        },
      );

      api.registerTool(
        {
          name: "automation_delete",
          description: "Delete an automation permanently.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
        (_claims, args) => ({ deleted: deleteAutomation(String(args["id"] ?? "")) }),
      );

      api.registerTool(
        {
          name: "automation_run",
          description:
            "Run immediately. Scripts wait for exit by default. Agents return a launch receipt.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              wait: { type: "boolean" },
            },
          },
        },
        async (_claims, args) => {
          const auto = findAutomation(String(args["id"] ?? ""));
          if (!auto) throw new Error(`Automation not found: ${String(args["id"] ?? "")}`);
          if (args["wait"] === false) {
            void executeAutomation(auto, "manual").catch((err) => {
              console.error(`[automations] Background run failed for '${auto.name}':`, err);
            });
            return { started: true, automationId: auto.id };
          }
          const run = await executeAutomation(auto, "manual");
          return { run };
        },
      );

      api.registerTool(
        {
          name: "automation_runs",
          description:
            "List recent execution runs (status, exit code, stdout, stderr, duration) for an automation.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              limit: { type: "integer" },
            },
          },
        },
        (_claims, args) => {
          const auto = findAutomation(String(args["id"] ?? ""));
          if (!auto) throw new Error(`Automation not found: ${String(args["id"] ?? "")}`);
          const limit = typeof args["limit"] === "number" ? args["limit"] : 15;
          return { automation: auto, runs: listRuns(auto.id, limit) };
        },
      );

      // -----------------------------------------------------------------------
      // 3. Client-Agnostic Declarative View + Actions (TUI, Desktop, Mobile)
      // -----------------------------------------------------------------------
      api.registerView(
        {
          id: "automations",
          title: "Automations",
          description: "Scheduled scripts and agent prompts",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const nowMs = Date.now();
          if (cachedView && nowMs - cachedView.builtAt < VIEW_CACHE_TTL_MS) {
            return cachedView.payload;
          }
          const all = listAutomations();
          const enabledCount = all.filter((a) => a.enabled).length;
          const items: ExtensionViewItem[] = all.map((a) => {
            const runs = listRecentRunsPreview(a.id);
            const last = runs[0];
            const isRunning = runningIds.has(a.id);
            const stateTag = isRunning ? "running" : a.enabled ? "enabled" : "paused";
            const lastSummary = last
              ? `last: ${last.status}${last.duration_ms !== null ? ` (${last.duration_ms}ms)` : ""}`
              : "never run";

            const scriptSnippet = a.mode === "agent" ? a.prompt : readScriptSnippet(a.scriptPath);

            const runLines =
              runs.length > 0
                ? runs
                    .map((r) => {
                      const out = r.output_preview.slice(0, 80);
                      return `- \`${r.started_at.slice(0, 19)}Z\` **${r.status}** (${r.duration_ms ?? 0}ms, ${r.trigger})${out ? ` — ${out}` : ""}`;
                    })
                    .join("\n")
                : "_No runs yet._";

            const detailMarkdown = [
              a.description ? `${a.description}\n` : "",
              `- **Schedule**: \`${formatScheduleLabel(a)}\` (${stateTag})`,
              `- **Next run**: ${a.nextRunAt ? `\`${a.nextRunAt.slice(0, 19)}Z\`` : "none"}`,
              `- **Role / Wiki**: \`${a.role}\` · ${a.wikiPaths.join(", ")}`,
              `- **Wake tier**: ${a.wakeTier}${a.delivery ? ` · **Delivery**: ${a.delivery}` : ""}`,
              a.mode === "agent" ? "- **Agent prompt**" : `- **Script**: \`${a.scriptPath}\``,
              "",
              a.mode === "agent" ? "```" : "```sh",
              scriptSnippet,
              "```",
              "",
              "### Recent runs",
              runLines,
            ]
              .filter((line) => line !== undefined)
              .join("\n");

            return {
              id: a.id,
              label: a.name,
              badge: `${stateTag} · ${a.wakeTier} · ${formatScheduleLabel(a)}`,
              description: lastSummary,
              detailMarkdown,
              actions: [
                {
                  id: "run_now",
                  label: "Run now",
                  key: "r",
                  style: "primary",
                  payload: { id: a.id },
                },
                {
                  id: "toggle",
                  label: a.enabled ? "Pause" : "Enable",
                  key: "t",
                  payload: { id: a.id },
                },
                {
                  id: "edit",
                  label: "Edit",
                  key: "e",
                  payload: { id: a.id },
                  fields: [
                    {
                      name: "description",
                      label: "Description",
                      kind: "text",
                      defaultValue: a.description,
                    },
                    {
                      name: "schedule_kind",
                      label: "Schedule kind",
                      kind: "select",
                      options: ["cron", "once", "manual"],
                      defaultValue: a.scheduleKind,
                    },
                    {
                      name: "cron_expr",
                      label: "Cron / ISO time",
                      kind: "text",
                      placeholder: "*/15 * * * *",
                      defaultValue: a.cronExpr ?? a.runAt ?? "",
                    },
                    ...(a.mode === "script"
                      ? [
                          {
                            name: "script",
                            label: "Script (blank keeps current)",
                            kind: "textarea" as const,
                            placeholder: "Leave blank to keep existing script",
                          },
                        ]
                      : []),
                    {
                      name: "wake_tier",
                      label: "Wake tier",
                      kind: "select",
                      options: wakeTiers,
                      defaultValue: a.wakeTier,
                    },
                    {
                      name: "timeout_sec",
                      label: "Timeout (sec)",
                      kind: "number",
                      defaultValue: a.timeoutSec,
                    },
                    {
                      name: "notify_on_error",
                      label: "Notify on error",
                      kind: "boolean",
                      defaultValue: a.notifyOnError,
                    },
                  ],
                },
                {
                  id: "delete",
                  label: "Delete",
                  key: "d",
                  style: "danger",
                  confirm: `Delete automation '${a.name}'?`,
                  payload: { id: a.id },
                },
              ],
            };
          });

          const payload: ExtensionViewPayload = {
            kind: "list_detail",
            title: "Automations",
            summary: `${enabledCount} enabled · ${all.length - enabledCount} paused · ${runningIds.size} running`,
            emptyMessage:
              "No automations yet. Press [n] to create one, or run: fk automations create <name> --cron '*/15 * * * *' --script '...'",
            items,
            globalActions: [
              {
                id: "create",
                label: "New",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "name",
                    label: "Name",
                    kind: "text",
                    required: true,
                    placeholder: "daily-triage",
                  },
                  {
                    name: "description",
                    label: "Description",
                    kind: "text",
                    placeholder: "Short purpose",
                  },
                  {
                    name: "schedule_kind",
                    label: "Schedule kind",
                    kind: "select",
                    options: ["cron", "once", "manual"],
                    defaultValue: "cron",
                  },
                  {
                    name: "cron_expr",
                    label: "Cron / ISO time",
                    kind: "text",
                    placeholder: "*/15 * * * * (or ISO for once)",
                    defaultValue: "*/15 * * * *",
                  },
                  {
                    name: "mode",
                    label: "Mode",
                    kind: "select",
                    options: ["script", "agent"],
                    defaultValue: "script",
                  },
                  {
                    name: "script",
                    label: "Script or agent prompt",
                    kind: "textarea",
                    required: true,
                    placeholder: 'fk mcp call wiki_tree "{}"',
                  },
                  {
                    name: "role",
                    label: "MCP Role",
                    kind: "select",
                    options: ["supervisor", "worker", "reviewer"],
                    defaultValue: "supervisor",
                  },
                  {
                    name: "wake_tier",
                    label: "Wake tier",
                    kind: "select",
                    options: wakeTiers,
                    defaultValue: "batched",
                  },
                  {
                    name: "timeout_sec",
                    label: "Timeout (sec)",
                    kind: "number",
                    defaultValue: 300,
                  },
                  {
                    name: "notify_on_error",
                    label: "Notify on error",
                    kind: "boolean",
                    defaultValue: false,
                  },
                ],
              },
            ],
          };
          cachedView = { builtAt: nowMs, payload };
          return payload;
        },
      );

      api.registerAction("create", (payload) => {
        const name = String(payload["name"] ?? "").trim();
        const scheduleKind = String(payload["schedule_kind"] ?? "cron") as AutomationScheduleKind;
        const rawSched = String(payload["cron_expr"] ?? "").trim();
        const script = String(payload["script"] ?? "");
        const role = String(payload["role"] ?? "supervisor") as ThreadRole;
        const created = createAutomation({
          name,
          description: String(payload["description"] ?? ""),
          scheduleKind,
          ...(scheduleKind === "cron" && rawSched ? { cronExpr: rawSched } : {}),
          ...(scheduleKind === "once" && rawSched ? { runAt: rawSched } : {}),
          ...(payload["mode"] === "agent"
            ? { mode: "agent", prompt: String(payload["prompt"] ?? script) }
            : { script }),
          role,
          ...(payload["wake_tier"] !== undefined
            ? { wakeTier: parseWakeTier(payload["wake_tier"]) }
            : {}),
          ...(payload["delivery"] !== undefined
            ? { delivery: parseDelivery(payload["delivery"]) }
            : {}),
          ...(typeof payload["timeout_sec"] === "number"
            ? { timeoutSec: payload["timeout_sec"] }
            : {}),
          notifyOnError: Boolean(payload["notify_on_error"]),
        });
        return {
          ok: true,
          message: `Created automation '${created.name}'.`,
          data: created,
          refresh: true,
        };
      });

      api.registerAction("edit", (payload) => {
        const id = String(payload["id"] ?? "");
        const scheduleKind =
          typeof payload["schedule_kind"] === "string"
            ? (payload["schedule_kind"] as AutomationScheduleKind)
            : undefined;
        const cronExpr =
          typeof payload["cron_expr"] === "string" ? payload["cron_expr"].trim() : undefined;
        const script = typeof payload["script"] === "string" ? payload["script"].trim() : "";
        const updated = updateAutomation(id, {
          ...(typeof payload["description"] === "string"
            ? { description: payload["description"] }
            : {}),
          ...(scheduleKind !== undefined ? { scheduleKind } : {}),
          ...(scheduleKind === "cron" && cronExpr ? { cronExpr } : {}),
          ...(scheduleKind === "once" && cronExpr ? { runAt: cronExpr } : {}),
          ...(script.length > 0 ? { script } : {}),
          ...(payload["wake_tier"] !== undefined
            ? { wakeTier: parseWakeTier(payload["wake_tier"]) }
            : {}),
          ...(payload["delivery"] !== undefined
            ? { delivery: parseDelivery(payload["delivery"]) }
            : {}),
          ...(typeof payload["timeout_sec"] === "number"
            ? { timeoutSec: payload["timeout_sec"] }
            : {}),
          ...(typeof payload["notify_on_error"] === "boolean"
            ? { notifyOnError: payload["notify_on_error"] }
            : {}),
        });
        return { ok: true, message: `Updated '${updated.name}'.`, data: updated, refresh: true };
      });

      api.registerAction("run_now", async (payload) => {
        const id = String(payload["id"] ?? "");
        const auto = findAutomation(id);
        if (!auto) return { ok: false, message: `Automation not found: ${id}` };
        if (runningIds.has(auto.id)) {
          return { ok: false, message: `'${auto.name}' is already running.`, refresh: false };
        }
        try {
          void executeAutomation(auto, "manual").catch((err) => {
            console.error(`[automations] Manual run failed for '${auto.name}':`, err);
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[automations] Failed to dispatch '${auto.name}':`, err);
          return { ok: false, message: `Failed to start '${auto.name}': ${msg}`, refresh: false };
        }
        return { ok: true, message: `Triggered '${auto.name}' in background.`, refresh: true };
      });

      api.registerAction("toggle", (payload) => {
        const id = String(payload["id"] ?? "");
        const auto = findAutomation(id);
        if (!auto) return { ok: false, message: `Automation not found: ${id}` };
        const updated = updateAutomation(auto.id, { enabled: !auto.enabled });
        return {
          ok: true,
          message: updated.enabled ? `Enabled '${updated.name}'.` : `Paused '${updated.name}'.`,
          refresh: true,
        };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "");
        const deleted = deleteAutomation(id);
        return { ok: true, message: `Deleted '${deleted.name}'.`, refresh: true };
      });

      // -----------------------------------------------------------------------
      // 4. CLI & Slash Command (`fk automations ...` and `/automations`)
      // -----------------------------------------------------------------------
      api.registerCommand(
        {
          name: "automations",
          description:
            "Manage automations (list | update | get | create | run | toggle | delete | runs | show)",
          usage:
            "automations [list | create <name> --cron <expr>|--once <iso>|--manual (--script <cmd>|--file <path>|--prompt <text>) [--wake-tier <tier>] | update <name> --wake-tier <tier> | get <name> | run <name> | toggle <name> | delete <name> | runs <name> | show <name>]",
        },
        async (args) => {
          const [sub, ...rest] = args;
          if (!sub || sub === "list") {
            const list = listAutomations();
            const lines =
              list.length === 0
                ? ["No automations configured."]
                : list.map(
                    (a) =>
                      `${a.enabled ? "●" : "○"} ${a.name}  [${formatScheduleLabel(a)}]  wake: ${a.wakeTier}  next: ${a.nextRunAt ?? "-"}  (${a.mode === "agent" ? "agent" : a.scriptPath})`,
                  );
            return {
              ok: true,
              output: lines.join("\n"),
              data: { automations: list },
              ...(!sub ? { openView: { extensionId: "automations", viewId: "automations" } } : {}),
            };
          }

          if (sub === "update") {
            const [target, flag, value] = rest;
            if (!target || flag !== "--wake-tier" || rest.length !== 3) {
              throw new Error(
                "Usage: fk automations update <name-or-id> --wake-tier silent|batched|urgent",
              );
            }
            const automation = updateAutomation(target, { wakeTier: parseWakeTier(value) });
            return {
              ok: true,
              output: `${automation.name} · wake: ${automation.wakeTier}`,
              data: { automation },
            };
          }

          if (sub === "create") {
            const name = rest[0];
            if (!name || name.startsWith("-")) {
              throw new Error(
                "Usage: fk automations create <name> --cron <expr>|--once <iso>|--manual (--script <cmd> | --file <path> | --prompt <text>) [--wake-tier <tier>]",
              );
            }
            let scheduleKind: AutomationScheduleKind = "manual";
            let cronExpr: string | undefined;
            let runAt: string | undefined;
            let script: string | undefined;
            let scriptPath: string | undefined;
            let description = "";
            let role: ThreadRole = "supervisor";
            let wakeTier: WakeTier = "batched";
            let delivery: AutomationDelivery | undefined;
            let prompt: string | undefined;
            let notifyOnError = false;
            const wikiPaths: string[] = [];

            for (let i = 1; i < rest.length; i++) {
              const tok = rest[i]!;
              if (tok === "--cron" && rest[i + 1]) {
                scheduleKind = "cron";
                cronExpr = rest[++i]!;
              } else if (tok === "--once" && rest[i + 1]) {
                scheduleKind = "once";
                runAt = rest[++i]!;
              } else if (tok === "--manual") {
                scheduleKind = "manual";
              } else if (tok === "--script" && rest[i + 1]) {
                script = rest[++i]!;
              } else if (tok === "--file" && rest[i + 1]) {
                scriptPath = rest[++i]!;
              } else if ((tok === "--desc" || tok === "--description") && rest[i + 1]) {
                description = rest[++i]!;
              } else if (tok === "--role" && rest[i + 1]) {
                role = rest[++i]! as ThreadRole;
              } else if (tok === "--wiki" && rest[i + 1]) {
                wikiPaths.push(rest[++i]!);
              } else if (tok === "--wake-tier") {
                wakeTier = parseWakeTier(rest[++i]);
              } else if (tok === "--delivery") {
                delivery = parseDelivery(rest[++i]);
              } else if (tok === "--prompt") {
                prompt = rest[++i] ?? "";
              } else if (tok === "--notify-on-error") {
                notifyOnError = true;
              }
            }

            if (prompt !== undefined && (script !== undefined || scriptPath !== undefined)) {
              throw new Error("Choose one of --prompt, --script or --file");
            }
            const created = createAutomation({
              name,
              description,
              scheduleKind,
              role,
              notifyOnError,
              wakeTier,
              ...(delivery !== undefined ? { delivery } : {}),
              ...(prompt !== undefined ? { mode: "agent", prompt } : {}),
              ...(wikiPaths.length > 0 ? { wikiPaths } : {}),
              ...(cronExpr !== undefined ? { cronExpr } : {}),
              ...(runAt !== undefined ? { runAt } : {}),
              ...(script !== undefined ? { script } : {}),
              ...(scriptPath !== undefined ? { scriptPath } : {}),
            });
            return {
              ok: true,
              output: `Created automation '${created.name}' (${created.id}) · schedule: ${formatScheduleLabel(created)} · wake: ${created.wakeTier} · ${created.scriptPath || "agent"}`,
              data: { automation: created },
            };
          }

          if (sub === "run") {
            const target = rest[0];
            if (!target) throw new Error("Usage: fk automations run <name-or-id>");
            const auto = findAutomation(target);
            if (!auto) throw new Error(`Automation not found: ${target}`);
            const run = await executeAutomation(auto, "manual");
            const outLines = [
              `Run ${run.id}: ${run.status} (exit ${run.exitCode ?? -1}, ${run.durationMs ?? 0}ms)`,
              ...(run.stdout.trim() ? ["--- stdout ---", run.stdout.trim()] : []),
              ...(run.stderr.trim() ? ["--- stderr ---", run.stderr.trim()] : []),
            ];
            return { ok: run.status === "succeeded", output: outLines.join("\n"), data: { run } };
          }

          if (sub === "toggle") {
            const target = rest[0];
            if (!target) throw new Error("Usage: fk automations toggle <name-or-id>");
            const auto = findAutomation(target);
            if (!auto) throw new Error(`Automation not found: ${target}`);
            const updated = updateAutomation(auto.id, { enabled: !auto.enabled });
            return {
              ok: true,
              output: `${updated.name}: ${updated.enabled ? "enabled" : "paused"} (next: ${updated.nextRunAt ?? "none"})`,
              data: { automation: updated },
            };
          }

          if (sub === "delete") {
            const target = rest[0];
            if (!target) throw new Error("Usage: fk automations delete <name-or-id>");
            const deleted = deleteAutomation(target);
            return { ok: true, output: `Deleted automation '${deleted.name}'.`, data: { deleted } };
          }

          if (sub === "runs") {
            const target = rest[0];
            if (!target) throw new Error("Usage: fk automations runs <name-or-id>");
            const auto = findAutomation(target);
            if (!auto) throw new Error(`Automation not found: ${target}`);
            const runs = listRuns(auto.id, 20);
            const lines =
              runs.length === 0
                ? [`No runs yet for '${auto.name}'.`]
                : runs.map(
                    (r) =>
                      `${r.startedAt}  ${r.status.padEnd(9)}  exit=${r.exitCode ?? "-"}  ${r.durationMs ?? 0}ms  (${r.trigger})${auto.mode === "agent" && r.trigger === "schedule" && r.stdout.startsWith("[PASS] Auto-landed") ? "  [PASS] Auto-landed" : ""}`,
                  );
            return { ok: true, output: lines.join("\n"), data: { automation: auto, runs } };
          }

          if (sub === "show" || sub === "get") {
            const target = rest[0];
            if (!target) throw new Error("Usage: fk automations show <name-or-id>");
            const auto = findAutomation(target);
            if (!auto) throw new Error(`Automation not found: ${target}`);
            const scriptContent = fs.existsSync(auto.scriptPath)
              ? fs.readFileSync(auto.scriptPath, "utf8")
              : "";
            return {
              ok: true,
              output: `${auto.name} (${auto.id})\nschedule: ${formatScheduleLabel(auto)}\nnext: ${auto.nextRunAt ?? "none"}\nwake: ${auto.wakeTier}\n${auto.mode === "agent" ? "prompt: " + auto.prompt : "script: " + auto.scriptPath}\n\n${scriptContent}`,
              data: { automation: auto, scriptContent, recentRuns: listRuns(auto.id, 5) },
            };
          }

          throw new Error(
            `Unknown automations action '${sub}'. Use: list | create | update | get | run | toggle | delete | runs | show`,
          );
        },
      );
    },
  };
}
