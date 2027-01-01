import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ThreadWorktreeStatus, WorktreeMergeMode } from "@pitchfork/core";

const repoMergeQueues = new Map<string, Promise<void>>();

function canonicalRepoKey(repoTop: string): string {
  try {
    return fs.realpathSync(repoTop);
  } catch {
    return path.resolve(repoTop);
  }
}

/**
 * Serializes merge, reset, clean, and rollback operations targeting the same
 * parent repository so concurrent landings cannot interleave destructive Git
 * cleanup (such as `git reset --hard HEAD` / `git clean -fd`).
 */
export async function withRepoMergeLock<T>(repoTop: string, fn: () => Promise<T> | T): Promise<T> {
  const key = canonicalRepoKey(repoTop);
  const prev = repoMergeQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => next);
  repoMergeQueues.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoMergeQueues.get(key) === tail) {
      repoMergeQueues.delete(key);
    }
  }
}

const STATUS_TIMEOUT_MS = 2_500;
const MERGE_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CHANGED_FILES = 50;
const MAX_DIFF_STAT_CHARS = 2_000;

export type WorktreeMergeErrorCode =
  | "no_worktree"
  | "dirty_worktree"
  | "no_commits"
  | "dirty_target"
  | "needs_rebase"
  | "merge_conflict"
  | "merge_failed";

export class WorktreeMergeError extends Error {
  readonly code: WorktreeMergeErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: WorktreeMergeErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "WorktreeMergeError";
    this.code = code;
    this.details = { code, ...details };
  }
}

export interface WorktreeMergeResult {
  readonly mode: Exclude<WorktreeMergeMode, "none">;
  readonly landedSha: string;
  readonly previousHead: string;
  readonly commitsMerged: number;
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = STATUS_TIMEOUT_MS,
  extraArgs: readonly string[] = [],
): string {
  return execFileSync(
    "git",
    [
      "--literal-pathspecs",
      "--no-optional-locks",
      "-c",
      "core.hooksPath=/dev/null",
      ...extraArgs,
      ...args,
    ],
    {
      cwd,
      timeout: timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_NO_LAZY_FETCH: "1",
        LC_ALL: "C",
      },
    },
  );
}

function tryGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = STATUS_TIMEOUT_MS,
): string | undefined {
  try {
    return runGit(cwd, args, timeoutMs);
  } catch {
    return undefined;
  }
}

function parsePorcelainZ(raw: string): {
  readonly dirty: boolean;
  readonly untracked: string[];
  readonly allPaths: string[];
} {
  if (!raw) return { dirty: false, untracked: [], allPaths: [] };
  const parts = raw.split("\0");
  const untracked: string[] = [];
  const allPaths: string[] = [];
  let i = 0;
  while (i < parts.length) {
    const entry = parts[i++];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (status.includes("R") || status.includes("C")) {
      // Rename/copy emits a second NUL-terminated original path entry.
      i++;
    }
    if (filePath) {
      allPaths.push(filePath);
      if (status === "??") {
        untracked.push(filePath);
      }
    }
  }
  return { dirty: allPaths.length > 0, untracked, allPaths };
}

function parseNulPaths(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split("\0").filter(Boolean);
}

function resolveEffectiveBase(worktreeDir: string, baseSha?: string): string | undefined {
  if (baseSha && /^[0-9a-f]{40,64}$/.test(baseSha)) {
    return baseSha;
  }
  const reflog = tryGit(worktreeDir, ["reflog", "show", "--format=%H", "HEAD"]);
  const oldest = reflog?.trim().split("\n").at(-1)?.trim();
  return oldest && /^[0-9a-f]{40,64}$/.test(oldest) ? oldest : undefined;
}

/**
 * Computes compact, safe Git worktree status metadata for `thread_read(detail: "summary")`
 * and supervisor wakeup notices. Returns `undefined` cleanly if the worktree does not
 * exist, has been reaped, or is not a valid Git checkout.
 */
export function inspectWorktreeStatus(
  worktreeDir: string,
  baseSha?: string,
): ThreadWorktreeStatus | undefined {
  if (!worktreeDir || !fs.existsSync(worktreeDir)) return undefined;
  const headSha = tryGit(worktreeDir, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim();
  if (!headSha) return undefined;

  const porcelainRaw = tryGit(worktreeDir, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (porcelainRaw === undefined) return undefined;

  const { dirty, untracked, allPaths } = parsePorcelainZ(porcelainRaw);
  const effectiveBase = baseSha && /^[0-9a-f]{40,64}$/.test(baseSha) ? baseSha : undefined;

  let aheadOfBase = 0;
  if (effectiveBase && effectiveBase !== headSha) {
    const countRaw = tryGit(worktreeDir, ["rev-list", "--count", `${effectiveBase}..${headSha}`]);
    const parsed = countRaw !== undefined ? Number.parseInt(countRaw.trim(), 10) : Number.NaN;
    aheadOfBase = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  let trackedChanged: string[];
  let diffStat = "";
  if (effectiveBase) {
    if (dirty) {
      trackedChanged = parseNulPaths(
        tryGit(worktreeDir, ["diff", "--name-only", "-z", effectiveBase]),
      );
      diffStat = (tryGit(worktreeDir, ["diff", "--stat", effectiveBase]) ?? "").trim();
    } else if (aheadOfBase > 0) {
      const range = `${effectiveBase}..${headSha}`;
      trackedChanged = parseNulPaths(tryGit(worktreeDir, ["diff", "--name-only", "-z", range]));
      diffStat = (tryGit(worktreeDir, ["diff", "--stat", range]) ?? "").trim();
    } else {
      trackedChanged = [];
    }
  } else {
    trackedChanged = dirty
      ? parseNulPaths(tryGit(worktreeDir, ["diff", "--name-only", "-z", "HEAD"]))
      : [];
    diffStat = dirty ? (tryGit(worktreeDir, ["diff", "--stat", "HEAD"]) ?? "").trim() : "";
  }

  const changedSet = new Set<string>(trackedChanged);
  for (const file of untracked) changedSet.add(file);
  if (changedSet.size === 0 && dirty) {
    for (const file of allPaths) changedSet.add(file);
  }
  const changedFiles = Array.from(changedSet).slice(0, MAX_CHANGED_FILES);

  if (untracked.length > 0) {
    const untrackedNote = `${untracked.length} untracked file${untracked.length === 1 ? "" : "s"}`;
    diffStat = diffStat ? `${diffStat}\n${untrackedNote}` : untrackedNote;
  }
  if (diffStat.length > MAX_DIFF_STAT_CHARS) {
    diffStat = `${diffStat.slice(0, MAX_DIFF_STAT_CHARS)}\n… [truncated]`;
  }

  return {
    path: worktreeDir,
    ...(effectiveBase !== undefined ? { baseSha: effectiveBase } : {}),
    headSha,
    dirty,
    aheadOfBase,
    diffStat,
    changedFiles,
  };
}

/**
 * Formats a concise tag for `[System event: ...]` wakeup notices so supervisors
 * know worktree commit cleanliness immediately without shelling out.
 */
export function formatWorktreeWakeupTag(status: ThreadWorktreeStatus): string {
  const shortSha = status.headSha ? status.headSha.slice(0, 7) : undefined;
  if (status.dirty) {
    if (status.aheadOfBase > 0 && shortSha) {
      return `[uncommitted changes, ${status.aheadOfBase} commit${status.aheadOfBase === 1 ? "" : "s"} @ ${shortSha}]`;
    }
    return "[uncommitted changes]";
  }
  if (status.aheadOfBase > 0 && shortSha) {
    const extra = status.aheadOfBase > 1 ? ` (+${status.aheadOfBase})` : "";
    return `[clean commit ${shortSha}${extra}]`;
  }
  return "[no commits, clean]";
}

interface ValidatedMergeState {
  readonly baseSha: string;
  readonly worktreeHead: string;
  readonly targetHead: string;
  readonly aheadOfBase: number;
}

export function validateWorktreeMerge(params: {
  readonly repoTop: string;
  readonly worktreeDir: string;
  readonly baseSha?: string;
  readonly mode: Exclude<WorktreeMergeMode, "none">;
  readonly threadId: string;
}): ValidatedMergeState {
  const { repoTop, worktreeDir, mode, threadId } = params;
  if (!fs.existsSync(worktreeDir)) {
    throw new WorktreeMergeError(
      "no_worktree",
      `no_worktree: managed worktree for ${threadId} does not exist at ${worktreeDir}.`,
      { threadId, worktreeDir },
    );
  }

  const wtPorcelain = tryGit(
    worktreeDir,
    ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=none"],
    MERGE_TIMEOUT_MS,
  );
  if (wtPorcelain === undefined) {
    throw new WorktreeMergeError(
      "merge_failed",
      `merge_failed: unable to inspect git status for worktree ${worktreeDir}.`,
      { threadId, worktreeDir },
    );
  }
  const wtStatus = parsePorcelainZ(wtPorcelain);
  if (wtStatus.dirty) {
    throw new WorktreeMergeError(
      "dirty_worktree",
      `dirty_worktree: worktree for ${threadId} has ${wtStatus.allPaths.length} uncommitted or untracked file(s) (${wtStatus.allPaths.slice(0, 5).join(", ")}). Use thread_steer to ask the Worker to commit or clean up before landing with merge='${mode}'.`,
      {
        threadId,
        worktreeDir,
        dirtyFiles: wtStatus.allPaths.slice(0, MAX_CHANGED_FILES),
      },
    );
  }

  const worktreeHead = tryGit(worktreeDir, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim();
  if (!worktreeHead) {
    throw new WorktreeMergeError(
      "merge_failed",
      `merge_failed: worktree for ${threadId} does not have a valid HEAD commit.`,
      { threadId, worktreeDir },
    );
  }

  const baseSha = resolveEffectiveBase(worktreeDir, params.baseSha);
  if (!baseSha) {
    throw new WorktreeMergeError(
      "merge_failed",
      `merge_failed: unable to determine base revision for worktree ${threadId}.`,
      { threadId, worktreeDir, worktreeHead },
    );
  }

  let aheadOfBase = 0;
  if (worktreeHead !== baseSha) {
    const countRaw = tryGit(worktreeDir, ["rev-list", "--count", `${baseSha}..${worktreeHead}`]);
    const parsed = countRaw !== undefined ? Number.parseInt(countRaw.trim(), 10) : Number.NaN;
    aheadOfBase = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }
  if (aheadOfBase <= 0) {
    throw new WorktreeMergeError(
      "no_commits",
      `no_commits: worktree for ${threadId} has no commits ahead of base ${baseSha.slice(0, 7)} (HEAD=${worktreeHead.slice(0, 7)}). Land with merge='none' or steer the Worker to commit first.`,
      { threadId, baseSha, worktreeHead },
    );
  }

  const targetPorcelain = tryGit(
    repoTop,
    ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=none"],
    MERGE_TIMEOUT_MS,
  );
  if (targetPorcelain === undefined) {
    throw new WorktreeMergeError(
      "merge_failed",
      `merge_failed: unable to inspect parent repository status at ${repoTop}.`,
      { threadId, repoTop },
    );
  }
  const targetStatus = parsePorcelainZ(targetPorcelain);
  if (targetStatus.dirty) {
    throw new WorktreeMergeError(
      "dirty_target",
      `dirty_target: parent repository at ${repoTop} has uncommitted changes (${targetStatus.allPaths.slice(0, 5).join(", ")}). Clean or commit the parent checkout before merging.`,
      {
        threadId,
        repoTop,
        dirtyFiles: targetStatus.allPaths.slice(0, MAX_CHANGED_FILES),
      },
    );
  }

  const targetHead = tryGit(repoTop, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim();
  if (!targetHead) {
    throw new WorktreeMergeError(
      "merge_failed",
      `merge_failed: parent repository at ${repoTop} does not have a valid HEAD commit.`,
      { threadId, repoTop },
    );
  }

  if (mode === "ff-only") {
    let canFastForward = targetHead === worktreeHead;
    if (!canFastForward) {
      try {
        runGit(
          repoTop,
          ["merge-base", "--is-ancestor", targetHead, worktreeHead],
          MERGE_TIMEOUT_MS,
        );
        canFastForward = true;
      } catch {
        canFastForward = false;
      }
    }
    if (!canFastForward) {
      throw new WorktreeMergeError(
        "needs_rebase",
        `needs_rebase: parent repository moved ahead and cannot fast-forward ${threadId} (baseSha=${baseSha.slice(0, 7)}, worktreeHead=${worktreeHead.slice(0, 7)}, targetHead=${targetHead.slice(0, 7)}). Use thread_steer to rebase onto ${targetHead.slice(0, 7)} and retry thread_land.`,
        {
          threadId,
          baseSha,
          worktreeHead,
          targetHead,
          repoTop,
          worktreeDir,
        },
      );
    }
  }

  return { baseSha, worktreeHead, targetHead, aheadOfBase };
}

/**
 * Runs squash-merge rollback (`git reset --hard HEAD`, `git clean -fd`, and
 * `SQUASH_MSG` removal) serialized under the per-repo merge lock.
 */
export async function rollbackSquashMergeLocked(repoTop: string): Promise<void> {
  await withRepoMergeLock(repoTop, () => {
    rollbackSquashMerge(repoTop);
  });
}

function rollbackSquashMerge(repoTop: string): void {
  try {
    runGit(repoTop, ["reset", "--hard", "HEAD"], MERGE_TIMEOUT_MS);
  } catch {
    // best-effort rollback
  }
  try {
    runGit(repoTop, ["clean", "-fd"], MERGE_TIMEOUT_MS);
  } catch {
    // best-effort rollback
  }
  try {
    const squashMsg = tryGit(repoTop, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "SQUASH_MSG",
    ])?.trim();
    if (squashMsg && fs.existsSync(squashMsg)) {
      fs.rmSync(squashMsg, { force: true });
    }
  } catch {
    // ignore
  }
}

function buildCommitIdentityArgs(repoTop: string): string[] {
  const args: string[] = [];
  const hasName = Boolean(tryGit(repoTop, ["config", "--get", "user.name"])?.trim());
  const hasEmail = Boolean(tryGit(repoTop, ["config", "--get", "user.email"])?.trim());
  if (!hasName) args.push("-c", "user.name=Pitchfork");
  if (!hasEmail) args.push("-c", "user.email=pitchfork@local");
  args.push("-c", "commit.gpgsign=false");
  return args;
}

/**
 * Executes a validated worktree merge serialized under the per-repo merge lock.
 */
export async function executeWorktreeMergeLocked(params: {
  readonly repoTop: string;
  readonly worktreeDir: string;
  readonly baseSha?: string;
  readonly mode: Exclude<WorktreeMergeMode, "none">;
  readonly summary: string;
  readonly threadId: string;
}): Promise<WorktreeMergeResult> {
  return withRepoMergeLock(params.repoTop, () => executeWorktreeMerge(params));
}

export function executeWorktreeMerge(params: {
  readonly repoTop: string;
  readonly worktreeDir: string;
  readonly baseSha?: string;
  readonly mode: Exclude<WorktreeMergeMode, "none">;
  readonly summary: string;
  readonly threadId: string;
}): WorktreeMergeResult {
  const validated = validateWorktreeMerge(params);
  const { repoTop, worktreeDir, mode, summary, threadId } = params;

  if (mode === "ff-only") {
    if (validated.targetHead === validated.worktreeHead) {
      return {
        mode: "ff-only",
        landedSha: validated.worktreeHead,
        previousHead: validated.targetHead,
        commitsMerged: 0,
      };
    }
    try {
      runGit(repoTop, ["merge", "--ff-only", validated.worktreeHead], MERGE_TIMEOUT_MS);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorktreeMergeError(
        "needs_rebase",
        `needs_rebase: fast-forward merge failed for ${threadId} (baseSha=${validated.baseSha.slice(0, 7)}, worktreeHead=${validated.worktreeHead.slice(0, 7)}, targetHead=${validated.targetHead.slice(0, 7)}): ${detail}`,
        {
          threadId,
          baseSha: validated.baseSha,
          worktreeHead: validated.worktreeHead,
          targetHead: validated.targetHead,
          repoTop,
          worktreeDir,
        },
      );
    }
    const landedSha =
      tryGit(repoTop, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim() ?? validated.worktreeHead;
    return {
      mode: "ff-only",
      landedSha,
      previousHead: validated.targetHead,
      commitsMerged: validated.aheadOfBase,
    };
  }

  // mode === "squash"
  try {
    runGit(
      repoTop,
      ["merge", "--squash", "--no-commit", validated.worktreeHead],
      MERGE_TIMEOUT_MS,
      buildCommitIdentityArgs(repoTop),
    );
  } catch (error) {
    rollbackSquashMerge(repoTop);
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorktreeMergeError(
      "merge_conflict",
      `merge_conflict: squash merge of ${threadId} onto ${validated.targetHead.slice(0, 7)} conflicted; parent repository was left clean and worktree was preserved. Use thread_steer to rebase and resolve conflicts. (${detail})`,
      {
        threadId,
        baseSha: validated.baseSha,
        worktreeHead: validated.worktreeHead,
        targetHead: validated.targetHead,
        repoTop,
        worktreeDir,
      },
    );
  }

  const afterStatus = parsePorcelainZ(
    tryGit(
      repoTop,
      ["status", "--porcelain", "-z", "--untracked-files=normal"],
      MERGE_TIMEOUT_MS,
    ) ?? "",
  );
  if (!afterStatus.dirty) {
    rollbackSquashMerge(repoTop);
    return {
      mode: "squash",
      landedSha: validated.targetHead,
      previousHead: validated.targetHead,
      commitsMerged: 0,
    };
  }

  const cleanSummary = summary.trim().replace(/\r\n/g, "\n");
  const firstLine = (cleanSummary.split("\n")[0] ?? `Land ${threadId}`).trim().slice(0, 120);
  const body =
    cleanSummary.length > firstLine.length
      ? `${cleanSummary}\n\nPitchfork-Thread: ${threadId}`
      : `Pitchfork-Thread: ${threadId}`;

  try {
    runGit(
      repoTop,
      ["commit", "-m", firstLine, "-m", body],
      MERGE_TIMEOUT_MS,
      buildCommitIdentityArgs(repoTop),
    );
  } catch (error) {
    rollbackSquashMerge(repoTop);
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorktreeMergeError(
      "merge_failed",
      `merge_failed: failed to commit squash merge for ${threadId}; parent repository was restored cleanly. (${detail})`,
      {
        threadId,
        baseSha: validated.baseSha,
        worktreeHead: validated.worktreeHead,
        targetHead: validated.targetHead,
        repoTop,
        worktreeDir,
      },
    );
  }

  const landedSha =
    tryGit(repoTop, ["rev-parse", "--verify", "HEAD^{commit}"])?.trim() ?? validated.targetHead;
  return {
    mode: "squash",
    landedSha,
    previousHead: validated.targetHead,
    commitsMerged: validated.aheadOfBase,
  };
}
