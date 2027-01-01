import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SegmentConfig } from "@pitchfork/core";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  CORE_SUPERVISOR_EAGER_MCP_TOOLS,
  CORE_WORKER_EAGER_MCP_TOOLS,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-main-speed-"));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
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
}

function makeSampleRepo(parentDir: string): string {
  const repoDir = path.join(parentDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "-b", "main");
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Sample\nline 2\n", "utf8");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial commit");
  return repoDir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Main speed upgrades", () => {
  it("returns finalMessage (with truncation) and compact worktree git state from thread_read(summary)", async () => {
    const dir = makeTempDir();
    const repoDir = makeSampleRepo(dir);
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const longReport = `REPORT_START ${"x".repeat(4_500)} REPORT_END`;
    const adapter = new MockProviderAdapter("mock", async function* ({ config, input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (config.ownerId !== "main" && config.cwd) {
        yield { kind: "tool_call", callId: "tc_1", tool: "shell", input: { cmd: "test" } };
        yield { kind: "tool_result", callId: "tc_1", tool: "shell", ok: true, summary: "ok" };
        if (input.text.includes("dirty-worker")) {
          fs.writeFileSync(path.join(config.cwd, "README.md"), "# Sample\ndirty edit\n", "utf8");
          fs.writeFileSync(path.join(config.cwd, "untracked.txt"), "hello\n", "utf8");
          yield { kind: "text_delta", text: "Made dirty edits." };
        } else if (input.text.includes("clean-worker")) {
          fs.writeFileSync(path.join(config.cwd, "feature.txt"), "feature v1\n", "utf8");
          git(config.cwd, "add", "feature.txt");
          git(config.cwd, "commit", "-m", "Add feature");
          yield { kind: "text_delta", text: longReport };
        } else {
          yield { kind: "text_delta", text: "Shared workspace reply." };
        }
      } else {
        yield { kind: "text_delta", text: "main ok" };
      }
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", autoWakeSupervisors: false }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };
    const mainTok = runtime.tokens.issue(mainClaims);

    try {
      const [dirtyThread, cleanThread, sharedThread] = await Promise.all([
        runtime.forkThread(mainClaims, {
          title: "Dirty Worker",
          goal: "Edit without committing",
          role: "worker",
          prompt: "dirty-worker",
          wikiPaths: ["/root.md"],
          cwd: repoDir,
          workspace: "worktree",
        }),
        runtime.forkThread(mainClaims, {
          title: "Clean Worker",
          goal: "Commit feature cleanly",
          role: "worker",
          prompt: "clean-worker",
          wikiPaths: ["/root.md"],
          cwd: repoDir,
          workspace: "worktree",
        }),
        runtime.forkThread(mainClaims, {
          title: "Shared Worker",
          goal: "No worktree",
          role: "worker",
          prompt: "shared-worker",
          wikiPaths: ["/root.md"],
          cwd: repoDir,
          workspace: "shared",
        }),
      ]);

      await runtime.waitForThreads([dirtyThread.id, cleanThread.id, sharedThread.id], 3_000);

      // 1. Default MCP thread_read uses detail='summary' and returns finalMessage + dirty worktree state.
      const dirtyRpc = await mcp.handleRequest(mainTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "thread_read", arguments: { thread_id: dirtyThread.id } },
      });
      const dirtyRead = (dirtyRpc.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      expect(dirtyRead["finalMessage"]).toEqual({
        text: "Made dirty edits.",
        truncated: false,
      });
      expect(dirtyRead["worktree"]).toMatchObject({
        path: dirtyThread.cwd,
        baseSha: dirtyThread.baseSha,
        headSha: dirtyThread.baseSha,
        dirty: true,
        aheadOfBase: 0,
      });
      const dirtyWt = dirtyRead["worktree"] as { changedFiles: string[]; diffStat: string };
      expect(dirtyWt.changedFiles).toEqual(expect.arrayContaining(["README.md", "untracked.txt"]));
      expect(dirtyWt.diffStat).toContain("README.md");
      expect(dirtyWt.diffStat).toContain("1 untracked file");

      // 2. Clean committed worktree + truncated long finalMessage.
      const cleanRead = await runtime.readThreadFormatted(cleanThread.id, { detail: "summary" });
      expect(cleanRead.finalMessage?.truncated).toBe(true);
      expect(cleanRead.finalMessage?.text).toContain("REPORT_START");
      expect(cleanRead.finalMessage?.text).toContain("… [truncated]");
      expect(cleanRead.finalMessage?.text.length).toBeLessThan(4_100);
      expect(cleanRead.worktree).toBeDefined();
      expect(cleanRead.worktree?.dirty).toBe(false);
      expect(cleanRead.worktree?.aheadOfBase).toBe(1);
      expect(cleanRead.worktree?.headSha).toBe(git(cleanThread.cwd!, "rev-parse", "HEAD"));
      expect(cleanRead.worktree?.changedFiles).toEqual(["feature.txt"]);
      expect(cleanRead.worktree?.diffStat).toContain("feature.txt");

      // 3. Shared workspace thread has worktree: undefined cleanly.
      const sharedRead = await runtime.readThreadFormatted(sharedThread.id, { detail: "summary" });
      expect(sharedRead.finalMessage).toEqual({
        text: "Shared workspace reply.",
        truncated: false,
      });
      expect(sharedRead.worktree).toBeUndefined();

      // 4. After landing and reaping the worktree, summary read returns worktree: undefined cleanly.
      await runtime.landThread(mainClaims, { threadId: cleanThread.id, summary: "Done" });
      const postLandRead = await runtime.readThreadFormatted(cleanThread.id, { detail: "summary" });
      expect(postLandRead.worktree).toBeUndefined();
      expect(postLandRead.finalMessage?.truncated).toBe(true);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("injects worktree commit discipline into worker contracts and surfaces clean commit vs uncommitted changes in wakeup notices", async () => {
    const dir = makeTempDir();
    const repoDir = makeSampleRepo(dir);
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const seenConfigs = new Map<string, SegmentConfig>();
    const mainPrompts: string[] = [];

    const adapter = new MockProviderAdapter("mock", async function* ({ config, input }) {
      seenConfigs.set(config.ownerId, config);
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (config.ownerId === "main") {
        mainPrompts.push(input.text);
        yield { kind: "text_delta", text: "Acknowledged wakeup." };
      } else if (input.text.includes("commit-clean") && config.cwd) {
        fs.writeFileSync(path.join(config.cwd, "clean.txt"), "ok\n", "utf8");
        git(config.cwd, "add", "clean.txt");
        git(config.cwd, "commit", "-m", "Clean commit");
        yield { kind: "text_delta", text: "Committed cleanly." };
      } else if (input.text.includes("leave-dirty") && config.cwd) {
        fs.writeFileSync(path.join(config.cwd, "temp.txt"), "dirty\n", "utf8");
        yield { kind: "text_delta", text: "Forgot to commit." };
      } else {
        yield { kind: "text_delta", text: "No worktree." };
      }
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "mock",
        autoWakeSupervisors: true,
        wakeupDebounceMs: 10,
      }),
    });
    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };

    try {
      // Seed main segment first so we can verify its MCP eagerTools and system instructions.
      await runtime.sendMainMessage("Hello");

      const cleanWorker = await runtime.forkThread(mainClaims, {
        title: "Clean Commit Worker",
        goal: "Add clean.txt",
        role: "worker",
        prompt: "commit-clean",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await waitFor(() => mainPrompts.some((p) => p.includes(cleanWorker.id)));
      const cleanSha = git(cleanWorker.cwd!, "rev-parse", "HEAD").slice(0, 7);
      const cleanWakeup = mainPrompts.find((p) => p.includes(cleanWorker.id))!;
      expect(cleanWakeup).toContain(`[clean commit ${cleanSha}]`);

      const dirtyWorker = await runtime.forkThread(mainClaims, {
        title: "Dirty Worker",
        goal: "Leave temp file",
        role: "worker",
        prompt: "leave-dirty",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await waitFor(() => mainPrompts.some((p) => p.includes(dirtyWorker.id)));
      const dirtyWakeup = mainPrompts.find((p) => p.includes(dirtyWorker.id))!;
      expect(dirtyWakeup).toContain("[uncommitted changes]");

      const sharedWorker = await runtime.forkThread(mainClaims, {
        title: "Shared Worker",
        goal: "Check contract",
        role: "worker",
        prompt: "shared-only",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "shared",
      });
      await waitFor(() => seenConfigs.has(sharedWorker.id));

      // Verify worktree commit discipline is present only for worktree workers.
      expect(seenConfigs.get(cleanWorker.id)?.systemInstructions).toContain(
        "Worktree commit discipline",
      );
      expect(seenConfigs.get(sharedWorker.id)?.systemInstructions).not.toContain(
        "Worktree commit discipline",
      );

      // Verify role-scoped eagerTools wiring (supervisors get supervisor set; workers get concise worker set).
      expect(seenConfigs.get("main")?.mcpServer.eagerTools).toEqual(
        CORE_SUPERVISOR_EAGER_MCP_TOOLS,
      );
      expect(seenConfigs.get(cleanWorker.id)?.mcpServer.eagerTools).toEqual(
        CORE_WORKER_EAGER_MCP_TOOLS,
      );
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("supports native thread_land merge modes (ff-only, squash, none) with safe rejection on dirty or diverged worktrees", async () => {
    const dir = makeTempDir();
    const repoDir = makeSampleRepo(dir);
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const adapter = new MockProviderAdapter("mock", async function* ({ config, input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (config.cwd) {
        if (input.text === "ff-clean") {
          fs.writeFileSync(path.join(config.cwd, "ff.txt"), "fast-forward\n", "utf8");
          git(config.cwd, "add", "ff.txt");
          git(config.cwd, "commit", "-m", "FF commit");
        } else if (input.text === "ff-dirty") {
          fs.writeFileSync(path.join(config.cwd, "dirty.txt"), "not committed\n", "utf8");
        } else if (input.text === "ff-diverge") {
          fs.writeFileSync(path.join(config.cwd, "diverge.txt"), "worker branch\n", "utf8");
          git(config.cwd, "add", "diverge.txt");
          git(config.cwd, "commit", "-m", "Worker diverged commit");
        } else if (input.text === "squash-clean") {
          fs.writeFileSync(path.join(config.cwd, "squash-a.txt"), "a\n", "utf8");
          git(config.cwd, "add", "squash-a.txt");
          git(config.cwd, "commit", "-m", "Squash part 1");
          fs.writeFileSync(path.join(config.cwd, "squash-b.txt"), "b\n", "utf8");
          git(config.cwd, "add", "squash-b.txt");
          git(config.cwd, "commit", "-m", "Squash part 2");
        } else if (input.text === "squash-conflict") {
          fs.writeFileSync(
            path.join(config.cwd, "README.md"),
            "# Worker Conflict\nline 2\n",
            "utf8",
          );
          git(config.cwd, "add", "README.md");
          git(config.cwd, "commit", "-m", "Conflicting README edit");
        } else if (input.text === "none-mode") {
          fs.writeFileSync(path.join(config.cwd, "unmerged.txt"), "keep out of parent\n", "utf8");
          git(config.cwd, "add", "unmerged.txt");
          git(config.cwd, "commit", "-m", "Unmerged commit");
        }
      }
      yield { kind: "text_delta", text: `done:${input.text}` };
      yield { kind: "turn_completed", status: "completed" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", autoWakeSupervisors: false }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };
    const mainTok = runtime.tokens.issue(mainClaims);

    const callLand = (args: Record<string, unknown>) =>
      mcp.handleRequest(mainTok, {
        jsonrpc: "2.0",
        id: Math.random(),
        method: "tools/call",
        params: { name: "thread_land", arguments: args },
      });

    try {
      // 1. Clean ff-only merge succeeds, advances parent HEAD, records commit artifact, and reaps worktree.
      const ffThread = await runtime.forkThread(mainClaims, {
        title: "FF Clean",
        goal: "Fast-forward merge",
        role: "worker",
        prompt: "ff-clean",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([ffThread.id], 3_000);
      const workerCommitSha = git(ffThread.cwd!, "rev-parse", "HEAD");
      const ffRes = await callLand({
        thread_id: ffThread.id,
        summary: "Landed ff.txt",
        merge: "ff-only",
      });
      const ffResult = ffRes.result as {
        isError?: boolean;
        structuredContent: {
          thread: { status: string };
          merge: { mode: string; landedSha: string; commitsMerged: number };
        };
      };
      expect(ffResult.isError).toBeUndefined();
      expect(ffResult.structuredContent.thread.status).toBe("landed");
      expect(ffResult.structuredContent.merge).toMatchObject({
        mode: "ff-only",
        landedSha: workerCommitSha,
        commitsMerged: 1,
      });
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(workerCommitSha);
      expect(fs.readFileSync(path.join(repoDir, "ff.txt"), "utf8")).toBe("fast-forward\n");
      expect(fs.existsSync(ffThread.cwd!)).toBe(false);
      const ffLandEntry = store.ledger
        .readTail(10, ["thread_land"])
        .find((e) => e.kind === "thread_land" && e.threadId === ffThread.id);
      expect(
        ffLandEntry?.kind === "thread_land" &&
          ffLandEntry.artifacts?.some(
            (a) => a.kind === "commit" && a.value === workerCommitSha && a.label === "ff-only",
          ),
      ).toBe(true);

      // 2. Dirty worktree is rejected cleanly without sealing or reaping.
      const dirtyThread = await runtime.forkThread(mainClaims, {
        title: "FF Dirty",
        goal: "Reject dirty merge",
        role: "worker",
        prompt: "ff-dirty",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([dirtyThread.id], 3_000);
      const dirtyRes = await callLand({
        thread_id: dirtyThread.id,
        summary: "Try landing dirty",
        merge: "ff-only",
      });
      const dirtyBody = dirtyRes.result as {
        isError?: boolean;
        structuredContent?: { error?: string };
      };
      expect(dirtyBody.isError).toBe(true);
      expect(dirtyBody.structuredContent?.error).toBe("dirty_worktree");
      expect(store.ledger.getThread(dirtyThread.id)?.status).toBe("ready_to_land");
      expect(fs.existsSync(dirtyThread.cwd!)).toBe(true);
      await runtime.discardThread(mainClaims, dirtyThread.id, "Cleanup dirty test");

      // 3. Diverged parent repo returns structured needs_rebase without reaping; rebasing then succeeds!
      const divThread = await runtime.forkThread(mainClaims, {
        title: "FF Diverge",
        goal: "Test needs_rebase",
        role: "worker",
        prompt: "ff-diverge",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([divThread.id], 3_000);
      const divWorktreeHead = git(divThread.cwd!, "rev-parse", "HEAD");

      // Advance parent repo independently so ff-only cannot fast-forward.
      fs.writeFileSync(path.join(repoDir, "parent-ahead.txt"), "ahead\n", "utf8");
      git(repoDir, "add", "parent-ahead.txt");
      git(repoDir, "commit", "-m", "Parent moved ahead");
      const targetHead = git(repoDir, "rev-parse", "HEAD");

      const rebaseRes = await callLand({
        thread_id: divThread.id,
        summary: "Try landing diverged",
        merge: "ff-only",
      });
      const rebaseBody = rebaseRes.result as {
        isError?: boolean;
        content: { text: string }[];
        structuredContent?: {
          error?: string;
          baseSha?: string;
          worktreeHead?: string;
          targetHead?: string;
        };
      };
      expect(rebaseBody.isError).toBe(true);
      expect(rebaseBody.content[0]?.text).toContain("needs_rebase");
      expect(rebaseBody.structuredContent).toMatchObject({
        error: "needs_rebase",
        baseSha: divThread.baseSha,
        worktreeHead: divWorktreeHead,
        targetHead,
      });
      expect(store.ledger.getThread(divThread.id)?.status).toBe("ready_to_land");
      expect(fs.existsSync(divThread.cwd!)).toBe(true);
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(targetHead);

      // Rebase the preserved worktree onto targetHead and retry ff-only -> succeeds!
      git(divThread.cwd!, "rebase", targetHead);
      const rebasedHead = git(divThread.cwd!, "rev-parse", "HEAD");
      const retryRes = await callLand({
        thread_id: divThread.id,
        summary: "Landed after rebase",
        merge: "ff-only",
      });
      expect((retryRes.result as { isError?: boolean }).isError).toBeUndefined();
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(rebasedHead);
      expect(fs.existsSync(path.join(repoDir, "diverge.txt"))).toBe(true);
      expect(fs.existsSync(divThread.cwd!)).toBe(false);

      // 4. Squash merge combines multiple commits cleanly even when parent moved ahead on another file.
      const squashThread = await runtime.forkThread(mainClaims, {
        title: "Squash Clean",
        goal: "Squash two commits",
        role: "worker",
        prompt: "squash-clean",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([squashThread.id], 3_000);
      fs.writeFileSync(path.join(repoDir, "other.txt"), "non-conflicting\n", "utf8");
      git(repoDir, "add", "other.txt");
      git(repoDir, "commit", "-m", "Non-conflicting parent commit");
      const preSquashHead = git(repoDir, "rev-parse", "HEAD");

      const squashRes = await callLand({
        thread_id: squashThread.id,
        summary: "Squash feature A and B",
        merge: "squash",
      });
      const squashBody = squashRes.result as {
        isError?: boolean;
        structuredContent: {
          merge: { mode: string; landedSha: string; previousHead: string; commitsMerged: number };
        };
      };
      expect(squashBody.isError).toBeUndefined();
      expect(squashBody.structuredContent.merge).toMatchObject({
        mode: "squash",
        previousHead: preSquashHead,
        commitsMerged: 2,
      });
      const squashedSha = squashBody.structuredContent.merge.landedSha;
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(squashedSha);
      expect(git(repoDir, "rev-parse", "HEAD~1")).toBe(preSquashHead);
      expect(fs.existsSync(path.join(repoDir, "squash-a.txt"))).toBe(true);
      expect(fs.existsSync(path.join(repoDir, "squash-b.txt"))).toBe(true);
      expect(fs.existsSync(squashThread.cwd!)).toBe(false);

      // 5. Squash merge conflict rolls back parent repo cleanly and preserves worktree.
      const conflictThread = await runtime.forkThread(mainClaims, {
        title: "Squash Conflict",
        goal: "Conflict on README",
        role: "worker",
        prompt: "squash-conflict",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([conflictThread.id], 3_000);
      fs.writeFileSync(path.join(repoDir, "README.md"), "# Parent Conflict\nline 2\n", "utf8");
      git(repoDir, "add", "README.md");
      git(repoDir, "commit", "-m", "Parent README edit");
      const conflictParentHead = git(repoDir, "rev-parse", "HEAD");

      const conflictRes = await callLand({
        thread_id: conflictThread.id,
        summary: "Try conflicting squash",
        merge: "squash",
      });
      const conflictBody = conflictRes.result as {
        isError?: boolean;
        structuredContent?: { error?: string };
      };
      expect(conflictBody.isError).toBe(true);
      expect(conflictBody.structuredContent?.error).toBe("merge_conflict");
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(conflictParentHead);
      expect(git(repoDir, "status", "--porcelain")).toBe("");
      expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe(
        "# Parent Conflict\nline 2\n",
      );
      expect(store.ledger.getThread(conflictThread.id)?.status).toBe("ready_to_land");
      expect(fs.existsSync(conflictThread.cwd!)).toBe(true);
      await runtime.discardThread(mainClaims, conflictThread.id, "Cleanup conflict test");

      // 6. merge='none' (and omitted default) preserves backward compatibility: parent HEAD unchanged.
      const noneThread = await runtime.forkThread(mainClaims, {
        title: "None Merge",
        goal: "Do not modify parent",
        role: "worker",
        prompt: "none-mode",
        wikiPaths: ["/root.md"],
        cwd: repoDir,
        workspace: "worktree",
      });
      await runtime.waitForThreads([noneThread.id], 3_000);
      const headBeforeNone = git(repoDir, "rev-parse", "HEAD");
      const noneRes = await callLand({
        thread_id: noneThread.id,
        summary: "Archive only",
        merge: "none",
      });
      expect((noneRes.result as { isError?: boolean }).isError).toBeUndefined();
      expect(git(repoDir, "rev-parse", "HEAD")).toBe(headBeforeNone);
      expect(fs.existsSync(path.join(repoDir, "unmerged.txt"))).toBe(false);
      expect(fs.existsSync(noneThread.cwd!)).toBe(false);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});
