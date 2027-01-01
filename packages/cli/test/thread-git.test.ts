import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { threadGitState } from "../src/extensions/git-tools.js";

it("checks detached HEAD against the source and keeps uncertainty separate from dirty state", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tree-git-"));
  const source = path.join(root, "source");
  const work = path.join(root, "work");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8", stdio: "pipe" },
    ).trim();
  try {
    git(root, "init", "-b", "trunk", source);
    git(source, "commit", "--allow-empty", "-m", "base");
    const base = git(source, "rev-parse", "HEAD");
    git(source, "worktree", "add", "--detach", work);
    expect(await threadGitState(work, source, base)).toBe("no commits · clean");
    git(work, "commit", "--allow-empty", "-m", "work");
    expect(await threadGitState(work, source, base)).toBe("unmerged · clean");
    git(source, "merge", "--ff-only", git(work, "rev-parse", "HEAD"));
    fs.writeFileSync(path.join(work, "new"), "change");
    expect(await threadGitState(work, source, base)).toBe("merged · dirty");
    git(source, "update-ref", "-d", "refs/heads/trunk");
    expect(await threadGitState(work, source, base)).toBe("merge unknown · dirty");
    git(work, "switch", "-c", "temporary");
    git(work, "update-ref", "-d", "refs/heads/temporary");
    expect(await threadGitState(work, source, base)).toBe("HEAD missing · dirty");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
