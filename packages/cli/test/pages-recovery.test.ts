import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync } from "node:fs";
import { withPageFile } from "../src/pages-files.js";
import { symlinkSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { anchor } from "../src/pages-index.js";
import { expect, it } from "vitest";
import { PagesStore } from "../src/pages-store.js";

it("recovers a moved and externally edited page and its discussion after index loss", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-recover-"));
  let store = new PagesStore(dir, () => {});
  try {
    const page = await store.pagesCreate(
      {
        title: "Recovery",
        body: "# Notes\nneedle",
        threadId: "main",
        rootThreadId: "main",
        wikiPaths: [],
      },
      "main",
    );
    const comment = await store.pagesCommentAdd(
      {
        pageId: page.id,
        body: "Review",
        sectionHeading: "Notes",
        quote: "needle",
      },
      "human",
    );
    store.close();
    rmSync(path.join(dir, "ext/pages/pages.db"));
    const moved = path.join(dir, "pages/moved.md");
    renameSync(page.absolutePath, moved);
    writeFileSync(moved, readFileSync(moved, "utf8").replace("# Notes", "# Notes\nrecovered"));
    store = new PagesStore(dir, () => {});
    await store.sync();
    const current = await store.pagesRead({ id: page.id });
    expect(current.relPath).toBe("moved.md");
    expect(current.comments).toMatchObject([{ id: comment.id, line: 3 }]);
    expect(await store.pagesList({ query: "recovered" })).toMatchObject([{ id: page.id }]);
    expect((await store.pagesRevisions({ id: page.id }))[0]?.message).toContain("human: edit");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("serializes writes, rejects stale revisions and confines page operations to the repository", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-serialize-"));
  const store = new PagesStore(dir, () => {});
  const input = {
    title: "Plan",
    body: "first",
    threadId: "main",
    rootThreadId: "main",
    wikiPaths: [],
  };
  try {
    const pages = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        store.pagesCreate({ ...input, slug: "plan-" + i }, "main"),
      ),
    );
    const { id, rev, absolutePath } = pages[0]!;
    const edits = await Promise.allSettled(
      ["A", "B"].map((body) => store.pagesEdit({ id, expectedRev: rev, body }, "main")),
    );
    expect(edits.map((e) => e.status)).toEqual(["fulfilled", "rejected"]);
    const latest = await store.pagesRead({ id });
    expect(edits[1]).toMatchObject({ reason: { latestRev: latest.rev } });
    writeFileSync(absolutePath, readFileSync(absolutePath, "utf8") + "\nexternal");
    await expect(
      store.pagesEdit({ id, expectedRev: latest.rev, body: "lost" }, "main"),
    ).rejects.toThrow(/conflict/i);
    const synced = await store.pagesSync({ id });
    expect(synced.body).toContain("external");
    const moved = await store.pagesEdit(
      { id, expectedRev: synced.rev, moveToFolder: "new" },
      "main",
    );
    expect(moved.relPath).toBe("new/plan-0.md");
    const history = await store.pagesRevisions({ id });
    expect(history).toHaveLength(4);
    const sha = history.at(-1)!.sha;
    expect((await store.pagesDiff({ id, fromSha: sha })).diff).toContain("+external");
    expect((await store.pagesRestore({ id, sha }, "main")).body).toBe("first");
    expect(await store.pagesRevisions({ id })).toHaveLength(5);
    await expect(store.pagesRestore({ id: pages[1]!.id, sha }, "main")).rejects.toThrow();
    symlinkSync(dir, path.join(dir, "pages/escape"));
    for (const folder of ["../outside", "/tmp", ".git", "nested/.GIT", "a\\b", "a\n", "escape"]) {
      await expect(store.pagesCreate({ ...input, folder }, "main")).rejects.toThrow();
      await expect(store.pagesRead({ path: folder + "/plan.md" })).rejects.toThrow();
    }
    const loose = path.join(dir, "pages/drop.md");
    writeFileSync(loose, "plain body");
    const imported = await store.pagesRead({ path: "drop.md" });
    expect(imported.body).toBe("plain body");
    expect(readFileSync(loose, "utf8")).toContain(imported.id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("falls back from section quote to global quote, heading, line hint and unanchored tray", () => {
  const comment = {
    id: "c",
    pageId: "p",
    author: "human",
    body: "why",
    createdAt: "",
    updatedAt: "",
    status: "open" as const,
    sectionHeading: "B",
    quote: "needle",
    lineHint: 2,
  };
  expect(
    ["needle\n# B\nneedle", "needle\n# B", "# B\ntext", "a\nb", "a"].map(
      (body) => anchor(body, comment).line,
    ),
  ).toEqual([3, 1, 1, 2, undefined]);
});

const plan = {
  title: "Plan",
  body: "initial",
  threadId: "main",
  rootThreadId: "main",
  wikiPaths: [],
};

it("leaves files and index intact when a create, edit or move cannot commit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-fail-"));
  let store = new PagesStore(dir, () => {});
  try {
    const page = await store.pagesCreate(plan, "main");
    const cwd = path.join(dir, "pages");
    const lock = path.join(cwd, ".git/HEAD.lock");
    const before = readFileSync(page.absolutePath, "utf8");
    writeFileSync(lock, "");
    await expect(store.pagesCreate({ ...plan, slug: "lost" }, "main")).rejects.toThrow();
    for (const edit of [{ body: "rejected" }, { moveToFolder: "other" }]) {
      await expect(
        store.pagesEdit({ id: page.id, expectedRev: page.rev, ...edit }, "main"),
      ).rejects.toThrow();
    }
    rmSync(lock);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" })).toBe("");
    expect(readFileSync(page.absolutePath, "utf8")).toBe(before);
    store.close();
    store = new PagesStore(dir, () => {});
    expect(await store.pagesList()).toHaveLength(1);
    expect(await store.pagesRevisions({ id: page.id })).toHaveLength(1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("isolates bad frontmatter and duplicates on restart and reconciles deleted paths", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-sync-"));
  let store = new PagesStore(dir, () => {});
  try {
    const page = await store.pagesCreate(plan, "main");
    const other = await store.pagesCreate({ ...plan, slug: "other" }, "main");
    store.close();
    const cwd = path.join(dir, "pages");
    const bad = "---\nid: [\n---\nunfinished";
    const duplicate = readFileSync(page.absolutePath, "utf8");
    writeFileSync(path.join(cwd, "bad.md"), bad);
    writeFileSync(path.join(cwd, "copy.md"), duplicate);
    store = new PagesStore(dir, () => {});
    await store.sync();
    expect((await store.pagesRead({ id: page.id })).relPath).toBe("plan.md");
    expect(readFileSync(path.join(cwd, "bad.md"), "utf8")).toBe(bad);
    expect(readFileSync(path.join(cwd, "copy.md"), "utf8")).toBe(duplicate);
    rmSync(path.join(cwd, "copy.md"));
    rmSync(path.join(cwd, "bad.md"));
    writeFileSync(page.absolutePath, duplicate + " changed");
    expect((await store.pagesList())[0]?.id).toBe(page.id);
    writeFileSync(path.join(cwd, "gone.md"), "temporary");
    execFileSync("git", ["add", "gone.md"], { cwd });
    rmSync(path.join(cwd, "gone.md"));
    rmSync(other.absolutePath);
    await store.sync();
    expect(await store.pagesList()).toHaveLength(1);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" })).toBe("");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("holds the checked folder during a symlink swap", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-swap-"));
  const root = path.join(dir, "pages");
  mkdirSync(root);
  try {
    withPageFile(root, "notes/page.md", (file) => {
      renameSync(path.join(root, "notes"), path.join(root, "original"));
      symlinkSync(dir, path.join(root, "notes"));
      file.write("inside");
      expect(file.read()).toBe("inside");
      file.remove();
      file.write("restored");
    });
    expect(existsSync(path.join(dir, "page.md"))).toBe(false);
    expect(readFileSync(path.join(root, "original/page.md"), "utf8")).toBe("restored");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects unsafe page components and leaf replacements without changing the outside file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-links-"));
  const root = path.join(dir, "pages");
  const outside = path.join(dir, "outside.md");
  mkdirSync(root);
  try {
    writeFileSync(outside, "unchanged");
    symlinkSync(dir, path.join(root, "redirect"));
    for (const rel of ["../outside.md", "redirect/outside.md", ".Git/config.md"]) {
      expect(() => withPageFile(root, rel, (file) => file.write("bad"))).toThrow();
    }
    withPageFile(root, "page.md", (file) => {
      const leaf = path.join(root, "page.md");
      for (const link of [symlinkSync, linkSync]) {
        link(outside, leaf);
        expect(() => file.read()).toThrow();
        expect(() => file.write("bad")).toThrow();
        expect(() => file.remove()).toThrow();
        rmSync(leaf);
      }
      file.write("first");
      file.write("second");
      expect(file.read()).toBe("second");
      expect(readdirSync(root).sort()).toEqual(["page.md", "redirect"]);
    });
    expect(readFileSync(outside, "utf8")).toBe("unchanged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("anchors a multiline quote to the start of the match in its section", () => {
  expect(
    anchor("one\ntwo\n# Test\none\ntwo", {
      id: "c",
      pageId: "p",
      status: "open",
      author: "main",
      body: "why",
      createdAt: "",
      updatedAt: "",
      sectionHeading: "Test",
      quote: "one\ntwo",
    }).line,
  ).toBe(4);
});

it("preserves human YAML, selects a dirty tracked original and isolates unsafe entries across restarts", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-external-"));
  const root = path.join(dir, "pages");
  let store = new PagesStore(dir, () => {});
  try {
    const page = await store.pagesCreate(plan, "main");
    const other = await store.pagesCreate({ ...plan, slug: "unaffected" }, "main");
    await expect(store.pagesCreate({ ...plan, slug: "   " }, "main")).rejects.toThrow(
      "Invalid page slug",
    );
    store.close();
    const raw = readFileSync(page.absolutePath, "utf8");
    const custom = raw.replace("id: ", "custom: [one, two] # preserve this\nid: ") + "\nexternal";
    writeFileSync(path.join(root, ".md"), "untitled");
    writeFileSync(path.join(root, "aa.md"), raw);
    writeFileSync(page.absolutePath, custom);
    symlinkSync(page.absolutePath, path.join(root, "escape.md"));
    store = new PagesStore(dir, () => {});
    await store.sync();
    expect((await store.pagesRead({ id: page.id })).relPath).toBe(page.relPath);
    expect(readFileSync(page.absolutePath, "utf8")).toBe(custom);
    expect(execFileSync("git", ["show", "HEAD:plan.md"], { cwd: root, encoding: "utf8" })).toBe(
      custom,
    );
    await expect(store.pagesRead({ path: "escape.md" })).rejects.toThrow(/symlink/);
    rmSync(path.join(root, "aa.md"));
    const partial = "---\nid: " + page.id + "\ntitle: unfinished";
    writeFileSync(page.absolutePath, partial);
    store.close();
    store = new PagesStore(dir, () => {});
    await store.sync();
    expect(await store.pagesList()).toMatchObject([{ id: other.id }]);
    expect(readFileSync(page.absolutePath, "utf8")).toBe(partial);
    writeFileSync(page.absolutePath, custom);
    expect((await store.pagesRead({ id: page.id })).body).toContain("external");
    rmSync(page.absolutePath);
    await store.sync();
    writeFileSync(page.absolutePath, custom);
    await store.sync();
    const history = await store.pagesRevisions({ id: page.id });
    expect(history).toHaveLength(3);
    const pinned = await store.pagesPin({ id: page.id, pinned: true }, "main");
    expect(pinned).not.toHaveProperty("frontmatter");
    await store.pagesEdit({ id: page.id, expectedRev: pinned.rev, body: "edited" }, "main");
    await store.pagesArchive({ id: page.id, archived: true }, "main");
    expect(readFileSync(page.absolutePath, "utf8")).toMatch(/custom: .*one.*two.*# preserve this/);
    expect(readFileSync(path.join(root, ".md"), "utf8")).toBe("untitled");
    for (const revision of history) {
      await expect(store.pagesDiff({ id: page.id, toSha: revision.sha })).resolves.toHaveProperty(
        "diff",
      );
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("imports externally committed plain Markdown while preserving a Page with stripped metadata", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fk-tracked-"));
  const cwd = path.join(dir, "pages");
  let store = new PagesStore(dir, () => {});
  try {
    const original = await store.pagesCreate(plan, "main");
    store.close();
    writeFileSync(path.join(cwd, "notes.md"), "external notes");
    execFileSync("git", ["add", "--", "notes.md"], { cwd });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@localhost",
        "commit",
        "-qm",
        "Import plain Markdown",
      ],
      { cwd },
    );
    writeFileSync(original.absolutePath, "unfinished edit");
    store = new PagesStore(dir, () => {});
    await store.sync();
    const imported = await store.pagesRead({ path: "notes.md" });
    expect(imported.body).toBe("external notes");
    expect(await store.pagesList()).toMatchObject([{ id: imported.id }]);
    expect(readFileSync(original.absolutePath, "utf8")).toBe("unfinished edit");
    store.close();
    store = new PagesStore(dir, () => {});
    expect((await store.pagesRead({ path: "notes.md" })).id).toBe(imported.id);
    expect(await store.pagesList()).toHaveLength(1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
