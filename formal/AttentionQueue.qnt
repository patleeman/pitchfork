// -*- mode: Quint; -*-
// Formal specification of Pitchfork's live SQLite v16 `attention_items`
// state machine (Slice FV-3).
//
// Grounded directly against:
//   - packages/store/src/migrations.ts (v16 `unified_attention_queue`)
//   - packages/store/src/sqlite-ledger-store.ts (`createAttentionItem`,
//     `resolveAttentionItem`, `cancelOpenBlockingAttentionForThread`)
//   - packages/runtime/src/engine.ts (`ackAttention`, `answerAttention`,
//     `approveAttention`, `fulfillAttentionSecret`, `applyReplyToAttention`,
//     `evaluateAttentionUrgency`)
//
// Live schema note on expiration vs. cooldown:
//   Live SQLite v16 stores `cooldown_until` (for durable dedupe suppression
//   across restarts) and permits `status = 'expired'` as a terminal status
//   via `resolveAttentionItem(id, "expired", ...)`. It does not currently
//   have an `expires_at` column or built-in sweep method; this model tracks
//   caller-supplied `expiresAt` policy (0 = none) feeding explicit
//   `resolveAttentionItem(id, "expired", ...)` sweeps.

module AttentionQueue {
  // ---- Domain constants ----
  pure val KINDS: Set[str] = Set("decision", "notice", "approval", "secret")
  pure val THREAD_KEYS: Set[str] = Set("main", "thr_1", "thr_2")
  pure val CHILD_THREADS: Set[str] = Set("thr_1", "thr_2")
  pure val DEDUPE_KEYS: Set[str] = Set("", "dk_a", "dk_b")
  pure val LEGACY_REFS: Set[str] = Set("", "apr_1", "apr_2")
  pure val TERMINAL_STATUSES: Set[str] =
    Set("answered", "acknowledged", "approved", "denied", "fulfilled", "cancelled", "expired")
  pure val ALL_STATUSES: Set[str] = TERMINAL_STATUSES.union(Set("open"))
  pure val RESOLUTIONS: Set[str] =
    Set("", "discuss", "ack", "answer", "approve", "deny", "secret_saved", "thread_settled", "expiry_sweep")
  pure val MAX_ITEMS: int = 12
  pure val MAX_CLOCK: int = 20

  // ---- Types ----
  type Item = {
    id: int,
    kind: str,
    threadKey: str,
    blocking: bool,
    urgent: bool,
    dedupeKey: str,
    legacyRef: str,
    cooldownUntil: int, // 0 = no cooldown; otherwise logical hour > 0
    expiresAt: int,     // 0 = no expiry; otherwise logical hour > 0
    occurrenceCount: int,
    status: str,
    resolution: str,
    createdAt: int,
    updatedAt: int,
    resolvedAt: int,    // 0 iff status == "open"
  }

  type ActionRecord = {
    op: str,            // init | create | upgradeUrgent | discuss | ack | answer | approve | fulfillSecret | cancelThread | sweepExpired | tick | restart
    kind: str,
    threadKey: str,
    blocking: bool,
    urgent: bool,
    dedupeKey: str,
    legacyRef: str,
    cooldownTicks: int,
    ttlTicks: int,
    targetId: int,      // 0 when not targeting an item id
    decision: str,      // "" | "allow" | "allow_session" | "deny"
    resultId: int,      // 0 if none / unchanged
    created: bool,
    deduped: bool,
    resolved: bool,
  }

  // ---- State variables ----
  var items: int -> Item
  var prevItems: int -> Item
  var nextId: int
  var now: int
  var lastSweptAt: int
  var restarts: int
  var lastOp: ActionRecord

  pure def noopRecord(opName: str): ActionRecord = {
    op: opName,
    kind: "",
    threadKey: "",
    blocking: false,
    urgent: false,
    dedupeKey: "",
    legacyRef: "",
    cooldownTicks: 0,
    ttlTicks: 0,
    targetId: 0,
    decision: "",
    resultId: 0,
    created: false,
    deduped: false,
    resolved: false,
  }

  // ---- Pure lookup helpers matching sqlite-ledger-store.ts ----
  pure def findByLegacyRef(m: int -> Item, ref: str): int =
    if (ref == "") 0
    else {
      val matches = m.keys().filter(id => m.get(id).legacyRef == ref)
      if (matches.size() == 0) 0 else matches.fold(0, (acc, id) => id)
    }

  pure def findOpenByDedupeKey(m: int -> Item, dk: str): int =
    if (dk == "") 0
    else {
      val matches = m.keys().filter(id => m.get(id).dedupeKey == dk and m.get(id).status == "open")
      if (matches.size() == 0) 0 else matches.fold(0, (acc, id) => id)
    }

  // Matches: SELECT * FROM attention_items
  //   WHERE dedupe_key = ? AND cooldown_until IS NOT NULL AND cooldown_until > ?
  //   ORDER BY cooldown_until DESC LIMIT 1
  pure def findCooldownMatch(m: int -> Item, dk: str, t: int): int =
    if (dk == "") 0
    else {
      val matches = m.keys().filter(id => {
        val it = m.get(id)
        it.dedupeKey == dk and it.cooldownUntil > 0 and it.cooldownUntil > t
      })
      matches.fold(0, (best, id) =>
        if (best == 0) id
        else {
          val cur = m.get(id)
          val bestItem = m.get(best)
          if (cur.cooldownUntil > bestItem.cooldownUntil) id
          else if (cur.cooldownUntil == bestItem.cooldownUntil and id < best) id
          else best
        }
      )
    }

  pure def isTerminal(status: str): bool = TERMINAL_STATUSES.contains(status)

  pure def allowedTerminalForKind(kind: str, status: str): bool =
    if (kind == "approval") Set("approved", "denied", "cancelled", "expired").contains(status)
    else if (kind == "secret") Set("fulfilled", "cancelled", "expired").contains(status)
    else if (kind == "decision") Set("answered", "acknowledged", "cancelled", "expired").contains(status)
    else Set("answered", "acknowledged", "cancelled", "expired").contains(status)

  // ---- Initial state ----
  action init = all {
    items' = Map(),
    prevItems' = Map(),
    nextId' = 1,
    now' = 1,
    lastSweptAt' = 0,
    restarts' = 0,
    lastOp' = noopRecord("init"),
  }

  // ---- Actions ----

  // Mirrors SqliteLedgerStore.createAttentionItem(input) with status = "open"
  action createItem(
    kind: str,
    threadKey: str,
    reqBlocking: bool,
    reqUrgent: bool,
    dedupeKey: str,
    legacyRef: str,
    cooldownTicks: int,
    ttlTicks: int
  ): bool = {
    val legacyHit = findByLegacyRef(items, legacyRef)
    val openHit = findOpenByDedupeKey(items, dedupeKey)
    val cooldownHit = findCooldownMatch(items, dedupeKey, now)
    val computedCooldown = if (cooldownTicks > 0) now + cooldownTicks else 0
    val computedExpiry = if (ttlTicks > 0) now + ttlTicks else 0
    val effectiveBlocking = if (kind == "approval") true else reqBlocking
    if (legacyHit != 0) all {
      // Exact legacy_ref hit: return existing row unchanged.
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = {
        op: "create",
        kind: kind,
        threadKey: threadKey,
        blocking: reqBlocking,
        urgent: reqUrgent,
        dedupeKey: dedupeKey,
        legacyRef: legacyRef,
        cooldownTicks: cooldownTicks,
        ttlTicks: ttlTicks,
        targetId: 0,
        decision: "",
        resultId: legacyHit,
        created: false,
        deduped: true,
        resolved: false,
      },
    } else if (openHit != 0) {
      // Open dedupe_key hit: bump occurrenceCount, upgrade urgent, preserve/set cooldownUntil.
      val existing = items.get(openHit)
      val updated = {
        ...existing,
        occurrenceCount: existing.occurrenceCount + 1,
        urgent: existing.urgent or reqUrgent,
        cooldownUntil: if (computedCooldown > 0) computedCooldown else existing.cooldownUntil,
        updatedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(openHit, updated),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = {
          op: "create",
          kind: kind,
          threadKey: threadKey,
          blocking: reqBlocking,
          urgent: reqUrgent,
          dedupeKey: dedupeKey,
          legacyRef: legacyRef,
          cooldownTicks: cooldownTicks,
          ttlTicks: ttlTicks,
          targetId: 0,
          decision: "",
          resultId: openHit,
          created: false,
          deduped: true,
          resolved: false,
        },
      }
    } else if (cooldownHit != 0) {
      // Durable cooldown suppression across restarts: bump occurrenceCount & updatedAt only.
      // Status, resolution, and resolvedAt remain immutable.
      val existing = items.get(cooldownHit)
      val bumped = {
        ...existing,
        occurrenceCount: existing.occurrenceCount + 1,
        updatedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(cooldownHit, bumped),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = {
          op: "create",
          kind: kind,
          threadKey: threadKey,
          blocking: reqBlocking,
          urgent: reqUrgent,
          dedupeKey: dedupeKey,
          legacyRef: legacyRef,
          cooldownTicks: cooldownTicks,
          ttlTicks: ttlTicks,
          targetId: 0,
          decision: "",
          resultId: cooldownHit,
          created: false,
          deduped: true,
          resolved: false,
        },
      }
    } else all {
      nextId <= MAX_ITEMS,
      val id = nextId
      val newItem: Item = {
        id: id,
        kind: kind,
        threadKey: threadKey,
        blocking: effectiveBlocking,
        urgent: reqUrgent,
        dedupeKey: dedupeKey,
        legacyRef: legacyRef,
        cooldownUntil: computedCooldown,
        expiresAt: computedExpiry,
        occurrenceCount: 1,
        status: "open",
        resolution: "",
        createdAt: now,
        updatedAt: now,
        resolvedAt: 0,
      }
      all {
        prevItems' = items,
        items' = items.put(id, newItem),
        nextId' = nextId + 1,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = {
          op: "create",
          kind: kind,
          threadKey: threadKey,
          blocking: reqBlocking,
          urgent: reqUrgent,
          dedupeKey: dedupeKey,
          legacyRef: legacyRef,
          cooldownTicks: cooldownTicks,
          ttlTicks: ttlTicks,
          targetId: 0,
          decision: "",
          resultId: id,
          created: true,
          deduped: false,
          resolved: false,
        },
      }
    }
  }

  // Mirrors engine.ts evaluateAttentionUrgency guard:
  // only upgrades an open, non-urgent item to urgent.
  action upgradeUrgent(id: int): bool = all {
    id.in(items.keys()),
    val existing = items.get(id)
    if (existing.status == "open" and not(existing.urgent)) all {
      prevItems' = items,
      items' = items.set(id, { ...existing, urgent: true, updatedAt: now }),
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("upgradeUrgent"), targetId: id, resultId: id },
    } else all {
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("upgradeUrgent"), targetId: id, resultId: id },
    },
  }

  // Mirrors engine.ts applyReplyToAttention(id, text) for Discuss replies (`replyToAttentionId`):
  // - keeps `approval` and `secret` OPEN (hard gate invariant)
  // - resolves open `decision` as `answered` (method: "discuss")
  // - resolves open `notice` as `acknowledged` (method: "discuss")
  // - leaves already-terminal items untouched
  action discussReply(id: int): bool = all {
    id.in(items.keys()),
    val existing = items.get(id)
    if (existing.status != "open" or existing.kind == "approval" or existing.kind == "secret") all {
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("discuss"), targetId: id, resultId: id, resolved: false },
    } else {
      val nextStatus = if (existing.kind == "decision") "answered" else "acknowledged"
      val updated = {
        ...existing,
        status: nextStatus,
        resolution: "discuss",
        updatedAt: now,
        resolvedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(id, updated),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = { ...noopRecord("discuss"), targetId: id, resultId: id, resolved: true },
      }
    },
  }

  // Mirrors engine.ts ackAttention(id):
  // rejects approval, secret, blocking decision, and already-terminal items.
  action ackItem(id: int): bool = all {
    id.in(items.keys()),
    val existing = items.get(id)
    if (
      existing.status != "open"
        or existing.kind == "approval"
        or existing.kind == "secret"
        or (existing.kind == "decision" and existing.blocking)
    ) all {
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("ack"), targetId: id, resultId: id, resolved: false },
    } else {
      val updated = {
        ...existing,
        status: "acknowledged",
        resolution: "ack",
        updatedAt: now,
        resolvedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(id, updated),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = { ...noopRecord("ack"), targetId: id, resultId: id, resolved: true },
      }
    },
  }

  // Mirrors engine.ts answerAttention(id, ...):
  // rejects approval, secret, and already-terminal items.
  action answerItem(id: int): bool = all {
    id.in(items.keys()),
    val existing = items.get(id)
    if (existing.status != "open" or existing.kind == "approval" or existing.kind == "secret") all {
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("answer"), targetId: id, resultId: id, resolved: false },
    } else {
      val updated = {
        ...existing,
        status: "answered",
        resolution: "answer",
        updatedAt: now,
        resolvedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(id, updated),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = { ...noopRecord("answer"), targetId: id, resultId: id, resolved: true },
      }
    },
  }

  // Mirrors engine.ts approveAttention(id, { decision }):
  // only accepts open `approval` items.
  action approveItem(id: int, decision: str): bool = all {
    id.in(items.keys()),
    val existing = items.get(id)
    if (existing.status != "open" or existing.kind != "approval") all {
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("approve"), targetId: id, decision: decision, resultId: id, resolved: false },
    } else {
      val nextStatus = if (decision == "deny") "denied" else "approved"
      val nextRes = if (decision == "deny") "deny" else "approve"
      val updated = {
        ...existing,
        status: nextStatus,
        resolution: nextRes,
        updatedAt: now,
        resolvedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(id, updated),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = { ...noopRecord("approve"), targetId: id, decision: decision, resultId: id, resolved: true },
      }
    },
  }

  // Mirrors engine.ts fulfillAttentionSecret(id, value):
  // only accepts open `secret` items; secret value never enters `items`.
  action fulfillSecretItem(id: int): bool = all {
    id.in(items.keys()),
    val existing = items.get(id)
    if (existing.status != "open" or existing.kind != "secret") all {
      prevItems' = items,
      items' = items,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("fulfillSecret"), targetId: id, resultId: id, resolved: false },
    } else {
      val updated = {
        ...existing,
        status: "fulfilled",
        resolution: "secret_saved",
        updatedAt: now,
        resolvedAt: now,
      }
      all {
        prevItems' = items,
        items' = items.set(id, updated),
        nextId' = nextId,
        now' = now,
        lastSweptAt' = lastSweptAt,
        restarts' = restarts,
        lastOp' = { ...noopRecord("fulfillSecret"), targetId: id, resultId: id, resolved: true },
      }
    },
  }

  // Mirrors SqliteLedgerStore.cancelOpenBlockingAttentionForThread(threadId, reason)
  action cancelBlockingForThread(threadKey: str): bool = {
    val nextMap = items.keys().fold(items, (acc, id) => {
      val it = acc.get(id)
      if (it.threadKey == threadKey and it.status == "open" and it.blocking)
        acc.set(id, {
          ...it,
          status: "cancelled",
          resolution: "thread_settled",
          updatedAt: now,
          resolvedAt: now,
        })
      else acc
    })
    val changed = items.keys().exists(id => nextMap.get(id).status != items.get(id).status)
    all {
      prevItems' = items,
      items' = nextMap,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = lastSweptAt,
      restarts' = restarts,
      lastOp' = { ...noopRecord("cancelThread"), threadKey: threadKey, resolved: changed },
    }
  }

  // Caller-driven expiry sweep: resolves every open item with expiresAt <= now as "expired"
  // via `resolveAttentionItem(id, "expired", { actor: "reconciler", method: "expiry_sweep" }, nowIso)`.
  action sweepExpired: bool = {
    val nextMap = items.keys().fold(items, (acc, id) => {
      val it = acc.get(id)
      if (it.status == "open" and it.expiresAt > 0 and it.expiresAt <= now)
        acc.set(id, {
          ...it,
          status: "expired",
          resolution: "expiry_sweep",
          updatedAt: now,
          resolvedAt: now,
        })
      else acc
    })
    val changed = items.keys().exists(id => nextMap.get(id).status != items.get(id).status)
    all {
      prevItems' = items,
      items' = nextMap,
      nextId' = nextId,
      now' = now,
      lastSweptAt' = now,
      restarts' = restarts,
      lastOp' = { ...noopRecord("sweepExpired"), resolved: changed },
    }
  }

  // Logical clock advances monotonically by 1 hour per tick.
  action tick: bool = all {
    now < MAX_CLOCK,
    prevItems' = items,
    items' = items,
    nextId' = nextId,
    now' = now + 1,
    lastSweptAt' = lastSweptAt,
    restarts' = restarts,
    lastOp' = noopRecord("tick"),
  }

  // Simulated daemon restart: SQLite-backed state (including cooldown_until) persists intact.
  action restart: bool = all {
    prevItems' = items,
    items' = items,
    nextId' = nextId,
    now' = now,
    lastSweptAt' = lastSweptAt,
    restarts' = restarts + 1,
    lastOp' = noopRecord("restart"),
  }

  // ---- Next-state relation ----
  action step = any {
    nondet kind = KINDS.oneOf()
    nondet threadKey = THREAD_KEYS.oneOf()
    nondet blocking = Set(false, true).oneOf()
    nondet urgent = Set(false, true).oneOf()
    nondet dedupeKey = DEDUPE_KEYS.oneOf()
    nondet legacyRef = LEGACY_REFS.oneOf()
    nondet cooldownTicks = Set(0, 2, 4).oneOf()
    nondet ttlTicks = Set(0, 2, 4).oneOf()
    createItem(kind, threadKey, blocking, urgent, dedupeKey, legacyRef, cooldownTicks, ttlTicks),

    all {
      items.keys().size() > 0,
      nondet id = items.keys().oneOf()
      any {
        upgradeUrgent(id),
        discussReply(id),
        ackItem(id),
        answerItem(id),
        all {
          nondet dec = Set("allow", "allow_session", "deny").oneOf()
          approveItem(id, dec),
        },
        fulfillSecretItem(id),
      },
    },

    all {
      nondet tid = CHILD_THREADS.oneOf()
      cancelBlockingForThread(tid),
    },

    sweepExpired,
    tick,
    restart,
  }

  // ---- Safety invariants ----

  // Basic structural invariants matching SQLite v16 CHECK constraints.
  val invTypeOk: bool = and {
    now >= 1,
    lastSweptAt >= 0,
    lastSweptAt <= now,
    items.keys().forall(id => {
      val it = items.get(id)
      and {
        it.id == id,
        KINDS.contains(it.kind),
        THREAD_KEYS.contains(it.threadKey),
        DEDUPE_KEYS.contains(it.dedupeKey),
        LEGACY_REFS.contains(it.legacyRef),
        ALL_STATUSES.contains(it.status),
        RESOLUTIONS.contains(it.resolution),
        it.occurrenceCount >= 1,
        it.createdAt >= 1,
        it.updatedAt >= it.createdAt,
        (it.status == "open") == (it.resolvedAt == 0),
        (it.kind == "approval") implies it.blocking,
        isTerminal(it.status) implies allowedTerminalForKind(it.kind, it.status),
      }
    }),
  }

  // (1) At most one open item per non-empty `dedupe_key` (`uq_attention_dedupe_open`).
  val invNoDuplicateOpenDedupeKey: bool =
    items.keys().forall(id1 =>
      items.keys().forall(id2 => {
        val a = items.get(id1)
        val b = items.get(id2)
        (id1 != id2 and a.status == "open" and b.status == "open" and a.dedupeKey != "")
          implies a.dedupeKey != b.dedupeKey
      })
    )

  // Bonus: at most one item per non-empty `legacy_ref` (`uq_attention_legacy_ref`).
  val invUniqueLegacyRef: bool =
    items.keys().forall(id1 =>
      items.keys().forall(id2 => {
        val a = items.get(id1)
        val b = items.get(id2)
        (id1 != id2 and a.legacyRef != "")
          implies a.legacyRef != b.legacyRef
      })
    )

  // (2) Once resolved/dismissed/cancelled/expired, an item never returns to open
  //     or mutates its terminal status, resolution, or resolvedAt timestamp.
  //     (Cooldown hits may increment `occurrenceCount` and `updatedAt`.)
  val invTerminalStatesImmutable: bool =
    prevItems.keys().forall(id =>
      id.in(items.keys()) and (
        if (isTerminal(prevItems.get(id).status)) {
          val prev = prevItems.get(id)
          val curr = items.get(id)
          and {
            curr.status == prev.status,
            curr.resolution == prev.resolution,
            curr.resolvedAt == prev.resolvedAt,
            curr.kind == prev.kind,
            curr.threadKey == prev.threadKey,
            curr.blocking == prev.blocking,
            curr.dedupeKey == prev.dedupeKey,
            curr.legacyRef == prev.legacyRef,
            curr.occurrenceCount >= prev.occurrenceCount,
          }
        } else true
      )
    )

  // (3) Discuss reply with `replyToAttentionId` resolves matching open
  //     `decision` (as `answered`) / `notice` (as `acknowledged`), leaves
  //     `approval`/`secret` and already-terminal items untouched, and never
  //     mutates any unrelated item.
  val invDiscussResolvesMatchingOpenItem: bool =
    if (lastOp.op != "discuss") true
    else and {
      items.keys() == prevItems.keys(),
      items.keys().forall(id => {
        val prev = prevItems.get(id)
        val curr = items.get(id)
        if (id != lastOp.targetId) {
          curr == prev
        } else if (prev.status != "open" or prev.kind == "approval" or prev.kind == "secret") {
          curr == prev and not(lastOp.resolved)
        } else if (prev.kind == "decision") {
          curr.status == "answered"
            and curr.resolution == "discuss"
            and curr.resolvedAt == now
            and lastOp.resolved
        } else {
          curr.status == "acknowledged"
            and curr.resolution == "discuss"
            and curr.resolvedAt == now
            and lastOp.resolved
        }
      }),
    }

  // (4) After sweeping expired items at clock `now`, no open item remains
  //     with `expiresAt <= lastSweptAt` (and immediately after sweep, `lastSweptAt == now`).
  val invNoExpiredOpenItemsAfterSweep: bool =
    and {
      (lastOp.op == "sweepExpired") implies (lastSweptAt == now),
      items.keys().forall(id => {
        val it = items.get(id)
        not(it.status == "open" and it.expiresAt > 0 and it.expiresAt <= lastSweptAt)
      }),
    }

  val invAll: bool = and {
    invTypeOk,
    invNoDuplicateOpenDedupeKey,
    invUniqueLegacyRef,
    invTerminalStatesImmutable,
    invDiscussResolvesMatchingOpenItem,
    invNoExpiredOpenItemsAfterSweep,
  }
}
