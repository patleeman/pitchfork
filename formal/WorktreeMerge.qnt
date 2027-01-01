// -*- mode: Quint; -*-
// Formal specification of Pitchfork's Git worktree merge and per-repo FIFO
// mutex state machine (Slice FV-5).
//
// Grounded directly against:
//   - packages/runtime/src/worktree-git.ts (`withRepoMergeLock`,
//     `validateWorktreeMerge`, `executeWorktreeMerge`,
//     `executeWorktreeMergeLocked`, `rollbackSquashMerge`)
//   - packages/runtime/src/engine.ts (`landThread` merge="none" path skipping
//     `withRepoMergeLock` and worktree merge validation)
//
// Models two managed worker worktree slots (1, 2) against a single parent repo:
//   - Exact `validateWorktreeMerge` error precedence:
//       1. no_worktree -> 2. dirty_worktree -> 3. no_commits ->
//       4. dirty_target -> 5. needs_rebase (ff-only)
//   - Strict FIFO per-repo mutex (`lockQueue: List[int]`, `waitingMode`) matching
//     `withRepoMergeLock`'s Promise chaining (`tail = prev.then(() => next)`):
//     only `lockQueue.head()` may acquire and execute next.
//   - Atomic single-critical-section squash conflict rollback matching
//     `executeWorktreeMergeLocked`: `rollbackSquashMerge` runs inside the `catch`
//     block before `withRepoMergeLock` releases, leaving `parentStagingDirty == false`,
//     parent HEAD/files/dirty state unchanged, and the worktree un-reaped.
//   - Exact per-file conflict tracking (`shared.txt` vs disjoint worker files)
//     so `squash` conflicts correspond faithfully to real Git content conflicts.
//   - `merge: "none"` archiving/reaping the worktree without acquiring the merge
//     lock or mutating the parent repository (even if parent or worktree is dirty).
//   - `spawnWorktree` creating a fresh generation at current clean parent HEAD
//     after a worktree is landed or archived.
//
// Zero-commit / empty-diff note (worktree-git.ts:484-490, 551-558):
//   In live code, `ff-only` with `targetHead === worktreeHead` or `squash` with
//   `!afterStatus.dirty` (e.g. a net-empty reverted commit) returns
//   `commitsMerged: 0` without advancing parent HEAD (and cleans `SQUASH_MSG` for
//   squash). In this model every `workerEditDisjoint` / `workerEditShared` adds a
//   unique non-empty file, so `wtCommits > 0` always produces a non-empty diff
//   and `targetHead !== worktreeHead`, guaranteeing `parentHead > preMergeParentHead`
//   on every clean merge. The zero-commit squash path is covered directly by a
//   dedicated unit test in `worktree-merge-quint-replay.test.ts`.

module WorktreeMerge {
  // ---- Domain constants ----
  pure val WORKERS: Set[int] = Set(1, 2)
  pure val LOCKED_MODES: Set[str] = Set("ff-only", "squash")

  // ---- Parent repository state ----
  var parentHead: int
  var parentSharedVersion: int
  var parentDirty: bool
  var parentStagingDirty: bool
  var parentFiles: Set[str]

  // ---- Per-worker worktree state (keys: 1, 2) ----
  var wtGen: int -> int
  var wtBase: int -> int
  var wtBaseSharedVersion: int -> int
  var wtCommits: int -> int
  var wtTouchedShared: int -> bool
  var wtDirty: int -> bool
  var wtReaped: int -> bool

  // ---- Per-repo FIFO merge lock state ----
  var lockQueue: List[int]     // strict FIFO arrival queue matching withRepoMergeLock
  var waitingMode: int -> str  // queued workers -> "ff-only" | "squash"
  var lastQueueHead: int       // head popped on last executeMerge (0 otherwise)

  // ---- Pre-merge snapshot for strict safety invariants ----
  var preMergeParentHead: int
  var preMergeParentSharedVersion: int
  var preMergeParentFiles: Set[str]
  var preMergeParentDirty: bool
  var preMergeWtReaped: int -> bool

  // ---- Coverage counters ----
  var ffOkCount: int
  var ffNeedsRebaseCount: int
  var squashOkCount: int
  var squashConflictCount: int
  var mergeNoneCount: int
  var dirtyWorktreeCount: int
  var dirtyTargetCount: int
  var noCommitsCount: int
  var noWorktreeCount: int
  var contentionCount: int
  var fifoServedCount: int
  var contentionSeen: bool
  var rebaseCount: int

  // ---- Action metadata for deterministic ITF replay ----
  var lastAction: str
  var lastWorker: int
  var lastStrategy: str
  var lastOutcome: str

  // ---- Pure helpers ----
  pure def removeKey(m: int -> str, k: int): int -> str =
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))

  pure def listToSet(xs: List[int]): Set[int] =
    xs.foldl(Set(), (acc, x) => acc.union(Set(x)))

  pure def workerFile(w: int): str =
    if (w == 1) "w1" else "w2"

  // ---- Initial state ----
  action init = all {
    parentHead' = 0,
    parentSharedVersion' = 0,
    parentDirty' = false,
    parentStagingDirty' = false,
    parentFiles' = Set("base"),
    wtGen' = Map(1 -> 1, 2 -> 1),
    wtBase' = Map(1 -> 0, 2 -> 0),
    wtBaseSharedVersion' = Map(1 -> 0, 2 -> 0),
    wtCommits' = Map(1 -> 0, 2 -> 0),
    wtTouchedShared' = Map(1 -> false, 2 -> false),
    wtDirty' = Map(1 -> false, 2 -> false),
    wtReaped' = Map(1 -> false, 2 -> false),
    lockQueue' = [],
    waitingMode' = Map(),
    lastQueueHead' = 0,
    preMergeParentHead' = 0,
    preMergeParentSharedVersion' = 0,
    preMergeParentFiles' = Set("base"),
    preMergeParentDirty' = false,
    preMergeWtReaped' = Map(1 -> false, 2 -> false),
    ffOkCount' = 0,
    ffNeedsRebaseCount' = 0,
    squashOkCount' = 0,
    squashConflictCount' = 0,
    mergeNoneCount' = 0,
    dirtyWorktreeCount' = 0,
    dirtyTargetCount' = 0,
    noCommitsCount' = 0,
    noWorktreeCount' = 0,
    contentionCount' = 0,
    fifoServedCount' = 0,
    contentionSeen' = false,
    rebaseCount' = 0,
    lastAction' = "init",
    lastWorker' = 0,
    lastStrategy' = "none",
    lastOutcome' = "init",
  }

  // ---- Worktree lifecycle actions ----

  // Spawns a fresh managed worktree for a previously reaped worker slot at current parent HEAD.
  action spawnWorktree(w: int): bool = all {
    WORKERS.contains(w),
    not(waitingMode.keys().contains(w)),
    wtReaped.get(w),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen.put(w, wtGen.get(w) + 1),
    wtBase' = wtBase.put(w, parentHead),
    wtBaseSharedVersion' = wtBaseSharedVersion.put(w, parentSharedVersion),
    wtCommits' = wtCommits.put(w, 0),
    wtTouchedShared' = wtTouchedShared.put(w, false),
    wtDirty' = wtDirty.put(w, false),
    wtReaped' = wtReaped.put(w, false),
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "spawnWorktree",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // Worker commits a change touching only its own unique file (never conflicts on squash).
  action workerEditDisjoint(w: int): bool = all {
    WORKERS.contains(w),
    not(wtReaped.get(w)),
    not(wtDirty.get(w)),
    not(waitingMode.keys().contains(w)),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits.put(w, wtCommits.get(w) + 1),
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "workerEditDisjoint",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // Worker commits a change touching both its unique file and shared.txt.
  action workerEditShared(w: int): bool = all {
    WORKERS.contains(w),
    not(wtReaped.get(w)),
    not(wtDirty.get(w)),
    not(waitingMode.keys().contains(w)),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits.put(w, wtCommits.get(w) + 1),
    wtTouchedShared' = wtTouchedShared.put(w, true),
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "workerEditShared",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // Worker leaves uncommitted changes in its worktree.
  action workerDirty(w: int): bool = all {
    WORKERS.contains(w),
    not(wtReaped.get(w)),
    not(wtDirty.get(w)),
    not(waitingMode.keys().contains(w)),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty.put(w, true),
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "workerDirty",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // Worker cleans uncommitted changes in its worktree.
  action workerClean(w: int): bool = all {
    WORKERS.contains(w),
    not(wtReaped.get(w)),
    wtDirty.get(w),
    not(waitingMode.keys().contains(w)),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty.put(w, false),
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "workerClean",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // Worker rebases its clean worktree onto current parent HEAD.
  // Uses `-X theirs` in replay so unique worker files and worker's shared.txt
  // edits stay intact across rebase without dropping commits.
  action rebaseWorker(w: int): bool = all {
    WORKERS.contains(w),
    not(waitingMode.keys().contains(w)),
    not(wtReaped.get(w)),
    not(wtDirty.get(w)),
    parentHead > wtBase.get(w),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase.put(w, parentHead),
    wtBaseSharedVersion' = wtBaseSharedVersion.put(w, parentSharedVersion),
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount + 1,
    lastAction' = "rebaseWorker",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // ---- Parent repository actions ----

  // Parent commits a change to parent.txt only (breaks ff-only, clean for squash).
  action parentAdvanceNonConflicting: bool = all {
    not(parentDirty),
    parentHead' = parentHead + 1,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles.union(Set("parent")),
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "parentAdvanceNonConflicting",
    lastWorker' = 0,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // Parent commits a change to shared.txt (breaks ff-only and conflicts with
  // un-rebased workers that also modified shared.txt).
  action parentAdvanceConflicting: bool = all {
    not(parentDirty),
    parentHead' = parentHead + 1,
    parentSharedVersion' = parentSharedVersion + 1,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles.union(Set("shared")),
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "parentAdvanceConflicting",
    lastWorker' = 0,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // User leaves uncommitted changes in the parent checkout.
  action parentDirtyWork: bool = all {
    not(parentDirty),
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = true,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "parentDirtyWork",
    lastWorker' = 0,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // User cleans uncommitted changes in the parent checkout.
  action parentCleanWork: bool = all {
    parentDirty,
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = false,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty,
    wtReaped' = wtReaped,
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    preMergeParentHead' = preMergeParentHead,
    preMergeParentSharedVersion' = preMergeParentSharedVersion,
    preMergeParentFiles' = preMergeParentFiles,
    preMergeParentDirty' = preMergeParentDirty,
    preMergeWtReaped' = preMergeWtReaped,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "parentCleanWork",
    lastWorker' = 0,
    lastStrategy' = "none",
    lastOutcome' = "ok",
  }

  // ---- Merge actions ----

  // Mirrors engine.ts `landThread` with `merge: "none"`:
  // does NOT enter `lockQueue` / `withRepoMergeLock`, does NOT run
  // `validateWorktreeMerge`, never mutates parent HEAD/files/dirty state,
  // and seals/reaps the worktree.
  action mergeNone(w: int): bool = all {
    WORKERS.contains(w),
    not(waitingMode.keys().contains(w)),
    not(wtReaped.get(w)),
    preMergeParentHead' = parentHead,
    preMergeParentSharedVersion' = parentSharedVersion,
    preMergeParentFiles' = parentFiles,
    preMergeParentDirty' = parentDirty,
    preMergeWtReaped' = wtReaped,
    parentHead' = parentHead,
    parentSharedVersion' = parentSharedVersion,
    parentDirty' = parentDirty,
    parentStagingDirty' = parentStagingDirty,
    parentFiles' = parentFiles,
    wtGen' = wtGen,
    wtBase' = wtBase,
    wtBaseSharedVersion' = wtBaseSharedVersion,
    wtCommits' = wtCommits,
    wtTouchedShared' = wtTouchedShared,
    wtDirty' = wtDirty.put(w, false),
    wtReaped' = wtReaped.put(w, true),
    lockQueue' = lockQueue,
    waitingMode' = waitingMode,
    lastQueueHead' = 0,
    ffOkCount' = ffOkCount,
    ffNeedsRebaseCount' = ffNeedsRebaseCount,
    squashOkCount' = squashOkCount,
    squashConflictCount' = squashConflictCount,
    mergeNoneCount' = mergeNoneCount + 1,
    dirtyWorktreeCount' = dirtyWorktreeCount,
    dirtyTargetCount' = dirtyTargetCount,
    noCommitsCount' = noCommitsCount,
    noWorktreeCount' = noWorktreeCount,
    contentionCount' = contentionCount,
    fifoServedCount' = fifoServedCount,
    contentionSeen' = contentionSeen,
    rebaseCount' = rebaseCount,
    lastAction' = "mergeNone",
    lastWorker' = w,
    lastStrategy' = "none",
    lastOutcome' = "archived",
  }

  // Enqueues a worker at the tail of the FIFO `lockQueue` (matching
  // `withRepoMergeLock`'s Promise chaining). Allowed even when `wtReaped[w]`
  // is true (modeling `no_worktree` rejection).
  action requestMerge(w: int, mode: str): bool = {
    val contended = lockQueue.length() >= 1
    all {
      WORKERS.contains(w),
      LOCKED_MODES.contains(mode),
      not(waitingMode.keys().contains(w)),
      parentHead' = parentHead,
      parentSharedVersion' = parentSharedVersion,
      parentDirty' = parentDirty,
      parentStagingDirty' = parentStagingDirty,
      parentFiles' = parentFiles,
      wtGen' = wtGen,
      wtBase' = wtBase,
      wtBaseSharedVersion' = wtBaseSharedVersion,
      wtCommits' = wtCommits,
      wtTouchedShared' = wtTouchedShared,
      wtDirty' = wtDirty,
      wtReaped' = wtReaped,
      lockQueue' = lockQueue.append(w),
      waitingMode' = waitingMode.put(w, mode),
      lastQueueHead' = 0,
      preMergeParentHead' = preMergeParentHead,
      preMergeParentSharedVersion' = preMergeParentSharedVersion,
      preMergeParentFiles' = preMergeParentFiles,
      preMergeParentDirty' = preMergeParentDirty,
      preMergeWtReaped' = preMergeWtReaped,
      ffOkCount' = ffOkCount,
      ffNeedsRebaseCount' = ffNeedsRebaseCount,
      squashOkCount' = squashOkCount,
      squashConflictCount' = squashConflictCount,
      mergeNoneCount' = mergeNoneCount,
      dirtyWorktreeCount' = dirtyWorktreeCount,
      dirtyTargetCount' = dirtyTargetCount,
      noCommitsCount' = noCommitsCount,
      noWorktreeCount' = noWorktreeCount,
      contentionCount' = if (contended) contentionCount + 1 else contentionCount,
      fifoServedCount' = fifoServedCount,
      contentionSeen' = (contentionSeen or contended),
      rebaseCount' = rebaseCount,
      lastAction' = "requestMerge",
      lastWorker' = w,
      lastStrategy' = mode,
      lastOutcome' = "queued",
    }
  }

  // Strictly pops the FIFO head of `lockQueue` and atomically executes
  // `executeWorktreeMergeLocked` inside ONE `withRepoMergeLock` critical section:
  //   - Exact validation precedence: no_worktree -> dirty_worktree ->
  //     no_commits -> dirty_target -> needs_rebase (ff-only)
  //   - On squash conflict, `rollbackSquashMerge` runs inside the same critical
  //     section before releasing the lock, leaving `parentStagingDirty == false`,
  //     parent HEAD/files/dirty state unchanged, and worktree un-reaped.
  action executeNextQueuedMerge: bool = all {
    lockQueue.length() > 0,
    val w = lockQueue.head()
    val mode = waitingMode.get(w)
    val nextQueue = lockQueue.tail()
    val nextWaiting = removeKey(waitingMode, w)
    val servedContended = lockQueue.length() >= 2
    val reaped = wtReaped.get(w)
    val dirty = wtDirty.get(w)
    val commits = wtCommits.get(w)
    val touchedShared = wtTouchedShared.get(w)
    val diverged = parentHead > wtBase.get(w)
    val conflict = touchedShared and (parentSharedVersion > wtBaseSharedVersion.get(w))
    all {
      preMergeParentHead' = parentHead,
      preMergeParentSharedVersion' = parentSharedVersion,
      preMergeParentFiles' = parentFiles,
      preMergeParentDirty' = parentDirty,
      preMergeWtReaped' = wtReaped,
      lockQueue' = nextQueue,
      waitingMode' = nextWaiting,
      lastQueueHead' = w,
      fifoServedCount' = if (servedContended) fifoServedCount + 1 else fifoServedCount,
      parentStagingDirty' = false,
      if (reaped) all {
        // 1. no_worktree
        parentHead' = parentHead,
        parentSharedVersion' = parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles,
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped,
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount + 1,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "no_worktree",
      } else if (dirty) all {
        // 2. dirty_worktree
        parentHead' = parentHead,
        parentSharedVersion' = parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles,
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped,
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount + 1,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "dirty_worktree",
      } else if (commits <= 0) all {
        // 3. no_commits
        parentHead' = parentHead,
        parentSharedVersion' = parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles,
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped,
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount + 1,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "no_commits",
      } else if (parentDirty) all {
        // 4. dirty_target
        parentHead' = parentHead,
        parentSharedVersion' = parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles,
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped,
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount + 1,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "dirty_target",
      } else if (mode == "ff-only" and diverged) all {
        // 5. needs_rebase
        parentHead' = parentHead,
        parentSharedVersion' = parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles,
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped,
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount + 1,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "needs_rebase",
      } else if (mode == "squash" and conflict) all {
        // 6. merge_conflict with atomic rollbackSquashMerge inside the mutex
        //    (parentHead/files/dirty preserved, staging cleaned, worktree kept).
        parentHead' = parentHead,
        parentSharedVersion' = parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles,
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped,
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount + 1,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "merge_conflict",
      } else if (mode == "ff-only") all {
        // 7. clean fast-forward merge
        parentHead' = parentHead + commits,
        parentSharedVersion' = if (touchedShared) parentSharedVersion + 1 else parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles.union(Set(workerFile(w))),
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped.put(w, true),
        ffOkCount' = ffOkCount + 1,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "ok",
      } else all {
        // 8. clean squash merge
        parentHead' = parentHead + 1,
        parentSharedVersion' = if (touchedShared) parentSharedVersion + 1 else parentSharedVersion,
        parentDirty' = parentDirty,
        parentFiles' = parentFiles.union(Set(workerFile(w))),
        wtGen' = wtGen,
        wtBase' = wtBase,
        wtBaseSharedVersion' = wtBaseSharedVersion,
        wtCommits' = wtCommits,
        wtTouchedShared' = wtTouchedShared,
        wtDirty' = wtDirty,
        wtReaped' = wtReaped.put(w, true),
        ffOkCount' = ffOkCount,
        ffNeedsRebaseCount' = ffNeedsRebaseCount,
        squashOkCount' = squashOkCount + 1,
        squashConflictCount' = squashConflictCount,
        mergeNoneCount' = mergeNoneCount,
        dirtyWorktreeCount' = dirtyWorktreeCount,
        dirtyTargetCount' = dirtyTargetCount,
        noCommitsCount' = noCommitsCount,
        noWorktreeCount' = noWorktreeCount,
        contentionCount' = contentionCount,
        contentionSeen' = contentionSeen,
        rebaseCount' = rebaseCount,
        lastAction' = "executeMerge",
        lastWorker' = w,
        lastStrategy' = mode,
        lastOutcome' = "ok",
      },
    }
  }

  // ---- Next-state relation ----
  action step = any {
    spawnWorktree(1),
    spawnWorktree(2),
    workerEditDisjoint(1),
    workerEditDisjoint(2),
    workerEditShared(1),
    workerEditShared(2),
    workerDirty(1),
    workerDirty(2),
    workerClean(1),
    workerClean(2),
    rebaseWorker(1),
    rebaseWorker(2),
    parentAdvanceNonConflicting,
    parentAdvanceConflicting,
    parentDirtyWork,
    parentCleanWork,
    mergeNone(1),
    mergeNone(2),
    requestMerge(1, "ff-only"),
    requestMerge(1, "squash"),
    requestMerge(2, "ff-only"),
    requestMerge(2, "squash"),
    executeNextQueuedMerge,
  }

  // ---- Safety invariants ----

  val invTypeOk: bool = and {
    parentHead >= 0,
    parentSharedVersion >= 0,
    WORKERS.forall(w => and {
      wtGen.get(w) >= 1,
      wtBase.get(w) >= 0,
      wtBase.get(w) <= parentHead,
      wtBaseSharedVersion.get(w) >= 0,
      wtBaseSharedVersion.get(w) <= parentSharedVersion,
      wtCommits.get(w) >= 0,
    }),
  }

  // Strict FIFO queue bijection and head-of-line execution matching `withRepoMergeLock`.
  val invFifoLockQueue: bool = and {
    lockQueue.length() == waitingMode.keys().size(),
    listToSet(lockQueue) == waitingMode.keys(),
    listToSet(lockQueue).forall(w =>
      WORKERS.contains(w) and LOCKED_MODES.contains(waitingMode.get(w))
    ),
    (lastAction == "executeMerge") implies (lastWorker == lastQueueHead and WORKERS.contains(lastQueueHead)),
    (lastAction != "executeMerge") implies (lastQueueHead == 0),
  }

  // Every merge call runs atomically inside `withRepoMergeLock`, so no observable
  // state may ever leave transient staging/index dirtiness behind.
  val invParentNeverLeftHalfMerged: bool = not(parentStagingDirty)

  // After any rejected/failed merge (including atomically rolled-back squash
  // conflict), parent HEAD, files, shared version, and dirty flag are preserved.
  val invParentCleanAfterFailedMerge: bool =
    if (Set("no_worktree", "dirty_worktree", "no_commits", "dirty_target", "needs_rebase", "merge_conflict").contains(lastOutcome)) and {
      not(parentStagingDirty),
      parentHead == preMergeParentHead,
      parentSharedVersion == preMergeParentSharedVersion,
      parentFiles == preMergeParentFiles,
      parentDirty == preMergeParentDirty,
    } else true

  // Failed/rejected merges never reap the worker's worktree.
  val invFailedMergePreservesWorktree: bool =
    if (Set("dirty_worktree", "no_commits", "dirty_target", "needs_rebase", "merge_conflict").contains(lastOutcome)) and {
      WORKERS.contains(lastWorker),
      not(wtReaped.get(lastWorker)),
      wtReaped.get(lastWorker) == preMergeWtReaped.get(lastWorker),
    } else true

  // `merge: "none"` archives/reaps the worktree without ever mutating the parent repo.
  val invMergeNoneNeverMutatesParent: bool =
    if (lastAction == "mergeNone") and {
      WORKERS.contains(lastWorker),
      wtReaped.get(lastWorker),
      parentHead == preMergeParentHead,
      parentSharedVersion == preMergeParentSharedVersion,
      parentFiles == preMergeParentFiles,
      parentDirty == preMergeParentDirty,
    } else true

  // Successful `ff-only` / `squash` advances parent HEAD cleanly, leaves
  // staging/parent clean, and seals/reaps the worker's worktree.
  val invCleanMergeAdvancesParentAndSealsWorktree: bool =
    if (lastOutcome == "ok" and LOCKED_MODES.contains(lastStrategy)) and {
      WORKERS.contains(lastWorker),
      parentHead > preMergeParentHead,
      wtReaped.get(lastWorker),
      not(parentStagingDirty),
      not(parentDirty),
    } else true

  val allInvariants: bool = and {
    invTypeOk,
    invFifoLockQueue,
    invParentNeverLeftHalfMerged,
    invParentCleanAfterFailedMerge,
    invFailedMergePreservesWorktree,
    invMergeNoneNeverMutatesParent,
    invCleanMergeAdvancesParentAndSealsWorktree,
  }
}
