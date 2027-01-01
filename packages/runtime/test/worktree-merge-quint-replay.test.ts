import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeWorktreeMerge,
  executeWorktreeMergeLocked,
  inspectWorktreeStatus,
  WorktreeMergeError,
  type WorktreeMergeResult,
  withRepoMergeLock,
} from "../src/index.js";

// Reproducible seed recorded in formal/traces/worktree-merge.itf.json #meta.description.
const tracePath = path.resolve(__dirname, "../../../formal/traces/worktree-merge.itf.json");

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-wt-replay-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      LC_ALL: "C",
    },
  }).trim();
}

function head(cwd: string): string {
  return git(cwd, "rev-parse", "HEAD");
}

function tree(cwd: string): string {
  return git(cwd, "rev-parse", "HEAD^{tree}");
}

function status(cwd: string): string {
  return git(cwd, "status", "--porcelain");
}

function trackedFiles(cwd: string): string[] {
  const raw = git(cwd, "ls-files");
  return raw ? raw.split("\n").sort() : [];
}

function readTrackedSnapshot(cwd: string): Map<string, string> {
  const snap = new Map<string, string>();
  for (const rel of trackedFiles(cwd)) {
    snap.set(rel, fs.readFileSync(path.join(cwd, rel), "utf8"));
  }
  return snap;
}

function assertSnapshotEquals(
  actual: Map<string, string>,
  expected: Map<string, string>,
  label: string,
): void {
  expect([...actual.keys()].sort(), `${label} file set`).toEqual([...expected.keys()].sort());
  for (const [rel, content] of expected) {
    expect(actual.get(rel), `${label} content of ${rel}`).toBe(content);
  }
}

function squashMsgPath(cwd: string): string {
  return git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "SQUASH_MSG");
}

function worktreePaths(repo: string): string[] {
  const raw = git(repo, "worktree", "list", "--porcelain");
  return raw
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => fs.realpathSync(line.slice("worktree ".length)));
}

function commitAll(cwd: string, message: string): string {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return head(cwd);
}

function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "shared.txt"), "base\n", "utf8");
  git(dir, "add", "shared.txt");
  git(dir, "commit", "-q", "-m", "base");
  return head(dir);
}

function addWorktree(repo: string, wt: string, baseSha: string): void {
  git(repo, "worktree", "add", "-q", "--detach", wt, baseSha);
  git(wt, "config", "user.email", "test@example.com");
  git(wt, "config", "user.name", "Test");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type ItfBigInt = { "#bigint": string };
type ItfSet<T = unknown> = { "#set"?: T[] };
type ItfMap<V = unknown> = { "#map"?: [unknown, V][] };
type ItfState = Record<string, unknown> & { "#meta": { index: number } };

function num(v: unknown): number {
  return Number((v as ItfBigInt)["#bigint"]);
}

function strSet(v: unknown): Set<string> {
  return new Set(((v as ItfSet<string>)["#set"] ?? []).map(String));
}

function intList(v: unknown): number[] {
  return Array.isArray(v) ? v.map(num) : [];
}

function intMap<V>(v: unknown, decode: (raw: unknown) => V): Map<number, V> {
  const entries = (v as ItfMap<unknown>)["#map"] ?? [];
  return new Map(entries.map(([k, val]) => [num(k), decode(val)]));
}

function assertSetsEqual(actual: Set<string>, expected: Set<string>, label: string): void {
  expect([...actual].sort(), label).toEqual([...expected].sort());
}

function assertQuintInvariants(state: ItfState): void {
  const idx = state["#meta"].index;
  const parentHead = num(state.parentHead);
  const parentSharedVersion = num(state.parentSharedVersion);
  const parentDirty = state.parentDirty === true;
  const parentStagingDirty = state.parentStagingDirty === true;
  const parentFiles = strSet(state.parentFiles);
  const lockQueue = intList(state.lockQueue);
  const waitingMode = intMap(state.waitingMode, String);
  const lastQueueHead = num(state.lastQueueHead);
  const wtGen = intMap(state.wtGen, num);
  const wtBase = intMap(state.wtBase, num);
  const wtBaseSharedVersion = intMap(state.wtBaseSharedVersion, num);
  const wtCommits = intMap(state.wtCommits, num);
  const wtReaped = intMap(state.wtReaped, (v) => v === true);
  const preMergeParentHead = num(state.preMergeParentHead);
  const preMergeParentSharedVersion = num(state.preMergeParentSharedVersion);
  const preMergeParentFiles = strSet(state.preMergeParentFiles);
  const preMergeParentDirty = state.preMergeParentDirty === true;
  const preMergeWtReaped = intMap(state.preMergeWtReaped, (v) => v === true);
  const lastAction = String(state.lastAction);
  const lastWorker = num(state.lastWorker);
  const lastStrategy = String(state.lastStrategy);
  const lastOutcome = String(state.lastOutcome);

  // invTypeOk
  expect(parentHead, `step ${idx} parentHead`).toBeGreaterThanOrEqual(0);
  expect(parentSharedVersion, `step ${idx} parentSharedVersion`).toBeGreaterThanOrEqual(0);
  for (const w of [1, 2]) {
    expect(wtGen.get(w)!, `step ${idx} wtGen[${w}]`).toBeGreaterThanOrEqual(1);
    expect(wtBase.get(w)!, `step ${idx} wtBase[${w}]`).toBeGreaterThanOrEqual(0);
    expect(wtBase.get(w)!, `step ${idx} wtBase[${w}] <= parentHead`).toBeLessThanOrEqual(
      parentHead,
    );
    expect(
      wtBaseSharedVersion.get(w)!,
      `step ${idx} wtBaseSharedVersion[${w}]`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      wtBaseSharedVersion.get(w)!,
      `step ${idx} wtBaseSharedVersion[${w}] <= parentSharedVersion`,
    ).toBeLessThanOrEqual(parentSharedVersion);
    expect(wtCommits.get(w)!, `step ${idx} wtCommits[${w}]`).toBeGreaterThanOrEqual(0);
  }

  // invFifoLockQueue
  expect(lockQueue.length, `step ${idx} lockQueue length`).toBe(waitingMode.size);
  expect([...new Set(lockQueue)].sort(), `step ${idx} lockQueue bijection`).toEqual(
    [...waitingMode.keys()].sort(),
  );
  for (const w of lockQueue) {
    expect([1, 2], `step ${idx} queued worker`).toContain(w);
    expect(["ff-only", "squash"], `step ${idx} queued mode`).toContain(waitingMode.get(w));
  }
  if (lastAction === "executeMerge") {
    expect(lastWorker, `step ${idx} executeMerge popped head`).toBe(lastQueueHead);
    expect([1, 2]).toContain(lastQueueHead);
  } else {
    expect(lastQueueHead, `step ${idx} non-executeMerge lastQueueHead`).toBe(0);
  }

  // invParentNeverLeftHalfMerged
  expect(parentStagingDirty, `step ${idx} staging must never remain dirty`).toBe(false);

  // invParentCleanAfterFailedMerge
  if (
    [
      "no_worktree",
      "dirty_worktree",
      "no_commits",
      "dirty_target",
      "needs_rebase",
      "merge_conflict",
    ].includes(lastOutcome)
  ) {
    expect(parentStagingDirty, `step ${idx} failed merge staging clean`).toBe(false);
    expect(parentHead, `step ${idx} failed merge preserves parentHead`).toBe(preMergeParentHead);
    expect(parentSharedVersion, `step ${idx} failed merge preserves parentSharedVersion`).toBe(
      preMergeParentSharedVersion,
    );
    assertSetsEqual(parentFiles, preMergeParentFiles, `step ${idx} failed merge parentFiles`);
    expect(parentDirty, `step ${idx} failed merge preserves parentDirty`).toBe(preMergeParentDirty);
  }

  // invFailedMergePreservesWorktree
  if (
    ["dirty_worktree", "no_commits", "dirty_target", "needs_rebase", "merge_conflict"].includes(
      lastOutcome,
    )
  ) {
    expect([1, 2], `step ${idx} failed merge worker`).toContain(lastWorker);
    expect(wtReaped.get(lastWorker), `step ${idx} failed merge keeps wt`).toBe(false);
    expect(wtReaped.get(lastWorker), `step ${idx} wtReaped unchanged`).toBe(
      preMergeWtReaped.get(lastWorker),
    );
  }

  // invMergeNoneNeverMutatesParent
  if (lastAction === "mergeNone") {
    expect([1, 2]).toContain(lastWorker);
    expect(wtReaped.get(lastWorker), `step ${idx} mergeNone reaps wt`).toBe(true);
    expect(parentHead, `step ${idx} mergeNone preserves parentHead`).toBe(preMergeParentHead);
    expect(parentSharedVersion, `step ${idx} mergeNone preserves parentSharedVersion`).toBe(
      preMergeParentSharedVersion,
    );
    assertSetsEqual(parentFiles, preMergeParentFiles, `step ${idx} mergeNone parentFiles`);
    expect(parentDirty, `step ${idx} mergeNone preserves parentDirty`).toBe(preMergeParentDirty);
  }

  // invCleanMergeAdvancesParentAndSealsWorktree
  if (lastOutcome === "ok" && (lastStrategy === "ff-only" || lastStrategy === "squash")) {
    expect([1, 2]).toContain(lastWorker);
    expect(parentHead, `step ${idx} clean merge advances parentHead`).toBeGreaterThan(
      preMergeParentHead,
    );
    expect(wtReaped.get(lastWorker), `step ${idx} clean merge reaps wt`).toBe(true);
    expect(parentStagingDirty, `step ${idx} clean merge staging clean`).toBe(false);
    expect(parentDirty, `step ${idx} clean merge parent clean`).toBe(false);
  }
}

interface QueuedLockHandle {
  readonly worker: number;
  readonly mode: "ff-only" | "squash";
  readonly entered: Promise<void>;
  readonly proceed: PromiseWithResolvers<void>;
  readonly result: Promise<WorktreeMergeResult | undefined>;
}

describe("FV-5 WorktreeMerge Quint ITF action-driven replay", () => {
  it("replays every transition of worktree-merge.itf.json through real withRepoMergeLock FIFO and executeWorktreeMerge", async () => {
    const trace = JSON.parse(fs.readFileSync(tracePath, "utf8")) as {
      "#meta": { status: string; source: string; description: string };
      states: ItfState[];
    };
    expect(trace["#meta"].status).toBe("ok");
    expect(trace["#meta"].description).toContain("--seed=");
    expect(trace.states.length).toBeGreaterThan(30);

    // Confirm the trace exercises every core branch plus contended FIFO wakeups.
    const finalState = trace.states[trace.states.length - 1]!;
    for (const counter of [
      "ffOkCount",
      "ffNeedsRebaseCount",
      "squashOkCount",
      "squashConflictCount",
      "mergeNoneCount",
      "dirtyWorktreeCount",
      "dirtyTargetCount",
      "noCommitsCount",
      "noWorktreeCount",
      "contentionCount",
      "fifoServedCount",
      "rebaseCount",
    ]) {
      expect(num(finalState[counter]), `trace coverage for ${counter}`).toBeGreaterThanOrEqual(1);
    }
    expect(finalState.contentionSeen).toBe(true);

    const dir = makeTempDir();
    const repo = path.join(dir, "repo");
    const baseSha = initRepo(repo);

    // Maps model parentHead integer -> real Git commit SHA.
    const parentHeadShas = new Map<number, string>([[0, baseSha]]);
    const expectedParentContents = new Map<string, string>([["shared.txt", "base\n"]]);
    const parentDirtyFile = path.join(repo, "parent-dirty.txt");
    let parentAdvanceSeq = 0;

    const wtDirs: Record<number, string> = {
      1: path.join(dir, "wt-1-g1"),
      2: path.join(dir, "wt-2-g1"),
    };
    const wtBaseShas: Record<number, string> = { 1: baseSha, 2: baseSha };
    const wtEditSeq: Record<number, number> = { 1: 0, 2: 0 };
    const wtPendingEdits: Record<number, Map<string, string>> = {
      1: new Map(),
      2: new Map(),
    };
    const wtDirtyFiles: Record<number, string> = {};

    for (const w of [1, 2]) {
      addWorktree(repo, wtDirs[w]!, baseSha);
    }

    // Real FIFO lock queue backed by withRepoMergeLock itself.
    const liveQueue: QueuedLockHandle[] = [];
    const expectedFifoOrder: number[] = [];
    const actualEntryOrder: number[] = [];
    let cancelledRemaining = false;

    const counters = {
      ffOk: 0,
      ffNeedsRebase: 0,
      squashOk: 0,
      squashConflict: 0,
      mergeNone: 0,
      dirtyWorktree: 0,
      dirtyTarget: 0,
      noCommits: 0,
      noWorktree: 0,
      fifoServedWhileContended: 0,
      rebase: 0,
    };

    try {
      // Step 0: init
      assertQuintInvariants(trace.states[0]!);
      expect(head(repo)).toBe(baseSha);
      expect(status(repo)).toBe("");
      assertSnapshotEquals(readTrackedSnapshot(repo), expectedParentContents, "init");

      for (let i = 1; i < trace.states.length; i++) {
        const state = trace.states[i]!;
        assertQuintInvariants(state);

        const action = String(state.lastAction);
        const worker = num(state.lastWorker);
        const strategy = String(state.lastStrategy);
        const outcome = String(state.lastOutcome);
        const modelParentHead = num(state.parentHead);
        const modelParentDirty = state.parentDirty === true;
        const modelLockQueue = intList(state.lockQueue);
        const wtGenMap = intMap(state.wtGen, num);
        const wtBaseMap = intMap(state.wtBase, num);
        const wtCommitsMap = intMap(state.wtCommits, num);
        const wtReapedMap = intMap(state.wtReaped, (v) => v === true);

        switch (action) {
          case "spawnWorktree": {
            const gen = wtGenMap.get(worker)!;
            const wt = path.join(dir, `wt-${worker}-g${gen}`);
            const spawnSha = head(repo);
            addWorktree(repo, wt, spawnSha);
            wtDirs[worker] = wt;
            wtBaseShas[worker] = spawnSha;
            wtEditSeq[worker] = 0;
            wtPendingEdits[worker] = new Map();
            delete wtDirtyFiles[worker];
            expect(fs.existsSync(wt)).toBe(true);
            expect(status(wt)).toBe("");
            break;
          }

          case "workerEditDisjoint": {
            const wt = wtDirs[worker]!;
            const gen = wtGenMap.get(worker)!;
            wtEditSeq[worker] = (wtEditSeq[worker] ?? 0) + 1;
            const relFile = `w${worker}-g${gen}-${wtEditSeq[worker]}.txt`;
            const content = `worker ${worker} disjoint ${relFile}\n`;
            fs.writeFileSync(path.join(wt, relFile), content, "utf8");
            wtPendingEdits[worker]!.set(relFile, content);
            commitAll(wt, `w${worker} disjoint ${relFile}`);
            expect(status(wt)).toBe("");
            break;
          }

          case "workerEditShared": {
            const wt = wtDirs[worker]!;
            const gen = wtGenMap.get(worker)!;
            wtEditSeq[worker] = (wtEditSeq[worker] ?? 0) + 1;
            const relFile = `w${worker}-g${gen}-${wtEditSeq[worker]}.txt`;
            const fileContent = `worker ${worker} shared ${relFile}\n`;
            const sharedContent = `shared-w${worker}-g${gen}-${wtEditSeq[worker]}\n`;
            fs.writeFileSync(path.join(wt, relFile), fileContent, "utf8");
            fs.writeFileSync(path.join(wt, "shared.txt"), sharedContent, "utf8");
            wtPendingEdits[worker]!.set(relFile, fileContent);
            wtPendingEdits[worker]!.set("shared.txt", sharedContent);
            commitAll(wt, `w${worker} shared ${relFile}`);
            expect(status(wt)).toBe("");
            break;
          }

          case "workerDirty": {
            const wt = wtDirs[worker]!;
            const dirtyFile = path.join(wt, `dirty-${worker}.tmp`);
            fs.writeFileSync(dirtyFile, `uncommitted-${worker}\n`, "utf8");
            wtDirtyFiles[worker] = dirtyFile;
            expect(status(wt)).not.toBe("");
            break;
          }

          case "workerClean": {
            const wt = wtDirs[worker]!;
            git(wt, "restore", ".");
            git(wt, "clean", "-fd");
            delete wtDirtyFiles[worker];
            expect(status(wt)).toBe("");
            break;
          }

          case "rebaseWorker": {
            const wt = wtDirs[worker]!;
            const targetSha = head(repo);
            expect(targetSha).toBe(parentHeadShas.get(modelParentHead));
            // Keep worker's unique files and worker's shared.txt line so commits match model 1:1.
            git(wt, "rebase", "-X", "theirs", targetSha);
            wtBaseShas[worker] = targetSha;
            const ahead = Number.parseInt(git(wt, "rev-list", "--count", `${targetSha}..HEAD`), 10);
            expect(ahead, `step ${i} rebase commit count for worker ${worker}`).toBe(
              wtCommitsMap.get(worker),
            );
            expect(status(wt)).toBe("");
            counters.rebase += 1;
            break;
          }

          case "parentAdvanceNonConflicting": {
            parentAdvanceSeq += 1;
            const nextParentTxt = `${expectedParentContents.get("parent.txt") ?? ""}parent-${parentAdvanceSeq}\n`;
            fs.writeFileSync(path.join(repo, "parent.txt"), nextParentTxt, "utf8");
            expectedParentContents.set("parent.txt", nextParentTxt);
            const newSha = commitAll(repo, `parent non-conflicting ${parentAdvanceSeq}`);
            parentHeadShas.set(modelParentHead, newSha);
            expect(status(repo)).toBe("");
            break;
          }

          case "parentAdvanceConflicting": {
            parentAdvanceSeq += 1;
            const nextSharedTxt = `shared-parent-${parentAdvanceSeq}\n`;
            fs.writeFileSync(path.join(repo, "shared.txt"), nextSharedTxt, "utf8");
            expectedParentContents.set("shared.txt", nextSharedTxt);
            const newSha = commitAll(repo, `parent conflicting ${parentAdvanceSeq}`);
            parentHeadShas.set(modelParentHead, newSha);
            expect(status(repo)).toBe("");
            break;
          }

          case "parentDirtyWork": {
            fs.writeFileSync(parentDirtyFile, `user-edit-${i}\n`, "utf8");
            expect(status(repo)).not.toBe("");
            break;
          }

          case "parentCleanWork": {
            fs.rmSync(parentDirtyFile, { force: true });
            expect(status(repo)).toBe("");
            break;
          }

          case "mergeNone": {
            const wt = wtDirs[worker]!;
            const beforeHead = head(repo);
            const beforeTree = tree(repo);
            const beforeStatus = status(repo);
            // engine.ts skips withRepoMergeLock and validateWorktreeMerge on merge="none".
            const inspected = inspectWorktreeStatus(wt, wtBaseShas[worker]);
            expect(inspected).toBeDefined();
            git(repo, "worktree", "remove", "--force", wt);
            expect(fs.existsSync(wt)).toBe(false);
            expect(head(repo), `step ${i} mergeNone head`).toBe(beforeHead);
            expect(tree(repo), `step ${i} mergeNone tree`).toBe(beforeTree);
            expect(status(repo), `step ${i} mergeNone status`).toBe(beforeStatus);
            assertSnapshotEquals(
              readTrackedSnapshot(repo),
              expectedParentContents,
              `step ${i} mergeNone`,
            );
            counters.mergeNone += 1;
            break;
          }

          case "requestMerge": {
            const mode = strategy === "ff-only" ? "ff-only" : "squash";
            const wasEmpty = liveQueue.length === 0;
            const entered = Promise.withResolvers<void>();
            const proceed = Promise.withResolvers<void>();
            const wtAtRequest = wtDirs[worker]!;
            const baseAtRequest = wtBaseShas[worker]!;
            const stepAtRequest = i;

            expectedFifoOrder.push(worker);
            // Enqueue directly onto real withRepoMergeLock so FIFO arrival order
            // is enforced by production's Promise chain.
            const result = withRepoMergeLock(repo, async () => {
              actualEntryOrder.push(worker);
              entered.resolve();
              await proceed.promise;
              if (cancelledRemaining) return undefined;
              return executeWorktreeMerge({
                repoTop: repo,
                worktreeDir: wtAtRequest,
                baseSha: baseAtRequest,
                mode,
                summary: `Replay ${mode} worker ${worker} step ${stepAtRequest}`,
                threadId: `thr_replay_${worker}`,
              });
            });

            liveQueue.push({
              worker,
              mode,
              entered: entered.promise,
              proceed,
              result,
            });

            // When this worker was first in line, wait until it actually owns the lock
            // before letting a subsequent requestMerge chain behind it.
            if (wasEmpty) {
              await entered.promise;
            }
            expect(liveQueue.map((item) => item.worker)).toEqual(modelLockQueue);
            break;
          }

          case "executeMerge": {
            expect(liveQueue.length, `step ${i} live queue non-empty`).toBeGreaterThanOrEqual(1);
            const wasContended = liveQueue.length >= 2;
            const handle = liveQueue.shift()!;
            expect(handle.worker, `step ${i} FIFO head matches model`).toBe(worker);
            expect(handle.mode, `step ${i} queued mode matches model`).toBe(strategy);
            await handle.entered;
            expect(
              actualEntryOrder[actualEntryOrder.length - 1],
              `step ${i} active lock holder is FIFO head`,
            ).toBe(worker);

            const wt = wtDirs[worker]!;
            const beforeHead = head(repo);
            const beforeTree = tree(repo);
            const beforeStatus = status(repo);
            const beforeSnapshot = readTrackedSnapshot(repo);

            // Release gate so executeWorktreeMerge (and atomic rollbackSquashMerge
            // on conflict) runs inside ONE single withRepoMergeLock critical section.
            handle.proceed.resolve();

            let mergeResult: WorktreeMergeResult | undefined;
            let caught: unknown;
            try {
              mergeResult = await handle.result;
            } catch (err) {
              caught = err;
            }

            // If another worker was queued behind this one, verify real FIFO wakeup.
            if (wasContended) {
              await liveQueue[0]!.entered;
              expect(
                actualEntryOrder[actualEntryOrder.length - 1],
                `step ${i} next waiter acquired lock in FIFO order`,
              ).toBe(liveQueue[0]!.worker);
              counters.fifoServedWhileContended += 1;
            }

            if (outcome === "ok") {
              expect(caught, `step ${i} clean merge should not throw`).toBeUndefined();
              expect(mergeResult).toBeDefined();
              expect(mergeResult!.mode).toBe(handle.mode);
              expect(mergeResult!.previousHead).toBe(beforeHead);
              expect(mergeResult!.landedSha).toBe(head(repo));
              expect(mergeResult!.landedSha).not.toBe(beforeHead);
              expect(mergeResult!.commitsMerged).toBe(wtCommitsMap.get(worker));
              expect(status(repo)).toBe("");
              expect(fs.existsSync(squashMsgPath(repo))).toBe(false);

              for (const [relFile, content] of wtPendingEdits[worker]!) {
                expectedParentContents.set(relFile, content);
              }
              assertSnapshotEquals(
                readTrackedSnapshot(repo),
                expectedParentContents,
                `step ${i} clean ${handle.mode} merge`,
              );

              parentHeadShas.set(modelParentHead, mergeResult!.landedSha);
              git(repo, "worktree", "remove", "--force", wt);
              expect(fs.existsSync(wt)).toBe(false);
              if (handle.mode === "ff-only") counters.ffOk += 1;
              else counters.squashOk += 1;
            } else {
              expect(mergeResult, `step ${i} failed merge returns no result`).toBeUndefined();
              expect(caught, `step ${i} expected WorktreeMergeError(${outcome})`).toBeInstanceOf(
                WorktreeMergeError,
              );
              expect((caught as WorktreeMergeError).code).toBe(outcome);
              expect(head(repo), `step ${i} failed merge preserves HEAD`).toBe(beforeHead);
              expect(tree(repo), `step ${i} failed merge preserves tree`).toBe(beforeTree);
              expect(status(repo), `step ${i} failed merge preserves status`).toBe(beforeStatus);
              expect(
                fs.existsSync(squashMsgPath(repo)),
                `step ${i} failed merge leaves no SQUASH_MSG`,
              ).toBe(false);
              assertSnapshotEquals(
                readTrackedSnapshot(repo),
                beforeSnapshot,
                `step ${i} failed merge (${outcome})`,
              );

              if (outcome === "no_worktree") {
                expect(fs.existsSync(wt)).toBe(false);
                counters.noWorktree += 1;
              } else {
                expect(fs.existsSync(wt)).toBe(true);
                expect(worktreePaths(repo)).toContain(fs.realpathSync(wt));
                if (outcome === "dirty_worktree") counters.dirtyWorktree += 1;
                else if (outcome === "no_commits") counters.noCommits += 1;
                else if (outcome === "dirty_target") {
                  expect(fs.existsSync(parentDirtyFile)).toBe(true);
                  counters.dirtyTarget += 1;
                } else if (outcome === "needs_rebase") counters.ffNeedsRebase += 1;
                else if (outcome === "merge_conflict") counters.squashConflict += 1;
              }
            }
            expect(liveQueue.map((item) => item.worker)).toEqual(modelLockQueue);
            break;
          }

          default:
            throw new Error(`Unknown ITF action: ${action}`);
        }

        // Cross-check real Git state against model state after EVERY transition.
        expect(head(repo), `step ${i} parentHead matches model`).toBe(
          parentHeadShas.get(modelParentHead),
        );
        if (!modelParentDirty) {
          expect(status(repo), `step ${i} parent clean after ${action}`).toBe("");
        } else {
          expect(status(repo), `step ${i} parent dirty as modeled after ${action}`).not.toBe("");
        }
        assertSnapshotEquals(
          readTrackedSnapshot(repo),
          expectedParentContents,
          `step ${i} tracked snapshot after ${action}`,
        );
        for (const w of [1, 2]) {
          expect(fs.existsSync(wtDirs[w]!), `step ${i} wt[${w}] existence`).toBe(
            !wtReapedMap.get(w),
          );
          if (!wtReapedMap.get(w)) {
            expect(wtBaseShas[w], `step ${i} wtBase[${w}]`).toBe(
              parentHeadShas.get(wtBaseMap.get(w)!),
            );
          }
        }
      }
    } finally {
      // Drain any workers still queued at end of trace cleanly.
      cancelledRemaining = true;
      const pendingResults = liveQueue.map((h) => {
        h.proceed.resolve();
        return h.result;
      });
      await Promise.allSettled(pendingResults);
    }

    // Verify exact global FIFO ordering across every requestMerge in the trace.
    expect(actualEntryOrder).toEqual(expectedFifoOrder);
    expect(counters.fifoServedWhileContended).toBeGreaterThanOrEqual(1);
    expect(counters.ffOk).toBeGreaterThanOrEqual(1);
    expect(counters.ffNeedsRebase).toBeGreaterThanOrEqual(1);
    expect(counters.squashOk).toBeGreaterThanOrEqual(1);
    expect(counters.squashConflict).toBeGreaterThanOrEqual(1);
    expect(counters.mergeNone).toBeGreaterThanOrEqual(1);
    expect(counters.dirtyWorktree).toBeGreaterThanOrEqual(1);
    expect(counters.dirtyTarget).toBeGreaterThanOrEqual(1);
    expect(counters.noCommits).toBeGreaterThanOrEqual(1);
    expect(counters.noWorktree).toBeGreaterThanOrEqual(1);
    expect(counters.rebase).toBeGreaterThanOrEqual(1);
  });

  it("returns commitsMerged=0 without advancing HEAD on net-empty-diff squash (worktree-git.ts:551-558)", async () => {
    const dir = makeTempDir();
    const repo = path.join(dir, "repo");
    const baseSha = initRepo(repo);
    const wt = path.join(dir, "wt-noop");
    addWorktree(repo, wt, baseSha);

    fs.writeFileSync(path.join(wt, "temp.txt"), "added\n", "utf8");
    const addedSha = commitAll(wt, "add temp");
    git(wt, "revert", "--no-edit", addedSha);
    expect(status(wt)).toBe("");

    const result = await executeWorktreeMergeLocked({
      repoTop: repo,
      worktreeDir: wt,
      baseSha,
      mode: "squash",
      summary: "Net empty squash",
      threadId: "thr_noop_squash",
    });

    expect(result).toEqual({
      mode: "squash",
      landedSha: baseSha,
      previousHead: baseSha,
      commitsMerged: 0,
    });
    expect(head(repo)).toBe(baseSha);
    expect(status(repo)).toBe("");
    expect(fs.existsSync(squashMsgPath(repo))).toBe(false);
    assertSnapshotEquals(
      readTrackedSnapshot(repo),
      new Map([["shared.txt", "base\n"]]),
      "net-empty squash",
    );
  });

  it("serializes concurrent lock callers across canonicalized symlink paths and errors", async () => {
    const dir = makeTempDir();
    const repo = path.join(dir, "repo");
    const repoLink = path.join(dir, "repo-symlink");
    initRepo(repo);
    fs.symlinkSync(repo, repoLink, "dir");

    let active = 0;
    let maxActive = 0;
    const events: string[] = [];

    const tasks = [
      withRepoMergeLock(repo, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push("enter-1");
        await new Promise((r) => setTimeout(r, 25));
        events.push("exit-1");
        active -= 1;
        throw new Error("boom-1");
      }),
      withRepoMergeLock(repoLink, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push("enter-2");
        await new Promise((r) => setTimeout(r, 15));
        events.push("exit-2");
        active -= 1;
        return "ok-2";
      }),
      withRepoMergeLock(repo, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push("enter-3");
        events.push("exit-3");
        active -= 1;
        return "ok-3";
      }),
    ];

    const settled = await Promise.allSettled(tasks);
    expect(maxActive).toBe(1);
    expect(events).toEqual(["enter-1", "exit-1", "enter-2", "exit-2", "enter-3", "exit-3"]);
    expect(settled[0]!.status).toBe("rejected");
    expect(settled[1]).toEqual({ status: "fulfilled", value: "ok-2" });
    expect(settled[2]).toEqual({ status: "fulfilled", value: "ok-3" });
  });

  it("serializes concurrent clean and conflicting squash merges without corrupting parent or reaping conflict worktree", async () => {
    const dir = makeTempDir();
    const repo = path.join(dir, "repo");
    const baseSha = initRepo(repo);
    const wtClean = path.join(dir, "wt-clean");
    const wtConflict = path.join(dir, "wt-conflict");
    addWorktree(repo, wtClean, baseSha);
    addWorktree(repo, wtConflict, baseSha);

    fs.writeFileSync(path.join(repo, "shared.txt"), "parent-line\n", "utf8");
    commitAll(repo, "parent change");

    fs.writeFileSync(path.join(wtClean, "clean.txt"), "clean-content\n", "utf8");
    commitAll(wtClean, "clean commit");

    fs.writeFileSync(path.join(wtConflict, "shared.txt"), "conflict-line\n", "utf8");
    commitAll(wtConflict, "conflict commit");

    const [cleanRes, conflictRes] = await Promise.allSettled([
      executeWorktreeMergeLocked({
        repoTop: repo,
        worktreeDir: wtClean,
        baseSha,
        mode: "squash",
        summary: "Clean squash",
        threadId: "thr_clean",
      }),
      executeWorktreeMergeLocked({
        repoTop: repo,
        worktreeDir: wtConflict,
        baseSha,
        mode: "squash",
        summary: "Conflicting squash",
        threadId: "thr_conflict",
      }),
    ]);

    expect(cleanRes.status).toBe("fulfilled");
    expect(conflictRes.status).toBe("rejected");
    if (conflictRes.status === "rejected") {
      expect(conflictRes.reason).toBeInstanceOf(WorktreeMergeError);
      expect((conflictRes.reason as WorktreeMergeError).code).toBe("merge_conflict");
    }
    assertSnapshotEquals(
      readTrackedSnapshot(repo),
      new Map([
        ["clean.txt", "clean-content\n"],
        ["shared.txt", "parent-line\n"],
      ]),
      "concurrent clean+conflict squash",
    );
    expect(status(repo)).toBe("");
    expect(fs.existsSync(squashMsgPath(repo))).toBe(false);
    expect(fs.existsSync(wtConflict)).toBe(true);
    expect(worktreePaths(repo)).toContain(fs.realpathSync(wtConflict));
  });

  it("serializes concurrent ff-only and squash merges from the same base cleanly", async () => {
    const dir = makeTempDir();
    const repo = path.join(dir, "repo");
    const baseSha = initRepo(repo);
    const wtFf = path.join(dir, "wt-ff");
    const wtSquash = path.join(dir, "wt-squash");
    addWorktree(repo, wtFf, baseSha);
    addWorktree(repo, wtSquash, baseSha);

    fs.writeFileSync(path.join(wtFf, "ff.txt"), "ff-content\n", "utf8");
    const ffSha = commitAll(wtFf, "ff commit");
    fs.writeFileSync(path.join(wtSquash, "sq.txt"), "sq-content\n", "utf8");
    commitAll(wtSquash, "sq commit");

    const [ffRes, sqRes] = await Promise.allSettled([
      executeWorktreeMergeLocked({
        repoTop: repo,
        worktreeDir: wtFf,
        baseSha,
        mode: "ff-only",
        summary: "FF merge",
        threadId: "thr_ff",
      }),
      executeWorktreeMergeLocked({
        repoTop: repo,
        worktreeDir: wtSquash,
        baseSha,
        mode: "squash",
        summary: "Squash merge",
        threadId: "thr_sq",
      }),
    ]);

    expect(ffRes.status).toBe("fulfilled");
    if (ffRes.status === "fulfilled") {
      expect(ffRes.value.landedSha).toBe(ffSha);
    }
    expect(sqRes.status).toBe("fulfilled");
    assertSnapshotEquals(
      readTrackedSnapshot(repo),
      new Map([
        ["ff.txt", "ff-content\n"],
        ["shared.txt", "base\n"],
        ["sq.txt", "sq-content\n"],
      ]),
      "concurrent ff-only+squash",
    );
    expect(status(repo)).toBe("");
    expect(fs.existsSync(squashMsgPath(repo))).toBe(false);
  });

  it("rejects ff-only with needs_rebase when sibling merge already advanced parent HEAD", async () => {
    const dir = makeTempDir();
    const repo = path.join(dir, "repo");
    const baseSha = initRepo(repo);
    const wtFirst = path.join(dir, "wt-first");
    const wtSecond = path.join(dir, "wt-second");
    addWorktree(repo, wtFirst, baseSha);
    addWorktree(repo, wtSecond, baseSha);

    fs.writeFileSync(path.join(wtFirst, "first.txt"), "first\n", "utf8");
    commitAll(wtFirst, "first commit");
    fs.writeFileSync(path.join(wtSecond, "second.txt"), "second\n", "utf8");
    commitAll(wtSecond, "second commit");

    const [firstRes, secondRes] = await Promise.allSettled([
      executeWorktreeMergeLocked({
        repoTop: repo,
        worktreeDir: wtFirst,
        baseSha,
        mode: "ff-only",
        summary: "First ff",
        threadId: "thr_first",
      }),
      executeWorktreeMergeLocked({
        repoTop: repo,
        worktreeDir: wtSecond,
        baseSha,
        mode: "ff-only",
        summary: "Second ff",
        threadId: "thr_second",
      }),
    ]);

    expect(firstRes.status).toBe("fulfilled");
    expect(secondRes.status).toBe("rejected");
    if (secondRes.status === "rejected") {
      expect(secondRes.reason).toBeInstanceOf(WorktreeMergeError);
      expect((secondRes.reason as WorktreeMergeError).code).toBe("needs_rebase");
    }
    assertSnapshotEquals(
      readTrackedSnapshot(repo),
      new Map([
        ["first.txt", "first\n"],
        ["shared.txt", "base\n"],
      ]),
      "concurrent ff-only needs_rebase",
    );
    expect(status(repo)).toBe("");
    expect(fs.existsSync(wtSecond)).toBe(true);
  });
});
