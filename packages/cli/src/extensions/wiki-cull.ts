import type { DatabaseSync } from "node:sqlite";
import {
  type ApprovalRecord,
  generateUlid,
  type ThreadId,
  type ThreadRecord,
} from "@pitchfork/core";
import {
  type ExtensionApi,
  isPathWithinOwnedScopes,
  type PitchforkExtension,
  type PitchforkRuntime,
} from "@pitchfork/runtime";

export type WikiUsageKind = "read" | "mount" | "hint";

export type WikiCullBatchStatus = "running" | "pending_review" | "approved" | "rejected" | "failed";

export interface WikiUsageRow {
  readonly path: string;
  readonly reads: number;
  readonly mounts: number;
  readonly hints: number;
  readonly totalHits: number;
  readonly lastUsedAt: string | null;
  readonly lastKind: WikiUsageKind | null;
}

export interface WikiCullProposal {
  readonly path: string;
  readonly action: "delete" | "merge" | "trim" | "promote";
  readonly reason: string;
  readonly targetPath?: string;
}

export interface WikiCullBatch {
  readonly id: string;
  readonly status: WikiCullBatchStatus;
  readonly summary: string;
  readonly proposals: readonly WikiCullProposal[];
  readonly threadId?: ThreadId;
  readonly createdAt: string;
  readonly resolvedAt?: string;
}

export interface WikiCullStoreHandle {
  recordUsage(wikiPath: string, kind: WikiUsageKind, at?: string): void;
  deleteUsage(wikiPath: string): void;
  listUsage(): WikiUsageRow[];
  getUsageMap(): Record<string, WikiUsageRow>;
  listZeroHitPaths(): string[];
  listBatches(limit?: number): WikiCullBatch[];
  getBatch(id: string): WikiCullBatch | null;
  createBatch(input: {
    readonly summary: string;
    readonly proposals: readonly WikiCullProposal[];
    readonly status?: WikiCullBatchStatus;
    readonly threadId?: ThreadId;
  }): WikiCullBatch;
  applyBatch(
    id: string,
    opts?: {
      readonly sourceEntry?: string;
      readonly reason?: string;
      readonly skipApprovalSync?: boolean;
    },
  ): {
    readonly batch: WikiCullBatch;
    readonly deletedPaths: readonly string[];
    readonly skippedPaths: readonly string[];
  };
  dismissBatch(id: string, opts?: { readonly skipApprovalSync?: boolean }): WikiCullBatch | null;
  resolveLinkedApprovals(batchId: string, action: "applied" | "dismissed"): Promise<number>;
  triggerCullRun(opts?: { readonly reason?: string }): Promise<{
    readonly batchId: string;
    readonly threadId: ThreadId;
    readonly status: "forked";
    readonly message: string;
  }>;
}

const handles = new WeakMap<PitchforkRuntime, WikiCullStoreHandle>();

const CULL_BATCH_ID_EXACT_RE = /^cull_[A-Za-z0-9]{10,}$/;
const LEGACY_CULL_QUESTION_RE = /^Wiki cull audit ready for review \((cull_[A-Za-z0-9]{10,})\):/;

/** Strips raw internal cull batch IDs from legacy human-readable strings. */
export function stripCullBatchIds(text: string): string {
  return text
    .replace(/\s*\(\s*cull_[A-Za-z0-9]{10,}\s*\)\s*/g, " ")
    .replace(/\bcull_[A-Za-z0-9]{10,}\b/g, "")
    .replace(/\s+:/g, ":")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Strictly extracts a linked wiki-cull batch ID from a legacy `ask_human` `user_question` approval.
 * Never matches provider/tool approvals or arbitrary `cull_...` substrings in unrelated text.
 */
export function extractCullBatchIdFromApproval(
  approval: Pick<ApprovalRecord, "source" | "request">,
): string | null {
  if (approval.source !== "ask_human") return null;
  const req = approval.request;
  if (req["kind"] !== "user_question") return null;

  const meta =
    req["metadata"] && typeof req["metadata"] === "object" && !Array.isArray(req["metadata"])
      ? (req["metadata"] as Record<string, unknown>)
      : undefined;
  if (meta?.["kind"] === "wiki_cull_review") {
    const metaId = typeof meta["cullBatchId"] === "string" ? meta["cullBatchId"].trim() : "";
    if (CULL_BATCH_ID_EXACT_RE.test(metaId)) return metaId;
  }

  const question = typeof req["question"] === "string" ? req["question"].trim() : "";
  const legacyMatch = LEGACY_CULL_QUESTION_RE.exec(question);
  if (legacyMatch?.[1]) return legacyMatch[1];

  return null;
}

/** Returns true only for an explicit dismiss decision on a `user_question` approval. */
export function isDismissCullApprovalDecision(
  decision: Record<string, unknown> | undefined,
): boolean {
  if (!decision || decision["kind"] !== "user_question") return false;
  const dismissExact = new Set(["dismiss", "dismissed", "reject", "rejected", "skip", "cancel"]);
  if (Array.isArray(decision["answers"])) {
    for (const a of decision["answers"]) {
      if (typeof a === "string" && dismissExact.has(a.trim().toLowerCase())) return true;
    }
  }
  if (
    typeof decision["freeText"] === "string" &&
    dismissExact.has(decision["freeText"].trim().toLowerCase())
  ) {
    return true;
  }
  return false;
}

function assertCallerOwnsCullBatch(
  claims: {
    readonly ownerId: string;
    readonly role: string;
    readonly ownedWikiScopes: readonly string[];
  },
  batch: WikiCullBatch,
): void {
  if (claims.role !== "supervisor") {
    throw new Error(`Role '${claims.role}' cannot manage wiki cull batches`);
  }
  if (claims.ownerId === "main") return;
  if (batch.proposals.length === 0) {
    if (!isPathWithinOwnedScopes("/root.md", claims.ownedWikiScopes)) {
      throw new Error(
        `Thread ${claims.ownerId} does not own wiki scope for cull batch ${batch.id} (owned: ${claims.ownedWikiScopes.join(", ") || "none"})`,
      );
    }
    return;
  }
  for (const proposal of batch.proposals) {
    if (!isPathWithinOwnedScopes(proposal.path, claims.ownedWikiScopes)) {
      throw new Error(
        `Thread ${claims.ownerId} does not own wiki scope for ${proposal.path} in cull batch ${batch.id} (owned: ${claims.ownedWikiScopes.join(", ") || "none"})`,
      );
    }
    if (
      proposal.targetPath &&
      !isPathWithinOwnedScopes(proposal.targetPath, claims.ownedWikiScopes)
    ) {
      throw new Error(
        `Thread ${claims.ownerId} does not own wiki scope for ${proposal.targetPath} in cull batch ${batch.id} (owned: ${claims.ownedWikiScopes.join(", ") || "none"})`,
      );
    }
  }
}

export function wikiCullStoreFor(runtime: PitchforkRuntime): WikiCullStoreHandle | undefined {
  return handles.get(runtime);
}

function normalizeBatchStatus(raw: unknown): WikiCullBatchStatus {
  if (
    raw === "running" ||
    raw === "pending_review" ||
    raw === "approved" ||
    raw === "rejected" ||
    raw === "failed"
  ) {
    return raw;
  }
  return "pending_review";
}

function hydrateUsage(row: Record<string, unknown>): WikiUsageRow {
  const reads = Number(row["reads"] ?? 0);
  const mounts = Number(row["mounts"] ?? 0);
  const hints = Number(row["hints"] ?? 0);
  const lastKind = row["last_kind"];
  return {
    path: String(row["path"]),
    reads,
    mounts,
    hints,
    totalHits: reads + mounts + hints,
    lastUsedAt: typeof row["last_used_at"] === "string" ? row["last_used_at"] : null,
    lastKind: lastKind === "read" || lastKind === "mount" || lastKind === "hint" ? lastKind : null,
  };
}

function validateCullWikiPath(
  rawPath: unknown,
  opts?: { readonly allowRoot?: boolean; readonly blockMonologue?: boolean },
): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("//")) return null;
  const normalized = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (!normalized.endsWith(".md")) return null;
  if (normalized === "/root.md" && !opts?.allowRoot) return null;
  if (opts?.blockMonologue && normalized.startsWith("/monologue/")) return null;
  const parts = normalized.slice(1).split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return normalized;
}

function sanitizeProposalList(raw: unknown): {
  readonly proposals: WikiCullProposal[];
  readonly rejectedPaths: string[];
  readonly malformedCount: number;
} {
  if (!Array.isArray(raw)) return { proposals: [], rejectedPaths: [], malformedCount: 1 };
  const proposals: WikiCullProposal[] = [];
  const rejectedPaths: string[] = [];
  let malformedCount = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      malformedCount += 1;
      continue;
    }
    const p = item as Record<string, unknown>;
    // Validate every field type and required string BEFORE checking/skipping protected paths.
    if (
      typeof p["path"] !== "string" ||
      typeof p["action"] !== "string" ||
      typeof p["reason"] !== "string" ||
      (p["targetPath"] !== undefined && typeof p["targetPath"] !== "string")
    ) {
      malformedCount += 1;
      continue;
    }
    const rawPath = p["path"].trim();
    const rawAction = p["action"];
    const reason = p["reason"].trim();
    const rawTarget = typeof p["targetPath"] === "string" ? p["targetPath"].trim() : undefined;
    if (
      !rawPath ||
      (rawAction !== "delete" &&
        rawAction !== "merge" &&
        rawAction !== "trim" &&
        rawAction !== "promote") ||
      !reason ||
      (p["targetPath"] !== undefined && !rawTarget) ||
      (rawAction === "promote" && rawTarget === undefined)
    ) {
      malformedCount += 1;
      continue;
    }
    const action: WikiCullProposal["action"] = rawAction;

    // Hard-block /root.md as source path for delete, merge, and promote; allow trimming /root.md itself.
    // Hard-block /monologue/* from cull delete proposals.
    const normalizedPath = validateCullWikiPath(rawPath, {
      allowRoot: action === "trim",
      blockMonologue: action === "delete",
    });
    if (!normalizedPath) {
      rejectedPaths.push(rawPath.startsWith("/") ? rawPath : `/${rawPath}`);
      continue;
    }
    let targetPath: string | undefined;
    if (rawTarget !== undefined) {
      // Allow /root.md as targetPath ONLY for merge or promote.
      const validatedTarget = validateCullWikiPath(rawTarget, {
        allowRoot: action === "merge" || action === "promote",
      });
      if (!validatedTarget) {
        rejectedPaths.push(rawTarget);
        continue;
      }
      if (validatedTarget === normalizedPath) {
        malformedCount += 1;
        continue;
      }
      targetPath = validatedTarget;
    }
    proposals.push({
      path: normalizedPath,
      action,
      reason: reason.slice(0, 300),
      ...(targetPath ? { targetPath } : {}),
    });
  }
  return { proposals, rejectedPaths, malformedCount };
}

/**
 * Extracts and validates the auditor worker's JSON cull proposal batch.
 * Hard-blocks `/root.md` as source path for `delete`, `merge`, and `promote`
 * (allowing `/root.md` only as `targetPath` for `merge`/`promote` or `path` for `trim`),
 * rejects traversal/non-markdown/self-targeting paths, and requires `targetPath` on `promote`.
 */
export function parseCullAuditOutput(rawText: string): {
  readonly ok: boolean;
  readonly summary: string;
  readonly proposals: readonly WikiCullProposal[];
  readonly rejectedPaths: readonly string[];
  readonly error?: string;
} {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      summary: "Wiki cull auditor returned an empty message.",
      proposals: [],
      rejectedPaths: [],
      error: "empty output",
    };
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? /\{[\s\S]*\}/.exec(trimmed)?.[0] ?? trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      summary: "Wiki cull auditor output was not valid JSON.",
      proposals: [],
      rejectedPaths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      summary: "Wiki cull auditor returned a non-object JSON payload.",
      proposals: [],
      rejectedPaths: [],
      error: "expected JSON object",
    };
  }
  const rec = parsed as Record<string, unknown>;
  if (!Array.isArray(rec["proposals"])) {
    return {
      ok: false,
      summary: "Wiki cull auditor payload is missing a proposals array.",
      proposals: [],
      rejectedPaths: [],
      error: "missing proposals array",
    };
  }
  const { proposals, rejectedPaths, malformedCount } = sanitizeProposalList(rec["proposals"]);
  if (malformedCount > 0) {
    return {
      ok: false,
      summary: `Wiki cull auditor returned ${malformedCount} malformed proposal entry(ies).`,
      proposals: [],
      rejectedPaths,
      error: "malformed proposal entry",
    };
  }
  if (rec["summary"] !== undefined && typeof rec["summary"] !== "string") {
    return {
      ok: false,
      summary: "Wiki cull auditor summary must be a string.",
      proposals: [],
      rejectedPaths,
      error: "non-string summary",
    };
  }
  const baseSummary =
    typeof rec["summary"] === "string" && rec["summary"].trim()
      ? rec["summary"].trim().slice(0, 450)
      : `Wiki cull audit proposed ${proposals.length} change(s).`;
  const summary =
    rejectedPaths.length > 0
      ? `${baseSummary} (Blocked protected/invalid path(s): ${rejectedPaths.join(", ")})`.slice(
          0,
          500,
        )
      : baseSummary;
  return { ok: true, summary, proposals, rejectedPaths };
}

function hydrateBatch(row: Record<string, unknown>): WikiCullBatch {
  let proposals: WikiCullProposal[] = [];
  try {
    const parsed: unknown = JSON.parse(String(row["proposals_json"] ?? "[]"));
    proposals = sanitizeProposalList(parsed).proposals;
  } catch (err) {
    console.warn(
      `[wiki-cull] failed to parse proposals_json for ${String(row["id"])}:`,
      err instanceof Error ? err.message : String(err),
    );
    proposals = [];
  }
  return {
    id: String(row["id"]),
    status: normalizeBatchStatus(row["status"]),
    summary: String(row["summary"] ?? ""),
    proposals,
    createdAt: String(row["created_at"]),
    ...(typeof row["thread_id"] === "string" && row["thread_id"].length > 0
      ? { threadId: row["thread_id"] as ThreadId }
      : {}),
    ...(typeof row["resolved_at"] === "string" && row["resolved_at"].length > 0
      ? { resolvedAt: row["resolved_at"] }
      : {}),
  };
}

function readFinalAssistantMessage(runtime: PitchforkRuntime, thread: ThreadRecord): string {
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
      `[wiki-cull] failed reading final message for ${thread.id}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  return "";
}

export function createWikiCullExtension(): PitchforkExtension {
  return {
    id: "wiki-cull",
    name: "Wiki Usage Telemetry & Culling Agent",
    version: "0.2.0",
    description:
      "Tracks SQLite wiki usage telemetry (reads, mounts, hints) and runs a separate supervisor-owned wiki culling agent to inspect files and prepare deletions, merges, trims, and doctrine/domain promotions.",

    setup(api: ExtensionApi) {
      const db: DatabaseSync = api.openSqlite("wiki_cull");
      db.exec(`
        CREATE TABLE IF NOT EXISTS wiki_usage (
          path TEXT PRIMARY KEY,
          reads INTEGER NOT NULL DEFAULT 0,
          mounts INTEGER NOT NULL DEFAULT 0,
          hints INTEGER NOT NULL DEFAULT 0,
          last_used_at TEXT,
          last_kind TEXT
        );
        CREATE TABLE IF NOT EXISTS cull_batches (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN ('running','pending_review','approved','rejected','failed')),
          summary TEXT NOT NULL DEFAULT '',
          proposals_json TEXT NOT NULL DEFAULT '[]',
          thread_id TEXT,
          created_at TEXT NOT NULL,
          resolved_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_cull_batches_created ON cull_batches(created_at DESC);
      `);

      // Migrate older cull_batches tables that used ('pending','approved','rejected').
      const meta = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cull_batches'")
        .get() as { sql?: string } | undefined;
      if (meta?.sql && !meta.sql.includes("pending_review")) {
        db.exec("BEGIN IMMEDIATE");
        try {
          db.exec(`
            CREATE TABLE cull_batches_v2 (
              id TEXT PRIMARY KEY,
              status TEXT NOT NULL CHECK (status IN ('running','pending_review','approved','rejected','failed')),
              summary TEXT NOT NULL DEFAULT '',
              proposals_json TEXT NOT NULL DEFAULT '[]',
              thread_id TEXT,
              created_at TEXT NOT NULL,
              resolved_at TEXT
            );
            INSERT INTO cull_batches_v2 (id, status, summary, proposals_json, thread_id, created_at, resolved_at)
            SELECT id,
              CASE WHEN status = 'pending' THEN 'pending_review' ELSE status END,
              summary, proposals_json, thread_id, created_at, resolved_at
            FROM cull_batches;
            DROP TABLE cull_batches;
            ALTER TABLE cull_batches_v2 RENAME TO cull_batches;
            CREATE INDEX IF NOT EXISTS idx_cull_batches_created ON cull_batches(created_at DESC);
          `);
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      }

      const deleteUsage = (wikiPath: string): void => {
        const clean = wikiPath.trim();
        if (!clean) return;
        const normalized = clean.startsWith("/") ? clean : `/${clean}`;
        db.prepare("DELETE FROM wiki_usage WHERE path = ?").run(normalized);
      };

      const upsertUsage = (
        wikiPath: string,
        kind: WikiUsageKind,
        at = new Date().toISOString(),
      ) => {
        const clean = wikiPath.trim();
        if (!clean) return;
        const normalized = clean.startsWith("/") ? clean : `/${clean}`;
        const readInc = kind === "read" ? 1 : 0;
        const mountInc = kind === "mount" ? 1 : 0;
        const hintInc = kind === "hint" ? 1 : 0;
        db.prepare(
          `INSERT INTO wiki_usage (path, reads, mounts, hints, last_used_at, last_kind)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             reads = reads + excluded.reads,
             mounts = mounts + excluded.mounts,
             hints = hints + excluded.hints,
             last_used_at = excluded.last_used_at,
             last_kind = excluded.last_kind`,
        ).run(normalized, readInc, mountInc, hintInc, at, kind);
      };

      const listUsage = (): WikiUsageRow[] => {
        const hasListPaths = typeof api.runtime.wiki?.listPaths === "function";
        const allPaths = hasListPaths ? api.runtime.wiki.listPaths() : [];
        const existingSet = new Set(allPaths);
        const rows = db.prepare("SELECT * FROM wiki_usage").all() as Record<string, unknown>[];
        const byPath = new Map<string, WikiUsageRow>();
        for (const row of rows) {
          const h = hydrateUsage(row);
          if (hasListPaths && !existingSet.has(h.path)) {
            db.prepare("DELETE FROM wiki_usage WHERE path = ?").run(h.path);
            continue;
          }
          byPath.set(h.path, h);
        }
        const merged: WikiUsageRow[] = [];
        for (const p of allPaths) {
          merged.push(
            byPath.get(p) ?? {
              path: p,
              reads: 0,
              mounts: 0,
              hints: 0,
              totalHits: 0,
              lastUsedAt: null,
              lastKind: null,
            },
          );
          byPath.delete(p);
        }
        return merged.sort((a, b) => b.totalHits - a.totalHits || a.path.localeCompare(b.path));
      };

      const getUsageMap = (): Record<string, WikiUsageRow> => {
        const map: Record<string, WikiUsageRow> = {};
        for (const row of listUsage()) map[row.path] = row;
        return map;
      };

      const listZeroHitPaths = (): string[] =>
        listUsage()
          .filter(
            (r) => r.path !== "/root.md" && !r.path.startsWith("/monologue/") && r.totalHits === 0,
          )
          .map((r) => r.path);

      const listBatches = (limit = 20): WikiCullBatch[] => {
        const rows = db
          .prepare("SELECT * FROM cull_batches ORDER BY created_at DESC LIMIT ?")
          .all(Math.max(1, Math.min(100, limit))) as Record<string, unknown>[];
        return rows.map(hydrateBatch);
      };

      const getBatch = (id: string): WikiCullBatch | null => {
        const row = db.prepare("SELECT * FROM cull_batches WHERE id = ?").get(id) as
          | Record<string, unknown>
          | undefined;
        return row ? hydrateBatch(row) : null;
      };

      const getRunningBatchByThread = (threadId: string): WikiCullBatch | null => {
        const row = db
          .prepare(
            "SELECT * FROM cull_batches WHERE thread_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1",
          )
          .get(threadId) as Record<string, unknown> | undefined;
        return row ? hydrateBatch(row) : null;
      };

      const createBatch = (input: {
        readonly summary: string;
        readonly proposals: readonly WikiCullProposal[];
        readonly status?: WikiCullBatchStatus;
        readonly threadId?: ThreadId;
      }): WikiCullBatch => {
        const id = `cull_${generateUlid()}`;
        const now = new Date().toISOString();
        const status: WikiCullBatchStatus = input.status ?? "pending_review";
        const { proposals } = sanitizeProposalList(input.proposals);
        db.prepare(
          `INSERT INTO cull_batches (id, status, summary, proposals_json, thread_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          status,
          input.summary.trim().slice(0, 500),
          JSON.stringify(proposals),
          input.threadId ?? null,
          now,
        );
        api.runtime.emitExtensionUpdated("wiki-cull", "cull");
        return getBatch(id)!;
      };

      const syncingBatchIds = new Set<string>();

      const resolveLinkedApprovals = async (
        batchId: string,
        action: "applied" | "dismissed",
      ): Promise<number> => {
        if (
          typeof api.runtime.store?.ledger?.listApprovals !== "function" ||
          typeof api.runtime.resolveInteraction !== "function"
        ) {
          return 0;
        }
        const pending = api.runtime.store.ledger.listApprovals("pending");
        const label = action === "applied" ? "Applied" : "Dismissed";
        let resolvedCount = 0;
        syncingBatchIds.add(batchId);
        try {
          for (const approval of pending) {
            // extractCullBatchIdFromApproval strictly requires source === "ask_human" and kind === "user_question".
            if (extractCullBatchIdFromApproval(approval) !== batchId) continue;
            try {
              await api.runtime.resolveInteraction(approval.id, {
                kind: "user_question",
                answers: [label],
                freeText: label,
              });
              resolvedCount += 1;
            } catch (err) {
              console.warn(
                `[wiki-cull] failed resolving linked approval ${approval.id} for ${batchId}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          }
        } finally {
          syncingBatchIds.delete(batchId);
        }
        return resolvedCount;
      };

      const applyBatch = (
        id: string,
        opts?: {
          readonly sourceEntry?: string;
          readonly reason?: string;
          readonly skipApprovalSync?: boolean;
        },
      ): {
        readonly batch: WikiCullBatch;
        readonly deletedPaths: readonly string[];
        readonly skippedPaths: readonly string[];
      } => {
        const existing = getBatch(id);
        if (!existing) throw new Error(`Cull batch not found: ${id}`);
        if (existing.status !== "pending_review") {
          throw new Error(`Cull batch ${id} cannot be applied in status '${existing.status}'`);
        }
        const sourceEntry = opts?.sourceEntry?.trim() || "supervisor:wiki-cull";
        const note = opts?.reason?.trim();
        const deletedPaths: string[] = [];
        const skippedPaths: string[] = [];
        for (const p of existing.proposals) {
          if (p.action === "delete" && p.path !== "/root.md" && !p.path.startsWith("/monologue/")) {
            const exists = api.runtime.wiki.readRaw(p.path) !== null;
            if (!exists) {
              deleteUsage(p.path);
              skippedPaths.push(p.path);
              continue;
            }
            api.runtime.wiki.applyCommit("delete", p.path, undefined, {
              reason: `Applied wiki cull batch ${id}: ${note ? `${note} (${p.reason})` : p.reason}`,
              sourceEntries: [sourceEntry],
            });
            deleteUsage(p.path);
            deletedPaths.push(p.path);
          } else {
            skippedPaths.push(p.path);
          }
        }
        const now = new Date().toISOString();
        db.prepare("UPDATE cull_batches SET status = 'approved', resolved_at = ? WHERE id = ?").run(
          now,
          id,
        );
        api.runtime.emitExtensionUpdated("wiki-cull", "cull");
        // Clean up any already-persisted legacy ask_human cards linked to this batch.
        if (!opts?.skipApprovalSync) {
          void resolveLinkedApprovals(id, "applied").catch((err) => {
            console.warn(
              `[wiki-cull] failed settling linked approvals after apply ${id}:`,
              err instanceof Error ? err.message : String(err),
            );
          });
        }
        return { batch: getBatch(id)!, deletedPaths, skippedPaths };
      };

      const dismissBatch = (
        id: string,
        opts?: { readonly skipApprovalSync?: boolean },
      ): WikiCullBatch | null => {
        const existing = getBatch(id);
        if (!existing) return null;
        if (existing.status !== "pending_review") {
          throw new Error(`Cull batch ${id} cannot be dismissed in status '${existing.status}'`);
        }
        const now = new Date().toISOString();
        db.prepare("UPDATE cull_batches SET status = 'rejected', resolved_at = ? WHERE id = ?").run(
          now,
          id,
        );
        api.runtime.emitExtensionUpdated("wiki-cull", "cull");
        if (!opts?.skipApprovalSync) {
          void resolveLinkedApprovals(id, "dismissed").catch((err) => {
            console.warn(
              `[wiki-cull] failed settling linked approvals after dismiss ${id}:`,
              err instanceof Error ? err.message : String(err),
            );
          });
        }
        return getBatch(id);
      };

      const reconcileCullThread = (threadOrId: ThreadRecord | ThreadId): void => {
        const thread =
          typeof threadOrId === "string"
            ? api.runtime.store.ledger.getThread(threadOrId)
            : threadOrId;
        if (!thread || thread.origin !== "wiki-cull") return;
        const running = getRunningBatchByThread(thread.id);
        if (!running) return;
        if (
          thread.status === "failed" ||
          thread.status === "interrupted" ||
          thread.status === "discarded"
        ) {
          db.prepare(
            "UPDATE cull_batches SET status = 'failed', summary = ?, resolved_at = ? WHERE id = ?",
          ).run(
            `Wiki cull auditor ${thread.status} before returning proposals.`,
            new Date().toISOString(),
            running.id,
          );
          api.runtime.emitExtensionUpdated("wiki-cull", "cull");
          return;
        }
        if (thread.status !== "ready_to_land" && thread.status !== "landed") {
          return;
        }
        const finalText = readFinalAssistantMessage(api.runtime, thread);
        const parsed = parseCullAuditOutput(finalText);
        if (!parsed.ok) {
          db.prepare(
            "UPDATE cull_batches SET status = 'failed', summary = ?, resolved_at = ? WHERE id = ?",
          ).run(parsed.summary, new Date().toISOString(), running.id);
          api.runtime.emitExtensionUpdated("wiki-cull", "cull");
          return;
        }
        db.prepare(
          "UPDATE cull_batches SET status = 'pending_review', summary = ?, proposals_json = ? WHERE id = ?",
        ).run(parsed.summary, JSON.stringify(parsed.proposals), running.id);
        api.runtime.emitExtensionUpdated("wiki-cull", "cull");
        // Main and supervisors own the wiki under supervisor-auto; wake Main via the
        // auditor thread's normal completion instead of interrupting the human with ask_human.
      };

      const triggerCullRun = async (opts?: { readonly reason?: string }) => {
        const usage = listUsage().filter((r) => !r.path.startsWith("/monologue/"));
        const zeroHits = usage.filter((r) => r.path !== "/root.md" && r.totalHits === 0);
        const treeLines = usage.map(
          (r) =>
            `- ${r.path} (reads=${r.reads}, mounts=${r.mounts}, hints=${r.hints}, lastUsed=${r.lastUsedAt ?? "never"})`,
        );
        const prompt = [
          "You are the dedicated Wiki Culling & Condensation Auditor (read-only audit; NEVER edit or delete files directly).",
          "Read through actual wiki files with `wiki_read` across BOTH high-traffic/longer pages and zero-hit pages (do not rely on telemetry counts alone) to identify:",
          "1. Condensing & combining lines (`trim`): verbose bullets, repeated clauses, overlapping sentences, or rules already inherited from `/root.md` or parent `index.md` files (including tightening `/root.md` itself when wordy).",
          "2. Doctrine & shared-domain promotion (`promote`, requires `targetPath`): recurring principles, habits, or engineering/design rules appearing across 2+ pages or clearly general that belong in `/domains/` (for example `/domains/doctrine.md`, `/domains/design/`, `/domains/hosts.md`) or `/root.md`, stripping the duplicated copies from child pages.",
          "3. Merges & obsolete/duplicate pruning (`merge`, `delete`): zero-hit stale nodes, uninspected placeholders, overlapping stubs, and native-skill duplicates.",
          "4. Core back-port candidates (flag inside `summary`, never as a proposal action): universal, portable agent/safety/workflow/tooling rules (zero personal names, hostnames, IPs, private paths, or private projects) that belong in Pitchfork core itself so Main can upstream them and trim the wiki copy.",
          "",
          `Reason: ${opts?.reason?.trim() || "Manual/scheduled wiki health audit"}`,
          `Total nodes: ${usage.length}, zero-hit nodes: ${zeroHits.length}`,
          "",
          "Usage telemetry:",
          ...treeLines.slice(0, 80),
          "",
          "NEVER propose deleting `/root.md` or using `/root.md` as the source `path` of a `merge` or `promote` proposal (`/root.md` is allowed only as `targetPath` for `promote`/`merge`, or as `path` for `trim`).",
          "Every `promote` proposal MUST include a valid `targetPath` different from `path`.",
          "Return a crisp proposal batch in your final message as JSON inside a fenced block:",
          '```json\n{"summary":"1-2 sentence audit summary","proposals":[{"path":"/projects/example/index.md","action":"delete","reason":"Uninspected placeholder with 0 hits"},{"path":"/projects/example/notes.md","action":"trim","reason":"Combine overlapping bullets and drop rules inherited from /root.md"},{"path":"/projects/example/ui.md","action":"promote","targetPath":"/domains/design/index.md","reason":"General UI principle repeated across multiple projects"},{"path":"/projects/old-stub/index.md","action":"merge","targetPath":"/projects/example/index.md","reason":"Fold duplicate stub into active project page"}]}\n```',
          "Return this batch for Main/supervisor review and autonomous execution: `wiki_cull_apply` executes `delete` proposals only, so Main/supervisors must execute `trim`, `merge`, and `promote` edits directly via `wiki_propose` (or skip with `wiki_cull_dismiss`).",
        ].join("\n");

        const thread = await api.runtime.forkThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          {
            title: "Wiki cull audit",
            goal: "Audit wiki usage telemetry and prepare a cull proposal batch for Main/supervisor review.",
            role: "worker",
            origin: "wiki-cull",
            wikiPaths: ["/root.md"],
            wakeTier: "urgent",
            prompt,
          },
        );
        // Never pre-populate destructive delete proposals before the auditor worker reports back.
        const runningBatch = createBatch({
          status: "running",
          summary: `Wiki cull audit running (${zeroHits.length} zero-hit pages). Awaiting auditor report.`,
          proposals: [],
          threadId: thread.id,
        });
        // Reconcile immediately in case the auditor reached a terminal state before the row existed.
        reconcileCullThread(thread.id);
        const liveBatch = getBatch(runningBatch.id) ?? runningBatch;
        return {
          batchId: liveBatch.id,
          threadId: thread.id,
          status: "forked" as const,
          message: `Forked wiki-cull audit worker (${thread.id}); batch ${liveBatch.id} is ${liveBatch.status}.`,
        };
      };

      const handle: WikiCullStoreHandle = {
        recordUsage: upsertUsage,
        deleteUsage,
        listUsage,
        getUsageMap,
        listZeroHitPaths,
        listBatches,
        getBatch,
        createBatch,
        applyBatch,
        dismissBatch,
        resolveLinkedApprovals,
        triggerCullRun,
      };
      handles.set(api.runtime, handle);
      if (typeof api.runtime.setWikiUsageRecorder === "function") {
        api.runtime.setWikiUsageRecorder((wikiPath, kind) => upsertUsage(wikiPath, kind));
      }

      api.onEvent((event) => {
        if (event.type === "ledger_entry" && event.entry.kind === "wiki_commit") {
          for (const committedPath of event.entry.paths) {
            if (api.runtime.wiki.readRaw(committedPath) === null) {
              deleteUsage(committedPath);
            }
          }
        } else if (event.type === "thread_updated" && event.thread.origin === "wiki-cull") {
          reconcileCullThread(event.thread);
        } else if (event.type === "approval_resolved") {
          // Strict legacy linkage only: never trigger wiki deletions from approval text alone.
          const batchId = extractCullBatchIdFromApproval(event.approval);
          if (!batchId || syncingBatchIds.has(batchId)) return;
          const batch = getBatch(batchId);
          if (!batch || batch.status !== "pending_review") return;
          if (!isDismissCullApprovalDecision(event.approval.decision)) return;
          syncingBatchIds.add(batchId);
          try {
            dismissBatch(batchId);
          } finally {
            syncingBatchIds.delete(batchId);
          }
        }
      });

      api.registerTool(
        {
          name: "wiki_usage",
          description:
            "Read SQLite wiki usage telemetry (reads, mounts, hints, lastUsedAt) and zero-hit pages.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              zero_hits_only: { type: "boolean" },
            },
          },
        },
        async (_claims, args) => {
          const zeroOnly = args["zero_hits_only"] === true;
          const rows = zeroOnly
            ? listUsage().filter(
                (r) =>
                  r.path !== "/root.md" && !r.path.startsWith("/monologue/") && r.totalHits === 0,
              )
            : listUsage();
          return { count: rows.length, rows };
        },
      );

      api.registerTool(
        {
          name: "wiki_cull_list",
          description: "List running, pending-review, and past wiki cull proposal batches.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              limit: { type: "integer", minimum: 1, maximum: 100 },
            },
          },
        },
        async (_claims, args) => {
          const limit = typeof args["limit"] === "number" ? args["limit"] : 20;
          return { batches: listBatches(limit) };
        },
      );

      api.registerTool(
        {
          name: "wiki_cull_run",
          description:
            "Fork the separate read-only wiki-cull auditor worker to read actual wiki files alongside usage telemetry and propose deletions (`delete`), line-combining condensations (`trim`), merges (`merge`), and promotions into doctrines/domains or `/root.md` (`promote`). Main/supervisors apply `delete` via `wiki_cull_apply`, execute `trim`/`merge`/`promote` edits via `wiki_propose`, or dismiss via `wiki_cull_dismiss` (never ask the human).",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              reason: { type: "string" },
            },
          },
        },
        async (_claims, args) => {
          const reason = typeof args["reason"] === "string" ? args["reason"] : undefined;
          return triggerCullRun(reason ? { reason } : undefined);
        },
      );

      api.registerTool(
        {
          name: "wiki_cull_apply",
          description:
            "Apply a pending wiki cull batch autonomously as the owning supervisor: deletes valid `delete` proposals only (skipping missing/protected paths and `trim`/`merge`/`promote` proposals, which must be executed directly via `wiki_propose`), records supervisor provenance, and clears any legacy linked approval.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["batch_id"],
            properties: {
              batch_id: { type: "string" },
              reason: { type: "string" },
            },
          },
        },
        async (claims, args) => {
          const rawId = typeof args["batch_id"] === "string" ? args["batch_id"].trim() : "";
          if (!rawId) throw new Error("wiki_cull_apply requires a non-empty batch_id");
          const existing = getBatch(rawId);
          if (!existing) throw new Error(`Cull batch not found: ${rawId}`);
          assertCallerOwnsCullBatch(claims, existing);
          const reason = typeof args["reason"] === "string" ? args["reason"] : undefined;
          const result = applyBatch(rawId, {
            sourceEntry: "supervisor:wiki-cull",
            skipApprovalSync: true,
            ...(reason ? { reason } : {}),
          });
          const resolvedLegacyApprovals = await resolveLinkedApprovals(rawId, "applied");
          return { ...result, resolvedLegacyApprovals };
        },
      );

      api.registerTool(
        {
          name: "wiki_cull_dismiss",
          description:
            "Dismiss a pending wiki cull batch autonomously as the owning supervisor and clear any legacy linked approval without deleting any files.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["batch_id"],
            properties: {
              batch_id: { type: "string" },
              reason: { type: "string" },
            },
          },
        },
        async (claims, args) => {
          const rawId = typeof args["batch_id"] === "string" ? args["batch_id"].trim() : "";
          if (!rawId) throw new Error("wiki_cull_dismiss requires a non-empty batch_id");
          const existing = getBatch(rawId);
          if (!existing) throw new Error(`Cull batch not found: ${rawId}`);
          assertCallerOwnsCullBatch(claims, existing);
          const batch = dismissBatch(rawId, { skipApprovalSync: true });
          if (!batch) throw new Error(`Cull batch not found: ${rawId}`);
          const resolvedLegacyApprovals = await resolveLinkedApprovals(rawId, "dismissed");
          return { batch, resolvedLegacyApprovals };
        },
      );

      api.registerService({
        start() {
          handles.set(api.runtime, handle);
          if (typeof api.runtime.setWikiUsageRecorder === "function") {
            api.runtime.setWikiUsageRecorder((wikiPath, kind) => upsertUsage(wikiPath, kind));
          }
        },
        stop() {
          if (typeof api.runtime.setWikiUsageRecorder === "function") {
            api.runtime.setWikiUsageRecorder(undefined);
          }
          if (handles.get(api.runtime) === handle) {
            handles.delete(api.runtime);
          }
        },
      });
    },
  };
}
