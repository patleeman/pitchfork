import crypto from "node:crypto";
import path from "node:path";
import type {
  BlobHash,
  ExtensionViewItem,
  ExtensionViewPayload,
  OwnerId,
  QueuedMessageItem,
  QueuedTriageAction,
  QueuedTriageDecision,
  RecentAutoForkRecord,
  ThreadId,
  ThreadRecord,
} from "@pitchfork/core";
import { isBlobHash, isThreadId } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import { topicsStoreFor } from "./topics.js";

export interface EnqueueMessageInput {
  readonly text: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly attachmentBlobs?: readonly BlobHash[];
  readonly replyToEntryId?: string;
  readonly quotedText?: string;
  readonly held?: boolean;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
}

export interface TasksStoreHandle {
  listTasks(filter?: {
    readonly state?: TaskState;
    readonly ownerId?: OwnerId | "global" | "any";
    readonly wikiPath?: string;
    readonly unclaimedOnly?: boolean;
    readonly includeDone?: boolean;
    readonly includeEphemeral?: boolean;
    readonly limit?: number;
  }): GlobalTaskRecord[];
  createQueuedTaskForLedgerSeq(input: {
    readonly ledgerSeq: number;
    readonly title: string;
    readonly notes?: string;
    readonly topicId?: string;
    readonly topicTitle?: string;
  }): GlobalTaskRecord;
  listQueuedMessages(ownerId: OwnerId): QueuedMessageItem[];
  listAllQueuedMessages(): Record<string, QueuedMessageItem[]>;
  hasUnheldQueuedMessages(ownerId: OwnerId): boolean;
  enqueueMessage(
    ownerId: OwnerId,
    input: EnqueueMessageInput,
  ): { readonly item: QueuedMessageItem; readonly items: QueuedMessageItem[] };
  editQueuedMessage(
    id: string,
    text: string,
  ): {
    readonly ownerId: OwnerId;
    readonly item: QueuedMessageItem;
    readonly items: QueuedMessageItem[];
  } | null;
  deleteQueuedMessage(id: string): {
    readonly ownerId: OwnerId;
    readonly ok: boolean;
    readonly items: QueuedMessageItem[];
  } | null;
  moveQueuedMessageUp(id: string): {
    readonly ownerId: OwnerId;
    readonly moved: boolean;
    readonly items: QueuedMessageItem[];
  } | null;
  sendQueuedMessageNow(id: string): Promise<{
    readonly ownerId: OwnerId;
    readonly dispatched: boolean;
    readonly steered?: boolean;
    readonly batchSize?: number;
    readonly items: QueuedMessageItem[];
  } | null>;
  reorderQueuedMessages(
    orderedIds: readonly string[],
    ownerId?: OwnerId,
  ): {
    readonly ownerId: OwnerId;
    readonly items: QueuedMessageItem[];
  };
  groupQueuedMessages(
    ids: readonly string[],
    groupId?: string,
  ): {
    readonly ownerId: OwnerId;
    readonly groupId: string;
    readonly items: QueuedMessageItem[];
  };
  ungroupQueuedMessages(input: { readonly id?: string; readonly groupId?: string }): {
    readonly ownerId: OwnerId;
    readonly items: QueuedMessageItem[];
  } | null;
  forkQueuedMessageNow(id: string): Promise<{
    readonly ownerId: OwnerId;
    readonly thread: ThreadRecord;
    readonly items: QueuedMessageItem[];
  } | null>;
  listRecentAutoForks(): RecentAutoForkRecord[];
}

const taskHandles = new WeakMap<PitchforkRuntime, TasksStoreHandle>();

export function tasksStoreFor(runtime: PitchforkRuntime): TasksStoreHandle | undefined {
  return taskHandles.get(runtime);
}

export type TaskState = "open" | "in_progress" | "needs_you" | "done";

export interface TaskMessageMeta {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly replyToEntryId?: string;
  readonly quotedText?: string;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
}

export interface GlobalTaskRecord {
  readonly id: string;
  readonly title: string;
  readonly notes: string;
  readonly state: TaskState;
  readonly priority: number;
  readonly ownerId: OwnerId | null;
  readonly claimedBy: OwnerId | null;
  readonly wikiPath: string | null;
  readonly parentTaskId: string | null;
  readonly dependsOn: readonly string[];
  readonly queueOrder: number | null;
  readonly held: boolean;
  readonly ephemeral: boolean;
  readonly ledgerSeq: number | null;
  readonly attachments: readonly BlobHash[];
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly replyToEntryId?: string;
  readonly quotedText?: string;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface OwnerQueueSettings {
  readonly ownerId: OwnerId;
  readonly autoAdvance: boolean;
  readonly autoPullGlobal: boolean;
  readonly pausedReason: string | null;
  readonly activeTaskId: string | null;
}

interface RawTaskRow {
  id: string;
  title: string;
  notes: string;
  state: TaskState;
  priority: number;
  owner_id: string | null;
  claimed_by: string | null;
  wiki_path: string | null;
  parent_task_id: string | null;
  depends_on_json: string;
  queue_order: number | null;
  held: number;
  ephemeral: number;
  ledger_seq?: number | null;
  attachments_json: string;
  meta_json?: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

interface RawQueueSettingsRow {
  owner_id: string;
  auto_advance: number;
  auto_pull_global: number;
  paused_reason: string | null;
  active_task_id: string | null;
}

function isQueuedTriageAction(raw: unknown): raw is QueuedTriageAction {
  return (
    raw === "sequence" ||
    raw === "auto_fork" ||
    raw === "would_fork" ||
    raw === "steer" ||
    raw === "none"
  );
}

function sanitizeTriageDecision(raw: unknown): QueuedTriageDecision | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (!isQueuedTriageAction(rec["action"])) return undefined;
  const decidedAt =
    typeof rec["decidedAt"] === "string" && rec["decidedAt"].trim().length > 0
      ? rec["decidedAt"].trim()
      : new Date().toISOString();
  const reason =
    typeof rec["reason"] === "string" && rec["reason"].trim().length > 0
      ? rec["reason"].trim().slice(0, 200)
      : undefined;
  const confidence =
    typeof rec["confidence"] === "number" && Number.isFinite(rec["confidence"])
      ? Math.max(0, Math.min(1, rec["confidence"]))
      : undefined;
  const topicId =
    typeof rec["topicId"] === "string" && rec["topicId"].trim().length > 0
      ? rec["topicId"].trim()
      : undefined;
  const topicTitle =
    typeof rec["topicTitle"] === "string" && rec["topicTitle"].trim().length > 0
      ? rec["topicTitle"].trim().slice(0, 120)
      : undefined;
  const forkedThreadId =
    typeof rec["forkedThreadId"] === "string" && rec["forkedThreadId"].trim().length > 0
      ? rec["forkedThreadId"].trim()
      : undefined;
  return {
    action: rec["action"],
    ...(reason !== undefined ? { reason } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(topicId !== undefined ? { topicId } : {}),
    ...(topicTitle !== undefined ? { topicTitle } : {}),
    ...(forkedThreadId !== undefined ? { forkedThreadId } : {}),
    decidedAt,
  };
}

function parseMetaJson(raw: string | null | undefined): TaskMessageMeta {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const triageDecision = sanitizeTriageDecision(rec["triageDecision"]);
    return {
      ...(typeof rec["provider"] === "string" && rec["provider"].trim().length > 0
        ? { provider: rec["provider"].trim() }
        : {}),
      ...(typeof rec["model"] === "string" ? { model: rec["model"] } : {}),
      ...(typeof rec["reasoningLevel"] === "string" && rec["reasoningLevel"].trim().length > 0
        ? { reasoningLevel: rec["reasoningLevel"].trim() }
        : {}),
      ...(typeof rec["replyToEntryId"] === "string" && rec["replyToEntryId"].trim().length > 0
        ? { replyToEntryId: rec["replyToEntryId"].trim() }
        : {}),
      ...(typeof rec["quotedText"] === "string" && rec["quotedText"].trim().length > 0
        ? { quotedText: rec["quotedText"].trim().slice(0, 500) }
        : {}),
      ...(typeof rec["groupId"] === "string" && rec["groupId"].trim().length > 0
        ? { groupId: rec["groupId"].trim().slice(0, 64) }
        : {}),
      ...(typeof rec["topicId"] === "string" && rec["topicId"].trim().length > 0
        ? { topicId: rec["topicId"].trim() }
        : {}),
      ...(triageDecision !== undefined ? { triageDecision } : {}),
    };
  } catch {
    return {};
  }
}

function extractTaskMeta(task: GlobalTaskRecord): TaskMessageMeta {
  return {
    ...(task.provider !== undefined ? { provider: task.provider } : {}),
    ...(task.model !== undefined ? { model: task.model } : {}),
    ...(task.reasoningLevel !== undefined ? { reasoningLevel: task.reasoningLevel } : {}),
    ...(task.replyToEntryId !== undefined ? { replyToEntryId: task.replyToEntryId } : {}),
    ...(task.quotedText !== undefined ? { quotedText: task.quotedText } : {}),
    ...(task.groupId !== undefined ? { groupId: task.groupId } : {}),
    ...(task.topicId !== undefined ? { topicId: task.topicId } : {}),
    ...(task.triageDecision !== undefined ? { triageDecision: task.triageDecision } : {}),
  };
}

function hydrateTask(r: RawTaskRow): GlobalTaskRecord {
  const meta = parseMetaJson(r.meta_json);
  return {
    id: r.id,
    title: r.title,
    notes: r.notes,
    state: r.state,
    priority: r.priority,
    ownerId: r.owner_id ? (r.owner_id as OwnerId) : null,
    claimedBy: r.claimed_by ? (r.claimed_by as OwnerId) : null,
    wikiPath: r.wiki_path,
    parentTaskId: r.parent_task_id,
    dependsOn: JSON.parse(r.depends_on_json) as string[],
    queueOrder: r.queue_order,
    held: r.held === 1,
    ephemeral: r.ephemeral === 1,
    ledgerSeq: typeof r.ledger_seq === "number" ? r.ledger_seq : null,
    attachments: (JSON.parse(r.attachments_json) as string[]).filter((b): b is BlobHash =>
      isBlobHash(b),
    ),
    ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    ...(meta.reasoningLevel !== undefined ? { reasoningLevel: meta.reasoningLevel } : {}),
    ...(meta.replyToEntryId !== undefined ? { replyToEntryId: meta.replyToEntryId } : {}),
    ...(meta.quotedText !== undefined ? { quotedText: meta.quotedText } : {}),
    ...(meta.groupId !== undefined ? { groupId: meta.groupId } : {}),
    ...(meta.topicId !== undefined ? { topicId: meta.topicId } : {}),
    ...(meta.triageDecision !== undefined ? { triageDecision: meta.triageDecision } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at,
  };
}

function toQueuedMessageItem(task: GlobalTaskRecord): QueuedMessageItem {
  return {
    id: task.id,
    text: task.ephemeral && task.notes ? `${task.title}\n\n${task.notes}` : task.title,
    createdAt: task.createdAt,
    ...(task.reasoningLevel !== undefined ? { reasoningLevel: task.reasoningLevel } : {}),
    ...(task.attachments.length > 0 ? { attachments: task.attachments } : {}),
    ...(task.replyToEntryId !== undefined ? { replyToEntryId: task.replyToEntryId } : {}),
    ...(task.quotedText !== undefined ? { quotedText: task.quotedText } : {}),
    ...(task.held ? { held: true } : {}),
    ...(task.groupId !== undefined ? { groupId: task.groupId } : {}),
    ...(task.topicId !== undefined ? { topicId: task.topicId } : {}),
    ...(task.triageDecision !== undefined ? { triageDecision: task.triageDecision } : {}),
  };
}

function parsePriority(raw: unknown, fallback = 100): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(1, Math.min(999, Math.floor(raw)));
  }
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "urgent" || lower === "p0") return 10;
    if (lower === "high" || lower === "p1") return 50;
    if (lower === "normal" || lower === "medium" || lower === "p2") return 100;
    if (lower === "low" || lower === "p3") return 200;
    const n = Number(lower);
    if (Number.isFinite(n)) return Math.max(1, Math.min(999, Math.floor(n)));
  }
  return fallback;
}

function formatPriorityLabel(p: number): string {
  if (p <= 20) return "urgent";
  if (p <= 60) return "high";
  if (p <= 120) return "normal";
  return "low";
}

function formatQueuedPrompt(task: GlobalTaskRecord): string {
  if (task.ephemeral) {
    return task.notes ? `${task.title}\n\n${task.notes}` : task.title;
  }
  const lines = [`[Task ${task.id} · ${formatPriorityLabel(task.priority)}]: ${task.title}`];
  if (task.wikiPath) lines.push(`Scope: ${task.wikiPath}`);
  if (task.notes.trim().length > 0) {
    lines.push("", task.notes.trim());
  }
  lines.push(
    "",
    `When finished, call \`tasks_update\` with \`task_id: "${task.id}"\` and \`state: "done"\` (or \`state: "needs_you"\` if you need user input).`,
  );
  return lines.join("\n");
}

/**
 * Built-in `tasks` extension:
 * Unified durable Global Task System + Per-Owner Input Queue:
 * - One SQLite `tasks` table stores both durable backlog tasks (global pool or owner-queued)
 *   and transient (`ephemeral = 1`) busy-thread input queue follow-ups.
 * - Supports priorities, `held` items, `depends_on` prerequisites, pause/resume auto-advance,
 *   and optional `auto_pull_global` on idle.
 * - Exposes atomic `tasks_pull` so `main` or any worker can claim the next ready task safely
 *   when available without double-claiming.
 * - Releases claimed tasks automatically if a worker thread is discarded.
 */
export function createTasksExtension(): PitchforkExtension {
  return {
    id: "tasks",
    name: "Global Tasks & Queue",
    version: "0.1.0",
    description:
      "Unified global task backlog, durable input queue with hold/reorder/auto-advance, and atomic agent task pulling.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("tasks");
      db.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id               TEXT PRIMARY KEY,
          title            TEXT NOT NULL,
          notes            TEXT NOT NULL DEFAULT '',
          state            TEXT NOT NULL CHECK (state IN ('open', 'in_progress', 'needs_you', 'done')) DEFAULT 'open',
          priority         INTEGER NOT NULL DEFAULT 100,
          owner_id         TEXT NULL,
          claimed_by       TEXT NULL,
          wiki_path        TEXT NULL,
          parent_task_id   TEXT NULL,
          depends_on_json  TEXT NOT NULL DEFAULT '[]',
          queue_order      INTEGER NULL,
          held             INTEGER NOT NULL DEFAULT 0,
          ephemeral        INTEGER NOT NULL DEFAULT 0,
          ledger_seq       INTEGER NULL,
          attachments_json TEXT NOT NULL DEFAULT '[]',
          meta_json        TEXT NOT NULL DEFAULT '{}',
          created_at       TEXT NOT NULL,
          updated_at       TEXT NOT NULL,
          closed_at        TEXT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_queue
          ON tasks(owner_id, state, held, queue_order, priority, created_at);
        CREATE INDEX IF NOT EXISTS idx_tasks_pool
          ON tasks(state, held, priority, created_at);

        CREATE TABLE IF NOT EXISTS queue_settings (
          owner_id         TEXT PRIMARY KEY,
          auto_advance     INTEGER NOT NULL DEFAULT 1,
          auto_pull_global INTEGER NOT NULL DEFAULT 0,
          paused_reason    TEXT NULL,
          active_task_id   TEXT NULL
        );
      `);

      const existingColumns = db.prepare("PRAGMA table_info(tasks)").all() as unknown as {
        name: string;
      }[];
      if (!existingColumns.some((col) => col.name === "meta_json")) {
        db.exec("ALTER TABLE tasks ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}'");
      }
      if (!existingColumns.some((col) => col.name === "ledger_seq")) {
        db.exec("ALTER TABLE tasks ADD COLUMN ledger_seq INTEGER NULL");
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_tasks_ledger_seq ON tasks(ledger_seq) WHERE ledger_seq IS NOT NULL",
      );

      const drainingOwners = new Set<OwnerId>();
      const preemptingOwners = new Set<OwnerId>();
      const activeBatchIdsByOwner = new Map<OwnerId, string[]>();
      const recentAutoForks: RecentAutoForkRecord[] = [];
      let stopped = false;
      let startupDrainTimer: ReturnType<typeof setTimeout> | null = null;
      const inFlightDispatches = new Set<Promise<void>>();
      const trackDispatch = (p: Promise<void>): Promise<void> => {
        inFlightDispatches.add(p);
        void p.finally(() => {
          inFlightDispatches.delete(p);
        });
        return p;
      };

      api.settings.define(
        [
          {
            key: "autoAdvance",
            label: "Auto-advance input queue",
            description:
              "Automatically run the next unheld queued item when Main or a Worker becomes idle.",
            type: "boolean",
            default: true,
          },
          {
            key: "autoPullGlobal",
            label: "Auto-pull global backlog",
            description:
              "Automatically pull the top ready task from the global backlog when Main is idle.",
            type: "boolean",
            default: false,
          },
        ],
        "Default queue auto-advance and global backlog pulling behavior stored in settings.json.",
      );

      api.settings.onChange(() => {
        api.emitUpdate("tasks");
        api.emitUpdate("queue");
      });

      const listOwnerQueue = (ownerId: OwnerId): GlobalTaskRecord[] => {
        if (stopped) return [];
        const rows = db
          .prepare(
            `SELECT * FROM tasks
             WHERE owner_id = ? AND state = 'open'
             ORDER BY COALESCE(queue_order, 999999999) ASC, priority ASC, created_at ASC`,
          )
          .all(ownerId) as unknown as RawTaskRow[];
        return rows.map(hydrateTask);
      };

      const listQueuedMessages = (ownerId: OwnerId): QueuedMessageItem[] => {
        if (stopped) return [];
        return listOwnerQueue(ownerId).map(toQueuedMessageItem);
      };

      const listAllQueuedMessages = (): Record<string, QueuedMessageItem[]> => {
        if (stopped) return {};
        const rows = db
          .prepare(
            `SELECT * FROM tasks
             WHERE owner_id IS NOT NULL AND state = 'open'
             ORDER BY COALESCE(queue_order, 999999999) ASC, priority ASC, created_at ASC`,
          )
          .all() as unknown as RawTaskRow[];
        const out: Record<string, QueuedMessageItem[]> = {};
        for (const raw of rows) {
          const task = hydrateTask(raw);
          if (!task.ownerId) continue;
          const list = out[task.ownerId] ?? [];
          list.push(toQueuedMessageItem(task));
          out[task.ownerId] = list;
        }
        return out;
      };

      const hasUnheldQueuedMessages = (ownerId: OwnerId): boolean => {
        if (stopped) return false;
        const row = db
          .prepare(
            "SELECT 1 AS hit FROM tasks WHERE owner_id = ? AND state = 'open' AND held = 0 LIMIT 1",
          )
          .get(ownerId) as { hit: number } | undefined;
        return row !== undefined;
      };

      let syncNeedsYouAttention = () => {};

      const emitChanged = (affectedOwners?: readonly (OwnerId | null | undefined)[]) => {
        if (stopped) return;
        syncNeedsYouAttention();
        api.emitUpdate("tasks");
        api.emitUpdate("queue");
        api.runtime.emitStatusBoardUpdated();
        const owners = new Set<OwnerId>();
        if (affectedOwners && affectedOwners.length > 0) {
          for (const o of affectedOwners) {
            if (o) owners.add(o);
          }
        }
        if (owners.size === 0) owners.add("main");
        for (const ownerId of owners) {
          api.runtime.emitQueueUpdated(ownerId, listQueuedMessages(ownerId));
        }
      };

      const getTask = (id: string): GlobalTaskRecord | null => {
        const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
          | RawTaskRow
          | undefined;
        return row ? hydrateTask(row) : null;
      };

      const getQueueSettings = (ownerId: OwnerId): OwnerQueueSettings => {
        if (stopped) {
          return {
            ownerId,
            autoAdvance: false,
            autoPullGlobal: false,
            pausedReason: "shutting down",
            activeTaskId: null,
          };
        }
        const defaults = api.settings.get<{ autoAdvance?: boolean; autoPullGlobal?: boolean }>();
        const row = db.prepare("SELECT * FROM queue_settings WHERE owner_id = ?").get(ownerId) as
          | RawQueueSettingsRow
          | undefined;
        if (!row) {
          return {
            ownerId,
            autoAdvance: defaults.autoAdvance !== false,
            autoPullGlobal: defaults.autoPullGlobal === true,
            pausedReason: null,
            activeTaskId: null,
          };
        }
        return {
          ownerId: row.owner_id as OwnerId,
          autoAdvance: row.auto_advance === 1,
          autoPullGlobal: row.auto_pull_global === 1,
          pausedReason: row.paused_reason,
          activeTaskId: row.active_task_id,
        };
      };

      const saveQueueSettings = (
        ownerId: OwnerId,
        patch: Partial<Omit<OwnerQueueSettings, "ownerId">>,
      ): OwnerQueueSettings => {
        const cur = getQueueSettings(ownerId);
        const next: OwnerQueueSettings = {
          ownerId,
          autoAdvance: patch.autoAdvance ?? cur.autoAdvance,
          autoPullGlobal: patch.autoPullGlobal ?? cur.autoPullGlobal,
          pausedReason: patch.pausedReason !== undefined ? patch.pausedReason : cur.pausedReason,
          activeTaskId: patch.activeTaskId !== undefined ? patch.activeTaskId : cur.activeTaskId,
        };
        db.prepare(
          `INSERT INTO queue_settings (owner_id, auto_advance, auto_pull_global, paused_reason, active_task_id)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(owner_id) DO UPDATE SET
             auto_advance = excluded.auto_advance,
             auto_pull_global = excluded.auto_pull_global,
             paused_reason = excluded.paused_reason,
             active_task_id = excluded.active_task_id`,
        ).run(
          ownerId,
          next.autoAdvance ? 1 : 0,
          next.autoPullGlobal ? 1 : 0,
          next.pausedReason,
          next.activeTaskId,
        );
        return next;
      };

      const nextQueueOrder = (ownerId: OwnerId): number => {
        const row = db
          .prepare(
            "SELECT COALESCE(MAX(queue_order), -1) + 1 AS next_ord FROM tasks WHERE owner_id = ? AND state = 'open'",
          )
          .get(ownerId) as { next_ord: number } | undefined;
        return row?.next_ord ?? 0;
      };

      const areDependenciesSatisfied = (task: GlobalTaskRecord): boolean => {
        if (task.dependsOn.length === 0) return true;
        for (const depId of task.dependsOn) {
          const dep = getTask(depId);
          if (!dep || dep.state !== "done") return false;
        }
        return true;
      };

      const listTasks = (filter?: {
        readonly state?: TaskState;
        readonly ownerId?: OwnerId | "global" | "any";
        readonly wikiPath?: string;
        readonly unclaimedOnly?: boolean;
        readonly includeDone?: boolean;
        readonly includeEphemeral?: boolean;
        readonly limit?: number;
      }): GlobalTaskRecord[] => {
        if (stopped) return [];
        const clauses: string[] = [];
        const params: (string | number)[] = [];

        if (!filter?.includeEphemeral) {
          clauses.push("(ephemeral = 0 OR state = 'open' OR state = 'in_progress')");
        }
        if (filter?.state) {
          clauses.push("state = ?");
          params.push(filter.state);
        } else if (filter?.includeDone === false) {
          clauses.push("state != 'done'");
        }
        if (filter?.ownerId === "global") {
          clauses.push("owner_id IS NULL");
        } else if (filter?.ownerId && filter.ownerId !== "any") {
          clauses.push("owner_id = ?");
          params.push(filter.ownerId);
        }
        if (filter?.wikiPath) {
          clauses.push("(wiki_path = ? OR wiki_path LIKE ?)");
          params.push(filter.wikiPath, `${filter.wikiPath.replace(/\/+$/, "")}/%`);
        }
        if (filter?.unclaimedOnly) {
          clauses.push("claimed_by IS NULL");
        }

        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
        const rows = db
          .prepare(
            `SELECT * FROM tasks ${where}
             ORDER BY
               CASE state WHEN 'in_progress' THEN 0 WHEN 'needs_you' THEN 1 WHEN 'open' THEN 2 ELSE 3 END ASC,
               held ASC,
               COALESCE(queue_order, 999999999) ASC,
               priority ASC,
               created_at ASC
             LIMIT ?`,
          )
          .all(...params, limit) as unknown as RawTaskRow[];
        return rows.map(hydrateTask);
      };

      const isOwnerBusy = (ownerId: OwnerId): boolean => {
        return api.runtime.listActiveTurns().some((t) => t.ownerId === ownerId);
      };

      const hasPendingOwnerInteraction = (ownerId: OwnerId): boolean => {
        return api.runtime.store.ledger.listApprovals("pending").some(
          (a) =>
            a.threadId === ownerId &&
            // Non-blocking ask_human notifications (e.g. automation failures) are
            // Inbox drips; they never hold an owner's queue.
            !(a.source === "ask_human" && a.request["blocking"] === false),
        );
      };

      /** Ephemeral (user chat) flag of the next unheld open task for an owner, if any. */
      const nextUnheldEphemeral = (ownerId: OwnerId): boolean => {
        const row = db
          .prepare(
            `SELECT ephemeral FROM tasks
             WHERE owner_id = ? AND state = 'open' AND held = 0
             ORDER BY
               COALESCE(queue_order, 999999999) ASC,
               priority ASC,
               created_at ASC
             LIMIT 1`,
          )
          .get(ownerId) as { ephemeral: number } | undefined;
        return row?.ephemeral === 1;
      };

      const createTask = (input: {
        readonly title: string;
        readonly notes?: string;
        readonly priority?: unknown;
        readonly ownerId?: OwnerId | null;
        readonly wikiPath?: string | null;
        readonly parentTaskId?: string | null;
        readonly dependsOn?: readonly string[];
        readonly held?: boolean;
        readonly ephemeral?: boolean;
        readonly ledgerSeq?: number | null;
        readonly attachments?: readonly BlobHash[];
        readonly queueOrder?: number | null;
        readonly meta?: TaskMessageMeta;
      }): GlobalTaskRecord => {
        const cleanTitle = input.title.trim();
        if (!cleanTitle) throw new Error("title is required");
        const id = `tsk_${crypto.randomBytes(6).toString("hex")}`;
        const ownerId = input.ownerId ?? null;
        const priority = parsePriority(input.priority, 100);
        const queueOrder =
          input.queueOrder !== undefined
            ? input.queueOrder
            : ownerId !== null
              ? nextQueueOrder(ownerId)
              : null;
        const dependsOn = (input.dependsOn ?? []).filter(
          (d) => typeof d === "string" && d.trim().length > 0,
        );
        const attachments = (input.attachments ?? []).filter((b): b is BlobHash => isBlobHash(b));
        const sanitizedTriage =
          input.meta?.triageDecision !== undefined
            ? sanitizeTriageDecision(input.meta.triageDecision)
            : undefined;
        const cleanMeta: TaskMessageMeta = input.meta
          ? {
              ...(input.meta.provider !== undefined ? { provider: input.meta.provider } : {}),
              ...(input.meta.model !== undefined ? { model: input.meta.model } : {}),
              ...(input.meta.reasoningLevel !== undefined
                ? { reasoningLevel: input.meta.reasoningLevel }
                : {}),
              ...(input.meta.replyToEntryId !== undefined
                ? { replyToEntryId: input.meta.replyToEntryId }
                : {}),
              ...(input.meta.quotedText !== undefined
                ? { quotedText: input.meta.quotedText.slice(0, 500) }
                : {}),
              ...(input.meta.groupId !== undefined && input.meta.groupId.trim().length > 0
                ? { groupId: input.meta.groupId.trim().slice(0, 64) }
                : {}),
              ...(input.meta.topicId !== undefined && input.meta.topicId.trim().length > 0
                ? { topicId: input.meta.topicId.trim() }
                : {}),
              ...(sanitizedTriage !== undefined ? { triageDecision: sanitizedTriage } : {}),
            }
          : {};
        const ledgerSeq =
          typeof input.ledgerSeq === "number" && Number.isSafeInteger(input.ledgerSeq)
            ? input.ledgerSeq
            : null;
        const now = new Date().toISOString();

        db.prepare(
          `INSERT INTO tasks (
             id, title, notes, state, priority, owner_id, claimed_by, wiki_path,
             parent_task_id, depends_on_json, queue_order, held, ephemeral, ledger_seq,
             attachments_json, meta_json, created_at, updated_at, closed_at
           ) VALUES (?, ?, ?, 'open', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          id,
          cleanTitle,
          (input.notes ?? "").trim(),
          priority,
          ownerId,
          input.wikiPath ?? null,
          input.parentTaskId ?? null,
          JSON.stringify(dependsOn),
          queueOrder,
          input.held ? 1 : 0,
          input.ephemeral ? 1 : 0,
          ledgerSeq,
          JSON.stringify(attachments),
          JSON.stringify(cleanMeta),
          now,
          now,
        );

        emitChanged(ownerId ? [ownerId] : undefined);
        return getTask(id)!;
      };

      const createQueuedTaskForLedgerSeq = (input: {
        readonly ledgerSeq: number;
        readonly title: string;
        readonly notes?: string;
        readonly topicId?: string;
        readonly topicTitle?: string;
      }): GlobalTaskRecord => {
        const existing = db
          .prepare("SELECT * FROM tasks WHERE ledger_seq = ? LIMIT 1")
          .get(input.ledgerSeq) as RawTaskRow | undefined;
        if (existing) return hydrateTask(existing);
        const marker = `[ledger_seq:${input.ledgerSeq}]`;
        const noteBody = input.notes?.trim() ? `${input.notes.trim()}\n\n${marker}` : marker;
        const cleanTopicId = input.topicId?.trim() || undefined;
        const cleanTopicTitle = input.topicTitle?.trim() || undefined;
        const meta: TaskMessageMeta | undefined = cleanTopicId
          ? {
              topicId: cleanTopicId,
              triageDecision: {
                action: "none",
                topicId: cleanTopicId,
                ...(cleanTopicTitle ? { topicTitle: cleanTopicTitle } : {}),
                reason: "Captured queued task",
                decidedAt: new Date().toISOString(),
              },
            }
          : undefined;
        return createTask({
          title: input.title.trim().slice(0, 140) || `Follow-up #${input.ledgerSeq}`,
          notes: noteBody,
          priority: "normal",
          ownerId: null,
          held: false,
          ephemeral: false,
          ledgerSeq: input.ledgerSeq,
          ...(meta ? { meta } : {}),
        });
      };

      const updateTask = (
        id: string,
        patch: {
          readonly title?: string;
          readonly notes?: string;
          readonly state?: TaskState;
          readonly priority?: unknown;
          readonly ownerId?: OwnerId | null;
          readonly claimedBy?: OwnerId | null;
          readonly wikiPath?: string | null;
          readonly dependsOn?: readonly string[];
          readonly queueOrder?: number | null;
          readonly held?: boolean;
          readonly release?: boolean;
          readonly skipDrain?: boolean;
        },
      ): GlobalTaskRecord => {
        const cur = getTask(id);
        if (!cur) throw new Error(`Task not found: ${id}`);

        const nextState: TaskState = patch.release ? "open" : (patch.state ?? cur.state);
        const nextOwner = patch.ownerId !== undefined ? patch.ownerId : cur.ownerId;
        const nextClaimed = patch.release
          ? null
          : patch.claimedBy !== undefined
            ? patch.claimedBy
            : nextState === "open"
              ? null
              : cur.claimedBy;
        const updatedQueueOrder =
          patch.queueOrder !== undefined
            ? patch.queueOrder
            : nextOwner !== cur.ownerId && nextOwner !== null && nextState === "open"
              ? nextQueueOrder(nextOwner)
              : cur.queueOrder;
        const now = new Date().toISOString();
        const closedAt = nextState === "done" ? (cur.closedAt ?? now) : null;

        db.prepare(
          `UPDATE tasks SET
             title = ?, notes = ?, state = ?, priority = ?, owner_id = ?, claimed_by = ?,
             wiki_path = ?, depends_on_json = ?, queue_order = ?, held = ?,
             updated_at = ?, closed_at = ?
           WHERE id = ?`,
        ).run(
          patch.title !== undefined ? patch.title.trim() || cur.title : cur.title,
          patch.notes !== undefined ? patch.notes.trim() : cur.notes,
          nextState,
          patch.priority !== undefined ? parsePriority(patch.priority, cur.priority) : cur.priority,
          nextOwner,
          nextClaimed,
          patch.wikiPath !== undefined ? patch.wikiPath : cur.wikiPath,
          patch.dependsOn !== undefined
            ? JSON.stringify(patch.dependsOn)
            : JSON.stringify(cur.dependsOn),
          updatedQueueOrder,
          patch.held !== undefined ? (patch.held ? 1 : 0) : cur.held ? 1 : 0,
          now,
          closedAt,
          id,
        );

        const updated = getTask(id)!;
        emitChanged([cur.ownerId, updated.ownerId]);

        if (
          !stopped &&
          cur.ephemeral &&
          cur.held &&
          patch.held === false &&
          updated.ownerId === "main" &&
          nextState === "open"
        ) {
          api.runtime.notifyMainHumanQueued();
        }

        // If a task completed, dependent tasks might now be unblocked; check main queue if idle.
        if (
          !patch.skipDrain &&
          (nextState === "done" || (patch.held === false && updated.ownerId))
        ) {
          const targetOwner = updated.ownerId ?? "main";
          void drainOwnerQueueIfIdle(targetOwner);
        }
        return updated;
      };

      const deleteTask = (id: string): boolean => {
        const existing = getTask(id);
        db.prepare("UPDATE tasks SET parent_task_id = NULL WHERE parent_task_id = ?").run(id);
        const info = db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
        emitChanged(existing?.ownerId ? [existing.ownerId] : undefined);
        return Number(info.changes ?? 0) > 0;
      };

      const mergeBatchMetadata = (tasks: readonly GlobalTaskRecord[]) => {
        const prompt = tasks.map(formatQueuedPrompt).join("\n\n");
        const seenBlobs = new Set<BlobHash>();
        const attachments: BlobHash[] = [];
        let provider: string | undefined;
        let model: string | undefined;
        let reasoningLevel: string | undefined;
        let replyToEntryId: string | undefined;
        let quotedText: string | undefined;
        let topicId: string | undefined;
        for (const t of tasks) {
          for (const blob of t.attachments) {
            if (!seenBlobs.has(blob)) {
              seenBlobs.add(blob);
              attachments.push(blob);
            }
          }
          if (provider === undefined && t.provider !== undefined) provider = t.provider;
          if (model === undefined && t.model !== undefined) model = t.model;
          if (reasoningLevel === undefined && t.reasoningLevel !== undefined) {
            reasoningLevel = t.reasoningLevel;
          }
          if (replyToEntryId === undefined && t.replyToEntryId !== undefined) {
            replyToEntryId = t.replyToEntryId;
          }
          if (quotedText === undefined && t.quotedText !== undefined) quotedText = t.quotedText;
          if (topicId === undefined) {
            const candidate = t.topicId ?? t.triageDecision?.topicId;
            if (candidate) topicId = candidate;
          }
        }
        return {
          prompt,
          attachments,
          provider,
          model,
          reasoningLevel,
          replyToEntryId,
          quotedText,
          topicId,
        };
      };

      const pullNextTaskBatch = (
        claimerId: OwnerId,
        opts?: {
          readonly taskId?: string;
          readonly wikiPath?: string;
          readonly includeGlobal?: boolean;
          readonly includeGroup?: boolean;
        },
      ): { readonly tasks: GlobalTaskRecord[]; readonly remainingReadyCount: number } => {
        const includeGlobal = opts?.includeGlobal !== false;
        const includeGroup = opts?.includeGroup !== false;
        let claimed: GlobalTaskRecord[] = [];
        let remaining = 0;

        db.exec("BEGIN IMMEDIATE");
        try {
          const candidates = (opts?.taskId
            ? db.prepare("SELECT * FROM tasks WHERE id = ? AND state = 'open'").all(opts.taskId)
            : db
                .prepare(
                  `SELECT * FROM tasks
                     WHERE state = 'open' AND held = 0
                       AND (owner_id = ? OR (? = 1 AND owner_id IS NULL))
                     ORDER BY
                       CASE WHEN owner_id = ? THEN 0 ELSE 1 END ASC,
                       COALESCE(queue_order, 999999999) ASC,
                       priority ASC,
                       created_at ASC`,
                )
                .all(claimerId, includeGlobal ? 1 : 0, claimerId)) as unknown as RawTaskRow[];

          const ready: GlobalTaskRecord[] = [];
          for (const raw of candidates) {
            const t = hydrateTask(raw);
            if (opts?.wikiPath) {
              const norm = opts.wikiPath.replace(/\/+$/, "");
              if (!t.wikiPath || (t.wikiPath !== norm && !t.wikiPath.startsWith(`${norm}/`))) {
                continue;
              }
            }
            if (!areDependenciesSatisfied(t)) continue;
            ready.push(t);
          }

          if (ready.length > 0) {
            const pick = ready[0]!;
            let batch: GlobalTaskRecord[] = [pick];
            if (includeGroup && pick.groupId && pick.ownerId) {
              const ownerQueue = listOwnerQueue(pick.ownerId).filter(
                (t) =>
                  t.groupId === pick.groupId &&
                  (!t.held || t.id === pick.id) &&
                  areDependenciesSatisfied(t),
              );
              if (ownerQueue.length > 0) {
                batch = ownerQueue;
              }
            }
            const now = new Date().toISOString();
            const claimStmt = db.prepare(
              `UPDATE tasks SET state = 'in_progress', claimed_by = ?, held = 0, updated_at = ?
               WHERE id = ? AND state = 'open'`,
            );
            const claimedNow: GlobalTaskRecord[] = [];
            for (const member of batch) {
              claimStmt.run(claimerId, now, member.id);
              const fresh = getTask(member.id);
              if (fresh) claimedNow.push(fresh);
            }
            claimed = claimedNow;
            const claimedIds = new Set(claimedNow.map((t) => t.id));
            remaining = ready.filter((t) => !claimedIds.has(t.id)).length;
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }

        if (claimed.length > 0) {
          emitChanged([claimed[0]!.ownerId ?? claimerId]);
        }
        return { tasks: claimed, remainingReadyCount: remaining };
      };

      /**
       * Atomically claims the next eligible ready task for `claimerId` inside a SQLite
       * IMMEDIATE transaction so parallel workers can never double-claim the same task.
       */
      const pullNextTask = (
        claimerId: OwnerId,
        opts?: {
          readonly taskId?: string;
          readonly wikiPath?: string;
          readonly includeGlobal?: boolean;
        },
      ): { readonly task: GlobalTaskRecord | null; readonly remainingReadyCount: number } => {
        const res = pullNextTaskBatch(claimerId, { ...opts, includeGroup: false });
        return { task: res.tasks[0] ?? null, remainingReadyCount: res.remainingReadyCount };
      };

      /**
       * Dispatches a popped task (or grouped batch) on `ownerId` (`main` or a live child thread).
       * Never blocks callers; rolls tasks back to `open` if dispatch itself rejects immediately.
       */
      const dispatchTaskBatchToOwner = async (
        ownerId: OwnerId,
        tasks: readonly GlobalTaskRecord[],
      ): Promise<void> => {
        if (stopped || tasks.length === 0) return;
        const primary = tasks[0]!;
        const merged = mergeBatchMetadata(tasks);
        activeBatchIdsByOwner.set(
          ownerId,
          tasks.map((t) => t.id),
        );
        saveQueueSettings(ownerId, { activeTaskId: primary.id, pausedReason: null });
        emitChanged([ownerId]);
        const sendOpts = {
          ...(merged.provider !== undefined ? { provider: merged.provider } : {}),
          ...(merged.model !== undefined ? { model: merged.model } : {}),
          ...(merged.reasoningLevel !== undefined ? { reasoningLevel: merged.reasoningLevel } : {}),
          ...(merged.attachments.length > 0 ? { attachmentBlobs: merged.attachments } : {}),
          ...(merged.replyToEntryId !== undefined ? { replyToEntryId: merged.replyToEntryId } : {}),
          ...(merged.quotedText !== undefined ? { quotedText: merged.quotedText } : {}),
          ...(ownerId === "main" && merged.topicId !== undefined
            ? { topicId: merged.topicId }
            : {}),
        };
        try {
          if (ownerId === "main") {
            await api.runtime.sendMainMessage(
              merged.prompt,
              Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
            );
          } else {
            await api.runtime.sendThreadMessage(
              ownerId as ThreadId,
              merged.prompt,
              Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
            );
          }
          if (stopped) return;
          // Mark all ephemeral items in this dispatched batch done once its turn finishes.
          for (const task of tasks) {
            if (stopped) return;
            const current = getTask(task.id);
            if (current && current.state === "in_progress" && current.ephemeral) {
              updateTask(task.id, { state: "done", skipDrain: true });
            }
          }
          if (stopped) return;
          if (getQueueSettings(ownerId).activeTaskId === primary.id) {
            saveQueueSettings(ownerId, { activeTaskId: null });
          }
          activeBatchIdsByOwner.delete(ownerId);
        } catch (err) {
          // Roll back if dispatch failed before turn ran; pause auto-advance so failures don't cascade.
          activeBatchIdsByOwner.delete(ownerId);
          if (stopped) return;
          for (const task of tasks) {
            if (stopped) return;
            const current = getTask(task.id);
            if (current && current.state === "in_progress") {
              updateTask(task.id, { state: "open", claimedBy: null, skipDrain: true });
            }
          }
          if (stopped) return;
          saveQueueSettings(ownerId, {
            activeTaskId: null,
            pausedReason: err instanceof Error ? err.message.slice(0, 160) : String(err),
          });
          emitChanged([ownerId]);
        } finally {
          preemptingOwners.delete(ownerId);
        }
      };

      const drainOwnerQueueIfIdle = async (ownerId: OwnerId): Promise<GlobalTaskRecord | null> => {
        if (stopped || drainingOwners.has(ownerId)) return null;
        if (ownerId === "main" && !api.runtime.canDrainMainTasks()) return null;
        if (isOwnerBusy(ownerId)) return null;
        // Ephemeral user chat messages are never held behind pending interactions:
        // human chat outranks queued Inbox drips and ask_human notifications.
        if (!nextUnheldEphemeral(ownerId) && hasPendingOwnerInteraction(ownerId)) return null;
        if (ownerId !== "main") {
          const t = api.runtime.store.ledger.getThread(ownerId as ThreadId);
          if (!t || t.status === "landed" || t.status === "discarded") return null;
        }

        const settings = getQueueSettings(ownerId);
        if (!settings.autoAdvance || settings.pausedReason) return null;

        drainingOwners.add(ownerId);
        let picked: GlobalTaskRecord[] = [];
        try {
          const pulled = pullNextTaskBatch(ownerId, {
            includeGlobal: settings.autoPullGlobal,
            includeGroup: true,
          });
          picked = pulled.tasks;
        } finally {
          drainingOwners.delete(ownerId);
        }

        if (picked.length === 0 || stopped) return null;
        // Dispatch asynchronously so event listeners / callers return cleanly.
        void trackDispatch(dispatchTaskBatchToOwner(ownerId, picked));
        return picked[0]!;
      };

      /**
       * Promotes a task (or its entire groupId batch) and dispatches it immediately.
       * If `ownerId` is currently running a turn, preempts/interrupts it cleanly so the
       * sent item/batch runs immediately.
       */
      const runTaskNow = async (
        taskId: string,
        fallbackOwner: OwnerId = "main",
      ): Promise<{
        readonly dispatched: boolean;
        readonly steered: boolean;
        readonly batchSize: number;
        readonly task: GlobalTaskRecord;
      }> => {
        const cur = getTask(taskId);
        if (!cur) throw new Error(`Task not found: ${taskId}`);
        const targetOwner = cur.ownerId ?? fallbackOwner;
        const minRow = db
          .prepare(
            "SELECT COALESCE(MIN(queue_order), 0) AS min_ord FROM tasks WHERE owner_id = ? AND state = 'open'",
          )
          .get(targetOwner) as { min_ord: number } | undefined;
        const frontOrder = (minRow?.min_ord ?? 0) - 1;

        const promoted = updateTask(cur.id, {
          state: "open",
          ownerId: targetOwner,
          held: false,
          queueOrder: frontOrder,
          skipDrain: true,
        });
        saveQueueSettings(targetOwner, { pausedReason: null });

        // On "main", an explicit Send Now always dispatches — a pending non-blocking
        // ask_human notification must never silently degrade it into a reorder. Worker
        // threads still hold behind genuine pending tool approvals.
        if (targetOwner !== "main" && hasPendingOwnerInteraction(targetOwner)) {
          emitChanged([targetOwner]);
          return { dispatched: false, steered: false, batchSize: 1, task: promoted };
        }

        const pulled = pullNextTaskBatch(targetOwner, { taskId: promoted.id, includeGroup: true });
        if (pulled.tasks.length === 0) {
          emitChanged([targetOwner]);
          return { dispatched: false, steered: false, batchSize: 1, task: promoted };
        }

        const wasBusy = isOwnerBusy(targetOwner);
        if (wasBusy) {
          preemptingOwners.add(targetOwner);
          try {
            const res = await api.runtime.interruptOwner(targetOwner);
            if (!res.interrupted) {
              preemptingOwners.delete(targetOwner);
            }
          } catch {
            preemptingOwners.delete(targetOwner);
          }
        }

        if (stopped) {
          return {
            dispatched: false,
            steered: wasBusy,
            batchSize: pulled.tasks.length,
            task: pulled.tasks[0]!,
          };
        }

        void trackDispatch(dispatchTaskBatchToOwner(targetOwner, pulled.tasks));
        return {
          dispatched: true,
          steered: wasBusy,
          batchSize: pulled.tasks.length,
          task: pulled.tasks[0]!,
        };
      };

      const reorderQueuedTask = (taskId: string, delta: -1 | 1): boolean => {
        const cur = getTask(taskId);
        if (!cur || !cur.ownerId || cur.state !== "open") return false;
        const queue = listOwnerQueue(cur.ownerId);
        const idx = queue.findIndex((t) => t.id === taskId);
        const targetIdx = idx + delta;
        if (idx < 0 || targetIdx < 0 || targetIdx >= queue.length) return false;
        const reordered = [...queue];
        const [moved] = reordered.splice(idx, 1);
        reordered.splice(targetIdx, 0, moved!);
        const now = new Date().toISOString();
        const stmt = db.prepare("UPDATE tasks SET queue_order = ?, updated_at = ? WHERE id = ?");
        reordered.forEach((t, i) => {
          stmt.run(i, now, t.id);
        });
        emitChanged([cur.ownerId]);
        return true;
      };

      const reorderQueuedMessages = (
        orderedIds: readonly string[],
        explicitOwnerId?: OwnerId,
      ): { readonly ownerId: OwnerId; readonly items: QueuedMessageItem[] } => {
        if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
          throw new Error("orderedIds must be a non-empty array of queued item IDs");
        }
        let ownerId = explicitOwnerId;
        if (!ownerId) {
          for (const rawId of orderedIds) {
            const found = getTask(rawId);
            if (found?.ownerId && found.state === "open") {
              ownerId = found.ownerId;
              break;
            }
          }
          ownerId ??= "main";
        }
        const currentQueue = listOwnerQueue(ownerId);
        const byId = new Map(currentQueue.map((t) => [t.id, t]));
        const nextOrder: GlobalTaskRecord[] = [];
        const seen = new Set<string>();
        for (const id of orderedIds) {
          const item = byId.get(id);
          if (item && !seen.has(id)) {
            seen.add(id);
            nextOrder.push(item);
          }
        }
        for (const item of currentQueue) {
          if (!seen.has(item.id)) {
            nextOrder.push(item);
          }
        }
        const now = new Date().toISOString();
        db.exec("BEGIN IMMEDIATE");
        try {
          const stmt = db.prepare("UPDATE tasks SET queue_order = ?, updated_at = ? WHERE id = ?");
          nextOrder.forEach((t, i) => {
            stmt.run(i, now, t.id);
          });
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
        emitChanged([ownerId]);
        return { ownerId, items: listQueuedMessages(ownerId) };
      };

      const groupQueuedMessages = (
        ids: readonly string[],
        requestedGroupId?: string,
      ): {
        readonly ownerId: OwnerId;
        readonly groupId: string;
        readonly items: QueuedMessageItem[];
      } => {
        const cleanIds = Array.from(
          new Set(ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0)),
        );
        if (cleanIds.length === 0) {
          throw new Error("ids must contain at least one queued item ID");
        }
        const resolvedTasks: GlobalTaskRecord[] = [];
        for (const id of cleanIds) {
          const t = getTask(id);
          if (!t || !t.ownerId || t.state !== "open") {
            throw new Error(`Queued message not found: ${id}`);
          }
          resolvedTasks.push(t);
        }
        const ownerId = resolvedTasks[0]!.ownerId!;
        for (const t of resolvedTasks) {
          if (t.ownerId !== ownerId) {
            throw new Error("All grouped items must belong to the same queue owner");
          }
        }

        const queue = listOwnerQueue(ownerId);
        const cleanGroupId =
          typeof requestedGroupId === "string" && requestedGroupId.trim().length > 0
            ? requestedGroupId.trim().slice(0, 64)
            : undefined;
        const existingGroupMembers = cleanGroupId
          ? queue.filter((t) => t.groupId === cleanGroupId)
          : [];

        const memberIdSet = new Set<string>([
          ...existingGroupMembers.map((t) => t.id),
          ...cleanIds,
        ]);
        if (memberIdSet.size < 2) {
          throw new Error("Grouping requires at least 2 queued items");
        }

        const groupId = cleanGroupId ?? `grp_${crypto.randomBytes(6).toString("hex")}`;

        // Place all members of the group contiguously starting at the earliest member's index.
        const firstIdx = queue.findIndex((t) => memberIdSet.has(t.id));
        const groupedMembers = queue.filter((t) => memberIdSet.has(t.id));
        const othersBefore = queue
          .slice(0, Math.max(0, firstIdx))
          .filter((t) => !memberIdSet.has(t.id));
        const othersAfter = queue
          .slice(Math.max(0, firstIdx))
          .filter((t) => !memberIdSet.has(t.id));
        const reordered = [...othersBefore, ...groupedMembers, ...othersAfter];

        const now = new Date().toISOString();
        db.exec("BEGIN IMMEDIATE");
        try {
          const updateStmt = db.prepare(
            "UPDATE tasks SET queue_order = ?, meta_json = ?, updated_at = ? WHERE id = ?",
          );
          reordered.forEach((t, i) => {
            const meta = extractTaskMeta(t);
            const nextMeta: TaskMessageMeta = memberIdSet.has(t.id) ? { ...meta, groupId } : meta;
            updateStmt.run(i, JSON.stringify(nextMeta), now, t.id);
          });
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
        emitChanged([ownerId]);
        return { ownerId, groupId, items: listQueuedMessages(ownerId) };
      };

      const ungroupQueuedMessages = (input: {
        readonly id?: string;
        readonly groupId?: string;
      }): { readonly ownerId: OwnerId; readonly items: QueuedMessageItem[] } | null => {
        const targetId =
          typeof input.id === "string" && input.id.trim().length > 0 ? input.id.trim() : undefined;
        const targetGroupId =
          typeof input.groupId === "string" && input.groupId.trim().length > 0
            ? input.groupId.trim()
            : undefined;
        if (!targetId && !targetGroupId) {
          throw new Error("Specify id or groupId to ungroup");
        }

        const now = new Date().toISOString();
        const clearMetaGroup = (t: GlobalTaskRecord): string => {
          const { groupId: _removed, ...rest } = extractTaskMeta(t);
          return JSON.stringify(rest);
        };

        if (targetId) {
          const cur = getTask(targetId);
          if (!cur || !cur.ownerId || cur.state !== "open") return null;
          const ownerId = cur.ownerId;
          const oldGroupId = cur.groupId;
          if (!oldGroupId) {
            return { ownerId, items: listQueuedMessages(ownerId) };
          }
          const queue = listOwnerQueue(ownerId);
          const remainingSiblings = queue.filter(
            (t) => t.groupId === oldGroupId && t.id !== cur.id,
          );
          const toClear = remainingSiblings.length <= 1 ? [cur, ...remainingSiblings] : [cur];
          db.exec("BEGIN IMMEDIATE");
          try {
            const stmt = db.prepare("UPDATE tasks SET meta_json = ?, updated_at = ? WHERE id = ?");
            for (const item of toClear) {
              stmt.run(clearMetaGroup(item), now, item.id);
            }
            db.exec("COMMIT");
          } catch (err) {
            try {
              db.exec("ROLLBACK");
            } catch {
              // ignore
            }
            throw err;
          }
          emitChanged([ownerId]);
          return { ownerId, items: listQueuedMessages(ownerId) };
        }

        // Dissolve an entire group by groupId across open queued items.
        const allOpenRows = db
          .prepare("SELECT * FROM tasks WHERE owner_id IS NOT NULL AND state = 'open'")
          .all() as unknown as RawTaskRow[];
        const matching = allOpenRows.map(hydrateTask).filter((t) => t.groupId === targetGroupId);
        if (matching.length === 0) return null;
        const ownerId = matching[0]!.ownerId!;
        db.exec("BEGIN IMMEDIATE");
        try {
          const stmt = db.prepare("UPDATE tasks SET meta_json = ?, updated_at = ? WHERE id = ?");
          for (const item of matching) {
            stmt.run(clearMetaGroup(item), now, item.id);
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }
        emitChanged([ownerId]);
        return { ownerId, items: listQueuedMessages(ownerId) };
      };

      const forkQueuedMessageNow = async (
        id: string,
      ): Promise<{
        readonly ownerId: OwnerId;
        readonly thread: ThreadRecord;
        readonly items: QueuedMessageItem[];
      } | null> => {
        const cur = getTask(id);
        if (!cur || !cur.ownerId || cur.state !== "open") return null;
        const ownerId = cur.ownerId;

        const pulled = pullNextTaskBatch(ownerId, { taskId: cur.id, includeGroup: true });
        if (pulled.tasks.length === 0) return null;

        const batch = pulled.tasks;
        const merged = mergeBatchMetadata(batch);
        const promptWithAttachments =
          merged.attachments.length > 0
            ? `${merged.prompt}\n\n[Attached blobs stored in Pitchfork blobs/: ${merged.attachments
                .map((h) => {
                  const hex = h.slice("sha256:".length);
                  return `${h} (${path.join(api.runtime.store.dataDir, "blobs", hex.slice(0, 2), hex)})`;
                })
                .join(", ")}]`
            : merged.prompt;
        const firstLine = merged.prompt.replace(/\s+/g, " ").trim();
        const title = firstLine.slice(0, 72) || "Queued worker";
        const goal = merged.prompt.trim().slice(0, 280) || title;

        let thread: ThreadRecord;
        try {
          thread = await api.runtime.forkThread(
            { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
            {
              title,
              goal,
              role: "worker",
              prompt: promptWithAttachments,
              wikiPaths: ["/root.md"],
              ...(merged.provider !== undefined ? { provider: merged.provider } : {}),
              ...(merged.model !== undefined && merged.model.trim().length > 0
                ? { model: merged.model.trim() }
                : {}),
            },
          );
        } catch (err) {
          if (stopped) throw err;
          for (const task of batch) {
            updateTask(task.id, { state: "open", claimedBy: null, skipDrain: true });
          }
          emitChanged([ownerId]);
          throw err;
        }

        if (stopped) return null;
        // Remove ephemeral items cleanly and bind durable tasks to the new worker.
        const now = new Date().toISOString();
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const task of batch) {
            if (task.ephemeral) {
              db.prepare("DELETE FROM tasks WHERE id = ?").run(task.id);
            } else {
              db.prepare(
                "UPDATE tasks SET state = 'in_progress', claimed_by = ?, updated_at = ? WHERE id = ?",
              ).run(thread.id, now, task.id);
            }
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw err;
        }

        if (merged.topicId) {
          const topicsStore = topicsStoreFor(api.runtime);
          if (topicsStore) {
            topicsStore.linkThread(merged.topicId, thread.id);
          } else {
            console.warn(
              `[tasks] Cannot link forked thread ${thread.id} to explicit topic ${merged.topicId}: topics extension is not loaded`,
            );
          }
        }

        emitChanged([ownerId]);
        return { ownerId, thread, items: listQueuedMessages(ownerId) };
      };

      const tasksHandle: TasksStoreHandle = {
        listTasks,
        createQueuedTaskForLedgerSeq,
        listQueuedMessages,
        listAllQueuedMessages,
        hasUnheldQueuedMessages,
        enqueueMessage(ownerId, input) {
          const task = createTask({
            title: input.text,
            notes: "",
            ownerId,
            held: input.held === true,
            ephemeral: true,
            attachments: input.attachmentBlobs ?? [],
            meta: {
              ...(input.provider !== undefined ? { provider: input.provider } : {}),
              ...(input.model !== undefined ? { model: input.model } : {}),
              ...(input.reasoningLevel !== undefined
                ? { reasoningLevel: input.reasoningLevel }
                : {}),
              ...(input.replyToEntryId !== undefined
                ? { replyToEntryId: input.replyToEntryId }
                : {}),
              ...(input.quotedText !== undefined ? { quotedText: input.quotedText } : {}),
              ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
              ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
              ...(input.triageDecision !== undefined
                ? { triageDecision: input.triageDecision }
                : {}),
            },
          });
          if (ownerId === "main" && input.held !== true && !stopped) {
            api.runtime.notifyMainHumanQueued();
          }
          return {
            item: toQueuedMessageItem(task),
            items: listQueuedMessages(ownerId),
          };
        },
        editQueuedMessage(id, text) {
          const cur = getTask(id);
          if (!cur || !cur.ownerId || cur.state !== "open") return null;
          const clean = text.trim();
          if (!clean) throw new Error("text is required");
          const updated = updateTask(id, {
            title: clean,
            ...(cur.ephemeral ? { notes: "" } : {}),
            skipDrain: true,
          });
          return {
            ownerId: cur.ownerId,
            item: toQueuedMessageItem(updated),
            items: listQueuedMessages(cur.ownerId),
          };
        },
        deleteQueuedMessage(id) {
          const cur = getTask(id);
          if (!cur || !cur.ownerId) return null;
          const ownerId = cur.ownerId;
          const oldGroupId = cur.groupId;
          const ok = deleteTask(id);
          if (ok && oldGroupId) {
            const remaining = listOwnerQueue(ownerId).filter((t) => t.groupId === oldGroupId);
            if (remaining.length === 1) {
              const lone = remaining[0]!;
              const { groupId: _removed, ...rest } = extractTaskMeta(lone);
              db.prepare("UPDATE tasks SET meta_json = ?, updated_at = ? WHERE id = ?").run(
                JSON.stringify(rest),
                new Date().toISOString(),
                lone.id,
              );
              emitChanged([ownerId]);
            }
          }
          return {
            ownerId,
            ok,
            items: listQueuedMessages(ownerId),
          };
        },
        moveQueuedMessageUp(id) {
          const cur = getTask(id);
          if (!cur || !cur.ownerId || cur.state !== "open") return null;
          const ownerId = cur.ownerId;
          const moved = reorderQueuedTask(id, -1);
          return {
            ownerId,
            moved,
            items: listQueuedMessages(ownerId),
          };
        },
        async sendQueuedMessageNow(id) {
          if (stopped) return null;
          const cur = getTask(id);
          if (!cur) return null;
          const ownerId = cur.ownerId ?? "main";
          const res = await runTaskNow(id, ownerId);
          if (stopped) {
            return {
              ownerId,
              dispatched: false,
              steered: res.steered,
              batchSize: res.batchSize,
              items: [],
            };
          }
          return {
            ownerId,
            dispatched: res.dispatched,
            steered: res.steered,
            batchSize: res.batchSize,
            items: listQueuedMessages(ownerId),
          };
        },
        reorderQueuedMessages,
        groupQueuedMessages,
        ungroupQueuedMessages,
        forkQueuedMessageNow,
        listRecentAutoForks() {
          return [...recentAutoForks];
        },
      };
      taskHandles.set(api.runtime, tasksHandle);
      api.registerService({
        start() {
          stopped = false;
          if (startupDrainTimer) {
            clearTimeout(startupDrainTimer);
            startupDrainTimer = null;
          }
          taskHandles.set(api.runtime, tasksHandle);
          // After a daemon restart, drain any unheld queued messages left on Main's
          // queue once the runtime has settled idle.
          startupDrainTimer = setTimeout(() => {
            startupDrainTimer = null;
            if (!stopped) void drainOwnerQueueIfIdle("main");
          }, 250);
          startupDrainTimer.unref?.();
        },
        async stop() {
          stopped = true;
          if (startupDrainTimer) {
            clearTimeout(startupDrainTimer);
            startupDrainTimer = null;
          }
          if (taskHandles.get(api.runtime) === tasksHandle) {
            taskHandles.delete(api.runtime);
          }
          if (inFlightDispatches.size > 0) {
            let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
            await Promise.race([
              Promise.allSettled([...inFlightDispatches]),
              new Promise<void>((resolve) => {
                timeoutTimer = setTimeout(resolve, 5_000);
                timeoutTimer.unref?.();
              }),
            ]);
            if (timeoutTimer) clearTimeout(timeoutTimer);
          }
        },
      });

      const getOwnerQueuePayload = (ownerId: OwnerId) => {
        if (stopped) {
          return {
            ownerId,
            settings: getQueueSettings(ownerId),
            items: [] as GlobalTaskRecord[],
            globalReadyCount: 0,
          };
        }
        return {
          ownerId,
          settings: getQueueSettings(ownerId),
          items: listOwnerQueue(ownerId),
          globalReadyCount: listTasks({ state: "open", ownerId: "global" }).filter(
            (t) => !t.held && areDependenciesSatisfied(t),
          ).length,
        };
      };

      // -----------------------------------------------------------------------
      // Lifecycle Events & Hooks
      // -----------------------------------------------------------------------
      api.onEvent((event) => {
        if (stopped) return;
        if (event.type === "queue_auto_forked") {
          recentAutoForks.unshift(event.record);
          if (recentAutoForks.length > 10) recentAutoForks.length = 10;
          return;
        }
        if (event.type === "turn_finished") {
          // Presentations never own a task. Snoozing one already triggers inbox_updated.
          if (event.inboxPresentation) return;
          const ownerId = event.ownerId;
          // If this interrupt was triggered by `send-now` preempting the previous turn,
          // don't pause the queue or clear the newly dispatched batch!
          if (event.status === "interrupted" && preemptingOwners.has(ownerId)) {
            preemptingOwners.delete(ownerId);
            return;
          }
          const settings = getQueueSettings(ownerId);
          const batchIds = new Set<string>(activeBatchIdsByOwner.get(ownerId) ?? []);
          if (settings.activeTaskId) batchIds.add(settings.activeTaskId);
          activeBatchIdsByOwner.delete(ownerId);
          if (batchIds.size > 0) {
            for (const tid of batchIds) {
              const activeTask = getTask(tid);
              if (activeTask && activeTask.state === "in_progress" && activeTask.ephemeral) {
                updateTask(activeTask.id, { state: "done", skipDrain: true });
              }
            }
            saveQueueSettings(ownerId, { activeTaskId: null });
          }
          if (event.status === "failed" || event.status === "interrupted") {
            const queued = listOwnerQueue(ownerId).filter((t) => !t.held);
            if (queued.length > 0) {
              saveQueueSettings(ownerId, {
                pausedReason:
                  event.status === "interrupted"
                    ? "Paused after interrupt"
                    : `Paused after error: ${(event.error ?? "turn failed").slice(0, 100)}`,
              });
              emitChanged([ownerId]);
            }
            return;
          }
          // Turn completed cleanly -> drain next unheld queued task on the next tick.
          setTimeout(() => {
            void drainOwnerQueueIfIdle(ownerId);
          }, 25).unref?.();
        } else if (event.type === "inbox_updated") {
          setTimeout(() => void drainOwnerQueueIfIdle("main"), 25).unref?.();
        } else if (event.type === "approval_resolved") {
          setTimeout(() => {
            void drainOwnerQueueIfIdle(event.approval.threadId);
          }, 25).unref?.();
        }
      });

      // If a worker thread is discarded while holding claimed tasks, release them back to the pool.
      api.onHook("thread.after_seal", (ctx) => {
        if (stopped || ctx.outcome !== "discarded") return;
        const stuck = db
          .prepare("SELECT id FROM tasks WHERE claimed_by = ? AND state = 'in_progress'")
          .all(ctx.thread.id) as unknown as { id: string }[];
        if (stuck.length === 0) return;
        const now = new Date().toISOString();
        const stmt = db.prepare(
          "UPDATE tasks SET state = 'open', claimed_by = NULL, updated_at = ? WHERE id = ?",
        );
        for (const r of stuck) {
          stmt.run(now, r.id);
        }
        emitChanged();
      });

      // Hydrate active queue + global backlog awareness into dynamic turn-1 hydration context
      // (NOT static systemInstructions) so task queue mutations never bust prompt KV caches.
      api.onHook("hydration.extend", (ctx) => {
        if (stopped) return;
        const openGlobal = listTasks({ state: "open", ownerId: "global" }).filter(
          (t) => !t.held && areDependenciesSatisfied(t),
        );
        const ownedQueue = listOwnerQueue(ctx.ownerId);
        if (openGlobal.length === 0 && ownedQueue.length === 0) return;
        const lines = ["# Global Task Queue"];
        if (openGlobal.length > 0) {
          lines.push(
            `- ${openGlobal.length} ready task(s) waiting in the global pool (call \`tasks_pull\` when available to claim the highest-priority task atomically):`,
            ...openGlobal
              .slice(0, 5)
              .map((t) => `  - ${t.id} [${formatPriorityLabel(t.priority)}]: ${t.title}`),
          );
        }
        if (ownedQueue.length > 0) {
          lines.push(`- ${ownedQueue.length} item(s) currently queued on \`${ctx.ownerId}\`.`);
        }
        return { hydrationSections: [lines.join("\n")] };
      });

      // Provide live task summary counts directly without registerInboxProvider fan-in.
      api.registerTasksSummaryProvider?.(() => {
        if (stopped) return { running: 0, queued: 0, needsYou: 0 };
        return db
          .prepare(`
            SELECT COUNT(*) FILTER (WHERE state = 'in_progress') AS running,
                   COUNT(*) FILTER (WHERE state = 'open') AS queued,
                   COUNT(*) FILTER (WHERE state = 'needs_you') AS needsYou
            FROM tasks
          `)
          .get() as { running: number; queued: number; needsYou: number };
      });

      syncNeedsYouAttention = () => {
        if (stopped) return;
        const rows = db
          .prepare("SELECT * FROM tasks WHERE state = 'needs_you' ORDER BY priority, created_at")
          .all();
        const blocked = (rows as unknown as RawTaskRow[]).map(hydrateTask);
        const blockedIds = new Set(blocked.map((t) => `task:${t.id}`));
        for (const t of blocked) {
          api.runtime.createAttention({
            kind: "notice",
            source: "tasks",
            threadId: "main",
            title: `Task needs you: ${t.title}`,
            body:
              t.notes ||
              `Task ${t.id} was marked needs_you${t.claimedBy ? ` by ${t.claimedBy}` : ""}.`,
            blocking: false,
            urgent: t.priority <= 20,
            dedupeKey: `task:${t.id}`,
          });
        }
        // Resolve task attention items whose task left needs_you.
        const openTaskItems = api.runtime.store.ledger
          .listAttentionItems({ status: "open" })
          .filter((item) => item.source === "tasks" && item.dedupeKey);
        for (const item of openTaskItems) {
          if (item.dedupeKey && !blockedIds.has(item.dedupeKey)) {
            void api.runtime
              .resolveAttention(item.id, "acknowledged", {
                actor: "tasks",
                method: "task_state_changed",
              })
              .catch((err) => {
                console.warn("[tasks] failed to resolve task attention item:", err);
              });
          }
        }
      };

      // Sync needs_you tasks on startup.
      api.registerService({
        start() {
          syncNeedsYouAttention();
        },
        stop() {
          // handled by existing stop hook
        },
      });

      // -----------------------------------------------------------------------
      // HTTP Routes (for TUI, Desktop, and Mobile input queue sync)
      // -----------------------------------------------------------------------
      api.registerRoute({
        method: "GET",
        path: "/queue",
        handler: (req) => {
          const rawOwner = req.query.get("owner") ?? "main";
          const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
          return { status: 200, body: getOwnerQueuePayload(ownerId) };
        },
      });

      api.registerRoute({
        method: "GET",
        path: "/list",
        handler: (req) => {
          const includeDone = req.query.get("include_done") === "1";
          const rawState = req.query.get("state") as TaskState | null;
          const tasks = listTasks({
            ...(rawState ? { state: rawState } : {}),
            includeDone,
          });
          return {
            status: 200,
            body: {
              tasks,
              mainQueue: getOwnerQueuePayload("main"),
            },
          };
        },
      });

      api.registerRoute({
        method: "POST",
        path: "/enqueue",
        handler: async (req) => {
          const rawOwner = String(req.body["ownerId"] ?? "main").trim() || "main";
          const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
          const text = String(req.body["text"] ?? req.body["title"] ?? "").trim();
          if (!text) return { status: 400, body: { error: "text is required" } };
          const held = req.body["held"] === true;
          const ephemeral = req.body["ephemeral"] !== false;
          const notes = typeof req.body["notes"] === "string" ? req.body["notes"] : "";
          const attachments = Array.isArray(req.body["attachments"])
            ? req.body["attachments"].filter((b): b is BlobHash => isBlobHash(b))
            : [];
          const task = createTask({
            title: text,
            notes,
            ownerId,
            held,
            ephemeral,
            attachments,
            ...(req.body["priority"] !== undefined ? { priority: req.body["priority"] } : {}),
            ...(typeof req.body["wikiPath"] === "string" ? { wikiPath: req.body["wikiPath"] } : {}),
          });
          let dispatched = false;
          if (!held && !isOwnerBusy(ownerId) && !hasPendingOwnerInteraction(ownerId)) {
            const drained = await drainOwnerQueueIfIdle(ownerId);
            if (stopped) {
              return { status: 503, body: { error: "Tasks extension is shutting down" } };
            }
            dispatched = drained?.id === task.id;
          }
          if (stopped) {
            return { status: 503, body: { error: "Tasks extension is shutting down" } };
          }
          return {
            status: 200,
            body: { task, dispatched, queue: getOwnerQueuePayload(ownerId) },
          };
        },
      });

      // -----------------------------------------------------------------------
      // Agent MCP Tools (available to main, supervisors, workers, and reviewers)
      // -----------------------------------------------------------------------
      api.registerTool(
        {
          name: "tasks_list",
          description:
            "List global backlog tasks and queued items (filter by state, owner, wiki_path, or unclaimed_only).",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              state: { type: "string", enum: ["open", "in_progress", "needs_you", "done"] },
              owner: {
                type: "string",
                description: "'main', a thread ID, 'global' (pool only), or 'any'.",
              },
              wiki_path: { type: "string" },
              unclaimed_only: { type: "boolean" },
              include_done: { type: "boolean" },
              limit: { type: "integer" },
            },
          },
        },
        (_claims, args) => {
          const state =
            typeof args["state"] === "string" ? (args["state"] as TaskState) : undefined;
          const ownerRaw = typeof args["owner"] === "string" ? args["owner"].trim() : undefined;
          const ownerId =
            ownerRaw === "global" || ownerRaw === "any" || ownerRaw === "main"
              ? ownerRaw
              : ownerRaw && isThreadId(ownerRaw)
                ? ownerRaw
                : undefined;
          const wikiPath = typeof args["wiki_path"] === "string" ? args["wiki_path"] : undefined;
          const tasks = listTasks({
            ...(state ? { state } : {}),
            ...(ownerId ? { ownerId } : {}),
            ...(wikiPath ? { wikiPath } : {}),
            unclaimedOnly: args["unclaimed_only"] === true,
            includeDone: args["include_done"] === true,
            ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
          });
          return {
            tasks: tasks.map((t) => ({
              ...t,
              priorityLabel: formatPriorityLabel(t.priority),
              ready: t.state === "open" && !t.held && areDependenciesSatisfied(t),
            })),
            mainQueue: getOwnerQueuePayload("main"),
          };
        },
      );

      api.registerTool(
        {
          name: "tasks_pull",
          description:
            "Atomically claim the highest-priority ready, unheld, dependency-satisfied task when you are available to work on it. Transitions the task to `in_progress` and prevents double-claiming across parallel agents.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              task_id: { type: "string", description: "Optional specific task ID to claim." },
              wiki_path: { type: "string", description: "Optional wiki scope prefix to match." },
              include_global: {
                type: "boolean",
                description: "Include unassigned global pool tasks (default true).",
              },
            },
          },
        },
        (claims, args) => {
          const res = pullNextTask(claims.ownerId, {
            ...(typeof args["task_id"] === "string" ? { taskId: args["task_id"] } : {}),
            ...(typeof args["wiki_path"] === "string" ? { wikiPath: args["wiki_path"] } : {}),
            ...(typeof args["include_global"] === "boolean"
              ? { includeGlobal: args["include_global"] }
              : {}),
          });
          return {
            ...res,
            ...(res.task
              ? {
                  note: `Claimed ${res.task.id}. Call tasks_update(task_id="${res.task.id}", state="done") when finished, or release=true if you cannot complete it.`,
                }
              : { note: "No ready tasks available right now." }),
          };
        },
      );

      api.registerTool(
        {
          name: "tasks_create",
          description:
            "Create a durable task in the global pool (omit owner) or queued onto main / a thread (owner='main' or thread ID). Supports priority, held flag, and depends_on prerequisites.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            required: ["title"],
            properties: {
              title: { type: "string" },
              notes: { type: "string" },
              priority: {
                oneOf: [
                  { type: "integer" },
                  { type: "string", enum: ["urgent", "high", "normal", "low"] },
                ],
              },
              owner: {
                type: ["string", "null"],
                description: "'main', thread ID, or null for the global pool.",
              },
              wiki_path: { type: "string" },
              parent_task_id: { type: "string" },
              depends_on: { type: "array", items: { type: "string" } },
              held: {
                type: "boolean",
                description: "If true, stays queued without auto-dispatching.",
              },
            },
          },
        },
        (_claims, args) => {
          const rawOwner = args["owner"];
          const ownerId: OwnerId | null =
            rawOwner === "main"
              ? "main"
              : typeof rawOwner === "string" && isThreadId(rawOwner)
                ? rawOwner
                : null;
          const task = createTask({
            title: String(args["title"] ?? ""),
            ...(typeof args["notes"] === "string" ? { notes: args["notes"] } : {}),
            ...(args["priority"] !== undefined ? { priority: args["priority"] } : {}),
            ownerId,
            ...(typeof args["wiki_path"] === "string" ? { wikiPath: args["wiki_path"] } : {}),
            ...(typeof args["parent_task_id"] === "string"
              ? { parentTaskId: args["parent_task_id"] }
              : {}),
            ...(Array.isArray(args["depends_on"])
              ? { dependsOn: args["depends_on"].filter((d): d is string => typeof d === "string") }
              : {}),
            held: args["held"] === true,
            ephemeral: false,
          });
          if (ownerId && !task.held) {
            void drainOwnerQueueIfIdle(ownerId);
          }
          return { task };
        },
      );

      api.registerTool(
        {
          name: "tasks_update",
          description:
            "Update a task's state (open, in_progress, needs_you, done), notes, priority, held flag, owner, or release a claimed task back to open.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            required: ["task_id"],
            properties: {
              task_id: { type: "string" },
              title: { type: "string" },
              notes: { type: "string" },
              state: { type: "string", enum: ["open", "in_progress", "needs_you", "done"] },
              priority: {
                oneOf: [
                  { type: "integer" },
                  { type: "string", enum: ["urgent", "high", "normal", "low"] },
                ],
              },
              owner: { type: ["string", "null"] },
              wiki_path: { type: ["string", "null"] },
              held: { type: "boolean" },
              release: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const taskId = String(args["task_id"] ?? "").trim();
          const patch: Parameters<typeof updateTask>[1] = {
            ...(typeof args["title"] === "string" ? { title: args["title"] } : {}),
            ...(typeof args["notes"] === "string" ? { notes: args["notes"] } : {}),
            ...(typeof args["state"] === "string" ? { state: args["state"] as TaskState } : {}),
            ...(args["priority"] !== undefined ? { priority: args["priority"] } : {}),
            ...(args["owner"] === null
              ? { ownerId: null }
              : args["owner"] === "main"
                ? { ownerId: "main" }
                : typeof args["owner"] === "string" && isThreadId(args["owner"])
                  ? { ownerId: args["owner"] }
                  : {}),
            ...(args["wiki_path"] === null || typeof args["wiki_path"] === "string"
              ? { wikiPath: args["wiki_path"] as string | null }
              : {}),
            ...(typeof args["held"] === "boolean" ? { held: args["held"] } : {}),
            ...(args["release"] === true ? { release: true } : {}),
          };
          return { task: updateTask(taskId, patch) };
        },
      );

      api.registerTool(
        {
          name: "tasks_delete",
          description: "Delete a task permanently from the global task system.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["task_id"],
            properties: { task_id: { type: "string" } },
          },
        },
        (_claims, args) => ({ deleted: deleteTask(String(args["task_id"] ?? "").trim()) }),
      );

      // -----------------------------------------------------------------------
      // Declarative Views & Actions (TUI, Desktop, Mobile)
      // -----------------------------------------------------------------------
      const renderTaskItem = (t: GlobalTaskRecord, isQueueView = false): ExtensionViewItem => {
        const depsReady = areDependenciesSatisfied(t);
        const stateTag =
          t.state === "open" && t.held
            ? "held"
            : t.state === "open" && !depsReady
              ? "blocked"
              : t.state;
        const badge = `${stateTag} · ${formatPriorityLabel(t.priority)}${t.ownerId ? ` · ${t.ownerId}` : " · global"}`;
        return {
          id: t.id,
          label: `${t.ephemeral ? "[queued] " : ""}${t.title}`,
          badge,
          description: t.notes || (t.wikiPath ?? t.id),
          detailMarkdown: [
            `## ${t.title}`,
            `- ID: \`${t.id}\``,
            `- State: \`${t.state}\`${t.held ? " (held)" : ""}${!depsReady ? " (waiting on dependencies)" : ""}`,
            `- Priority: \`${formatPriorityLabel(t.priority)}\` (${t.priority})`,
            `- Queue owner: \`${t.ownerId ?? "global pool"}\``,
            ...(t.claimedBy ? [`- Claimed by: \`${t.claimedBy}\``] : []),
            ...(t.wikiPath ? [`- Wiki scope: \`${t.wikiPath}\``] : []),
            ...(t.dependsOn.length > 0
              ? [`- Depends on: ${t.dependsOn.map((d) => `\`${d}\``).join(", ")}`]
              : []),
            `- Created: ${t.createdAt}`,
            ...(t.notes ? ["", "### Notes", t.notes] : []),
          ].join("\n"),
          actions: [
            ...(t.state !== "done"
              ? [
                  {
                    id: "run_now",
                    label: "Run Now",
                    key: "r",
                    style: "primary" as const,
                    payload: { id: t.id },
                  },
                ]
              : []),
            ...(t.state === "open"
              ? [
                  {
                    id: "toggle_hold",
                    label: t.held ? "Unhold" : "Hold",
                    key: "h",
                    payload: { id: t.id, held: !t.held },
                  },
                ]
              : []),
            ...(isQueueView && t.state === "open"
              ? [
                  { id: "move_up", label: "Up", key: "k", payload: { id: t.id } },
                  { id: "move_down", label: "Down", key: "j", payload: { id: t.id } },
                ]
              : []),
            ...(t.state !== "done"
              ? [{ id: "mark_done", label: "Done", key: "x", payload: { id: t.id } }]
              : [{ id: "reopen", label: "Reopen", key: "o", payload: { id: t.id } }]),
            {
              id: "delete",
              label: "Delete",
              key: "d",
              style: "danger" as const,
              confirm: `Delete task '${t.title}'?`,
              payload: { id: t.id },
            },
          ],
        };
      };

      api.registerView(
        {
          id: "tasks",
          title: "Global Tasks",
          description: "Global task backlog and per-owner input queue",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const all = listTasks({ includeDone: false, limit: 80 });
          const doneCount =
            (
              db
                .prepare("SELECT COUNT(*) AS c FROM tasks WHERE state = 'done' AND ephemeral = 0")
                .get() as { c: number } | undefined
            )?.c ?? 0;
          const mainSettings = getQueueSettings("main");
          const globalReady = all.filter(
            (t) =>
              t.ownerId === null && t.state === "open" && !t.held && areDependenciesSatisfied(t),
          ).length;
          return {
            kind: "list_detail",
            title: "Global Tasks",
            summary: `${all.length} open/active · ${globalReady} ready in pool · ${doneCount} done · auto-advance=${mainSettings.autoAdvance ? (mainSettings.pausedReason ? "paused" : "on") : "off"} · auto-pull=${mainSettings.autoPullGlobal ? "on" : "off"}`,
            emptyMessage:
              "No open tasks. Press [n] to create a task, or use `/tasks <title>`, `/queue <prompt>`, or `/queue hold <prompt>`.",
            items: all.map((t) => renderTaskItem(t, false)),
            globalActions: [
              {
                id: "create",
                label: "New Task",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "title",
                    label: "Title",
                    kind: "text",
                    required: true,
                    placeholder: "What needs to be done?",
                  },
                  { name: "notes", label: "Notes / instructions", kind: "textarea" },
                  {
                    name: "priority",
                    label: "Priority",
                    kind: "select",
                    options: ["urgent", "high", "normal", "low"],
                    defaultValue: "normal",
                  },
                  {
                    name: "target",
                    label: "Placement",
                    kind: "select",
                    options: ["global", "main", "main_held"],
                    defaultValue: "global",
                  },
                  {
                    name: "wikiPath",
                    label: "Wiki scope (optional)",
                    kind: "text",
                    placeholder: "/projects/...",
                  },
                ],
              },
              {
                id: "toggle_pause",
                label:
                  mainSettings.pausedReason || !mainSettings.autoAdvance
                    ? "Resume Queue"
                    : "Pause Queue",
                key: "p",
              },
              {
                id: "toggle_auto_pull",
                label: mainSettings.autoPullGlobal ? "Disable Auto-Pull" : "Enable Auto-Pull",
                key: "a",
              },
            ],
          };
        },
      );

      api.registerView(
        {
          id: "queue",
          title: "Input Queue",
          description: "Live queued and held prompts waiting on main",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const settings = getQueueSettings("main");
          const items = listOwnerQueue("main");
          return {
            kind: "list_detail",
            title: "Main Input Queue",
            summary: `${items.length} queued (${items.filter((i) => i.held).length} held) · ${settings.pausedReason ? `PAUSED: ${settings.pausedReason}` : settings.autoAdvance ? "auto-advance ON" : "auto-advance OFF"}`,
            emptyMessage:
              "Input queue is empty. Type while main is busy, or run `/queue <text>` / `/queue hold <text>`.",
            items: items.map((t) => renderTaskItem(t, true)),
            globalActions: [
              {
                id: "enqueue",
                label: "Queue Prompt",
                key: "n",
                style: "primary",
                fields: [
                  { name: "text", label: "Prompt", kind: "textarea", required: true },
                  {
                    name: "held",
                    label: "Hold (wait for Run Now)",
                    kind: "boolean",
                    defaultValue: false,
                  },
                ],
              },
              {
                id: "toggle_pause",
                label:
                  settings.pausedReason || !settings.autoAdvance ? "Resume Queue" : "Pause Queue",
                key: "p",
              },
            ],
          };
        },
      );

      api.registerAction("create", (payload) => {
        const target = String(payload["target"] ?? "global");
        const ownerId: OwnerId | null = target === "main" || target === "main_held" ? "main" : null;
        const held = target === "main_held" || payload["held"] === true;
        const task = createTask({
          title: String(payload["title"] ?? ""),
          notes: typeof payload["notes"] === "string" ? payload["notes"] : "",
          priority: payload["priority"] ?? "normal",
          ownerId,
          held,
          ...(typeof payload["wikiPath"] === "string" && payload["wikiPath"].trim()
            ? { wikiPath: payload["wikiPath"].trim() }
            : {}),
        });
        if (ownerId && !held) {
          void drainOwnerQueueIfIdle(ownerId);
        }
        return {
          ok: true,
          message: `Created task ${task.id}: ${task.title}`,
          data: { task },
          refresh: true,
        };
      });

      api.registerAction("enqueue", async (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        const text = String(payload["text"] ?? payload["title"] ?? "").trim();
        if (!text) return { ok: false, message: "text is required" };
        const held = payload["held"] === true;
        const ephemeral = payload["ephemeral"] !== false;
        const attachments = Array.isArray(payload["attachments"])
          ? payload["attachments"].filter((b): b is BlobHash => isBlobHash(b))
          : [];
        const task = createTask({
          title: text,
          ownerId,
          held,
          ephemeral,
          attachments,
          ...(typeof payload["notes"] === "string" ? { notes: payload["notes"] } : {}),
        });
        let dispatched = false;
        if (!held && !isOwnerBusy(ownerId) && !hasPendingOwnerInteraction(ownerId)) {
          const drained = await drainOwnerQueueIfIdle(ownerId);
          if (stopped) {
            return { ok: false, message: "Tasks extension is shutting down", refresh: false };
          }
          dispatched = drained?.id === task.id;
        }
        if (stopped) {
          return { ok: false, message: "Tasks extension is shutting down", refresh: false };
        }
        return {
          ok: true,
          message: dispatched
            ? `Dispatched immediately (${task.id}).`
            : held
              ? `Held in queue (${task.id}).`
              : `Queued on ${ownerId} (${task.id}).`,
          data: { task, dispatched, queue: getOwnerQueuePayload(ownerId) },
          refresh: true,
        };
      });

      api.registerAction("queue_state", (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        return { ok: true, data: getOwnerQueuePayload(ownerId) };
      });

      const staleRequest = (id: string, expected: unknown) => {
        if (expected === undefined) return false;
        const task = getTask(id);
        return task?.state !== "needs_you" || task.updatedAt !== expected;
      };

      api.registerAction("run_now", async (payload) => {
        const id = String(payload["id"] ?? "").trim();
        if (staleRequest(id, payload["expectedRequest"]))
          return { ok: false, message: "Task request changed" };
        if (!id) return { ok: false, message: "id is required" };
        const res = await runTaskNow(id, "main");
        if (stopped) {
          return { ok: false, message: "Tasks extension is shutting down", refresh: false };
        }
        return {
          ok: true,
          message: res.dispatched
            ? `Running ${res.task.id} now.`
            : `Promoted ${res.task.id} to run next once current turn finishes.`,
          data: res,
          refresh: true,
        };
      });

      api.registerAction("toggle_hold", (payload) => {
        const id = String(payload["id"] ?? "").trim();
        const cur = getTask(id);
        if (!cur) return { ok: false, message: `Task not found: ${id}` };
        const held = typeof payload["held"] === "boolean" ? payload["held"] : !cur.held;
        const updated = updateTask(id, { held });
        return {
          ok: true,
          message: updated.held ? `Held ${id}.` : `Released hold on ${id}.`,
          data: { task: updated },
          refresh: true,
        };
      });

      api.registerAction("move_up", (payload) => {
        const ok = reorderQueuedTask(String(payload["id"] ?? ""), -1);
        return { ok, message: ok ? "Moved task up." : "Already at top of queue.", refresh: true };
      });

      api.registerAction("move_down", (payload) => {
        const ok = reorderQueuedTask(String(payload["id"] ?? ""), 1);
        return {
          ok,
          message: ok ? "Moved task down." : "Already at bottom of queue.",
          refresh: true,
        };
      });

      api.registerAction("mark_done", (payload) => {
        const id = String(payload["id"] ?? "").trim();
        if (staleRequest(id, payload["expectedRequest"]))
          return { ok: false, message: "Task request changed" };
        const updated = updateTask(id, { state: "done" });
        return {
          ok: true,
          message: `Marked ${updated.id} done.`,
          data: { task: updated },
          refresh: true,
        };
      });

      api.registerAction("reopen", (payload) => {
        const id = String(payload["id"] ?? "").trim();
        const updated = updateTask(id, { state: "open", claimedBy: null });
        return {
          ok: true,
          message: `Reopened ${updated.id}.`,
          data: { task: updated },
          refresh: true,
        };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "").trim();
        deleteTask(id);
        return { ok: true, message: `Deleted ${id}.`, refresh: true };
      });

      api.registerAction("toggle_pause", (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        const cur = getQueueSettings(ownerId);
        const shouldPause =
          typeof payload["paused"] === "boolean"
            ? payload["paused"]
            : cur.autoAdvance && !cur.pausedReason;
        const next = saveQueueSettings(ownerId, {
          autoAdvance: !shouldPause,
          pausedReason: shouldPause ? String(payload["reason"] ?? "Paused by user") : null,
        });
        emitChanged();
        if (!shouldPause) {
          void drainOwnerQueueIfIdle(ownerId);
        }
        return {
          ok: true,
          message: shouldPause ? `Paused queue on ${ownerId}.` : `Resumed queue on ${ownerId}.`,
          data: { settings: next },
          refresh: true,
        };
      });

      api.registerAction("set_auto_advance", (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        const cur = getQueueSettings(ownerId);
        let autoAdvance: boolean;
        if (typeof payload["autoAdvance"] === "boolean") {
          autoAdvance = payload["autoAdvance"];
        } else if (typeof payload["enabled"] === "boolean") {
          autoAdvance = payload["enabled"];
        } else if (typeof payload["paused"] === "boolean") {
          autoAdvance = !payload["paused"];
        } else {
          autoAdvance = !cur.autoAdvance;
        }
        const next = saveQueueSettings(ownerId, {
          autoAdvance,
          pausedReason: autoAdvance ? null : String(payload["reason"] ?? "Paused by user"),
        });
        emitChanged();
        if (autoAdvance) {
          void drainOwnerQueueIfIdle(ownerId);
        }
        return {
          ok: true,
          message: autoAdvance
            ? `Enabled auto-advance on ${ownerId}.`
            : `Paused auto-advance on ${ownerId}.`,
          data: { settings: next },
          refresh: true,
        };
      });

      api.registerAction("toggle_auto_pull", (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        const cur = getQueueSettings(ownerId);
        const enabled =
          typeof payload["enabled"] === "boolean" ? payload["enabled"] : !cur.autoPullGlobal;
        const next = saveQueueSettings(ownerId, { autoPullGlobal: enabled });
        emitChanged();
        if (enabled) {
          void drainOwnerQueueIfIdle(ownerId);
        }
        return {
          ok: true,
          message: enabled
            ? `Enabled automatic global task pull on ${ownerId}.`
            : `Disabled automatic global task pull on ${ownerId}.`,
          data: { settings: next },
          refresh: true,
        };
      });

      // -----------------------------------------------------------------------
      // First-class CLI (`fk tasks ...`)
      // -----------------------------------------------------------------------
      api.registerCommand(
        {
          name: "tasks",
          description: "Manage global tasks, the main input queue, holds, and agent task pulling",
          usage:
            "fk tasks [list [--all] | add <title> [--notes N] [--priority urgent|high|normal|low] [--queue] [--hold] [--wiki /p] | pull | queue [list | add <text> | hold <text> | pause | resume] | run <id> | done <id> | hold <id> | unhold <id> | delete <id>]",
        },
        async (args) => {
          const sub = args[0] ?? "list";

          if (sub === "add" && args[1]) {
            const titleParts: string[] = [];
            let notes = "";
            let priority: string = "normal";
            let queueOnMain = false;
            let held = false;
            let wikiPath: string | undefined;
            for (let i = 1; i < args.length; i++) {
              const a = args[i]!;
              if (a === "--notes" && args[i + 1]) notes = args[++i]!;
              else if (a === "--priority" && args[i + 1]) priority = args[++i]!;
              else if (a === "--queue") queueOnMain = true;
              else if (a === "--hold") {
                queueOnMain = true;
                held = true;
              } else if (a === "--wiki" && args[i + 1]) wikiPath = args[++i]!;
              else titleParts.push(a);
            }
            const task = createTask({
              title: titleParts.join(" "),
              notes,
              priority,
              ownerId: queueOnMain ? "main" : null,
              held,
              ...(wikiPath ? { wikiPath } : {}),
            });
            if (queueOnMain && !held) {
              void drainOwnerQueueIfIdle("main");
            }
            return {
              ok: true,
              output: `Created ${task.id} [${formatPriorityLabel(task.priority)}${held ? ", held" : ""}${queueOnMain ? ", queued on main" : ", global pool"}]: ${task.title}`,
              data: { task },
            };
          }

          if (sub === "pull") {
            const res = pullNextTask("main");
            return {
              ok: true,
              output: res.task
                ? `Claimed ${res.task.id} [${formatPriorityLabel(res.task.priority)}]: ${res.task.title}`
                : "No ready tasks available to pull.",
              data: res,
            };
          }

          if (sub === "queue") {
            const qSub = args[1] ?? "list";
            if (qSub === "pause") {
              saveQueueSettings("main", { autoAdvance: false, pausedReason: "Paused via CLI" });
              emitChanged();
              return { ok: true, output: "Paused main input queue." };
            }
            if (qSub === "resume") {
              saveQueueSettings("main", { autoAdvance: true, pausedReason: null });
              emitChanged();
              void drainOwnerQueueIfIdle("main");
              return { ok: true, output: "Resumed main input queue." };
            }
            if ((qSub === "add" || qSub === "hold") && args[2]) {
              const text = args.slice(2).join(" ");
              const held = qSub === "hold";
              const task = createTask({ title: text, ownerId: "main", held, ephemeral: true });
              if (!held) void drainOwnerQueueIfIdle("main");
              return {
                ok: true,
                output: held ? `Held ${task.id} in main queue.` : `Queued ${task.id} on main.`,
                data: { task },
              };
            }
            const payload = getOwnerQueuePayload("main");
            if (payload.items.length === 0) {
              return {
                ok: true,
                output: `Main queue empty (${payload.settings.pausedReason ? `paused: ${payload.settings.pausedReason}` : "auto-advance on"}, ${payload.globalReadyCount} global ready).`,
              };
            }
            return {
              ok: true,
              output: payload.items
                .map((t, i) => `${i + 1}. ${t.id}  ${t.held ? "[held] " : ""}${t.title}`)
                .join("\n"),
              data: payload,
            };
          }

          if (sub === "run" && args[1]) {
            const res = await runTaskNow(args[1]!, "main");
            if (stopped) {
              return { ok: false, output: "Tasks extension is shutting down." };
            }
            return {
              ok: true,
              output: res.dispatched
                ? `Running ${res.task.id} now.`
                : `Promoted ${res.task.id} to run next.`,
              data: res,
            };
          }
          if (sub === "done" && args[1]) {
            const t = updateTask(args[1]!, { state: "done" });
            return { ok: true, output: `Marked ${t.id} done.` };
          }
          if (sub === "open" && args[1]) {
            const t = updateTask(args[1]!, { state: "open", claimedBy: null });
            return { ok: true, output: `Reopened ${t.id}.` };
          }
          if (sub === "hold" && args[1]) {
            const t = updateTask(args[1]!, { held: true });
            return { ok: true, output: `Held ${t.id}.` };
          }
          if (sub === "unhold" && args[1]) {
            const t = updateTask(args[1]!, { held: false });
            return { ok: true, output: `Unheld ${t.id}.` };
          }
          if (sub === "delete" && args[1]) {
            const ok = deleteTask(args[1]!);
            return { ok, output: ok ? `Deleted ${args[1]}.` : `Task not found: ${args[1]}` };
          }

          const includeDone = args.includes("--all");
          const rows = listTasks({ includeDone });
          if (rows.length === 0) return { ok: true, output: "No tasks." };
          return {
            ok: true,
            output: rows
              .map(
                (t) =>
                  `${t.id}  [${t.state}${t.held ? ",held" : ""}]  ${formatPriorityLabel(t.priority).padEnd(6)}  ${(t.ownerId ?? "global").padEnd(8)}  ${t.title}`,
              )
              .join("\n"),
            data: { tasks: rows },
          };
        },
      );
    },
  };
}
