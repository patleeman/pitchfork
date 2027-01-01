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
 *
 * Legacy retirement note:
 * The legacy `attention` tuple and `PreserveReview` review-drip properties were
 * intentionally retired when Communication Contract Slice 1 removed legacy
 * `inbox`/`attention_bundles` from the codebase. Their v16 `attention_items`
 * replacement is tracked for `formal/AttentionQueue.qnt` (FV-3).
 *)
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS
  MaxDepth,
  MaxActive,
  MaxThreads,
  Providers

VARIABLES
  ledger,         \* Sequence of immutable records on `main`
  threads,        \* Function: tid -> record [parent, depth, role, status, reqVerify, verified]
  activeSeg,      \* Function: owner (Main or tid) -> 0 (none) or 1 (active)
  approvals,      \* Set of records [id, owner, source, status]
  wikiProposals,  \* Set of records [id, owner, path, action, status]
  steps           \* Finite exhaustive-search horizon

vars == <<ledger, threads, activeSeg, approvals, wikiProposals, steps>>

SmallLedger == Len(ledger) <= 2
SmallSteps == steps <= 6
SmallInteractions ==
  /\ Cardinality(approvals) <= 2
  /\ Cardinality(wikiProposals) <= 2

Main == 0 \* Thread IDs start at 1. TLC requires comparable owner keys.

(* Match live runtime capacity accounting (`packages/store/src/sqlite-ledger-store.ts`
 * and `packages/runtime/src/engine.ts`): active, waiting_approval, and
 * non-interactive ready_to_land threads consume MaxActive. Interrupted, landed,
 * and discarded threads do not. *)
ActiveStatuses == {"active", "waiting_approval", "ready_to_land"}
ReadyStatuses == {"ready_to_land"}
SealedStatuses == {"landed", "discarded"}
InterruptedStatuses == {"interrupted"}
RestartableStatuses == {"active", "waiting_approval"}
VerifiableStatuses == {"active", "ready_to_land"}

ActiveThreadIds ==
  { t \in DOMAIN threads : threads[t].status \in ActiveStatuses }

(* Walk each thread's parent chain to Main. This remains correct for any MaxDepth;
 * sealed threads are still ancestors, so only their unsealed descendants are
 * returned by UnsealedDescendants. *)
RECURSIVE Ancestors(_)
Ancestors(tid) ==
  IF tid = Main
    THEN {Main}
    ELSE IF tid \in DOMAIN threads
      THEN {tid} \cup Ancestors(threads[tid].parent)
      ELSE {}

UnsealedDescendants(root) ==
  { t \in DOMAIN threads :
      t # root /\ threads[t].status \notin SealedStatuses /\
      root \in Ancestors(t) }

Init ==
  /\ ledger = <<>>
  /\ threads = [ t \in {} |-> 0 ]
  /\ activeSeg = [ o \in {Main} |-> 0 ]
  /\ approvals = {}
  /\ wikiProposals = {}
  /\ steps = 0

\* Send a human/assistant message turn on `main` (tool traces never enter `ledger`).
SendMainMessage ==
  /\ ledger' = Append(ledger, [kind |-> "message", depth |-> 0])
  /\ activeSeg' = [activeSeg EXCEPT ![Main] = 1]
  /\ UNCHANGED <<threads, approvals, wikiProposals>>

\* Switch provider or /new reset on `main`: seals active segment cleanly (never creates 2 active).
SealAndSwitchMain ==
  /\ activeSeg[Main] = 1
  /\ ledger' = Append(ledger, [kind |-> "segment_sealed", depth |-> 0])
  /\ activeSeg' = [activeSeg EXCEPT ![Main] = 1]
  /\ UNCHANGED <<threads, approvals, wikiProposals>>

(* Fork from Main or a non-sealed supervisor. Thread IDs are sequential, which
 * removes symmetric thread-ID permutations from TLC's state space. Workers and
 * reviewers cannot fork. *)
ForkThread(parent, role, reqVerify) ==
  /\ Cardinality(DOMAIN threads) < MaxThreads
  /\ Cardinality(ActiveThreadIds) < MaxActive
  /\ role \in {"supervisor", "worker", "reviewer"}
  /\ \/ parent = Main
     \/ (parent \in DOMAIN threads
         /\ threads[parent].role = "supervisor"
         /\ threads[parent].status \notin SealedStatuses
         /\ threads[parent].depth < MaxDepth)
  /\ LET tid == Cardinality(DOMAIN threads) + 1
         d == IF parent = Main THEN 1 ELSE threads[parent].depth + 1
         rec == [parent |-> parent, depth |-> d, role |-> role,
                 status |-> "active", reqVerify |-> reqVerify, verified |-> FALSE]
     IN /\ threads' = [t \in (DOMAIN threads \cup {tid}) |->
                        IF t = tid THEN rec ELSE threads[t]]
        /\ activeSeg' = [o \in (DOMAIN activeSeg \cup {tid}) |->
                         IF o = tid THEN 1 ELSE activeSeg[o]]
        /\ ledger' = IF d = 1
                     THEN Append(ledger, [kind |-> "thread_fork", tid |-> tid, depth |-> 1])
                     ELSE ledger
        /\ UNCHANGED <<approvals, wikiProposals>>

\* Mark a thread verified by passing checks or by a reviewer. A ready thread
\* releases its running segment but still consumes MaxActive until sealed.
VerifyThread(tid) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \in VerifiableStatuses
  /\ threads' = [threads EXCEPT ![tid].verified = TRUE, ![tid].status = "ready_to_land"]
  /\ activeSeg' = [activeSeg EXCEPT ![tid] = 0]
  /\ UNCHANGED <<ledger, approvals, wikiProposals>>

(* Provider approval requests follow the runtime's active -> waiting_approval
 * transition. IDs are sequential and there is at most one pending request per
 * thread. Only pending approvals can be resolved. *)
RequestApproval(tid, source) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status = "active"
  /\ source \in Providers
  /\ Cardinality({ a \in approvals : a.owner = tid /\ a.status = "pending" }) = 0
  /\ approvals' = approvals \cup
       { [id |-> Cardinality(approvals) + 1, owner |-> tid,
         provider |-> source, source |-> "provider", status |-> "pending"] }
  /\ threads' = [threads EXCEPT ![tid].status = "waiting_approval"]
  /\ UNCHANGED <<ledger, activeSeg, wikiProposals>>

ResolveApproval(id, response) ==
  /\ \E a \in approvals :
       a.id = id /\ a.status = "pending" /\
       a.owner \in DOMAIN threads /\ threads[a.owner].status = "waiting_approval"
  /\ response \in {"approved", "denied"}
  /\ approvals' = { IF a.id = id THEN [a EXCEPT !.status = response] ELSE a : a \in approvals }
  /\ threads' = [t \in DOMAIN threads |->
                  IF \E a \in approvals : a.id = id /\ a.status = "pending" /\ a.owner = t
                  THEN [threads[t] EXCEPT !.status = "active"]
                  ELSE threads[t]]
  /\ UNCHANGED <<ledger, activeSeg, wikiProposals>>

(* A supervisor creates a pending proposal. A worker/reviewer attempt is kept
 * as a rejected audit record, never as a pending edit. New revisions supersede
 * the owner's pending proposal at the same path, matching the store. *)
WikiPaths == {"/rules.md"}
WikiActions == {"upsert", "delete"}
ProposeWiki(tid, path, action) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \notin SealedStatuses
  /\ path \in WikiPaths
  /\ action \in WikiActions
  /\ LET status == IF threads[tid].role = "supervisor" THEN "pending" ELSE "rejected"
         proposal == [id |-> Cardinality(wikiProposals) + 1, owner |-> tid,
                      path |-> path, action |-> action, status |-> status]
     IN /\ wikiProposals' =
          { IF p.owner = tid /\ p.path = path /\ p.status = "pending"
            THEN [p EXCEPT !.status = "rejected"]
            ELSE p : p \in wikiProposals } \cup {proposal}
        /\ UNCHANGED <<ledger, threads, activeSeg, approvals>>

\* Land a thread back into its direct parent (requires verification if reqVerify and zero unsealed descendants).
LandThread(tid) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \in ReadyStatuses
  /\ UnsealedDescendants(tid) = {}
  /\ (~threads[tid].reqVerify \/ threads[tid].verified)
  /\ threads' = [threads EXCEPT ![tid].status = "landed"]
  /\ activeSeg' = [activeSeg EXCEPT ![tid] = 0]
  /\ ledger' = IF threads[tid].depth = 1
               THEN Append(ledger, [kind |-> "thread_land", tid |-> tid, depth |-> 1])
               ELSE ledger
  /\ UNCHANGED <<approvals, wikiProposals>>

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
        /\ UNCHANGED wikiProposals

(* Match recoverOnStartup: only active and waiting_approval become interrupted
 * (releasing activeSeg and MaxActive capacity). ready_to_land stays ready and
 * continues to consume MaxActive. Provider approvals expire and never auto-approve. *)
DaemonRestart ==
  /\ approvals' = { IF a.source = "provider" /\ a.status = "pending"
                    THEN [a EXCEPT !.status = "expired"]
                    ELSE a : a \in approvals }
  /\ threads' = [ t \in DOMAIN threads |->
                    IF threads[t].status \in RestartableStatuses
                    THEN [threads[t] EXCEPT !.status = "interrupted"]
                    ELSE threads[t] ]
  /\ activeSeg' = [ o \in DOMAIN activeSeg |->
                    IF o \in DOMAIN threads /\
                       (threads[o].status \in RestartableStatuses \/
                        threads[o].status \in ReadyStatuses)
                    THEN 0
                    ELSE activeSeg[o] ]
  /\ UNCHANGED <<ledger, wikiProposals>>

ResumeInterrupted(tid) ==
  /\ tid \in DOMAIN threads
  /\ threads[tid].status \in InterruptedStatuses
  /\ Cardinality(ActiveThreadIds) < MaxActive
  /\ threads' = [threads EXCEPT ![tid].status = "active"]
  /\ activeSeg' = [activeSeg EXCEPT ![tid] = 1]
  /\ UNCHANGED <<ledger, approvals, wikiProposals>>

CoreNext ==
  \/ \E p \in ({Main} \cup DOMAIN threads),
       r \in {"supervisor", "worker", "reviewer"}, v \in BOOLEAN :
       ForkThread(p, r, v)
  \/ \E t \in DOMAIN threads : VerifyThread(t)
  \/ \E t \in DOMAIN threads, s \in Providers : RequestApproval(t, s)
  \/ \E a \in approvals, response \in {"approved", "denied"} :
       a.status = "pending" /\ ResolveApproval(a.id, response)
  \/ \E t \in DOMAIN threads, p \in WikiPaths, a \in WikiActions :
       ProposeWiki(t, p, a)
  \/ \E t \in DOMAIN threads : LandThread(t)
  \/ \E t \in DOMAIN threads : DiscardThread(t)
  \/ \E t \in DOMAIN threads : ResumeInterrupted(t)

StartMain ==
  /\ (SendMainMessage \/ SealAndSwitchMain)

Next ==
  /\ (CoreNext \/ DaemonRestart \/ StartMain)
  /\ steps' = steps + 1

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

InvReadyToLandHasNoActiveSeg ==
  \A t \in DOMAIN threads :
    threads[t].status \in ReadyStatuses => activeSeg[t] = 0

InvReadyToLandIsAccounted ==
  \A t \in DOMAIN threads :
    threads[t].status \in ReadyStatuses => t \in ActiveThreadIds

InvInterruptedHasNoActiveSeg ==
  \A t \in DOMAIN threads :
    threads[t].status \in InterruptedStatuses => activeSeg[t] = 0

InvInterruptedNotCounted ==
  \A t \in DOMAIN threads :
    threads[t].status \in InterruptedStatuses => t \notin ActiveThreadIds

InvApprovalStatuses ==
  \A a \in approvals : a.status \in {"pending", "approved", "denied", "expired", "cancelled"}

InvPendingApprovalWaits ==
  \A a \in approvals :
    a.status = "pending" => a.owner \in DOMAIN threads /\ threads[a.owner].status = "waiting_approval"

InvUpwardOnlyWikiAuthorship ==
  \A p \in wikiProposals :
    p.status = "rejected" \/
    (p.owner \in DOMAIN threads /\ threads[p.owner].role = "supervisor")

Safety ==
  /\ InvCircuitBreakers
  /\ InvLocality
  /\ InvNoToolSpamOnMain
  /\ InvSingleActiveSegment
  /\ InvVerificationGate
  /\ InvNoActiveOrphans
  /\ InvSealedHasNoActiveSeg
  /\ InvReadyToLandHasNoActiveSeg
  /\ InvReadyToLandIsAccounted
  /\ InvInterruptedHasNoActiveSeg
  /\ InvInterruptedNotCounted
  /\ InvApprovalStatuses
  /\ InvPendingApprovalWaits
  /\ InvUpwardOnlyWikiAuthorship

Spec == Init /\ [][Next]_vars
=============================================================================
