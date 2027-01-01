import XCTest
@testable import PitchforkMobile

final class ReviewerHidingTests: XCTestCase {
    private let now = "2026-12-31T15:00:00.000Z"

    func testLedgerEntryDecodesThreadRoleStrictlyOnThreadFork() throws {
        let forkJSON = """
        {
          "seq": 10,
          "id": "ent_fork_rev",
          "kind": "thread_fork",
          "actor": "main",
          "createdAt": "2026-12-31T15:00:00.000Z",
          "refs": [],
          "role": "reviewer",
          "threadId": "thr_rev_json",
          "title": "Code review pass"
        }
        """
        let fork = try JSONDecoder().decode(LedgerEntry.self, from: Data(forkJSON.utf8))
        XCTAssertEqual(fork.role, "reviewer")
        XCTAssertEqual(fork.threadRole, "reviewer")
        XCTAssertTrue(ReviewerProvenance.isReviewerFork(entry: fork, thread: nil))

        let msgJSON = """
        {
          "seq": 11,
          "id": "ent_msg",
          "kind": "message",
          "actor": "main",
          "createdAt": "2026-12-31T15:00:00.000Z",
          "refs": [],
          "role": "reviewer",
          "text": "Not a fork"
        }
        """
        let msg = try JSONDecoder().decode(LedgerEntry.self, from: Data(msgJSON.utf8))
        XCTAssertNil(msg.threadRole)
        XCTAssertFalse(ReviewerProvenance.isReviewerFork(entry: msg, thread: nil))
        XCTAssertFalse(ReviewerProvenance.isReviewerEntry(msg, reviewerThreadIds: ["thr_rev_json"]))
    }

    func testReviewerDetectedFromThreadRecordAndForkEntryHidesAllReviewerEventsFromMainChat() {
        let threads: [String: ThreadSummary] = [
            // Detected purely via ThreadSummary.role (entry has no role)
            "thr_rev_by_thread": ThreadSummary(
                id: "thr_rev_by_thread",
                title: "Pass 1 check",
                role: "reviewer",
                status: "discarded",
                createdAt: now,
                updatedAt: now
            ),
            // Detected via thread_fork entry even when ThreadSummary.role is worker
            "thr_rev_by_entry": ThreadSummary(
                id: "thr_rev_by_entry",
                title: "Pass 2 check",
                role: "worker",
                status: "landed",
                createdAt: now,
                updatedAt: now
            ),
            // Case-insensitive + whitespace trimmed role
            "thr_rev_case": ThreadSummary(
                id: "thr_rev_case",
                title: "Pass 3 check",
                role: " Reviewer ",
                status: "active",
                createdAt: now,
                updatedAt: now
            ),
            // Normal worker whose title happens to include "review" / "audit" MUST stay visible
            "thr_worker_landed": ThreadSummary(
                id: "thr_worker_landed",
                title: "Review flow refactor",
                role: "worker",
                status: "landed",
                createdAt: now,
                updatedAt: now
            ),
            "thr_worker_discarded": ThreadSummary(
                id: "thr_worker_discarded",
                title: "Audit export draft",
                role: "worker",
                status: "discarded",
                createdAt: now,
                updatedAt: now
            ),
            "thr_supervisor": ThreadSummary(
                id: "thr_supervisor",
                title: "Release lead",
                role: "supervisor",
                status: "landed",
                createdAt: now,
                updatedAt: now
            ),
        ]

        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", createdAt: now, threadId: "thr_rev_by_thread", title: "Pass 1 check"),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_steer", createdAt: now, text: "Check dark mode", threadId: "thr_rev_by_thread"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_wake", createdAt: now, threadId: "thr_rev_by_thread"),
            LedgerEntry(seq: 4, id: "e4", kind: "thread_failed", createdAt: now, threadId: "thr_rev_by_thread", reason: "Timeout"),
            LedgerEntry(seq: 5, id: "e5", kind: "thread_discard", createdAt: now, threadId: "thr_rev_by_thread", reason: "Found spacing bug"),

            LedgerEntry(seq: 6, id: "e6", kind: "thread_fork", createdAt: now, role: "reviewer", threadId: "thr_rev_by_entry", title: "Pass 2 check", threadRole: "reviewer"),
            LedgerEntry(seq: 7, id: "e7", kind: "thread_land", createdAt: now, threadId: "thr_rev_by_entry", summary: "Passed"),

            // Entry-only reviewer with no ThreadSummary record at all
            LedgerEntry(seq: 8, id: "e8", kind: "thread_fork", createdAt: now, role: "reviewer", threadId: "thr_rev_only_entry", title: "Orphan review"),
            LedgerEntry(seq: 9, id: "e9", kind: "thread_discard", createdAt: now, threadId: "thr_rev_only_entry", reason: "Superseded"),

            // Active reviewer
            LedgerEntry(seq: 10, id: "e10", kind: "thread_fork", createdAt: now, threadId: "thr_rev_case", title: "Pass 3 check"),

            // User-facing approval referencing a reviewer MUST remain visible
            LedgerEntry(seq: 11, id: "e11", kind: "approval", actor: "thr_rev_by_thread", createdAt: now, threadId: "main", summary: "Approve release?", approvalId: "apr_1", source: "ask_human", status: "requested"),

            // Normal worker & supervisor events MUST remain visible
            LedgerEntry(seq: 12, id: "e12", kind: "thread_fork", createdAt: now, role: "worker", threadId: "thr_worker_landed", title: "Review flow refactor", threadRole: "worker"),
            LedgerEntry(seq: 13, id: "e13", kind: "thread_land", createdAt: now, threadId: "thr_worker_landed", summary: "Shipped refactor"),
            LedgerEntry(seq: 14, id: "e14", kind: "thread_fork", createdAt: now, role: "worker", threadId: "thr_worker_discarded", title: "Audit export draft", threadRole: "worker"),
            LedgerEntry(seq: 15, id: "e15", kind: "thread_discard", createdAt: now, threadId: "thr_worker_discarded", reason: "Replaced by simpler approach"),
            LedgerEntry(seq: 16, id: "e16", kind: "thread_fork", createdAt: now, role: "supervisor", threadId: "thr_supervisor", title: "Release lead", threadRole: "supervisor"),
            LedgerEntry(seq: 17, id: "e17", kind: "thread_land", createdAt: now, threadId: "thr_supervisor", summary: "Release ready"),
        ]

        let reviewerIds = ReviewerProvenance.reviewerThreadIds(threads: threads, entries: entries)
        XCTAssertEqual(reviewerIds, Set(["thr_rev_by_thread", "thr_rev_by_entry", "thr_rev_only_entry", "thr_rev_case"]))

        let items = TimelineItem.build(from: entries, threads: threads, topics: [], ledgerTags: [:])
        let allActivity = items.flatMap(\.activityEntries)
        let visibleThreadIds = Set(allActivity.compactMap(\.threadId))
        XCTAssertFalse(visibleThreadIds.contains("thr_rev_by_thread"))
        XCTAssertFalse(visibleThreadIds.contains("thr_rev_by_entry"))
        XCTAssertFalse(visibleThreadIds.contains("thr_rev_only_entry"))
        XCTAssertFalse(visibleThreadIds.contains("thr_rev_case"))

        XCTAssertTrue(visibleThreadIds.contains("thr_worker_landed"))
        XCTAssertTrue(visibleThreadIds.contains("thr_worker_discarded"))
        XCTAssertTrue(visibleThreadIds.contains("thr_supervisor"))
        XCTAssertTrue(items.contains { $0.kind == .approval && $0.approvalId == "apr_1" })

        let discardedWorker = allActivity.first { $0.threadId == "thr_worker_discarded" }
        XCTAssertEqual(discardedWorker?.workerEventKind, .threadDiscard)
        let landedWorker = allActivity.first { $0.threadId == "thr_worker_landed" }
        XCTAssertEqual(landedWorker?.workerEventKind, .threadLand)
        let landedSupervisor = allActivity.first { $0.threadId == "thr_supervisor" }
        XCTAssertEqual(landedSupervisor?.workerEventKind, .threadLand)
    }

    func testReviewerEventBetweenMonologueEntriesDoesNotSplitMonologueGroup() {
        let threads: [String: ThreadSummary] = [
            "thr_mono_1": ThreadSummary(id: "thr_mono_1", title: "Internal monologue", role: "worker", status: "landed", origin: "monologue", createdAt: now, updatedAt: now),
            "thr_mono_2": ThreadSummary(id: "thr_mono_2", title: "Morning check", role: "worker", status: "landed", origin: "monologue_job", createdAt: now, updatedAt: now),
            "thr_rev": ThreadSummary(id: "thr_rev", title: "Taste review", role: "reviewer", status: "landed", createdAt: now, updatedAt: now),
        ]
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "m1", kind: "thread_fork", createdAt: now, origin: "monologue", threadId: "thr_mono_1", title: "Internal monologue"),
            LedgerEntry(seq: 2, id: "r1", kind: "thread_fork", createdAt: now, role: "reviewer", threadId: "thr_rev", title: "Taste review"),
            LedgerEntry(seq: 3, id: "r2", kind: "thread_land", createdAt: now, threadId: "thr_rev", summary: "Passed"),
            LedgerEntry(seq: 4, id: "m2", kind: "thread_fork", createdAt: now, origin: "monologue_job", threadId: "thr_mono_2", title: "Morning check"),
        ]
        let items = TimelineItem.build(from: entries, threads: threads, topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items.first?.kind, .activityGroup)
        XCTAssertEqual(items.first?.activityEntries.count, 2)
    }

    func testAboveComposerTrayExcludesActiveReviewers() {
        let worker = ThreadSummary(id: "thr_w", title: "Fix layout", role: "worker", status: "active", createdAt: now, updatedAt: now)
        let revByRole = ThreadSummary(id: "thr_r1", title: "Code review", role: "reviewer", status: "active", createdAt: now, updatedAt: now)
        let revByEntry = ThreadSummary(id: "thr_r2", title: "Taste review", role: "worker", status: "active", createdAt: now, updatedAt: now)
        let topic = Topic(id: "top_1", title: "Mobile", status: "active", threadIds: ["thr_w", "thr_r1", "thr_r2"])

        let runningItems = [
            StatusBoardItem(id: "s1", section: "running", kind: "worker", title: "Fix layout", subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: "top_1", topicTitle: "Mobile", threadId: "thr_w", taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 1, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
            StatusBoardItem(id: "s2", section: "running", kind: "worker", title: "Code review", subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: "top_1", topicTitle: "Mobile", threadId: "thr_r1", taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 2, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
            StatusBoardItem(id: "s3", section: "running", kind: "worker", title: "Taste review", subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: "top_1", topicTitle: "Mobile", threadId: "thr_r2", taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 3, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
            StatusBoardItem(id: "s4", section: "running", kind: "reviewer", title: "Orphan review", subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: "top_1", topicTitle: "Mobile", threadId: "thr_r3", taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 4, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
        ]

        let tray = AboveComposerTraySnapshot.build(
            threads: [worker, revByRole, revByEntry],
            needsYouCount: 0,
            topics: [topic],
            runningItems: runningItems,
            reviewerThreadIds: ["thr_r2"]
        )
        XCTAssertEqual(tray.runningWorkers.map(\.id), ["thr_w"])
        XCTAssertEqual(tray.dockSummary.runningCount, 1)
        XCTAssertEqual(tray.topicSummaries.first?.runningCount, 1)
    }

    @MainActor
    func testStoreExcludesEntryOnlyReviewerFromRunningAndTray() {
        let store = PitchforkStore()
        let worker = ThreadSummary(id: "thr_w", title: "Build feature", role: "worker", status: "active", createdAt: now, updatedAt: now)
        let entryOnlyRev = ThreadSummary(id: "thr_r_entry", title: "Peer review", role: "worker", status: "active", createdAt: now, updatedAt: now)
        store.threadsById = ["thr_w": worker, "thr_r_entry": entryOnlyRev]
        XCTAssertEqual(store.runningThreads.count, 2)

        store.entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", createdAt: now, role: "reviewer", threadId: "thr_r_entry", title: "Peer review", threadRole: "reviewer"),
        ]
        XCTAssertEqual(store.reviewerThreadIds, Set(["thr_r_entry"]))
        XCTAssertEqual(store.runningThreads.map(\.id), ["thr_w"])
        XCTAssertEqual(store.activeWorkers.map(\.id), ["thr_w"])
        XCTAssertEqual(store.aboveComposerTray.runningWorkers.map(\.id), ["thr_w"])
    }

    func testLedgerTreeKeepsReviewerRunsVisibleAndBadgedForTopLevelAndNestedDiscarded() {
        let host = ThreadSummary(
            id: "thr_HOST1234ABCD",
            title: "Spacing fix",
            role: "worker",
            status: "landed",
            landSummary: "Fixed trailing gutter.",
            createdAt: "2026-12-31T14:00:00.000Z",
            updatedAt: "2026-12-31T14:05:00.000Z",
            sealedAt: "2026-12-31T14:05:00.000Z"
        )
        let nestedDiscarded = ThreadSummary(
            id: "thr_rev_nested_old",
            title: "Review pass 1",
            goal: "Audit thr_HOST1234ABCD spacing",
            role: "reviewer",
            status: "discarded",
            landSummary: "Discarded: 2pt crowding.",
            createdAt: "2026-12-31T14:06:00.000Z",
            updatedAt: "2026-12-31T14:07:00.000Z",
            sealedAt: "2026-12-31T14:07:00.000Z"
        )
        let nestedLanded = ThreadSummary(
            id: "thr_rev_nested_ok",
            title: "Review pass 2",
            goal: "Re-audit thr_HOST1234ABCD spacing",
            role: "worker", // Detected via thread_fork entry below
            status: "landed",
            landSummary: "Passed.",
            createdAt: "2026-12-31T14:08:00.000Z",
            updatedAt: "2026-12-31T14:09:00.000Z",
            sealedAt: "2026-12-31T14:09:00.000Z"
        )
        let standaloneRev = ThreadSummary(
            id: "thr_rev_top",
            title: "Standalone check",
            goal: "Check dark and light contrast",
            role: "reviewer",
            status: "discarded",
            landSummary: "Discarded: muted label below 4.5:1.",
            createdAt: "2026-12-31T14:10:00.000Z",
            updatedAt: "2026-12-31T14:11:00.000Z",
            sealedAt: "2026-12-31T14:11:00.000Z"
        )
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", createdAt: nestedLanded.createdAt, role: "reviewer", threadId: nestedLanded.id, title: nestedLanded.title, threadRole: "reviewer"),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_land", createdAt: nestedLanded.updatedAt, threadId: nestedLanded.id, summary: "Passed."),
        ]

        let tree = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: [host, nestedDiscarded, nestedLanded, standaloneRev],
            entries: entries,
            topics: [],
            topicFilters: [],
            serverSummaries: [:],
            pages: [],
            designs: []
        )

        let topItem = tree.first { $0.threadId == standaloneRev.id }
        XCTAssertNotNil(topItem)
        XCTAssertTrue(topItem?.isReviewer == true)
        XCTAssertEqual(topItem?.statusLabel, "Discarded")

        let hostItem = tree.first { $0.threadId == host.id }
        XCTAssertNotNil(hostItem)
        XCTAssertFalse(hostItem?.isReviewer == true)
        XCTAssertEqual(hostItem?.children.map(\.threadId), [nestedLanded.id])
        XCTAssertTrue(hostItem?.children.first?.isReview == true)
        XCTAssertEqual(hostItem?.discardedChildren.map(\.threadId), [nestedDiscarded.id])
        XCTAssertTrue(hostItem?.discardedChildren.first?.isReview == true)

        // Searching "review" matches reviewer runs cleanly
        let filtered = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: [host, nestedDiscarded, nestedLanded, standaloneRev],
            entries: entries,
            topics: [],
            topicFilters: [],
            serverSummaries: [:],
            pages: [],
            designs: [],
            searchQuery: "review"
        )
        XCTAssertTrue(filtered.contains { $0.threadId == standaloneRev.id })
        XCTAssertTrue(filtered.contains { $0.threadId == host.id })
    }

    #if DEBUG || targetEnvironment(simulator)
    func testStressFixturesHideReviewersInMainChatAndKeepThemInLedger() {
        let snap = StressFixtures.snapshot()
        let threadsById = Dictionary(snap.threads.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let items = TimelineItem.build(from: snap.ledger.entries, threads: threadsById, topics: snap.statusBoard?.topics ?? [], ledgerTags: [:])

        XCTAssertFalse(items.contains { $0.threadId == "thr_stress_rev_1" })
        XCTAssertFalse(items.contains { $0.threadId == "thr_stress_rev_2" })
        XCTAssertTrue(items.contains { $0.threadId == "thr_stress_contrast" })
        XCTAssertTrue(items.contains { $0.threadId == "thr_stress_typo" })

        let tree = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: snap.threads,
            entries: snap.ledger.entries,
            topics: snap.statusBoard?.topics ?? [],
            topicFilters: [],
            serverSummaries: snap.ledgerSummaries ?? [:],
            pages: [],
            designs: []
        )
        let rev1 = tree.first { $0.threadId == "thr_stress_rev_1" }
        let rev2 = tree.first { $0.threadId == "thr_stress_rev_2" }
        XCTAssertEqual(rev1?.isReviewer, true)
        XCTAssertEqual(rev1?.statusLabel, "Discarded")
        XCTAssertEqual(rev2?.isReviewer, true)
        XCTAssertNil(rev2?.statusLabel)
        XCTAssertGreaterThanOrEqual(rev1?.bullets.count ?? 0, 2)
        XCTAssertGreaterThanOrEqual(rev2?.bullets.count ?? 0, 2)

        // Verify cached summary sourceHashes match live threads so v2 summaries never go stale
        let summaries = snap.ledgerSummaries ?? [:]
        for revId in ["thr_stress_rev_1", "thr_stress_rev_2"] {
            let thr = try! XCTUnwrap(threadsById[revId])
            let expectedHash = LedgerSummaryHelpers.computeSourceHash(.init(
                key: "thr:\(thr.id)",
                kind: "thread",
                title: thr.title,
                goal: thr.goal,
                outcome: thr.landSummary,
                status: thr.status,
                role: thr.role
            ))
            XCTAssertEqual(summaries["thr:\(thr.id)"]?.sourceHash, expectedHash)
        }
    }
    #endif

    func testOrdinaryChildWorkerWithReviewOrAuditTitleIsNotBadgedOrMatchedAsReview() {
        let parent = ThreadSummary(
            id: "thr_PARNT1234ABC",
            title: "Export pipeline",
            role: "supervisor",
            status: "active",
            createdAt: "2026-12-31T14:00:00.000Z",
            updatedAt: "2026-12-31T14:05:00.000Z"
        )
        let childWorker = ThreadSummary(
            id: "thr_CHILD1234ABC",
            parentId: parent.id,
            rootAncestorId: parent.id,
            depth: 2,
            title: "Audit export draft",
            role: "worker",
            status: "landed",
            landSummary: "Generated CSV schema draft.",
            createdAt: "2026-12-31T14:01:00.000Z",
            updatedAt: "2026-12-31T14:04:00.000Z",
            sealedAt: "2026-12-31T14:04:00.000Z"
        )
        let tree = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: [parent, childWorker],
            entries: [],
            topics: [],
            topicFilters: [],
            serverSummaries: [:],
            pages: [],
            designs: []
        )
        let parentItem = tree.first { $0.threadId == parent.id }
        XCTAssertNotNil(parentItem)
        XCTAssertEqual(parentItem?.children.map(\.threadId), [childWorker.id])
        XCTAssertEqual(parentItem?.children.first?.isReview, false)
        XCTAssertEqual(parentItem?.rollupLabel, "1 worker")

        // Searching "review" must NOT match a parent whose only child is an ordinary worker titled "Audit export draft"
        let searchHits = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: [parent, childWorker],
            entries: [],
            topics: [],
            topicFilters: [],
            serverSummaries: [:],
            pages: [],
            designs: [],
            searchQuery: "review"
        )
        XCTAssertTrue(searchHits.isEmpty)
    }

    func testMainChatParentStripExcludesReviewerChildrenWhileKeepingDetailInspection() {
        let supervisor = ThreadSummary(
            id: "thr_SUP12345678",
            title: "Layout polish",
            role: "supervisor",
            status: "active",
            createdAt: now,
            updatedAt: now
        )
        let revChildByRole = ThreadSummary(
            id: "thr_REVC1234567",
            parentId: supervisor.id,
            rootAncestorId: supervisor.id,
            depth: 2,
            title: "Taste check",
            role: "reviewer",
            status: "active",
            createdAt: now,
            updatedAt: now
        )
        let revChildByEntry = ThreadSummary(
            id: "thr_REVE1234567",
            parentId: supervisor.id,
            rootAncestorId: supervisor.id,
            depth: 2,
            title: "Code check",
            role: "worker",
            status: "landed",
            createdAt: now,
            updatedAt: now
        )
        let revChildSubtreeOnly = ThreadSummary(
            id: "thr_REVS1234567",
            parentId: supervisor.id,
            rootAncestorId: supervisor.id,
            depth: 2,
            title: "Subtree review",
            role: "reviewer",
            status: "discarded",
            createdAt: now,
            updatedAt: now
        )
        let liveMap = [
            supervisor.id: supervisor,
            revChildByRole.id: revChildByRole,
            revChildByEntry.id: revChildByEntry,
        ]
        let revIds: Set<String> = [revChildByRole.id, revChildByEntry.id]

        // Supervisor with ONLY reviewer children reports 0 sub-workers in Main Chat strips
        XCTAssertEqual(
            ThreadSummary.directNonReviewerChildren(of: supervisor.id, in: Array(liveMap.values), reviewerThreadIds: revIds).count,
            0
        )
        XCTAssertTrue(
            mergedDirectChildren(
                of: supervisor.id,
                threadsById: liveMap,
                subtree: [revChildSubtreeOnly],
                excludeReviewers: true,
                reviewerThreadIds: revIds
            ).isEmpty
        )
        // Full child inspection (ThreadDetailView) keeps all 3 reviewer children intact
        XCTAssertEqual(
            mergedDirectChildren(
                of: supervisor.id,
                threadsById: liveMap,
                subtree: [revChildSubtreeOnly]
            ).count,
            3
        )
    }

    @MainActor
    func testProjectRunningAndAssociatedCountsExcludeReviewers() {
        let store = PitchforkStore()
        let worker = ThreadSummary(id: "thr_PW12345678", title: "Ship fix", role: "worker", status: "active", createdAt: now, updatedAt: now)
        let revByRole = ThreadSummary(id: "thr_PR12345678", title: "Taste audit", role: "reviewer", status: "active", createdAt: now, updatedAt: now)
        let revByEntry = ThreadSummary(id: "thr_PE12345678", title: "Code audit", role: "worker", status: "active", createdAt: now, updatedAt: now)
        let topic = Topic(id: "top_proj_rev", title: "Mobile", status: "active", threadIds: [worker.id, revByRole.id, revByEntry.id])

        store.threadsById = [worker.id: worker, revByRole.id: revByRole, revByEntry.id: revByEntry]
        store.entries = [
            LedgerEntry(seq: 1, id: "e_pe", kind: "thread_fork", createdAt: now, role: "reviewer", threadId: revByEntry.id, title: revByEntry.title, threadRole: "reviewer"),
        ]
        store.statusBoard = StatusBoardResponse(
            needsYou: [],
            running: [
                StatusBoardItem(id: "r1", section: "running", kind: "worker", title: worker.title, subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: topic.id, topicTitle: topic.title, threadId: worker.id, taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 1, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
                StatusBoardItem(id: "r2", section: "running", kind: "worker", title: revByRole.title, subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: topic.id, topicTitle: topic.title, threadId: revByRole.id, taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 2, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
                StatusBoardItem(id: "r3", section: "running", kind: "worker", title: revByEntry.title, subtitle: nil, status: "active", phase: nil, currentAction: nil, topicId: topic.id, topicTitle: topic.title, threadId: revByEntry.id, taskId: nil, approvalId: nil, proposalId: nil, proposalIds: nil, inboxId: nil, pageId: nil, designId: nil, ledgerSeq: 3, replyTier: nil, createdAt: now, updatedAt: now, children: nil),
            ],
            queued: [],
            recentlyDone: [],
            topics: [topic],
            ledgerTags: [:],
            triageMode: "tag_only"
        )

        XCTAssertEqual(store.topicCounts(for: topic).workers, 1)
        let filteredRunning = AboveComposerTraySnapshot.filterTrulyRunningItems(
            store.statusBoard.running,
            threadsById: store.threadsById,
            reviewerThreadIds: store.reviewerThreadIds
        ).filter {
            AboveComposerTraySnapshot.itemMatchesTopic($0, topicId: topic.id)
        }
        XCTAssertEqual(filteredRunning.map(\.threadId), [worker.id])
    }

    @MainActor
    func testTopicCountsExcludeCachedOnlyReviewerAbsentFromLiveThreadsAndEntries() {
        let store = PitchforkStore()
        let worker = ThreadSummary(id: "thr_CW12345678", title: "Ship feature", role: "worker", status: "active", createdAt: now, updatedAt: now)
        let cachedOnlyRev = ThreadSummary(id: "thr_CR12345678", title: "Cached taste review", role: "reviewer", status: "landed", createdAt: now, updatedAt: now)
        let topic = Topic(id: "top_cached_rev", title: "Mobile", status: "active", threadIds: [worker.id, cachedOnlyRev.id])

        // Live threadsById and entries intentionally omit cachedOnlyRev.
        store.threadsById = [worker.id: worker]
        store.entries = []
        store.topicHubCache.setValue(
            TopicHubResponse(topic: topic, threads: [worker, cachedOnlyRev]),
            forKey: topic.id
        )

        XCTAssertFalse(store.reviewerThreadIds.contains(cachedOnlyRev.id))
        XCTAssertEqual(store.topicCounts(for: topic).workers, 1)
    }
}
