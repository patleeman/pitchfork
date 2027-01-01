import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommentState, PageComment, PageFilter } from "@pitchfork/core";
import { atomicWrite, type Document } from "./pages-files.js";

type LegacyComment = Omit<PageComment, "state" | "replies"> &
  Partial<Pick<PageComment, "state" | "replies">>;

function normalizeState(raw: LegacyComment): CommentState {
  const candidate = raw.state ?? raw.status;
  if (candidate === "draft" || candidate === "open" || candidate === "resolved") {
    return candidate;
  }
  return "open";
}

export function normalizePageComment(raw: LegacyComment): PageComment {
  const state = normalizeState(raw);
  return {
    ...raw,
    state,
    status: state,
    replies: Array.isArray(raw.replies) ? raw.replies : [],
  };
}

function lineNumberAtOffset(body: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < body.length; i++) {
    if (body.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findQuoteMatches(body: string, quote: string): number[] {
  const matches: number[] = [];
  if (!quote) return matches;
  let pos = 0;
  while (pos <= body.length) {
    const idx = body.indexOf(quote, pos);
    if (idx < 0) break;
    matches.push(idx);
    pos = idx + 1;
  }
  return matches;
}

function contextScore(
  body: string,
  offset: number,
  quoteLen: number,
  prefix?: string,
  suffix?: string,
): number {
  let score = 0;
  if (prefix) {
    const before = body.slice(Math.max(0, offset - prefix.length - 8), offset);
    if (before.endsWith(prefix)) score += 2;
    else if (before.includes(prefix.trim())) score += 1;
  }
  if (suffix) {
    const after = body.slice(offset + quoteLen, offset + quoteLen + suffix.length + 8);
    if (after.startsWith(suffix)) score += 2;
    else if (after.includes(suffix.trim())) score += 1;
  }
  return score;
}

function findNormalizedQuoteLine(body: string, quote: string): number | undefined {
  const normQuote = quote.replace(/\s+/g, " ").trim();
  if (!normQuote) return undefined;
  const lines = body.split(/\r?\n/);
  // Build normalized string with char-to-line mapping.
  let norm = "";
  const charLines: number[] = [];
  let prevSpace = true;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    for (let j = 0; j < text.length; j++) {
      const ch = text[j]!;
      if (/\s/.test(ch)) {
        if (!prevSpace) {
          norm += " ";
          charLines.push(i + 1);
          prevSpace = true;
        }
      } else {
        norm += ch;
        charLines.push(i + 1);
        prevSpace = false;
      }
    }
    if (!prevSpace) {
      norm += " ";
      charLines.push(i + 1);
      prevSpace = true;
    }
  }
  const idx = norm.indexOf(normQuote);
  return idx >= 0 ? charLines[idx] : undefined;
}

export function anchor(body: string, rawComment: LegacyComment): PageComment {
  const comment = normalizePageComment(rawComment);
  const lines = body.split(/\r?\n/);
  const heading = comment.sectionHeading?.replace(/^#+\s*/, "").trim();

  // Track section line range outside fenced code blocks.
  let sectionStart = -1;
  let sectionEnd = lines.length;
  let sectionDepth = 0;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker?.startsWith(fence)) fence = "";
    const match = !fence && /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (match) {
      const level = match[1]!.length;
      if (sectionStart >= 0 && sectionDepth > 0 && level <= sectionDepth) {
        sectionEnd = i;
        sectionDepth = 0;
      }
      if (heading && sectionStart < 0 && match[2]!.trim() === heading) {
        sectionStart = i;
        sectionDepth = level;
      }
    }
  }

  let matchedQuoteLine: number | undefined;
  if (comment.quote) {
    const exactOffsets = findQuoteMatches(body, comment.quote);
    if (exactOffsets.length > 0) {
      const candidates = exactOffsets.map((offset) => {
        const line = lineNumberAtOffset(body, offset);
        const inSection = sectionStart >= 0 && line >= sectionStart + 1 && line <= sectionEnd;
        const score = contextScore(
          body,
          offset,
          comment.quote!.length,
          comment.quotePrefix,
          comment.quoteSuffix,
        );
        return { line, inSection, score };
      });
      candidates.sort((a, b) => {
        if (a.inSection !== b.inSection) return a.inSection ? -1 : 1;
        if (a.score !== b.score) return b.score - a.score;
        return a.line - b.line;
      });
      matchedQuoteLine = candidates[0]!.line;
    } else {
      matchedQuoteLine = findNormalizedQuoteLine(body, comment.quote);
    }
  }

  if (matchedQuoteLine !== undefined && matchedQuoteLine > 0 && matchedQuoteLine <= lines.length) {
    return { ...comment, line: matchedQuoteLine, anchored: true };
  }

  if (sectionStart >= 0) {
    return { ...comment, line: sectionStart + 1, anchored: !comment.quote };
  }

  if (comment.lineHint && comment.lineHint > 0 && comment.lineHint <= lines.length) {
    return { ...comment, line: comment.lineHint, anchored: !comment.quote };
  }

  const { line: _removed, ...rest } = comment;
  return { ...rest, anchored: false };
}

export class PagesIndex {
  private readonly db: DatabaseSync;
  private readonly file: string;
  private comments: PageComment[];

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "comments.json");
    const rawComments: LegacyComment[] = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, "utf8"))
      : [];
    this.comments = rawComments.map(normalizePageComment);
    this.db = new DatabaseSync(path.join(dir, "pages.db"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS pages_index (
        id TEXT PRIMARY KEY, rel_path TEXT UNIQUE, title TEXT, kind TEXT, status TEXT, pinned INTEGER,
        thread_id TEXT, root_thread_id TEXT, wiki_paths_json TEXT, git_branch TEXT, rev TEXT,
        created_at TEXT, updated_at TEXT, body_preview TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(title, rel_path, body);
      CREATE TABLE IF NOT EXISTS page_comments (
        id TEXT PRIMARY KEY, page_id TEXT, author TEXT, body TEXT, section_heading TEXT,
        quote TEXT, line_hint INTEGER, status TEXT, resolution_note TEXT, created_at TEXT,
        updated_at TEXT, resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS comments_by_page ON page_comments(page_id, status);
    `);
    this.indexComments();
  }

  close(): void {
    this.db.close();
  }

  private transaction(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  refresh(pages: Iterable<Document>): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM pages_fts; DELETE FROM pages_index");
      const insert = this.db.prepare(
        "INSERT INTO pages_index VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      const search = this.db.prepare(
        "INSERT INTO pages_fts(rowid,title,rel_path,body) VALUES (?,?,?,?)",
      );
      for (const p of pages) {
        const row = insert.run(
          p.id,
          p.relPath,
          p.title,
          p.kind,
          p.status,
          +p.pinned,
          p.threadId,
          p.rootThreadId,
          JSON.stringify(p.wikiPaths),
          p.gitBranch ?? null,
          p.rev,
          p.createdAt,
          p.updatedAt,
          p.body.slice(0, 200),
        );
        search.run(row.lastInsertRowid, p.title, p.relPath, p.body);
      }
    });
  }

  list(filter: PageFilter): string[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    for (const [column, value] of Object.entries({
      kind: filter.kind,
      thread_id: filter.threadId,
      root_thread_id: filter.rootThreadId,
      status: filter.status,
      pinned: filter.pinned,
    })) {
      if (value === undefined) continue;
      conditions.push(column + " = ?");
      params.push(typeof value === "boolean" ? +value : value);
    }
    const terms = filter.query?.match(/[\p{L}\p{N}]+/gu);
    if (terms?.length) {
      conditions.push("rowid IN (SELECT rowid FROM pages_fts WHERE pages_fts MATCH ?)");
      params.push(terms.map((term) => '"' + term + '"*').join(" AND "));
    }
    if (filter.folder !== undefined) {
      conditions.push(filter.folder ? "instr(rel_path, ?) = 1" : "instr(rel_path, ?) = 0");
      params.push(filter.folder.replace(/\/$/, "") + "/");
    }
    const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
    return this.db
      .prepare("SELECT id FROM pages_index" + where + " ORDER BY updated_at DESC,id DESC LIMIT ?")
      .all(...params, filter.limit ?? -1)
      .map((row) => String(row.id));
  }

  openCount(pageId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM page_comments WHERE page_id=? AND status='open'")
      .get(pageId);
    return Number(row!.n);
  }

  draftCount(pageId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM page_comments WHERE page_id=? AND status='draft'")
      .get(pageId);
    return Number(row!.n);
  }

  forPage(pageId: string): PageComment[] {
    return this.comments.filter((c) => c.pageId === pageId);
  }

  save(comment: PageComment): void {
    const normalized = normalizePageComment(comment);
    const next = this.comments.filter((c) => c.id !== normalized.id);
    next.push(normalized);
    // Publish the durable source first. Startup always replays it into the disposable index.
    atomicWrite(this.file, JSON.stringify(next) + "\n");
    this.comments = next;
    this.indexComments();
  }

  saveMany(updated: readonly PageComment[]): void {
    if (updated.length === 0) return;
    const byId = new Map(updated.map((c) => [c.id, normalizePageComment(c)]));
    const next = this.comments.map((c) => byId.get(c.id) ?? c);
    for (const c of byId.values()) {
      if (!next.some((existing) => existing.id === c.id)) {
        next.push(c);
      }
    }
    atomicWrite(this.file, JSON.stringify(next) + "\n");
    this.comments = next;
    this.indexComments();
  }

  getById(commentId: string): PageComment | undefined {
    return this.comments.find((c) => c.id === commentId);
  }

  updateExisting(updated: readonly PageComment[]): void {
    if (updated.length === 0) return;
    const byId = new Map(updated.map((c) => [c.id, normalizePageComment(c)]));
    let changed = false;
    const next = this.comments.map((c) => {
      const replacement = byId.get(c.id);
      if (!replacement) return c;
      changed = true;
      return replacement;
    });
    if (!changed) return;
    atomicWrite(this.file, JSON.stringify(next) + "\n");
    this.comments = next;
    this.indexComments();
  }

  delete(pageId: string, commentId: string): boolean {
    const next = this.comments.filter((c) => !(c.pageId === pageId && c.id === commentId));
    if (next.length === this.comments.length) return false;
    atomicWrite(this.file, JSON.stringify(next) + "\n");
    this.comments = next;
    this.indexComments();
    return true;
  }

  private indexComments(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM page_comments");
      const insert = this.db.prepare("INSERT INTO page_comments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
      for (const c of this.comments)
        insert.run(
          c.id,
          c.pageId,
          c.author,
          c.body,
          c.sectionHeading ?? null,
          c.quote ?? null,
          c.lineHint ?? null,
          c.state,
          c.resolutionNote ?? null,
          c.createdAt,
          c.updatedAt,
          c.resolvedAt ?? null,
        );
    });
  }
}
