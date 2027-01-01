import XCTest
@testable import PitchforkMobile

final class ActivityDrawerTests: XCTestCase {
    private let baseTime = "2026-12-31T14:20:00.000Z"

    func testMixedOperationalBurstGroupsIntoSingleActivityDrawerBetweenTurns() {
        let threads: [String: ThreadSummary] = [
            "thr_mono_wake": ThreadSummary(id: "thr_mono_wake", title: "Internal monologue", role: "worker", status: "landed", origin: "monologue", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime),
            "thr_mono_job": ThreadSummary(id: "thr_mono_job", title: "Wiki link check", role: "worker", status: "landed", origin: "monologue_job", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime),
            "thr_ready": ThreadSummary(id: "thr_ready", title: "Drawer polish", role: "worker", status: "ready_to_land", createdAt: baseTime, updatedAt: baseTime),
            "thr_landed": ThreadSummary(id: "thr_landed", title: "Voice trim", role: "worker", status: "landed", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime),
            "thr_discarded": ThreadSummary(id: "thr_discarded", title: "Boxed spike", role: "worker", status: "discarded", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime),
        ]
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "m1", kind: "message", actor: "human", createdAt: "2026-12-31T14:19:00.000Z", role: "human", text: "Clean up Chat."),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:00.000Z", origin: "monologue", threadId: "thr_mono_wake", title: "Internal monologue"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:10.000Z", origin: "monologue_job", threadId: "thr_mono_job", title: "Wiki link check"),
            LedgerEntry(seq: 4, id: "e4", kind: "wiki_commit", actor: "thr_mono_wake", createdAt: "2026-12-31T14:20:20.000Z", paths: ["/monologue/notes.md"], sourceEntries: ["extension:monologue"]),
            LedgerEntry(seq: 5, id: "e5", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:30.000Z", threadId: "thr_ready", title: "Drawer polish"),
            LedgerEntry(seq: 6, id: "e6", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:40.000Z", threadId: "thr_landed", title: "Voice trim"),
            LedgerEntry(seq: 7, id: "e7", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:50.000Z", threadId: "thr_discarded", title: "Boxed spike"),
            LedgerEntry(seq: 8, id: "e8", kind: "thread_land", actor: "main", createdAt: "2026-12-31T14:21:00.000Z", threadId: "thr_landed", summary: "Merged cleanly."),
            LedgerEntry(seq: 9, id: "e9", kind: "thread_discard", actor: "main", createdAt: "2026-12-31T14:21:10.000Z", threadId: "thr_discarded", reason: "Competing chrome."),
            LedgerEntry(seq: 10, id: "e10", kind: "wiki_commit", actor: "main", createdAt: "2026-12-31T14:21:20.000Z", paths: ["/projects/pitchfork/mobile.md"]),
            LedgerEntry(seq: 11, id: "e11", kind: "wiki_commit", actor: "main", createdAt: "2026-12-31T14:21:30.000Z", paths: ["/domains/design/visual-craft.md"]),
            LedgerEntry(seq: 12, id: "m2", kind: "message", actor: "main", createdAt: "2026-12-31T14:22:00.000Z", role: "assistant", text: "All grouped."),
        ]

        let items = TimelineItem.build(from: entries, threads: threads, topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 3)
        XCTAssertEqual(items[0].kind, .user)
        XCTAssertEqual(items[1].kind, .activityGroup)
        XCTAssertEqual(items[2].kind, .assistant)

        let group = items[1]
        // 1 wake + 1 job + 1 mono wiki + 3 merged workers + 2 wiki commits = 8 rows.
        XCTAssertEqual(group.activityEntries.count, 8)
        XCTAssertEqual(group.activityEntries.filter { $0.kind == .worker }.count, 3)
        XCTAssertEqual(group.activityEntries.filter { $0.kind == .wikiCommit }.count, 2)
        XCTAssertEqual(group.activityEntries.filter { $0.isMonologue }.count, 3)

        let summary = ActivityGroupSummary.build(entries: group.activityEntries, threadsById: threads)
        XCTAssertEqual(summary.workerCount, 3)
        XCTAssertEqual(summary.wikiCount, 2)
        XCTAssertEqual(summary.readyCount, 1)
        XCTAssertEqual(summary.tone, .attention)
        XCTAssertFalse(summary.hasLiveRunning)
        XCTAssertEqual(summary.label, "3 workers · 1 ready · 2 wiki updates · Monologue")
    }

    func testReviewerThreadsExcludedWithoutSplittingActivityGroup() {
        let threads: [String: ThreadSummary] = [
            "thr_w1": ThreadSummary(id: "thr_w1", title: "Build drawer", role: "worker", status: "landed", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime),
            "thr_rev": ThreadSummary(id: "thr_rev", title: "Independent review", role: "reviewer", status: "landed", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime),
        ]
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_w1", title: "Build drawer"),
            LedgerEntry(seq: 2, id: "r1", kind: "thread_fork", actor: "main", createdAt: baseTime, role: "reviewer", threadId: "thr_rev", title: "Independent review"),
            LedgerEntry(seq: 3, id: "r2", kind: "thread_land", actor: "main", createdAt: baseTime, threadId: "thr_rev", summary: "LGTM"),
            LedgerEntry(seq: 4, id: "e4", kind: "wiki_commit", actor: "main", createdAt: baseTime, paths: ["/projects/pitchfork/mobile.md"]),
        ]

        let items = TimelineItem.build(from: entries, threads: threads, topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].kind, .activityGroup)
        XCTAssertEqual(items[0].activityEntries.count, 2)
        XCTAssertFalse(items[0].activityEntries.contains { $0.threadId == "thr_rev" })
    }

    func testMessagesAndApprovalsNeverCollapseIntoActivityGroup() {
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_a", title: "Worker A"),
            LedgerEntry(seq: 2, id: "a1", kind: "approval", actor: "main", createdAt: baseTime, threadId: "thr_a", summary: "Approve deploy?", approvalId: "apr_1", status: "requested"),
            LedgerEntry(seq: 3, id: "e3", kind: "wiki_commit", actor: "main", createdAt: baseTime, paths: ["/projects/pitchfork/index.md"]),
            LedgerEntry(seq: 4, id: "u1", kind: "message", actor: "human", createdAt: baseTime, role: "human", text: "Go ahead"),
            LedgerEntry(seq: 5, id: "e5", kind: "thread_land", actor: "main", createdAt: baseTime, threadId: "thr_a", summary: "Deployed"),
            LedgerEntry(seq: 6, id: "m1", kind: "message", actor: "main", createdAt: baseTime, role: "assistant", text: "Done."),
        ]

        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        // Worker A fork merges with land at seq 1 (inside group 0), leaving:
        // [activityGroup(thr_a), approval, activityGroup(wiki), user, assistant]
        XCTAssertEqual(items.map(\.kind), [.activityGroup, .approval, .activityGroup, .user, .assistant])
        XCTAssertEqual(items[0].activityEntries.first?.threadId, "thr_a")
        XCTAssertEqual(items[0].activityEntries.first?.workerEventKind, .threadLand)
        XCTAssertEqual(items[2].activityEntries.first?.kind, .wikiCommit)
    }

    func testSingleWorkerAndSingleWikiSummariesUseCleanLabels() {
        let thrLanded = ThreadSummary(id: "t1", title: "Contrast sweep", role: "worker", status: "landed", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime)
        let workerEntry = ActivityGroupEntry(key: "w1", seq: 1, kind: .worker, title: "Contrast sweep", workerEventKind: .threadLand, active: false)
        let workerSummary = ActivityGroupSummary.build(entries: [workerEntry], threadsById: ["t1": thrLanded])
        XCTAssertEqual(workerSummary.singleWorkerVerb, "Landed")
        XCTAssertEqual(workerSummary.singleWorkerTitle, "Contrast sweep")
        XCTAssertEqual(workerSummary.label, "Landed Contrast sweep")
        XCTAssertEqual(workerSummary.tone, .neutral)

        let wikiEntry = ActivityGroupEntry(key: "k1", seq: 2, kind: .wikiCommit, title: "Updated Mobile", wikiPath: "/projects/pitchfork/mobile.md", wikiPaths: ["/projects/pitchfork/mobile.md"])
        let wikiSummary = ActivityGroupSummary.build(entries: [wikiEntry], threadsById: [:])
        XCTAssertEqual(wikiSummary.label, "Updated Mobile")
        XCTAssertFalse(wikiSummary.label.contains(".md"))
    }

    func testTopicFilterSlicesMixedActivityGroupWithoutLeakingUntaggedEntries() {
        let topA = Topic(id: "top_a", title: "Alpha", status: "active", threadIds: ["thr_a"])
        let thrA = ThreadSummary(id: "thr_a", title: "Alpha worker", role: "worker", status: "landed", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime)
        let thrB = ThreadSummary(id: "thr_b", title: "Beta worker", role: "worker", status: "landed", createdAt: baseTime, updatedAt: baseTime, sealedAt: baseTime)
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_a", title: "Alpha worker"),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_b", title: "Beta worker"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_fork", actor: "main", createdAt: baseTime, origin: "monologue", threadId: "thr_mono", title: "Internal monologue"),
            LedgerEntry(seq: 4, id: "e4", kind: "wiki_commit", actor: "main", createdAt: baseTime, paths: ["/domains/design/index.md"]),
        ]

        let items = TimelineItem.build(from: entries, threads: ["thr_a": thrA, "thr_b": thrB], topics: [topA], ledgerTags: [:])
        let filtered = TimelineItem.filterByTopics(items, topicIds: ["top_a"], topicThreadIds: ["thr_a"])
        XCTAssertEqual(filtered.count, 1)
        XCTAssertEqual(filtered[0].kind, .activityGroup)
        XCTAssertEqual(filtered[0].activityEntries.map(\.threadId), ["thr_a"])
    }

    func testLiveStreamingGraceCollapseAndManualOverride() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)

        // Settled historical group always starts collapsed.
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: false,
            hasLiveRunningItem: true,
            lastStreamEventDate: now,
            now: now,
            userOverride: nil
        ))
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: now.addingTimeInterval(-12),
            now: now,
            userOverride: nil
        ))

        // Trailing group with actively running worker stays visible.
        XCTAssertTrue(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: true,
            lastStreamEventDate: nil,
            now: now,
            userOverride: nil
        ))

        // Newly streamed operational event stays briefly visible within 8s grace window, then collapses.
        XCTAssertTrue(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: now.addingTimeInterval(-3.5),
            now: now,
            userOverride: nil
        ))
        XCTAssertEqual(ActivityDrawerVisibility.remainingGraceSeconds(
            lastStreamEventDate: now.addingTimeInterval(-3.5),
            now: now
        ), 4.5, accuracy: 0.001)
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: now.addingTimeInterval(-8.0),
            now: now,
            userOverride: nil
        ))
        XCTAssertEqual(ActivityDrawerVisibility.remainingGraceSeconds(
            lastStreamEventDate: now.addingTimeInterval(-9.0),
            now: now
        ), 0.0, accuracy: 0.001)

        // Manual user collapse overrides live-streaming & grace window.
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: true,
            lastStreamEventDate: now,
            now: now,
            userOverride: false
        ))

        // Manual user expand persists even for settled historical groups.
        XCTAssertTrue(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: false,
            hasLiveRunningItem: false,
            lastStreamEventDate: nil,
            now: now,
            userOverride: true
        ))
    }

    func testAutoExpandedPreviewCapsAtFourRowsUntilExpanded() {
        let entries = (1...7).map { i in
            ActivityGroupEntry(key: "e\(i)", seq: i, kind: .wikiCommit, title: "Updated page \(i)")
        }
        let capped = ActivityDrawerVisibility.sliceForDisplay(entries: entries, userExpanded: false, showAllPreview: false)
        XCTAssertEqual(capped.hiddenCount, 3)
        XCTAssertEqual(capped.visible.map(\.seq), [4, 5, 6, 7])

        let manual = ActivityDrawerVisibility.sliceForDisplay(entries: entries, userExpanded: true, showAllPreview: false)
        XCTAssertEqual(manual.hiddenCount, 0)
        XCTAssertEqual(manual.visible.count, 7)

        let revealed = ActivityDrawerVisibility.sliceForDisplay(entries: entries, userExpanded: false, showAllPreview: true)
        XCTAssertEqual(revealed.hiddenCount, 0)
        XCTAssertEqual(revealed.visible.count, 7)
    }

    func testStableActivityGroupIdentityAcrossStreamedGrowthAndLatestTimestamp() {
        let thrActive = ThreadSummary(id: "thr_s", title: "Stream worker", role: "worker", status: "active", createdAt: "2026-12-31T14:20:00.000Z", updatedAt: "2026-12-31T14:20:00.000Z")
        let initial: [LedgerEntry] = [
            LedgerEntry(seq: 10, id: "e10", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:00.000Z", threadId: "thr_s", title: "Stream worker"),
        ]
        let grown: [LedgerEntry] = initial + [
            LedgerEntry(seq: 11, id: "e11", kind: "wiki_commit", actor: "main", createdAt: "2026-12-31T14:20:30.000Z", paths: ["/projects/pitchfork/mobile.md"]),
            LedgerEntry(seq: 12, id: "e12", kind: "thread_land", actor: "main", createdAt: "2026-12-31T14:21:00.000Z", threadId: "thr_s", summary: "Done"),
        ]

        let items1 = TimelineItem.build(from: initial, threads: ["thr_s": thrActive], topics: [], ledgerTags: [:])
        let items2 = TimelineItem.build(from: grown, threads: ["thr_s": thrActive], topics: [], ledgerTags: [:])
        XCTAssertEqual(items1.count, 1)
        XCTAssertEqual(items2.count, 1)
        // Identity stays anchored to first.seq so SwiftUI preserves ActivityGroupRowView @State.
        XCTAssertEqual(items1[0].key, "act-10")
        XCTAssertEqual(items2[0].key, "act-10")
        XCTAssertEqual(items1[0].entryId, items2[0].entryId)
        XCTAssertEqual(items2[0].activityEntries.count, 2)
        // Merged worker settled at 14:21:00 wins over earlier wiki_commit at 14:20:30.
        XCTAssertEqual(items2[0].at, "2026-12-31T14:21:00.000Z")
        // Stale threadsById ("active") must NOT override settled thread_land ledger event.
        let summary = ActivityGroupSummary.build(entries: items2[0].activityEntries, threadsById: ["thr_s": thrActive])
        XCTAssertFalse(summary.hasLiveRunning)
        XCTAssertEqual(summary.activeCount, 0)
        XCTAssertEqual(summary.tone, .neutral)
    }

    func testMainSeamBuilderUsesSlicedActivityGroupWithoutLeakingEntries() {
        let topA = Topic(id: "top_a", title: "Alpha", status: "active", threadIds: ["thr_a"])
        let thrA = ThreadSummary(id: "thr_a", title: "Alpha worker", role: "worker", status: "landed", createdAt: "2026-12-31T14:20:00.000Z", updatedAt: "2026-12-31T14:20:00.000Z", sealedAt: "2026-12-31T14:20:00.000Z")
        let thrB = ThreadSummary(id: "thr_b", title: "Beta worker", role: "worker", status: "landed", createdAt: "2026-12-31T14:20:10.000Z", updatedAt: "2026-12-31T14:20:10.000Z", sealedAt: "2026-12-31T14:20:10.000Z")
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "e1", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:00.000Z", threadId: "thr_a", title: "Alpha worker"),
            LedgerEntry(seq: 2, id: "e2", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:10.000Z", threadId: "thr_b", title: "Beta worker"),
            LedgerEntry(seq: 3, id: "e3", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:20.000Z", origin: "monologue", threadId: "thr_mono", title: "Internal monologue"),
            LedgerEntry(seq: 4, id: "e4", kind: "wiki_commit", actor: "main", createdAt: "2026-12-31T14:20:30.000Z", paths: ["/domains/design/index.md"]),
        ]

        let items = TimelineItem.build(from: entries, threads: ["thr_a": thrA, "thr_b": thrB], topics: [topA], ledgerTags: [:])
        let blocks = MainSeamBuilder.build(
            items: items,
            topicIds: ["top_a"],
            topicThreadIds: ["thr_a"],
            topicsById: ["top_a": topA]
        )
        XCTAssertEqual(blocks.count, 1)
        guard case .item(let sliced) = blocks[0] else {
            XCTFail("Expected sliced .item block")
            return
        }
        XCTAssertEqual(sliced.kind, .activityGroup)
        XCTAssertEqual(sliced.activityEntries.map(\.threadId), ["thr_a"])
        XCTAssertEqual(sliced.threadId, "thr_a")
        XCTAssertEqual(sliced.threadTitle, "Alpha worker")
        XCTAssertTrue(sliced.wikiPaths.isEmpty)
        XCTAssertEqual(sliced.at, "2026-12-31T14:20:00.000Z")
    }

    func testSettledMonologueEntryIgnoresStaleActiveThreadAndUpdatesTimestamp() {
        let staleActiveMono = ThreadSummary(
            id: "thr_mono_stale",
            title: "Internal monologue",
            role: "worker",
            status: "active",
            origin: "monologue",
            createdAt: "2026-12-31T14:20:00.000Z",
            updatedAt: "2026-12-31T14:20:00.000Z"
        )
        let staleActiveJob = ThreadSummary(
            id: "thr_job_stale",
            title: "Nightly sweep",
            role: "worker",
            status: "active",
            origin: "monologue_job",
            createdAt: "2026-12-31T14:20:05.000Z",
            updatedAt: "2026-12-31T14:20:05.000Z"
        )
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 20, id: "m1", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:00.000Z", origin: "monologue", threadId: "thr_mono_stale", title: "Internal monologue"),
            LedgerEntry(seq: 21, id: "j1", kind: "thread_fork", actor: "main", createdAt: "2026-12-31T14:20:05.000Z", origin: "monologue_job", threadId: "thr_job_stale", title: "Nightly sweep"),
            LedgerEntry(seq: 22, id: "m2", kind: "thread_land", actor: "main", createdAt: "2026-12-31T14:21:15.000Z", threadId: "thr_mono_stale", summary: "All clean."),
            LedgerEntry(seq: 23, id: "j2", kind: "thread_discard", actor: "main", createdAt: "2026-12-31T14:21:40.000Z", threadId: "thr_job_stale", reason: "No longer needed."),
        ]

        let items = TimelineItem.build(
            from: entries,
            threads: ["thr_mono_stale": staleActiveMono, "thr_job_stale": staleActiveJob],
            topics: [],
            ledgerTags: [:]
        )
        XCTAssertEqual(items.count, 1)
        let group = items[0]
        XCTAssertEqual(group.activityEntries.count, 2)
        XCTAssertEqual(group.activityEntries[0].workerEventKind, .threadLand)
        XCTAssertEqual(group.activityEntries[0].at, "2026-12-31T14:21:15.000Z")
        XCTAssertEqual(group.activityEntries[0].detail, "All clean.")
        XCTAssertTrue(group.activityEntries[0].memberSeqs.contains(22))
        XCTAssertEqual(group.activityEntries[1].workerEventKind, .threadDiscard)
        XCTAssertEqual(group.activityEntries[1].at, "2026-12-31T14:21:40.000Z")
        XCTAssertEqual(group.activityEntries[1].detail, "No longer needed.")
        XCTAssertTrue(group.activityEntries[1].memberSeqs.contains(23))
        XCTAssertEqual(group.at, "2026-12-31T14:21:40.000Z")

        let summary = ActivityGroupSummary.build(
            entries: group.activityEntries,
            threadsById: ["thr_mono_stale": staleActiveMono, "thr_job_stale": staleActiveJob]
        )
        XCTAssertFalse(summary.hasLiveRunning)
        XCTAssertEqual(summary.tone, .neutral)
        XCTAssertEqual(summary.workerCount, 0)
        XCTAssertEqual(summary.monologueRunCount, 1)
        XCTAssertEqual(summary.monologueUpdateCount, 1)
    }

    func testGraceReappearResumesMidGraceAndCollapsesAfterExpiry() {
        let start = Date(timeIntervalSince1970: 1_800_000_000)

        // Disappear during grace, reappear mid-grace (3s elapsed -> 5s remaining).
        let midGraceNow = start.addingTimeInterval(3.0)
        let midAction = ActivityDrawerVisibility.reappearAction(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            userOverride: nil,
            lastStreamEventDate: start,
            itemEventDate: start,
            now: midGraceNow
        )
        XCTAssertEqual(midAction, .resumeGrace(remaining: 5.0, referenceNow: midGraceNow))
        XCTAssertTrue(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: start,
            now: midGraceNow,
            userOverride: nil
        ))

        // Disappear during grace, reappear after 8s expiry (11s elapsed -> collapse immediately).
        let expiredNow = start.addingTimeInterval(11.0)
        let expiredAction = ActivityDrawerVisibility.reappearAction(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            userOverride: nil,
            lastStreamEventDate: start,
            itemEventDate: start,
            now: expiredNow
        )
        XCTAssertEqual(expiredAction, .collapseNow(referenceNow: expiredNow))
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: start,
            now: expiredNow,
            userOverride: nil
        ))

        // Fresh mount within 8s of itemEventDate starts grace for remaining duration.
        let freshNow = start.addingTimeInterval(2.5)
        XCTAssertEqual(
            ActivityDrawerVisibility.reappearAction(
                isTrailingGroup: true,
                hasLiveRunningItem: false,
                userOverride: nil,
                lastStreamEventDate: nil,
                itemEventDate: start,
                now: freshNow
            ),
            .startGrace(eventDate: start, remaining: 5.5, referenceNow: freshNow)
        )

        // Manual override or non-trailing group skips auto grace reconciliation.
        XCTAssertEqual(
            ActivityDrawerVisibility.reappearAction(
                isTrailingGroup: true,
                hasLiveRunningItem: false,
                userOverride: true,
                lastStreamEventDate: start,
                itemEventDate: start,
                now: expiredNow
            ),
            .none
        )
        XCTAssertEqual(
            ActivityDrawerVisibility.reappearAction(
                isTrailingGroup: false,
                hasLiveRunningItem: false,
                userOverride: nil,
                lastStreamEventDate: start,
                itemEventDate: start,
                now: midGraceNow
            ),
            .none
        )
    }

    func testResolveScrollTargetMapsNonFirstActivityMemberAndMergedSeqs() {
        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "u1", kind: "message", actor: "human", createdAt: baseTime, role: "human", text: "Start"),
            LedgerEntry(seq: 2, id: "w1", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_1", title: "Worker 1"),
            LedgerEntry(seq: 3, id: "w2", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_2", title: "Worker 2"),
            LedgerEntry(seq: 4, id: "k1", kind: "wiki_commit", actor: "main", createdAt: baseTime, paths: ["/projects/pitchfork/mobile.md"]),
            LedgerEntry(seq: 5, id: "l1", kind: "thread_land", actor: "main", createdAt: "2026-12-31T14:21:00.000Z", threadId: "thr_1", summary: "Landed"),
            LedgerEntry(seq: 6, id: "m1", kind: "message", actor: "main", createdAt: "2026-12-31T14:22:00.000Z", role: "assistant", text: "Done"),
        ]

        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        // Jump to 2nd worker (seq 3), wiki commit (seq 4), and merged land event (seq 5)
        // all resolve to the containing drawer anchor (seq 2) and request auto-expand.
        let rWorker2 = TimelineItem.resolveScrollTarget(for: 3, in: items)
        XCTAssertEqual(rWorker2.anchorSeq, 2)
        XCTAssertEqual(rWorker2.expandActivityGroupKey, "act-2")

        let rWiki = TimelineItem.resolveScrollTarget(for: 4, in: items)
        XCTAssertEqual(rWiki.anchorSeq, 2)
        XCTAssertEqual(rWiki.expandActivityGroupKey, "act-2")

        let rMergedLand = TimelineItem.resolveScrollTarget(for: 5, in: items)
        XCTAssertEqual(rMergedLand.anchorSeq, 2)
        XCTAssertEqual(rMergedLand.expandActivityGroupKey, "act-2")

        // Regular message target resolves to itself without expanding any drawer.
        let rMsg = TimelineItem.resolveScrollTarget(for: 6, in: items)
        XCTAssertEqual(rMsg.anchorSeq, 6)
        XCTAssertNil(rMsg.expandActivityGroupKey)
    }

    func testTransientJumpExpandLeavesUserOverrideNilAndCollapsesCleanly() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)

        // External Ledger jump activates transient expansion without setting userOverride.
        let jumped = ActivityDrawerVisibility.externalJumpState()
        XCTAssertNil(jumped.userOverride)
        XCTAssertTrue(jumped.transientJumpExpanded)

        // While transient jump is active, even a non-trailing historical group renders expanded.
        XCTAssertTrue(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: false,
            hasLiveRunningItem: false,
            lastStreamEventDate: nil,
            now: now,
            userOverride: jumped.userOverride,
            transientJumpExpanded: jumped.transientJumpExpanded
        ))

        // All rows inside the jumped drawer stay visible (bypassing the 4-row live cap).
        let manyEntries = (1...6).map { i in
            ActivityGroupEntry(key: "j\(i)", seq: i, kind: .wikiCommit, title: "Updated \(i)")
        }
        let jumpSlice = ActivityDrawerVisibility.sliceForDisplay(
            entries: manyEntries,
            userExpanded: jumped.userOverride == true || jumped.transientJumpExpanded,
            showAllPreview: false
        )
        XCTAssertEqual(jumpSlice.hiddenCount, 0)
        XCTAssertEqual(jumpSlice.visible.count, 6)

        // First manual tap collapses immediately and clears transient jump flag.
        let afterTap = ActivityDrawerVisibility.manualToggleState(currentlyExpanded: true)
        XCTAssertEqual(afterTap.userOverride, false)
        XCTAssertFalse(afterTap.transientJumpExpanded)
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: true,
            lastStreamEventDate: now,
            now: now,
            userOverride: afterTap.userOverride,
            transientJumpExpanded: afterTap.transientJumpExpanded
        ))

        // Jump during active grace window -> grace expiry clears transient flag and collapses cleanly.
        let graceStart = now
        var liveTransient = jumped.transientJumpExpanded
        var liveRefNow = graceStart.addingTimeInterval(2.0)
        XCTAssertTrue(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: graceStart,
            now: liveRefNow,
            userOverride: jumped.userOverride,
            transientJumpExpanded: liveTransient
        ))

        let expiredAt = graceStart.addingTimeInterval(9.0)
        ActivityDrawerVisibility.applyGraceExpiry(
            transientJumpExpanded: &liveTransient,
            graceReferenceNow: &liveRefNow,
            at: expiredAt
        )
        XCTAssertFalse(liveTransient)
        XCTAssertEqual(liveRefNow, expiredAt)
        XCTAssertFalse(ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: true,
            hasLiveRunningItem: false,
            lastStreamEventDate: graceStart,
            now: liveRefNow,
            userOverride: jumped.userOverride,
            transientJumpExpanded: liveTransient
        ))
    }

    func testLeakedSilentMessagesHiddenWithoutSplittingActivityDrawer() {
        XCTAssertTrue(SilentOutputFilter.isStrictlySilent("<silent/>"))
        XCTAssertTrue(SilentOutputFilter.isStrictlySilent("  <SILENT />  "))
        XCTAssertTrue(SilentOutputFilter.isStrictlySilent("\u{FEFF}<silent/>"))
        XCTAssertTrue(SilentOutputFilter.isStrictlySilent("\u{FEFF}<silent\u{FEFF}/>\u{FEFF}"))
        XCTAssertTrue(SilentOutputFilter.isStrictlySilent("<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast -> ok</silent>"))
        XCTAssertFalse(SilentOutputFilter.isStrictlySilent("<silent>a<silent>b</silent>"))
        XCTAssertFalse(SilentOutputFilter.isStrictlySilent("<silent>a</silent><silent>b</silent>"))
        XCTAssertFalse(SilentOutputFilter.isStrictlySilent("You can reply `<silent/>` to stay quiet."))
        let overCap = "<silent>" + String(repeating: "a", count: SilentOutputFilter.maxLength) + "</silent>"
        XCTAssertFalse(SilentOutputFilter.isStrictlySilent(overCap))

        let entries: [LedgerEntry] = [
            LedgerEntry(seq: 1, id: "m1", kind: "message", actor: "human", createdAt: baseTime, role: "human", text: "Run checks."),
            LedgerEntry(seq: 2, id: "w1", kind: "thread_fork", actor: "main", createdAt: baseTime, threadId: "thr_s1", title: "Perf check"),
            LedgerEntry(seq: 3, id: "sil1", kind: "message", actor: "main", createdAt: baseTime, role: "assistant", text: "<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast</silent>"),
            LedgerEntry(seq: 4, id: "sil2", kind: "message", actor: "main", createdAt: baseTime, role: "assistant", text: "  <SILENT />  "),
            LedgerEntry(seq: 5, id: "wk1", kind: "wiki_commit", actor: "main", createdAt: baseTime, paths: ["/projects/pitchfork/mobile.md"]),
            LedgerEntry(seq: 6, id: "m2", kind: "message", actor: "main", createdAt: baseTime, role: "assistant", text: "Use `<silent/>` for quiet wakes."),
            LedgerEntry(seq: 7, id: "h2", kind: "message", actor: "human", createdAt: baseTime, role: "human", text: "<silent/>"),
        ]

        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items.map(\.kind), [.user, .activityGroup, .assistant, .user])
        XCTAssertEqual(items[1].activityEntries.count, 2)
        XCTAssertEqual(items[2].text, "Use `<silent/>` for quiet wakes.")
    }

    #if DEBUG || targetEnvironment(simulator)
    func testStressFixtureIncludesMixedOperationalDrawerBurst() {
        let snap = StressFixtures.snapshot()
        let threadsById = Dictionary(snap.threads.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let items = TimelineItem.build(
            from: snap.ledger.entries,
            threads: threadsById,
            topics: snap.statusBoard?.topics ?? [],
            ledgerTags: [:]
        )
        let mixedGroup = items.first { $0.kind == .activityGroup && $0.activityEntries.count >= 6 }
        XCTAssertNotNil(mixedGroup, "Expected StressFixtures to include a mixed operational burst.")
        if let mixedGroup {
            let summary = ActivityGroupSummary.build(entries: mixedGroup.activityEntries, threadsById: threadsById)
            XCTAssertEqual(summary.workerCount, 3)
            XCTAssertEqual(summary.wikiCount, 2)
            XCTAssertEqual(summary.readyCount, 1)
            XCTAssertGreaterThanOrEqual(summary.monologueRunCount + summary.monologueUpdateCount, 3)
            XCTAssertEqual(summary.tone, .attention)
        }
    }
    #endif
}
