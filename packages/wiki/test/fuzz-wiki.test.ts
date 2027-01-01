import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitWikiStore, isValidWikiPath, normalizeWikiPath } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-fuzz-wiki-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@pitchfork/wiki adversarial fuzz & DAG checks", () => {
  it("rejects traversal, uppercase, non-markdown, and malformed wiki paths", () => {
    const badPaths = [
      "",
      "   ",
      "/",
      "/../etc/passwd.md",
      "/projects/../root.md",
      "/projects/./alpha.md",
      "/projects//alpha.md",
      "/projects\\alpha.md",
      "/Projects/Alpha.md",
      "/projects/alpha_beta.md",
      "/projects/alpha.txt",
      "/projects/-leading-dash.md",
      "/projects/trailing-dash-.md",
      "/projects/double--dash.md",
    ];
    for (const bad of badPaths) {
      expect(isValidWikiPath(bad)).toBe(false);
      expect(() => normalizeWikiPath(bad)).toThrow();
    }
    expect(normalizeWikiPath("projects/pitchfork/index.md")).toBe("/projects/pitchfork/index.md");
  });

  it("rejects deprecated frontmatter keys and secrets cleanly", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    wiki.applyCommit(
      "upsert",
      "/domains/node-a.md",
      [
        "---",
        "title: Domain A",
        "summary: Clean minimal node.",
        "---",
        "",
        "## Rules",
        "- Rule A.",
      ].join("\n"),
      { reason: "Create A", sourceEntries: ["system:bootstrap"] },
    );

    const deprecatedKey = wiki.previewProposal(
      "upsert",
      "/domains/node-a.md",
      [
        "---",
        "title: Domain A",
        "summary: Deprecated approval_policy key.",
        "approval_policy: supervisor-auto",
        "---",
        "",
        "## Rules",
        "- Rule A.",
      ].join("\n"),
    );
    expect(deprecatedKey.ok).toBe(false);
    expect(deprecatedKey.lint.errors.some((e) => e.code === "unknown_frontmatter_key")).toBe(true);

    const badMount = wiki.previewProposal(
      "upsert",
      "/domains/node-a.md",
      [
        "---",
        "title: Domain A",
        "summary: Traversal mount attempt.",
        "mounts:",
        "  - /domains/../secrets/*",
        "---",
        "",
        "## Rules",
        "- Rule A.",
      ].join("\n"),
    );
    expect(badMount.ok).toBe(false);
    expect(badMount.lint.errors.some((e) => e.code === "invalid_mount_path")).toBe(true);

    const secretLeak = wiki.previewProposal(
      "upsert",
      "/domains/node-a.md",
      [
        "---",
        "title: Domain A",
        "summary: Leaking token.",
        "---",
        "",
        "## Rules",
        "- Use sk-proj-1234567890abcdef1234567890abcdef.",
      ].join("\n"),
    );
    expect(secretLeak.ok).toBe(false);
    expect(secretLeak.lint.errors.some((e) => e.code.includes("secret"))).toBe(true);
  });
});
