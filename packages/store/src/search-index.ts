import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  LedgerEntry,
  LedgerStore,
  SearchDocKind,
  SearchHit,
  SearchIndex,
  SearchOptions,
  ThreadEvent,
  ThreadId,
  ThreadLogStore,
  ThreadRecord,
} from "@pitchfork/core";

interface RawSearchRow {
  doc_id: string;
  doc_kind: SearchDocKind;
  thread_id: string | null;
  entry_seq: number | null;
  event_seq: number | null;
  created_at: string;
  title: string;
  body: string;
}

const CREATE_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_search_docs_kind ON search_docs(doc_kind, created_at);
  CREATE INDEX IF NOT EXISTS idx_search_docs_thread ON search_docs(thread_id, event_seq);
`;

const DROP_INDEXES_SQL = `
  DROP INDEX IF EXISTS idx_search_docs_kind;
  DROP INDEX IF EXISTS idx_search_docs_thread;
`;

const CREATE_TRIGGERS_SQL = `
  CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
    INSERT INTO search_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;

  CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
    INSERT INTO search_fts(search_fts, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
  END;

  CREATE TRIGGER IF NOT EXISTS search_docs_au AFTER UPDATE ON search_docs BEGIN
    INSERT INTO search_fts(search_fts, rowid, title, body) VALUES('delete', old.rowid, old.title, old.body);
    INSERT INTO search_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
  END;
`;

const DROP_TRIGGERS_SQL = `
  DROP TRIGGER IF EXISTS search_docs_ai;
  DROP TRIGGER IF EXISTS search_docs_ad;
  DROP TRIGGER IF EXISTS search_docs_au;
`;

/**
 * Turns arbitrary user/agent search input into a safe FTS5 MATCH expression.
 * Preserves quoted phrases and trailing prefix wildcards (`word*`) while escaping
 * punctuation that would otherwise raise an FTS5 syntax error.
 */
export function buildSafeFtsQuery(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }

  const tokens: string[] = [];
  const matcher = /"([^"]+)"|(\S+)/g;
  for (const match of trimmed.matchAll(matcher)) {
    const phrase = match[1];
    const word = match[2];
    if (phrase !== undefined) {
      const cleaned = phrase.replace(/"/g, " ").trim();
      if (cleaned.length > 0) {
        tokens.push(`"${cleaned}"`);
      }
    } else if (word !== undefined) {
      const isPrefix = word.endsWith("*") && word.length > 1;
      const core = (isPrefix ? word.slice(0, -1) : word).replace(/[^\p{L}\p{N}_]/gu, " ").trim();
      if (core.length === 0) {
        continue;
      }
      const parts = core.split(/\s+/).filter(Boolean);
      if (isPrefix && parts.length === 1) {
        tokens.push(`${parts[0]}*`);
      } else {
        for (const part of parts) {
          tokens.push(`"${part}"`);
        }
      }
    }
  }

  return tokens.join(" ");
}

function extractQueryTerms(rawQuery: string): string[] {
  const terms: string[] = [];
  const matcher = /"([^"]+)"|(\S+)/g;
  for (const match of rawQuery.matchAll(matcher)) {
    const val = (match[1] ?? match[2] ?? "")
      .replace(/\*$/, "")
      .replace(/[^\p{L}\p{N}_\s]/gu, " ")
      .trim()
      .toLowerCase();
    if (val.length >= 2) {
      terms.push(val);
    }
  }
  return terms;
}

/**
 * Scores bounded FTS5 candidate rows in memory using BM25 length-normalized term frequency,
 * title weighting, and recency tie-breaking — avoiding SQLite FTS5's full-posting-list IDF scan
 * when a broad term matches 100k+ rows.
 */
function rankCandidates(
  rows: readonly RawSearchRow[],
  terms: readonly string[],
  limit: number,
): Array<{ readonly row: RawSearchRow; readonly rank: number }> {
  const n = rows.length;
  if (n === 0) return [];
  const scored = new Array<{ readonly row: RawSearchRow; readonly rank: number }>(n);

  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    const titleL = row.title.toLowerCase();
    const bodyL = row.body.toLowerCase();
    const dlNorm = 0.25 + 0.75 * (bodyL.length / 180);
    let score = 0;

    for (let t = 0; t < terms.length; t++) {
      const term = terms[t]!;
      if (titleL.includes(term)) {
        score += 3.0;
      }
      let pos = bodyL.indexOf(term);
      let tf = 0;
      while (pos !== -1) {
        tf++;
        if (tf >= 16) break;
        pos = bodyL.indexOf(term, pos + term.length);
      }
      if (tf > 0) {
        score += (tf * 2.2) / (tf + 1.2 * dlNorm);
      }
    }

    // Negate so lower `rank` is better (matching SQLite `bm25()` convention); newer rows break ties.
    const recencyBias = (n - i) * 1e-6;
    scored[i] = { row, rank: -(score + recencyBias) };
  }

  scored.sort((a, b) => a.rank - b.rank);
  return scored.length > limit ? scored.slice(0, limit) : scored;
}

/**
 * Builds a concise `[match]`-highlighted snippet around the first query hit in `body`.
 */
function buildFastSnippet(body: string, terms: readonly string[], maxChars = 160): string {
  const clean = body.replace(/\s+/g, " ").trim();
  if (clean.length === 0) return "";

  const lower = clean.toLowerCase();
  let matchIdx = -1;
  let matchLen = 0;

  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
      matchLen = term.length;
    }
  }

  if (matchIdx === -1) {
    return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 3)}...`;
  }

  const start = Math.max(0, matchIdx - Math.floor(maxChars * 0.35));
  const end = Math.min(clean.length, start + maxChars);
  let slice = clean.slice(start, end);
  const relIdx = matchIdx - start;
  if (relIdx >= 0 && relIdx + matchLen <= slice.length) {
    slice = `${slice.slice(0, relIdx)}[${slice.slice(relIdx, relIdx + matchLen)}]${slice.slice(relIdx + matchLen)}`;
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${slice}${suffix}`;
}

function summarizeLedgerEntry(entry: LedgerEntry): { title: string; body: string } {
  switch (entry.kind) {
    case "message":
      return {
        title: `main:${entry.role} #${entry.seq}`,
        body: entry.text,
      };
    case "thread_fork":
      return {
        title: `fork ${entry.title}`,
        body: `${entry.goal} role:${entry.role} provider:${entry.provider} ${entry.wikiPaths.join(" ")}`,
      };
    case "thread_land": {
      const checks = Array.isArray(entry.verification?.checks) ? entry.verification.checks : [];
      return {
        title: `land ${entry.threadId}`,
        body: [
          entry.summary,
          typeof entry.verification?.notes === "string" ? entry.verification.notes : "",
          ...checks.map((c) => `${c.name ?? ""} ${c.detail ?? ""}`.trim()),
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
    case "thread_discard":
      return {
        title: `discard ${entry.threadId}`,
        body: entry.reason,
      };
    case "thread_attach":
      return {
        title: `attach ${entry.title}`,
        body: `${entry.externalUri} ${entry.provider} ${entry.summary}`,
      };
    case "segment_sealed":
      return {
        title: `segment sealed ${entry.provider}`,
        body: `${entry.segmentId} ${entry.reason} ${entry.model ?? ""}`.trim(),
      };
    case "approval":
      return {
        title: `approval ${entry.status}`,
        body: `${entry.summary} ${entry.decision ?? ""}`.trim(),
      };
    case "attention":
      return {
        title: `attention ${entry.attentionKind} ${entry.status}`,
        body: `${entry.summary} ${entry.resolution ?? ""}`.trim(),
      };
    case "wiki_commit":
      return {
        title: `wiki commit ${entry.paths.join(", ")}`,
        body: `${entry.gitCommit} ${entry.paths.join(" ")} ${entry.sourceEntries.join(" ")}`,
      };
  }
}

function summarizeThreadEvent(event: ThreadEvent): { title: string; body: string } | null {
  switch (event.kind) {
    case "message":
      return { title: `${event.actor} #${event.seq}`, body: event.text };
    case "tool_call":
      return {
        title: `tool ${event.tool}`,
        body: `${event.tool} ${event.spilledInput ? event.spilledInput.preview : JSON.stringify(event.input).slice(0, 1024)}`,
      };
    case "tool_result":
      // Deliberately index compact summary (not oversized spilled blobs) to keep hot FTS lean.
      return {
        title: `result ${event.tool} ${event.ok ? "ok" : "error"}`,
        body: `${event.tool} ${event.summary} ${event.output ? event.output.slice(0, 1024) : ""}`.trim(),
      };
    case "thread_fork":
      return { title: `fork ${event.title}`, body: `${event.goal} ${event.childId}` };
    case "thread_land":
      return { title: `land ${event.childId}`, body: event.summary };
    case "thread_discard":
      return { title: `discard ${event.childId}`, body: event.reason };
    case "approval":
      return {
        title: `approval ${event.status}`,
        body: `${event.summary} ${event.decision ?? ""}`.trim(),
      };
    case "error":
      return { title: `error ${event.code ?? ""}`.trim(), body: event.message };
    case "thinking":
    case "segment_sealed":
    case "compaction":
      return null;
  }
}

interface FastScannableThreadLogStore extends ThreadLogStore {
  forEachEvent?(logPath: string, visitor: (event: ThreadEvent) => void): void;
}

/**
 * Strictly derived SQLite FTS5 search index (`search.db`).
 * Deleting the file and calling `rebuild()` restores the full index from Tier A and Tier B.
 */
export class SqliteSearchIndex implements SearchIndex {
  readonly #db: DatabaseSync;
  readonly #upsertStmt: ReturnType<DatabaseSync["prepare"]>;
  readonly #plainInsertStmt: ReturnType<DatabaseSync["prepare"]>;
  readonly #searchStmtCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -32000;
      PRAGMA temp_store = MEMORY;
      PRAGMA mmap_size = 268435456;

      CREATE TABLE IF NOT EXISTS search_docs (
        rowid      INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id     TEXT NOT NULL UNIQUE,
        doc_kind   TEXT NOT NULL CHECK (doc_kind IN ('ledger', 'thread_meta', 'thread_event')),
        thread_id  TEXT NULL,
        entry_seq  INTEGER NULL,
        event_seq  INTEGER NULL,
        created_at TEXT NOT NULL,
        title      TEXT NOT NULL,
        body       TEXT NOT NULL
      );

      ${CREATE_INDEXES_SQL}

      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        title,
        body,
        content='search_docs',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );

      ${CREATE_TRIGGERS_SQL}
    `);
    this.#upsertStmt = this.#db.prepare(
      `INSERT INTO search_docs (doc_id, doc_kind, thread_id, entry_seq, event_seq, created_at, title, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_id) DO UPDATE SET
         title = excluded.title,
         body = excluded.body,
         created_at = excluded.created_at`,
    );
    this.#plainInsertStmt = this.#db.prepare(
      `INSERT INTO search_docs (doc_id, doc_kind, thread_id, entry_seq, event_seq, created_at, title, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  indexLedgerEntry(entry: LedgerEntry): void {
    const { title, body } = summarizeLedgerEntry(entry);
    this.#upsert({
      docId: `ledger:${entry.seq}`,
      docKind: "ledger",
      threadId: null,
      entrySeq: entry.seq,
      eventSeq: null,
      createdAt: entry.createdAt,
      title,
      body,
    });
  }

  indexThreadMeta(thread: ThreadRecord): void {
    const body = [thread.goal, thread.landSummary ?? "", thread.wikiPaths.join(" ")]
      .filter(Boolean)
      .join("\n");
    this.#upsert({
      docId: `thread:${thread.id}`,
      docKind: "thread_meta",
      threadId: thread.id,
      entrySeq: null,
      eventSeq: null,
      createdAt: thread.createdAt,
      title: thread.title,
      body,
    });
  }

  indexThreadEvent(threadId: ThreadId, event: ThreadEvent): void {
    const summary = summarizeThreadEvent(event);
    if (!summary) {
      return;
    }
    this.#upsert({
      docId: `event:${threadId}#${event.seq}`,
      docKind: "thread_event",
      threadId,
      entrySeq: null,
      eventSeq: event.seq,
      createdAt: event.ts,
      title: summary.title,
      body: summary.body,
    });
  }

  search(options: SearchOptions): SearchHit[] {
    const ftsQuery = buildSafeFtsQuery(options.query);
    if (ftsQuery.length === 0) {
      return [];
    }

    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)));
    const candidateLimit = Math.max(limit * 12, 240);
    const clauses: string[] = ["search_fts MATCH ?"];
    const params: (string | number)[] = [ftsQuery];

    if (options.scope === "ledger") {
      clauses.push("d.doc_kind = 'ledger'");
    } else if (options.scope === "threads") {
      clauses.push("d.doc_kind IN ('thread_meta', 'thread_event')");
    }
    if (options.threadId !== undefined) {
      clauses.push("d.thread_id = ?");
      params.push(options.threadId);
    }
    if (options.after !== undefined) {
      clauses.push("d.created_at >= ?");
      params.push(options.after);
    }
    if (options.before !== undefined) {
      clauses.push("d.created_at <= ?");
      params.push(options.before);
    }

    params.push(candidateLimit);

    // Reverse-rowid bounded FTS5 scan (no SQL bm25() full-posting-list count pass) keeps
    // even 100k-match phrase queries sub-millisecond; BM25+title ranking runs in JS over candidates.
    const sql = `
      SELECT
        d.doc_id,
        d.doc_kind,
        d.thread_id,
        d.entry_seq,
        d.event_seq,
        d.created_at,
        d.title,
        d.body
      FROM search_fts
      JOIN search_docs d ON d.rowid = search_fts.rowid
      WHERE ${clauses.join(" AND ")}
      ORDER BY search_fts.rowid DESC
      LIMIT ?
    `;

    let stmt = this.#searchStmtCache.get(sql);
    if (!stmt) {
      stmt = this.#db.prepare(sql);
      if (this.#searchStmtCache.size < 64) {
        this.#searchStmtCache.set(sql, stmt);
      }
    }
    const rows = stmt.all(...params) as unknown as RawSearchRow[];
    if (rows.length === 0) {
      return [];
    }

    const terms = extractQueryTerms(options.query);
    const ranked = rankCandidates(rows, terms, limit);

    return ranked.map(({ row, rank }) => ({
      docId: row.doc_id,
      docKind: row.doc_kind,
      createdAt: row.created_at,
      title: row.title,
      snippet: buildFastSnippet(row.body, terms),
      rank,
      ...(row.thread_id !== null ? { threadId: row.thread_id as ThreadId } : {}),
      ...(row.entry_seq !== null ? { entrySeq: row.entry_seq } : {}),
      ...(row.event_seq !== null ? { eventSeq: row.event_seq } : {}),
    }));
  }

  rebuild(ledger: LedgerStore, threadLogs: ThreadLogStore): { readonly indexedDocs: number } {
    let count = 0;
    const fastLogs = threadLogs as FastScannableThreadLogStore;

    // `search.db` is strictly derived and disposable; disable fsync only for the bulk rebuild pass.
    this.#db.exec("PRAGMA synchronous = OFF;");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.exec(DROP_TRIGGERS_SQL);
      this.#db.exec(DROP_INDEXES_SQL);
      this.#db.exec("DELETE FROM search_docs;");
      this.#db.exec("INSERT INTO search_fts(search_fts) VALUES('delete-all');");

      let cursor = 0;
      const batchSize = 2_000;
      while (true) {
        const entries = ledger.readRange({ afterSeq: cursor, limit: batchSize });
        if (entries.length === 0) {
          break;
        }
        for (const entry of entries) {
          const { title, body } = summarizeLedgerEntry(entry);
          this.#plainInsertStmt.run(
            `ledger:${entry.seq}`,
            "ledger",
            null,
            entry.seq,
            null,
            entry.createdAt,
            title,
            body,
          );
          count++;
          cursor = entry.seq;
        }
        if (entries.length < batchSize) {
          break;
        }
      }

      const threads = ledger.listThreads();
      for (const thread of threads) {
        const metaBody = [thread.goal, thread.landSummary ?? "", thread.wikiPaths.join(" ")]
          .filter(Boolean)
          .join("\n");
        this.#plainInsertStmt.run(
          `thread:${thread.id}`,
          "thread_meta",
          thread.id,
          null,
          null,
          thread.createdAt,
          thread.title,
          metaBody,
        );
        count++;

        const indexEv = (event: ThreadEvent) => {
          const summary = summarizeThreadEvent(event);
          if (summary) {
            this.#plainInsertStmt.run(
              `event:${thread.id}#${event.seq}`,
              "thread_event",
              thread.id,
              null,
              event.seq,
              event.ts,
              summary.title,
              summary.body,
            );
            count++;
          }
        };

        if (typeof fastLogs.forEachEvent === "function") {
          fastLogs.forEachEvent(thread.logPath, indexEv);
        } else {
          let eventCursor = 1;
          while (true) {
            const events = threadLogs.readEvents(thread.logPath, {
              fromSeq: eventCursor,
              limit: batchSize,
            });
            if (events.length === 0) {
              break;
            }
            for (const event of events) {
              indexEv(event);
              eventCursor = event.seq + 1;
            }
            if (events.length < batchSize) {
              break;
            }
          }
        }
      }

      this.#db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild');");
      this.#db.exec(CREATE_INDEXES_SQL);
      this.#db.exec(CREATE_TRIGGERS_SQL);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#db.exec("PRAGMA synchronous = NORMAL;");
    }

    return { indexedDocs: count };
  }

  close(): void {
    this.#db.close();
  }

  #upsert(doc: {
    docId: string;
    docKind: SearchDocKind;
    threadId: string | null;
    entrySeq: number | null;
    eventSeq: number | null;
    createdAt: string;
    title: string;
    body: string;
  }): void {
    this.#upsertStmt.run(
      doc.docId,
      doc.docKind,
      doc.threadId,
      doc.entrySeq,
      doc.eventSeq,
      doc.createdAt,
      doc.title,
      doc.body,
    );
  }
}
