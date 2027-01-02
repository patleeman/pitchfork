import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import type {
  LedgerEntry,
  LedgerTag,
  LedgerTagRouting,
  LedgerTagSource,
  TopicDelegationState,
  TopicOwnershipMode,
  TopicRecord,
  TopicStatus,
} from "@pitchfork/core";
import { generateUlid } from "@pitchfork/core";
import type { PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import {
  collectProjectSlugsForTopics,
  findUniqueOpenTopicByProject,
  resolveOpenTopicRow,
  sanitizeTopicNextAction,
  sanitizeTopicSummary,
} from "./topic-match.js";

const statuses = ["active", "queued", "parked", "done", "dropped"] as const;
const ownershipModes = ["pairing", "delegated"] as const;
const delegationStates = ["moving", "waiting_on_you", "healthy", "stalled", "done"] as const;
const textField = { type: "string" };
const links = { type: "array", items: textField };
const status = { type: "string", enum: [...statuses] };
const ownershipMode = { type: "string", enum: [...ownershipModes] };
const delegationState = { type: "string", enum: [...delegationStates] };
const fields = {
  id: textField,
  title: textField,
  status,
  priority: { type: "integer" },
  ownership_mode: ownershipMode,
  delegation_state: delegationState,
  standing_bar: textField,
  check_interval_minutes: { type: "integer", minimum: 1 },
  summary: textField,
  next_action: textField,
  thread_ids: links,
  page_ids: links,
  design_ids: links,
  wiki_paths: links,
};
const operations = {
  list: {
    description: "List workstreams, open by default. Filter by status or days since last touched.",
    properties: {
      status,
      include_closed: { type: "boolean" },
      stale_days: { type: "integer", minimum: 0 },
    },
    required: [],
  },
  upsert: {
    description:
      "Start or refresh a topic by ID or matching open title. Merge thread, page, and design links.",
    properties: { ...fields, ledger_seq: { type: "integer", minimum: 0 } },
    required: ["title"],
  },
  update: {
    description:
      "Change a topic by ID. Supplied link lists replace existing links. Use ISO time for nudged_at.",
    properties: { ...fields, nudged_at: textField },
    required: ["id"],
  },
  close: {
    description: "Finish or drop a topic with an optional summary.",
    properties: {
      id: textField,
      status: { type: "string", enum: ["done", "dropped"] },
      summary: textField,
    },
    required: ["id"],
  },
  merge: {
    description:
      "Merge one or more duplicate projects into a canonical target project, preserving all thread, page, design, and ledger tag links.",
    properties: {
      target_id: textField,
      source_ids: links,
      title: textField,
      summary: textField,
      next_action: textField,
      source_status: { type: "string", enum: ["done", "dropped"] },
    },
    required: ["target_id", "source_ids"],
  },
};
type Operation = keyof typeof operations;
interface Input {
  id?: string;
  target_id?: string;
  source_ids?: string[];
  source_status?: string;
  title?: string;
  status?: string;
  priority?: number;
  ownership_mode?: string;
  delegation_state?: string;
  standing_bar?: string;
  check_interval_minutes?: number;
  summary?: string;
  next_action?: string;
  thread_ids?: string[];
  page_ids?: string[];
  design_ids?: string[];
  wiki_paths?: string[];
  ledger_seq?: number;
  nudged_at?: string;
  stale_days?: number;
  include_closed?: boolean;
}

export interface MergeTopicsInput {
  readonly targetId: string;
  readonly sourceIds: readonly string[];
  readonly title?: string;
  readonly summary?: string;
  readonly nextAction?: string;
  readonly sourceStatus?: "done" | "dropped";
}

export interface MergeTopicsResult {
  readonly target: TopicRecord;
  readonly mergedSources: readonly TopicRecord[];
  readonly moved: {
    readonly threads: number;
    readonly pages: number;
    readonly designs: number;
    readonly ledgerTags: number;
  };
}

export interface TagLedgerInput {
  readonly ledgerSeq: number;
  readonly topicId?: string | null;
  readonly threadId?: string | null;
  readonly routing?: LedgerTagRouting;
  readonly confidence?: number;
  readonly reason?: string;
  readonly source?: LedgerTagSource;
  readonly undone?: boolean;
  readonly shadowRouting?: string | null;
  readonly shadowForkTitle?: string | null;
}

export interface OverrideLedgerTagInput {
  readonly topicId?: string | null;
  readonly threadId?: string | null;
  readonly routing?: LedgerTagRouting;
  readonly undone?: boolean;
  readonly reason?: string;
}

export type TopicAssetKind = "page" | "design" | "thread";

export interface AutoAttachTopicContext {
  readonly explicitTopicId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
}

export function currentBranch(cwd = process.cwd()): string | undefined {
  try {
    return execFileSync("git", ["symbolic-ref", "--short", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
  } catch {
    return undefined;
  }
}

export interface TopicEntryRefs {
  readonly refs: readonly { readonly target: string; readonly relation: string }[];
}

export interface TopicsStoreHandle {
  listTopics(opts?: {
    readonly status?: TopicStatus;
    readonly includeClosed?: boolean;
    readonly staleDays?: number;
  }): TopicRecord[];
  getTopic(id: string): TopicRecord | null;
  upsertTopic(input: {
    readonly id?: string;
    readonly title: string;
    readonly status?: TopicStatus;
    readonly priority?: number;
    readonly ownershipMode?: TopicOwnershipMode;
    readonly delegationState?: TopicDelegationState;
    readonly standingBar?: string | null;
    readonly checkIntervalMinutes?: number | null;
    readonly summary?: string;
    readonly nextAction?: string;
    readonly threadIds?: readonly string[];
    readonly pageIds?: readonly string[];
    readonly designIds?: readonly string[];
    readonly wikiPaths?: readonly string[];
    readonly ledgerSeq?: number;
  }): TopicRecord;
  updateTopic(
    id: string,
    patch: {
      readonly title?: string;
      readonly status?: TopicStatus;
      readonly priority?: number;
      readonly ownershipMode?: TopicOwnershipMode;
      readonly delegationState?: TopicDelegationState;
      readonly standingBar?: string | null;
      readonly checkIntervalMinutes?: number | null;
      readonly summary?: string;
      readonly nextAction?: string | null;
      readonly wikiPaths?: readonly string[];
      readonly nudgedAt?: string | null;
    },
  ): TopicRecord | null;
  markTopicReconciled(
    id: string,
    at?: string,
    opts?: {
      readonly delegationState?: TopicDelegationState;
      readonly nextAction?: string | null;
    },
  ): TopicRecord | null;
  markQuietRead(id: string, at?: string): TopicRecord | null;
  countUnreadQuietByTopic(): Map<string, number>;
  mergeTopics(input: MergeTopicsInput): MergeTopicsResult;
  touchTopic(id: string): TopicRecord | null;
  linkThread(topicId: string, threadId: string): TopicRecord | null;
  attachAsset(topicId: string, kind: TopicAssetKind, assetId: string): TopicRecord | null;
  detachAsset(topicId: string, kind: TopicAssetKind, assetId: string): TopicRecord | null;
  autoAttachAssetToTopic(
    kind: TopicAssetKind,
    assetId: string,
    ctx?: AutoAttachTopicContext,
  ): TopicRecord | null;
  countMessagesByTopic(): Map<string, number>;
  findTopicForThread(threadId: string): TopicRecord | null;
  resolveInheritedTopic(entry: TopicEntryRefs): string | null;
  tagLedger(input: TagLedgerInput): LedgerTag;
  getLedgerTag(ledgerSeq: number): LedgerTag | null;
  getLatestLedgerTag(beforeSeq?: number): LedgerTag | null;
  isQuietUpdateSeq(ledgerSeq: number): boolean;
  listLedgerTags(opts?: { readonly topicId?: string; readonly limit?: number }): LedgerTag[];
  getLedgerTagsMap(limit?: number): Record<number, LedgerTag>;
  overrideLedgerTag(ledgerSeq: number, patch: OverrideLedgerTagInput): LedgerTag;
}

const handles = new WeakMap<PitchforkRuntime, TopicsStoreHandle>();

export function topicsStoreFor(runtime: PitchforkRuntime): TopicsStoreHandle | undefined {
  return handles.get(runtime);
}

// HTTP actions and CLI calls bypass MCP schema validation.
function validate(operation: Operation, input: Record<string, unknown>): Input {
  const { properties, required } = operations[operation];
  for (const field of required) {
    if (!Object.hasOwn(input, field)) throw new Error(`Missing ${field}`);
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(properties, key)) throw new Error(`Unknown field: ${key}`);
    const spec = (properties as Record<string, { type: string; enum?: string[] }>)[key]!;
    let valid = typeof value === spec.type;
    if (spec.type === "array") {
      valid = Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim());
    } else if (spec.type === "integer") {
      valid = typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    } else if (spec.enum) {
      valid = typeof value === "string" && spec.enum.includes(value);
    }
    if (!valid) throw new Error(`Invalid ${key}`);
  }
  const args: Input = input;
  if (args.title?.trim() === "" || args.id?.trim() === "" || args.target_id?.trim() === "")
    throw new Error("Empty title or ID");
  if (args.nudged_at !== undefined && !Number.isFinite(Date.parse(args.nudged_at)))
    throw new Error("Invalid nudged_at");
  return args;
}

function command(args: readonly string[]) {
  const [sub = "list", ...rest] = args;
  const operation = sub === "add" ? "upsert" : sub === "stale" ? "list" : sub;
  if (!Object.hasOwn(operations, operation))
    throw new Error("Expected list, add, update, close, merge or stale");
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      all: { type: "boolean" },
      days: { type: "string" },
      title: { type: "string" },
      status: { type: "string" },
      "source-status": { type: "string" },
      summary: { type: "string" },
      "next-action": { type: "string" },
      thread: { type: "string", multiple: true },
      page: { type: "string", multiple: true },
      design: { type: "string", multiple: true },
    },
  });
  const {
    all,
    days,
    thread,
    page,
    design,
    "next-action": next,
    "source-status": sourceStatus,
    ...input
  } = values;
  const payload: Record<string, unknown> = { ...input };
  if (operation === "upsert" && positionals.length) payload.title = positionals.splice(0).join(" ");
  if (operation === "update" || operation === "close") payload.id = positionals.shift();
  if (operation === "merge") {
    payload.target_id = positionals.shift();
    payload.source_ids = positionals.splice(0);
    if (sourceStatus !== undefined) payload.source_status = sourceStatus;
  }
  if (sub === "stale" || days !== undefined)
    payload.stale_days = Number(days ?? positionals.shift() ?? 7);
  if (positionals.length) throw new Error("Unexpected arguments");
  if (all) payload.include_closed = true;
  if (next !== undefined) payload.next_action = next;
  if (thread) payload.thread_ids = thread;
  if (page) payload.page_ids = page;
  if (design) payload.design_ids = design;
  return { operation: operation as Operation, payload };
}

export function isQuietMessageEntry(entry: LedgerEntry | null | undefined): boolean {
  return Boolean(
    entry && entry.kind === "message" && (entry.visibility === "quiet" || entry.quiet === true),
  );
}

const ACTIVE_NON_QUIET_TAG_WHERE =
  "topic_id IS NOT NULL AND undone = 0 AND reason != 'quiet_update' AND NOT EXISTS (SELECT 1 FROM quiet_updates q WHERE q.ledger_seq = ledger_tags.ledger_seq)";

function normalizeRouting(raw: unknown): LedgerTagRouting {
  if (raw === "stay_main" || raw === "route_branch" || raw === "auto_fork") {
    return raw;
  }
  return "stay_main";
}

function normalizeSource(raw: unknown): LedgerTagSource {
  return raw === "human" ? "human" : "decision";
}

function hydrateTag(row: Record<string, unknown>): LedgerTag {
  return {
    ledgerSeq: Number(row.ledger_seq),
    topicId: typeof row.topic_id === "string" && row.topic_id.length > 0 ? row.topic_id : null,
    threadId: typeof row.thread_id === "string" && row.thread_id.length > 0 ? row.thread_id : null,
    routing: normalizeRouting(row.routing),
    confidence: Number(row.confidence ?? 0),
    reason: String(row.reason ?? ""),
    source: normalizeSource(row.source),
    undone: Number(row.undone ?? 0) === 1,
    shadowRouting:
      typeof row.shadow_routing === "string" && row.shadow_routing.length > 0
        ? row.shadow_routing
        : null,
    shadowForkTitle:
      typeof row.shadow_fork_title === "string" && row.shadow_fork_title.length > 0
        ? row.shadow_fork_title
        : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function createTopicsExtension(): PitchforkExtension {
  return {
    id: "topics",
    name: "Open Topics",
    version: "0.2.0",
    description: "Track ongoing human workstreams, parked follow-ups, and sidecar ledger tags.",
    setup(api) {
      const db = api.openSqlite("topics");
      db.exec(`CREATE TABLE IF NOT EXISTS topics (
        id TEXT PRIMARY KEY, title TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active','queued','parked','done','dropped')),
        summary TEXT NOT NULL DEFAULT '', next_action TEXT,
        thread_ids_json TEXT NOT NULL DEFAULT '[]', page_ids_json TEXT NOT NULL DEFAULT '[]',
        design_ids_json TEXT NOT NULL DEFAULT '[]',
        ledger_seq INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        last_touched_at TEXT NOT NULL, nudged_at TEXT
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS ledger_tags (
        ledger_seq INTEGER PRIMARY KEY,
        topic_id TEXT,
        thread_id TEXT,
        routing TEXT NOT NULL DEFAULT 'stay_main',
        confidence REAL NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'decision',
        undone INTEGER NOT NULL DEFAULT 0,
        shadow_routing TEXT,
        shadow_fork_title TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_ledger_tags_topic ON ledger_tags(topic_id)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_ledger_tags_thread ON ledger_tags(thread_id)");
      db.exec(`CREATE TABLE IF NOT EXISTS quiet_updates (
        ledger_seq INTEGER PRIMARY KEY,
        topic_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_quiet_updates_topic ON quiet_updates(topic_id, created_at)",
      );

      const columns = db
        .prepare("PRAGMA table_info(topics)")
        .all()
        .map((c) => String((c as Record<string, unknown>).name));
      if (!columns.includes("design_ids_json")) {
        db.exec("ALTER TABLE topics ADD COLUMN design_ids_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!columns.includes("wiki_paths_json")) {
        db.exec("ALTER TABLE topics ADD COLUMN wiki_paths_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!columns.includes("ownership_mode")) {
        db.exec(
          "ALTER TABLE topics ADD COLUMN ownership_mode TEXT NOT NULL DEFAULT 'pairing' CHECK (ownership_mode IN ('pairing','delegated'))",
        );
      }
      if (!columns.includes("delegation_state")) {
        db.exec(
          "ALTER TABLE topics ADD COLUMN delegation_state TEXT NOT NULL DEFAULT 'moving' CHECK (delegation_state IN ('moving','waiting_on_you','healthy','stalled','done'))",
        );
      }
      if (!columns.includes("standing_bar")) {
        db.exec("ALTER TABLE topics ADD COLUMN standing_bar TEXT");
      }
      if (!columns.includes("check_interval_minutes")) {
        db.exec("ALTER TABLE topics ADD COLUMN check_interval_minutes INTEGER");
      }
      if (!columns.includes("last_reconciled_at")) {
        db.exec("ALTER TABLE topics ADD COLUMN last_reconciled_at TEXT");
      }
      if (!columns.includes("priority")) {
        db.exec("ALTER TABLE topics ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
      }
      if (!columns.includes("last_quiet_read_at")) {
        db.exec("ALTER TABLE topics ADD COLUMN last_quiet_read_at TEXT");
      }

      // Backward-compatible migration: collapse legacy 3-way ownership CHECK/rows to binary ('pairing'|'delegated').
      const tableMeta = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'topics'")
        .get() as { sql?: string } | undefined;
      if (
        tableMeta?.sql &&
        (tableMeta.sql.includes("act_and_notify") || tableMeta.sql.includes("cruise_control"))
      ) {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(`CREATE TABLE topics_v2 (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('active','queued','parked','done','dropped')),
            priority INTEGER NOT NULL DEFAULT 0,
            ownership_mode TEXT NOT NULL DEFAULT 'pairing' CHECK (ownership_mode IN ('pairing','delegated')),
            delegation_state TEXT NOT NULL DEFAULT 'moving' CHECK (delegation_state IN ('moving','waiting_on_you','healthy','stalled','done')),
            standing_bar TEXT,
            check_interval_minutes INTEGER,
            last_reconciled_at TEXT,
            last_quiet_read_at TEXT,
            summary TEXT NOT NULL DEFAULT '',
            next_action TEXT,
            thread_ids_json TEXT NOT NULL DEFAULT '[]',
            page_ids_json TEXT NOT NULL DEFAULT '[]',
            design_ids_json TEXT NOT NULL DEFAULT '[]',
            wiki_paths_json TEXT NOT NULL DEFAULT '[]',
            ledger_seq INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_touched_at TEXT NOT NULL,
            nudged_at TEXT
          )`);
          db.exec(`INSERT INTO topics_v2 (
            id, title, status, priority, ownership_mode, delegation_state, standing_bar,
            check_interval_minutes, last_reconciled_at, last_quiet_read_at, summary, next_action,
            thread_ids_json, page_ids_json, design_ids_json, wiki_paths_json, ledger_seq, created_at, updated_at,
            last_touched_at, nudged_at
          ) SELECT
            id, title, status, COALESCE(priority, 0),
            CASE WHEN ownership_mode IN ('act_and_notify', 'cruise_control') THEN 'delegated' ELSE 'pairing' END,
            COALESCE(delegation_state, 'moving'), standing_bar, check_interval_minutes,
            last_reconciled_at, last_quiet_read_at, summary, next_action,
            thread_ids_json, page_ids_json, COALESCE(design_ids_json, '[]'), COALESCE(wiki_paths_json, '[]'), ledger_seq,
            created_at, updated_at, last_touched_at, nudged_at
          FROM topics`);
          db.exec("DROP TABLE topics");
          db.exec("ALTER TABLE topics_v2 RENAME TO topics");
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      }
      const read = db.prepare("SELECT * FROM topics WHERE id = ?");
      const readTagStmt = db.prepare("SELECT * FROM ledger_tags WHERE ledger_seq = ?");
      const isQuietUpdateSeqStmt = db.prepare("SELECT 1 FROM quiet_updates WHERE ledger_seq = ?");
      const latestActiveTagBatchStmt = db.prepare(
        `SELECT * FROM ledger_tags
         WHERE ledger_seq < ? AND ${ACTIVE_NON_QUIET_TAG_WHERE}
         ORDER BY ledger_seq DESC
         LIMIT ?`,
      );
      const assetTopicCandidatesStmt = db.prepare(
        `SELECT lt.ledger_seq, lt.topic_id
         FROM ledger_tags lt
         JOIN topics t ON t.id = lt.topic_id
         WHERE lt.ledger_seq < ?
           AND lt.topic_id IS NOT NULL AND lt.undone = 0
           AND lt.reason != 'quiet_update'
           AND NOT EXISTS (SELECT 1 FROM quiet_updates q WHERE q.ledger_seq = lt.ledger_seq)
           AND t.status NOT IN ('done', 'dropped')
         ORDER BY lt.ledger_seq DESC
         LIMIT ?`,
      );
      let lastTurnTopicSwitch: {
        topicId: string;
        afterSeq: number;
        explicitLedgerSeq: number | null;
        atMs: number;
      } | null = null;
      const pendingForks = new Map<string, { explicitTopicId?: string; parentId: string }>();

      function assetColumn(
        kind: TopicAssetKind,
      ): "thread_ids_json" | "page_ids_json" | "design_ids_json" {
        switch (kind) {
          case "page":
            return "page_ids_json";
          case "design":
            return "design_ids_json";
          case "thread":
            return "thread_ids_json";
        }
      }

      function resolveInheritedTopicFromRefs(entry: TopicEntryRefs): string | null {
        const seen = new Set<string>();
        let queue = entry.refs.filter((r) => r.relation === "replies_to").map((r) => r.target);
        let hops = 0;
        while (queue.length > 0 && hops < 4) {
          hops += 1;
          const next: string[] = [];
          for (const targetId of queue) {
            if (seen.has(targetId)) continue;
            seen.add(targetId);
            const target = api.runtime.store.ledger.getEntryById(targetId as never);
            if (!target) continue;
            const targetRow = readTagStmt.get(target.seq) as Record<string, unknown> | undefined;
            if (targetRow) {
              const targetTag = hydrateTag(targetRow);
              if (!targetTag.undone && targetTag.topicId && read.get(targetTag.topicId)) {
                return targetTag.topicId;
              }
            }
            if (target.kind === "message" && target.refs.length > 0) {
              for (const ref of target.refs) {
                if (ref.relation === "replies_to" && !seen.has(ref.target)) {
                  next.push(ref.target);
                }
              }
            }
          }
          queue = next;
        }
        return null;
      }

      function hydrate(row: Record<string, unknown>): TopicRecord {
        const rawMode = String(row.ownership_mode ?? "pairing");
        const mode: TopicOwnershipMode =
          rawMode === "delegated" || rawMode === "act_and_notify" || rawMode === "cruise_control"
            ? "delegated"
            : "pairing";
        const rawState = String(row.delegation_state ?? "moving");
        const delState: TopicDelegationState =
          rawState === "waiting_on_you" ||
          rawState === "healthy" ||
          rawState === "stalled" ||
          rawState === "done"
            ? rawState
            : "moving";
        return {
          id: String(row.id),
          title: String(row.title),
          status: String(row.status) as TopicStatus,
          priority: typeof row.priority === "number" ? row.priority : 0,
          ownershipMode: mode,
          delegationState: delState,
          standingBar: typeof row.standing_bar === "string" ? row.standing_bar : null,
          checkIntervalMinutes:
            typeof row.check_interval_minutes === "number" ? row.check_interval_minutes : null,
          lastReconciledAt:
            typeof row.last_reconciled_at === "string" ? row.last_reconciled_at : null,
          lastQuietReadAt:
            typeof row.last_quiet_read_at === "string" ? row.last_quiet_read_at : null,
          summary: String(row.summary),
          nextAction: typeof row.next_action === "string" ? row.next_action : null,
          ledgerSeq: typeof row.ledger_seq === "number" ? row.ledger_seq : null,
          threadIds: JSON.parse(String(row.thread_ids_json)) as string[],
          pageIds: JSON.parse(String(row.page_ids_json)) as string[],
          designIds: JSON.parse(String(row.design_ids_json ?? "[]")) as string[],
          ...((): { wikiPaths?: string[] } => {
            try {
              const rawPaths = JSON.parse(String(row.wiki_paths_json ?? "[]"));
              if (Array.isArray(rawPaths) && rawPaths.length > 0) {
                const cleaned = rawPaths
                  .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                  .map((p) => {
                    const t = p.trim();
                    return t.startsWith("/") ? t : `/${t}`;
                  });
                if (cleaned.length > 0) return { wikiPaths: [...new Set(cleaned)] };
              }
            } catch (err) {
              console.warn(
                `[topics] failed parsing wiki_paths_json for ${String(row.id)}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
            return {};
          })(),
          createdAt: String(row.created_at),
          updatedAt: String(row.updated_at),
          lastTouchedAt: String(row.last_touched_at),
          nudgedAt: typeof row.nudged_at === "string" ? row.nudged_at : null,
        };
      }

      function mergeTopicsInternal(input: MergeTopicsInput): MergeTopicsResult {
        const targetId = input.targetId.trim();
        if (!targetId) throw new Error("targetId is required");
        const sourceIds = [...new Set(input.sourceIds.map((s) => s.trim()).filter(Boolean))];
        if (sourceIds.length === 0) {
          throw new Error("sourceIds must contain at least one topic ID");
        }
        if (sourceIds.includes(targetId)) {
          throw new Error("Cannot merge a topic into itself");
        }
        if (input.title !== undefined && input.title.trim() === "") {
          throw new Error("Empty title or ID");
        }
        const sourceStatus: "done" | "dropped" = input.sourceStatus ?? "dropped";
        const now = new Date().toISOString();

        db.exec("BEGIN IMMEDIATE");
        let target: TopicRecord;
        const mergedSources: TopicRecord[] = [];
        let movedThreads = 0;
        let movedPages = 0;
        let movedDesigns = 0;
        let movedLedgerTags = 0;
        try {
          const targetRow = read.get(targetId) as Record<string, unknown> | undefined;
          if (!targetRow) throw new Error(`Unknown topic: ${targetId}`);
          const sourceRows: Record<string, unknown>[] = [];
          for (const sourceId of sourceIds) {
            const srcRow = read.get(sourceId) as Record<string, unknown> | undefined;
            if (!srcRow) throw new Error(`Unknown topic: ${sourceId}`);
            sourceRows.push(srcRow);
          }

          const targetThreads = new Set(
            JSON.parse(String(targetRow.thread_ids_json ?? "[]")) as string[],
          );
          const targetPages = new Set(
            JSON.parse(String(targetRow.page_ids_json ?? "[]")) as string[],
          );
          const targetDesigns = new Set(
            JSON.parse(String(targetRow.design_ids_json ?? "[]")) as string[],
          );
          const targetWikiPaths = new Set(
            JSON.parse(String(targetRow.wiki_paths_json ?? "[]")) as string[],
          );
          const origThreads = targetThreads.size;
          const origPages = targetPages.size;
          const origDesigns = targetDesigns.size;

          let nextSummary = sanitizeTopicSummary(
            input.summary !== undefined ? input.summary : String(targetRow.summary ?? ""),
          );
          let nextAction = sanitizeTopicNextAction(
            input.nextAction !== undefined
              ? input.nextAction
              : ((targetRow.next_action as string | null) ?? null),
          );
          let lastTouchedAt = String(targetRow.last_touched_at);

          for (const srcRow of sourceRows) {
            for (const tid of JSON.parse(String(srcRow.thread_ids_json ?? "[]")) as string[]) {
              if (tid.trim()) targetThreads.add(tid.trim());
            }
            for (const pid of JSON.parse(String(srcRow.page_ids_json ?? "[]")) as string[]) {
              if (pid.trim()) targetPages.add(pid.trim());
            }
            for (const did of JSON.parse(String(srcRow.design_ids_json ?? "[]")) as string[]) {
              if (did.trim()) targetDesigns.add(did.trim());
            }
            for (const wp of JSON.parse(String(srcRow.wiki_paths_json ?? "[]")) as string[]) {
              if (typeof wp === "string" && wp.trim()) {
                const t = wp.trim();
                targetWikiPaths.add(t.startsWith("/") ? t : `/${t}`);
              }
            }
            if (!nextSummary) {
              const srcSummary = sanitizeTopicSummary(String(srcRow.summary ?? ""));
              if (srcSummary) nextSummary = srcSummary;
            }
            if (!nextAction) {
              const srcNext = sanitizeTopicNextAction(
                (srcRow.next_action as string | null) ?? null,
              );
              if (srcNext) nextAction = srcNext;
            }
            const srcTouched = String(srcRow.last_touched_at ?? "");
            if (srcTouched && srcTouched.localeCompare(lastTouchedAt) > 0) {
              lastTouchedAt = srcTouched;
            }
          }

          movedThreads = targetThreads.size - origThreads;
          movedPages = targetPages.size - origPages;
          movedDesigns = targetDesigns.size - origDesigns;
          const finalTitle = input.title?.trim() ?? String(targetRow.title);

          const updatedTargetRow = db
            .prepare(
              `UPDATE topics
               SET title = ?, summary = ?, next_action = ?,
                   thread_ids_json = ?, page_ids_json = ?, design_ids_json = ?, wiki_paths_json = ?,
                   updated_at = ?, last_touched_at = ?
               WHERE id = ?
               RETURNING *`,
            )
            .get(
              finalTitle,
              nextSummary,
              nextAction,
              JSON.stringify([...targetThreads]),
              JSON.stringify([...targetPages]),
              JSON.stringify([...targetDesigns]),
              JSON.stringify([...targetWikiPaths]),
              now,
              lastTouchedAt,
              targetId,
            ) as Record<string, unknown>;
          target = hydrate(updatedTargetRow);

          const updateTagsStmt = db.prepare(
            "UPDATE ledger_tags SET topic_id = ?, updated_at = ? WHERE topic_id = ?",
          );
          const updateQuietStmt = db.prepare(
            "UPDATE quiet_updates SET topic_id = ? WHERE topic_id = ?",
          );
          const closeSourceStmt = db.prepare(
            `UPDATE topics
             SET status = ?, summary = ?, next_action = NULL,
                 thread_ids_json = '[]', page_ids_json = '[]', design_ids_json = '[]',
                 updated_at = ?
             WHERE id = ?
             RETURNING *`,
          );
          const redirectSummary = `Merged into ${finalTitle}.`;
          for (const srcId of sourceIds) {
            const tagResult = updateTagsStmt.run(targetId, now, srcId);
            movedLedgerTags += Number(tagResult.changes);
            updateQuietStmt.run(targetId, srcId);
            const closedRow = closeSourceStmt.get(
              sourceStatus,
              redirectSummary,
              now,
              srcId,
            ) as Record<string, unknown>;
            mergedSources.push(hydrate(closedRow));
          }

          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }

        api.emitUpdate();
        api.runtime.emitStatusBoardUpdated();
        return {
          target,
          mergedSources,
          moved: {
            threads: movedThreads,
            pages: movedPages,
            designs: movedDesigns,
            ledgerTags: movedLedgerTags,
          },
        };
      }

      function run(operation: Operation, input: Record<string, unknown>) {
        const args = validate(operation, input);
        if (operation === "list") {
          const cutoff =
            args.stale_days === undefined ? null : Date.now() - args.stale_days * 86400000;
          const rows = db
            .prepare(`SELECT * FROM topics WHERE
            CASE WHEN $status IS NOT NULL THEN status = $status ELSE $all OR status NOT IN ('done','dropped') END
            AND ($cutoff IS NULL OR unixepoch(last_touched_at, 'subsec') * 1000 <= $cutoff)
            ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'queued' THEN 1 WHEN 'parked' THEN 2 ELSE 3 END,
              last_touched_at DESC, id DESC`)
            .all({ status: args.status ?? null, all: Number(!!args.include_closed), cutoff });
          return { topics: rows.map((r) => hydrate(r as Record<string, unknown>)) };
        }
        if (operation === "merge") {
          const merged = mergeTopicsInternal({
            targetId: args.target_id!,
            sourceIds: args.source_ids!,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.summary !== undefined ? { summary: args.summary } : {}),
            ...(args.next_action !== undefined ? { nextAction: args.next_action } : {}),
            ...(args.source_status !== undefined
              ? { sourceStatus: args.source_status as "done" | "dropped" }
              : {}),
          });
          return { ...merged, topic: merged.target };
        }

        const previous = (
          args.id
            ? read.get(args.id)
            : resolveOpenTopicRow(db, api.runtime.store.ledger, args.title!, args.ledger_seq)
        ) as Record<string, unknown> | undefined;
        if (args.id && !previous) throw new Error(`Unknown topic: ${args.id}`);
        function linkJson(key: "thread_ids" | "page_ids" | "design_ids" | "wiki_paths") {
          const old = JSON.parse(String(previous?.[`${key}_json`] ?? "[]")) as string[];
          const keep = operation === "upsert" || !args[key];
          const normalize = (v: string) => {
            const t = v.trim();
            return key === "wiki_paths" && t && !t.startsWith("/") ? `/${t}` : t;
          };
          return JSON.stringify([
            ...new Set([
              ...(keep ? old.map(normalize) : []),
              ...(args[key] ?? []).map(normalize).filter(Boolean),
            ]),
          ]);
        }
        const now = new Date().toISOString();
        // A reminder alone does not restart the staleness clock.
        const nudgeOnly = args.nudged_at !== undefined && Object.keys(input).length === 2;
        const cleanSummary = sanitizeTopicSummary(
          args.summary !== undefined ? args.summary : String(previous?.summary ?? ""),
        );
        const cleanNextAction =
          args.next_action !== undefined
            ? sanitizeTopicNextAction(args.next_action)
            : sanitizeTopicNextAction((previous?.next_action as string | null) ?? null);
        const row = db
          .prepare(`INSERT INTO topics
          (id,title,status,priority,ownership_mode,delegation_state,standing_bar,check_interval_minutes,last_reconciled_at,summary,next_action,thread_ids_json,page_ids_json,design_ids_json,wiki_paths_json,ledger_seq,created_at,updated_at,last_touched_at,nudged_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET title=excluded.title,status=excluded.status,
            priority=excluded.priority,
            ownership_mode=excluded.ownership_mode,delegation_state=excluded.delegation_state,
            standing_bar=excluded.standing_bar,check_interval_minutes=excluded.check_interval_minutes,
            last_reconciled_at=excluded.last_reconciled_at,summary=excluded.summary,
            next_action=excluded.next_action,thread_ids_json=excluded.thread_ids_json,page_ids_json=excluded.page_ids_json,
            design_ids_json=excluded.design_ids_json,wiki_paths_json=excluded.wiki_paths_json,
            ledger_seq=excluded.ledger_seq,updated_at=excluded.updated_at,last_touched_at=excluded.last_touched_at,
            nudged_at=excluded.nudged_at RETURNING *`)
          .get(
            (previous?.id as string | undefined) ?? `top_${generateUlid()}`,
            args.title?.trim() ?? String(previous!.title),
            args.status ?? (operation === "close" ? "done" : String(previous?.status ?? "active")),
            args.priority ?? Number(previous?.priority ?? 0),
            args.ownership_mode ??
              (previous?.ownership_mode === "delegated" ||
              previous?.ownership_mode === "act_and_notify" ||
              previous?.ownership_mode === "cruise_control"
                ? "delegated"
                : "pairing"),
            args.delegation_state ??
              (operation === "close" ? "done" : String(previous?.delegation_state ?? "moving")),
            args.standing_bar !== undefined
              ? args.standing_bar.trim() || null
              : ((previous?.standing_bar as string | null) ?? null),
            args.check_interval_minutes !== undefined
              ? args.check_interval_minutes
              : ((previous?.check_interval_minutes as number | null) ?? null),
            (previous?.last_reconciled_at as string | null) ?? null,
            cleanSummary,
            cleanNextAction,
            linkJson("thread_ids"),
            linkJson("page_ids"),
            linkJson("design_ids"),
            linkJson("wiki_paths"),
            args.ledger_seq ?? (previous?.ledger_seq as number | null) ?? null,
            (previous?.created_at as string | undefined) ?? now,
            now,
            nudgeOnly ? String(previous!.last_touched_at) : now,
            args.nudged_at ?? (previous?.nudged_at as string | null) ?? null,
          ) as Record<string, unknown>;
        const hydrated = hydrate(row);
        if (operation === "upsert") {
          lastTurnTopicSwitch = {
            topicId: hydrated.id,
            afterSeq: api.runtime.store.ledger.getLatestSeq(),
            explicitLedgerSeq: args.ledger_seq ?? null,
            atMs: Date.now(),
          };
        }
        api.emitUpdate();
        api.runtime.emitStatusBoardUpdated();
        return { topic: hydrated };
      }

      function linkThreadInternal(topicId: string, threadId: string): TopicRecord | null {
        const cleanTopic = topicId.trim();
        const cleanThread = threadId.trim();
        if (!cleanTopic || !cleanThread) return null;
        const now = new Date().toISOString();
        const row = db
          .prepare(`UPDATE topics SET thread_ids_json = CASE
          WHEN EXISTS (SELECT 1 FROM json_each(thread_ids_json) WHERE value=$thread) THEN thread_ids_json
          ELSE json_insert(thread_ids_json, '$[#]', $thread) END,
          updated_at=$now, last_touched_at=$now WHERE id=$id RETURNING *`)
          .get({ id: cleanTopic, thread: cleanThread, now }) as Record<string, unknown> | undefined;
        if (!row) return null;
        api.emitUpdate();
        api.runtime.emitStatusBoardUpdated();
        return hydrate(row);
      }

      function attachAssetInternal(
        topicId: string,
        kind: TopicAssetKind,
        assetId: string,
        skipIfPresent = false,
      ): TopicRecord | null {
        const cleanTopic = topicId.trim();
        const cleanAsset = assetId.trim();
        if (!cleanTopic || !cleanAsset) return null;
        const col = assetColumn(kind);
        const existing = read.get(cleanTopic) as Record<string, unknown> | undefined;
        if (!existing) return null;
        const currentList = JSON.parse(String(existing[col] ?? "[]")) as string[];
        if (currentList.includes(cleanAsset)) {
          if (skipIfPresent) return hydrate(existing);
        }
        const now = new Date().toISOString();
        const row = db
          .prepare(`UPDATE topics SET ${col} = CASE
          WHEN EXISTS (SELECT 1 FROM json_each(${col}) WHERE value=$asset) THEN ${col}
          ELSE json_insert(${col}, '$[#]', $asset) END,
          updated_at=$now, last_touched_at=$now WHERE id=$id RETURNING *`)
          .get({ id: cleanTopic, asset: cleanAsset, now }) as Record<string, unknown> | undefined;
        if (!row) return null;
        api.emitUpdate();
        api.runtime.emitStatusBoardUpdated();
        return hydrate(row);
      }

      function detachAssetInternal(
        topicId: string,
        kind: TopicAssetKind,
        assetId: string,
      ): TopicRecord | null {
        const cleanTopic = topicId.trim();
        const cleanAsset = assetId.trim();
        if (!cleanTopic || !cleanAsset) return null;
        const col = assetColumn(kind);
        const now = new Date().toISOString();
        const row = db
          .prepare(`UPDATE topics SET ${col} = COALESCE(
            (SELECT json_group_array(value) FROM json_each(${col}) WHERE value != $asset),
            '[]'
          ),
          updated_at=$now, last_touched_at=$now WHERE id=$id RETURNING *`)
          .get({ id: cleanTopic, asset: cleanAsset, now }) as Record<string, unknown> | undefined;
        if (!row) return null;
        api.emitUpdate();
        api.runtime.emitStatusBoardUpdated();
        return hydrate(row);
      }

      function resolveTopicIdForAsset(ctx?: AutoAttachTopicContext): string | null {
        const explicit = ctx?.explicitTopicId?.trim();
        if (explicit) {
          return read.get(explicit) ? explicit : null;
        }
        const threadId = ctx?.threadId?.trim();
        if (threadId && threadId !== "main") {
          const matched = findTopicForThreadInternal(threadId);
          return matched?.id ?? null;
        }
        // Main context (or omitted): latest active/tagged human ledger entry's open Topic.
        let fallbackTopicId: string | null = null;
        let cursor = Number.MAX_SAFE_INTEGER;
        const batchSize = 40;
        while (true) {
          const rows = assetTopicCandidatesStmt.all(cursor, batchSize) as {
            ledger_seq: number;
            topic_id: string;
          }[];
          if (rows.length === 0) break;
          for (const row of rows) {
            const entry = api.runtime.store.ledger.getEntryBySeq(row.ledger_seq);
            if (isQuietMessageEntry(entry)) continue;
            if (entry && entry.kind === "message" && entry.role === "human") {
              return row.topic_id;
            }
            if (fallbackTopicId === null) {
              fallbackTopicId = row.topic_id;
            }
          }
          if (rows.length < batchSize) break;
          const nextCursor = rows[rows.length - 1]!.ledger_seq;
          if (nextCursor >= cursor) break;
          cursor = nextCursor;
        }
        return fallbackTopicId;
      }

      function autoAttachAssetToTopicInternal(
        kind: TopicAssetKind,
        assetId: string,
        ctx?: AutoAttachTopicContext,
      ): TopicRecord | null {
        const targetTopicId = resolveTopicIdForAsset(ctx);
        if (!targetTopicId) return null;
        return attachAssetInternal(targetTopicId, kind, assetId, true);
      }

      function countMessagesByTopicInternal(): Map<string, number> {
        const rows = db
          .prepare(
            `SELECT topic_id, COUNT(*) AS cnt
             FROM ledger_tags
             WHERE topic_id IS NOT NULL AND undone = 0
             GROUP BY topic_id`,
          )
          .all() as { topic_id: string; cnt: number }[];
        const counts = new Map<string, number>();
        for (const row of rows) {
          counts.set(row.topic_id, Number(row.cnt));
        }
        return counts;
      }

      function findTopicForThreadInternal(threadId: string): TopicRecord | null {
        const clean = threadId.trim();
        if (!clean) return null;
        const row = db
          .prepare(`SELECT * FROM topics
          WHERE EXISTS (SELECT 1 FROM json_each(thread_ids_json) WHERE value=?)
          ORDER BY last_touched_at DESC, id DESC LIMIT 1`)
          .get(clean) as Record<string, unknown> | undefined;
        if (row) return hydrate(row);
        const tagRow = db
          .prepare(
            "SELECT topic_id FROM ledger_tags WHERE thread_id = ? AND topic_id IS NOT NULL AND undone = 0 ORDER BY ledger_seq DESC LIMIT 1",
          )
          .get(clean) as { topic_id?: string } | undefined;
        if (tagRow?.topic_id) {
          const t = read.get(tagRow.topic_id) as Record<string, unknown> | undefined;
          if (t) return hydrate(t);
        }
        return null;
      }

      function tagLedgerInternal(input: TagLedgerInput): LedgerTag {
        if (!Number.isSafeInteger(input.ledgerSeq) || input.ledgerSeq < 1) {
          throw new Error(`Invalid ledgerSeq: ${input.ledgerSeq}`);
        }
        const existing = readTagStmt.get(input.ledgerSeq) as Record<string, unknown> | undefined;
        const now = new Date().toISOString();
        const topicId =
          input.topicId !== undefined
            ? input.topicId
            : ((existing?.topic_id as string | null) ?? null);
        const threadId =
          input.threadId !== undefined
            ? input.threadId
            : ((existing?.thread_id as string | null) ?? null);
        const routing = normalizeRouting(input.routing ?? existing?.routing ?? "stay_main");
        const confidence = Number.isFinite(input.confidence)
          ? Math.max(0, Math.min(1, Number(input.confidence)))
          : Number(existing?.confidence ?? 0);
        const reason = input.reason !== undefined ? input.reason : String(existing?.reason ?? "");
        const source = normalizeSource(input.source ?? existing?.source ?? "decision");
        const undone =
          input.undone !== undefined ? input.undone : Number(existing?.undone ?? 0) === 1;
        const shadowRouting =
          input.shadowRouting !== undefined
            ? input.shadowRouting
            : ((existing?.shadow_routing as string | null) ?? null);
        const shadowForkTitle =
          input.shadowForkTitle !== undefined
            ? input.shadowForkTitle
            : ((existing?.shadow_fork_title as string | null) ?? null);
        const createdAt = (existing?.created_at as string | undefined) ?? now;

        const row = db
          .prepare(`INSERT INTO ledger_tags
            (ledger_seq, topic_id, thread_id, routing, confidence, reason, source, undone, shadow_routing, shadow_fork_title, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(ledger_seq) DO UPDATE SET
              topic_id = excluded.topic_id,
              thread_id = excluded.thread_id,
              routing = excluded.routing,
              confidence = excluded.confidence,
              reason = excluded.reason,
              source = excluded.source,
              undone = excluded.undone,
              shadow_routing = excluded.shadow_routing,
              shadow_fork_title = excluded.shadow_fork_title,
              updated_at = excluded.updated_at
            RETURNING *`)
          .get(
            input.ledgerSeq,
            topicId,
            threadId,
            routing,
            confidence,
            reason,
            source,
            undone ? 1 : 0,
            shadowRouting,
            shadowForkTitle,
            createdAt,
            now,
          ) as Record<string, unknown>;

        const tag = hydrateTag(row);
        if (tag.topicId && tag.threadId) {
          linkThreadInternal(tag.topicId, tag.threadId);
        }
        if (tag.topicId && !tag.undone) {
          const entry = api.runtime.store.ledger.getEntryBySeq(tag.ledgerSeq);
          if (entry && entry.kind === "message" && entry.role === "human") {
            const followers = api.runtime.store.ledger.readRange({
              afterSeq: entry.seq,
              limit: 8,
              kinds: ["message"],
            });
            for (const follower of followers) {
              if (follower.kind !== "message" || follower.role !== "assistant") continue;
              if (
                !follower.refs.some((r) => r.relation === "replies_to" && r.target === entry.id)
              ) {
                continue;
              }
              const existingFollower = readTagStmt.get(follower.seq) as
                | Record<string, unknown>
                | undefined;
              const existingTag = existingFollower ? hydrateTag(existingFollower) : null;
              if (existingTag) {
                const canSyncInherited =
                  existingTag.source !== "human" &&
                  existingTag.reason === "Inherited from originating message" &&
                  existingTag.topicId !== tag.topicId;
                if (!canSyncInherited) continue;
              }
              const replyTag = tagLedgerInternal({
                ledgerSeq: follower.seq,
                topicId: tag.topicId,
                routing: "stay_main",
                confidence: 1,
                reason: "Inherited from originating message",
                source: "decision",
              });
              api.runtime.emitLedgerTagged(replyTag);
            }
          }
        }
        return tag;
      }

      const handle: TopicsStoreHandle = {
        listTopics(opts) {
          const payload: Record<string, unknown> = {};
          if (opts?.status !== undefined) payload["status"] = opts.status;
          if (opts?.includeClosed !== undefined) payload["include_closed"] = opts.includeClosed;
          if (opts?.staleDays !== undefined) payload["stale_days"] = opts.staleDays;
          return (run("list", payload).topics ?? []) as TopicRecord[];
        },
        getTopic(id) {
          const row = read.get(id) as Record<string, unknown> | undefined;
          return row ? hydrate(row) : null;
        },
        upsertTopic(input) {
          const payload: Record<string, unknown> = { title: input.title };
          if (input.id !== undefined) payload["id"] = input.id;
          if (input.status !== undefined) payload["status"] = input.status;
          if (input.priority !== undefined) payload["priority"] = input.priority;
          if (input.ownershipMode !== undefined) payload["ownership_mode"] = input.ownershipMode;
          if (input.delegationState !== undefined)
            payload["delegation_state"] = input.delegationState;
          if (input.standingBar !== undefined && input.standingBar !== null) {
            payload["standing_bar"] = input.standingBar;
          }
          if (input.checkIntervalMinutes !== undefined && input.checkIntervalMinutes !== null) {
            payload["check_interval_minutes"] = input.checkIntervalMinutes;
          }
          if (input.summary !== undefined) payload["summary"] = input.summary;
          if (input.nextAction !== undefined) payload["next_action"] = input.nextAction;
          if (input.threadIds && input.threadIds.length > 0)
            payload["thread_ids"] = [...input.threadIds];
          if (input.pageIds && input.pageIds.length > 0) payload["page_ids"] = [...input.pageIds];
          if (input.designIds && input.designIds.length > 0)
            payload["design_ids"] = [...input.designIds];
          if (input.wikiPaths && input.wikiPaths.length > 0)
            payload["wiki_paths"] = [...input.wikiPaths];
          if (input.ledgerSeq !== undefined) payload["ledger_seq"] = input.ledgerSeq;
          return run("upsert", payload).topic!;
        },
        updateTopic(id, patch) {
          const prev = read.get(id) as Record<string, unknown> | undefined;
          if (!prev) return null;
          const now = new Date().toISOString();
          const title =
            patch.title !== undefined && patch.title.trim()
              ? patch.title.trim()
              : String(prev.title);
          const nextStatus = patch.status ?? (String(prev.status) as TopicStatus);
          const nextPriority = patch.priority ?? Number(prev.priority ?? 0);
          const nextMode: TopicOwnershipMode =
            patch.ownershipMode ??
            (prev.ownership_mode === "delegated" ||
            prev.ownership_mode === "act_and_notify" ||
            prev.ownership_mode === "cruise_control"
              ? "delegated"
              : "pairing");
          const nextDelState =
            patch.delegationState ??
            (String(prev.delegation_state ?? "moving") as TopicDelegationState);
          const nextStandingBar =
            patch.standingBar !== undefined
              ? patch.standingBar?.trim() || null
              : ((prev.standing_bar as string | null) ?? null);
          const nextCheckInterval =
            patch.checkIntervalMinutes !== undefined
              ? patch.checkIntervalMinutes
              : ((prev.check_interval_minutes as number | null) ?? null);
          const nextSummary =
            patch.summary !== undefined
              ? sanitizeTopicSummary(patch.summary)
              : String(prev.summary ?? "");
          const nextAction =
            patch.nextAction !== undefined
              ? sanitizeTopicNextAction(patch.nextAction)
              : sanitizeTopicNextAction((prev.next_action as string | null) ?? null);
          const nextNudgedAt =
            patch.nudgedAt !== undefined
              ? patch.nudgedAt
              : ((prev.nudged_at as string | null) ?? null);
          const nextWikiPathsJson =
            patch.wikiPaths !== undefined
              ? JSON.stringify([
                  ...new Set(
                    patch.wikiPaths
                      .map((p) => p.trim())
                      .filter(Boolean)
                      .map((p) => (p.startsWith("/") ? p : `/${p}`)),
                  ),
                ])
              : String(prev.wiki_paths_json ?? "[]");
          const row = db
            .prepare(
              `UPDATE topics
               SET title = ?, status = ?, priority = ?, ownership_mode = ?, delegation_state = ?,
                   standing_bar = ?, check_interval_minutes = ?, summary = ?,
                   next_action = ?, wiki_paths_json = ?, nudged_at = ?, updated_at = ?, last_touched_at = ?
               WHERE id = ?
               RETURNING *`,
            )
            .get(
              title,
              nextStatus,
              nextPriority,
              nextMode,
              nextDelState,
              nextStandingBar,
              nextCheckInterval,
              nextSummary,
              nextAction,
              nextWikiPathsJson,
              nextNudgedAt,
              now,
              now,
              id,
            ) as Record<string, unknown> | undefined;
          if (!row) return null;
          api.emitUpdate();
          api.runtime.emitStatusBoardUpdated();
          return hydrate(row);
        },
        markQuietRead(id, at = new Date().toISOString()) {
          const row = db
            .prepare(
              "UPDATE topics SET last_quiet_read_at = ?, updated_at = ? WHERE id = ? RETURNING *",
            )
            .get(at, at, id) as Record<string, unknown> | undefined;
          if (!row) return null;
          api.emitUpdate();
          api.runtime.emitStatusBoardUpdated();
          return hydrate(row);
        },
        countUnreadQuietByTopic() {
          const map = new Map<string, number>();
          const rows = db
            .prepare(
              `SELECT q.topic_id AS topic_id, COUNT(*) AS cnt
               FROM quiet_updates q
               INNER JOIN topics t ON t.id = q.topic_id
               WHERE t.last_quiet_read_at IS NULL OR q.created_at > t.last_quiet_read_at
               GROUP BY q.topic_id`,
            )
            .all() as { topic_id: string; cnt: number }[];
          for (const r of rows) {
            if (Number(r.cnt) > 0) map.set(r.topic_id, Number(r.cnt));
          }
          return map;
        },
        markTopicReconciled(id, at = new Date().toISOString(), opts) {
          const prev = read.get(id) as Record<string, unknown> | undefined;
          if (!prev) return null;
          const nextDelState =
            opts?.delegationState !== undefined
              ? opts.delegationState
              : String(prev.delegation_state ?? "moving");
          const nextAction =
            opts?.nextAction !== undefined
              ? sanitizeTopicNextAction(opts.nextAction)
              : sanitizeTopicNextAction((prev.next_action as string | null) ?? null);
          const row = db
            .prepare(
              `UPDATE topics
               SET last_reconciled_at = ?, delegation_state = ?, next_action = ?, updated_at = ?
               WHERE id = ?
               RETURNING *`,
            )
            .get(at, nextDelState, nextAction, at, id) as Record<string, unknown> | undefined;
          if (!row) return null;
          api.emitUpdate();
          api.runtime.emitStatusBoardUpdated();
          return hydrate(row);
        },
        mergeTopics: mergeTopicsInternal,
        touchTopic(id) {
          const now = new Date().toISOString();
          const row = db
            .prepare(
              "UPDATE topics SET updated_at = ?, last_touched_at = ? WHERE id = ? RETURNING *",
            )
            .get(now, now, id) as Record<string, unknown> | undefined;
          if (!row) return null;
          api.emitUpdate();
          return hydrate(row);
        },
        linkThread: linkThreadInternal,
        attachAsset: (topicId, kind, assetId) => attachAssetInternal(topicId, kind, assetId, false),
        detachAsset: detachAssetInternal,
        autoAttachAssetToTopic: autoAttachAssetToTopicInternal,
        countMessagesByTopic: countMessagesByTopicInternal,
        findTopicForThread: findTopicForThreadInternal,
        resolveInheritedTopic: resolveInheritedTopicFromRefs,
        tagLedger: tagLedgerInternal,
        getLedgerTag(ledgerSeq) {
          const row = readTagStmt.get(ledgerSeq) as Record<string, unknown> | undefined;
          return row ? hydrateTag(row) : null;
        },
        getLatestLedgerTag(beforeSeq) {
          let cursor = beforeSeq !== undefined ? beforeSeq : Number.MAX_SAFE_INTEGER;
          const batchSize = 40;
          while (true) {
            const rows = latestActiveTagBatchStmt.all(cursor, batchSize) as Record<
              string,
              unknown
            >[];
            if (rows.length === 0) break;
            for (const row of rows) {
              const entry = api.runtime.store.ledger.getEntryBySeq(Number(row.ledger_seq));
              if (isQuietMessageEntry(entry)) continue;
              return hydrateTag(row);
            }
            if (rows.length < batchSize) break;
            const nextCursor = Number(rows[rows.length - 1]!.ledger_seq);
            if (nextCursor >= cursor) break;
            cursor = nextCursor;
          }
          return null;
        },
        isQuietUpdateSeq(ledgerSeq) {
          return isQuietUpdateSeqStmt.get(ledgerSeq) !== undefined;
        },
        listLedgerTags(opts) {
          const limit = Math.max(1, Math.min(2000, opts?.limit ?? 500));
          const rows = (
            opts?.topicId
              ? db
                  .prepare(
                    "SELECT * FROM ledger_tags WHERE topic_id = ? ORDER BY ledger_seq DESC LIMIT ?",
                  )
                  .all(opts.topicId, limit)
              : db.prepare("SELECT * FROM ledger_tags ORDER BY ledger_seq DESC LIMIT ?").all(limit)
          ) as Record<string, unknown>[];
          return rows.map(hydrateTag);
        },
        getLedgerTagsMap(limit = 500) {
          const tags = handle.listLedgerTags({ limit });
          const out: Record<number, LedgerTag> = {};
          for (const t of tags) {
            out[t.ledgerSeq] = t;
          }
          return out;
        },
        overrideLedgerTag(ledgerSeq, patch) {
          const existing = handle.getLedgerTag(ledgerSeq);
          const tag = tagLedgerInternal({
            ledgerSeq,
            ...(patch.topicId !== undefined ? { topicId: patch.topicId } : {}),
            ...(patch.threadId !== undefined ? { threadId: patch.threadId } : {}),
            ...(patch.routing !== undefined ? { routing: patch.routing } : {}),
            ...(patch.undone !== undefined ? { undone: patch.undone } : {}),
            reason:
              patch.reason ??
              (patch.undone
                ? "Undone by human"
                : patch.topicId !== undefined
                  ? "Reassigned by human"
                  : (existing?.reason ?? "Updated by human")),
            source: "human",
            confidence: 1,
          });
          if (tag.topicId) {
            handle.touchTopic(tag.topicId);
          }
          return tag;
        },
      };

      const wireRuntimeTopicResolvers = (attach: boolean) => {
        if (typeof api.runtime.setTopicWikiPathsResolver === "function") {
          api.runtime.setTopicWikiPathsResolver(
            attach ? (topicId) => handle.getTopic(topicId)?.wikiPaths : undefined,
          );
        }
        if (typeof api.runtime.setThreadTopicResolver === "function") {
          api.runtime.setThreadTopicResolver(
            attach ? (threadId) => handle.findTopicForThread(threadId)?.id : undefined,
          );
        }
        if (typeof api.runtime.setLedgerTopicResolver === "function") {
          api.runtime.setLedgerTopicResolver(
            attach
              ? (ledgerSeq) => {
                  const tag = handle.getLedgerTag(ledgerSeq);
                  return tag && !tag.undone && tag.topicId ? tag.topicId : undefined;
                }
              : undefined,
          );
        }
      };

      handles.set(api.runtime, handle);
      wireRuntimeTopicResolvers(true);
      api.registerService({
        start() {
          handles.set(api.runtime, handle);
          wireRuntimeTopicResolvers(true);
        },
        stop() {
          wireRuntimeTopicResolvers(false);
          if (handles.get(api.runtime) === handle) {
            handles.delete(api.runtime);
          }
        },
      });

      const pickActionString = (
        payload: Record<string, unknown>,
        ...keys: readonly string[]
      ): string | undefined => {
        for (const key of keys) {
          const val = payload[key];
          if (typeof val === "string" && val.trim().length > 0) return val.trim();
        }
        return undefined;
      };

      const parseAssetPayload = (
        payload: Record<string, unknown>,
      ): { readonly id: string; readonly kind: TopicAssetKind; readonly assetId: string } => {
        const id = pickActionString(payload, "id");
        const kind = payload["kind"];
        const assetId = pickActionString(payload, "assetId", "asset_id");
        if (!id || (kind !== "page" && kind !== "design" && kind !== "thread") || !assetId) {
          throw new Error("Expected topic id, kind ('page' | 'design' | 'thread'), and assetId");
        }
        return { id, kind, assetId };
      };

      api.registerAction("link_thread", (payload) => {
        const id = pickActionString(payload, "id");
        const threadId = pickActionString(payload, "threadId", "thread_id");
        if (!id || !threadId) {
          throw new Error("Expected topic and thread IDs");
        }
        const topic = linkThreadInternal(id, threadId);
        if (!topic) throw new Error(`Unknown topic: ${id}`);
        return { ok: true, data: { topic } };
      });

      api.registerAction("attach_asset", (payload) => {
        const { id, kind, assetId } = parseAssetPayload(payload);
        const topic = attachAssetInternal(id, kind, assetId, false);
        if (!topic) throw new Error(`Unknown topic: ${id}`);
        return { ok: true, data: { topic } };
      });

      api.registerAction("detach_asset", (payload) => {
        const { id, kind, assetId } = parseAssetPayload(payload);
        const topic = detachAssetInternal(id, kind, assetId);
        if (!topic) throw new Error(`Unknown topic: ${id}`);
        return { ok: true, data: { topic } };
      });

      api.registerAction("list_tags", (payload) => {
        const topicId = pickActionString(payload, "topicId", "topic_id");
        const limit = typeof payload["limit"] === "number" ? payload["limit"] : undefined;
        return {
          ok: true,
          data: {
            tags: handle.listLedgerTags({
              ...(topicId !== undefined ? { topicId } : {}),
              ...(limit !== undefined ? { limit } : {}),
            }),
          },
        };
      });

      api.onHook("thread.before_fork", (ctx) => {
        if (pendingForks.size > 256) {
          const oldest = pendingForks.keys().next().value;
          if (oldest !== undefined) pendingForks.delete(oldest);
        }
        pendingForks.set(ctx.threadId, {
          ...(ctx.topicId ? { explicitTopicId: ctx.topicId } : {}),
          parentId: ctx.parentId,
        });
        return { action: "proceed" };
      });

      // Automatically link thread_fork / thread_land ledger events and preserve reply topic tags.
      api.onEvent((event) => {
        if (event.type === "quiet_update") {
          db.prepare(
            "INSERT OR IGNORE INTO quiet_updates (ledger_seq, topic_id, created_at) VALUES (?, ?, ?)",
          ).run(event.entry.seq, event.topicId, event.entry.createdAt);
          if (!db.prepare("SELECT 1 FROM ledger_tags WHERE ledger_seq = ?").get(event.entry.seq)) {
            const now = event.entry.createdAt || new Date().toISOString();
            db.prepare(
              `INSERT OR IGNORE INTO ledger_tags
               (ledger_seq, topic_id, thread_id, routing, confidence, reason, source, undone, shadow_routing, shadow_fork_title, created_at, updated_at)
               VALUES (?, ?, NULL, 'stay_main', 1, 'quiet_update', 'decision', 0, NULL, NULL, ?, ?)`,
            ).run(event.entry.seq, event.topicId, now, now);
            api.runtime.emitLedgerTagged(
              hydrateTag(readTagStmt.get(event.entry.seq) as Record<string, unknown>),
            );
          }
          api.emitUpdate();
          api.runtime.emitStatusBoardUpdated();
          return;
        }
        if (event.type === "thread_updated") {
          const pending = pendingForks.get(event.thread.id);
          if (pending) {
            pendingForks.delete(event.thread.id);
            if (pending.explicitTopicId || (pending.parentId && pending.parentId !== "main")) {
              autoAttachAssetToTopicInternal("thread", event.thread.id, {
                explicitTopicId: pending.explicitTopicId,
                threadId: pending.parentId,
              });
            }
          }
          return;
        }
        if (event.type !== "ledger_entry") return;
        const entry = event.entry;
        if (entry.kind === "message" && entry.role === "human" && entry.actor === "human") {
          const explicit = event.explicitTopicId?.trim();
          if (explicit && handle.getTopic(explicit)) {
            const tag = tagLedgerInternal({
              ledgerSeq: entry.seq,
              topicId: explicit,
              routing: "stay_main",
              confidence: 1,
              reason: "Pinned from topic context",
              source: "human",
            });
            handle.touchTopic(explicit);
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
            return;
          }
          if (entry.refs.some((r) => r.relation === "replies_to")) {
            const inheritedTopicId = resolveInheritedTopicFromRefs(entry);
            if (inheritedTopicId) {
              const tag = tagLedgerInternal({
                ledgerSeq: entry.seq,
                topicId: inheritedTopicId,
                routing: "stay_main",
                confidence: 1,
                reason: "Inherited from replied-to message",
                source: "decision",
              });
              handle.touchTopic(inheritedTopicId);
              api.runtime.emitLedgerTagged(tag);
              api.runtime.emitStatusBoardUpdated();
            }
          }
          return;
        }
        if (entry.kind === "message" && entry.role === "assistant") {
          if (handle.getLedgerTag(entry.seq)) return;
          const explicitTopic = event.explicitTopicId?.trim();
          if (explicitTopic && !isQuietMessageEntry(entry) && handle.getTopic(explicitTopic)) {
            const tag = tagLedgerInternal({
              ledgerSeq: entry.seq,
              topicId: explicitTopic,
              routing: "stay_main",
              confidence: 1,
              reason: "Explicit project notice",
              source: "decision",
            });
            handle.touchTopic(explicitTopic);
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
            return;
          }
          const replyTargetRef = entry.refs.find((r) => r.relation === "replies_to");
          const originEntry = replyTargetRef
            ? api.runtime.store.ledger.getEntryById(replyTargetRef.target as never)
            : null;
          const originSeq = originEntry?.seq ?? 0;
          const originTopicId = resolveInheritedTopicFromRefs(entry);

          const pendingSwitch = lastTurnTopicSwitch;
          const switchFresh = pendingSwitch !== null && Date.now() - pendingSwitch.atMs <= 120_000;
          const switchedDuringTurn =
            switchFresh &&
            pendingSwitch !== null &&
            (pendingSwitch.explicitLedgerSeq === entry.seq ||
              (originSeq > 0 && pendingSwitch.explicitLedgerSeq === originSeq) ||
              (originSeq > 0 &&
                pendingSwitch.explicitLedgerSeq === null &&
                pendingSwitch.afterSeq === originSeq));
          if (
            pendingSwitch !== null &&
            (!switchFresh || (originSeq > 0 && pendingSwitch.afterSeq <= originSeq))
          ) {
            lastTurnTopicSwitch = null;
          }

          if (
            switchedDuringTurn &&
            pendingSwitch &&
            handle.getTopic(pendingSwitch.topicId) &&
            pendingSwitch.topicId !== originTopicId
          ) {
            const tag = tagLedgerInternal({
              ledgerSeq: entry.seq,
              topicId: pendingSwitch.topicId,
              routing: "stay_main",
              confidence: 1,
              reason: "Switched via topics_upsert",
              source: "decision",
            });
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
            return;
          }
          if (originTopicId) {
            const tag = tagLedgerInternal({
              ledgerSeq: entry.seq,
              topicId: originTopicId,
              routing: "stay_main",
              confidence: 1,
              reason: "Inherited from originating message",
              source: "decision",
            });
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
          }
          return;
        }
        if (entry.kind === "thread_fork") {
          let topicId: string | null = null;
          const origin = api.runtime.store.ledger.getThread(entry.threadId)?.origin;
          const isBackground = origin === "automation" || origin === "reflection";
          // 1. Check if a tag already references this threadId (e.g., auto_fork pre-tag)
          const byThread = db
            .prepare(
              "SELECT topic_id FROM ledger_tags WHERE thread_id = ? AND topic_id IS NOT NULL AND undone = 0 ORDER BY ledger_seq DESC LIMIT 1",
            )
            .get(entry.threadId) as { topic_id?: string } | undefined;
          if (byThread?.topic_id) topicId = byThread.topic_id;
          // 1b. Check if the thread was already linked explicitly (e.g. thread_fork with topic_id)
          if (!topicId) topicId = findTopicForThreadInternal(entry.threadId)?.id ?? null;
          // 2. Check refs on the fork entry (skip for background automations/reflections).
          if (!topicId && !isBackground && entry.refs.length > 0) {
            for (const ref of entry.refs) {
              const targetEntry = api.runtime.store.ledger.getEntryById(ref.target as never);
              const targetTag = targetEntry ? handle.getLedgerTag(targetEntry.seq) : null;
              if (targetTag && !targetTag.undone && targetTag.topicId) {
                topicId = targetTag.topicId;
                break;
              }
            }
          }
          // 2b. Route by canonical project scope (/projects/<slug> or repo cwd) before falling back to Main's latest topic.
          if (!topicId && !isBackground) {
            const openTopics = handle.listTopics();
            const projectHints = collectProjectSlugsForTopics(openTopics, (tid) =>
              api.runtime.store.ledger.getThread(tid as never),
            );
            const candidates = openTopics.map((t) => ({
              id: t.id,
              title: t.title,
              status: t.status,
              ledgerSeq: t.ledgerSeq,
              createdAt: t.createdAt,
              projectSlugs: projectHints.get(t) ?? [],
              threadCount: t.threadIds.length,
            }));
            topicId =
              findUniqueOpenTopicByProject(candidates, entry.wikiPaths, entry.cwd)?.id ?? null;
          }
          // 3. Fall back to Main's latest tagged human Topic (never for automations/reflections).
          if (!topicId && !isBackground) {
            topicId =
              autoAttachAssetToTopicInternal("thread", entry.threadId, { threadId: "main" })?.id ??
              null;
          }
          if (topicId) {
            linkThreadInternal(topicId, entry.threadId);
            const tag = tagLedgerInternal({
              ledgerSeq: entry.seq,
              topicId,
              threadId: entry.threadId,
              routing: "stay_main",
              confidence: 1,
              reason: "Auto-linked thread fork",
              source: "decision",
            });
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
          }
        } else if (entry.kind === "thread_land") {
          const matchedTopic = findTopicForThreadInternal(entry.threadId);
          if (matchedTopic) {
            linkThreadInternal(matchedTopic.id, entry.threadId);
            const tag = tagLedgerInternal({
              ledgerSeq: entry.seq,
              topicId: matchedTopic.id,
              threadId: entry.threadId,
              routing: "stay_main",
              confidence: 1,
              reason: "Auto-linked thread land",
              source: "decision",
            });
            api.runtime.emitLedgerTagged(tag);
            api.runtime.emitStatusBoardUpdated();
          }
        }
      });

      api.onHook("thread.after_seal", ({ thread, outcome }) => {
        if (outcome !== "landed") return;
        const now = new Date().toISOString();
        const where = "WHERE EXISTS (SELECT 1 FROM json_each(thread_ids_json) WHERE value=?)";
        const cleanLandSummary =
          thread.interactive && thread.landSummary ? sanitizeTopicSummary(thread.landSummary) : "";
        const result = cleanLandSummary
          ? db
              .prepare(`UPDATE topics SET summary=?, updated_at=?, last_touched_at=? ${where}`)
              .run(cleanLandSummary, now, now, thread.id)
          : db
              .prepare(`UPDATE topics SET updated_at=?, last_touched_at=? ${where}`)
              .run(now, now, thread.id);
        if (result.changes) {
          api.emitUpdate();
          api.runtime.emitStatusBoardUpdated();
        }
      });

      for (const operation of Object.keys(operations) as Operation[]) {
        const { description, properties, required } = operations[operation];
        api.registerTool(
          {
            name: `topics_${operation}`,
            description,
            supervisorOnly: operation !== "list",
            inputSchema: { type: "object", properties, required, additionalProperties: false },
          },
          (_, input) => run(operation, input),
        );
        api.registerAction(operation, (input) => ({ ok: true, data: run(operation, input) }));
      }
      api.registerCommand(
        {
          name: "topics",
          description: "Manage Topics (ongoing human workstreams)",
          usage:
            "fk topics [list [--all] | add <title> | update <id> | close <id> | merge <target-id> <source-id...> | stale [days]] [--status S] [--source-status done|dropped] [--summary TEXT] [--next-action TEXT] [--thread ID] [--page ID] [--design ID]",
        },
        (args) => {
          const { operation, payload } = command(args);
          const data = run(operation, payload);
          const rows = data.topics ?? [data.topic!];
          const output = rows
            .map(
              (t) => `${t.id} [${t.status}] ${t.title}${t.nextAction ? ` · ${t.nextAction}` : ""}`,
            )
            .join("\n");
          return { ok: true, output: output || "No matching topics.", data };
        },
      );
    },
  };
}
