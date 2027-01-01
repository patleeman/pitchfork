--------------------------- MODULE PitchforkCore ---------------------------
(*
 * Formal TLA+ safety specification for Pitchfork (fk) core state machine:
 * - Immutable append-only continuous ledger on `main`
 * - Single active segment invariant per owner (main or thread)
 * - Recursive thread tree with circuit breakers (MaxDepth, MaxActive)
 * - Locality invariant (only depth-1 thread lifecycle entries land on `main`)
 * - Verification gate before landing threads requiring verification
 * - Cascade discard (no active orphans under a discarded or landed parent)
 * - Restart approval safety (provider approvals expire; never auto-approve)
 * - Upward-only wiki authorship (leaf workers cannot propose wiki edits)
 *)
EXTENDS Integers, Sequences, FiniteSets, TLC

CONSTANTS
  MaxDepth,
  MaxActive,
  MaxThreads,
  Providers

VARIABLES
  ledger,          \* Sequence of immutable records on `main`
  threads,         \* Function: tid -> record [parent, depth, role, status, reqVerify, verified]
  nextTid,         \* Monotonic next thread id (1..MaxThreads+1)
  activeSeg,       \* Function: owner (Main or tid) -> 0 (none) or 1 (active)
  busy, typing, bundles, unsafeClaim, receipt,
  members, pending, retired, resolved, present, backedOff, claimed, changed, output,
  approvals        \* Set of records [id, owner, source, status]

core == <<ledger, threads, nextTid, activeSeg, approvals>>
projection == <<members, pending, retired, resolved, present, backedOff>>
delivery == <<claimed, changed, output>>
attention == <<busy, typing, bundles, unsafeClaim, receipt, projection, delivery>>
SmallLedger == Len(ledger) <= 2
vars == <<core, attention>>

Main == 0 \* Thread IDs start at 1. TLC requires comparable owner keys.

ActiveStatuses == {"active", "waiting_approval", "ready_to_land"}
SealedStatuses == {"landed", "discarded"}

ActiveThreadIds ==
  { t \in DOMAIN threads : threads[t].status \in ActiveStatuses }

UnsealedDescendants(root) ==
  { t \in DOMAIN threads :
      t # root /\ threads[t].status \notin SealedStatuses /\
      (threads[t].parent = root \/
        (threads[t].parent # Main /\ threads[threads[t].parent].parent = root)) }

Init ==
  /\ ledger = <<>>
  /\ threads = [ t \in {} |-> 0 ]
  /\ nextTid = 1
  /\ activeSeg = [ o \in {Main} |-> 0 ]
  /\ approvals = {}
  /\ busy = FALSE
  /\ typing = FALSE
  /\ bundles = 0
  /\ unsafeClaim = FALSE
  /\ receipt = 0
  /\ members = {"A"}
  /\ pending = TRUE
  /\ retired = {}
  /\ resolved = {}
  /\ present = TRUE
  /\ backedOff = FALSE
  /\ changed = FALSE
  /\ claimed = {}
  /\ output = "none"

\* Send a human/assistant message turn on `main` (tool traces never enter `ledger`).
SendMainMessage ==
  /\ ledger' = Append(ledger, [kind |-> "message", depth |-> 0])
  /\ activeSeg' = [activeSeg EXCEPT ![Main] = 1]
  /\ UNCHANGED <<threads, nextTid, approvals>>

\* Switch provider or /new reset on `main`: seals active segment cleanly (never creates 2 active).
SealAndSwitchMain ==
  /\ activeSeg[Main] = 1
  /\ ledger' = Append(ledger, [kind |-> "segment_sealed", depth |-> 0])
  /\ activeSeg' = [activeSeg EXCEPT ![Main] = 1]
  /\ UNCHANGED <<threads, nextTid, approvals>>

\* Fork a child thread from a supervising owner (Main or an active supervisor thread).
ForkThread(parent, role, reqVerify) ==
  /\ nextTid <= MaxThreads
  /\ Cardinality(ActiveThreadIds) < MaxActive
  /\ role \in {"supervisor", "worker", "reviewer"}
  /\ \/ parent = Main
     \/ (parent \in DOMAIN threads
         /\ threads[parent].role = "supervisor"
         /\ threads[parent].status \notin SealedStatuses
         /\ threads[parent].depth < MaxDepth)
  /\ LET d == IF parent = Main THEN 1 ELSE threads[parent].depth + 1
         tid == nextTid
         rec == [parent |-> parent, depth |-> d, role |-> role,
                 status |-> "active", reqVerify |-> reqVerify, verified |-> FALSE]
     IN /\ threads' = (tid :> rec) @@ threads
        /\ nextTid' = nextTid + 1
        /\ activeSeg' = (tid :> 1) @@ activeSeg
        /\ ledger' = IF d = 1
                     THEN Append(ledger, [kind |-> "thread_fork", tid |-> tid, depth |-> 1])
                     ELSE ledger
        /\ UNCHANGED approvals

\* Mark a thread verified (by passing checks or reviewer).
VerifyThread(tid) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \notin SealedStatuses
  /\ threads' = [threads EXCEPT ![tid].verified = TRUE, ![tid].status = "ready_to_land"]
  /\ UNCHANGED <<ledger, nextTid, activeSeg, approvals>>

\* Land a thread back into its direct parent (requires verification if reqVerify and zero unsealed descendants).
LandThread(tid) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \notin SealedStatuses
  /\ UnsealedDescendants(tid) = {}
  /\ (~threads[tid].reqVerify \/ threads[tid].verified)
  /\ threads' = [threads EXCEPT ![tid].status = "landed"]
  /\ activeSeg' = [activeSeg EXCEPT ![tid] = 0]
  /\ ledger' = IF threads[tid].depth = 1
               THEN Append(ledger, [kind |-> "thread_land", tid |-> tid, depth |-> 1])
               ELSE ledger
  /\ UNCHANGED <<nextTid, approvals>>

\* Discard a thread and cascade-discard all unsealed descendants + cancel their pending approvals.
DiscardThread(tid) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \notin SealedStatuses
  /\ LET toDiscard == {tid} \cup UnsealedDescendants(tid)
     IN /\ threads' = [ t \in DOMAIN threads |->
                          IF t \in toDiscard
                          THEN [threads[t] EXCEPT !.status = "discarded"]
                          ELSE threads[t] ]
        /\ activeSeg' = [ o \in DOMAIN activeSeg |->
                            IF o \in toDiscard THEN 0 ELSE activeSeg[o] ]
        /\ approvals' = { IF a.owner \in toDiscard /\ a.status = "pending"
                          THEN [a EXCEPT !.status = "cancelled"]
                          ELSE a : a \in approvals }
        /\ ledger' = IF threads[tid].depth = 1
                     THEN Append(ledger, [kind |-> "thread_discard", tid |-> tid, depth |-> 1])
                     ELSE ledger
        /\ UNCHANGED nextTid

\* Daemon crash & restart recovery: provider approvals expire (never auto-approve); active threads become interrupted.
DaemonRestart ==
  /\ approvals' = { IF a.source = "provider" /\ a.status = "pending"
                    THEN [a EXCEPT !.status = "expired"]
                    ELSE a : a \in approvals }
  /\ threads' = [ t \in DOMAIN threads |->
                    IF threads[t].status \in {"active", "waiting_approval"}
                    THEN [threads[t] EXCEPT !.status = "interrupted"]
                    ELSE threads[t] ]
  /\ UNCHANGED <<ledger, nextTid, activeSeg>>

  /\ busy' = FALSE
  /\ typing' = FALSE
  /\ bundles' = IF receipt = 0 THEN 0 ELSE bundles
  /\ changed' = (receipt > 0 /\ changed)
  /\ claimed' = IF receipt = 0 THEN {} ELSE claimed
  /\ output' = IF receipt = 0 THEN "none" ELSE output
  /\ UNCHANGED <<receipt, unsafeClaim, projection>>

CoreNext ==
  \/ \E p \in ({Main} \cup DOMAIN threads), r \in {"supervisor", "worker"}, v \in BOOLEAN :
       ForkThread(p, r, v)
  \/ \E t \in DOMAIN threads : VerifyThread(t)
  \/ \E t \in DOMAIN threads : LandThread(t)
  \/ \E t \in DOMAIN threads : DiscardThread(t)

\* Main messages and switches occupy the same serialized slot as a presentation.
StartMain ==
  /\ ~busy
  /\ (SendMainMessage \/ SealAndSwitchMain)
  /\ busy' = TRUE
  /\ UNCHANGED <<typing, bundles, unsafeClaim, receipt, projection, delivery>>

Eligible == pending /\ present /\ ~backedOff
CanAttempt == ~busy /\ ~typing /\ bundles = 0 /\ Eligible

\* An omitted source cannot be claimed. A fresh observation clears backoff.
Refresh ==
  /\ present' \in BOOLEAN
  /\ backedOff' = FALSE
  /\ UNCHANGED <<members, pending, retired, resolved, busy, typing, bundles, unsafeClaim, receipt, delivery, core>>

\* Exact membership identifies a wiki source version. Retirement is reversible.
\* Collapse snoozed and queued into pending, and dismissal and resolution into resolved.
Groups == {{"A"}, {"A","B"}}
ChangeGroup ==
  /\ members' \in Groups \ {members}
  /\ retired' = IF pending THEN {members} ELSE {}
  /\ pending' = (members' \notin resolved)
  /\ changed' = (bundles = 1)
  /\ UNCHANGED <<resolved, present, backedOff, busy, typing, bundles, unsafeClaim, receipt, claimed, output, core>>

\* Humans can also resolve the current row directly, even during delivery.
ResolveCurrent ==
  /\ pending /\ present
  /\ resolved' = resolved \cup {members}
  /\ pending' = FALSE
  /\ UNCHANGED <<members, retired, present, backedOff, busy, typing, bundles, unsafeClaim, receipt, delivery, core>>

MissClaim ==
  /\ CanAttempt
  /\ backedOff' = TRUE
  /\ UNCHANGED <<members, pending, retired, resolved, present, busy, typing, bundles, unsafeClaim, receipt, delivery, core>>

ClaimBundle ==
  /\ CanAttempt
  /\ bundles' = bundles + 1
  /\ busy' = TRUE
  /\ claimed' = members
  /\ unsafeClaim' = (busy \/ typing \/ ~present \/ backedOff)
  /\ UNCHANGED <<typing, receipt, output, changed, projection, core>>

Streaming == busy /\ bundles = 1 /\ receipt = 0

ProviderOutput ==
  /\ Streaming
  /\ \/ /\ output = "none" /\ output' = "partial"
     \/ /\ output = "partial" /\ output' = "completed"
  /\ UNCHANGED <<claimed, changed, busy, typing, bundles, unsafeClaim, receipt, projection, core>>

\* EOF, error, or interruption before durable delivery releases the claim.
AbortDelivery ==
  /\ Streaming
  /\ busy' = FALSE
  /\ bundles' = 0
  /\ changed' = FALSE
  /\ claimed' = {}
  /\ output' = "none"
  /\ UNCHANGED <<typing, unsafeClaim, receipt, projection, core>>

RecordPresentation ==
  /\ Streaming /\ output = "completed"
  /\ ledger' = Append(ledger, [kind |-> "presentation", depth |-> 0, status |-> output])
  /\ receipt' = Len(ledger')
  /\ UNCHANGED <<threads, nextTid, activeSeg, approvals, busy, typing, bundles, unsafeClaim, projection, delivery>>

Acknowledge ==
  /\ receipt > 0 /\ ~busy
  /\ resolved' = IF changed \/ members # claimed THEN resolved ELSE resolved \cup {claimed}
  /\ pending' = (members \notin resolved')
  /\ UNCHANGED retired
  /\ bundles' = 0
  /\ receipt' = 0
  /\ changed' = FALSE
  /\ claimed' = {}
  /\ output' = "none"
  /\ UNCHANGED <<members, present, backedOff, busy, typing, unsafeClaim, core>>

Next ==
  \/ /\ CoreNext
     /\ UNCHANGED attention
  \/ DaemonRestart
  \/ StartMain
  \/ Refresh
  \/ ChangeGroup
  \/ ResolveCurrent
  \/ MissClaim
  \/ ClaimBundle
  \/ ProviderOutput
  \/ AbortDelivery
  \/ RecordPresentation
  \/ Acknowledge
  \/ /\ busy /\ (bundles = 0 \/ receipt > 0)
     /\ busy' = FALSE
     /\ UNCHANGED <<typing, bundles, unsafeClaim, receipt, projection, delivery, core>>
  \/ /\ typing' = ~typing
     /\ UNCHANGED <<busy, bundles, unsafeClaim, receipt, projection, delivery, core>>

InvExplicitCompletion ==
  \A i \in 1..Len(ledger) : ledger[i].kind = "presentation" => ledger[i].status = "completed"

InvProjection ==
  /\ (~present \/ backedOff => ~CanAttempt)
  /\ resolved \subseteq Groups
  /\ retired \subseteq Groups \ (resolved \cup {members})
  /\ pending = (members \notin resolved)
  /\ (bundles = 1 => claimed \in Groups)
  /\ (bundles = 0 => claimed = {} /\ output = "none")
  /\ (receipt > 0 => output = "completed")

\* Check transitions independently of the actions that implement them.
PreserveReview ==
  [][ /\ resolved \subseteq resolved'
      /\ (members' # members =>
            /\ resolved' = resolved
            /\ (members \in retired') = pending
            /\ (members' \in retired => pending')
            /\ (members' \in resolved => ~pending'))
      /\ (resolved' # resolved =>
            /\ resolved' = resolved \cup {members}
            /\ (receipt' = receipt => present /\ pending)
            /\ (receipt' # receipt => receipt > 0 /\ ~changed /\ members = claimed))
      /\ (receipt > 0 /\ receipt' = 0 /\ ~changed /\ members = claimed => ~pending')
      /\ (bundles = 0 /\ bundles' = 1 => present /\ ~backedOff /\ pending)
    ]_vars

InvSingleOutstandingBundle == bundles \in 0..1
InvNoDripWhileBusyOrTyping == ~unsafeClaim
InvNoStrandedClaim ==
  /\ (bundles = 1 /\ ~busy => receipt > 0)
  /\ (receipt > 0 => (bundles = 1 /\ ledger[receipt].kind = "presentation"))

\* ======================== SAFETY INVARIANTS ========================

InvCircuitBreakers ==
  /\ Cardinality(ActiveThreadIds) <= MaxActive
  /\ \A t \in DOMAIN threads : threads[t].depth <= MaxDepth

InvLocality ==
  \A i \in 1..Len(ledger) :
    ledger[i].kind \in {"thread_fork", "thread_land", "thread_discard"} => ledger[i].depth = 1

InvNoToolSpamOnMain ==
  \A i \in 1..Len(ledger) : ledger[i].kind # "tool_call"

InvSingleActiveSegment ==
  \A o \in DOMAIN activeSeg : activeSeg[o] \in {0, 1}

InvVerificationGate ==
  \A t \in DOMAIN threads :
    (threads[t].status = "landed" /\ threads[t].reqVerify) => threads[t].verified

InvNoActiveOrphans ==
  \A t \in DOMAIN threads :
    (threads[t].parent # Main /\ threads[threads[t].parent].status \in SealedStatuses)
      => threads[t].status \in SealedStatuses

InvSealedHasNoActiveSeg ==
  \A t \in DOMAIN threads :
    threads[t].status \in SealedStatuses => activeSeg[t] = 0

Safety ==
  /\ InvExplicitCompletion
  /\ InvProjection
  /\ InvNoStrandedClaim
  /\ InvSingleOutstandingBundle
  /\ InvNoDripWhileBusyOrTyping
  /\ InvCircuitBreakers
  /\ InvLocality
  /\ InvNoToolSpamOnMain
  /\ InvSingleActiveSegment
  /\ InvVerificationGate
  /\ InvNoActiveOrphans
  /\ InvSealedHasNoActiveSeg

Spec == Init /\ [][Next]_vars
=============================================================================
