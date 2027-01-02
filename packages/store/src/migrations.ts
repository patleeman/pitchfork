import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const MIGRATION_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Generates a deterministic valid `att_<26-char-Crockford-Base32-ULID>` ID from a legacy ref
 * so backfilled rows strictly satisfy `isAttentionId()` and remain idempotent across re-runs.
 */
function deterministicAttentionUlid(legacyRef: string): string {
  const digest = crypto.createHash("sha256").update(`attention_v16:${legacyRef}`).digest();
  let bits = 0n;
  for (let i = 0; i < 16; i++) {
    bits = (bits << 8n) | BigInt(digest[i]!);
  }
  const chars = new Array<string>(26);
  for (let i = 25; i >= 0; i--) {
    chars[i] = MIGRATION_CROCKFORD[Number(bits & 31n)]!;
    bits >>= 5n;
  }
  return `att_${chars.join("")}`;
}

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly disableForeignKeys?: boolean;
}

const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
      CREATE TABLE ledger_entries (
        seq          INTEGER PRIMARY KEY,
        id           TEXT NOT NULL UNIQUE,
        kind         TEXT NOT NULL,
        actor        TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        refs_json    TEXT NOT NULL DEFAULT '[]',
        payload_json TEXT NOT NULL
      );

      CREATE INDEX idx_ledger_entries_kind_seq
        ON ledger_entries(kind, seq);

      CREATE TRIGGER ledger_entries_no_update
      BEFORE UPDATE ON ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'ledger_entries is immutable and append-only');
      END;

      CREATE TRIGGER ledger_entries_no_delete
      BEFORE DELETE ON ledger_entries
      BEGIN
        SELECT RAISE(ABORT, 'ledger_entries is immutable and append-only');
      END;

      CREATE TABLE threads (
        id                TEXT PRIMARY KEY,
        parent_id         TEXT NULL REFERENCES threads(id),
        root_ancestor_id  TEXT NOT NULL REFERENCES threads(id),
        depth             INTEGER NOT NULL CHECK (depth >= 1),
        fork_ref          TEXT NOT NULL,
        title             TEXT NOT NULL,
        goal              TEXT NOT NULL,
        role              TEXT NOT NULL CHECK (role IN ('supervisor', 'worker', 'reviewer')),
        status            TEXT NOT NULL CHECK (status IN (
                            'active', 'waiting_approval', 'waiting_human',
                            'waiting_children', 'ready_to_land', 'landed',
                            'discarded', 'interrupted', 'failed'
                          )),
        cwd               TEXT NULL,
        host              TEXT NOT NULL DEFAULT 'local',
        wiki_commit       TEXT NOT NULL,
        wiki_paths_json   TEXT NOT NULL DEFAULT '[]',
        involvement       TEXT NOT NULL CHECK (involvement IN ('deep-pair', 'check-in', 'hands-off')),
        log_path          TEXT NOT NULL,
        land_summary      TEXT NULL,
        verification_json TEXT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        sealed_at         TEXT NULL
      );

      CREATE INDEX idx_threads_status
        ON threads(status, updated_at);
      CREATE INDEX idx_threads_parent
        ON threads(parent_id, created_at);
      CREATE INDEX idx_threads_root_ancestor
        ON threads(root_ancestor_id, depth, created_at);

      CREATE TABLE thread_segments (
        id                TEXT PRIMARY KEY,
        owner_key         TEXT NOT NULL,
        owner_thread_id   TEXT NULL REFERENCES threads(id),
        ordinal           INTEGER NOT NULL CHECK (ordinal >= 1),
        provider          TEXT NOT NULL,
        model             TEXT NULL,
        native_session_id TEXT NULL,
        host              TEXT NOT NULL DEFAULT 'local',
        cwd               TEXT NULL,
        status            TEXT NOT NULL CHECK (status IN ('active', 'sealed', 'failed')),
        started_at        TEXT NOT NULL,
        ended_at          TEXT NULL,
        seal_reason       TEXT NULL,
        UNIQUE (owner_key, ordinal),
        CHECK (
          (owner_key = 'main' AND owner_thread_id IS NULL)
          OR (owner_key = owner_thread_id)
        )
      );

      CREATE INDEX idx_thread_segments_owner
        ON thread_segments(owner_key, ordinal);

      CREATE TABLE approvals (
        id            TEXT PRIMARY KEY,
        thread_key    TEXT NOT NULL,
        thread_id     TEXT NULL REFERENCES threads(id),
        segment_id    TEXT NULL REFERENCES thread_segments(id),
        source        TEXT NOT NULL CHECK (source IN ('provider', 'ask_human')),
        status        TEXT NOT NULL CHECK (status IN (
                        'pending', 'approved', 'denied', 'answered', 'expired', 'cancelled'
                      )),
        request_json  TEXT NOT NULL,
        decision_json TEXT NULL,
        created_at    TEXT NOT NULL,
        resolved_at   TEXT NULL,
        CHECK (
          (thread_key = 'main' AND thread_id IS NULL)
          OR (thread_key <> 'main' AND thread_id IS NOT NULL AND thread_key = thread_id)
        )
      );

      CREATE INDEX idx_approvals_status
        ON approvals(status, created_at);

      CREATE TABLE wiki_proposals (
        id                  TEXT PRIMARY KEY,
        thread_key          TEXT NOT NULL,
        thread_id           TEXT NULL REFERENCES threads(id),
        path                TEXT NOT NULL,
        action              TEXT NOT NULL CHECK (action IN ('upsert', 'delete')),
        diff_text           TEXT NOT NULL,
        content_text        TEXT NULL,
        reason              TEXT NOT NULL,
        source_entries_json TEXT NOT NULL,
        status              TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        git_commit          TEXT NULL,
        rejection_reason    TEXT NULL,
        created_at          TEXT NOT NULL,
        resolved_at         TEXT NULL,
        CHECK (
          (thread_key = 'main' AND thread_id IS NULL)
          OR (thread_key <> 'main' AND thread_id IS NOT NULL AND thread_key = thread_id)
        )
      );

      CREATE INDEX idx_wiki_proposals_status
        ON wiki_proposals(status, created_at);

      CREATE TABLE external_refs (
        uri         TEXT PRIMARY KEY,
        provider    TEXT NOT NULL,
        title       TEXT NOT NULL,
        summary     TEXT NOT NULL,
        ledger_seq  INTEGER NOT NULL REFERENCES ledger_entries(seq),
        attached_at TEXT NOT NULL
      );

      CREATE INDEX idx_external_refs_attached_at
        ON external_refs(attached_at DESC);
    `,
  },
  {
    version: 2,
    name: "unique_active_segment_per_owner",
    sql: `
      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_segment_per_owner
        ON thread_segments(owner_key)
        WHERE status = 'active';
    `,
  },
  {
    version: 3,
    name: "threads_created_order_indexes",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_threads_created_id
        ON threads(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_threads_status_created
        ON threads(status, created_at DESC, id DESC);
    `,
  },
  {
    version: 4,
    name: "threads_active_partial_index",
    sql: `
      CREATE INDEX IF NOT EXISTS idx_threads_active_created
        ON threads(created_at DESC, id DESC)
        WHERE status IN ('active', 'waiting_approval', 'waiting_human', 'waiting_children', 'ready_to_land');
    `,
  },
  {
    version: 5,
    name: "thread_wakes_and_inbox",
    sql: `
      ALTER TABLE threads ADD COLUMN wake_tier TEXT NOT NULL DEFAULT 'urgent'
        CHECK (wake_tier IN ('silent', 'batched', 'urgent'));
      ALTER TABLE threads ADD COLUMN origin TEXT;

      CREATE TABLE inbox_items (
        id              TEXT PRIMARY KEY NOT NULL,
        source_kind     TEXT NOT NULL,
        source_id       TEXT NOT NULL,
        source_version  TEXT NOT NULL,
        owner_id        TEXT NOT NULL,
        group_key       TEXT,
        priority        INTEGER NOT NULL CHECK (priority IN (10, 20, 30, 40)),
        wake_tier       TEXT NOT NULL CHECK (wake_tier IN ('silent', 'batched', 'urgent')),
        title           TEXT NOT NULL,
        body            TEXT NOT NULL,
        payload_json    TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('queued', 'presented', 'snoozed', 'resolved', 'dismissed')),
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        presented_at    TEXT,
        resolved_at     TEXT,
        deferred_until  TEXT,
        UNIQUE (source_kind, source_id, source_version),
        CHECK (status <> 'snoozed' OR deferred_until IS NOT NULL)
      );
      CREATE INDEX idx_inbox_pending ON inbox_items(owner_id, priority, created_at, id)
        WHERE status IN ('queued', 'snoozed') AND wake_tier <> 'silent';
      CREATE INDEX idx_inbox_status ON inbox_items(owner_id, status);

      CREATE TABLE main_attention (
        owner_id               TEXT PRIMARY KEY NOT NULL,
        awaiting_item_ids_json TEXT NOT NULL DEFAULT '[]',
        awaiting_since         TEXT,
        awaiting_reason        TEXT,
        last_human_at          TEXT,
        last_presented_at      TEXT
      );
    `,
  },
  {
    version: 6,
    name: "inbox_projection_retirement",
    sql: `
      ALTER TABLE inbox_items ADD COLUMN retired_status TEXT CHECK (retired_status IN ('queued', 'snoozed'));
      CREATE INDEX idx_inbox_thread ON inbox_items(owner_id, source_kind, status);
    `,
  },
  {
    version: 7,
    name: "interactive_threads",
    sql: "ALTER TABLE threads ADD COLUMN interactive INTEGER NOT NULL DEFAULT 0 CHECK (interactive IN (0, 1));",
  },
  {
    version: 8,
    name: "worktree_base",
    sql: "ALTER TABLE threads ADD COLUMN base_sha TEXT",
  },
  {
    version: 9,
    name: "main_attention_watermark",
    sql: `
      ALTER TABLE main_attention ADD COLUMN last_active_at TEXT;
      ALTER TABLE main_attention ADD COLUMN last_active_seq INTEGER;
      ALTER TABLE main_attention ADD COLUMN away_since_at TEXT;
      ALTER TABLE main_attention ADD COLUMN away_since_seq INTEGER;
    `,
  },
  {
    version: 10,
    name: "ea_suspended_waitpoints_inbox_reply",
    disableForeignKeys: true,
    sql: `
      CREATE TABLE threads_new (
        id                TEXT PRIMARY KEY,
        parent_id         TEXT NULL REFERENCES threads(id),
        root_ancestor_id  TEXT NOT NULL REFERENCES threads(id),
        depth             INTEGER NOT NULL CHECK (depth >= 1),
        fork_ref          TEXT NOT NULL,
        title             TEXT NOT NULL,
        goal              TEXT NOT NULL,
        role              TEXT NOT NULL CHECK (role IN ('supervisor', 'worker', 'reviewer')),
        status            TEXT NOT NULL CHECK (status IN (
                            'active', 'waiting_approval', 'waiting_human',
                            'waiting_children', 'suspended', 'ready_to_land', 'landed',
                            'discarded', 'interrupted', 'failed'
                          )),
        cwd               TEXT NULL,
        host              TEXT NOT NULL DEFAULT 'local',
        wiki_commit       TEXT NOT NULL,
        wiki_paths_json   TEXT NOT NULL DEFAULT '[]',
        involvement       TEXT NOT NULL CHECK (involvement IN ('deep-pair', 'check-in', 'hands-off')),
        log_path          TEXT NOT NULL,
        land_summary      TEXT NULL,
        verification_json TEXT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        sealed_at         TEXT NULL,
        wake_tier         TEXT NOT NULL DEFAULT 'urgent'
                            CHECK (wake_tier IN ('silent', 'batched', 'urgent')),
        origin            TEXT,
        interactive       INTEGER NOT NULL DEFAULT 0 CHECK (interactive IN (0, 1)),
        base_sha          TEXT
      );

      INSERT INTO threads_new (
        id, parent_id, root_ancestor_id, depth, fork_ref, title, goal, role, status,
        cwd, host, wiki_commit, wiki_paths_json, involvement, log_path, land_summary,
        verification_json, created_at, updated_at, sealed_at, wake_tier, origin,
        interactive, base_sha
      )
      SELECT
        id, parent_id, root_ancestor_id, depth, fork_ref, title, goal, role, status,
        cwd, host, wiki_commit, wiki_paths_json, involvement, log_path, land_summary,
        verification_json, created_at, updated_at, sealed_at, wake_tier, origin,
        interactive, base_sha
      FROM threads;

      DROP TABLE threads;
      ALTER TABLE threads_new RENAME TO threads;

      CREATE INDEX idx_threads_status
        ON threads(status, updated_at);
      CREATE INDEX idx_threads_parent
        ON threads(parent_id, created_at);
      CREATE INDEX idx_threads_root_ancestor
        ON threads(root_ancestor_id, depth, created_at);
      CREATE INDEX idx_threads_created_id
        ON threads(created_at DESC, id DESC);
      CREATE INDEX idx_threads_status_created
        ON threads(status, created_at DESC, id DESC);
      CREATE INDEX idx_threads_active_created
        ON threads(created_at DESC, id DESC)
        WHERE status IN ('active', 'waiting_approval', 'waiting_human', 'waiting_children', 'ready_to_land');

      CREATE TABLE IF NOT EXISTS waitpoints (
        token_id              TEXT PRIMARY KEY,
        idempotency_key       TEXT NOT NULL UNIQUE,
        run_id                TEXT NOT NULL,
        owner_id              TEXT NOT NULL,
        kind                  TEXT NOT NULL CHECK (kind IN ('timer', 'human', 'quota', 'event')),
        status                TEXT NOT NULL CHECK (status IN ('waiting', 'resolved', 'expired', 'cancelled')),
        ttl_at                TEXT NOT NULL,
        resolved_payload_json TEXT NULL,
        created_at            TEXT NOT NULL,
        resolved_at           TEXT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_waitpoints_owner_status
        ON waitpoints(owner_id, status, ttl_at);
      CREATE INDEX IF NOT EXISTS idx_waitpoints_run_status
        ON waitpoints(run_id, status);
    `,
  },
  {
    version: 11,
    name: "main_attention_presence",
    sql: `
      ALTER TABLE main_attention ADD COLUMN app_focused INTEGER;
      ALTER TABLE main_attention ADD COLUMN client_idle_ms INTEGER;
      ALTER TABLE main_attention ADD COLUMN presence_updated_at TEXT;
    `,
  },
  {
    version: 12,
    name: "threads_explicit_wiki_paths",
    sql: `
      ALTER TABLE threads ADD COLUMN explicit_wiki_paths_json TEXT;
    `,
  },
  {
    version: 13,
    name: "monologue_jobs",
    sql: `
      CREATE TABLE IF NOT EXISTS monologue_jobs (
        job_key              TEXT PRIMARY KEY,
        last_dispatched_at   TEXT,
        last_completed_at    TEXT,
        last_succeeded_at    TEXT,
        last_outcome         TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        active_thread_id     TEXT,
        backoff_until        TEXT,
        last_summary         TEXT,
        updated_at           TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_monologue_jobs_active
        ON monologue_jobs(active_thread_id)
        WHERE active_thread_id IS NOT NULL;
    `,
  },
  {
    version: 14,
    name: "monologue_jobs_last_succeeded_at",
    sql: `SELECT 1;`,
  },
  {
    version: 15,
    name: "monologue_jobs_loop_cap",
    sql: `SELECT 1;`,
  },
  {
    version: 16,
    name: "unified_attention_queue",
    sql: `
      CREATE TABLE IF NOT EXISTS attention_items (
        id                TEXT PRIMARY KEY,
        kind              TEXT NOT NULL CHECK (kind IN ('decision', 'notice', 'approval', 'secret')),
        source            TEXT NOT NULL,
        thread_key        TEXT NOT NULL,
        thread_id         TEXT NULL REFERENCES threads(id),
        segment_id        TEXT NULL REFERENCES thread_segments(id),
        topic_id          TEXT NULL,
        anchor_entry_id   TEXT NULL,
        anchor_entry_seq  INTEGER NULL,
        title             TEXT NOT NULL,
        body              TEXT NOT NULL DEFAULT '',
        options_json      TEXT NULL,
        action_json       TEXT NULL,
        secret_meta_json  TEXT NULL,
        blocking          INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0, 1)),
        urgent            INTEGER NOT NULL DEFAULT 0 CHECK (urgent IN (0, 1)),
        dedupe_key        TEXT NULL,
        cooldown_until    TEXT NULL,
        occurrence_count  INTEGER NOT NULL DEFAULT 1,
        status            TEXT NOT NULL CHECK (status IN ('open', 'answered', 'acknowledged', 'approved', 'denied', 'fulfilled', 'cancelled', 'expired')),
        resolution_json   TEXT NULL,
        legacy_ref        TEXT NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        resolved_at       TEXT NULL,
        CHECK (
          (thread_key = 'main' AND thread_id IS NULL)
          OR (thread_key <> 'main' AND thread_id IS NOT NULL AND thread_key = thread_id)
        )
      );

      CREATE INDEX IF NOT EXISTS idx_attention_open
        ON attention_items(status, urgent DESC, created_at ASC)
        WHERE status = 'open';
      CREATE INDEX IF NOT EXISTS idx_attention_topic_open
        ON attention_items(topic_id, status, created_at ASC)
        WHERE status = 'open';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_attention_dedupe_open
        ON attention_items(dedupe_key)
        WHERE dedupe_key IS NOT NULL AND status = 'open';
      CREATE UNIQUE INDEX IF NOT EXISTS uq_attention_legacy_ref
        ON attention_items(legacy_ref)
        WHERE legacy_ref IS NOT NULL;
    `,
  },
  {
    version: 17,
    name: "attention_queue_hygiene",
    sql: `
      DROP INDEX IF EXISTS idx_attention_open;
      CREATE INDEX IF NOT EXISTS idx_attention_open
        ON attention_items(
          status,
          (CASE WHEN kind IN ('approval', 'secret') OR blocking = 1 THEN 1 ELSE 0 END) DESC,
          urgent DESC,
          created_at DESC,
          id DESC
        )
        WHERE status = 'open';
    `,
  },
];

const THREAD_ID_RE = /\b(thr_[0-9A-HJKMNP-TV-Z]{26})\b/;
const BROKEN_FRAGMENT_START_RE = /^(?:[a-z0-9]{1,8}[`'")\]]+[\s,.;:?—–-]|[`'")\]])/;

function extractPayloadThreadId(payloadJson: string): string | null {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(payloadJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  const top = payload["threadId"];
  if (typeof top === "string" && top.trim()) return top.trim();
  const meta = payload["meta"];
  if (meta && typeof meta === "object" && !Array.isArray(meta)) {
    const nested = (meta as Record<string, unknown>)["threadId"];
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return null;
}

/**
 * Idempotent cleanup sweep for stale, duplicate, and garbled open `attention_items`.
 * Never expires open `approval`, `secret`, blocking items, active `automation` notices,
 * or the single latest open `ask_directive` decision.
 */
export function sweepStaleAttentionRows(db: DatabaseSync, nowIso: string): number {
  const expireStmt = db.prepare(`
    UPDATE attention_items
    SET status = 'expired',
        resolution_json = ?,
        updated_at = ?,
        resolved_at = ?
    WHERE id = ? AND status = 'open'
  `);
  const expire = (id: string, method: string, reason: string): number => {
    const res = expireStmt.run(
      JSON.stringify({ actor: "system", method, reason }),
      nowIso,
      nowIso,
      id,
    );
    return Number(res.changes ?? 0);
  };

  let expired = 0;

  // 1. Open non-blocking notices directly linked to landed/discarded threads.
  const directSealed = db
    .prepare(
      `SELECT a.id FROM attention_items a
       JOIN threads t ON t.id = a.thread_id
       WHERE a.status = 'open'
         AND a.kind = 'notice'
         AND a.blocking = 0
         AND t.status IN ('landed', 'discarded')`,
    )
    .all() as Array<{ id: string }>;
  for (const row of directSealed) {
    expired += expire(row.id, "thread_sealed_cleanup", "Linked thread is sealed");
  }

  // 2. Legacy backfilled inbox_items notices whose payload references a sealed thread.
  const threadStatusStmt = db.prepare("SELECT status FROM threads WHERE id = ?");
  const legacyInboxNotices = db
    .prepare(
      `SELECT a.id, i.payload_json
       FROM attention_items a
       JOIN inbox_items i ON i.id = a.legacy_ref
       WHERE a.status = 'open'
         AND a.kind = 'notice'
         AND a.blocking = 0
         AND a.thread_id IS NULL`,
    )
    .all() as Array<{ id: string; payload_json: string }>;
  for (const row of legacyInboxNotices) {
    const tid = extractPayloadThreadId(row.payload_json);
    if (!tid) continue;
    const t = threadStatusStmt.get(tid) as { status: string } | undefined;
    if (t && (t.status === "landed" || t.status === "discarded")) {
      expired += expire(row.id, "thread_sealed_cleanup", "Legacy inbox notice thread is sealed");
    }
  }

  // 3. Legacy reconciler hop-cap notices whose title embeds a sealed thread ID.
  const hopCapNotices = db
    .prepare(
      `SELECT id, title FROM attention_items
       WHERE status = 'open'
         AND kind = 'notice'
         AND blocking = 0
         AND source = 'reconciler'
         AND thread_id IS NULL`,
    )
    .all() as Array<{ id: string; title: string }>;
  for (const row of hopCapNotices) {
    const match = THREAD_ID_RE.exec(row.title);
    if (!match) continue;
    const t = threadStatusStmt.get(match[1]!) as { status: string } | undefined;
    if (t && (t.status === "landed" || t.status === "discarded")) {
      expired += expire(row.id, "thread_sealed_cleanup", "Hop-cap thread is sealed");
    }
  }

  // 4. Duplicate open non-blocking breaker/reconciler notices scoped to thread identity
  //    (or strictly legacy threadless rows sharing source + normalizedTitle).
  //    Never collapses valid notices belonging to two distinct active workers.
  const inboxPayloadStmt = db.prepare("SELECT payload_json FROM inbox_items WHERE id = ?");
  const breakerNotices = db
    .prepare(
      `SELECT id, source, thread_id, legacy_ref, title FROM attention_items
       WHERE status = 'open'
         AND kind = 'notice'
         AND blocking = 0
         AND source IN ('breaker', 'reconciler')
       ORDER BY created_at DESC, id DESC`,
    )
    .all() as Array<{
    id: string;
    source: string;
    thread_id: string | null;
    legacy_ref: string | null;
    title: string;
  }>;
  const seenBreakerKeys = new Set<string>();
  for (const row of breakerNotices) {
    const normalizedTitle = row.title.replace(/\s+/g, " ").trim().toLowerCase();
    if (!normalizedTitle) continue;
    let resolvedTid = row.thread_id ?? THREAD_ID_RE.exec(row.title)?.[1] ?? null;
    if (!resolvedTid && row.legacy_ref) {
      const inb = inboxPayloadStmt.get(row.legacy_ref) as { payload_json: string } | undefined;
      if (inb) resolvedTid = extractPayloadThreadId(inb.payload_json);
    }
    let key: string | null = null;
    if (resolvedTid) {
      key = `thread:${resolvedTid}:${normalizedTitle}`;
    } else if (row.legacy_ref !== null) {
      key = `legacy:${row.source}:${normalizedTitle}`;
    }
    if (!key) continue;
    if (seenBreakerKeys.has(key)) {
      expired += expire(row.id, "thread_sealed_cleanup", "Duplicate breaker notice");
    } else {
      seenBreakerKeys.add(key);
    }
  }

  // 5. Legacy garbled or non-question non-urgent auto_detect decisions.
  const autoDetectDecisions = db
    .prepare(
      `SELECT id, title, urgent FROM attention_items
       WHERE status = 'open'
         AND kind = 'decision'
         AND blocking = 0
         AND source = 'auto_detect'`,
    )
    .all() as Array<{ id: string; title: string; urgent: number }>;
  for (const row of autoDetectDecisions) {
    if (row.urgent === 1) continue;
    const clean = row.title.trim();
    const isStub = clean.length < 15 || BROKEN_FRAGMENT_START_RE.test(clean);
    const isQuestion = clean.endsWith("?") || clean.endsWith("…?");
    if (isStub || !isQuestion) {
      expired += expire(row.id, "thread_sealed_cleanup", "Legacy auto_detect stub or non-question");
    }
  }

  // 6. Older superseded non-blocking ask_directive decisions: keep ALL sibling
  //    questions sharing the latest anchor_entry_id / anchor_entry_seq, and only
  //    expire strictly older rows when a real subsequent non-Discuss human Main
  //    message exists in ledger_entries (preserving Discuss/scheduled/system follow-ups
  //    across daemon restarts).
  const askDirectives = db
    .prepare(
      `SELECT id, anchor_entry_id, anchor_entry_seq, created_at FROM attention_items
       WHERE status = 'open'
         AND kind = 'decision'
         AND blocking = 0
         AND source = 'ask_directive'
         AND thread_key = 'main'
       ORDER BY
         CASE WHEN anchor_entry_seq IS NULL THEN 0 ELSE 1 END DESC,
         anchor_entry_seq DESC,
         created_at DESC,
         id DESC`,
    )
    .all() as Array<{
    id: string;
    anchor_entry_id: string | null;
    anchor_entry_seq: number | null;
    created_at: string;
  }>;
  if (askDirectives.length > 0) {
    const latest = askDirectives[0]!;
    const hasLaterNonDiscussHumanStmt = db.prepare(
      `SELECT 1 FROM ledger_entries
       WHERE kind = 'message'
         AND actor = 'human'
         AND seq > ?
         AND json_extract(payload_json, '$.role') = 'human'
         AND COALESCE(NULLIF(TRIM(json_extract(payload_json, '$.replyToAttentionId')), ''), '') = ''
       LIMIT 1`,
    );
    for (let i = 1; i < askDirectives.length; i++) {
      const row = askDirectives[i]!;
      const sameAnchor =
        latest.anchor_entry_id !== null
          ? row.anchor_entry_id === latest.anchor_entry_id
          : latest.anchor_entry_seq !== null
            ? row.anchor_entry_seq === latest.anchor_entry_seq
            : false;
      if (sameAnchor) continue;
      const answeredByHuman =
        row.anchor_entry_seq !== null &&
        Boolean(hasLaterNonDiscussHumanStmt.get(row.anchor_entry_seq));
      if (!answeredByHuman) continue;
      expired += expire(row.id, "superseded_by_human_reply", "Answered by later human reply");
    }
  }

  return expired;
}

function backfillAttentionQueueV16(db: DatabaseSync): void {
  const pendingApprovals = db
    .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
    .all() as Array<{
    id: string;
    thread_key: string;
    thread_id: string | null;
    segment_id: string | null;
    source: string;
    request_json: string;
    created_at: string;
  }>;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO attention_items (
      id, kind, source, thread_key, thread_id, segment_id, topic_id,
      anchor_entry_id, anchor_entry_seq, title, body, options_json,
      action_json, secret_meta_json, blocking, urgent, dedupe_key,
      cooldown_until, occurrence_count, status, resolution_json,
      legacy_ref, created_at, updated_at, resolved_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      NULL, NULL, ?, ?, ?,
      NULL, NULL, ?, ?, NULL,
      NULL, 1, 'open', NULL,
      ?, ?, ?, NULL
    )
  `);

  const hasThreadStmt = db.prepare("SELECT status FROM threads WHERE id = ?");

  for (let i = 0; i < pendingApprovals.length; i++) {
    const apr = pendingApprovals[i]!;
    let req: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(apr.request_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        req = parsed as Record<string, unknown>;
      }
    } catch {
      req = {};
    }
    const isAskHuman = apr.source === "ask_human";
    const isUserQuestion = req["kind"] === "user_question";
    const kind =
      isUserQuestion || (isAskHuman && req["kind"] !== "approval") ? "decision" : "approval";
    const blocking = kind === "approval" ? 1 : req["blocking"] === false ? 0 : 1;
    const urgent = kind === "approval" || blocking === 1 ? 1 : 0;
    const rawTitle = String(
      req["title"] ??
        req["question"] ??
        req["message"] ??
        (kind === "decision" ? "Decision needed" : "Approval required"),
    )
      .replace(/\s+/g, " ")
      .trim();
    const title =
      rawTitle.slice(0, 120) || (kind === "decision" ? "Decision needed" : "Approval required");
    const rawBody = String(req["detail"] ?? req["body"] ?? req["message"] ?? "").trim();
    const body = rawBody === title ? "" : rawBody.slice(0, 1200);
    const topicId =
      typeof req["topicId"] === "string" && req["topicId"].trim() ? req["topicId"].trim() : null;
    let optionsJson: string | null = null;
    if (Array.isArray(req["options"]) && req["options"].length > 0) {
      const normalized = req["options"]
        .slice(0, 4)
        .map((opt, idx) => {
          if (typeof opt === "string") {
            const label = opt.trim().slice(0, 64);
            if (!label) return null;
            const id =
              label
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "_")
                .replace(/^_+|_+$/g, "")
                .slice(0, 48) || `opt_${idx + 1}`;
            return { id, label };
          }
          if (opt && typeof opt === "object") {
            const o = opt as Record<string, unknown>;
            const label = String(o["label"] ?? "")
              .trim()
              .slice(0, 64);
            if (!label) return null;
            const id =
              String(o["id"] ?? "")
                .trim()
                .slice(0, 48) || `opt_${idx + 1}`;
            return { id, label };
          }
          return null;
        })
        .filter((x): x is { id: string; label: string } => x !== null);
      if (normalized.length > 0) optionsJson = JSON.stringify(normalized);
    }
    const threadId = apr.thread_id && hasThreadStmt.get(apr.thread_id) ? apr.thread_id : null;
    const threadKey = threadId ? threadId : "main";
    const attId = deterministicAttentionUlid(apr.id);
    insertStmt.run(
      attId,
      kind,
      isAskHuman ? "ask_human" : "provider",
      threadKey,
      threadId,
      apr.segment_id ?? null,
      topicId,
      title,
      body,
      optionsJson,
      blocking,
      urgent,
      apr.id,
      apr.created_at,
      apr.created_at,
    );
  }

  // Copy open inbox_items excluding approvals/ask_human (already copied above)
  // and excluding stale wiki proposals auto-handled under supervisor-auto.
  const openInbox = db
    .prepare(
      `SELECT * FROM inbox_items
       WHERE status IN ('queued', 'presented', 'snoozed')
         AND source_kind NOT IN ('approval', 'ask_human', 'wiki', 'wiki_proposal')
       ORDER BY created_at ASC`,
    )
    .all() as Array<{
    id: string;
    source_kind: string;
    source_id: string;
    owner_id: string;
    priority: number;
    wake_tier: string;
    title: string;
    body: string;
    payload_json: string;
    created_at: string;
    updated_at: string;
  }>;

  const insertInboxStmt = db.prepare(`
    INSERT OR IGNORE INTO attention_items (
      id, kind, source, thread_key, thread_id, segment_id, topic_id,
      anchor_entry_id, anchor_entry_seq, title, body, options_json,
      action_json, secret_meta_json, blocking, urgent, dedupe_key,
      cooldown_until, occurrence_count, status, resolution_json,
      legacy_ref, created_at, updated_at, resolved_at
    ) VALUES (
      ?, 'notice', ?, ?, ?, NULL, ?,
      NULL, NULL, ?, ?, NULL,
      NULL, NULL, 0, ?, ?,
      NULL, 1, 'open', NULL,
      ?, ?, ?, NULL
    )
  `);

  for (const row of openInbox) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    const rawTopicId =
      typeof payload["topicId"] === "string" && payload["topicId"].trim()
        ? payload["topicId"].trim()
        : payload["meta"] &&
            typeof payload["meta"] === "object" &&
            typeof (payload["meta"] as Record<string, unknown>)["topicId"] === "string"
          ? String((payload["meta"] as Record<string, unknown>)["topicId"]).trim() || null
          : null;
    const rawThread =
      row.owner_id !== "main" ? row.owner_id : extractPayloadThreadId(row.payload_json);
    const threadRow = rawThread
      ? (hasThreadStmt.get(rawThread) as { status: string } | undefined)
      : undefined;
    if (threadRow && (threadRow.status === "landed" || threadRow.status === "discarded")) {
      continue;
    }
    const threadId = threadRow ? rawThread : null;
    const threadKey = threadId ? threadId : "main";
    const urgent = row.priority === 10 || row.wake_tier === "urgent" ? 1 : 0;
    const title = row.title.replace(/\s+/g, " ").trim().slice(0, 120) || "Notice";
    const body = row.body.trim().slice(0, 1200);
    const dedupeKey = row.source_kind === "breaker" && threadId ? `breaker:${threadId}` : null;
    const attId = deterministicAttentionUlid(`inbox:${row.id}`);
    insertInboxStmt.run(
      attId,
      row.source_kind || "legacy_inbox",
      threadKey,
      threadId,
      rawTopicId,
      title,
      body,
      urgent,
      dedupeKey,
      row.id,
      row.created_at,
      row.updated_at || row.created_at,
    );
  }
}

export function applyLedgerMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare("SELECT version FROM schema_migrations").all() as { version: number }[]).map(
      (row) => row.version,
    ),
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) {
      continue;
    }
    const disableFk = migration.disableForeignKeys === true;
    if (disableFk) {
      db.exec("PRAGMA foreign_keys = OFF");
    }
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        // A second process may have completed this migration while we waited for the lock.
        if (
          db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(migration.version)
        ) {
          db.exec("COMMIT");
          continue;
        }
        db.exec(migration.sql);
        if (migration.version === 10) {
          const cols = new Set(
            (db.prepare("PRAGMA table_info(inbox_items)").all() as { name: string }[]).map(
              (c) => c.name,
            ),
          );
          if (!cols.has("reply_tier")) {
            db.exec(
              "ALTER TABLE inbox_items ADD COLUMN reply_tier TEXT NOT NULL DEFAULT 'brief_update' CHECK (reply_tier IN ('needs_reply', 'brief_update'))",
            );
          }
          if (!cols.has("replied_at")) {
            db.exec("ALTER TABLE inbox_items ADD COLUMN replied_at TEXT");
          }
          if (!cols.has("replied_entry_seq")) {
            db.exec("ALTER TABLE inbox_items ADD COLUMN replied_entry_seq INTEGER");
          }
          db.exec(`
            UPDATE inbox_items
            SET reply_tier = 'needs_reply'
            WHERE source_kind IN ('approval', 'ask_human', 'breaker')
               OR priority = 10;
            CREATE INDEX IF NOT EXISTS idx_inbox_reply_tier
              ON inbox_items(owner_id, reply_tier, priority, created_at, id)
              WHERE status IN ('queued', 'presented', 'snoozed');
          `);
        }
        if (migration.version === 14) {
          const cols = new Set(
            (db.prepare("PRAGMA table_info(monologue_jobs)").all() as { name: string }[]).map(
              (c) => c.name,
            ),
          );
          if (!cols.has("last_succeeded_at")) {
            db.exec("ALTER TABLE monologue_jobs ADD COLUMN last_succeeded_at TEXT");
          }
          db.exec(`
            UPDATE monologue_jobs
            SET last_succeeded_at = last_completed_at
            WHERE last_succeeded_at IS NULL
              AND last_outcome = 'ok'
              AND last_completed_at IS NOT NULL;
          `);
        }
        if (migration.version === 15) {
          const cols = new Set(
            (db.prepare("PRAGMA table_info(monologue_jobs)").all() as { name: string }[]).map(
              (c) => c.name,
            ),
          );
          if (!cols.has("loop_key")) {
            db.exec("ALTER TABLE monologue_jobs ADD COLUMN loop_key TEXT");
          }
          if (!cols.has("loop_rounds")) {
            db.exec("ALTER TABLE monologue_jobs ADD COLUMN loop_rounds INTEGER NOT NULL DEFAULT 0");
          }
          if (!cols.has("halted_at")) {
            db.exec("ALTER TABLE monologue_jobs ADD COLUMN halted_at TEXT");
          }
          if (!cols.has("halt_reason")) {
            db.exec("ALTER TABLE monologue_jobs ADD COLUMN halt_reason TEXT");
          }
          if (!cols.has("halt_notified_at")) {
            db.exec("ALTER TABLE monologue_jobs ADD COLUMN halt_notified_at TEXT");
          }
          db.exec(`
            CREATE INDEX IF NOT EXISTS idx_monologue_jobs_loop_key
              ON monologue_jobs(loop_key)
              WHERE loop_key IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_monologue_jobs_halted
              ON monologue_jobs(halted_at)
              WHERE halted_at IS NOT NULL;
          `);
        }
        if (migration.version === 16) {
          backfillAttentionQueueV16(db);
        }
        if (migration.version === 17) {
          sweepStaleAttentionRows(db, new Date().toISOString());
        }
        if (disableFk) {
          const violations = db.prepare("PRAGMA foreign_key_check").all();
          if (violations.length > 0) {
            throw new Error(
              `Foreign key check failed after migration v${migration.version}: ${JSON.stringify(violations[0])}`,
            );
          }
        }
        db.prepare(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        ).run(migration.version, migration.name, new Date().toISOString());
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      if (disableFk) {
        db.exec("PRAGMA foreign_keys = ON");
      }
    }
  }
}
