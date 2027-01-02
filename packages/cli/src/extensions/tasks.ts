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
import { isBlobHash } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import { topicsStoreFor } from "./topics.js";

export interface EnqueueMessageInput {
  readonly text: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly attachmentBlobs?: readonly BlobHash[];
  readonly replyToEntryId?: string;
  readonly replyToAttentionId?: string;
  readonly quotedText?: string;
  readonly held?: boolean;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
}

export interface TasksStoreHandle {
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
  ungroupQueuedMessages(input: {
    readonly id?: string;
    readonly groupId?: string;
    readonly ownerId?: OwnerId;
  }): {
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

export type QueuedMessageState = "open" | "in_progress";

export interface TaskMessageMeta {
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly replyToEntryId?: string;
  readonly replyToAttentionId?: string;
  readonly quotedText?: string;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
}

export interface QueuedMessageRecord {
  readonly id: string;
  readonly ownerId: OwnerId;
  readonly text: string;
  readonly state: QueuedMessageState;
  readonly queueOrder: number;
  readonly held: boolean;
  readonly attachments: readonly BlobHash[];
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningLevel?: string;
  readonly replyToEntryId?: string;
  readonly replyToAttentionId?: string;
  readonly quotedText?: string;
  readonly groupId?: string;
  readonly topicId?: string;
  readonly triageDecision?: QueuedTriageDecision;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OwnerQueueSettings {
  readonly ownerId: OwnerId;
  readonly autoAdvance: boolean;
  readonly pausedReason: string | null;
  readonly activeTaskId: string | null;
}

interface RawQueuedRow {
  id: string;
  owner_id: string;
  text: string;
  state: QueuedMessageState;
  queue_order: number;
  held: number;
  attachments_json: string;
  meta_json: string;
  created_at: string;
  updated_at: string;
}

interface RawLegacyTaskRow {
  id: string;
  title: string;
  notes: string;
  owner_id: string;
  queue_order: number | null;
  held: number;
  attachments_json: string;
  meta_json?: string | null;
  created_at: string;
  updated_at: string;
}

interface RawQueueSettingsRow {
  owner_id: string;
  auto_advance: number;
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
      ...(typeof rec["replyToAttentionId"] === "string" &&
      rec["replyToAttentionId"].trim().length > 0
        ? { replyToAttentionId: rec["replyToAttentionId"].trim() }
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

function sanitizeMeta(meta?: TaskMessageMeta): TaskMessageMeta {
  if (!meta) return {};
  const sanitizedTriage =
    meta.triageDecision !== undefined ? sanitizeTriageDecision(meta.triageDecision) : undefined;
  return {
    ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    ...(meta.reasoningLevel !== undefined ? { reasoningLevel: meta.reasoningLevel } : {}),
    ...(meta.replyToEntryId !== undefined ? { replyToEntryId: meta.replyToEntryId } : {}),
    ...(meta.replyToAttentionId !== undefined
      ? { replyToAttentionId: meta.replyToAttentionId }
      : {}),
    ...(meta.quotedText !== undefined ? { quotedText: meta.quotedText.slice(0, 500) } : {}),
    ...(meta.groupId !== undefined && meta.groupId.trim().length > 0
      ? { groupId: meta.groupId.trim().slice(0, 64) }
      : {}),
    ...(meta.topicId !== undefined && meta.topicId.trim().length > 0
      ? { topicId: meta.topicId.trim() }
      : {}),
    ...(sanitizedTriage !== undefined ? { triageDecision: sanitizedTriage } : {}),
  };
}

function extractMeta(item: QueuedMessageRecord): TaskMessageMeta {
  return {
    ...(item.provider !== undefined ? { provider: item.provider } : {}),
    ...(item.model !== undefined ? { model: item.model } : {}),
    ...(item.reasoningLevel !== undefined ? { reasoningLevel: item.reasoningLevel } : {}),
    ...(item.replyToEntryId !== undefined ? { replyToEntryId: item.replyToEntryId } : {}),
    ...(item.replyToAttentionId !== undefined
      ? { replyToAttentionId: item.replyToAttentionId }
      : {}),
    ...(item.quotedText !== undefined ? { quotedText: item.quotedText } : {}),
    ...(item.groupId !== undefined ? { groupId: item.groupId } : {}),
    ...(item.topicId !== undefined ? { topicId: item.topicId } : {}),
    ...(item.triageDecision !== undefined ? { triageDecision: item.triageDecision } : {}),
  };
}

function hydrateQueued(r: RawQueuedRow): QueuedMessageRecord {
  const meta = parseMetaJson(r.meta_json);
  let rawAttachments: string[] = [];
  try {
    const parsed = JSON.parse(r.attachments_json) as unknown;
    if (Array.isArray(parsed)) {
      rawAttachments = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    rawAttachments = [];
  }
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    text: r.text,
    state: r.state,
    queueOrder: r.queue_order,
    held: r.held === 1,
    attachments: rawAttachments.filter((b): b is BlobHash => isBlobHash(b)),
    ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
    ...(meta.model !== undefined ? { model: meta.model } : {}),
    ...(meta.reasoningLevel !== undefined ? { reasoningLevel: meta.reasoningLevel } : {}),
    ...(meta.replyToEntryId !== undefined ? { replyToEntryId: meta.replyToEntryId } : {}),
    ...(meta.replyToAttentionId !== undefined
      ? { replyToAttentionId: meta.replyToAttentionId }
      : {}),
    ...(meta.quotedText !== undefined ? { quotedText: meta.quotedText } : {}),
    ...(meta.groupId !== undefined ? { groupId: meta.groupId } : {}),
    ...(meta.topicId !== undefined ? { topicId: meta.topicId } : {}),
    ...(meta.triageDecision !== undefined ? { triageDecision: meta.triageDecision } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toQueuedMessageItem(item: QueuedMessageRecord): QueuedMessageItem {
  return {
    id: item.id,
    text: item.text,
    createdAt: item.createdAt,
    ...(item.reasoningLevel !== undefined ? { reasoningLevel: item.reasoningLevel } : {}),
    ...(item.attachments.length > 0 ? { attachments: item.attachments } : {}),
    ...(item.replyToEntryId !== undefined ? { replyToEntryId: item.replyToEntryId } : {}),
    ...(item.replyToAttentionId !== undefined
      ? { replyToAttentionId: item.replyToAttentionId }
      : {}),
    ...(item.quotedText !== undefined ? { quotedText: item.quotedText } : {}),
    ...(item.held ? { held: true } : {}),
    ...(item.groupId !== undefined ? { groupId: item.groupId } : {}),
    ...(item.topicId !== undefined ? { topicId: item.topicId } : {}),
    ...(item.triageDecision !== undefined ? { triageDecision: item.triageDecision } : {}),
  };
}

function rollbackQuietly(db: ReturnType<ExtensionApi["openSqlite"]>): void {
  try {
    db.exec("ROLLBACK");
  } catch (err) {
    // Transaction may already be aborted by SQLite after a constraint/I/O error.
    if (err instanceof Error && err.message.includes("no transaction is active")) return;
    console.warn("[tasks] rollback failed:", err);
  }
}

/**
 * Ensures the clean `queued_messages` and `queue_settings` schema exists and atomically
 * migrates any legacy `tasks` table inside a single `BEGIN IMMEDIATE ... COMMIT` transaction.
 *
 * Legacy durable task-pool rows (`ephemeral = 0` or `owner_id IS NULL`) and closed rows are
 * intentionally dropped; only open composer follow-ups (`owner_id IS NOT NULL AND ephemeral = 1
 * AND state = 'open'`) carry over so old backlog items never leak into composer trays.
 */
function initializeAndMigrateQueueDb(db: ReturnType<ExtensionApi["openSqlite"]>): void {
  const hasTable = (name: string): boolean => {
    const row = db
      .prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { hit: number } | undefined;
    return row !== undefined;
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS queued_messages (
        id               TEXT PRIMARY KEY,
        owner_id         TEXT NOT NULL,
        text             TEXT NOT NULL,
        state            TEXT NOT NULL CHECK (state IN ('open', 'in_progress')) DEFAULT 'open',
        queue_order      INTEGER NOT NULL DEFAULT 0,
        held             INTEGER NOT NULL DEFAULT 0,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        meta_json        TEXT NOT NULL DEFAULT '{}',
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_queued_messages_owner
        ON queued_messages(owner_id, state, held, queue_order, created_at);
    `);

    if (hasTable("tasks")) {
      const legacyCols = db.prepare("PRAGMA table_info(tasks)").all() as unknown as {
        name: string;
      }[];
      const hasMetaJson = legacyCols.some((c) => c.name === "meta_json");
      const metaSelect = hasMetaJson ? "meta_json" : "'{}' AS meta_json";
      const rows = db
        .prepare(
          `SELECT id, title, notes, owner_id, queue_order, held, attachments_json, ${metaSelect},
                  created_at, updated_at
           FROM tasks
           WHERE owner_id IS NOT NULL AND ephemeral = 1 AND state = 'open'
           ORDER BY owner_id ASC, COALESCE(queue_order, 999999999) ASC, priority ASC, created_at ASC`,
        )
        .all() as unknown as RawLegacyTaskRow[];

      const insertStmt = db.prepare(
        `INSERT OR IGNORE INTO queued_messages (
           id, owner_id, text, state, queue_order, held, attachments_json, meta_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
      );
      const nextOrderByOwner = new Map<string, number>();
      for (const r of rows) {
        const ord = nextOrderByOwner.get(r.owner_id) ?? 0;
        nextOrderByOwner.set(r.owner_id, ord + 1);
        const text = r.notes && r.notes.length > 0 ? `${r.title}\n\n${r.notes}` : r.title;
        insertStmt.run(
          r.id,
          r.owner_id,
          text,
          ord,
          r.held === 1 ? 1 : 0,
          r.attachments_json || "[]",
          r.meta_json || "{}",
          r.created_at,
          r.updated_at,
        );
      }
      // Dropping the table also removes all legacy indexes (idx_tasks_queue, idx_tasks_pool, etc.).
      db.exec("DROP TABLE tasks");
    }

    if (!hasTable("queue_settings")) {
      db.exec(`
        CREATE TABLE queue_settings (
          owner_id       TEXT PRIMARY KEY,
          auto_advance   INTEGER NOT NULL DEFAULT 1,
          paused_reason  TEXT NULL,
          active_task_id TEXT NULL
        );
      `);
    } else {
      const settingsCols = db.prepare("PRAGMA table_info(queue_settings)").all() as unknown as {
        name: string;
      }[];
      if (settingsCols.some((c) => c.name === "auto_pull_global")) {
        db.exec(`
          CREATE TABLE queue_settings_new (
            owner_id       TEXT PRIMARY KEY,
            auto_advance   INTEGER NOT NULL DEFAULT 1,
            paused_reason  TEXT NULL,
            active_task_id TEXT NULL
          );
          INSERT INTO queue_settings_new (owner_id, auto_advance, paused_reason, active_task_id)
          SELECT owner_id,
                 auto_advance,
                 paused_reason,
                 CASE
                   WHEN active_task_id IS NOT NULL
                    AND EXISTS (SELECT 1 FROM queued_messages WHERE id = queue_settings.active_task_id)
                   THEN active_task_id
                   ELSE NULL
                 END
          FROM queue_settings;
          DROP TABLE queue_settings;
          ALTER TABLE queue_settings_new RENAME TO queue_settings;
        `);
      } else {
        db.exec(`
          UPDATE queue_settings
          SET active_task_id = NULL
          WHERE active_task_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM queued_messages WHERE id = queue_settings.active_task_id)
        `);
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    rollbackQuietly(db);
    throw err;
  }
}

/**
 * Built-in `tasks` extension — per-owner composer send-next message queue.
 *
 * Keeps queued and held chat messages isolated per owner (`main` or a thread ID) with
 * reorder, batch grouping, fork-now, send-now preemption, and pause/resume auto-advance.
 * Deferred multi-step work lives in Projects, Pages, or scheduled wakeups — there is no
 * global backlog or agent claiming pool.
 */
export function createTasksExtension(): PitchforkExtension {
  return {
    id: "tasks",
    name: "Composer Queue",
    version: "0.2.0",
    description:
      "Per-owner composer send-next message queue with hold, reorder, grouping, and auto-advance.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("tasks");
      initializeAndMigrateQueueDb(db);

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
              "Automatically send the next unheld queued message when Main or a Worker becomes idle.",
            type: "boolean",
            default: true,
          },
        ],
        "Default composer queue auto-advance behavior stored in settings.json.",
      );

      api.settings.onChange(() => {
        api.emitUpdate("tasks");
        api.emitUpdate("queue");
      });

      const listOwnerQueue = (ownerId: OwnerId): QueuedMessageRecord[] => {
        if (stopped) return [];
        const rows = db
          .prepare(
            `SELECT * FROM queued_messages
             WHERE owner_id = ? AND state = 'open'
             ORDER BY queue_order ASC, created_at ASC`,
          )
          .all(ownerId) as unknown as RawQueuedRow[];
        return rows.map(hydrateQueued);
      };

      const listQueuedMessages = (ownerId: OwnerId): QueuedMessageItem[] => {
        if (stopped) return [];
        return listOwnerQueue(ownerId).map(toQueuedMessageItem);
      };

      const listAllQueuedMessages = (): Record<string, QueuedMessageItem[]> => {
        if (stopped) return {};
        const rows = db
          .prepare(
            `SELECT * FROM queued_messages
             WHERE state = 'open'
             ORDER BY owner_id ASC, queue_order ASC, created_at ASC`,
          )
          .all() as unknown as RawQueuedRow[];
        const out: Record<string, QueuedMessageItem[]> = {};
        for (const raw of rows) {
          const item = hydrateQueued(raw);
          const list = out[item.ownerId] ?? [];
          list.push(toQueuedMessageItem(item));
          out[item.ownerId] = list;
        }
        return out;
      };

      const hasUnheldQueuedMessages = (ownerId: OwnerId): boolean => {
        if (stopped) return false;
        const row = db
          .prepare(
            "SELECT 1 AS hit FROM queued_messages WHERE owner_id = ? AND state = 'open' AND held = 0 LIMIT 1",
          )
          .get(ownerId) as { hit: number } | undefined;
        return row !== undefined;
      };

      const emitChanged = (affectedOwners?: readonly (OwnerId | null | undefined)[]) => {
        if (stopped) return;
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

      const getMessage = (id: string, ownerId?: OwnerId): QueuedMessageRecord | null => {
        if (stopped) return null;
        const row = (
          ownerId
            ? db
                .prepare("SELECT * FROM queued_messages WHERE id = ? AND owner_id = ?")
                .get(id, ownerId)
            : db.prepare("SELECT * FROM queued_messages WHERE id = ?").get(id)
        ) as RawQueuedRow | undefined;
        return row ? hydrateQueued(row) : null;
      };

      const getQueueSettings = (ownerId: OwnerId): OwnerQueueSettings => {
        if (stopped) {
          return {
            ownerId,
            autoAdvance: false,
            pausedReason: "shutting down",
            activeTaskId: null,
          };
        }
        const defaults = api.settings.get<{ autoAdvance?: boolean }>();
        const row = db.prepare("SELECT * FROM queue_settings WHERE owner_id = ?").get(ownerId) as
          | RawQueueSettingsRow
          | undefined;
        if (!row) {
          return {
            ownerId,
            autoAdvance: defaults.autoAdvance !== false,
            pausedReason: null,
            activeTaskId: null,
          };
        }
        return {
          ownerId: row.owner_id as OwnerId,
          autoAdvance: row.auto_advance === 1,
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
          pausedReason: patch.pausedReason !== undefined ? patch.pausedReason : cur.pausedReason,
          activeTaskId: patch.activeTaskId !== undefined ? patch.activeTaskId : cur.activeTaskId,
        };
        db.prepare(
          `INSERT INTO queue_settings (owner_id, auto_advance, paused_reason, active_task_id)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(owner_id) DO UPDATE SET
             auto_advance = excluded.auto_advance,
             paused_reason = excluded.paused_reason,
             active_task_id = excluded.active_task_id`,
        ).run(ownerId, next.autoAdvance ? 1 : 0, next.pausedReason, next.activeTaskId);
        return next;
      };

      const nextQueueOrder = (ownerId: OwnerId): number => {
        const row = db
          .prepare(
            "SELECT COALESCE(MAX(queue_order), -1) + 1 AS next_ord FROM queued_messages WHERE owner_id = ? AND state = 'open'",
          )
          .get(ownerId) as { next_ord: number } | undefined;
        return row?.next_ord ?? 0;
      };

      const isOwnerBusy = (ownerId: OwnerId): boolean => {
        return api.runtime.listActiveTurns().some((t) => t.ownerId === ownerId);
      };

      const createMessage = (input: {
        readonly ownerId: OwnerId;
        readonly text: string;
        readonly held?: boolean;
        readonly attachments?: readonly BlobHash[];
        readonly queueOrder?: number;
        readonly meta?: TaskMessageMeta;
      }): QueuedMessageRecord => {
        const cleanText = input.text.trim();
        if (!cleanText) throw new Error("text is required");
        const id = `msg_${crypto.randomBytes(6).toString("hex")}`;
        const queueOrder =
          input.queueOrder !== undefined ? input.queueOrder : nextQueueOrder(input.ownerId);
        const attachments = (input.attachments ?? []).filter((b): b is BlobHash => isBlobHash(b));
        const cleanMeta = sanitizeMeta(input.meta);
        const now = new Date().toISOString();

        db.prepare(
          `INSERT INTO queued_messages (
             id, owner_id, text, state, queue_order, held, attachments_json, meta_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.ownerId,
          cleanText,
          queueOrder,
          input.held ? 1 : 0,
          JSON.stringify(attachments),
          JSON.stringify(cleanMeta),
          now,
          now,
        );

        emitChanged([input.ownerId]);
        return getMessage(id)!;
      };

      const updateMessage = (
        id: string,
        patch: {
          readonly text?: string;
          readonly held?: boolean;
          readonly queueOrder?: number;
          readonly state?: QueuedMessageState;
          readonly skipDrain?: boolean;
        },
      ): QueuedMessageRecord => {
        const cur = getMessage(id);
        if (!cur) throw new Error(`Queued message not found: ${id}`);

        const nextText = patch.text !== undefined ? patch.text.trim() || cur.text : cur.text;
        const nextHeld = patch.held !== undefined ? patch.held : cur.held;
        const nextOrder = patch.queueOrder !== undefined ? patch.queueOrder : cur.queueOrder;
        const nextState = patch.state ?? cur.state;
        const now = new Date().toISOString();

        db.prepare(
          `UPDATE queued_messages
           SET text = ?, held = ?, queue_order = ?, state = ?, updated_at = ?
           WHERE id = ?`,
        ).run(nextText, nextHeld ? 1 : 0, nextOrder, nextState, now, id);

        const updated = getMessage(id)!;
        emitChanged([updated.ownerId]);

        if (
          !stopped &&
          cur.held &&
          patch.held === false &&
          updated.ownerId === "main" &&
          nextState === "open"
        ) {
          api.runtime.notifyMainHumanQueued();
        }

        if (!patch.skipDrain && patch.held === false) {
          void drainOwnerQueueIfIdle(updated.ownerId);
        }
        return updated;
      };

      const deleteMessage = (id: string): boolean => {
        const existing = getMessage(id);
        const info = db.prepare("DELETE FROM queued_messages WHERE id = ?").run(id);
        if (existing) {
          if (existing.groupId) {
            const remaining = listOwnerQueue(existing.ownerId).filter(
              (m) => m.groupId === existing.groupId,
            );
            if (remaining.length === 1) {
              const lone = remaining[0]!;
              const { groupId: _removed, ...rest } = extractMeta(lone);
              db.prepare(
                "UPDATE queued_messages SET meta_json = ?, updated_at = ? WHERE id = ?",
              ).run(JSON.stringify(rest), new Date().toISOString(), lone.id);
            }
          }
          emitChanged([existing.ownerId]);
        }
        return Number(info.changes ?? 0) > 0;
      };

      const mergeBatchMetadata = (items: readonly QueuedMessageRecord[]) => {
        const prompt = items.map((i) => i.text).join("\n\n");
        const seenBlobs = new Set<BlobHash>();
        const attachments: BlobHash[] = [];
        let provider: string | undefined;
        let model: string | undefined;
        let reasoningLevel: string | undefined;
        let replyToEntryId: string | undefined;
        let replyToAttentionId: string | undefined;
        let quotedText: string | undefined;
        let topicId: string | undefined;
        for (const item of items) {
          for (const blob of item.attachments) {
            if (!seenBlobs.has(blob)) {
              seenBlobs.add(blob);
              attachments.push(blob);
            }
          }
          if (provider === undefined && item.provider !== undefined) provider = item.provider;
          if (model === undefined && item.model !== undefined) model = item.model;
          if (reasoningLevel === undefined && item.reasoningLevel !== undefined) {
            reasoningLevel = item.reasoningLevel;
          }
          if (replyToEntryId === undefined && item.replyToEntryId !== undefined) {
            replyToEntryId = item.replyToEntryId;
          }
          if (replyToAttentionId === undefined && item.replyToAttentionId !== undefined) {
            replyToAttentionId = item.replyToAttentionId;
          }
          if (quotedText === undefined && item.quotedText !== undefined) {
            quotedText = item.quotedText;
          }
          if (topicId === undefined) {
            const candidate = item.topicId ?? item.triageDecision?.topicId;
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
          replyToAttentionId,
          quotedText,
          topicId,
        };
      };

      const claimNextBatch = (
        ownerId: OwnerId,
        opts?: { readonly itemId?: string; readonly includeGroup?: boolean },
      ): QueuedMessageRecord[] => {
        const includeGroup = opts?.includeGroup !== false;
        let claimed: QueuedMessageRecord[] = [];

        db.exec("BEGIN IMMEDIATE");
        try {
          const candidates = (opts?.itemId
            ? db
                .prepare(
                  "SELECT * FROM queued_messages WHERE id = ? AND owner_id = ? AND state = 'open'",
                )
                .all(opts.itemId, ownerId)
            : db
                .prepare(
                  `SELECT * FROM queued_messages
                   WHERE owner_id = ? AND state = 'open' AND held = 0
                   ORDER BY queue_order ASC, created_at ASC
                   LIMIT 1`,
                )
                .all(ownerId)) as unknown as RawQueuedRow[];

          if (candidates.length > 0) {
            const pick = hydrateQueued(candidates[0]!);
            let batch: QueuedMessageRecord[] = [pick];
            if (includeGroup && pick.groupId) {
              const members = listOwnerQueue(ownerId).filter(
                (m) => m.groupId === pick.groupId && (!m.held || m.id === pick.id),
              );
              if (members.length > 0) batch = members;
            }
            const now = new Date().toISOString();
            const claimStmt = db.prepare(
              `UPDATE queued_messages SET state = 'in_progress', held = 0, updated_at = ?
               WHERE id = ? AND state = 'open'`,
            );
            const claimedNow: QueuedMessageRecord[] = [];
            for (const member of batch) {
              const info = claimStmt.run(now, member.id);
              if (Number(info.changes ?? 0) > 0) {
                const fresh = getMessage(member.id);
                if (fresh) claimedNow.push(fresh);
              }
            }
            claimed = claimedNow;
          }
          db.exec("COMMIT");
        } catch (err) {
          rollbackQuietly(db);
          throw err;
        }

        if (claimed.length > 0) {
          emitChanged([ownerId]);
        }
        return claimed;
      };

      const dispatchBatchToOwner = async (
        ownerId: OwnerId,
        batch: readonly QueuedMessageRecord[],
      ): Promise<void> => {
        if (stopped || batch.length === 0) return;
        const primary = batch[0]!;
        const merged = mergeBatchMetadata(batch);
        activeBatchIdsByOwner.set(
          ownerId,
          batch.map((m) => m.id),
        );
        saveQueueSettings(ownerId, { activeTaskId: primary.id, pausedReason: null });
        emitChanged([ownerId]);
        const sendOpts = {
          ...(merged.provider !== undefined ? { provider: merged.provider } : {}),
          ...(merged.model !== undefined ? { model: merged.model } : {}),
          ...(merged.reasoningLevel !== undefined ? { reasoningLevel: merged.reasoningLevel } : {}),
          ...(merged.attachments.length > 0 ? { attachmentBlobs: merged.attachments } : {}),
          ...(merged.replyToEntryId !== undefined ? { replyToEntryId: merged.replyToEntryId } : {}),
          ...(ownerId === "main" && merged.replyToAttentionId !== undefined
            ? { replyToAttentionId: merged.replyToAttentionId }
            : {}),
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
          const delStmt = db.prepare(
            "DELETE FROM queued_messages WHERE id = ? AND state = 'in_progress'",
          );
          for (const item of batch) {
            delStmt.run(item.id);
          }
          if (getQueueSettings(ownerId).activeTaskId === primary.id) {
            saveQueueSettings(ownerId, { activeTaskId: null });
          }
          activeBatchIdsByOwner.delete(ownerId);
          emitChanged([ownerId]);
        } catch (err) {
          activeBatchIdsByOwner.delete(ownerId);
          if (stopped) return;
          const now = new Date().toISOString();
          const resetStmt = db.prepare(
            "UPDATE queued_messages SET state = 'open', updated_at = ? WHERE id = ? AND state = 'in_progress'",
          );
          for (const item of batch) {
            resetStmt.run(now, item.id);
          }
          saveQueueSettings(ownerId, {
            activeTaskId: null,
            pausedReason: err instanceof Error ? err.message.slice(0, 160) : String(err),
          });
          emitChanged([ownerId]);
        } finally {
          preemptingOwners.delete(ownerId);
        }
      };

      const drainOwnerQueueIfIdle = async (
        ownerId: OwnerId,
      ): Promise<QueuedMessageRecord | null> => {
        if (stopped || drainingOwners.has(ownerId)) return null;
        if (ownerId === "main" && !api.runtime.canDrainMainTasks()) return null;
        if (isOwnerBusy(ownerId)) return null;
        if (ownerId !== "main") {
          const t = api.runtime.store.ledger.getThread(ownerId as ThreadId);
          if (!t || t.status === "landed" || t.status === "discarded") return null;
        }

        const settings = getQueueSettings(ownerId);
        if (!settings.autoAdvance || settings.pausedReason) return null;

        drainingOwners.add(ownerId);
        let picked: QueuedMessageRecord[] = [];
        try {
          picked = claimNextBatch(ownerId, { includeGroup: true });
        } finally {
          drainingOwners.delete(ownerId);
        }

        if (picked.length === 0 || stopped) return null;
        void trackDispatch(dispatchBatchToOwner(ownerId, picked));
        return picked[0]!;
      };

      const sendItemNow = async (
        itemId: string,
        fallbackOwner: OwnerId = "main",
      ): Promise<{
        readonly dispatched: boolean;
        readonly steered: boolean;
        readonly batchSize: number;
        readonly item: QueuedMessageRecord;
      }> => {
        const cur = getMessage(itemId);
        if (!cur) throw new Error(`Queued message not found: ${itemId}`);
        const targetOwner = cur.ownerId ?? fallbackOwner;
        const minRow = db
          .prepare(
            "SELECT COALESCE(MIN(queue_order), 0) AS min_ord FROM queued_messages WHERE owner_id = ? AND state = 'open'",
          )
          .get(targetOwner) as { min_ord: number } | undefined;
        const frontOrder = (minRow?.min_ord ?? 0) - 1;

        const promoted = updateMessage(cur.id, {
          state: "open",
          held: false,
          queueOrder: frontOrder,
          skipDrain: true,
        });
        saveQueueSettings(targetOwner, { pausedReason: null });

        const batch = claimNextBatch(targetOwner, { itemId: promoted.id, includeGroup: true });
        if (batch.length === 0) {
          emitChanged([targetOwner]);
          return { dispatched: false, steered: false, batchSize: 1, item: promoted };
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
            batchSize: batch.length,
            item: batch[0]!,
          };
        }

        void trackDispatch(dispatchBatchToOwner(targetOwner, batch));
        return {
          dispatched: true,
          steered: wasBusy,
          batchSize: batch.length,
          item: batch[0]!,
        };
      };

      const reorderSingleItem = (itemId: string, delta: -1 | 1): boolean => {
        const cur = getMessage(itemId);
        if (!cur || cur.state !== "open") return false;
        const queue = listOwnerQueue(cur.ownerId);
        const idx = queue.findIndex((m) => m.id === itemId);
        const targetIdx = idx + delta;
        if (idx < 0 || targetIdx < 0 || targetIdx >= queue.length) return false;
        const reordered = [...queue];
        const [moved] = reordered.splice(idx, 1);
        reordered.splice(targetIdx, 0, moved!);
        const now = new Date().toISOString();
        const stmt = db.prepare(
          "UPDATE queued_messages SET queue_order = ?, updated_at = ? WHERE id = ?",
        );
        reordered.forEach((m, i) => {
          stmt.run(i, now, m.id);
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
            const found = getMessage(rawId);
            if (found && found.state === "open") {
              ownerId = found.ownerId;
              break;
            }
          }
          ownerId ??= "main";
        }
        const currentQueue = listOwnerQueue(ownerId);
        const byId = new Map(currentQueue.map((m) => [m.id, m]));
        const nextOrder: QueuedMessageRecord[] = [];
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
          const stmt = db.prepare(
            "UPDATE queued_messages SET queue_order = ?, updated_at = ? WHERE id = ?",
          );
          nextOrder.forEach((m, i) => {
            stmt.run(i, now, m.id);
          });
          db.exec("COMMIT");
        } catch (err) {
          rollbackQuietly(db);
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
        const resolved: QueuedMessageRecord[] = [];
        for (const id of cleanIds) {
          const m = getMessage(id);
          if (!m || m.state !== "open") {
            throw new Error(`Queued message not found: ${id}`);
          }
          resolved.push(m);
        }
        const ownerId = resolved[0]!.ownerId;
        for (const m of resolved) {
          if (m.ownerId !== ownerId) {
            throw new Error("All grouped items must belong to the same queue owner");
          }
        }

        const queue = listOwnerQueue(ownerId);
        const cleanGroupId =
          typeof requestedGroupId === "string" && requestedGroupId.trim().length > 0
            ? requestedGroupId.trim().slice(0, 64)
            : undefined;
        const existingGroupMembers = cleanGroupId
          ? queue.filter((m) => m.groupId === cleanGroupId)
          : [];

        const memberIdSet = new Set<string>([
          ...existingGroupMembers.map((m) => m.id),
          ...cleanIds,
        ]);
        if (memberIdSet.size < 2) {
          throw new Error("Grouping requires at least 2 queued items");
        }

        const groupId = cleanGroupId ?? `grp_${crypto.randomBytes(6).toString("hex")}`;

        const firstIdx = queue.findIndex((m) => memberIdSet.has(m.id));
        const groupedMembers = queue.filter((m) => memberIdSet.has(m.id));
        const othersBefore = queue
          .slice(0, Math.max(0, firstIdx))
          .filter((m) => !memberIdSet.has(m.id));
        const othersAfter = queue
          .slice(Math.max(0, firstIdx))
          .filter((m) => !memberIdSet.has(m.id));
        const reordered = [...othersBefore, ...groupedMembers, ...othersAfter];

        const now = new Date().toISOString();
        db.exec("BEGIN IMMEDIATE");
        try {
          const updateStmt = db.prepare(
            "UPDATE queued_messages SET queue_order = ?, meta_json = ?, updated_at = ? WHERE id = ?",
          );
          reordered.forEach((m, i) => {
            const meta = extractMeta(m);
            const nextMeta: TaskMessageMeta = memberIdSet.has(m.id) ? { ...meta, groupId } : meta;
            updateStmt.run(i, JSON.stringify(nextMeta), now, m.id);
          });
          db.exec("COMMIT");
        } catch (err) {
          rollbackQuietly(db);
          throw err;
        }
        emitChanged([ownerId]);
        return { ownerId, groupId, items: listQueuedMessages(ownerId) };
      };

      const ungroupQueuedMessages = (input: {
        readonly id?: string;
        readonly groupId?: string;
        readonly ownerId?: OwnerId;
      }): { readonly ownerId: OwnerId; readonly items: QueuedMessageItem[] } | null => {
        const targetId =
          typeof input.id === "string" && input.id.trim().length > 0 ? input.id.trim() : undefined;
        const targetGroupId =
          typeof input.groupId === "string" && input.groupId.trim().length > 0
            ? input.groupId.trim()
            : undefined;
        const scopedOwnerId = input.ownerId;
        if (!targetId && !targetGroupId) {
          throw new Error("Specify id or groupId to ungroup");
        }

        const now = new Date().toISOString();
        const clearMetaGroup = (m: QueuedMessageRecord): string => {
          const { groupId: _removed, ...rest } = extractMeta(m);
          return JSON.stringify(rest);
        };

        if (targetId) {
          const cur = getMessage(targetId, scopedOwnerId);
          if (!cur || cur.state !== "open") return null;
          const ownerId = cur.ownerId;
          const oldGroupId = cur.groupId;
          if (!oldGroupId) {
            return { ownerId, items: listQueuedMessages(ownerId) };
          }
          const queue = listOwnerQueue(ownerId);
          const remainingSiblings = queue.filter(
            (m) => m.groupId === oldGroupId && m.id !== cur.id,
          );
          const toClear = remainingSiblings.length <= 1 ? [cur, ...remainingSiblings] : [cur];
          db.exec("BEGIN IMMEDIATE");
          try {
            const stmt = db.prepare(
              "UPDATE queued_messages SET meta_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
            );
            for (const item of toClear) {
              stmt.run(clearMetaGroup(item), now, item.id, ownerId);
            }
            db.exec("COMMIT");
          } catch (err) {
            rollbackQuietly(db);
            throw err;
          }
          emitChanged([ownerId]);
          return { ownerId, items: listQueuedMessages(ownerId) };
        }

        const openRows = (scopedOwnerId
          ? db
              .prepare("SELECT * FROM queued_messages WHERE owner_id = ? AND state = 'open'")
              .all(scopedOwnerId)
          : db
              .prepare("SELECT * FROM queued_messages WHERE state = 'open'")
              .all()) as unknown as RawQueuedRow[];
        const matching = openRows.map(hydrateQueued).filter((m) => m.groupId === targetGroupId);
        if (matching.length === 0) return null;
        const distinctOwners = new Set(matching.map((m) => m.ownerId));
        if (distinctOwners.size > 1) {
          throw new Error(
            `Group ${targetGroupId} exists on multiple owners; specify ownerId to ungroup`,
          );
        }
        const ownerId = matching[0]!.ownerId;
        db.exec("BEGIN IMMEDIATE");
        try {
          const stmt = db.prepare(
            "UPDATE queued_messages SET meta_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
          );
          for (const item of matching) {
            stmt.run(clearMetaGroup(item), now, item.id, ownerId);
          }
          db.exec("COMMIT");
        } catch (err) {
          rollbackQuietly(db);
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
        const cur = getMessage(id);
        if (!cur || cur.state !== "open") return null;
        const ownerId = cur.ownerId;

        const batch = claimNextBatch(ownerId, { itemId: cur.id, includeGroup: true });
        if (batch.length === 0) return null;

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
          const now = new Date().toISOString();
          const resetStmt = db.prepare(
            "UPDATE queued_messages SET state = 'open', updated_at = ? WHERE id = ?",
          );
          for (const item of batch) {
            resetStmt.run(now, item.id);
          }
          emitChanged([ownerId]);
          throw err;
        }

        if (stopped) return null;
        db.exec("BEGIN IMMEDIATE");
        try {
          const delStmt = db.prepare("DELETE FROM queued_messages WHERE id = ?");
          for (const item of batch) {
            delStmt.run(item.id);
          }
          db.exec("COMMIT");
        } catch (err) {
          rollbackQuietly(db);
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
        listQueuedMessages,
        listAllQueuedMessages,
        hasUnheldQueuedMessages,
        enqueueMessage(ownerId, input) {
          const item = createMessage({
            ownerId,
            text: input.text,
            held: input.held === true,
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
              ...(input.replyToAttentionId !== undefined
                ? { replyToAttentionId: input.replyToAttentionId }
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
            item: toQueuedMessageItem(item),
            items: listQueuedMessages(ownerId),
          };
        },
        editQueuedMessage(id, text) {
          const cur = getMessage(id);
          if (!cur || cur.state !== "open") return null;
          const clean = text.trim();
          if (!clean) throw new Error("text is required");
          const updated = updateMessage(id, { text: clean, skipDrain: true });
          return {
            ownerId: cur.ownerId,
            item: toQueuedMessageItem(updated),
            items: listQueuedMessages(cur.ownerId),
          };
        },
        deleteQueuedMessage(id) {
          const cur = getMessage(id);
          if (!cur) return null;
          const ownerId = cur.ownerId;
          const ok = deleteMessage(id);
          return {
            ownerId,
            ok,
            items: listQueuedMessages(ownerId),
          };
        },
        moveQueuedMessageUp(id) {
          const cur = getMessage(id);
          if (!cur || cur.state !== "open") return null;
          const ownerId = cur.ownerId;
          const moved = reorderSingleItem(id, -1);
          return {
            ownerId,
            moved,
            items: listQueuedMessages(ownerId),
          };
        },
        async sendQueuedMessageNow(id) {
          if (stopped) return null;
          const cur = getMessage(id);
          if (!cur) return null;
          const ownerId = cur.ownerId;
          const res = await sendItemNow(id, ownerId);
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
            items: [] as QueuedMessageRecord[],
          };
        }
        return {
          ownerId,
          settings: getQueueSettings(ownerId),
          items: listOwnerQueue(ownerId),
        };
      };

      // -----------------------------------------------------------------------
      // Lifecycle Events
      // -----------------------------------------------------------------------
      api.onEvent((event) => {
        if (stopped) return;
        if (event.type === "queue_auto_forked") {
          recentAutoForks.unshift(event.record);
          if (recentAutoForks.length > 10) recentAutoForks.length = 10;
          return;
        }
        if (event.type === "turn_finished") {
          if (event.inboxPresentation) return;
          const ownerId = event.ownerId;
          if (event.status === "interrupted" && preemptingOwners.has(ownerId)) {
            preemptingOwners.delete(ownerId);
            return;
          }
          const settings = getQueueSettings(ownerId);
          const batchIds = new Set<string>(activeBatchIdsByOwner.get(ownerId) ?? []);
          if (settings.activeTaskId) batchIds.add(settings.activeTaskId);
          activeBatchIdsByOwner.delete(ownerId);
          if (batchIds.size > 0) {
            const delStmt = db.prepare(
              "DELETE FROM queued_messages WHERE id = ? AND state = 'in_progress'",
            );
            for (const tid of batchIds) {
              delStmt.run(tid);
            }
            saveQueueSettings(ownerId, { activeTaskId: null });
          }
          if (event.status === "failed" || event.status === "interrupted") {
            const queued = listOwnerQueue(ownerId).filter((m) => !m.held);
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

      api.registerTasksSummaryProvider?.(() => {
        if (stopped) return { running: 0, queued: 0, needsYou: 0 };
        const row = db
          .prepare(`
            SELECT COUNT(*) FILTER (WHERE state = 'in_progress') AS running,
                   COUNT(*) FILTER (WHERE state = 'open') AS queued
            FROM queued_messages
          `)
          .get() as { running: number; queued: number };
        return { running: row.running, queued: row.queued, needsYou: 0 };
      });

      // -----------------------------------------------------------------------
      // HTTP Routes (per-owner composer queue sync)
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
        method: "POST",
        path: "/enqueue",
        handler: async (req) => {
          const rawOwner = String(req.body["ownerId"] ?? "main").trim() || "main";
          const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
          const text = String(req.body["text"] ?? req.body["title"] ?? "").trim();
          if (!text) return { status: 400, body: { error: "text is required" } };
          const held = req.body["held"] === true;
          const attachments = Array.isArray(req.body["attachments"])
            ? req.body["attachments"].filter((b): b is BlobHash => isBlobHash(b))
            : [];
          const item = createMessage({
            ownerId,
            text,
            held,
            attachments,
          });
          if (ownerId === "main" && !held && !stopped) {
            api.runtime.notifyMainHumanQueued();
          }
          let dispatched = false;
          if (!held && !isOwnerBusy(ownerId)) {
            const drained = await drainOwnerQueueIfIdle(ownerId);
            if (stopped) {
              return { status: 503, body: { error: "Composer queue is shutting down" } };
            }
            dispatched = drained?.id === item.id;
          }
          if (stopped) {
            return { status: 503, body: { error: "Composer queue is shutting down" } };
          }
          return {
            status: 200,
            body: { item, dispatched, queue: getOwnerQueuePayload(ownerId) },
          };
        },
      });

      // -----------------------------------------------------------------------
      // Declarative View & Actions (composer queue only)
      // -----------------------------------------------------------------------
      const renderQueuedItem = (m: QueuedMessageRecord): ExtensionViewItem => {
        const title = m.text.length > 96 ? `${m.text.slice(0, 95).trimEnd()}…` : m.text;
        return {
          id: m.id,
          label: title,
          badge: m.held ? "held" : m.state,
          description: m.ownerId,
          detailMarkdown: [
            `## Queued Message`,
            `- ID: \`${m.id}\``,
            `- Owner: \`${m.ownerId}\``,
            `- State: \`${m.state}\`${m.held ? " (held)" : ""}`,
            `- Created: ${m.createdAt}`,
            "",
            m.text,
          ].join("\n"),
          actions: [
            {
              id: "run_now",
              label: "Send Now",
              key: "r",
              style: "primary",
              payload: { id: m.id },
            },
            {
              id: "toggle_hold",
              label: m.held ? "Unhold" : "Hold",
              key: "h",
              payload: { id: m.id, held: !m.held },
            },
            { id: "move_up", label: "Up", key: "k", payload: { id: m.id } },
            { id: "move_down", label: "Down", key: "j", payload: { id: m.id } },
            {
              id: "delete",
              label: "Delete",
              key: "d",
              style: "danger",
              confirm: "Delete this queued message?",
              payload: { id: m.id },
            },
          ],
        };
      };

      api.registerView(
        {
          id: "queue",
          title: "Input Queue",
          description: "Live queued and held messages waiting on Main",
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
              "Input queue is empty. Type while Main is busy, or run `/tasks add <text>` / `/tasks hold <text>`.",
            items: items.map(renderQueuedItem),
            globalActions: [
              {
                id: "enqueue",
                label: "Queue Message",
                key: "n",
                style: "primary",
                fields: [
                  { name: "text", label: "Message", kind: "textarea", required: true },
                  {
                    name: "held",
                    label: "Hold (wait for Send Now)",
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

      api.registerAction("enqueue", async (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        const text = String(payload["text"] ?? payload["title"] ?? "").trim();
        if (!text) return { ok: false, message: "text is required" };
        const held = payload["held"] === true;
        const attachments = Array.isArray(payload["attachments"])
          ? payload["attachments"].filter((b): b is BlobHash => isBlobHash(b))
          : [];
        const item = createMessage({
          ownerId,
          text,
          held,
          attachments,
        });
        if (ownerId === "main" && !held && !stopped) {
          api.runtime.notifyMainHumanQueued();
        }
        let dispatched = false;
        if (!held && !isOwnerBusy(ownerId)) {
          const drained = await drainOwnerQueueIfIdle(ownerId);
          if (stopped) {
            return { ok: false, message: "Composer queue is shutting down", refresh: false };
          }
          dispatched = drained?.id === item.id;
        }
        if (stopped) {
          return { ok: false, message: "Composer queue is shutting down", refresh: false };
        }
        return {
          ok: true,
          message: dispatched
            ? `Dispatched immediately (${item.id}).`
            : held
              ? `Held in queue (${item.id}).`
              : `Queued on ${ownerId} (${item.id}).`,
          data: { item, dispatched, queue: getOwnerQueuePayload(ownerId) },
          refresh: true,
        };
      });

      api.registerAction("queue_state", (payload) => {
        const rawOwner = String(payload["ownerId"] ?? "main").trim() || "main";
        const ownerId: OwnerId = rawOwner === "main" ? "main" : (rawOwner as ThreadId);
        return { ok: true, data: getOwnerQueuePayload(ownerId) };
      });

      api.registerAction("run_now", async (payload) => {
        const id = String(payload["id"] ?? "").trim();
        if (!id) return { ok: false, message: "id is required" };
        const res = await sendItemNow(id, "main");
        if (stopped) {
          return { ok: false, message: "Composer queue is shutting down", refresh: false };
        }
        return {
          ok: true,
          message: res.dispatched
            ? `Sending ${res.item.id} now.`
            : `Promoted ${res.item.id} to send next once current turn finishes.`,
          data: res,
          refresh: true,
        };
      });

      api.registerAction("toggle_hold", (payload) => {
        const id = String(payload["id"] ?? "").trim();
        const cur = getMessage(id);
        if (!cur) return { ok: false, message: `Queued message not found: ${id}` };
        const held = typeof payload["held"] === "boolean" ? payload["held"] : !cur.held;
        const updated = updateMessage(id, { held });
        return {
          ok: true,
          message: updated.held ? `Held ${id}.` : `Released hold on ${id}.`,
          data: { item: updated },
          refresh: true,
        };
      });

      api.registerAction("move_up", (payload) => {
        const ok = reorderSingleItem(String(payload["id"] ?? ""), -1);
        return {
          ok,
          message: ok ? "Moved message up." : "Already at top of queue.",
          refresh: true,
        };
      });

      api.registerAction("move_down", (payload) => {
        const ok = reorderSingleItem(String(payload["id"] ?? ""), 1);
        return {
          ok,
          message: ok ? "Moved message down." : "Already at bottom of queue.",
          refresh: true,
        };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "").trim();
        const ok = deleteMessage(id);
        return {
          ok,
          message: ok ? `Deleted ${id}.` : `Queued message not found: ${id}`,
          refresh: true,
        };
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
        emitChanged([ownerId]);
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
        emitChanged([ownerId]);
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

      // -----------------------------------------------------------------------
      // CLI (`fk tasks ...` — composer queue controls only)
      // -----------------------------------------------------------------------
      api.registerCommand(
        {
          name: "tasks",
          description: "Manage the Main composer send-next message queue",
          usage:
            "fk tasks [list | add <text> | hold <text|id> | unhold <id> | run <id> | pause | resume | delete <id>]",
        },
        async (args) => {
          const sub = args[0] === "queue" ? (args[1] ?? "list") : (args[0] ?? "list");
          const rest = args[0] === "queue" ? args.slice(2) : args.slice(1);

          if (sub === "pause") {
            saveQueueSettings("main", { autoAdvance: false, pausedReason: "Paused via CLI" });
            emitChanged(["main"]);
            return { ok: true, output: "Paused Main composer queue." };
          }
          if (sub === "resume") {
            saveQueueSettings("main", { autoAdvance: true, pausedReason: null });
            emitChanged(["main"]);
            void drainOwnerQueueIfIdle("main");
            return { ok: true, output: "Resumed Main composer queue." };
          }
          if (sub === "add" && rest.length > 0) {
            const text = rest.join(" ").trim();
            const item = createMessage({ ownerId: "main", text, held: false });
            api.runtime.notifyMainHumanQueued();
            void drainOwnerQueueIfIdle("main");
            return {
              ok: true,
              output: `Queued ${item.id} on Main.`,
              data: { item },
            };
          }
          if (sub === "hold" && rest.length > 0) {
            const candidate = rest[0]!;
            if (rest.length === 1 && getMessage(candidate)) {
              const updated = updateMessage(candidate, { held: true });
              return { ok: true, output: `Held ${updated.id}.`, data: { item: updated } };
            }
            const text = rest.join(" ").trim();
            const item = createMessage({ ownerId: "main", text, held: true });
            return {
              ok: true,
              output: `Held ${item.id} in Main queue.`,
              data: { item },
            };
          }
          if (sub === "unhold" && rest[0]) {
            const updated = updateMessage(rest[0], { held: false });
            return { ok: true, output: `Unheld ${updated.id}.`, data: { item: updated } };
          }
          if (sub === "run" && rest[0]) {
            const res = await sendItemNow(rest[0], "main");
            if (stopped) {
              return { ok: false, output: "Composer queue is shutting down." };
            }
            return {
              ok: true,
              output: res.dispatched
                ? `Sending ${res.item.id} now.`
                : `Promoted ${res.item.id} to send next.`,
              data: res,
            };
          }
          if (sub === "delete" && rest[0]) {
            const ok = deleteMessage(rest[0]);
            return {
              ok,
              output: ok ? `Deleted ${rest[0]}.` : `Queued message not found: ${rest[0]}`,
            };
          }

          const payload = getOwnerQueuePayload("main");
          if (payload.items.length === 0) {
            return {
              ok: true,
              output: `Main queue empty (${payload.settings.pausedReason ? `paused: ${payload.settings.pausedReason}` : payload.settings.autoAdvance ? "auto-advance on" : "auto-advance off"}).`,
              data: payload,
            };
          }
          return {
            ok: true,
            output: payload.items
              .map((m, i) => `${i + 1}. ${m.id}  ${m.held ? "[held] " : ""}${m.text}`)
              .join("\n"),
            data: payload,
          };
        },
      );
    },
  };
}
