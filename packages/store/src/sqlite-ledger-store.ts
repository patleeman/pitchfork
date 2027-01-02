import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ApprovalId,
  ApprovalListOptions,
  ApprovalRecord,
  ApprovalStatus,
  AttentionAction,
  AttentionId,
  AttentionItem,
  AttentionKind,
  AttentionListFilter,
  AttentionOption,
  AttentionQueueCounts,
  AttentionResolution,
  AttentionSecretMeta,
  AttentionStatus,
  CanonicalInboxItem,
  CreateAttentionInput,
  EntryId,
  EntryRef,
  ExternalRefRecord,
  InboxClaimOptions,
  InboxListFilter,
  InboxProjectionResult,
  InboxReplyTier,
  LedgerEntry,
  LedgerEntryKind,
  LedgerEntryPayload,
  LedgerListener,
  LedgerReadOptions,
  LedgerStore,
  MainAttention,
  MonologueJobState,
  NewApprovalInput,
  NewExternalRefInput,
  NewInboxItem,
  NewLedgerEntry,
  NewSegmentInput,
  NewThreadInput,
  NewWaitpointInput,
  NewWikiProposalInput,
  OwnerId,
  ProposalId,
  PruneSettledRecordsResult,
  SegmentId,
  SegmentPatch,
  SegmentRecord,
  SegmentSealReason,
  SettleMonologueJobCasInput,
  ThreadId,
  ThreadListFilter,
  ThreadPatch,
  ThreadRecord,
  ThreadStatus,
  VerificationRecord,
  WaitpointKind,
  WaitpointRecord,
  WaitpointStatus,
  WakeTier,
  WikiProposalRecord,
  WikiProposalStatus,
} from "@pitchfork/core";
import {
  deriveInboxReplyTier,
  generateUlid,
  newApprovalId,
  newAttentionId,
  newEntryId,
  newProposalId,
  newSegmentId,
  newThreadId,
} from "@pitchfork/core";
import { applyLedgerMigrations, sweepStaleAttentionRows } from "./migrations.js";

const DEFAULT_INBOX_LIST_LIMIT = 500;
const DEFAULT_PRUNE_MAX_AGE_DAYS = 30;
const MS_PER_DAY = 86_400_000;

const ACTIVE_THREAD_STATUSES: readonly ThreadStatus[] = [
  "active",
  "waiting_approval",
  "waiting_human",
  "waiting_children",
  "ready_to_land",
];
const ACTIVE_STATUS_SQL_LIST =
  "'active', 'waiting_approval', 'waiting_human', 'waiting_children', 'ready_to_land'";
const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_THREAD_STATUSES);

function isExactActiveStatuses(statuses: readonly ThreadStatus[] | undefined): boolean {
  if (!statuses || statuses.length !== ACTIVE_THREAD_STATUSES.length) return false;
  for (const s of statuses) {
    if (!ACTIVE_STATUS_SET.has(s)) return false;
  }
  return true;
}

interface RawLedgerRow {
  seq: number;
  id: string;
  kind: string;
  actor: string;
  created_at: string;
  refs_json: string;
  payload_json: string;
}

interface RawInboxRow {
  id: string;
  source_kind: string;
  source_id: string;
  source_version: string;
  owner_id: OwnerId;
  group_key: string | null;
  priority: CanonicalInboxItem["priority"];
  wake_tier: WakeTier;
  reply_tier: InboxReplyTier | null;
  title: string;
  body: string;
  payload_json: string;
  status: CanonicalInboxItem["status"];
  created_at: string;
  updated_at: string;
  presented_at: string | null;
  resolved_at: string | null;
  deferred_until: string | null;
  replied_at: string | null;
  replied_entry_seq: number | null;
}

interface RawWaitpointRow {
  token_id: string;
  idempotency_key: string;
  run_id: string;
  owner_id: OwnerId;
  kind: WaitpointKind;
  status: WaitpointStatus;
  ttl_at: string;
  resolved_payload_json: string | null;
  created_at: string;
  resolved_at: string | null;
}

function hydrateWaitpoint(row: RawWaitpointRow): WaitpointRecord {
  return {
    tokenId: row.token_id,
    idempotencyKey: row.idempotency_key,
    runId: row.run_id,
    ownerId: row.owner_id,
    kind: row.kind,
    status: row.status,
    ttlAt: row.ttl_at,
    createdAt: row.created_at,
    ...(row.resolved_payload_json !== null
      ? { resolvedPayload: JSON.parse(row.resolved_payload_json) as Record<string, unknown> }
      : {}),
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  };
}

function hydrateInbox(row: RawInboxRow): CanonicalInboxItem {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  const replyTier =
    row.reply_tier === "needs_reply" || row.reply_tier === "brief_update"
      ? row.reply_tier
      : deriveInboxReplyTier({
          sourceKind: row.source_kind,
          priority: row.priority,
          payload,
        });
  return {
    id: row.id,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    ownerId: row.owner_id,
    ...(row.group_key !== null ? { groupKey: row.group_key } : {}),
    priority: row.priority,
    wakeTier: row.wake_tier,
    replyTier,
    title: row.title,
    body: row.body,
    payload,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.presented_at !== null ? { presentedAt: row.presented_at } : {}),
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
    ...(row.deferred_until !== null ? { deferredUntil: row.deferred_until } : {}),
    ...(row.replied_at !== null ? { repliedAt: row.replied_at } : {}),
    ...(typeof row.replied_entry_seq === "number"
      ? { repliedEntrySeq: row.replied_entry_seq }
      : {}),
  };
}

interface RawThreadRow {
  id: string;
  parent_id: string | null;
  root_ancestor_id: string;
  depth: number;
  fork_ref: string;
  title: string;
  goal: string;
  role: ThreadRecord["role"];
  status: ThreadStatus;
  wake_tier: WakeTier;
  base_sha: string | null;
  interactive: number;
  origin: string | null;
  cwd: string | null;
  host: string;
  wiki_commit: string;
  wiki_paths_json: string;
  explicit_wiki_paths_json: string | null;
  involvement: ThreadRecord["involvement"];
  log_path: string;
  land_summary: string | null;
  verification_json: string | null;
  created_at: string;
  updated_at: string;
  sealed_at: string | null;
}

interface RawSegmentRow {
  id: string;
  owner_key: string;
  ordinal: number;
  provider: string;
  model: string | null;
  native_session_id: string | null;
  host: string;
  cwd: string | null;
  status: SegmentRecord["status"];
  started_at: string;
  ended_at: string | null;
  seal_reason: SegmentSealReason | null;
}

interface RawApprovalRow {
  id: string;
  thread_key: string;
  segment_id: string | null;
  source: ApprovalRecord["source"];
  status: ApprovalStatus;
  request_json: string;
  decision_json: string | null;
  created_at: string;
  resolved_at: string | null;
}

interface RawProposalRow {
  id: string;
  thread_key: string;
  path: string;
  action: WikiProposalRecord["action"];
  diff_text: string;
  content_text: string | null;
  reason: string;
  source_entries_json: string;
  status: WikiProposalStatus;
  git_commit: string | null;
  rejection_reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

interface RawExternalRefRow {
  uri: string;
  provider: string;
  title: string;
  summary: string;
  ledger_seq: number;
  attached_at: string;
}

function splitOwnerKey(ownerId: OwnerId): { ownerKey: string; ownerThreadId: string | null } {
  return ownerId === "main"
    ? { ownerKey: "main", ownerThreadId: null }
    : { ownerKey: ownerId, ownerThreadId: ownerId };
}

function hydrateEntry(row: RawLedgerRow): LedgerEntry {
  const payload = JSON.parse(row.payload_json) as LedgerEntryPayload;
  const refs = JSON.parse(row.refs_json) as EntryRef[];
  return {
    ...payload,
    seq: row.seq,
    id: row.id as EntryId,
    actor: row.actor,
    createdAt: row.created_at,
    refs,
  };
}

function hydrateThread(row: RawThreadRow): ThreadRecord {
  const base: ThreadRecord = {
    id: row.id as ThreadId,
    parentId: row.parent_id === null ? "main" : (row.parent_id as ThreadId),
    rootAncestorId: row.root_ancestor_id as ThreadId,
    depth: row.depth,
    forkRef: row.fork_ref,
    title: row.title,
    goal: row.goal,
    role: row.role,
    wakeTier: row.wake_tier,
    ...(row.base_sha !== null ? { baseSha: row.base_sha } : {}),
    ...(row.interactive === 1 ? { interactive: true } : {}),
    ...(row.origin !== null ? { origin: row.origin } : {}),
    status: row.status,
    host: row.host,
    wikiCommit: row.wiki_commit,
    wikiPaths: JSON.parse(row.wiki_paths_json) as string[],
    ...(row.explicit_wiki_paths_json !== null
      ? { explicitWikiPaths: JSON.parse(row.explicit_wiki_paths_json) as string[] }
      : {}),
    involvement: row.involvement,
    logPath: row.log_path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    ...(row.land_summary !== null ? { landSummary: row.land_summary } : {}),
    ...(row.verification_json !== null
      ? { verification: JSON.parse(row.verification_json) as VerificationRecord }
      : {}),
    ...(row.sealed_at !== null ? { sealedAt: row.sealed_at } : {}),
  };
  return base;
}

function hydrateSegment(row: RawSegmentRow): SegmentRecord {
  return {
    id: row.id as SegmentId,
    ownerId: row.owner_key === "main" ? "main" : (row.owner_key as ThreadId),
    ordinal: row.ordinal,
    provider: row.provider,
    host: row.host,
    status: row.status,
    startedAt: row.started_at,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.native_session_id !== null ? { nativeSessionId: row.native_session_id } : {}),
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
    ...(row.seal_reason !== null ? { sealReason: row.seal_reason } : {}),
  };
}

function hydrateApproval(row: RawApprovalRow): ApprovalRecord {
  return {
    id: row.id as ApprovalId,
    threadId: row.thread_key === "main" ? "main" : (row.thread_key as ThreadId),
    source: row.source,
    status: row.status,
    request: JSON.parse(row.request_json) as Record<string, unknown>,
    createdAt: row.created_at,
    ...(row.segment_id !== null ? { segmentId: row.segment_id as SegmentId } : {}),
    ...(row.decision_json !== null
      ? { decision: JSON.parse(row.decision_json) as Record<string, unknown> }
      : {}),
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  };
}

function hydrateProposal(row: RawProposalRow): WikiProposalRecord {
  return {
    id: row.id as ProposalId,
    threadId: row.thread_key === "main" ? "main" : (row.thread_key as ThreadId),
    path: row.path,
    action: row.action,
    diffText: row.diff_text,
    reason: row.reason,
    sourceEntries: JSON.parse(row.source_entries_json) as string[],
    status: row.status,
    createdAt: row.created_at,
    ...(row.content_text !== null ? { contentText: row.content_text } : {}),
    ...(row.git_commit !== null ? { gitCommit: row.git_commit } : {}),
    ...(row.rejection_reason !== null ? { rejectionReason: row.rejection_reason } : {}),
    ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
  };
}

function hydrateExternalRef(row: RawExternalRefRow): ExternalRefRecord {
  return {
    uri: row.uri,
    provider: row.provider,
    title: row.title,
    summary: row.summary,
    ledgerSeq: row.ledger_seq,
    attachedAt: row.attached_at,
  };
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return canonicalizeJsonValue((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeJsonValue(item)));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined && typeof entry !== "function" && typeof entry !== "symbol") {
      sorted[key] = canonicalizeJsonValue(entry);
    }
  }
  return sorted;
}

function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

function isSameCanonicalPayload(storedPayloadJson: string, inputPayload: unknown): boolean {
  try {
    return (
      canonicalJsonStringify(JSON.parse(storedPayloadJson)) ===
      canonicalJsonStringify(inputPayload ?? {})
    );
  } catch {
    return false;
  }
}

function extractPayload(input: NewLedgerEntry): LedgerEntryPayload {
  const { actor: _actor, createdAt: _createdAt, refs: _refs, ...payload } = input;
  return payload as LedgerEntryPayload;
}

interface RawAttentionRow {
  id: string;
  kind: string;
  source: string;
  thread_key: string;
  thread_id: string | null;
  segment_id: string | null;
  topic_id: string | null;
  anchor_entry_id: string | null;
  anchor_entry_seq: number | null;
  title: string;
  body: string;
  options_json: string | null;
  action_json: string | null;
  secret_meta_json: string | null;
  blocking: number;
  urgent: number;
  dedupe_key: string | null;
  cooldown_until: string | null;
  occurrence_count: number;
  status: string;
  resolution_json: string | null;
  legacy_ref: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function hydrateAttentionItem(row: RawAttentionRow): AttentionItem {
  return {
    id: row.id as AttentionId,
    kind: row.kind as AttentionKind,
    source: row.source,
    threadKey: row.thread_key === "main" ? "main" : (row.thread_key as ThreadId),
    threadId: row.thread_id ? (row.thread_id as ThreadId) : null,
    segmentId: row.segment_id ? (row.segment_id as SegmentId) : null,
    topicId: row.topic_id ?? null,
    anchorEntryId: row.anchor_entry_id ? (row.anchor_entry_id as EntryId) : null,
    anchorEntrySeq:
      typeof row.anchor_entry_seq === "number" && Number.isFinite(row.anchor_entry_seq)
        ? row.anchor_entry_seq
        : null,
    title: row.title,
    body: row.body,
    options: parseJsonOrNull<AttentionOption[]>(row.options_json),
    action: parseJsonOrNull<AttentionAction>(row.action_json),
    secretMeta: parseJsonOrNull<AttentionSecretMeta>(row.secret_meta_json),
    blocking: row.blocking === 1,
    urgent: row.urgent === 1,
    dedupeKey: row.dedupe_key ?? null,
    cooldownUntil: row.cooldown_until ?? null,
    occurrenceCount: Number(row.occurrence_count ?? 1),
    status: row.status as AttentionStatus,
    resolution: parseJsonOrNull<AttentionResolution>(row.resolution_json),
    legacyRef: row.legacy_ref ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  };
}

function hydrateMonologueJob(row: Record<string, unknown>): MonologueJobState {
  return {
    jobKey: String(row["job_key"]),
    loopKey: typeof row["loop_key"] === "string" && row["loop_key"] ? row["loop_key"] : null,
    loopRounds:
      typeof row["loop_rounds"] === "number" && Number.isFinite(row["loop_rounds"])
        ? Math.max(0, Math.trunc(row["loop_rounds"]))
        : 0,
    haltedAt: typeof row["halted_at"] === "string" && row["halted_at"] ? row["halted_at"] : null,
    haltReason:
      typeof row["halt_reason"] === "string" && row["halt_reason"] ? row["halt_reason"] : null,
    haltNotifiedAt:
      typeof row["halt_notified_at"] === "string" && row["halt_notified_at"]
        ? row["halt_notified_at"]
        : null,
    lastDispatchedAt:
      typeof row["last_dispatched_at"] === "string" && row["last_dispatched_at"]
        ? row["last_dispatched_at"]
        : null,
    lastCompletedAt:
      typeof row["last_completed_at"] === "string" && row["last_completed_at"]
        ? row["last_completed_at"]
        : null,
    lastSucceededAt:
      typeof row["last_succeeded_at"] === "string" && row["last_succeeded_at"]
        ? row["last_succeeded_at"]
        : null,
    lastOutcome:
      typeof row["last_outcome"] === "string" && row["last_outcome"] ? row["last_outcome"] : null,
    consecutiveFailures:
      typeof row["consecutive_failures"] === "number" &&
      Number.isFinite(row["consecutive_failures"])
        ? Math.max(0, Math.trunc(row["consecutive_failures"]))
        : 0,
    activeThreadId:
      typeof row["active_thread_id"] === "string" && row["active_thread_id"]
        ? (row["active_thread_id"] as ThreadId)
        : null,
    backoffUntil:
      typeof row["backoff_until"] === "string" && row["backoff_until"]
        ? row["backoff_until"]
        : null,
    lastSummary:
      typeof row["last_summary"] === "string" && row["last_summary"] ? row["last_summary"] : null,
    updatedAt: String(row["updated_at"]),
  };
}

export class SqliteLedgerStore implements LedgerStore {
  readonly #db: DatabaseSync;
  readonly #listeners = new Set<LedgerListener>();
  readonly #stmtInsertEntryAutoSeq: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtGetEntryById: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtGetEntryBySeq: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtLatestSeq: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtGetThread: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtGetSegment: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtGetActiveSegment: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtListSegments: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtCountActiveThreads: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtCountDescendants: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtListSubtree: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtListApprovalsAll: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtListApprovalsByStatus: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtResolveApproval: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtListProposalsAll: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtListProposalsByStatus: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtGetInboxBySource: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtPruneInboxItems: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtPruneApprovals: ReturnType<DatabaseSync["prepare"]>;
  readonly #stmtReadRangeCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  readonly #stmtListThreadsCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  readonly #stmtListApprovalsCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  readonly #upsertInbox;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -32000;
      PRAGMA temp_store = MEMORY;
      PRAGMA mmap_size = 268435456;
    `);
    applyLedgerMigrations(this.#db);
    this.#upsertInbox = this.#db.prepare(`
      INSERT INTO inbox_items (id, source_kind, source_id, source_version, owner_id, group_key,
        priority, wake_tier, reply_tier, title, body, payload_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
      ON CONFLICT(source_kind, source_id, source_version) DO UPDATE SET
        group_key = excluded.group_key, priority = excluded.priority, wake_tier = excluded.wake_tier,
        reply_tier = excluded.reply_tier,
        title = excluded.title, body = excluded.body, payload_json = excluded.payload_json,
        status = COALESCE(retired_status, status),
        resolved_at = CASE WHEN retired_status IS NOT NULL THEN NULL ELSE resolved_at END, retired_status = NULL,
        updated_at = excluded.updated_at
      WHERE owner_id = excluded.owner_id AND (retired_status IS NOT NULL OR
        (group_key, priority, wake_tier, reply_tier, title, body, payload_json) IS NOT
        (excluded.group_key, excluded.priority, excluded.wake_tier, excluded.reply_tier, excluded.title, excluded.body, excluded.payload_json))
      RETURNING *
    `);

    this.#stmtInsertEntryAutoSeq = this.#db.prepare(
      `INSERT INTO ledger_entries (id, kind, actor, created_at, refs_json, payload_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.#stmtGetEntryById = this.#db.prepare("SELECT * FROM ledger_entries WHERE id = ?");
    this.#stmtGetEntryBySeq = this.#db.prepare("SELECT * FROM ledger_entries WHERE seq = ?");
    this.#stmtLatestSeq = this.#db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM ledger_entries",
    );
    this.#stmtGetThread = this.#db.prepare("SELECT * FROM threads WHERE id = ?");
    this.#stmtGetSegment = this.#db.prepare("SELECT * FROM thread_segments WHERE id = ?");
    this.#stmtGetActiveSegment = this.#db.prepare(
      `SELECT * FROM thread_segments
       WHERE owner_key = ? AND status = 'active'
       ORDER BY ordinal DESC LIMIT 1`,
    );
    this.#stmtListSegments = this.#db.prepare(
      "SELECT * FROM thread_segments WHERE owner_key = ? ORDER BY ordinal ASC",
    );
    // Retained blank and completed side chats consume no fork capacity.
    this.#stmtCountActiveThreads = this.#db.prepare(
      `SELECT COUNT(*) AS count FROM threads WHERE status IN (${ACTIVE_STATUS_SQL_LIST})
       AND NOT (interactive = 1 AND status IN ('waiting_human', 'ready_to_land'))`,
    );
    this.#stmtCountDescendants = this.#db.prepare(
      "SELECT COUNT(*) AS count FROM threads WHERE root_ancestor_id = ?",
    );
    this.#stmtListSubtree = this.#db.prepare(
      `SELECT * FROM threads
       WHERE root_ancestor_id = ?
       ORDER BY depth ASC, created_at ASC, id ASC`,
    );
    this.#stmtListApprovalsAll = this.#db.prepare(
      "SELECT * FROM approvals ORDER BY created_at ASC",
    );
    this.#stmtListApprovalsByStatus = this.#db.prepare(
      "SELECT * FROM approvals WHERE status = ? ORDER BY created_at ASC",
    );
    this.#stmtResolveApproval = this.#db.prepare(
      `UPDATE approvals
       SET status = ?, decision_json = ?, resolved_at = ?
       WHERE id = ? AND status = 'pending'
       RETURNING *`,
    );
    this.#stmtListProposalsAll = this.#db.prepare(
      "SELECT * FROM wiki_proposals ORDER BY created_at ASC",
    );
    this.#stmtListProposalsByStatus = this.#db.prepare(
      "SELECT * FROM wiki_proposals WHERE status = ? ORDER BY created_at ASC",
    );
    this.#stmtGetInboxBySource = this.#db.prepare(
      `SELECT * FROM inbox_items
       WHERE source_kind = ? AND source_id = ? AND source_version = ? AND owner_id = ?`,
    );
    this.#stmtPruneInboxItems = this.#db.prepare(
      `DELETE FROM inbox_items
       WHERE status IN ('resolved', 'dismissed')
         AND resolved_at IS NOT NULL
         AND resolved_at < ?`,
    );
    this.#stmtPruneApprovals = this.#db.prepare(
      `DELETE FROM approvals
       WHERE status <> 'pending'
         AND resolved_at IS NOT NULL
         AND resolved_at < ?`,
    );
  }

  /** Exposed only for low-level verification tests (for example testing trigger enforcement). */
  get rawDatabase(): DatabaseSync {
    return this.#db;
  }

  appendEntry(input: NewLedgerEntry): LedgerEntry {
    const id = newEntryId();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const refs = input.refs ?? [];
    const payload = extractPayload(input);
    const payloadJson = JSON.stringify(payload);
    const refsJson = JSON.stringify(refs);

    // Single atomic implicit WAL transaction: `seq` is `INTEGER PRIMARY KEY` on a trigger-protected
    // append-only table (no deletes allowed), so SQLite allocates strict sequential rowids natively.
    const result = this.#stmtInsertEntryAutoSeq.run(
      id,
      payload.kind,
      input.actor,
      createdAt,
      refsJson,
      payloadJson,
    );
    const seq = Number(result.lastInsertRowid);

    const entry: LedgerEntry = {
      ...payload,
      seq,
      id,
      actor: input.actor,
      createdAt,
      refs,
    };

    for (const listener of this.#listeners) {
      listener(entry);
    }
    return entry;
  }

  getEntryById(id: EntryId): LedgerEntry | null {
    const row = this.#stmtGetEntryById.get(id) as RawLedgerRow | undefined;
    return row ? hydrateEntry(row) : null;
  }

  getEntryBySeq(seq: number): LedgerEntry | null {
    const row = this.#stmtGetEntryBySeq.get(seq) as RawLedgerRow | undefined;
    return row ? hydrateEntry(row) : null;
  }

  getLatestSeq(): number {
    const row = this.#stmtLatestSeq.get() as { latest_seq: number };
    return row.latest_seq;
  }

  readTail(limit: number, kinds?: readonly LedgerEntryKind[]): LedgerEntry[] {
    return this.readRange(kinds ? { limit, kinds } : { limit });
  }

  readRange(options: LedgerReadOptions): LedgerEntry[] {
    const limit = Math.max(0, Math.floor(options.limit));
    if (limit === 0) {
      return [];
    }

    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (options.afterSeq !== undefined) {
      clauses.push("seq > ?");
      params.push(options.afterSeq);
    }
    if (options.beforeSeq !== undefined) {
      clauses.push("seq < ?");
      params.push(options.beforeSeq);
    }
    if (options.kinds !== undefined && options.kinds.length > 0) {
      const placeholders = options.kinds.map(() => "?").join(", ");
      clauses.push(`kind IN (${placeholders})`);
      params.push(...options.kinds);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    // Forward cursor when `afterSeq` is provided without `beforeSeq`; otherwise newest-first window returned in ascending chronological order.
    const forward = options.afterSeq !== undefined && options.beforeSeq === undefined;
    const order = forward ? "ORDER BY seq ASC" : "ORDER BY seq DESC";
    params.push(limit);

    const sql = `SELECT * FROM ledger_entries ${where} ${order} LIMIT ?`;
    let stmt = this.#stmtReadRangeCache.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      if (this.#stmtReadRangeCache.size < 64) {
        this.#stmtReadRangeCache.set(sql, stmt);
      }
    }
    const rows = stmt.all(...params) as unknown as RawLedgerRow[];

    const entries = rows.map(hydrateEntry);
    return forward ? entries : entries.reverse();
  }

  subscribe(listener: LedgerListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  createThread(input: NewThreadInput): ThreadRecord {
    const id = input.id ?? newThreadId();
    const now = input.createdAt ?? new Date().toISOString();
    const status = input.status ?? "active";
    const host = input.host ?? "local";

    let parentSql: string | null = null;
    let rootAncestorId: ThreadId = id;
    let depth = 1;

    if (input.parentId !== "main") {
      const parent = this.getThread(input.parentId);
      if (!parent) {
        throw new Error(`Parent thread does not exist: ${input.parentId}`);
      }
      parentSql = parent.id;
      rootAncestorId = parent.rootAncestorId;
      depth = parent.depth + 1;
    }

    this.#db
      .prepare(
        `INSERT INTO threads (
           id, parent_id, root_ancestor_id, depth, fork_ref, title, goal,
           role, status, cwd, host, wiki_commit, wiki_paths_json, explicit_wiki_paths_json, involvement,
           log_path, created_at, updated_at, base_sha, wake_tier, origin, interactive
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        parentSql,
        rootAncestorId,
        depth,
        input.forkRef,
        input.title,
        input.goal,
        input.role,
        status,
        input.cwd ?? null,
        host,
        input.wikiCommit,
        JSON.stringify(input.wikiPaths),
        input.explicitWikiPaths !== undefined ? JSON.stringify(input.explicitWikiPaths) : null,
        input.involvement,
        input.logPath,
        now,
        now,
        input.baseSha ?? null,
        input.wakeTier ?? "urgent",
        input.origin ?? null,
        input.interactive ? 1 : 0,
      );

    return this.getThread(id)!;
  }

  getThread(id: ThreadId): ThreadRecord | null {
    const row = this.#stmtGetThread.get(id) as RawThreadRow | undefined;
    return row ? hydrateThread(row) : null;
  }

  updateThread(id: ThreadId, patch: ThreadPatch): ThreadRecord {
    return this.#writeTransaction(() => {
      const existing = this.getThread(id);
      if (!existing) {
        throw new Error(`Thread does not exist: ${id}`);
      }
      if (existing.status === "landed" || existing.status === "discarded") {
        throw new Error(`Cannot mutate sealed thread ${id} (${existing.status})`);
      }

      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      const nextStatus = patch.status ?? existing.status;
      const nextSummary =
        patch.landSummary !== undefined ? patch.landSummary : (existing.landSummary ?? null);
      const nextVerification =
        patch.verification !== undefined
          ? JSON.stringify(patch.verification)
          : existing.verification !== undefined
            ? JSON.stringify(existing.verification)
            : null;
      const nextSealedAt =
        patch.sealedAt !== undefined
          ? patch.sealedAt
          : nextStatus === "landed" || nextStatus === "discarded"
            ? updatedAt
            : (existing.sealedAt ?? null);

      const row = this.#db
        .prepare(
          `UPDATE threads
           SET status = ?, land_summary = ?, verification_json = ?, sealed_at = ?, updated_at = ?,
               wake_tier = ?, origin = ?
           WHERE id = ? AND status NOT IN ('landed', 'discarded')
           RETURNING *`,
        )
        .get(
          nextStatus,
          nextSummary,
          nextVerification,
          nextSealedAt,
          updatedAt,
          patch.wakeTier ?? existing.wakeTier ?? "urgent",
          patch.origin ?? existing.origin ?? null,
          id,
        ) as RawThreadRow | undefined;

      if (!row) {
        const current = this.getThread(id);
        if (!current) {
          throw new Error(`Thread does not exist: ${id}`);
        }
        throw new Error(`Cannot mutate sealed thread ${id} (${current.status})`);
      }
      return hydrateThread(row);
    });
  }

  listThreads(filter: ThreadListFilter = {}): ThreadRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.parentId !== undefined) {
      if (filter.parentId === "main") {
        clauses.push("parent_id IS NULL");
      } else {
        clauses.push("parent_id = ?");
        params.push(filter.parentId);
      }
    }
    if (filter.rootAncestorId !== undefined) {
      clauses.push("root_ancestor_id = ?");
      params.push(filter.rootAncestorId);
    }
    if (filter.statuses !== undefined && filter.statuses.length > 0) {
      if (isExactActiveStatuses(filter.statuses)) {
        // Literal IN list lets SQLite match the `idx_threads_active_created` partial index directly.
        clauses.push(`status IN (${ACTIVE_STATUS_SQL_LIST})`);
      } else {
        const placeholders = filter.statuses.map(() => "?").join(", ");
        clauses.push(`status IN (${placeholders})`);
        params.push(...filter.statuses);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = filter.limit !== undefined ? "LIMIT ?" : "";
    if (filter.limit !== undefined) {
      params.push(Math.max(0, Math.floor(filter.limit)));
    }

    const sql = `SELECT * FROM threads ${where} ORDER BY created_at DESC, id DESC ${limitSql}`;
    let stmt = this.#stmtListThreadsCache.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      if (this.#stmtListThreadsCache.size < 64) {
        this.#stmtListThreadsCache.set(sql, stmt);
      }
    }
    const rows = stmt.all(...params) as unknown as RawThreadRow[];
    return rows.map(hydrateThread);
  }

  listSubtree(rootAncestorId: ThreadId): ThreadRecord[] {
    const rows = this.#stmtListSubtree.all(rootAncestorId) as unknown as RawThreadRow[];
    return rows.map(hydrateThread);
  }

  countActiveThreads(): number {
    const row = this.#stmtCountActiveThreads.get() as { count: number };
    return row.count;
  }

  countDescendants(rootAncestorId: ThreadId): number {
    const row = this.#stmtCountDescendants.get(rootAncestorId) as { count: number };
    return row.count;
  }

  createSegment(input: NewSegmentInput): SegmentRecord {
    const id = input.id ?? newSegmentId();
    const { ownerKey, ownerThreadId } = splitOwnerKey(input.ownerId);
    const startedAt = input.startedAt ?? new Date().toISOString();
    const host = input.host ?? "local";

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .prepare(
          "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next_ord FROM thread_segments WHERE owner_key = ?",
        )
        .get(ownerKey) as { next_ord: number };

      this.#db
        .prepare(
          `INSERT INTO thread_segments (
             id, owner_key, owner_thread_id, ordinal, provider, model,
             native_session_id, host, cwd, status, started_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        )
        .run(
          id,
          ownerKey,
          ownerThreadId,
          row.next_ord,
          input.provider,
          input.model ?? null,
          input.nativeSessionId ?? null,
          host,
          input.cwd ?? null,
          startedAt,
        );
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }

    return this.getSegment(id)!;
  }

  getSegment(id: SegmentId): SegmentRecord | null {
    const row = this.#stmtGetSegment.get(id) as RawSegmentRow | undefined;
    return row ? hydrateSegment(row) : null;
  }

  getActiveSegment(ownerId: OwnerId): SegmentRecord | null {
    const { ownerKey } = splitOwnerKey(ownerId);
    const row = this.#stmtGetActiveSegment.get(ownerKey) as RawSegmentRow | undefined;
    return row ? hydrateSegment(row) : null;
  }

  listSegments(ownerId: OwnerId): SegmentRecord[] {
    const { ownerKey } = splitOwnerKey(ownerId);
    const rows = this.#stmtListSegments.all(ownerKey) as unknown as RawSegmentRow[];
    return rows.map(hydrateSegment);
  }

  updateSegment(id: SegmentId, patch: SegmentPatch): SegmentRecord {
    return this.#writeTransaction(() => {
      const existing = this.getSegment(id);
      if (!existing) {
        throw new Error(`Segment does not exist: ${id}`);
      }

      const nextModel = patch.model !== undefined ? patch.model : (existing.model ?? null);
      const nextNative =
        patch.nativeSessionId !== undefined
          ? patch.nativeSessionId
          : (existing.nativeSessionId ?? null);
      const nextStatus = patch.status ?? existing.status;
      const nextEndedAt =
        patch.endedAt !== undefined
          ? patch.endedAt
          : nextStatus !== "active" && existing.endedAt === undefined
            ? new Date().toISOString()
            : (existing.endedAt ?? null);
      const nextReason =
        patch.sealReason !== undefined ? patch.sealReason : (existing.sealReason ?? null);

      const row = this.#db
        .prepare(
          `UPDATE thread_segments
           SET model = ?, native_session_id = ?, status = ?, ended_at = ?, seal_reason = ?
           WHERE id = ?
           RETURNING *`,
        )
        .get(nextModel, nextNative, nextStatus, nextEndedAt, nextReason, id) as
        | RawSegmentRow
        | undefined;

      if (!row) {
        throw new Error(`Segment does not exist: ${id}`);
      }
      return hydrateSegment(row);
    });
  }

  createApproval(input: NewApprovalInput): ApprovalRecord {
    const id = input.id ?? newApprovalId();
    const { ownerKey, ownerThreadId } = splitOwnerKey(input.threadId);
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.#db
      .prepare(
        `INSERT INTO approvals (
           id, thread_key, thread_id, segment_id, source, status, request_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        ownerKey,
        ownerThreadId,
        input.segmentId ?? null,
        input.source,
        JSON.stringify(input.request),
        createdAt,
      );

    return this.getApproval(id)!;
  }

  getApproval(id: ApprovalId): ApprovalRecord | null {
    const row = this.#db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as
      | RawApprovalRow
      | undefined;
    return row ? hydrateApproval(row) : null;
  }

  listApprovals(status?: ApprovalStatus, options?: ApprovalListOptions): ApprovalRecord[] {
    if (!options || (options.threadId === undefined && options.limit === undefined)) {
      const rows = (status !== undefined
        ? this.#stmtListApprovalsByStatus.all(status)
        : this.#stmtListApprovalsAll.all()) as unknown as RawApprovalRow[];
      return rows.map(hydrateApproval);
    }

    if (options.limit !== undefined && Math.floor(options.limit) <= 0) {
      return [];
    }

    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (status !== undefined) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (options.threadId !== undefined) {
      const { ownerKey } = splitOwnerKey(options.threadId);
      clauses.push("thread_key = ?");
      params.push(ownerKey);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = options.limit !== undefined ? "LIMIT ?" : "";
    if (options.limit !== undefined) {
      params.push(Math.floor(options.limit));
    }

    const sql = `SELECT * FROM approvals ${where} ORDER BY created_at ASC ${limitSql}`;
    let stmt = this.#stmtListApprovalsCache.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      if (this.#stmtListApprovalsCache.size < 16) {
        this.#stmtListApprovalsCache.set(sql, stmt);
      }
    }
    const rows = stmt.all(...params) as unknown as RawApprovalRow[];
    return rows.map(hydrateApproval);
  }

  resolveApproval(
    id: ApprovalId,
    status: Exclude<ApprovalStatus, "pending">,
    decision?: Record<string, unknown>,
    resolvedAt?: string,
  ): ApprovalRecord {
    const ts = resolvedAt ?? new Date().toISOString();
    const row = this.#stmtResolveApproval.get(
      status,
      decision !== undefined ? JSON.stringify(decision) : null,
      ts,
      id,
    ) as RawApprovalRow | undefined;
    if (row) return hydrateApproval(row);
    const existing = this.getApproval(id);
    if (!existing) {
      throw new Error(`Approval does not exist: ${id}`);
    }
    throw new Error(`Approval ${id} is already resolved (${existing.status})`);
  }

  createAttentionItem(input: CreateAttentionInput): {
    readonly item: AttentionItem;
    readonly created: boolean;
    readonly deduped: boolean;
  } {
    return this.#writeTransaction(() => {
      const nowIso = input.createdAt ?? new Date().toISOString();
      const nowMs = Date.parse(nowIso);
      const validNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      const legacyRef = input.legacyRef?.trim() || null;
      if (legacyRef) {
        const existingLegacy = this.#db
          .prepare("SELECT * FROM attention_items WHERE legacy_ref = ?")
          .get(legacyRef) as RawAttentionRow | undefined;
        if (existingLegacy) {
          return { item: hydrateAttentionItem(existingLegacy), created: false, deduped: true };
        }
      }

      const dedupeKey = input.dedupeKey?.trim() || null;
      const computedCooldownUntil =
        input.cooldownUntil !== undefined
          ? input.cooldownUntil
          : typeof input.cooldownHours === "number" &&
              Number.isFinite(input.cooldownHours) &&
              input.cooldownHours > 0
            ? new Date(validNowMs + input.cooldownHours * 3_600_000).toISOString()
            : null;

      if (dedupeKey && (input.status ?? "open") === "open") {
        const existingOpen = this.#db
          .prepare("SELECT * FROM attention_items WHERE dedupe_key = ? AND status = 'open'")
          .get(dedupeKey) as RawAttentionRow | undefined;
        if (existingOpen) {
          const nextUrgent = existingOpen.urgent === 1 || input.urgent === true ? 1 : 0;
          const nextCooldown = computedCooldownUntil ?? existingOpen.cooldown_until;
          const nextTitle = input.title.trim().slice(0, 120) || existingOpen.title;
          const nextBody = (input.body ?? existingOpen.body).slice(0, 1200);
          const updated = this.#db
            .prepare(
              `UPDATE attention_items
               SET occurrence_count = occurrence_count + 1,
                   urgent = ?,
                   title = ?,
                   body = ?,
                   cooldown_until = ?,
                   updated_at = ?
               WHERE id = ?
               RETURNING *`,
            )
            .get(nextUrgent, nextTitle, nextBody, nextCooldown, nowIso, existingOpen.id) as
            | RawAttentionRow
            | undefined;
          return {
            item: hydrateAttentionItem(updated ?? existingOpen),
            created: false,
            deduped: true,
          };
        }

        // Durable cooldown suppression across restarts for recently resolved/dismissed notices.
        const recentCooldown = this.#db
          .prepare(
            `SELECT * FROM attention_items
             WHERE dedupe_key = ? AND cooldown_until IS NOT NULL AND cooldown_until > ?
             ORDER BY cooldown_until DESC LIMIT 1`,
          )
          .get(dedupeKey, nowIso) as RawAttentionRow | undefined;
        if (recentCooldown) {
          const bumped = this.#db
            .prepare(
              `UPDATE attention_items
               SET occurrence_count = occurrence_count + 1,
                   updated_at = ?
               WHERE id = ?
               RETURNING *`,
            )
            .get(nowIso, recentCooldown.id) as RawAttentionRow | undefined;
          return {
            item: hydrateAttentionItem(bumped ?? recentCooldown),
            created: false,
            deduped: true,
          };
        }
      }

      const id = input.id ?? newAttentionId();
      const { ownerKey, ownerThreadId } = splitOwnerKey(input.threadId);
      const blocking = input.kind === "approval" ? 1 : input.blocking ? 1 : 0;
      const urgent = input.urgent ? 1 : 0;
      const status = input.status ?? "open";
      const resolvedAt = status === "open" ? null : nowIso;
      const title = input.title.replace(/\s+/g, " ").trim().slice(0, 120) || "Needs attention";
      const body = (input.body ?? "").slice(0, 1200);
      const optionsJson =
        input.options && input.options.length > 0 ? JSON.stringify(input.options) : null;
      const actionJson = input.action ? JSON.stringify(input.action) : null;
      const secretMetaJson = input.secretMeta
        ? JSON.stringify({
            name: input.secretMeta.name,
            ...(input.secretMeta.envFile ? { envFile: input.secretMeta.envFile } : {}),
            injectThreads: Boolean(input.secretMeta.injectThreads),
          })
        : null;
      const resolutionJson = input.resolution ? JSON.stringify(input.resolution) : null;

      this.#db
        .prepare(
          `INSERT INTO attention_items (
             id, kind, source, thread_key, thread_id, segment_id, topic_id,
             anchor_entry_id, anchor_entry_seq, title, body, options_json,
             action_json, secret_meta_json, blocking, urgent, dedupe_key,
             cooldown_until, occurrence_count, status, resolution_json,
             legacy_ref, created_at, updated_at, resolved_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.kind,
          input.source,
          ownerKey,
          ownerThreadId,
          input.segmentId ?? null,
          input.topicId?.trim() || null,
          input.anchorEntryId ?? null,
          input.anchorEntrySeq ?? null,
          title,
          body,
          optionsJson,
          actionJson,
          secretMetaJson,
          blocking,
          urgent,
          dedupeKey,
          computedCooldownUntil,
          status,
          resolutionJson,
          legacyRef,
          nowIso,
          nowIso,
          resolvedAt,
        );

      const inserted = this.#db
        .prepare("SELECT * FROM attention_items WHERE id = ?")
        .get(id) as unknown as RawAttentionRow;
      return { item: hydrateAttentionItem(inserted), created: true, deduped: false };
    });
  }

  getAttentionItem(id: string): AttentionItem | null {
    const row = this.#db.prepare("SELECT * FROM attention_items WHERE id = ?").get(id) as
      | RawAttentionRow
      | undefined;
    return row ? hydrateAttentionItem(row) : null;
  }

  getAttentionByLegacyRef(legacyRef: string): AttentionItem | null {
    const row = this.#db
      .prepare("SELECT * FROM attention_items WHERE legacy_ref = ?")
      .get(legacyRef) as RawAttentionRow | undefined;
    return row ? hydrateAttentionItem(row) : null;
  }

  getOpenAttentionByDedupeKey(dedupeKey: string): AttentionItem | null {
    const row = this.#db
      .prepare("SELECT * FROM attention_items WHERE dedupe_key = ? AND status = 'open'")
      .get(dedupeKey) as RawAttentionRow | undefined;
    return row ? hydrateAttentionItem(row) : null;
  }

  getAttentionByDedupeKeyOrCooldown(dedupeKey: string, nowIso?: string): AttentionItem | null {
    const open = this.getOpenAttentionByDedupeKey(dedupeKey);
    if (open) return open;
    const ts = nowIso ?? new Date().toISOString();
    const cooldown = this.#db
      .prepare(
        `SELECT * FROM attention_items
         WHERE dedupe_key = ? AND cooldown_until IS NOT NULL AND cooldown_until > ?
         ORDER BY cooldown_until DESC LIMIT 1`,
      )
      .get(dedupeKey, ts) as RawAttentionRow | undefined;
    return cooldown ? hydrateAttentionItem(cooldown) : null;
  }

  listAttentionItems(filter: AttentionListFilter = {}): AttentionItem[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    const status = filter.status ?? "open";
    if (status !== "all") {
      clauses.push("status = ?");
      params.push(status);
    }
    if (filter.topicId !== undefined && filter.topicId.trim().length > 0) {
      clauses.push("topic_id = ?");
      params.push(filter.topicId.trim());
    }
    if (filter.threadId !== undefined) {
      const { ownerKey } = splitOwnerKey(filter.threadId);
      clauses.push("thread_key = ?");
      params.push(ownerKey);
    }
    if (filter.kinds && filter.kinds.length > 0) {
      clauses.push(`kind IN (${filter.kinds.map(() => "?").join(", ")})`);
      params.push(...filter.kinds);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitSql = filter.limit !== undefined ? "LIMIT ?" : "";
    if (filter.limit !== undefined) {
      params.push(Math.max(0, Math.floor(filter.limit)));
    }
    const rows = this.#db
      .prepare(
        `SELECT * FROM attention_items ${where}
         ORDER BY
           CASE WHEN kind IN ('approval', 'secret') OR blocking = 1 THEN 1 ELSE 0 END DESC,
           urgent DESC,
           created_at DESC,
           id DESC
         ${limitSql}`,
      )
      .all(...params) as unknown as RawAttentionRow[];
    return rows.map(hydrateAttentionItem);
  }

  countOpenAttentionByTopic(): AttentionQueueCounts {
    const rows = this.#db
      .prepare(
        `SELECT COALESCE(topic_id, '__unscoped__') AS topic_key, COUNT(*) AS cnt
         FROM attention_items
         WHERE status = 'open'
         GROUP BY topic_key`,
      )
      .all() as Array<{ topic_key: string; cnt: number }>;
    let total = 0;
    const perTopic: Record<string, number> = {};
    for (const row of rows) {
      const count = Number(row.cnt ?? 0);
      total += count;
      if (row.topic_key !== "__unscoped__") {
        perTopic[row.topic_key] = count;
      }
    }
    return { total, perTopic };
  }

  updateAttentionItem(
    id: string,
    patch: {
      readonly title?: string;
      readonly body?: string;
      readonly urgent?: boolean;
      readonly topicId?: string | null;
      readonly anchorEntryId?: EntryId | null;
      readonly anchorEntrySeq?: number | null;
      readonly options?: readonly AttentionOption[] | null;
      readonly action?: AttentionAction | null;
      readonly cooldownUntil?: string | null;
      readonly occurrenceCount?: number;
    },
  ): AttentionItem | null {
    return this.#writeTransaction(() => {
      const existing = this.getAttentionItem(id);
      if (!existing) return null;
      const updatedAt = new Date().toISOString();
      const row = this.#db
        .prepare(
          `UPDATE attention_items
           SET title = ?,
               body = ?,
               urgent = ?,
               topic_id = ?,
               anchor_entry_id = ?,
               anchor_entry_seq = ?,
               options_json = ?,
               action_json = ?,
               cooldown_until = ?,
               occurrence_count = ?,
               updated_at = ?
           WHERE id = ?
           RETURNING *`,
        )
        .get(
          patch.title !== undefined ? patch.title.slice(0, 120) : existing.title,
          patch.body !== undefined ? patch.body.slice(0, 1200) : existing.body,
          patch.urgent !== undefined ? (patch.urgent ? 1 : 0) : existing.urgent ? 1 : 0,
          patch.topicId !== undefined ? patch.topicId : existing.topicId,
          patch.anchorEntryId !== undefined ? patch.anchorEntryId : existing.anchorEntryId,
          patch.anchorEntrySeq !== undefined ? patch.anchorEntrySeq : existing.anchorEntrySeq,
          patch.options !== undefined
            ? patch.options && patch.options.length > 0
              ? JSON.stringify(patch.options)
              : null
            : existing.options
              ? JSON.stringify(existing.options)
              : null,
          patch.action !== undefined
            ? patch.action
              ? JSON.stringify(patch.action)
              : null
            : existing.action
              ? JSON.stringify(existing.action)
              : null,
          patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil,
          patch.occurrenceCount !== undefined ? patch.occurrenceCount : existing.occurrenceCount,
          updatedAt,
          id,
        ) as RawAttentionRow | undefined;
      return row ? hydrateAttentionItem(row) : null;
    });
  }

  resolveAttentionItem(
    id: string,
    status: Exclude<AttentionStatus, "open">,
    resolution?: AttentionResolution,
    resolvedAt?: string,
  ): AttentionItem | null {
    const ts = resolvedAt ?? new Date().toISOString();
    const row = this.#db
      .prepare(
        `UPDATE attention_items
         SET status = ?,
             resolution_json = ?,
             updated_at = ?,
             resolved_at = ?
         WHERE id = ? AND status = 'open'
         RETURNING *`,
      )
      .get(status, resolution ? JSON.stringify(resolution) : null, ts, ts, id) as
      | RawAttentionRow
      | undefined;
    return row ? hydrateAttentionItem(row) : null;
  }

  cancelOpenBlockingAttentionForThread(threadId: ThreadId, reason?: string): AttentionItem[] {
    const ts = new Date().toISOString();
    const resolutionJson = JSON.stringify({
      actor: "reconciler",
      method: "thread_settled",
      ...(reason ? { reason } : {}),
    });
    const rows = this.#db
      .prepare(
        `UPDATE attention_items
         SET status = 'cancelled',
             resolution_json = ?,
             updated_at = ?,
             resolved_at = ?
         WHERE thread_id = ? AND status = 'open' AND blocking = 1
         RETURNING *`,
      )
      .all(resolutionJson, ts, ts, threadId) as unknown as RawAttentionRow[];
    return rows.map(hydrateAttentionItem);
  }

  expireOpenNoticesForThread(threadId: ThreadId, reason?: string): AttentionItem[] {
    const ts = new Date().toISOString();
    const resolutionJson = JSON.stringify({
      actor: "system",
      method: "thread_sealed_cleanup",
      ...(reason ? { reason } : {}),
    });
    const rows = this.#db
      .prepare(
        `UPDATE attention_items
         SET status = 'expired',
             resolution_json = ?,
             updated_at = ?,
             resolved_at = ?
         WHERE thread_id = ? AND status = 'open' AND kind = 'notice' AND blocking = 0
         RETURNING *`,
      )
      .all(resolutionJson, ts, ts, threadId) as unknown as RawAttentionRow[];
    return rows.map(hydrateAttentionItem);
  }

  supersedeOpenChatDecisions(options?: {
    readonly excludeId?: string;
    readonly beforeSeq?: number;
    readonly reason?: string;
  }): AttentionItem[] {
    const ts = new Date().toISOString();
    const resolutionJson = JSON.stringify({
      actor: "system",
      method: "superseded_by_human_reply",
      ...(options?.reason ? { reason: options.reason } : {}),
    });
    const clauses = [
      "status = 'open'",
      "thread_key = 'main'",
      "kind = 'decision'",
      "blocking = 0",
      "source IN ('ask_directive', 'auto_detect')",
    ];
    const params: (string | number)[] = [resolutionJson, ts, ts];
    if (options?.excludeId) {
      clauses.push("id <> ?");
      params.push(options.excludeId);
    }
    if (typeof options?.beforeSeq === "number" && Number.isFinite(options.beforeSeq)) {
      clauses.push("(anchor_entry_seq IS NULL OR anchor_entry_seq < ?)");
      params.push(options.beforeSeq);
    }
    const rows = this.#db
      .prepare(
        `UPDATE attention_items
         SET status = 'expired',
             resolution_json = ?,
             updated_at = ?,
             resolved_at = ?
         WHERE ${clauses.join(" AND ")}
         RETURNING *`,
      )
      .all(...params) as unknown as RawAttentionRow[];
    return rows.map(hydrateAttentionItem);
  }

  sweepStaleAttentionItems(nowIso?: string): number {
    return this.#writeTransaction(() =>
      sweepStaleAttentionRows(this.#db, nowIso ?? new Date().toISOString()),
    );
  }

  countAttentionNudgesToday(topicId: string, dayIso: string): number {
    const start = `${dayIso}T00:00:00.000Z`;
    const nextDate = new Date(`${start}`);
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    const end = nextDate.toISOString();
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM attention_items
         WHERE topic_id = ?
           AND kind = 'decision'
           AND urgent = 0
           AND blocking = 0
           AND created_at >= ?
           AND created_at < ?`,
      )
      .get(topicId, start, end) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  createWikiProposal(
    input: NewWikiProposalInput,
    onSuperseded?: (proposal: WikiProposalRecord) => void,
  ): WikiProposalRecord {
    const id = input.id ?? newProposalId();
    const { ownerKey, ownerThreadId } = splitOwnerKey(input.threadId);
    const createdAt = input.createdAt ?? new Date().toISOString();

    const { proposal, superseded } = this.#writeTransaction(() => {
      // The runtime supplies the canonical preview path. Close every pending
      // revision, including duplicates left by older versions.
      const rows = this.#db
        .prepare(
          `UPDATE wiki_proposals SET status = 'rejected', rejection_reason = ?, resolved_at = ?
         WHERE thread_key = ? AND path = ? AND status = 'pending'
         RETURNING *`,
        )
        .all(`Superseded by ${id}`, createdAt, ownerKey, input.path) as unknown as RawProposalRow[];

      this.#db
        .prepare(
          `INSERT INTO wiki_proposals (
             id, thread_key, thread_id, path, action, diff_text, content_text,
             reason, source_entries_json, status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(
          id,
          ownerKey,
          ownerThreadId,
          input.path,
          input.action,
          input.diffText,
          input.contentText ?? null,
          input.reason,
          JSON.stringify(input.sourceEntries),
          createdAt,
        );

      return { proposal: this.getWikiProposal(id)!, superseded: rows.map(hydrateProposal) };
    });
    for (const previous of superseded) onSuperseded?.(previous);
    return proposal;
  }

  getWikiProposal(id: ProposalId): WikiProposalRecord | null {
    const row = this.#db.prepare("SELECT * FROM wiki_proposals WHERE id = ?").get(id) as
      | RawProposalRow
      | undefined;
    return row ? hydrateProposal(row) : null;
  }

  listWikiProposals(status?: WikiProposalStatus): WikiProposalRecord[] {
    const rows = (status !== undefined
      ? this.#stmtListProposalsByStatus.all(status)
      : this.#stmtListProposalsAll.all()) as unknown as RawProposalRow[];
    return rows.map(hydrateProposal);
  }

  resolveWikiProposal(
    id: ProposalId,
    status: Exclude<WikiProposalStatus, "pending">,
    details?: {
      readonly gitCommit?: string;
      readonly rejectionReason?: string;
      readonly resolvedAt?: string;
    },
  ): WikiProposalRecord {
    const ts = details?.resolvedAt ?? new Date().toISOString();
    const row = this.#db
      .prepare(
        `UPDATE wiki_proposals
         SET status = ?, git_commit = ?, rejection_reason = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'
         RETURNING *`,
      )
      .get(status, details?.gitCommit ?? null, details?.rejectionReason ?? null, ts, id) as
      | RawProposalRow
      | undefined;
    if (row) return hydrateProposal(row);
    const existing = this.getWikiProposal(id);
    if (!existing) {
      throw new Error(`Wiki proposal does not exist: ${id}`);
    }
    throw new Error(`Wiki proposal ${id} is already resolved (${existing.status})`);
  }

  attachExternalRef(input: NewExternalRefInput): ExternalRefRecord {
    const attachedAt = input.attachedAt ?? new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO external_refs (uri, provider, title, summary, ledger_seq, attached_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.uri, input.provider, input.title, input.summary, input.ledgerSeq, attachedAt);
    return this.getExternalRef(input.uri)!;
  }

  getExternalRef(uri: string): ExternalRefRecord | null {
    const row = this.#db.prepare("SELECT * FROM external_refs WHERE uri = ?").get(uri) as
      | RawExternalRefRow
      | undefined;
    return row ? hydrateExternalRef(row) : null;
  }

  listExternalRefs(limit = 50): ExternalRefRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM external_refs ORDER BY attached_at DESC LIMIT ?")
      .all(Math.max(0, Math.floor(limit))) as unknown as RawExternalRefRow[];
    return rows.map(hydrateExternalRef);
  }

  #writeTransaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  listThreadInbox(): CanonicalInboxItem[] {
    const rows = this.#db
      .prepare(`SELECT * FROM inbox_items WHERE owner_id = 'main'
      AND source_kind = 'thread' AND status IN ('queued','presented','snoozed')`)
      .all();
    return (rows as unknown as RawInboxRow[]).map(hydrateInbox);
  }

  /** Apply one authoritative snapshot atomically. Omission by a partial provider is inconclusive. */
  projectInbox(
    inputs: readonly NewInboxItem[],
    complete: ReadonlySet<string> = new Set(),
  ): InboxProjectionResult {
    return this.#writeTransaction(() => {
      const rows = this.#db
        .prepare(`SELECT * FROM inbox_items WHERE owner_id = 'main'
        AND status IN ('queued','presented','snoozed') ORDER BY priority, created_at, id`)
        .all() as unknown as RawInboxRow[];
      const key = (kind: string, id: string, version: string) =>
        JSON.stringify([kind, id, version]);
      const current = new Map(
        rows.map((r) => [key(r.source_kind, r.source_id, r.source_version), r]),
      );
      const live = new Set<string>();
      let changed = false;
      for (const input of inputs) {
        const row = current.get(key(input.sourceKind, input.sourceId, input.sourceVersion ?? "1"));
        const nextReplyTier = deriveInboxReplyTier({
          sourceKind: input.sourceKind,
          priority: input.priority,
          ...(input.payload ? { payload: input.payload } : {}),
          ...(input.replyTier ? { explicitTier: input.replyTier } : {}),
        });
        if (
          row &&
          row.title === input.title &&
          row.body === (input.body ?? "") &&
          row.priority === input.priority &&
          row.wake_tier === (input.wakeTier ?? "batched") &&
          row.reply_tier === nextReplyTier &&
          row.group_key === (input.groupKey ?? null) &&
          isSameCanonicalPayload(row.payload_json, input.payload)
        ) {
          live.add(row.id);
          continue;
        }
        const item = this.upsertInboxItem(input);
        live.add(item.id);
        if (item.status !== "resolved" && item.status !== "dismissed") changed = true;
      }
      const now = new Date().toISOString();
      for (const row of rows) {
        if (live.has(row.id)) continue;
        if (
          ["approval", "ask_human", "wiki"].includes(row.source_kind) ||
          (["task", "alert", "extension"].includes(row.source_kind) &&
            complete.has(JSON.parse(row.payload_json).extensionId))
        ) {
          this.#setStatus(row.id, "resolved", undefined, now, true);
          changed = true;
        }
      }
      const items = changed
        ? this.listInboxItems({ ownerId: "main", statuses: ["queued", "presented", "snoozed"] })
        : rows.map(hydrateInbox);
      return { live, changed, items };
    });
  }

  upsertInboxItem(input: NewInboxItem): CanonicalInboxItem {
    const now = new Date().toISOString();
    const version = input.sourceVersion ?? "1";
    const owner = input.ownerId ?? "main";
    const replyTier = deriveInboxReplyTier({
      sourceKind: input.sourceKind,
      priority: input.priority,
      ...(input.payload ? { payload: input.payload } : {}),
      ...(input.replyTier ? { explicitTier: input.replyTier } : {}),
    });
    // Refresh the projection without reopening a decision or changing bundle ownership.
    const row =
      this.#upsertInbox.get(
        input.id ?? `inb_${generateUlid()}`,
        input.sourceKind,
        input.sourceId,
        version,
        owner,
        input.groupKey ?? null,
        input.priority,
        input.wakeTier ?? "batched",
        replyTier,
        input.title,
        input.body ?? "",
        canonicalJsonStringify(input.payload ?? {}),
        input.createdAt ? new Date(input.createdAt).toISOString() : now,
        now,
      ) ?? this.#stmtGetInboxBySource.get(input.sourceKind, input.sourceId, version, owner);
    if (!row) throw new Error("Inbox source already belongs to another owner");
    return hydrateInbox(row as unknown as RawInboxRow);
  }

  getInboxItem(id: string): CanonicalInboxItem | null {
    const row = this.#db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id);
    return row ? hydrateInbox(row as unknown as RawInboxRow) : null;
  }

  listInboxItems(filter: InboxListFilter = {}): CanonicalInboxItem[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.ownerId !== undefined) {
      conditions.push("owner_id = ?");
      params.push(filter.ownerId);
    }
    if (filter.statuses) {
      if (!filter.statuses.length) return [];
      conditions.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    const limit =
      filter.limit !== undefined ? Math.max(0, Math.floor(filter.limit)) : DEFAULT_INBOX_LIST_LIMIT;
    if (limit === 0) return [];
    const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
    const rows = this.#db
      .prepare(`SELECT * FROM inbox_items ${where}
      ORDER BY CASE reply_tier WHEN 'needs_reply' THEN 0 ELSE 1 END,
        priority, created_at, id LIMIT ?`)
      .all(...params, limit);
    return (rows as unknown as RawInboxRow[]).map(hydrateInbox);
  }

  recordInboxReply(
    id: string,
    details: { readonly repliedAt?: string; readonly repliedEntrySeq?: number },
  ): CanonicalInboxItem {
    const repliedAt = details.repliedAt ?? new Date().toISOString();
    return this.#writeTransaction(() => {
      const existing = this.getInboxItem(id);
      if (!existing) throw new Error(`Unknown inbox item: ${id}`);
      if (
        existing.status === "resolved" ||
        existing.status === "dismissed" ||
        existing.repliedAt !== undefined
      ) {
        throw new Error(`Inbox item already handled: ${id}`);
      }
      const res = this.#db
        .prepare(
          `UPDATE inbox_items
           SET replied_at = ?, replied_entry_seq = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('resolved', 'dismissed') AND replied_at IS NULL`,
        )
        .run(repliedAt, details.repliedEntrySeq ?? null, repliedAt, id);
      if (Number(res.changes) === 0) {
        throw new Error(`Inbox item already handled: ${id}`);
      }
      return this.#setStatus(id, "resolved", undefined, repliedAt, false);
    });
  }

  /**
   * Atomically settles an optional linked waitpoint (enforcing TTL expiry and
   * single-winner resolution) AND marks the Inbox item replied/resolved in one
   * SQLite write transaction. Any failure rolls back both changes.
   */
  settleInboxReplyAtomic(input: {
    readonly id: string;
    readonly repliedAt?: string;
    readonly repliedEntrySeq?: number;
    readonly waitpointTokenId?: string;
    readonly waitpointPayload?: Record<string, unknown>;
  }): { readonly item: CanonicalInboxItem; readonly waitpoint?: WaitpointRecord } {
    const repliedAt = input.repliedAt ?? new Date().toISOString();
    return this.#writeTransaction(() => {
      const existing = this.getInboxItem(input.id);
      if (!existing) throw new Error(`Unknown inbox item: ${input.id}`);
      if (
        existing.status === "resolved" ||
        existing.status === "dismissed" ||
        existing.repliedAt !== undefined
      ) {
        throw new Error(`Inbox item already handled: ${input.id}`);
      }

      let resolvedWaitpoint: WaitpointRecord | undefined;
      if (input.waitpointTokenId) {
        const wpRow = this.#db
          .prepare("SELECT * FROM waitpoints WHERE token_id = ?")
          .get(input.waitpointTokenId) as unknown as RawWaitpointRow | undefined;
        if (!wpRow) {
          throw new Error(
            `WAITPOINT_NOT_FOUND: Linked waitpoint not found: ${input.waitpointTokenId}`,
          );
        }
        if (
          wpRow.status === "expired" ||
          (wpRow.status === "waiting" && wpRow.ttl_at <= repliedAt)
        ) {
          throw new Error(`WAITPOINT_EXPIRED: Linked waitpoint expired: ${input.waitpointTokenId}`);
        }
        if (wpRow.status !== "waiting") {
          throw new Error(
            `WAITPOINT_CONFLICT: Linked waitpoint already settled: ${input.waitpointTokenId}`,
          );
        }
        const updatedWp = this.#db
          .prepare(
            `UPDATE waitpoints
             SET status = 'resolved', resolved_payload_json = ?, resolved_at = ?
             WHERE token_id = ? AND status = 'waiting' AND (ttl_at IS NULL OR ttl_at > ?)
             RETURNING *`,
          )
          .get(
            input.waitpointPayload ? JSON.stringify(input.waitpointPayload) : null,
            repliedAt,
            input.waitpointTokenId,
            repliedAt,
          ) as unknown as RawWaitpointRow | undefined;
        if (!updatedWp) {
          throw new Error(
            `WAITPOINT_CONFLICT: Linked waitpoint could not be resolved: ${input.waitpointTokenId}`,
          );
        }
        resolvedWaitpoint = hydrateWaitpoint(updatedWp);
      }

      const res = this.#db
        .prepare(
          `UPDATE inbox_items
           SET replied_at = ?, replied_entry_seq = ?, updated_at = ?
           WHERE id = ? AND status NOT IN ('resolved', 'dismissed') AND replied_at IS NULL`,
        )
        .run(repliedAt, input.repliedEntrySeq ?? null, repliedAt, input.id);
      if (Number(res.changes) === 0) {
        throw new Error(`Inbox item already handled: ${input.id}`);
      }
      const item = this.#setStatus(input.id, "resolved", undefined, repliedAt, false);
      return {
        item,
        ...(resolvedWaitpoint ? { waitpoint: resolvedWaitpoint } : {}),
      };
    });
  }

  createWaitpoint(input: NewWaitpointInput): WaitpointRecord {
    const tokenId = input.tokenId ?? `wp_${generateUlid()}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const ttlAt = new Date(input.ttlAt).toISOString();
    return this.#writeTransaction(() => {
      this.#db
        .prepare(
          `INSERT INTO waitpoints (
            token_id, idempotency_key, run_id, owner_id, kind, status, ttl_at, created_at
          ) VALUES (?, ?, ?, ?, ?, 'waiting', ?, ?)
          ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .run(
          tokenId,
          input.idempotencyKey,
          input.runId,
          input.ownerId,
          input.kind,
          ttlAt,
          createdAt,
        );
      const row = this.#db
        .prepare("SELECT * FROM waitpoints WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as unknown as RawWaitpointRow | undefined;
      if (!row) throw new Error(`Failed to persist waitpoint for key ${input.idempotencyKey}`);
      return hydrateWaitpoint(row);
    });
  }

  getWaitpoint(tokenId: string): WaitpointRecord | null {
    const row = this.#db
      .prepare("SELECT * FROM waitpoints WHERE token_id = ?")
      .get(tokenId) as unknown as RawWaitpointRow | undefined;
    return row ? hydrateWaitpoint(row) : null;
  }

  getWaitpointByIdempotencyKey(idempotencyKey: string): WaitpointRecord | null {
    const row = this.#db
      .prepare("SELECT * FROM waitpoints WHERE idempotency_key = ?")
      .get(idempotencyKey) as unknown as RawWaitpointRow | undefined;
    return row ? hydrateWaitpoint(row) : null;
  }

  listWaitpoints(
    filter: {
      readonly ownerId?: OwnerId;
      readonly runId?: string;
      readonly statuses?: readonly WaitpointStatus[];
      readonly limit?: number;
    } = {},
  ): WaitpointRecord[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.ownerId !== undefined) {
      conditions.push("owner_id = ?");
      params.push(filter.ownerId);
    }
    if (filter.runId !== undefined) {
      conditions.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      conditions.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    const limit =
      filter.limit !== undefined ? Math.max(0, Math.floor(filter.limit)) : DEFAULT_INBOX_LIST_LIMIT;
    if (limit === 0) return [];
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.#db
      .prepare(`SELECT * FROM waitpoints ${where} ORDER BY created_at ASC, token_id ASC LIMIT ?`)
      .all(...params, limit) as unknown as RawWaitpointRow[];
    return rows.map(hydrateWaitpoint);
  }

  resolveWaitpoint(
    tokenId: string,
    status: Exclude<WaitpointStatus, "waiting">,
    payload?: Record<string, unknown>,
    resolvedAt = new Date().toISOString(),
  ): WaitpointRecord | null {
    const iso = new Date(resolvedAt).toISOString();
    return this.#writeTransaction(() => {
      if (status === "resolved") {
        // Atomically guard against resolving a waitpoint whose TTL has already elapsed.
        const expired = this.#db
          .prepare(
            `UPDATE waitpoints
             SET status = 'expired', resolved_at = ?
             WHERE token_id = ? AND status = 'waiting' AND ttl_at IS NOT NULL AND ttl_at <= ?`,
          )
          .run(iso, tokenId, iso);
        if (Number(expired.changes) > 0) {
          return null;
        }
        const row = this.#db
          .prepare(
            `UPDATE waitpoints
             SET status = ?, resolved_payload_json = ?, resolved_at = ?
             WHERE token_id = ? AND status = 'waiting' AND (ttl_at IS NULL OR ttl_at > ?)
             RETURNING *`,
          )
          .get(status, payload ? JSON.stringify(payload) : null, iso, tokenId, iso) as unknown as
          | RawWaitpointRow
          | undefined;
        return row ? hydrateWaitpoint(row) : null;
      }
      const row = this.#db
        .prepare(
          `UPDATE waitpoints
           SET status = ?, resolved_payload_json = ?, resolved_at = ?
           WHERE token_id = ? AND status = 'waiting'
           RETURNING *`,
        )
        .get(status, payload ? JSON.stringify(payload) : null, iso, tokenId) as unknown as
        | RawWaitpointRow
        | undefined;
      return row ? hydrateWaitpoint(row) : null;
    });
  }

  expireWaitpoints(now = new Date().toISOString()): WaitpointRecord[] {
    const iso = new Date(now).toISOString();
    return this.#writeTransaction(() => {
      const rows = this.#db
        .prepare(
          `UPDATE waitpoints
           SET status = 'expired', resolved_at = ?
           WHERE status = 'waiting' AND ttl_at <= ?
           RETURNING *`,
        )
        .all(iso, iso) as unknown as RawWaitpointRow[];
      return rows.map(hydrateWaitpoint);
    });
  }

  pruneSettledRecords(maxAgeDays = DEFAULT_PRUNE_MAX_AGE_DAYS): PruneSettledRecordsResult {
    if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
      throw new Error(`Invalid maxAgeDays: ${maxAgeDays}`);
    }
    const cutoff = new Date(Date.now() - maxAgeDays * MS_PER_DAY).toISOString();
    return this.#writeTransaction(() => {
      const inboxResult = this.#stmtPruneInboxItems.run(cutoff);
      const approvalResult = this.#stmtPruneApprovals.run(cutoff);
      return {
        prunedInboxItems: Number(inboxResult.changes),
        prunedApprovals: Number(approvalResult.changes),
      };
    });
  }

  getMainAttention(ownerId: OwnerId = "main"): MainAttention {
    const row = this.#db.prepare("SELECT * FROM main_attention WHERE owner_id = ?").get(ownerId);
    if (!row) return { ownerId, awaitingItemIds: [] };
    return {
      ownerId,
      awaitingItemIds: JSON.parse(row.awaiting_item_ids_json as string),
      ...(row.awaiting_since ? { awaitingSince: String(row.awaiting_since) } : {}),
      ...(row.awaiting_reason ? { awaitingReason: String(row.awaiting_reason) } : {}),
      ...(row.last_human_at ? { lastHumanAt: String(row.last_human_at) } : {}),
      ...(row.last_presented_at ? { lastPresentedAt: String(row.last_presented_at) } : {}),
      ...(row.last_active_at ? { lastActiveAt: String(row.last_active_at) } : {}),
      ...(typeof row.last_active_seq === "number" ? { lastActiveSeq: row.last_active_seq } : {}),
      ...(row.away_since_at ? { awaySinceAt: String(row.away_since_at) } : {}),
      ...(typeof row.away_since_seq === "number" ? { awaySinceSeq: row.away_since_seq } : {}),
      ...(typeof row.app_focused === "number" ? { appFocused: row.app_focused === 1 } : {}),
      ...(typeof row.client_idle_ms === "number" ? { clientIdleMs: row.client_idle_ms } : {}),
      ...(row.presence_updated_at ? { presenceUpdatedAt: String(row.presence_updated_at) } : {}),
    };
  }

  saveMainAttention(attention: MainAttention): MainAttention {
    return this.#writeTransaction(() => {
      this.#db
        .prepare(
          `INSERT INTO main_attention (
            owner_id, awaiting_item_ids_json, awaiting_since, awaiting_reason,
            last_human_at, last_presented_at,
            last_active_at, last_active_seq, away_since_at, away_since_seq,
            app_focused, client_idle_ms, presence_updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(owner_id) DO UPDATE SET
            awaiting_item_ids_json = excluded.awaiting_item_ids_json,
            awaiting_since = excluded.awaiting_since,
            awaiting_reason = excluded.awaiting_reason,
            last_human_at = excluded.last_human_at,
            last_presented_at = excluded.last_presented_at,
            last_active_at = excluded.last_active_at,
            last_active_seq = excluded.last_active_seq,
            away_since_at = excluded.away_since_at,
            away_since_seq = excluded.away_since_seq,
            app_focused = excluded.app_focused,
            client_idle_ms = excluded.client_idle_ms,
            presence_updated_at = excluded.presence_updated_at`,
        )
        .run(
          attention.ownerId,
          JSON.stringify(attention.awaitingItemIds),
          attention.awaitingSince ?? null,
          attention.awaitingReason ?? null,
          attention.lastHumanAt ?? null,
          attention.lastPresentedAt ?? null,
          attention.lastActiveAt ?? null,
          attention.lastActiveSeq ?? null,
          attention.awaySinceAt ?? null,
          attention.awaySinceSeq ?? null,
          attention.appFocused === undefined ? null : attention.appFocused ? 1 : 0,
          attention.clientIdleMs ?? null,
          attention.presenceUpdatedAt ?? null,
        );
      return this.getMainAttention(attention.ownerId);
    });
  }

  setInboxStatus(
    id: string,
    status: "resolved" | "dismissed" | "snoozed",
    deferredUntil?: string,
    now = new Date().toISOString(),
  ): CanonicalInboxItem {
    return this.#writeTransaction(() => this.#setStatus(id, status, deferredUntil, now, false));
  }

  #setStatus(
    id: string,
    status: "resolved" | "dismissed" | "snoozed",
    deferredUntil: string | undefined,
    now: string,
    retired: boolean,
  ): CanonicalInboxItem {
    const item = this.getInboxItem(id);
    if (!item) throw new Error(`Unknown inbox item: ${id}`);
    if (item.status === "resolved" || item.status === "dismissed") return item;
    const snooze = status === "snoozed";
    if (snooze && !deferredUntil) throw new Error("Snooze requires deferredUntil");
    // Preserve the pre-retirement state. A queued pivot may also carry a deferral.
    const retirement = retired ? (item.status === "snoozed" ? "snoozed" : "queued") : null;
    this.#db
      .prepare(`UPDATE inbox_items SET status = ?, updated_at = ?, resolved_at = ?,
      retired_status = ?, deferred_until = ? WHERE id = ?`)
      .run(
        status,
        now,
        snooze ? null : now,
        retirement,
        snooze
          ? new Date(deferredUntil!).toISOString()
          : retired
            ? (item.deferredUntil ?? null)
            : null,
        id,
      );
    if (item.status === "presented") {
      const attention = this.getMainAttention(item.ownerId);
      const ids = attention.awaitingItemIds.filter((key) => key !== id);
      this.#db
        .prepare(`UPDATE main_attention SET awaiting_item_ids_json = ?,
        awaiting_since = ?, awaiting_reason = ? WHERE owner_id = ?`)
        .run(
          JSON.stringify(ids),
          ids.length ? attention.awaitingSince! : null,
          ids.length ? attention.awaitingReason! : null,
          item.ownerId,
        );
    }
    return this.getInboxItem(id)!;
  }

  claimInboxBundle(options: InboxClaimOptions = {}): CanonicalInboxItem[] {
    const owner = options.ownerId ?? "main";
    const now = new Date(options.now ?? Date.now()).toISOString();
    const limit = options.maxBundleSize ?? 5;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid inbox bundle size");
    return this.#writeTransaction(() => {
      if (this.getMainAttention(owner).awaitingItemIds.length) return [];
      const claimed: CanonicalInboxItem[] = [];
      const present = this.#db.prepare(`UPDATE inbox_items SET status = 'presented',
        updated_at = ?, presented_at = ?, deferred_until = NULL WHERE id = ? RETURNING *`);
      const stale = this.#db.prepare(`UPDATE inbox_items SET status = 'resolved',
        updated_at = ?, resolved_at = ?, deferred_until = NULL WHERE id = ?`);
      // Walk the pending index once per selection. Close each cursor before changing its rows.
      const select = (match: string, params: string[], count: number) => {
        const selected: CanonicalInboxItem[] = [];
        const invalid: string[] = [];
        const rows = this.#db
          .prepare(`SELECT * FROM inbox_items WHERE owner_id = ?
          AND status IN ('queued', 'snoozed') AND wake_tier <> 'silent'
          AND (deferred_until IS NULL OR deferred_until <= ?) ${match}
          ORDER BY priority, created_at, id`)
          .iterate(owner, now, ...params);
        for (const row of rows) {
          const item = hydrateInbox(row as unknown as RawInboxRow);
          if (options.skip?.(item)) continue;
          if (options.validate && !options.validate(item)) {
            invalid.push(item.id);
            continue;
          }
          selected.push(item);
          if (selected.length === count) break;
        }
        for (const id of invalid) stale.run(now, now, id);
        for (const item of selected) {
          claimed.push(hydrateInbox(present.get(now, now, item.id) as unknown as RawInboxRow));
        }
      };
      if (options.itemId !== undefined) select("AND id = ?", [options.itemId], 1);
      else select("", [], 1);
      const group = claimed[0]?.groupKey;
      if (limit > 1 && group !== undefined) select("AND group_key = ?", [group], limit - 1);
      if (claimed.length) {
        this.#db
          .prepare(`INSERT INTO main_attention
          (owner_id, awaiting_item_ids_json, awaiting_since, awaiting_reason, last_presented_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_id) DO UPDATE SET
          awaiting_item_ids_json = excluded.awaiting_item_ids_json,
          awaiting_since = excluded.awaiting_since, awaiting_reason = excluded.awaiting_reason,
          last_presented_at = excluded.last_presented_at`)
          .run(
            owner,
            JSON.stringify(claimed.map((item) => item.id)),
            now,
            options.reason ?? "inbox",
            now,
          );
      }
      return claimed;
    });
  }

  pivotInbox(
    deferredUntil: string,
    now = new Date().toISOString(),
    ownerId: OwnerId = "main",
  ): MainAttention {
    const until = new Date(deferredUntil).toISOString();
    return this.#writeTransaction(() => {
      this.#db
        .prepare(`UPDATE inbox_items SET status = 'queued', deferred_until = ?, updated_at = ?
        WHERE owner_id = ? AND status = 'presented'`)
        .run(until, now, ownerId);
      this.#db
        .prepare(`INSERT INTO main_attention (owner_id, last_human_at) VALUES (?, ?)
        ON CONFLICT(owner_id) DO UPDATE SET awaiting_item_ids_json = '[]',
        awaiting_since = NULL, awaiting_reason = NULL, last_human_at = excluded.last_human_at`)
        .run(ownerId, now);
      return this.getMainAttention(ownerId);
    });
  }

  getMonologueJob(jobKey: string): MonologueJobState | null {
    const row = this.#db.prepare("SELECT * FROM monologue_jobs WHERE job_key = ?").get(jobKey) as
      | Record<string, unknown>
      | undefined;
    return row ? hydrateMonologueJob(row) : null;
  }

  listMonologueJobs(): MonologueJobState[] {
    const rows = this.#db
      .prepare("SELECT * FROM monologue_jobs ORDER BY job_key ASC")
      .all() as Record<string, unknown>[];
    return rows.map(hydrateMonologueJob);
  }

  upsertMonologueJob(job: MonologueJobState): MonologueJobState {
    this.#db
      .prepare(
        `INSERT INTO monologue_jobs (
           job_key, loop_key, loop_rounds, halted_at, halt_reason, halt_notified_at,
           last_dispatched_at, last_completed_at, last_succeeded_at, last_outcome,
           consecutive_failures, active_thread_id, backoff_until, last_summary, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_key) DO UPDATE SET
           loop_key = excluded.loop_key,
           loop_rounds = excluded.loop_rounds,
           halted_at = excluded.halted_at,
           halt_reason = excluded.halt_reason,
           halt_notified_at = excluded.halt_notified_at,
           last_dispatched_at = excluded.last_dispatched_at,
           last_completed_at = excluded.last_completed_at,
           last_succeeded_at = excluded.last_succeeded_at,
           last_outcome = excluded.last_outcome,
           consecutive_failures = excluded.consecutive_failures,
           active_thread_id = excluded.active_thread_id,
           backoff_until = excluded.backoff_until,
           last_summary = excluded.last_summary,
           updated_at = excluded.updated_at`,
      )
      .run(
        job.jobKey,
        job.loopKey ?? null,
        Math.max(0, Math.trunc(job.loopRounds ?? 0)),
        job.haltedAt ?? null,
        job.haltReason ?? null,
        job.haltNotifiedAt ?? null,
        job.lastDispatchedAt,
        job.lastCompletedAt,
        job.lastSucceededAt ?? null,
        job.lastOutcome,
        Math.max(0, Math.trunc(job.consecutiveFailures)),
        job.activeThreadId,
        job.backoffUntil,
        job.lastSummary,
        job.updatedAt,
      );
    return this.getMonologueJob(job.jobKey)!;
  }

  settleMonologueJob(input: SettleMonologueJobCasInput): MonologueJobState | null {
    const hasLoopKey = input.loopKey !== undefined;
    const hasLoopRounds = input.loopRounds !== undefined;
    const hasHaltedAt = input.haltedAt !== undefined;
    const hasHaltReason = input.haltReason !== undefined;
    const hasHaltNotifiedAt = input.haltNotifiedAt !== undefined;
    const res = this.#db
      .prepare(
        `UPDATE monologue_jobs
         SET loop_key = CASE WHEN ? = 1 THEN ? ELSE loop_key END,
             loop_rounds = CASE WHEN ? = 1 THEN ? ELSE loop_rounds END,
             halted_at = CASE WHEN ? = 1 THEN ? ELSE halted_at END,
             halt_reason = CASE WHEN ? = 1 THEN ? ELSE halt_reason END,
             halt_notified_at = CASE WHEN ? = 1 THEN ? ELSE halt_notified_at END,
             last_completed_at = ?,
             last_succeeded_at = COALESCE(?, last_succeeded_at),
             last_outcome = ?,
             consecutive_failures = ?,
             active_thread_id = NULL,
             backoff_until = ?,
             last_summary = ?,
             updated_at = ?
         WHERE job_key = ? AND active_thread_id = ?`,
      )
      .run(
        hasLoopKey ? 1 : 0,
        input.loopKey ?? null,
        hasLoopRounds ? 1 : 0,
        Math.max(0, Math.trunc(input.loopRounds ?? 0)),
        hasHaltedAt ? 1 : 0,
        input.haltedAt ?? null,
        hasHaltReason ? 1 : 0,
        input.haltReason ?? null,
        hasHaltNotifiedAt ? 1 : 0,
        input.haltNotifiedAt ?? null,
        input.lastCompletedAt,
        input.lastSucceededAt ?? null,
        input.lastOutcome,
        Math.max(0, Math.trunc(input.consecutiveFailures)),
        input.backoffUntil,
        input.lastSummary,
        input.updatedAt,
        input.jobKey,
        input.expectedThreadId,
      );
    if (Number(res.changes) === 0) {
      return null;
    }
    return this.getMonologueJob(input.jobKey);
  }

  deleteMonologueJob(jobKey: string): void {
    this.#db.prepare("DELETE FROM monologue_jobs WHERE job_key = ?").run(jobKey);
  }

  backup(destPath: string): void {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { force: true });
    }
    const escaped = resolved.replace(/'/g, "''");
    this.#db.exec(`VACUUM INTO '${escaped}'`);
  }

  close(): void {
    this.#listeners.clear();
    this.#db.close();
  }
}
