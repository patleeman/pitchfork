module TurnLifecycle {
  // FV-4: Pitchfork M0b turn / segment lifecycle modeled after packages/runtime/src/engine.ts:
  //   - #activeTurns / #liveSegments / LiveSegmentState
  //   - #isStreamStale (checks shutdown, live.stopped, live segment identity, active turn ownership)
  //   - interruptOwner fallback (#sealActiveSegment -> #stopLiveSegment -> #abortLiveSegment)
  //   - #stopSegmentBounded (per-owner stop timeout race unblocking replacement turns)
  //   - shutdown (drains all active turns and live segments while preserving persisted writes)
  //
  // Owners are 0 and 1 (two real child threads in PitchforkRuntime replay).
  // Turn IDs and segment IDs are allocated monotonically from nextTurn and nextSeg.
  // Explicit action metadata (lastAction, lastOwner, lastTurn, lastSeg, lastOutcome)
  // enables step-by-step action-driven ITF replay against PitchforkRuntime.

  pure val OWNERS: Set[int] = Set(0, 1)
  pure val MAX_STOP_STEPS: int = 4

  var activeTurnOwner: int -> int
  var activeTurnSeg: int -> int
  var ownerSeg: int -> int
  var stoppedSegs: Set[int]
  var stoppingOwners: Set[int]
  var stoppingSteps: int -> int
  var stopTimedOutOwners: Set[int]

  var turnOwner: int -> int
  var turnSeg: int -> int
  var bufferedChunks: int -> int
  var persistedTurns: Set[int]
  var staleAttemptTurns: Set[int]

  var validWrites: int
  var completedWrites: int
  var staleDropped: int
  var staleDuringReplacement: int
  var overlapSeen: bool
  var interruptCount: int
  var timeoutCount: int
  var shutdown: bool

  var nextTurn: int
  var nextSeg: int

  var lastAction: str
  var lastOwner: int
  var lastTurn: int
  var lastSeg: int
  var lastOutcome: str

  pure def getOrElse(m: int -> int, k: int, d: int): int =
    if (m.keys().contains(k)) m.get(k) else d

  pure def removeKey(m: int -> int, k: int): int -> int =
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))

  pure def ownerHasActiveTurn(activeTurns: int -> int, owner: int): bool =
    activeTurns.keys().exists(t => getOrElse(activeTurns, t, -1) == owner)

  pure def activeTurnOfOwner(activeTurns: int -> int, owner: int): int =
    activeTurns.keys().fold(-1, (acc, t) => if (getOrElse(activeTurns, t, -1) == owner) t else acc)

  pure def canDeferStop(steps: int -> int, stopping: Set[int]): bool =
    stopping.forall(o => getOrElse(steps, o, 0) < MAX_STOP_STEPS)

  pure def bumpStoppingSteps(steps: int -> int, stopping: Set[int]): int -> int =
    stopping.fold(steps, (acc, o) => acc.put(o, getOrElse(acc, o, 0) + 1))

  // Faithful model of engine.ts #isStreamStale(ownerId, live) plus turn ownership.
  pure def isStreamStale(
    isShutdown: bool,
    stopped: Set[int],
    curOwnerSeg: int -> int,
    activeTurns: int -> int,
    owner: int,
    turn: int,
    seg: int
  ): bool =
    isShutdown
      or stopped.contains(seg)
      or not(curOwnerSeg.keys().contains(owner))
      or getOrElse(curOwnerSeg, owner, -1) != seg
      or not(activeTurns.keys().contains(turn))

  pure def staleTurnCandidates(
    isShutdown: bool,
    stopped: Set[int],
    curOwnerSeg: int -> int,
    activeTurns: int -> int,
    allTurnOwner: int -> int,
    allTurnSeg: int -> int
  ): Set[int] =
    allTurnOwner.keys().filter(t =>
      isStreamStale(
        isShutdown,
        stopped,
        curOwnerSeg,
        activeTurns,
        getOrElse(allTurnOwner, t, -1),
        t,
        getOrElse(allTurnSeg, t, -1)
      )
    )

  action init = all {
    activeTurnOwner' = Map(),
    activeTurnSeg' = Map(),
    ownerSeg' = Map(),
    stoppedSegs' = Set(),
    stoppingOwners' = Set(),
    stoppingSteps' = Map(),
    stopTimedOutOwners' = Set(),
    turnOwner' = Map(),
    turnSeg' = Map(),
    bufferedChunks' = Map(),
    persistedTurns' = Set(),
    staleAttemptTurns' = Set(),
    validWrites' = 0,
    completedWrites' = 0,
    staleDropped' = 0,
    staleDuringReplacement' = 0,
    overlapSeen' = false,
    interruptCount' = 0,
    timeoutCount' = 0,
    shutdown' = false,
    nextTurn' = 0,
    nextSeg' = 0,
    lastAction' = "init",
    lastOwner' = -1,
    lastTurn' = -1,
    lastSeg' = -1,
    lastOutcome' = "init",
  }

  action startTurn(owner: int): bool = {
    val turn = nextTurn
    val hasLiveSeg = ownerSeg.keys().contains(owner) and not(stoppedSegs.contains(getOrElse(ownerSeg, owner, -1)))
    val seg = if (hasLiveSeg) getOrElse(ownerSeg, owner, nextSeg) else nextSeg
    val nextOwnerSeg = if (hasLiveSeg) ownerSeg else ownerSeg.put(owner, seg)
    val nextActive = activeTurnOwner.put(turn, owner)
    all {
      OWNERS.contains(owner),
      not(shutdown),
      not(stoppingOwners.contains(owner)),
      not(ownerHasActiveTurn(activeTurnOwner, owner)),
      canDeferStop(stoppingSteps, stoppingOwners),
      activeTurnOwner' = nextActive,
      activeTurnSeg' = activeTurnSeg.put(turn, seg),
      ownerSeg' = nextOwnerSeg,
      turnOwner' = turnOwner.put(turn, owner),
      turnSeg' = turnSeg.put(turn, seg),
      bufferedChunks' = bufferedChunks.put(turn, 0),
      nextTurn' = nextTurn + 1,
      nextSeg' = if (hasLiveSeg) nextSeg else nextSeg + 1,
      overlapSeen' = if (nextActive.keys().size() >= 2) true else overlapSeen,
      stoppedSegs' = stoppedSegs,
      stoppingOwners' = stoppingOwners,
      stoppingSteps' = bumpStoppingSteps(stoppingSteps, stoppingOwners),
      stopTimedOutOwners' = stopTimedOutOwners,
      persistedTurns' = persistedTurns,
      staleAttemptTurns' = staleAttemptTurns,
      validWrites' = validWrites,
      completedWrites' = completedWrites,
      staleDropped' = staleDropped,
      staleDuringReplacement' = staleDuringReplacement,
      interruptCount' = interruptCount,
      timeoutCount' = timeoutCount,
      shutdown' = shutdown,
      lastAction' = "startTurn",
      lastOwner' = owner,
      lastTurn' = turn,
      lastSeg' = seg,
      lastOutcome' = "ok",
    }
  }

  action emitChunk(owner: int): bool = {
    val turn = activeTurnOfOwner(activeTurnOwner, owner)
    val seg = getOrElse(activeTurnSeg, turn, -1)
    all {
      OWNERS.contains(owner),
      turn >= 0,
      not(isStreamStale(shutdown, stoppedSegs, ownerSeg, activeTurnOwner, owner, turn, seg)),
      canDeferStop(stoppingSteps, stoppingOwners),
      bufferedChunks' = bufferedChunks.put(turn, getOrElse(bufferedChunks, turn, 0) + 1),
      validWrites' = validWrites + 1,
      activeTurnOwner' = activeTurnOwner,
      activeTurnSeg' = activeTurnSeg,
      ownerSeg' = ownerSeg,
      stoppedSegs' = stoppedSegs,
      stoppingOwners' = stoppingOwners,
      stoppingSteps' = bumpStoppingSteps(stoppingSteps, stoppingOwners),
      stopTimedOutOwners' = stopTimedOutOwners,
      turnOwner' = turnOwner,
      turnSeg' = turnSeg,
      persistedTurns' = persistedTurns,
      staleAttemptTurns' = staleAttemptTurns,
      completedWrites' = completedWrites,
      staleDropped' = staleDropped,
      staleDuringReplacement' = staleDuringReplacement,
      overlapSeen' = overlapSeen,
      interruptCount' = interruptCount,
      timeoutCount' = timeoutCount,
      shutdown' = shutdown,
      nextTurn' = nextTurn,
      nextSeg' = nextSeg,
      lastAction' = "emitChunk",
      lastOwner' = owner,
      lastTurn' = turn,
      lastSeg' = seg,
      lastOutcome' = "ok",
    }
  }

  action completeTurn(owner: int): bool = {
    val turn = activeTurnOfOwner(activeTurnOwner, owner)
    val seg = getOrElse(activeTurnSeg, turn, -1)
    all {
      OWNERS.contains(owner),
      turn >= 0,
      not(isStreamStale(shutdown, stoppedSegs, ownerSeg, activeTurnOwner, owner, turn, seg)),
      canDeferStop(stoppingSteps, stoppingOwners),
      activeTurnOwner' = removeKey(activeTurnOwner, turn),
      activeTurnSeg' = removeKey(activeTurnSeg, turn),
      persistedTurns' = persistedTurns.union(Set(turn)),
      completedWrites' = completedWrites + 1,
      ownerSeg' = ownerSeg,
      stoppedSegs' = stoppedSegs,
      stoppingOwners' = stoppingOwners,
      stoppingSteps' = bumpStoppingSteps(stoppingSteps, stoppingOwners),
      stopTimedOutOwners' = stopTimedOutOwners,
      turnOwner' = turnOwner,
      turnSeg' = turnSeg,
      bufferedChunks' = bufferedChunks,
      staleAttemptTurns' = staleAttemptTurns,
      validWrites' = validWrites,
      staleDropped' = staleDropped,
      staleDuringReplacement' = staleDuringReplacement,
      overlapSeen' = overlapSeen,
      interruptCount' = interruptCount,
      timeoutCount' = timeoutCount,
      shutdown' = shutdown,
      nextTurn' = nextTurn,
      nextSeg' = nextSeg,
      lastAction' = "completeTurn",
      lastOwner' = owner,
      lastTurn' = turn,
      lastSeg' = seg,
      lastOutcome' = "persisted",
    }
  }

  // Late/stale chunk emitted by any turn that is no longer active on the owner's live segment.
  // Checked strictly against segment + turn identity (never a hardcoded turn index).
  action emitStaleChunk(turn: int): bool = {
    val owner = getOrElse(turnOwner, turn, -1)
    val seg = getOrElse(turnSeg, turn, -1)
    val replacementActive = activeTurnOwner.keys().exists(rt =>
      getOrElse(activeTurnOwner, rt, -1) == owner
        and getOrElse(activeTurnSeg, rt, -1) != seg
    )
    all {
      turnOwner.keys().contains(turn),
      isStreamStale(shutdown, stoppedSegs, ownerSeg, activeTurnOwner, owner, turn, seg),
      canDeferStop(stoppingSteps, stoppingOwners),
      staleAttemptTurns' = staleAttemptTurns.union(Set(turn)),
      staleDropped' = staleDropped + 1,
      staleDuringReplacement' = if (replacementActive) staleDuringReplacement + 1 else staleDuringReplacement,
      // No state mutation on active turns, buffered chunks, or persisted writes.
      activeTurnOwner' = activeTurnOwner,
      activeTurnSeg' = activeTurnSeg,
      ownerSeg' = ownerSeg,
      stoppedSegs' = stoppedSegs,
      stoppingOwners' = stoppingOwners,
      stoppingSteps' = bumpStoppingSteps(stoppingSteps, stoppingOwners),
      stopTimedOutOwners' = stopTimedOutOwners,
      turnOwner' = turnOwner,
      turnSeg' = turnSeg,
      bufferedChunks' = bufferedChunks,
      persistedTurns' = persistedTurns,
      validWrites' = validWrites,
      completedWrites' = completedWrites,
      overlapSeen' = overlapSeen,
      interruptCount' = interruptCount,
      timeoutCount' = timeoutCount,
      shutdown' = shutdown,
      nextTurn' = nextTurn,
      nextSeg' = nextSeg,
      lastAction' = "emitStaleChunk",
      lastOwner' = owner,
      lastTurn' = turn,
      lastSeg' = seg,
      lastOutcome' = "dropped",
    }
  }

  action emitStaleChunkAction: bool = {
    val candidates = staleTurnCandidates(shutdown, stoppedSegs, ownerSeg, activeTurnOwner, turnOwner, turnSeg)
    all {
      candidates.size() > 0,
      nondet t = candidates.oneOf()
      emitStaleChunk(t),
    }
  }

  // Per-owner interrupt fallback (#sealActiveSegment -> #abortLiveSegment -> #stopSegmentBounded).
  // Aborts ONLY this owner's active turn and marks ONLY this owner's segment stopped,
  // leaving the other owner's active turn and segment completely untouched.
  action interruptOwner(owner: int): bool = {
    val turn = activeTurnOfOwner(activeTurnOwner, owner)
    val seg = getOrElse(ownerSeg, owner, -1)
    all {
      OWNERS.contains(owner),
      not(shutdown),
      not(stoppingOwners.contains(owner)),
      turn >= 0,
      seg >= 0,
      canDeferStop(stoppingSteps, stoppingOwners),
      activeTurnOwner' = removeKey(activeTurnOwner, turn),
      activeTurnSeg' = removeKey(activeTurnSeg, turn),
      stoppedSegs' = stoppedSegs.union(Set(seg)),
      stoppingOwners' = stoppingOwners.union(Set(owner)),
      stoppingSteps' = bumpStoppingSteps(stoppingSteps, stoppingOwners).put(owner, 0),
      interruptCount' = interruptCount + 1,
      ownerSeg' = ownerSeg,
      stopTimedOutOwners' = stopTimedOutOwners,
      turnOwner' = turnOwner,
      turnSeg' = turnSeg,
      bufferedChunks' = bufferedChunks,
      persistedTurns' = persistedTurns,
      staleAttemptTurns' = staleAttemptTurns,
      validWrites' = validWrites,
      completedWrites' = completedWrites,
      staleDropped' = staleDropped,
      staleDuringReplacement' = staleDuringReplacement,
      overlapSeen' = overlapSeen,
      timeoutCount' = timeoutCount,
      shutdown' = shutdown,
      nextTurn' = nextTurn,
      nextSeg' = nextSeg,
      lastAction' = "interrupt",
      lastOwner' = owner,
      lastTurn' = turn,
      lastSeg' = seg,
      lastOutcome' = "stopping",
    }
  }

  // Per-owner bounded stop timeout (#stopSegmentBounded timeout race settles):
  // removes owner's stopped segment from ownerSeg so the next turn starts cleanly on a new segment.
  action stopSegmentTimeout(owner: int): bool = {
    val seg = getOrElse(ownerSeg, owner, -1)
    val otherStopping = stoppingOwners.exclude(Set(owner))
    all {
      OWNERS.contains(owner),
      not(shutdown),
      stoppingOwners.contains(owner),
      canDeferStop(stoppingSteps, otherStopping),
      stoppingOwners' = otherStopping,
      stoppingSteps' = bumpStoppingSteps(removeKey(stoppingSteps, owner), otherStopping),
      ownerSeg' = removeKey(ownerSeg, owner),
      stopTimedOutOwners' = stopTimedOutOwners.union(Set(owner)),
      timeoutCount' = timeoutCount + 1,
      activeTurnOwner' = activeTurnOwner,
      activeTurnSeg' = activeTurnSeg,
      stoppedSegs' = stoppedSegs,
      turnOwner' = turnOwner,
      turnSeg' = turnSeg,
      bufferedChunks' = bufferedChunks,
      persistedTurns' = persistedTurns,
      staleAttemptTurns' = staleAttemptTurns,
      validWrites' = validWrites,
      completedWrites' = completedWrites,
      staleDropped' = staleDropped,
      staleDuringReplacement' = staleDuringReplacement,
      overlapSeen' = overlapSeen,
      interruptCount' = interruptCount,
      shutdown' = shutdown,
      nextTurn' = nextTurn,
      nextSeg' = nextSeg,
      lastAction' = "stopSegmentTimeout",
      lastOwner' = owner,
      lastTurn' = -1,
      lastSeg' = seg,
      lastOutcome' = "timeout",
    }
  }

  // Runtime shutdown: marks all live segments stopped, drains active turns and stopping waiters,
  // and preserves all prior persisted writes.
  action shutdownAction: bool = {
    val allLiveSegs = ownerSeg.keys().map(o => getOrElse(ownerSeg, o, -1))
    all {
      not(shutdown),
      activeTurnOwner' = Map(),
      activeTurnSeg' = Map(),
      ownerSeg' = Map(),
      stoppedSegs' = stoppedSegs.union(allLiveSegs),
      stoppingOwners' = Set(),
      stoppingSteps' = Map(),
      shutdown' = true,
      stopTimedOutOwners' = stopTimedOutOwners,
      turnOwner' = turnOwner,
      turnSeg' = turnSeg,
      bufferedChunks' = bufferedChunks,
      persistedTurns' = persistedTurns,
      staleAttemptTurns' = staleAttemptTurns,
      validWrites' = validWrites,
      completedWrites' = completedWrites,
      staleDropped' = staleDropped,
      staleDuringReplacement' = staleDuringReplacement,
      overlapSeen' = overlapSeen,
      interruptCount' = interruptCount,
      timeoutCount' = timeoutCount,
      nextTurn' = nextTurn,
      nextSeg' = nextSeg,
      lastAction' = "shutdown",
      lastOwner' = -1,
      lastTurn' = -1,
      lastSeg' = -1,
      lastOutcome' = "shutdown",
    }
  }

  action step = any {
    startTurn(0),
    startTurn(1),
    emitChunk(0),
    emitChunk(1),
    completeTurn(0),
    completeTurn(1),
    emitStaleChunkAction,
    interruptOwner(0),
    interruptOwner(1),
    stopSegmentTimeout(0),
    stopSegmentTimeout(1),
    shutdownAction,
  }

  // Safety & progress invariants
  val invNoStaleWritePersisted =
    completedWrites == persistedTurns.size()
      and staleDropped >= staleAttemptTurns.size()
      and staleAttemptTurns.forall(t => turnOwner.keys().contains(t) and turnSeg.keys().contains(t))
      and persistedTurns.intersect(activeTurnOwner.keys()).size() == 0
      and activeTurnSeg.keys().forall(t => not(stoppedSegs.contains(getOrElse(activeTurnSeg, t, -1))))

  val invPersistedWritesPreserved =
    completedWrites == persistedTurns.size()
      and completedWrites <= nextTurn
      and persistedTurns.forall(t =>
        turnOwner.keys().contains(t)
          and turnSeg.keys().contains(t)
          and getOrElse(turnSeg, t, -1) >= 0
          and getOrElse(turnSeg, t, -1) < nextSeg
      )

  val invBoundedStopProgress =
    stoppingSteps.keys() == stoppingOwners
      and stoppingOwners.forall(o =>
        getOrElse(stoppingSteps, o, -1) >= 0
          and getOrElse(stoppingSteps, o, MAX_STOP_STEPS + 1) <= MAX_STOP_STEPS
      )
      and stoppingOwners.forall(o1 =>
        stoppingOwners.forall(o2 =>
          (o1 != o2) implies getOrElse(stoppingSteps, o1, -1) != getOrElse(stoppingSteps, o2, -2)
        )
      )
      and (not(shutdown) implies stoppingOwners.forall(o =>
        not(ownerHasActiveTurn(activeTurnOwner, o))
          and ownerSeg.keys().contains(o)
          and stoppedSegs.contains(getOrElse(ownerSeg, o, -1))
      ))

  val invShutdownDrainsActiveTurns =
    shutdown implies (
      activeTurnOwner.keys().size() == 0
        and activeTurnSeg.keys().size() == 0
        and ownerSeg.keys().size() == 0
        and stoppingOwners.size() == 0
    )

  val invActiveTurnBelongsToCurrentSegment =
    activeTurnOwner.keys() == activeTurnSeg.keys()
      and activeTurnOwner.keys().forall(t =>
        val o = getOrElse(activeTurnOwner, t, -1)
        val s = getOrElse(activeTurnSeg, t, -1)
        OWNERS.contains(o)
          and ownerSeg.keys().contains(o)
          and getOrElse(ownerSeg, o, -1) == s
          and not(stoppedSegs.contains(s))
      )
      and activeTurnOwner.keys().forall(t1 =>
        activeTurnOwner.keys().forall(t2 =>
          (t1 != t2) implies getOrElse(activeTurnOwner, t1, -1) != getOrElse(activeTurnOwner, t2, -2)
        )
      )
      and OWNERS.forall(a =>
        OWNERS.forall(b =>
          (a != b and ownerSeg.keys().contains(a) and ownerSeg.keys().contains(b))
            implies getOrElse(ownerSeg, a, -1) != getOrElse(ownerSeg, b, -2)
        )
      )

  val allInvariants =
    invNoStaleWritePersisted
      and invPersistedWritesPreserved
      and invBoundedStopProgress
      and invShutdownDrainsActiveTurns
      and invActiveTurnBelongsToCurrentSegment
}
