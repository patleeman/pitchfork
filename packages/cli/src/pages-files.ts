import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { getSystemErrorName } from "node:util";
import {
  generateUlid,
  isPageId,
  PAGE_KINDS,
  type PageRevision,
  type PageSummary,
} from "@pitchfork/core";
import koffi from "koffi";
import { parse, parseDocument, stringify } from "yaml";

export type Page = Omit<
  PageSummary,
  "openCommentCount" | "draftCommentCount" | "bodyPreview" | "rev"
> & {
  body: string;
  frontmatter?: string | undefined;
};
export type Document = Page & { rev: string };
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function validatePath(rel: string): void {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control bytes in page paths.
  const invalidCharacters = /[\\:\x00-\x1f\x7f-\x9f]/.test(rel);
  if (
    !rel.endsWith(".md") ||
    invalidCharacters ||
    rel.split("/").some((part) => !part || part === "." || part === ".." || /^\.git$/i.test(part))
  ) {
    throw new Error("Invalid page path");
  }
}

export function checkedPath(root: string, rel: string): string {
  validatePath(rel);
  let file = root;
  for (const part of rel.split("/")) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory() && (!stat.isFile() || stat.nlink > 1))
      throw new Error("Unsafe page file or symlink");
  }
  return file;
}

// Node's fs API does not expose descriptor-relative operations. Bind libc
// directly so each lookup consumes one validated component on Linux and macOS.
const libc = koffi.load(null);
const openat = libc.func("int openat(int, const char *, int, ...)");
const mkdirat = libc.func("int mkdirat(int, const char *, unsigned int)");
const renameat = libc.func("int renameat(int, const char *, int, const char *)");
const unlinkat = libc.func("int unlinkat(int, const char *, int)");
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
const directoryFlags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;

function check(result: number, operation: string): number {
  if (result < 0) throw new Error(`Pages ${operation}: ${getSystemErrorName(-koffi.errno())}`);
  return result;
}

function openDirectory(parent: number, name: string, create: boolean): number {
  let fd = openat(parent, name, directoryFlags);
  if (fd < 0 && create && koffi.errno() === constants.errno.ENOENT) {
    const result = mkdirat(parent, name, 0o777);
    if (result < 0 && koffi.errno() !== constants.errno.EEXIST) check(result, "mkdirat");
    fd = openat(parent, name, directoryFlags);
  }
  return check(fd, "openat directory");
}

export interface PageFile {
  read(): string;
  write(raw: string): void;
  remove(): void;
}

// Keep the directory pinned for the entire edit, including rollback.
export function withPageFile<T>(
  root: string,
  rel: string,
  action: (file: PageFile) => T,
  create = true,
): T {
  validatePath(rel);
  const parts = rel.split("/");
  const leaf = parts.pop()!;
  let dir = fs.openSync(root, directoryFlags);
  try {
    for (const part of parts) {
      const next = openDirectory(dir, part, create);
      fs.closeSync(dir);
      dir = next;
    }

    function inspect(read: boolean): string {
      const fd = openat(dir, leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      if (fd < 0 && !read && koffi.errno() === constants.errno.ENOENT) return "";
      check(fd, "openat page");
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("Unsafe page file");
        return read ? fs.readFileSync(fd, "utf8") : "";
      } finally {
        fs.closeSync(fd);
      }
    }

    return action({
      read: () => inspect(true),
      write(raw) {
        inspect(false);
        const temp = "." + randomUUID();
        const fd = check(
          openat(dir, temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, "int", 0o666),
          "create temporary page",
        );
        try {
          try {
            fs.writeFileSync(fd, raw);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          check(renameat(dir, temp, dir, leaf), "renameat");
        } catch (error) {
          unlinkat(dir, temp, 0);
          throw error;
        }
      },
      remove() {
        inspect(false);
        check(unlinkat(dir, leaf, 0), "unlinkat");
      },
    });
  } finally {
    fs.closeSync(dir);
    dir = -1;
  }
}

export function atomicWrite(file: string, raw: string | Buffer): void {
  const temp = path.join(path.dirname(file), "." + randomUUID());
  try {
    fs.writeFileSync(temp, raw, { flag: "wx", flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function encode(p: Page): string {
  if (
    !p.title.trim() ||
    !PAGE_KINDS.includes(p.kind) ||
    typeof p.pinned !== "boolean" ||
    typeof p.body !== "string"
  )
    throw new Error("Invalid page metadata or body");
  const fields = {
    id: p.id,
    title: p.title,
    kind: p.kind,
    status: p.status,
    pinned: p.pinned,
    thread_id: p.threadId,
    root_thread_id: p.rootThreadId,
    wiki_paths: p.wikiPaths,
    git_branch: p.gitBranch,
    created_at: p.createdAt,
    updated_at: p.updatedAt,
  };
  if (p.frontmatter !== undefined) {
    // Update managed fields in the YAML tree so annotations and custom keys survive.
    const doc = parseDocument(p.frontmatter);
    for (const key of ["title", "kind", "status", "pinned", "updated_at"] as const) {
      const value = fields[key];
      if (doc.get(key) !== value) doc.set(key, value);
    }
    return "---\n" + doc.toString({ lineWidth: 0 }) + "---\n" + p.body;
  }
  const yaml = stringify(fields, { lineWidth: 0 });
  return "---\n" + yaml + "---\n" + p.body;
}

export function decode(relPath: string, raw: string): Document {
  const match = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(raw);
  if (/^---(?:\r?\n|$)/.test(raw) && match?.index !== 0) throw new Error("Incomplete frontmatter");
  const meta = match?.index === 0 ? parse(match[1]!, { maxAliasCount: 0 }) : undefined;
  const valid = isPageId(meta?.id);
  const now = new Date().toISOString();
  const value = (key: string, fallback: string) =>
    valid && typeof meta[key] === "string" && meta[key].trim() ? String(meta[key]) : fallback;
  return {
    id: valid ? meta.id : "pg_" + generateUlid(),
    relPath,
    rev: digest(raw),
    title: value("title", path.basename(relPath, ".md")),
    kind: valid && PAGE_KINDS.includes(meta.kind) ? meta.kind : "note",
    status: valid && meta.status === "archived" ? "archived" : "active",
    pinned: valid && meta.pinned === true,
    threadId: value("thread_id", "main"),
    rootThreadId: value("root_thread_id", "main"),
    wikiPaths:
      valid && Array.isArray(meta.wiki_paths)
        ? meta.wiki_paths.filter((s: unknown) => typeof s === "string")
        : [],
    ...(value("git_branch", "") ? { gitBranch: String(meta.git_branch) } : {}),
    createdAt: value("created_at", now),
    updatedAt: value("updated_at", now),
    ...(valid ? { frontmatter: match![1]! } : {}),
    body: valid ? raw.slice(match![0].length) : raw,
  };
}

type Revision = PageRevision & { relPath: string };

export class PageRepo {
  constructor(readonly root: string) {}

  private git(...args: string[]): string {
    // Never inherit the caller's worktree, index, hooks or signing configuration.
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
        "user.email=pages@localhost",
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
      if (stat && !stat.isDirectory()) throw new Error("Unsafe Pages directory");
    }
    fs.mkdirSync(this.root, { recursive: true });
    if (!fs.existsSync(path.join(this.root, ".git"))) this.git("init", "-q");
    if (this.git("rev-parse", "--show-toplevel").trim() !== fs.realpathSync(this.root))
      throw new Error("Unexpected Pages worktree");
  }

  tracked(): Set<string> {
    if (!this.git("rev-parse", "--revs-only", "HEAD").trim()) return new Set();
    return new Set(this.git("ls-tree", "-r", "--name-only", "-z", "HEAD").split("\0"));
  }

  hasPageMetadataAtHead(rel: string): boolean {
    validatePath(rel);
    const raw = this.git("show", "HEAD:" + rel);
    try {
      return decode(rel, raw).body !== raw;
    } catch {
      // Leave an incomplete tracked header alone until the editor repairs it.
      return true;
    }
  }

  dirty(): string[] {
    return this.git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all")
      .split("\0")
      .map((entry) => entry.slice(3))
      .filter((file) => file.endsWith(".md"));
  }

  removed(rel: string): Document | undefined {
    // AD means a newly staged path vanished before it ever reached HEAD.
    if (
      !this.git("rev-parse", "--revs-only", "HEAD").trim() ||
      !this.git("ls-tree", "-z", "HEAD", "--", rel)
    ) {
      this.git("reset", "-q", "--", rel);
      return;
    }
    return decode(rel, this.git("show", "HEAD:" + rel));
  }

  commit(page: Page, actor: string, action: string, previous?: string): void {
    const files = previous && previous !== page.relPath ? [previous, page.relPath] : [page.relPath];
    const subject = (actor + ": " + action + " " + page.title).replace(/[\r\n\0]+/g, " ");
    try {
      if (previous || action === "delete") this.git("reset", "-q", "--", previous ?? page.relPath);
      this.git("add", "-f", "--", ...files);
      this.git(
        "commit",
        "--only",
        "-qm",
        subject,
        "-m",
        (action === "delete" ? "Deleted-Page: " : "Page-Id: ") +
          page.id +
          "\nPage-Path: " +
          encodeURIComponent(page.relPath),
        "--",
        ...files,
      );
    } catch (error) {
      this.git("reset", "-q", "--", ...files);
      throw error;
    }
  }

  history(id: string): Revision[] {
    const log = this.git(
      "log",
      "--format=%H%x00%cI%x00%s%x00%(trailers:key=Page-Id,valueonly,separator=)%x00%(trailers:key=Page-Path,valueonly,separator=)",
    );
    const revisions: Revision[] = [];
    for (const line of log.split("\n")) {
      const [sha, createdAt, message, pageId, file] = line.split("\0");
      if (pageId !== id || !sha || !createdAt || !message || !file) continue;
      const relPath = decodeURIComponent(file);
      validatePath(relPath);
      revisions.push({ sha, createdAt, message, relPath });
    }
    return revisions;
  }

  read(rev: Revision): Document {
    return decode(rev.relPath, this.git("show", rev.sha + ":" + rev.relPath));
  }

  diff(from: Revision | undefined, to: Revision): string {
    if (!from) return this.git("show", "--format=", "--no-ext-diff", to.sha, "--", to.relPath);
    return this.git(
      "diff",
      "--no-ext-diff",
      from.sha + ":" + from.relPath,
      to.sha + ":" + to.relPath,
    );
  }
}
