import * as fs from "node:fs";
import path from "node:path";
import {
  type CommentState,
  generateUlid,
  type PageComment,
  type PageCommentAdd,
  type PageCommentReplyInput,
  type PageCommentStatus,
  type PageCommentUpdate,
  type PageCreate,
  type PageDetail,
  type PageEdit,
  type PageFilter,
  type PageProvenance,
  type PageSummary,
} from "@pitchfork/core";
import {
  checkedPath,
  type Document,
  decode,
  digest,
  encode,
  type Page,
  type PageFile,
  PageRepo,
  validatePath,
  withPageFile,
} from "./pages-files.js";
import { anchor, PagesIndex } from "./pages-index.js";

export class PageConflictError extends Error {
  constructor(readonly latestRev: string) {
    super("Page conflict. Latest revision: " + latestRev);
  }
}

export interface PageCommentSendRollback {
  readonly commentId: string;
  readonly previousState: CommentState;
  readonly hadSentAt: boolean;
  readonly previousSentAt?: string;
  readonly previousReviewBatchId?: string;
  readonly unsentReplyIds: readonly string[];
}

const queues = new Map<string, Promise<void>>();
const now = () => new Date().toISOString();
function location(folder: string | undefined, file: string) {
  const rel = folder ? folder + "/" + file : file;
  validatePath(rel);
  return rel;
}

export class PagesStore {
  private readonly repo: PageRepo;
  private readonly index: PagesIndex;
  private documents = new Map<string, Document>();
  private initialized = false;
  private files = new Map<string, { stamp: string; page?: Document }>();

  constructor(
    dir: string,
    private readonly notify: () => void,
  ) {
    this.repo = new PageRepo(path.resolve(dir, "pages"));
    this.index = new PagesIndex(path.join(dir, "ext/pages"));
  }

  close() {
    this.index.close();
  }

  private run<T>(action: () => T, force = false): Promise<T> {
    const key = this.repo.root;
    const result = (queues.get(key) ?? Promise.resolve()).then(() => {
      this.scan(force);
      return action();
    });
    const done = () => {
      if (queues.get(key) === tail) queues.delete(key);
    };
    const tail = result.then(done, done);
    queues.set(key, tail);
    return result;
  }

  sync() {
    return this.run(() => {}, true);
  }

  private scan(force: boolean) {
    const root = this.repo.root;
    if (!this.initialized) this.repo.init();
    else if (
      !fs.lstatSync(root).isDirectory() ||
      !fs.lstatSync(path.join(root, ".git")).isDirectory()
    )
      throw new Error("Unsafe Pages directory");
    const files = new Map<string, { stamp: string; page?: Document }>();
    const imported = new Set<string>();
    let changed = !this.initialized;
    // Ignore unsafe entries during discovery. Direct requests still fail validation.
    const safePath = (rel: string) => {
      try {
        return checkedPath(root, rel);
      } catch {
        return undefined;
      }
    };
    const visit = (folder: string) => {
      for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
        if (entry.name.toLowerCase() === ".git" || entry.isSymbolicLink()) continue;
        const rel = folder + entry.name;
        if (entry.isDirectory()) visit(rel + "/");
        if (!entry.isFile() || !rel.endsWith(".md") || !path.basename(rel, ".md").trim()) continue;
        const file = safePath(rel);
        if (!file) continue;
        const stat = fs.statSync(file, { bigint: true });
        const stamp = [stat.ino, stat.ctimeNs, stat.size].join(":");
        const cached = this.files.get(rel);
        if (cached?.stamp === stamp) {
          files.set(rel, cached);
          continue;
        }
        changed = true;
        const raw = withPageFile(root, rel, (pageFile) => pageFile.read(), false);
        let page: Document;
        try {
          page = decode(rel, raw);
        } catch {
          // Retry only when the editor changes the file again.
          files.set(rel, { stamp });
          continue;
        }
        if (page.body === raw) imported.add(rel);
        // Keep the external file byte-exact. Use disk mtime for Recent on restart.
        const modified = stat.mtime.toISOString();
        if (modified > page.updatedAt) page.updatedAt = modified;
        files.set(rel, { stamp, page });
      }
    };
    visit("");
    if (!force && !changed && files.size === this.files.size) return;
    const dirty = new Set(this.repo.dirty());
    const tracked = this.repo.tracked();
    const next = new Map<string, Document>();
    // Prefer the tracked original over a duplicate dropped into another folder.
    for (const { page } of files.values()) {
      if (!page) continue;
      if (
        imported.has(page.relPath) &&
        tracked.has(page.relPath) &&
        this.repo.hasPageMetadataAtHead(page.relPath)
      ) {
        files.set(page.relPath, { stamp: files.get(page.relPath)!.stamp });
        continue;
      }
      const prior = next.get(page.id);
      if (!prior || (!tracked.has(prior.relPath) && tracked.has(page.relPath)))
        next.set(page.id, page);
    }
    const removed = new Map<string, Document>();
    for (const rel of dirty) {
      const file = safePath(rel);
      if (file && !fs.existsSync(file)) {
        const old = this.repo.removed(rel);
        if (old) removed.set(old.id, old);
      }
    }
    let updated = next.size !== this.documents.size;
    for (const page of next.values()) {
      const old = this.documents.get(page.id);
      if (dirty.has(page.relPath) || imported.has(page.relPath)) {
        withPageFile(root, page.relPath, (file) => {
          const latest = digest(file.read());
          if (latest !== page.rev) throw new PageConflictError(latest);
          if (imported.has(page.relPath)) {
            const raw = encode(page);
            file.write(raw);
            page.rev = digest(raw);
          }
        });
        this.repo.commit(page, "human", "edit", removed.get(page.id)?.relPath);
        removed.delete(page.id);
      }
      if (old?.rev !== page.rev || old.relPath !== page.relPath) updated = true;
    }
    for (const old of removed.values()) this.repo.commit(old, "human", "delete");
    if (updated || !this.initialized) this.index.refresh(next.values());
    this.files = files;
    this.documents = next;
    this.initialized = true;
    if (updated) this.notify();
  }

  private get(id: string) {
    const page = this.documents.get(id);
    if (!page) throw new Error("Page not found: " + id);
    return page;
  }

  private summary({ body, frontmatter, ...metadata }: Document): PageSummary {
    return {
      ...metadata,
      bodyPreview: body.slice(0, 200),
      openCommentCount: this.index.openCount(metadata.id),
      draftCommentCount: this.index.draftCount(metadata.id),
    };
  }

  private detail(page: Document, includeDrafts = true): PageDetail {
    return {
      ...this.summary(page),
      body: page.body,
      absolutePath: checkedPath(this.repo.root, page.relPath),
      comments: this.index
        .forPage(page.id)
        .filter((c) => c.state === "open" || (includeDrafts && c.state === "draft"))
        .map((c) => anchor(page.body, c)),
    };
  }

  pagesList(filter: PageFilter = {}) {
    return this.run(() => {
      if (filter.folder) location(filter.folder, "check.md");
      return this.index.list(filter).map((id) => this.summary(this.get(id)));
    });
  }

  pagesRead(input: { id?: string; path?: string }, includeDrafts = true) {
    return this.run(() => {
      if (input.path !== undefined) checkedPath(this.repo.root, input.path);
      const page = input.id
        ? this.get(input.id)
        : [...this.documents.values()].find((p) => p.relPath === input.path);
      if (!page) throw new Error("Page not found");
      return this.detail(page, includeDrafts);
    });
  }

  pagesSync({ id }: { id: string }) {
    return this.run(() => this.detail(this.get(id)), true);
  }

  private save(page: Page, actor: string, action: string) {
    const old = this.documents.get(page.id);
    const file = checkedPath(this.repo.root, page.relPath);
    const previous = old && checkedPath(this.repo.root, old.relPath);
    if (previous !== file && fs.existsSync(file)) throw new Error("Page already exists");
    const raw = encode(page);
    const publish = (source?: PageFile) =>
      withPageFile(this.repo.root, page.relPath, (target) => {
        const before = source?.read();
        if (old && before !== undefined && digest(before) !== old.rev)
          throw new PageConflictError(digest(before));
        if (previous === file && raw === before) return;
        target.write(raw);
        try {
          if (source && previous !== file) source.remove();
          this.repo.commit(page, actor, action, old?.relPath);
        } catch (error) {
          if (source && before !== undefined) source.write(before);
          if (previous !== file) target.remove();
          throw error;
        }
      });
    if (old) withPageFile(this.repo.root, old.relPath, publish);
    else publish();
    const saved = decode(page.relPath, raw);
    this.files.set(page.relPath, { stamp: "", page: saved });
    this.documents.set(page.id, saved);
    this.index.refresh(this.documents.values());
    this.notify();
    return this.detail(saved);
  }

  pagesCreate(input: PageCreate & PageProvenance, actor: string) {
    return this.run(() => {
      const slug =
        input.slug ??
        input.title
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, "-")
          .replace(/^-|-$/g, "");
      if (!slug.trim() || slug.includes("/") || slug === ".." || slug === ".")
        throw new Error("Invalid page slug");
      const stamp = now();
      return this.save(
        {
          ...input,
          frontmatter: undefined,
          id: "pg_" + generateUlid(),
          relPath: location(input.folder, slug + ".md"),
          createdAt: stamp,
          updatedAt: stamp,
          kind: input.kind ?? "note",
          status: "active",
          pinned: input.pinned ?? false,
        },
        actor,
        "create",
      );
    });
  }

  pagesEdit(input: PageEdit, actor: string) {
    return this.run(() => {
      const page = this.get(input.id);
      if (page.rev !== input.expectedRev) throw new PageConflictError(page.rev);
      if (input.body !== undefined && input.edits) throw new Error("Specify body or edits");
      let body = input.body ?? page.body;
      for (const { target, replacement } of input.edits ?? []) {
        if (!target || !body.includes(target) || body.indexOf(target) !== body.lastIndexOf(target))
          throw new Error("Edit target must match exactly once");
        body = body.replace(target, () => replacement);
      }
      const relPath =
        input.moveToFolder === undefined
          ? page.relPath
          : location(input.moveToFolder, path.basename(page.relPath));
      return this.save(
        {
          ...page,
          relPath,
          body,
          title: input.title ?? page.title,
          kind: input.kind ?? page.kind,
          pinned: input.pinned ?? page.pinned,
          updatedAt: now(),
        },
        actor,
        "edit",
      );
    });
  }

  pagesPin({ id, pinned }: { id: string; pinned: boolean }, actor: string) {
    return this.run(() =>
      this.save({ ...this.get(id), pinned, updatedAt: now() }, actor, pinned ? "pin" : "unpin"),
    );
  }

  pagesArchive({ id, archived }: { id: string; archived: boolean }, actor: string) {
    return this.run(() =>
      this.save(
        { ...this.get(id), status: archived ? "archived" : "active", updatedAt: now() },
        actor,
        archived ? "archive" : "unarchive",
      ),
    );
  }

  pagesRevisions({ id }: { id: string }) {
    return this.run(() => this.repo.history(this.get(id).id));
  }

  private revision(id: string, sha: string) {
    const rev = this.repo.history(this.get(id).id).find((r) => r.sha === sha);
    if (!rev) throw new Error("Unknown page revision");
    return rev;
  }

  pagesDiff({ id, fromSha, toSha }: { id: string; fromSha?: string; toSha?: string }) {
    return this.run(() => {
      const history = this.repo.history(this.get(id).id);
      const to = toSha ? this.revision(id, toSha) : history[0];
      if (!to) throw new Error("Missing revision");
      const from = fromSha
        ? this.revision(id, fromSha)
        : history[history.findIndex((r) => r.sha === to.sha) + 1];
      return { diff: this.repo.diff(from, to) };
    });
  }

  pagesRestore({ id, sha }: { id: string; sha: string }, actor: string) {
    return this.run(() => {
      const old = this.repo.read(this.revision(id, sha));
      if (old.id !== id) throw new Error("Revision belongs to another page");
      return this.save(
        { ...old, relPath: this.get(id).relPath, updatedAt: now() },
        actor,
        "restore",
      );
    });
  }

  pagesComments({
    pageId,
    status,
    state,
  }: {
    pageId: string;
    status?: PageCommentStatus;
    state?: CommentState;
  }) {
    return this.run(() => {
      const page = this.get(pageId);
      const filterState = state ?? status;
      return this.index
        .forPage(pageId)
        .filter((c) => !filterState || c.state === filterState)
        .map((c) => anchor(page.body, c));
    });
  }

  private saveComment(comment: PageComment) {
    const page = this.get(comment.pageId);
    this.index.save(comment);
    this.notify();
    return anchor(page.body, comment);
  }

  pagesCommentAdd(input: PageCommentAdd, author: string) {
    return this.run(() => {
      if (!input.body.trim()) throw new Error("Empty comment");
      const page = this.get(input.pageId);
      const stamp = now();
      const state: "draft" | "open" = input.state ?? "open";
      return this.saveComment({
        ...input,
        id: "pc_" + generateUlid(),
        author,
        state,
        status: state,
        replies: [],
        createdRev: page.rev,
        ...(state === "open" ? { sentAt: stamp } : {}),
        createdAt: stamp,
        updatedAt: stamp,
      });
    });
  }

  pagesCommentUpdate(input: PageCommentUpdate, _actor: string) {
    return this.run(() => {
      const comment = this.index.forPage(input.pageId).find((c) => c.id === input.commentId);
      if (!comment) throw new Error("Comment not found");
      if (input.body !== undefined && !input.body.trim()) throw new Error("Empty comment");
      const stamp = now();
      const nextState = input.state ?? comment.state;
      const next: PageComment = {
        ...comment,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.sectionHeading !== undefined ? { sectionHeading: input.sectionHeading } : {}),
        ...(input.quote !== undefined ? { quote: input.quote } : {}),
        ...(input.quotePrefix !== undefined ? { quotePrefix: input.quotePrefix } : {}),
        ...(input.quoteSuffix !== undefined ? { quoteSuffix: input.quoteSuffix } : {}),
        ...(input.lineHint !== undefined ? { lineHint: input.lineHint } : {}),
        state: nextState,
        status: nextState,
        ...(nextState === "open" && !comment.sentAt ? { sentAt: stamp } : {}),
        ...(nextState === "resolved" ? { resolvedAt: comment.resolvedAt ?? stamp } : {}),
        updatedAt: stamp,
      };
      if (nextState !== "resolved") {
        delete next.resolvedAt;
      }
      return this.saveComment(next);
    });
  }

  pagesCommentDelete(input: { pageId: string; commentId: string }) {
    return this.run(() => {
      this.get(input.pageId);
      const removed = this.index.delete(input.pageId, input.commentId);
      if (!removed) throw new Error("Comment not found");
      this.notify();
      return { deleted: true as const, commentId: input.commentId };
    });
  }

  pagesCommentReply(input: PageCommentReplyInput, author: string) {
    return this.run(() => {
      const body = input.body.trim();
      if (!body) throw new Error("Empty reply");
      const comment = this.index.forPage(input.pageId).find((c) => c.id === input.commentId);
      if (!comment) throw new Error("Comment not found");
      const stamp = now();
      const reply = {
        id: "pcr_" + generateUlid(),
        author,
        body,
        createdAt: stamp,
        ...(author !== "human" || comment.state === "open" ? { sentAt: stamp } : {}),
      };
      return this.saveComment({
        ...comment,
        replies: [...comment.replies, reply],
        updatedAt: stamp,
      });
    });
  }

  pagesCommentResolve(
    input: { pageId: string; commentId: string; resolutionNote?: string },
    _actor: string,
  ) {
    return this.run(() => {
      const comment = this.index.forPage(input.pageId).find((c) => c.id === input.commentId);
      if (!comment) throw new Error("Comment not found");
      const stamp = now();
      return this.saveComment({
        ...comment,
        state: "resolved",
        status: "resolved",
        ...(input.resolutionNote ? { resolutionNote: input.resolutionNote } : {}),
        updatedAt: stamp,
        resolvedAt: stamp,
      });
    });
  }

  pagesMarkCommentsSent(input: {
    pageId: string;
    commentIds: readonly string[];
    reviewBatchId: string;
    sentAt: string;
  }): Promise<{
    page: PageDetail;
    comments: PageComment[];
    rollbacks: PageCommentSendRollback[];
  }> {
    return this.run(() => {
      const page = this.get(input.pageId);
      const existing = this.index.forPage(input.pageId);
      const byId = new Map(existing.map((c) => [c.id, c]));
      const rollbacks: PageCommentSendRollback[] = [];
      const updated: PageComment[] = [];
      for (const cid of input.commentIds) {
        const c = byId.get(cid);
        if (!c) throw new Error(`Comment not found on page ${input.pageId}: ${cid}`);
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
        this.notify();
      }
      return {
        page: this.detail(page),
        comments: updated.map((c) => anchor(page.body, c)),
        rollbacks,
      };
    });
  }

  /**
   * Surgically reverts only the send-transition fields for comments that still
   * belong to `reviewBatchId` and were not concurrently resolved or deleted.
   */
  pagesRevertCommentsBatch(
    reviewBatchId: string,
    rollbacks: readonly PageCommentSendRollback[],
  ): Promise<void> {
    return this.run(() => {
      if (rollbacks.length === 0) return;
      const stamp = now();
      const toUpdate: PageComment[] = [];
      for (const rb of rollbacks) {
        const current = this.index.getById(rb.commentId);
        // Never resurrect deleted comments, override resolved state, or clobber a newer batch.
        if (!current) continue;
        if (current.state === "resolved") continue;
        if (current.reviewBatchId !== reviewBatchId) continue;
        const unsentReplySet = new Set(rb.unsentReplyIds);
        const reverted: PageComment = {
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
