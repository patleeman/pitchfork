import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type CommentState,
  type DesignBoard,
  type DesignBoardUpdate,
  type DesignComment,
  type DesignCommentAdd,
  type DesignCommentUpdate,
  type DesignCreate,
  type DesignDetail,
  type DesignFilter,
  type DesignMoveScreen,
  type DesignProvenance,
  type DesignRevision,
  type DesignRound,
  type DesignScreen,
  type DesignStatus,
  type DesignSummary,
  type DesignViewport,
  type DesignWriteScreen,
  generateUlid,
  isDesignId,
  type WhiteboardElement,
} from "@pitchfork/core";
import { atomicWrite } from "./pages-files.js";
import {
  buildThumbnailUrl,
  type DesignThumbnailService,
  pickCoverScreen,
} from "./design-thumbnails.js";

const now = () => new Date().toISOString();
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const SAFE_SCREEN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const MAX_DESIGN_SCREEN_HTML_BYTES = 4 * 1024 * 1024;
export const MAX_DESIGN_SCREENS = 100;
export const MAX_BOARD_ELEMENTS = 2_000;
export const MAX_BOARD_JSON_BYTES = 4 * 1024 * 1024;

export class DesignConflictError extends Error {
  constructor(
    message: string,
    readonly latestRev: string,
  ) {
    super(message);
    this.name = "DesignConflictError";
  }
}

export interface DesignCommentSendRollback {
  readonly commentId: string;
  readonly previousState: CommentState;
  readonly hadSentAt: boolean;
  readonly previousSentAt?: string;
  readonly previousReviewBatchId?: string;
  readonly unsentReplyIds: readonly string[];
}

export function validateDesignSlug(slug: string): string {
  const trimmed = slug.trim();
  if (
    !SAFE_SLUG.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    /^\.git$/i.test(trimmed) ||
    trimmed.includes("..")
  ) {
    throw new Error(`Invalid design slug: ${slug}`);
  }
  return trimmed;
}

export function validateScreenId(screenId: string): string {
  const trimmed = screenId.trim();
  if (
    !SAFE_SCREEN_ID.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed === "design" ||
    trimmed.includes("..")
  ) {
    throw new Error(`Invalid screen id: ${screenId}`);
  }
  return trimmed;
}

function slugifyTitle(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return base || `design-${generateUlid().slice(-6).toLowerCase()}`;
}

function defaultViewport(viewport?: DesignViewport): DesignViewport {
  if (
    viewport &&
    Number.isFinite(viewport.width) &&
    viewport.width > 0 &&
    Number.isFinite(viewport.height) &&
    viewport.height > 0
  ) {
    return {
      width: Math.round(viewport.width),
      height: Math.round(viewport.height),
      ...(viewport.preset ? { preset: viewport.preset } : {}),
    };
  }
  return { width: 1280, height: 800, preset: "desktop" };
}

function emptyBoard(updatedAt: string): DesignBoard {
  return {
    version: 1,
    updatedAt,
    elements: [],
  };
}

function asFiniteNumber(val: unknown, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Invalid whiteboard element ${name}`);
  }
  return val;
}

function asOptionalFiniteNumber(val: unknown, name: string): number | undefined {
  if (val === undefined) return undefined;
  return asFiniteNumber(val, name);
}

function asOptionalString(val: unknown, name: string): string | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "string") throw new Error(`Invalid whiteboard element ${name}`);
  return val;
}

export function validateWhiteboardElement(raw: unknown): WhiteboardElement {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid whiteboard element: expected object");
  }
  const rec = raw as Record<string, unknown>;
  let id: string;
  if (rec["id"] === undefined) {
    id = `el_${generateUlid().slice(-10).toLowerCase()}`;
  } else if (
    typeof rec["id"] === "string" &&
    rec["id"].trim().length > 0 &&
    rec["id"].trim().length <= 128
  ) {
    id = rec["id"].trim();
  } else {
    throw new Error("Invalid whiteboard element id");
  }
  const z = asOptionalFiniteNumber(rec["z"], "z");
  const kind = rec["kind"];

  switch (kind) {
    case "image": {
      const x = asFiniteNumber(rec["x"], "x");
      const y = asFiniteNumber(rec["y"], "y");
      const w = asFiniteNumber(rec["w"], "w");
      const h = asFiniteNumber(rec["h"], "h");
      const blobHash = asOptionalString(rec["blobHash"], "blobHash");
      const src = asOptionalString(rec["src"], "src");
      const caption = asOptionalString(rec["caption"], "caption");
      return {
        id,
        kind: "image",
        x,
        y,
        w,
        h,
        ...(blobHash !== undefined ? { blobHash } : {}),
        ...(src !== undefined ? { src } : {}),
        ...(caption !== undefined ? { caption } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "draw": {
      const rawPoints = rec["points"];
      if (!Array.isArray(rawPoints) || rawPoints.length === 0) {
        throw new Error("Invalid whiteboard draw points");
      }
      const points: [number, number][] = rawPoints.map((pt) => {
        if (
          !Array.isArray(pt) ||
          pt.length < 2 ||
          typeof pt[0] !== "number" ||
          !Number.isFinite(pt[0]) ||
          typeof pt[1] !== "number" ||
          !Number.isFinite(pt[1])
        ) {
          throw new Error("Invalid whiteboard draw point tuple");
        }
        return [pt[0], pt[1]];
      });
      const color =
        rec["color"] === undefined
          ? "#111827"
          : typeof rec["color"] === "string" && rec["color"].trim().length > 0
            ? rec["color"].trim()
            : (() => {
                throw new Error("Invalid whiteboard draw color");
              })();
      const width =
        rec["width"] === undefined
          ? 2
          : typeof rec["width"] === "number" && Number.isFinite(rec["width"]) && rec["width"] > 0
            ? rec["width"]
            : (() => {
                throw new Error("Invalid whiteboard draw width");
              })();
      return {
        id,
        kind: "draw",
        points,
        color,
        width,
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "text": {
      const x = asFiniteNumber(rec["x"], "x");
      const y = asFiniteNumber(rec["y"], "y");
      const w = asFiniteNumber(rec["w"], "w");
      const h = asOptionalFiniteNumber(rec["h"], "h");
      if (typeof rec["text"] !== "string") {
        throw new Error("Invalid whiteboard text content");
      }
      const color = asOptionalString(rec["color"], "color");
      const bg = asOptionalString(rec["bg"], "bg");
      const fontSize = asOptionalFiniteNumber(rec["fontSize"], "fontSize");
      if (fontSize !== undefined && fontSize <= 0) {
        throw new Error("Invalid whiteboard text fontSize");
      }
      return {
        id,
        kind: "text",
        x,
        y,
        w,
        ...(h !== undefined ? { h } : {}),
        text: rec["text"],
        ...(color !== undefined ? { color } : {}),
        ...(bg !== undefined ? { bg } : {}),
        ...(fontSize !== undefined ? { fontSize } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "shape": {
      const shape = rec["shape"];
      if (
        shape !== "rect" &&
        shape !== "round" &&
        shape !== "ellipse" &&
        shape !== "diamond" &&
        shape !== "sticky"
      ) {
        throw new Error(`Invalid whiteboard shape: ${String(shape)}`);
      }
      const x = asFiniteNumber(rec["x"], "x");
      const y = asFiniteNumber(rec["y"], "y");
      const w = asFiniteNumber(rec["w"], "w");
      const h = asFiniteNumber(rec["h"], "h");
      const label = asOptionalString(rec["label"], "label");
      const color = asOptionalString(rec["color"], "color");
      const fill = asOptionalString(rec["fill"], "fill");
      return {
        id,
        kind: "shape",
        shape,
        x,
        y,
        w,
        h,
        ...(label !== undefined ? { label } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(fill !== undefined ? { fill } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "arrow": {
      const x1 = asFiniteNumber(rec["x1"], "x1");
      const y1 = asFiniteNumber(rec["y1"], "y1");
      const x2 = asFiniteNumber(rec["x2"], "x2");
      const y2 = asFiniteNumber(rec["y2"], "y2");
      const fromId = asOptionalString(rec["fromId"], "fromId");
      const toId = asOptionalString(rec["toId"], "toId");
      const label = asOptionalString(rec["label"], "label");
      const color = asOptionalString(rec["color"], "color");
      return {
        id,
        kind: "arrow",
        x1,
        y1,
        x2,
        y2,
        ...(fromId !== undefined ? { fromId } : {}),
        ...(toId !== undefined ? { toId } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    default:
      throw new Error(`Invalid whiteboard element kind: ${String(kind)}`);
  }
}

function parseBoardJson(raw: string, fallbackUpdatedAt: string): DesignBoard {
  const parsed = JSON.parse(raw) as Partial<DesignBoard>;
  const rawElements = Array.isArray(parsed.elements) ? parsed.elements : [];
  const elements: WhiteboardElement[] = [];
  for (const item of rawElements) {
    try {
      elements.push(validateWhiteboardElement(item));
    } catch {
      // Skip malformed legacy element during disk scan.
    }
  }
  return {
    version: 1,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : fallbackUpdatedAt,
    ...(typeof parsed.updatedBy === "string" && parsed.updatedBy.trim()
      ? { updatedBy: parsed.updatedBy.trim() }
      : {}),
    elements,
  };
}

function cloneElement(el: WhiteboardElement): WhiteboardElement {
  if (el.kind === "draw") {
    return { ...el, points: el.points.map(([x, y]) => [x, y] as [number, number]) };
  }
  return { ...el };
}

function computeDesignRev(metaRaw: string, boardRaw: string): string {
  return boardRaw ? sha256(`${metaRaw}\n${boardRaw}`) : sha256(metaRaw);
}

interface StoredDesignMeta {
  id: string;
  slug: string;
  title: string;
  status: DesignStatus;
  pinned: boolean;
  threadId: string;
  rootThreadId: string;
  wikiPaths: string[];
  gitBranch?: string;
  rounds: DesignRound[];
  screens: DesignScreen[];
  createdAt: string;
  updatedAt: string;
}

type LoadedDesign = StoredDesignMeta & {
  board: DesignBoard;
  boardRaw: string;
  rev: string;
};

type LegacyDesignComment = Omit<DesignComment, "state" | "status" | "replies"> &
  Partial<Pick<DesignComment, "state" | "status" | "replies">>;

function normalizeDesignComment(raw: LegacyDesignComment): DesignComment {
  const candidate = raw.state ?? raw.status;
  const state: CommentState =
    candidate === "draft" || candidate === "open" || candidate === "resolved" ? candidate : "open";
  return {
    ...raw,
    state,
    status: state,
    replies: Array.isArray(raw.replies) ? raw.replies : [],
  };
}

function checkSafeChild(root: string, ...segments: string[]): string {
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
    throw new Error("Unsafe Designs directory");
  }
  let cur = root;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new Error("Unsafe design path component");
    }
    cur = path.join(cur, seg);
    const stat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new Error("Unsafe design symlink");
    }
    if (stat && i === segments.length - 1 && stat.isFile() && stat.nlink > 1) {
      throw new Error("Unsafe design hardlink");
    }
  }
  return cur;
}

type FileSnapshot = { readonly path: string; readonly prior: Buffer | null };

function captureFileSnapshot(filePath: string): FileSnapshot {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, prior: null };
  }
  return { path: filePath, prior: fs.readFileSync(filePath) };
}

function restoreFileSnapshots(snapshots: readonly FileSnapshot[]): void {
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const snap = snapshots[i]!;
    try {
      if (snap.prior === null) {
        fs.rmSync(snap.path, { force: true });
      } else {
        fs.mkdirSync(path.dirname(snap.path), { recursive: true });
        atomicWrite(snap.path, snap.prior);
      }
    } catch {
      // Best-effort filesystem rollback after failed Git commit.
    }
  }
}

class DesignRepo {
  constructor(readonly root: string) {}

  private git(...args: string[]): string {
    return execFileSync(
      "git",
      [
        "--literal-pathspecs",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "user.name=Pitchfork",
        "-c",
        "user.email=designs@localhost",
        ...args,
      ],
      {
        cwd: this.root,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
        stdio: "pipe",
      },
    );
  }

  init(): void {
    for (const dir of [this.root, path.join(this.root, ".git")]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error("Unsafe Designs directory");
    }
    fs.mkdirSync(this.root, { recursive: true });
    if (!fs.existsSync(path.join(this.root, ".git"))) this.git("init", "-q");
    if (this.git("rev-parse", "--show-toplevel").trim() !== fs.realpathSync(this.root)) {
      throw new Error("Unexpected Designs worktree");
    }
  }

  commit(
    design: StoredDesignMeta,
    actor: string,
    action: string,
    files: readonly string[],
    screenId?: string,
  ): void {
    if (!isDesignId(design.id)) throw new Error(`Invalid design id: ${design.id}`);
    const safeSlug = validateDesignSlug(design.slug);
    const safeScreenId = screenId !== undefined ? validateScreenId(screenId) : undefined;
    const cleanFiles = [...new Set(files)];
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip control bytes before git commit messages.
    const cleanControl = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    const subject = cleanControl(
      actor + ": " + action + " " + design.title + (safeScreenId ? ` (${safeScreenId})` : ""),
    );
    const trailers = [
      `Design-Id: ${design.id}`,
      `Design-Dir: ${encodeURIComponent(safeSlug)}`,
      ...(safeScreenId ? [`Screen-Id: ${safeScreenId}`] : []),
    ].join("\n");
    try {
      this.git("add", "-A", "--", ...cleanFiles);
      // Only commit when staged changes exist.
      const staged = this.git("diff", "--cached", "--name-only", "--", ...cleanFiles).trim();
      if (!staged) return;
      this.git("commit", "--only", "-qm", subject, "-m", trailers, "--", ...cleanFiles);
    } catch (error) {
      try {
        this.git("reset", "-q", "--", ...cleanFiles);
      } catch {
        // ignore
      }
      throw error;
    }
  }

  hasHead(): boolean {
    return Boolean(this.git("rev-parse", "--revs-only", "HEAD").trim());
  }

  history(designId: string, screenId?: string): Array<DesignRevision & { slug: string }> {
    if (!this.hasHead()) return [];
    const log = this.git(
      "log",
      "--format=%H%x00%cI%x00%s%x00%(trailers:key=Design-Id,valueonly,separator=)%x00%(trailers:key=Design-Dir,valueonly,separator=)%x00%(trailers:key=Screen-Id,valueonly,separator=)",
    );
    const out: Array<DesignRevision & { slug: string }> = [];
    for (const line of log.split("\n")) {
      if (!line) continue;
      const [sha, createdAt, message, dId, encodedDir, sId] = line.split("\0");
      if (dId !== designId || !sha || !createdAt || !message || !encodedDir) continue;
      if (screenId && sId !== screenId) continue;
      const slug = validateDesignSlug(decodeURIComponent(encodedDir));
      out.push({
        sha,
        createdAt,
        message,
        designId: dId,
        slug,
        ...(sId ? { screenId: sId } : {}),
      });
    }
    return out;
  }

  readFileAt(sha: string, relPath: string): string {
    return this.git("show", `${sha}:${relPath}`);
  }
}

class DesignsIndex {
  private readonly db: DatabaseSync;
  private readonly file: string;
  private comments: DesignComment[];

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "comments.json");
    const raw: LegacyDesignComment[] = fs.existsSync(this.file)
      ? JSON.parse(fs.readFileSync(this.file, "utf8"))
      : [];
    this.comments = raw.map(normalizeDesignComment);
    this.db = new DatabaseSync(path.join(dir, "designs.db"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS designs_index (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE,
        title TEXT,
        status TEXT,
        pinned INTEGER,
        thread_id TEXT,
        root_thread_id TEXT,
        wiki_paths_json TEXT,
        git_branch TEXT,
        rev TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS designs_fts USING fts5(title, slug, screens_text);
      CREATE TABLE IF NOT EXISTS design_comments (
        id TEXT PRIMARY KEY,
        design_id TEXT,
        screen_id TEXT,
        pin INTEGER,
        state TEXT,
        author TEXT,
        body TEXT,
        created_at TEXT,
        updated_at TEXT,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS design_comments_by_design ON design_comments(design_id, state);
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

  refresh(designs: Iterable<LoadedDesign>): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM designs_fts; DELETE FROM designs_index");
      const insert = this.db.prepare("INSERT INTO designs_index VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
      const search = this.db.prepare(
        "INSERT INTO designs_fts(rowid,title,slug,screens_text) VALUES (?,?,?,?)",
      );
      for (const d of designs) {
        const row = insert.run(
          d.id,
          d.slug,
          d.title,
          d.status,
          +d.pinned,
          d.threadId,
          d.rootThreadId,
          JSON.stringify(d.wikiPaths),
          d.gitBranch ?? null,
          d.rev,
          d.createdAt,
          d.updatedAt,
        );
        const screensText = [
          ...d.rounds.map((r) => r.title ?? ""),
          ...d.screens.flatMap((s) => [s.id, s.title, s.caption ?? ""]),
        ]
          .filter(Boolean)
          .join(" ");
        search.run(row.lastInsertRowid, d.title, d.slug, screensText);
      }
    });
  }

  list(filter: DesignFilter): string[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    for (const [column, value] of Object.entries({
      thread_id: filter.threadId,
      root_thread_id: filter.rootThreadId,
      status: filter.status,
      pinned: filter.pinned,
    })) {
      if (value === undefined) continue;
      conditions.push(`${column} = ?`);
      params.push(typeof value === "boolean" ? +value : value);
    }
    const terms = filter.query?.match(/[\p{L}\p{N}]+/gu);
    if (terms?.length) {
      conditions.push("rowid IN (SELECT rowid FROM designs_fts WHERE designs_fts MATCH ?)");
      params.push(terms.map((term) => '"' + term + '"*').join(" AND "));
    }
    const where = conditions.length ? " WHERE " + conditions.join(" AND ") : "";
    return this.db
      .prepare(
        "SELECT id FROM designs_index" + where + " ORDER BY updated_at DESC, id DESC LIMIT ?",
      )
      .all(...params, filter.limit ?? -1)
      .map((row) => String(row.id));
  }

  openCount(designId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM design_comments WHERE design_id=? AND state='open'")
      .get(designId);
    return Number(row!.n);
  }

  draftCount(designId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM design_comments WHERE design_id=? AND state='draft'")
      .get(designId);
    return Number(row!.n);
  }

  forDesign(designId: string): DesignComment[] {
    return this.comments.filter((c) => c.designId === designId);
  }

  nextPin(designId: string, screenId: string): number {
    let max = 0;
    for (const c of this.comments) {
      if (c.designId === designId && c.screenId === screenId && c.pin > max) {
        max = c.pin;
      }
    }
    return max + 1;
  }

  save(comment: DesignComment): void {
    const normalized = normalizeDesignComment(comment);
    const next = this.comments.filter((c) => c.id !== normalized.id);
    next.push(normalized);
    atomicWrite(this.file, JSON.stringify(next, null, 2) + "\n");
    this.comments = next;
    this.indexComments();
  }

  saveMany(updated: readonly DesignComment[]): void {
    if (updated.length === 0) return;
    const byId = new Map(updated.map((c) => [c.id, normalizeDesignComment(c)]));
    const next = this.comments.map((c) => byId.get(c.id) ?? c);
    for (const c of byId.values()) {
      if (!next.some((existing) => existing.id === c.id)) {
        next.push(c);
      }
    }
    atomicWrite(this.file, JSON.stringify(next, null, 2) + "\n");
    this.comments = next;
    this.indexComments();
  }

  getById(commentId: string): DesignComment | undefined {
    return this.comments.find((c) => c.id === commentId);
  }

  updateExisting(updated: readonly DesignComment[]): void {
    if (updated.length === 0) return;
    const byId = new Map(updated.map((c) => [c.id, normalizeDesignComment(c)]));
    let changed = false;
    const next = this.comments.map((c) => {
      const replacement = byId.get(c.id);
      if (!replacement) return c;
      changed = true;
      return replacement;
    });
    if (!changed) return;
    atomicWrite(this.file, JSON.stringify(next, null, 2) + "\n");
    this.comments = next;
    this.indexComments();
  }

  delete(designId: string, commentId: string): boolean {
    const next = this.comments.filter((c) => !(c.designId === designId && c.id === commentId));
    if (next.length === this.comments.length) return false;
    atomicWrite(this.file, JSON.stringify(next, null, 2) + "\n");
    this.comments = next;
    this.indexComments();
    return true;
  }

  private indexComments(): void {
    this.transaction(() => {
      this.db.exec("DELETE FROM design_comments");
      const insert = this.db.prepare("INSERT INTO design_comments VALUES (?,?,?,?,?,?,?,?,?,?)");
      for (const c of this.comments) {
        insert.run(
          c.id,
          c.designId,
          c.screenId,
          c.pin,
          c.state,
          c.author,
          c.body,
          c.createdAt,
          c.updatedAt,
          c.resolvedAt ?? null,
        );
      }
    });
  }
}

const queues = new Map<string, Promise<void>>();

export class DesignsStore {
  private readonly repo: DesignRepo;
  private readonly index: DesignsIndex;
  private designs = new Map<string, LoadedDesign>();
  private initialized = false;
  private thumbnails: DesignThumbnailService | undefined;

  constructor(
    dir: string,
    private readonly notify: (designId?: string) => void,
    thumbnails?: DesignThumbnailService,
  ) {
    this.repo = new DesignRepo(path.resolve(dir, "designs"));
    this.index = new DesignsIndex(path.join(dir, "ext/designs"));
    if (thumbnails) this.thumbnails = thumbnails;
  }

  setThumbnails(thumbnails: DesignThumbnailService | undefined): void {
    this.thumbnails = thumbnails;
  }

  getThumbnails(): DesignThumbnailService | undefined {
    return this.thumbnails;
  }

  close(): void {
    this.index.close();
  }

  private run<T>(action: () => T): Promise<T> {
    const key = this.repo.root;
    const result = (queues.get(key) ?? Promise.resolve()).then(() => {
      if (!this.initialized) this.scan();
      return action();
    });
    const done = () => {
      if (queues.get(key) === tail) queues.delete(key);
    };
    const tail = result.then(done, done);
    queues.set(key, tail);
    return result;
  }

  sync(): Promise<void> {
    return this.run(() => {
      this.scan();
    });
  }

  private scan(): void {
    this.repo.init();
    const next = new Map<string, LoadedDesign>();
    for (const entry of fs.readdirSync(this.repo.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.toLowerCase() === ".git") {
        continue;
      }
      let slug: string;
      try {
        slug = validateDesignSlug(entry.name);
      } catch {
        continue;
      }
      const metaPath = checkSafeChild(this.repo.root, slug, "design.json");
      if (!fs.existsSync(metaPath)) continue;
      try {
        const raw = fs.readFileSync(metaPath, "utf8");
        const parsed = JSON.parse(raw) as Partial<StoredDesignMeta>;
        if (!isDesignId(parsed.id) || typeof parsed.title !== "string") continue;
        const updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : now();
        const boardPath = checkSafeChild(this.repo.root, slug, "board.json");
        let boardRaw = "";
        let board = emptyBoard(updatedAt);
        if (fs.existsSync(boardPath)) {
          try {
            boardRaw = fs.readFileSync(boardPath, "utf8");
            board = parseBoardJson(boardRaw, updatedAt);
          } catch {
            boardRaw = "";
            board = emptyBoard(updatedAt);
          }
        }
        const design: LoadedDesign = {
          id: parsed.id!,
          slug,
          title: parsed.title,
          status: parsed.status === "archived" ? "archived" : "active",
          pinned: parsed.pinned === true,
          threadId: typeof parsed.threadId === "string" ? parsed.threadId : "main",
          rootThreadId: typeof parsed.rootThreadId === "string" ? parsed.rootThreadId : "main",
          wikiPaths: Array.isArray(parsed.wikiPaths)
            ? parsed.wikiPaths.filter((x): x is string => typeof x === "string")
            : [],
          ...(typeof parsed.gitBranch === "string" ? { gitBranch: parsed.gitBranch } : {}),
          rounds: Array.isArray(parsed.rounds) ? parsed.rounds : [],
          screens: Array.isArray(parsed.screens) ? parsed.screens : [],
          createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : now(),
          updatedAt,
          board,
          boardRaw,
          rev: computeDesignRev(raw, boardRaw),
        };
        next.set(design.id, design);
      } catch {
        // Ignore malformed design.json files during scan.
      }
    }
    this.designs = next;
    this.index.refresh(next.values());
    this.initialized = true;
  }

  private get(id: string): LoadedDesign {
    const design = this.designs.get(id);
    if (!design) throw new Error("Design not found: " + id);
    return design;
  }

  private summary(design: LoadedDesign): DesignSummary {
    const { board: _board, boardRaw: _boardRaw, ...rest } = design;
    const thumbMeta = this.thumbnails?.getMeta(design.id);
    return {
      ...rest,
      rounds: design.rounds.map((r) => ({ ...r })),
      screens: design.screens.map((s) => ({ ...s })),
      elementCount: design.board.elements.length,
      openCommentCount: this.index.openCount(design.id),
      draftCommentCount: this.index.draftCount(design.id),
      ...(thumbMeta
        ? {
            thumbnailUrl: buildThumbnailUrl(design.id, thumbMeta.thumbnailRev),
            thumbnailRev: thumbMeta.thumbnailRev,
            thumbnailScreenId: thumbMeta.screenId,
          }
        : {}),
    };
  }

  private scheduleCoverThumbnail(design: LoadedDesign, deletedScreenId?: string): void {
    if (!this.thumbnails) return;
    const cover = pickCoverScreen(design.screens);
    if (!cover) {
      this.thumbnails.remove(design.id);
      return;
    }
    if (deletedScreenId && this.thumbnails.getMeta(design.id)?.screenId === deletedScreenId) {
      this.thumbnails.remove(design.id);
    }
    this.thumbnails.schedule(design.id, {
      screenId: cover.id,
      htmlRev: cover.htmlRev,
      viewport: cover.viewport,
    });
  }

  private detail(design: LoadedDesign, includeDrafts = true): DesignDetail {
    return {
      ...this.summary(design),
      board: {
        ...design.board,
        elements: design.board.elements.map(cloneElement),
      },
      absolutePath: checkSafeChild(this.repo.root, design.slug, "design.json"),
      comments: this.index
        .forDesign(design.id)
        .filter((c) => c.state === "open" || (includeDrafts && c.state === "draft")),
    };
  }

  private ensureSafeRepoRoot(): void {
    for (const dir of [this.repo.root, path.join(this.repo.root, ".git")]) {
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error("Unsafe Designs directory");
      }
    }
  }

  private writeMeta(
    meta: StoredDesignMeta,
    actor: string,
    action: string,
    extraFiles: readonly string[] = [],
    screenId?: string,
    rollbackSnapshots: readonly FileSnapshot[] = [],
    nextBoardState?: { readonly board: DesignBoard; readonly raw: string },
  ): LoadedDesign {
    this.ensureSafeRepoRoot();
    const dir = checkSafeChild(this.repo.root, meta.slug);
    const dirExisted = fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true });
    const metaPath = checkSafeChild(this.repo.root, meta.slug, "design.json");
    const metaSnap = captureFileSnapshot(metaPath);
    const raw = JSON.stringify(meta, null, 2) + "\n";
    atomicWrite(metaPath, raw);
    const metaRel = `${meta.slug}/design.json`;
    try {
      this.repo.commit(meta, actor, action, [metaRel, ...extraFiles], screenId);
    } catch (error) {
      restoreFileSnapshots([...rollbackSnapshots, metaSnap]);
      if (!dirExisted) {
        try {
          fs.rmdirSync(dir);
        } catch {
          // ignore if non-empty
        }
      }
      throw error;
    }
    const prior = this.designs.get(meta.id);
    const board = nextBoardState?.board ?? prior?.board ?? emptyBoard(meta.updatedAt);
    const boardRaw = nextBoardState?.raw ?? prior?.boardRaw ?? "";
    const loaded: LoadedDesign = {
      ...meta,
      board,
      boardRaw,
      rev: computeDesignRev(raw, boardRaw),
    };
    this.designs.set(loaded.id, loaded);
    this.index.refresh(this.designs.values());
    this.notify(loaded.id);
    return loaded;
  }

  designsList(filter: DesignFilter = {}): Promise<DesignSummary[]> {
    return this.run(() => this.index.list(filter).map((id) => this.summary(this.get(id))));
  }

  designsRead(input: { id?: string; slug?: string }, includeDrafts = true): Promise<DesignDetail> {
    return this.run(() => {
      const design = input.id
        ? this.get(input.id)
        : input.slug
          ? [...this.designs.values()].find((d) => d.slug === input.slug)
          : undefined;
      if (!design) throw new Error("Design not found");
      return this.detail(design, includeDrafts);
    });
  }

  designsCreate(input: DesignCreate & DesignProvenance, actor: string): Promise<DesignDetail> {
    return this.run(() => {
      const title = input.title.trim();
      if (!title) throw new Error("Design title is required");
      let slug = validateDesignSlug(input.slug ? input.slug : slugifyTitle(title));
      const existingSlugs = new Set([...this.designs.values()].map((d) => d.slug));
      if (existingSlugs.has(slug)) {
        if (input.slug) throw new Error(`Design already exists with slug: ${slug}`);
        slug = validateDesignSlug(`${slug}-${generateUlid().slice(-6).toLowerCase()}`);
      }
      const stamp = now();
      const meta: StoredDesignMeta = {
        id: "dsn_" + generateUlid(),
        slug,
        title,
        status: "active",
        pinned: input.pinned ?? false,
        threadId: input.threadId,
        rootThreadId: input.rootThreadId,
        wikiPaths: [...input.wikiPaths],
        ...(input.gitBranch ? { gitBranch: input.gitBranch } : {}),
        rounds: [],
        screens: [],
        createdAt: stamp,
        updatedAt: stamp,
      };
      return this.detail(this.writeMeta(meta, actor, "create"));
    });
  }

  designsPin(input: { id: string; pinned: boolean }, actor: string): Promise<DesignDetail> {
    return this.run(() => {
      const existing = this.get(input.id);
      const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
      const saved = this.writeMeta(
        { ...rest, pinned: input.pinned, updatedAt: now() },
        actor,
        input.pinned ? "pin" : "unpin",
      );
      return this.detail(saved);
    });
  }

  designsArchive(input: { id: string; archived: boolean }, actor: string): Promise<DesignDetail> {
    return this.run(() => {
      const existing = this.get(input.id);
      const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
      const saved = this.writeMeta(
        { ...rest, status: input.archived ? "archived" : "active", updatedAt: now() },
        actor,
        input.archived ? "archive" : "unarchive",
      );
      return this.detail(saved);
    });
  }

  designsUpdateBoard(input: DesignBoardUpdate, actor: string): Promise<DesignDetail> {
    return this.run(() => {
      this.ensureSafeRepoRoot();
      const existing = this.get(input.designId);
      if (input.expectedRev !== undefined && input.expectedRev !== existing.rev) {
        throw new DesignConflictError(
          `Design ${existing.id} was modified concurrently`,
          existing.rev,
        );
      }

      const mode = input.mode ?? "replace";
      let nextElements: WhiteboardElement[];

      if (mode === "replace") {
        if (input.elements !== undefined && !Array.isArray(input.elements)) {
          throw new Error("elements must be an array");
        }
        nextElements = (input.elements ?? []).map((el) => validateWhiteboardElement(el));
      } else if (mode === "merge") {
        if (input.elements !== undefined && !Array.isArray(input.elements)) {
          throw new Error("elements must be an array");
        }
        const removeSet = new Set(
          Array.isArray(input.removeIds)
            ? input.removeIds.filter(
                (id): id is string => typeof id === "string" && id.trim().length > 0,
              )
            : [],
        );
        const merged = existing.board.elements
          .filter((el) => !removeSet.has(el.id))
          .map(cloneElement);
        const indexById = new Map<string, number>();
        for (let idx = 0; idx < merged.length; idx++) {
          indexById.set(merged[idx]!.id, idx);
        }
        for (const rawEl of input.elements ?? []) {
          const valid = validateWhiteboardElement(rawEl);
          const idx = indexById.get(valid.id);
          if (idx !== undefined) {
            merged[idx] = valid;
          } else {
            indexById.set(valid.id, merged.length);
            merged.push(valid);
          }
        }
        nextElements = merged;
      } else if (mode === "remove") {
        const ids: string[] = [];
        if (Array.isArray(input.removeIds)) {
          for (const rawId of input.removeIds) {
            if (typeof rawId !== "string" || !rawId.trim()) {
              throw new Error("removeIds must contain non-empty strings");
            }
            ids.push(rawId.trim());
          }
        } else if (Array.isArray(input.elements)) {
          for (const rawEl of input.elements) {
            if (
              rawEl &&
              typeof rawEl === "object" &&
              typeof (rawEl as { id?: unknown }).id === "string"
            ) {
              ids.push((rawEl as { id: string }).id.trim());
            }
          }
        }
        const removeSet = new Set(ids);
        nextElements = existing.board.elements
          .filter((el) => !removeSet.has(el.id))
          .map(cloneElement);
      } else {
        throw new Error(`Invalid board update mode: ${String(mode)}`);
      }

      if (nextElements.length > MAX_BOARD_ELEMENTS) {
        throw new Error(`Whiteboard element limit exceeded (${MAX_BOARD_ELEMENTS})`);
      }

      const stamp = now();
      const nextBoard: DesignBoard = {
        version: 1,
        updatedAt: stamp,
        updatedBy: actor,
        elements: nextElements,
      };
      const boardRaw = `${JSON.stringify(nextBoard, null, 2)}\n`;
      if (Buffer.byteLength(boardRaw, "utf8") > MAX_BOARD_JSON_BYTES) {
        throw new Error(
          `Whiteboard payload exceeds ${Math.round(MAX_BOARD_JSON_BYTES / (1024 * 1024))} MiB limit`,
        );
      }

      const dir = checkSafeChild(this.repo.root, existing.slug);
      fs.mkdirSync(dir, { recursive: true });
      const boardFile = checkSafeChild(this.repo.root, existing.slug, "board.json");
      const boardSnap = captureFileSnapshot(boardFile);
      atomicWrite(boardFile, boardRaw);

      const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
      const saved = this.writeMeta(
        { ...rest, updatedAt: stamp },
        actor,
        "update-board",
        [`${existing.slug}/board.json`],
        undefined,
        [boardSnap],
        { board: nextBoard, raw: boardRaw },
      );
      return this.detail(saved);
    });
  }

  designsWriteScreen(
    input: DesignWriteScreen,
    actor: string,
  ): Promise<{ design: DesignDetail; screen: DesignScreen }> {
    return this.run(() => {
      this.ensureSafeRepoRoot();
      const existing = this.get(input.designId);
      const screenId = validateScreenId(input.screenId);
      if (typeof input.html !== "string") throw new Error("Screen html is required");
      const htmlBytes = Buffer.byteLength(input.html, "utf8");
      if (htmlBytes > MAX_DESIGN_SCREEN_HTML_BYTES) {
        throw new Error(
          `Screen HTML exceeds ${Math.round(MAX_DESIGN_SCREEN_HTML_BYTES / (1024 * 1024))} MiB limit`,
        );
      }
      const prevScreen = existing.screens.find((s) => s.id === screenId);
      if (!prevScreen && existing.screens.length >= MAX_DESIGN_SCREENS) {
        throw new Error(`Design screen limit reached (${MAX_DESIGN_SCREENS})`);
      }
      const stamp = now();
      const htmlRev = sha256(input.html);
      const dir = checkSafeChild(this.repo.root, existing.slug);
      fs.mkdirSync(dir, { recursive: true });
      const htmlFile = checkSafeChild(this.repo.root, existing.slug, `${screenId}.html`);
      const htmlSnap = captureFileSnapshot(htmlFile);
      atomicWrite(htmlFile, input.html);

      const roundNum =
        input.round !== undefined && Number.isSafeInteger(input.round) && input.round >= 1
          ? input.round
          : (prevScreen?.round ?? 1);

      const rounds = existing.rounds.map((r) => ({ ...r }));
      const roundRec = rounds.find((r) => r.round === roundNum);
      if (!roundRec) {
        rounds.push({
          round: roundNum,
          ...(input.roundTitle ? { title: input.roundTitle } : {}),
          createdAt: stamp,
        });
        rounds.sort((a, b) => a.round - b.round);
      } else if (input.roundTitle !== undefined) {
        roundRec.title = input.roundTitle;
      }

      const screen: DesignScreen = {
        id: screenId,
        round: roundNum,
        title: input.title?.trim() || prevScreen?.title || screenId,
        ...(input.caption !== undefined
          ? { caption: input.caption }
          : prevScreen?.caption !== undefined
            ? { caption: prevScreen.caption }
            : {}),
        viewport: input.viewport
          ? defaultViewport(input.viewport)
          : (prevScreen?.viewport ?? defaultViewport()),
        htmlRev,
        version: (prevScreen?.version ?? 0) + 1,
        ...(input.position !== undefined
          ? { position: input.position }
          : prevScreen?.position !== undefined
            ? { position: prevScreen.position }
            : {}),
        ...(input.verve !== undefined
          ? { verve: input.verve }
          : prevScreen?.verve !== undefined
            ? { verve: prevScreen.verve }
            : {}),
        createdAt: prevScreen?.createdAt ?? stamp,
        updatedAt: stamp,
      };

      const screens = existing.screens.filter((s) => s.id !== screenId);
      screens.push(screen);

      const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
      const saved = this.writeMeta(
        { ...rest, rounds, screens, updatedAt: stamp },
        actor,
        prevScreen ? "update-screen" : "write-screen",
        [`${existing.slug}/${screenId}.html`],
        screenId,
        [htmlSnap],
      );
      this.scheduleCoverThumbnail(saved);
      return { design: this.detail(saved), screen };
    });
  }

  designsDeleteScreen(
    input: { designId: string; screenId: string },
    actor: string,
  ): Promise<DesignDetail> {
    return this.run(() => {
      this.ensureSafeRepoRoot();
      const existing = this.get(input.designId);
      const screenId = validateScreenId(input.screenId);
      if (!existing.screens.some((s) => s.id === screenId)) {
        throw new Error(`Screen not found: ${screenId}`);
      }
      const htmlFile = checkSafeChild(this.repo.root, existing.slug, `${screenId}.html`);
      const htmlSnap = captureFileSnapshot(htmlFile);
      if (fs.existsSync(htmlFile)) fs.rmSync(htmlFile, { force: true });
      const screens = existing.screens.filter((s) => s.id !== screenId);
      const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
      const saved = this.writeMeta(
        { ...rest, screens, updatedAt: now() },
        actor,
        "delete-screen",
        [`${existing.slug}/${screenId}.html`],
        screenId,
        [htmlSnap],
      );
      this.scheduleCoverThumbnail(saved, screenId);
      return this.detail(saved);
    });
  }

  designsMoveScreen(input: DesignMoveScreen, actor: string): Promise<DesignDetail> {
    return this.run(() => {
      const existing = this.get(input.designId);
      const screenId = validateScreenId(input.screenId);
      const screen = existing.screens.find((s) => s.id === screenId);
      if (!screen) throw new Error(`Screen not found: ${screenId}`);
      const stamp = now();
      const nextRound =
        input.round !== undefined && Number.isSafeInteger(input.round) && input.round >= 1
          ? input.round
          : screen.round;
      const rounds = existing.rounds.map((r) => ({ ...r }));
      if (!rounds.some((r) => r.round === nextRound)) {
        rounds.push({ round: nextRound, createdAt: stamp });
        rounds.sort((a, b) => a.round - b.round);
      }
      const screens = existing.screens.map((s) =>
        s.id === screenId
          ? {
              ...s,
              round: nextRound,
              ...(input.position !== undefined ? { position: input.position } : {}),
              updatedAt: stamp,
            }
          : s,
      );
      const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
      const saved = this.writeMeta(
        { ...rest, rounds, screens, updatedAt: stamp },
        actor,
        "move-screen",
        [],
        screenId,
      );
      return this.detail(saved);
    });
  }

  designsRevisions(input: { id: string; screenId?: string }): Promise<DesignRevision[]> {
    return this.run(() => {
      const design = this.get(input.id);
      const screenId = input.screenId ? validateScreenId(input.screenId) : undefined;
      return this.repo.history(design.id, screenId).map(({ slug: _slug, ...rev }) => rev);
    });
  }

  designsRestore(
    input: { id: string; sha: string; screenId?: string },
    actor: string,
  ): Promise<DesignDetail> {
    return this.run(() => {
      const existing = this.get(input.id);
      const history = this.repo.history(existing.id);
      const target = history.find((r) => r.sha === input.sha);
      if (!target) throw new Error("Unknown design revision");
      const stamp = now();

      if (input.screenId) {
        const screenId = validateScreenId(input.screenId);
        const html = this.repo.readFileAt(target.sha, `${target.slug}/${screenId}.html`);
        const htmlFile = checkSafeChild(this.repo.root, existing.slug, `${screenId}.html`);
        const htmlSnap = captureFileSnapshot(htmlFile);
        atomicWrite(htmlFile, html);
        const htmlRev = sha256(html);
        const prevScreen = existing.screens.find((s) => s.id === screenId);
        const restoredScreen: DesignScreen = prevScreen
          ? { ...prevScreen, htmlRev, version: prevScreen.version + 1, updatedAt: stamp }
          : {
              id: screenId,
              round: 1,
              title: screenId,
              viewport: defaultViewport(),
              htmlRev,
              version: 1,
              createdAt: stamp,
              updatedAt: stamp,
            };
        const screens = [...existing.screens.filter((s) => s.id !== screenId), restoredScreen];
        const { rev: _rev, board: _board, boardRaw: _boardRaw, ...rest } = existing;
        const saved = this.writeMeta(
          { ...rest, screens, updatedAt: stamp },
          actor,
          "restore-screen",
          [`${existing.slug}/${screenId}.html`],
          screenId,
          [htmlSnap],
        );
        this.scheduleCoverThumbnail(saved);
        return this.detail(saved);
      }

      const rawMeta = this.repo.readFileAt(target.sha, `${target.slug}/design.json`);
      const oldMeta = JSON.parse(rawMeta) as StoredDesignMeta;
      if (oldMeta.id !== existing.id) throw new Error("Revision belongs to another design");

      const touched: string[] = [];
      const snapshots: FileSnapshot[] = [];
      const oldScreenIds = new Set(oldMeta.screens.map((s) => s.id));
      for (const curScreen of existing.screens) {
        if (!oldScreenIds.has(curScreen.id)) {
          const p = checkSafeChild(this.repo.root, existing.slug, `${curScreen.id}.html`);
          snapshots.push(captureFileSnapshot(p));
          if (fs.existsSync(p)) fs.rmSync(p, { force: true });
          touched.push(`${existing.slug}/${curScreen.id}.html`);
        }
      }
      for (const s of oldMeta.screens) {
        const sid = validateScreenId(s.id);
        const html = this.repo.readFileAt(target.sha, `${target.slug}/${sid}.html`);
        const p = checkSafeChild(this.repo.root, existing.slug, `${sid}.html`);
        snapshots.push(captureFileSnapshot(p));
        atomicWrite(p, html);
        touched.push(`${existing.slug}/${sid}.html`);
      }

      const boardPath = checkSafeChild(this.repo.root, existing.slug, "board.json");
      let restoredBoardState: { board: DesignBoard; raw: string };
      try {
        const oldBoardRaw = this.repo.readFileAt(target.sha, `${target.slug}/board.json`);
        snapshots.push(captureFileSnapshot(boardPath));
        atomicWrite(boardPath, oldBoardRaw);
        touched.push(`${existing.slug}/board.json`);
        restoredBoardState = {
          board: parseBoardJson(oldBoardRaw, stamp),
          raw: oldBoardRaw,
        };
      } catch {
        if (fs.existsSync(boardPath)) {
          snapshots.push(captureFileSnapshot(boardPath));
          fs.rmSync(boardPath, { force: true });
          touched.push(`${existing.slug}/board.json`);
        }
        restoredBoardState = { board: emptyBoard(stamp), raw: "" };
      }

      const saved = this.writeMeta(
        {
          ...oldMeta,
          slug: existing.slug,
          updatedAt: stamp,
        },
        actor,
        "restore",
        touched,
        undefined,
        snapshots,
        restoredBoardState,
      );
      this.scheduleCoverThumbnail(saved);
      return this.detail(saved);
    });
  }

  readScreenMetaAndHtml(
    designId: string,
    screenId: string,
    opts?: { readonly rev?: string; readonly version?: number },
  ): Promise<{
    designId: string;
    screenId: string;
    rev?: string;
    htmlRev: string;
    version: number;
    rawHtml: string;
  }> {
    return this.run(() => {
      this.ensureSafeRepoRoot();
      const design = this.get(designId);
      const validScreenId = validateScreenId(screenId);

      if (opts?.rev) {
        const target = this.repo.history(design.id).find((r) => r.sha === opts.rev);
        if (!target) throw new Error("Unknown design revision");
        const rawHtml = this.repo.readFileAt(target.sha, `${target.slug}/${validScreenId}.html`);
        let version = 1;
        try {
          const metaRaw = this.repo.readFileAt(target.sha, `${target.slug}/design.json`);
          const parsedMeta = JSON.parse(metaRaw) as Partial<StoredDesignMeta>;
          const matched = parsedMeta.screens?.find((s) => s.id === validScreenId);
          if (matched && typeof matched.version === "number") version = matched.version;
        } catch {
          // ignore
        }
        return {
          designId: design.id,
          screenId: validScreenId,
          rev: target.sha,
          htmlRev: sha256(rawHtml),
          version,
          rawHtml,
        };
      }

      const currentScreen = design.screens.find((s) => s.id === validScreenId);
      if (opts?.version !== undefined) {
        if (!Number.isSafeInteger(opts.version) || opts.version < 1) {
          throw new Error(`Invalid screen version: ${String(opts.version)}`);
        }
        if (currentScreen && currentScreen.version === opts.version) {
          const htmlPath = checkSafeChild(this.repo.root, design.slug, `${validScreenId}.html`);
          if (!fs.existsSync(htmlPath)) throw new Error(`Screen file missing: ${validScreenId}`);
          const rawHtml = fs.readFileSync(htmlPath, "utf8");
          return {
            designId: design.id,
            screenId: validScreenId,
            htmlRev: sha256(rawHtml),
            version: currentScreen.version,
            rawHtml,
          };
        }
        const history = this.repo.history(design.id);
        for (const entry of history) {
          try {
            const metaRaw = this.repo.readFileAt(entry.sha, `${entry.slug}/design.json`);
            const parsedMeta = JSON.parse(metaRaw) as Partial<StoredDesignMeta>;
            const matched = parsedMeta.screens?.find(
              (s) => s.id === validScreenId && s.version === opts.version,
            );
            if (matched) {
              const rawHtml = this.repo.readFileAt(
                entry.sha,
                `${entry.slug}/${validScreenId}.html`,
              );
              return {
                designId: design.id,
                screenId: validScreenId,
                rev: entry.sha,
                htmlRev: sha256(rawHtml),
                version: matched.version,
                rawHtml,
              };
            }
          } catch {
            // continue searching older commits
          }
        }
        throw new Error(`Design screen version not found: ${opts.version}`);
      }

      if (!currentScreen) {
        throw new Error(`Screen not found: ${validScreenId}`);
      }
      const htmlPath = checkSafeChild(this.repo.root, design.slug, `${validScreenId}.html`);
      if (!fs.existsSync(htmlPath)) throw new Error(`Screen file missing: ${validScreenId}`);
      const rawHtml = fs.readFileSync(htmlPath, "utf8");
      return {
        designId: design.id,
        screenId: validScreenId,
        htmlRev: sha256(rawHtml),
        version: currentScreen.version,
        rawHtml,
      };
    });
  }

  async readScreenHtml(
    designId: string,
    screenId: string,
    revOrOpts?: string | { readonly rev?: string; readonly version?: number },
  ): Promise<string> {
    const opts = typeof revOrOpts === "string" ? { rev: revOrOpts } : revOrOpts;
    const result = await this.readScreenMetaAndHtml(designId, screenId, opts);
    return result.rawHtml;
  }

  designsComments(input: {
    designId: string;
    screenId?: string;
    state?: CommentState;
    status?: CommentState;
  }): Promise<DesignComment[]> {
    return this.run(() => {
      this.get(input.designId);
      const filterState = input.state ?? input.status;
      return this.index
        .forDesign(input.designId)
        .filter(
          (c) =>
            (!input.screenId || c.screenId === input.screenId) &&
            (!filterState || c.state === filterState),
        );
    });
  }

  designsCommentAdd(input: DesignCommentAdd, author: string): Promise<DesignComment> {
    return this.run(() => {
      const body = input.body.trim();
      if (!body) throw new Error("Empty comment");
      const design = this.get(input.designId);
      const screenId = validateScreenId(input.screenId);
      const screen = design.screens.find((s) => s.id === screenId);
      if (!screen) throw new Error(`Screen not found: ${screenId}`);
      const stamp = now();
      const state: "draft" | "open" = input.state ?? "open";
      const comment: DesignComment = {
        ...input,
        body,
        screenId,
        id: "dc_" + generateUlid(),
        pin: this.index.nextPin(design.id, screenId),
        author,
        state,
        status: state,
        createdRev: screen.htmlRev,
        ...(state === "open" ? { sentAt: stamp } : {}),
        replies: [],
        createdAt: stamp,
        updatedAt: stamp,
      };
      this.index.save(comment);
      this.notify(design.id);
      return comment;
    });
  }

  designsCommentUpdate(input: DesignCommentUpdate, _actor: string): Promise<DesignComment> {
    return this.run(() => {
      this.get(input.designId);
      const existing = this.index.forDesign(input.designId).find((c) => c.id === input.commentId);
      if (!existing) throw new Error("Comment not found");
      if (input.body !== undefined && !input.body.trim()) throw new Error("Empty comment");
      const stamp = now();
      const nextState = input.state ?? existing.state;
      const next: DesignComment = {
        ...existing,
        ...(input.body !== undefined ? { body: input.body.trim() } : {}),
        ...(input.selector !== undefined ? { selector: input.selector } : {}),
        ...(input.elementRole !== undefined ? { elementRole: input.elementRole } : {}),
        ...(input.elementName !== undefined ? { elementName: input.elementName } : {}),
        ...(input.elementText !== undefined ? { elementText: input.elementText } : {}),
        ...(input.elementHtml !== undefined ? { elementHtml: input.elementHtml } : {}),
        ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(input.marks !== undefined ? { marks: input.marks } : {}),
        ...(input.cropBlob !== undefined ? { cropBlob: input.cropBlob } : {}),
        state: nextState,
        status: nextState,
        ...(nextState === "open" && !existing.sentAt ? { sentAt: stamp } : {}),
        ...(nextState === "resolved" ? { resolvedAt: existing.resolvedAt ?? stamp } : {}),
        updatedAt: stamp,
      };
      if (nextState !== "resolved") {
        delete next.resolvedAt;
      }
      this.index.save(next);
      this.notify(input.designId);
      return next;
    });
  }

  designsCommentReply(
    input: { designId: string; commentId: string; body: string },
    author: string,
  ): Promise<DesignComment> {
    return this.run(() => {
      const body = input.body.trim();
      if (!body) throw new Error("Empty reply");
      this.get(input.designId);
      const existing = this.index.forDesign(input.designId).find((c) => c.id === input.commentId);
      if (!existing) throw new Error("Comment not found");
      const stamp = now();
      const reply = {
        id: "dcr_" + generateUlid(),
        author,
        body,
        createdAt: stamp,
        ...(author !== "human" || existing.state === "open" ? { sentAt: stamp } : {}),
      };
      const updated: DesignComment = {
        ...existing,
        replies: [...existing.replies, reply],
        updatedAt: stamp,
      };
      this.index.save(updated);
      this.notify(input.designId);
      return updated;
    });
  }

  designsCommentResolve(
    input: { designId: string; commentId: string; resolutionNote?: string },
    _actor: string,
  ): Promise<DesignComment> {
    return this.run(() => {
      this.get(input.designId);
      const existing = this.index.forDesign(input.designId).find((c) => c.id === input.commentId);
      if (!existing) throw new Error("Comment not found");
      const stamp = now();
      const updated: DesignComment = {
        ...existing,
        state: "resolved",
        status: "resolved",
        ...(input.resolutionNote ? { resolutionNote: input.resolutionNote } : {}),
        updatedAt: stamp,
        resolvedAt: stamp,
      };
      this.index.save(updated);
      this.notify(input.designId);
      return updated;
    });
  }

  designsCommentDelete(input: {
    designId: string;
    commentId: string;
  }): Promise<{ deleted: true; commentId: string }> {
    return this.run(() => {
      this.get(input.designId);
      const removed = this.index.delete(input.designId, input.commentId);
      if (!removed) throw new Error("Comment not found");
      this.notify(input.designId);
      return { deleted: true as const, commentId: input.commentId };
    });
  }

  designsMarkCommentsSent(input: {
    designId: string;
    commentIds: readonly string[];
    reviewBatchId: string;
    sentAt: string;
  }): Promise<{
    design: DesignDetail;
    comments: DesignComment[];
    rollbacks: DesignCommentSendRollback[];
  }> {
    return this.run(() => {
      const design = this.get(input.designId);
      const existing = this.index.forDesign(input.designId);
      const byId = new Map(existing.map((c) => [c.id, c]));
      const rollbacks: DesignCommentSendRollback[] = [];
      const updated: DesignComment[] = [];
      for (const cid of input.commentIds) {
        const c = byId.get(cid);
        if (!c) throw new Error(`Comment not found on design ${input.designId}: ${cid}`);
        if (c.state === "resolved") continue;
        rollbacks.push({
          commentId: c.id,
          previousState: c.state,
          hadSentAt: c.sentAt !== undefined,
          ...(c.sentAt !== undefined ? { previousSentAt: c.sentAt } : {}),
          ...(c.reviewBatchId !== undefined ? { previousReviewBatchId: c.reviewBatchId } : {}),
          unsentReplyIds: c.replies.filter((r) => !r.sentAt).map((r) => r.id),
        });
        updated.push({
          ...c,
          state: "open",
          status: "open",
          sentAt: c.sentAt ?? input.sentAt,
          reviewBatchId: input.reviewBatchId,
          updatedAt: input.sentAt,
          replies: c.replies.map((r) => (r.sentAt ? r : { ...r, sentAt: input.sentAt })),
        });
      }
      if (updated.length > 0) {
        this.index.updateExisting(updated);
        this.notify(design.id);
      }
      return { design: this.detail(design), comments: updated, rollbacks };
    });
  }

  /**
   * Surgically reverts only the send-transition fields for comments that still
   * belong to `reviewBatchId` and were not concurrently resolved or deleted.
   */
  designsRevertCommentsBatch(
    reviewBatchId: string,
    rollbacks: readonly DesignCommentSendRollback[],
  ): Promise<void> {
    return this.run(() => {
      if (rollbacks.length === 0) return;
      const stamp = now();
      const toUpdate: DesignComment[] = [];
      for (const rb of rollbacks) {
        const current = this.index.getById(rb.commentId);
        // Never resurrect deleted comments, override resolved state, or clobber a newer batch.
        if (!current) continue;
        if (current.state === "resolved") continue;
        if (current.reviewBatchId !== reviewBatchId) continue;
        const unsentReplySet = new Set(rb.unsentReplyIds);
        const reverted: DesignComment = {
          ...current,
          state: rb.previousState,
          status: rb.previousState,
          updatedAt: stamp,
          replies: current.replies.map((r) => {
            if (!unsentReplySet.has(r.id)) return r;
            const { sentAt: _removed, ...restReply } = r;
            return restReply;
          }),
        };
        if (rb.hadSentAt && rb.previousSentAt !== undefined) {
          reverted.sentAt = rb.previousSentAt;
        } else {
          delete reverted.sentAt;
        }
        if (rb.previousReviewBatchId !== undefined) {
          reverted.reviewBatchId = rb.previousReviewBatchId;
        } else {
          delete reverted.reviewBatchId;
        }
        toUpdate.push(reverted);
      }
      if (toUpdate.length > 0) {
        this.index.updateExisting(toUpdate);
        this.notify();
      }
    });
  }
}

export function injectDesignScreenScript(
  html: string,
  meta: {
    designId: string;
    screenId: string;
    session?: string;
    targetOrigin?: string;
    nonce?: string;
    cspMeta?: string;
  },
): string {
  const safeMeta = JSON.stringify({
    designId: meta.designId,
    screenId: meta.screenId,
    ...(meta.session ? { session: meta.session } : {}),
    ...(meta.targetOrigin ? { targetOrigin: meta.targetOrigin } : {}),
  }).replace(/</g, "\\u003c");
  const nonceAttr = meta.nonce ? ` nonce="${meta.nonce.replace(/[^A-Za-z0-9+/_=-]/g, "")}"` : "";
  const script = `<script data-fk-design="bridge"${nonceAttr}>(function(){
var META=${safeMeta};
var mode="browse";
var tracked=[];
var hoverBox=null;
var dragBox=null;
var dragStart=null;
var port=null;
var rafId=0;
function post(type,data){
  var msg=Object.assign({ns:"fkDesign",designId:META.designId,screenId:META.screenId,type:type},META.session?{session:META.session}:{},data||{});
  try{
    if(port){port.postMessage(msg);return;}
    var target=(typeof META.targetOrigin==="string"&&META.targetOrigin.length>0)?META.targetOrigin:"*";
    window.parent.postMessage(msg,target);
  }catch(e){}
}
function selectorFor(el){
  if(!el||el.nodeType!==1)return "";
  if(el.id)return "#"+CSS.escape(el.id);
  var tid=el.getAttribute&&el.getAttribute("data-testid");
  if(tid)return '[data-testid="'+tid.replace(/"/g,'\\"')+'"]';
  var parts=[];var cur=el;
  while(cur&&cur.nodeType===1&&parts.length<5){
    var tag=cur.tagName.toLowerCase();
    if(cur.id){parts.unshift("#"+CSS.escape(cur.id));break;}
    var idx=1,sib=cur.previousElementSibling;
    while(sib){if(sib.tagName===cur.tagName)idx++;sib=sib.previousElementSibling;}
    parts.unshift(tag+(idx>1?":nth-of-type("+idx+")":""));
    cur=cur.parentElement;
  }
  return parts.join(" > ");
}
function describeEl(el){
  if(!el||el.nodeType!==1)return null;
  var r=el.getBoundingClientRect();
  var role=el.getAttribute("role")||el.tagName.toLowerCase();
  var name=el.getAttribute("aria-label")||el.getAttribute("alt")||el.getAttribute("title")||"";
  var text=(el.innerText||el.textContent||"").replace(/\\s+/g," ").trim().slice(0,160);
  if(!name)name=text.slice(0,80);
  var html=(el.outerHTML||"").slice(0,400);
  return {selector:selectorFor(el),role:role,name:name,text:text,html:html,rect:{x:r.left,y:r.top,width:r.width,height:r.height}};
}
function ensureBox(id,dashed){
  var el=document.getElementById(id);
  if(!el){
    el=document.createElement("div");
    el.id=id;
    el.style.cssText="position:fixed;pointer-events:none;z-index:2147483646;box-sizing:border-box;border:"+(dashed?"2px dashed #e11d48":"2px solid #2563eb")+";background:"+(dashed?"rgba(225,29,72,0.12)":"rgba(37,99,235,0.08)")+";border-radius:3px;display:none;";
    document.documentElement.appendChild(el);
  }
  return el;
}
function hideBoxes(){if(hoverBox)hoverBox.style.display="none";if(dragBox)dragBox.style.display="none";}
function resetDrag(){dragStart=null;hideBoxes();}
function reportRects(){
  rafId=0;
  var rects={};
  for(var i=0;i<tracked.length;i++){
    var item=tracked[i];
    try{var el=document.querySelector(item.selector);if(el){var r=el.getBoundingClientRect();rects[item.id]={x:r.left,y:r.top,width:r.width,height:r.height};}}catch(e){}
  }
  post("rects",{rects:rects,scrollX:window.scrollX,scrollY:window.scrollY,width:window.innerWidth,height:window.innerHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight});
}
function scheduleReportRects(){
  if(rafId)return;
  rafId=window.requestAnimationFrame?window.requestAnimationFrame(reportRects):window.setTimeout(reportRects,16);
}
function handleCommand(d){
  if(!d||typeof d!=="object"||d.ns!=="fkDesign")return;
  if(META.session&&d.session!==META.session)return;
  if(d.type==="setMode"){mode=d.mode==="comment"?"comment":"browse";if(mode!=="comment")resetDrag();}
  else if(d.type==="locate"&&Array.isArray(d.selectors)){
    var next=[];
    var max=Math.min(d.selectors.length,500);
    for(var i=0;i<max;i++){
      var item=d.selectors[i];
      if(item&&typeof item.id==="string"&&typeof item.selector==="string"&&item.selector.length<=512){
        next.push({id:item.id,selector:item.selector});
      }
    }
    tracked=next;
    reportRects();
  }
}
window.addEventListener("message",function(ev){
  if(ev.source!==window.parent)return;
  if(META.targetOrigin&&META.targetOrigin!=="*"&&ev.origin!==META.targetOrigin)return;
  var d=ev&&ev.data;if(!d||typeof d!=="object"||d.ns!=="fkDesign")return;
  if(META.session&&d.session!==META.session)return;
  if(d.type==="init"&&ev.ports&&ev.ports[0]){
    port=ev.ports[0];
    port.onmessage=function(pe){handleCommand(pe&&pe.data);};
    post("ready",{width:window.innerWidth,height:window.innerHeight,channelBound:true});
    reportRects();
    return;
  }
  handleCommand(d);
});
document.addEventListener("mousemove",function(ev){
  if(mode!=="comment")return;
  if(dragStart){
    dragBox=ensureBox("__fk_design_drag",true);
    var x1=Math.min(dragStart.x,ev.clientX),y1=Math.min(dragStart.y,ev.clientY);
    dragBox.style.display="block";dragBox.style.left=x1+"px";dragBox.style.top=y1+"px";
    dragBox.style.width=Math.abs(ev.clientX-dragStart.x)+"px";dragBox.style.height=Math.abs(ev.clientY-dragStart.y)+"px";
    return;
  }
  var t=document.elementFromPoint(ev.clientX,ev.clientY);
  if(!t||t.id==="__fk_design_hover"||t.id==="__fk_design_drag")return;
  var r=t.getBoundingClientRect();
  hoverBox=ensureBox("__fk_design_hover",false);
  hoverBox.style.display="block";hoverBox.style.left=r.left+"px";hoverBox.style.top=r.top+"px";
  hoverBox.style.width=r.width+"px";hoverBox.style.height=r.height+"px";
},true);
document.addEventListener("mousedown",function(ev){
  if(mode!=="comment"||ev.button!==0)return;
  ev.preventDefault();ev.stopPropagation();
  dragStart={x:ev.clientX,y:ev.clientY,target:ev.target};
},true);
document.addEventListener("mouseup",function(ev){
  if(!dragStart)return;
  ev.preventDefault();ev.stopPropagation();
  var s=dragStart;resetDrag();
  var w=window.innerWidth||1,h=window.innerHeight||1;
  var dx=Math.abs(ev.clientX-s.x),dy=Math.abs(ev.clientY-s.y);
  var el=describeEl(s.target);
  if(dx>=6||dy>=6){
    var x1=Math.min(s.x,ev.clientX)/w,y1=Math.min(s.y,ev.clientY)/h;
    var x2=Math.max(s.x,ev.clientX)/w,y2=Math.max(s.y,ev.clientY)/h;
    post("region",{region:{x1:x1,y1:y1,x2:x2,y2:y2},width:w,height:h,scrollX:window.scrollX,scrollY:window.scrollY,element:el});
  }else{
    var r=s.target&&s.target.getBoundingClientRect?s.target.getBoundingClientRect():null;
    var ex=r&&r.width>0?(ev.clientX-r.left)/r.width:0.5;
    var ey=r&&r.height>0?(ev.clientY-r.top)/r.height:0.5;
    post("pick",{anchor:{x:ev.clientX/w,y:ev.clientY/h,elementX:ex,elementY:ey},width:w,height:h,scrollX:window.scrollX,scrollY:window.scrollY,element:el});
  }
},true);
document.addEventListener("contextmenu",function(ev){
  ev.preventDefault();
  var w=window.innerWidth||1,h=window.innerHeight||1;
  var r=ev.target&&ev.target.getBoundingClientRect?ev.target.getBoundingClientRect():null;
  var ex=r&&r.width>0?(ev.clientX-r.left)/r.width:0.5;
  var ey=r&&r.height>0?(ev.clientY-r.top)/r.height:0.5;
  post("pick",{anchor:{x:ev.clientX/w,y:ev.clientY/h,elementX:ex,elementY:ey},width:w,height:h,scrollX:window.scrollX,scrollY:window.scrollY,element:describeEl(ev.target)});
},true);
function isEditable(t){return t&&(t.tagName==="INPUT"||t.tagName==="TEXTAREA"||t.isContentEditable);}
window.addEventListener("keydown",function(ev){
  if(ev.key==="Escape"&&dragStart){resetDrag();}
  if(isEditable(ev.target))return;
  if(ev.code==="Space"||ev.key==="c"||ev.key==="C"||ev.key==="Escape"){
    if(ev.code==="Space")ev.preventDefault();
    post("key",{phase:"down",code:ev.code,key:ev.key});
  }
},true);
window.addEventListener("keyup",function(ev){
  if(ev.code==="Space"){post("key",{phase:"up",code:ev.code,key:ev.key});}
},true);
window.addEventListener("blur",resetDrag);
window.addEventListener("wheel",function(ev){
  var atTop=window.scrollY<=0&&ev.deltaY<0;
  var atBottom=window.scrollY+window.innerHeight>=document.documentElement.scrollHeight-1&&ev.deltaY>0;
  if(ev.ctrlKey||ev.metaKey||atTop||atBottom){
    ev.preventDefault();
    post("wheel",{deltaX:ev.deltaX,deltaY:ev.deltaY,ctrlKey:ev.ctrlKey,metaKey:ev.metaKey,clientX:ev.clientX,clientY:ev.clientY});
  }
},{passive:false});
window.addEventListener("scroll",scheduleReportRects,{passive:true});
window.addEventListener("resize",scheduleReportRects,{passive:true});
window.addEventListener("load",function(){post("ready",{width:window.innerWidth,height:window.innerHeight});reportRects();});
if(document.readyState==="complete"){post("ready",{width:window.innerWidth,height:window.innerHeight});reportRects();}
})();</script>`;

  let out = html;
  if (meta.cspMeta) {
    const escapedCsp = meta.cspMeta.replace(/"/g, "&quot;");
    const metaTag = `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`;
    // Inject strictly BEFORE any authored markup so elements placed before <head>
    // can never execute or load resources prior to CSP enforcement.
    const leadingHead =
      /^(\s*(?:<!doctype\s+[^>]*>\s*)?(?:<html(?:\s[^>]*)?>\s*)?<head(?:\s[^>]*)?>)/i;
    const leadingHtml = /^(\s*(?:<!doctype\s+[^>]*>\s*)?<html(?:\s[^>]*)?>)/i;
    const leadingDoctype = /^(\s*<!doctype\s+[^>]*>\s*)/i;
    if (leadingHead.test(out)) {
      out = out.replace(leadingHead, `$1${metaTag}`);
    } else if (leadingHtml.test(out)) {
      out = out.replace(leadingHtml, `$1<head>${metaTag}</head>`);
    } else if (leadingDoctype.test(out)) {
      out = out.replace(leadingDoctype, `$1<head>${metaTag}</head>`);
    } else {
      out = `${metaTag}\n${out}`;
    }
  }

  if (/<\/body>/i.test(out)) {
    return out.replace(/<\/body>/i, `${script}</body>`);
  }
  if (/<\/html>/i.test(out)) {
    return out.replace(/<\/html>/i, `${script}</html>`);
  }
  return `${out}\n${script}`;
}
