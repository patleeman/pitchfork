import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeWorktreeMergeLocked,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
  rollbackSquashMergeLocked,
  WorktreeMergeError,
  withRepoMergeLock,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-wt-git-"));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "file.txt"), "base\n", "utf8");
  git(dir, "add", "file.txt");
  git(dir, "commit", "-q", "-m", "base");
  return git(dir, "rev-parse", "HEAD");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("worktree-git per-repo merge mutex (F2)", () => {
  it("serializes concurrent operations on the same canonical repo path including symlinks and recovers from errors", async () => {
    const dir = makeTempDir();
    const repoA = path.join(dir, "repo-a");
    const repoALink = path.join(dir, "repo-a-link");
    const repoB = path.join(dir, "repo-b");
    initRepo(repoA);
    initRepo(repoB);
    fs.symlinkSync(repoA, repoALink);

    let inFlightA = 0;
    let maxInFlightA = 0;
    const orderA: string[] = [];
    const firstEntered = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();

    const task1 = withRepoMergeLock(repoA, async () => {
      inFlightA += 1;
      maxInFlightA = Math.max(maxInFlightA, inFlightA);
      orderA.push("t1-start");
      firstEntered.resolve();
      await releaseFirst.promise;
      orderA.push("t1-error");
      inFlightA -= 1;
      throw new Error("boom");
    });

    await firstEntered.promise;

    const task2 = withRepoMergeLock(repoALink, async () => {
      inFlightA += 1;
      maxInFlightA = Math.max(maxInFlightA, inFlightA);
      orderA.push("t2-start");
      await new Promise((r) => setTimeout(r, 15));
      orderA.push("t2-end");
      inFlightA -= 1;
      return "ok";
    });

    // Different repo must proceed without waiting on repoA's lock.
    const repoBResult = await Promise.race([
      withRepoMergeLock(repoB, () => "b-ran"),
      new Promise<string>((resolve) => setTimeout(() => resolve("b-blocked"), 500)),
    ]);
    expect(repoBResult).toBe("b-ran");

    // task2 must still be waiting while task1 holds repoA's lock.
    await new Promise((r) => setTimeout(r, 20));
    expect(orderA).toEqual(["t1-start"]);

    releaseFirst.resolve();
    const [res1, res2] = await Promise.allSettled([task1, task2]);
    expect(res1.status).toBe("rejected");
    expect(res2).toEqual({ status: "fulfilled", value: "ok" });
    expect(maxInFlightA).toBe(1);
    expect(orderA).toEqual(["t1-start", "t1-error", "t2-start", "t2-end"]);
  });

  it("serializes concurrent squash rollback and clean merge on the same parent repo without corrupting the clean merge", async () => {
    const dir = makeTempDir();
    const repoDir = path.join(dir, "repo");
    const baseSha = initRepo(repoDir);

    const wtClean = path.join(dir, "wt-clean");
    const wtConflict = path.join(dir, "wt-conflict");
    git(repoDir, "worktree", "add", "-q", "--detach", wtClean, baseSha);
    git(repoDir, "worktree", "add", "-q", "--detach", wtConflict, baseSha);

    // Advance main on file.txt so wtConflict conflicts during squash merge.
    fs.writeFileSync(path.join(repoDir, "file.txt"), "main-line\n", "utf8");
    git(repoDir, "add", "file.txt");
    git(repoDir, "commit", "-q", "-m", "main-change");

    // Clean worktree edits a disjoint file.
    fs.writeFileSync(path.join(wtClean, "clean.txt"), "clean-content\n", "utf8");
    git(wtClean, "add", "clean.txt");
    git(wtClean, "commit", "-q", "-m", "clean-commit");

    // Conflicting worktree edits file.txt differently.
    fs.writeFileSync(path.join(wtConflict, "file.txt"), "conflict-line\n", "utf8");
    git(wtConflict, "add", "file.txt");
    git(wtConflict, "commit", "-q", "-m", "conflict-commit");

    const results = await Promise.allSettled([
      executeWorktreeMergeLocked({
        repoTop: repoDir,
        worktreeDir: wtConflict,
        baseSha,
        mode: "squash",
        summary: "Conflicting squash",
        threadId: "thr_conflict",
      }),
      rollbackSquashMergeLocked(repoDir),
      executeWorktreeMergeLocked({
        repoTop: repoDir,
        worktreeDir: wtClean,
        baseSha,
        mode: "squash",
        summary: "Clean squash",
        threadId: "thr_clean",
      }),
    ]);

    const [conflictResult, rollbackResult, cleanResult] = results;
    expect(conflictResult?.status).toBe("rejected");
    if (conflictResult?.status === "rejected") {
      expect(conflictResult.reason).toBeInstanceOf(WorktreeMergeError);
      expect((conflictResult.reason as WorktreeMergeError).code).toBe("merge_conflict");
    }
    expect(rollbackResult?.status).toBe("fulfilled");
    expect(cleanResult?.status).toBe("fulfilled");

    // Clean merge commit must remain intact and parent repo must be spotless.
    expect(fs.readFileSync(path.join(repoDir, "clean.txt"), "utf8")).toBe("clean-content\n");
    expect(fs.readFileSync(path.join(repoDir, "file.txt"), "utf8")).toBe("main-line\n");
    expect(git(repoDir, "status", "--porcelain")).toBe("");
    const squashMsgPath = git(
      repoDir,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "SQUASH_MSG",
    );
    expect(fs.existsSync(squashMsgPath)).toBe(false);
  });

  it("serializes concurrent runtime.landThread squash merges targeting the same parent repo", async () => {
    const dir = makeTempDir();
    const repoDir = path.join(dir, "repo-runtime");
    initRepo(repoDir);

    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", defaultCwd: repoDir }),
    });
    const main = { ownerId: "main" as const, role: "supervisor" as const, ownedWikiScopes: ["/"] };

    try {
      const cleanWorker = await runtime.forkThread(main, {
        title: "Clean worker",
        goal: "Add disjoint file",
        role: "worker",
        prompt: "add clean.txt",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      const conflictWorker = await runtime.forkThread(main, {
        title: "Conflict worker",
        goal: "Edit file.txt conflictingly",
        role: "worker",
        prompt: "edit file.txt",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([cleanWorker.id, conflictWorker.id]);

      const cleanWt = runtime.getManagedWorktree(cleanWorker.id)?.worktreeDir;
      const conflictWt = runtime.getManagedWorktree(conflictWorker.id)?.worktreeDir;
      if (!cleanWt || !conflictWt) throw new Error("Expected managed worktrees");
      git(cleanWt, "config", "user.email", "test@example.com");
      git(cleanWt, "config", "user.name", "Test");
      git(conflictWt, "config", "user.email", "test@example.com");
      git(conflictWt, "config", "user.name", "Test");

      fs.writeFileSync(path.join(repoDir, "file.txt"), "main-v2\n", "utf8");
      git(repoDir, "add", "file.txt");
      git(repoDir, "commit", "-q", "-m", "main-v2");

      fs.writeFileSync(path.join(cleanWt, "disjoint.txt"), "ok\n", "utf8");
      git(cleanWt, "add", "disjoint.txt");
      git(cleanWt, "commit", "-q", "-m", "disjoint");

      fs.writeFileSync(path.join(conflictWt, "file.txt"), "worker-conflict\n", "utf8");
      git(conflictWt, "add", "file.txt");
      git(conflictWt, "commit", "-q", "-m", "conflict");

      const [conflictRes, cleanRes] = await Promise.allSettled([
        runtime.landThread(main, {
          threadId: conflictWorker.id,
          summary: "Land conflicting",
          merge: "squash",
          verification: {
            checks: [{ name: "test", passed: true }],
            wikiPaths: ["/root.md"],
          },
        }),
        runtime.landThread(main, {
          threadId: cleanWorker.id,
          summary: "Land clean",
          merge: "squash",
          verification: {
            checks: [{ name: "test", passed: true }],
            wikiPaths: ["/root.md"],
          },
        }),
      ]);

      expect(conflictRes.status).toBe("rejected");
      expect(cleanRes.status).toBe("fulfilled");
      expect(fs.readFileSync(path.join(repoDir, "disjoint.txt"), "utf8")).toBe("ok\n");
      expect(fs.readFileSync(path.join(repoDir, "file.txt"), "utf8")).toBe("main-v2\n");
      expect(git(repoDir, "status", "--porcelain")).toBe("");
      expect(fs.existsSync(conflictWt)).toBe(true);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});
