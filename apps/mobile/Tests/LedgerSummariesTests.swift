import Foundation
import XCTest
@testable import PitchforkMobile

private final class StubLedgerSummariesURLProtocol: URLProtocol {
    nonisolated(unsafe) static var requestCount = 0
    nonisolated(unsafe) static var lastPath: String?
    nonisolated(unsafe) static var capturedURLs: [String] = []
    nonisolated(unsafe) static var responseDelayNs: UInt64 = 150_000_000
    nonisolated(unsafe) static var responseBody: Data = Data(#"{"summaries":{}}"#.utf8)
    nonisolated(unsafe) static var statusCode = 200
    nonisolated(unsafe) static var dynamicHandler: (@Sendable (URLRequest) -> (Int, Data, UInt64))?
    private static let lock = NSLock()

    static func reset() {
        lock.lock()
        requestCount = 0
        lastPath = nil
        capturedURLs = []
        responseDelayNs = 150_000_000
        responseBody = Data(#"{"summaries":{}}"#.utf8)
        statusCode = 200
        dynamicHandler = nil
        lock.unlock()
    }

    static func currentRequestCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return requestCount
    }

    static func currentCapturedURLs() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return capturedURLs
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.lock()
        Self.requestCount += 1
        Self.lastPath = request.url?.path
        if let raw = request.url?.absoluteString {
            Self.capturedURLs.append(raw)
        }
        let handler = Self.dynamicHandler
        let defaultDelay = Self.responseDelayNs
        let defaultBody = Self.responseBody
        let defaultCode = Self.statusCode
        Self.lock.unlock()

        let (code, body, delay) = handler?(request) ?? (defaultCode, defaultBody, defaultDelay)

        DispatchQueue.global().asyncAfter(deadline: .now() + .nanoseconds(Int(delay))) { [weak self] in
            guard let self else { return }
            let resp = HTTPURLResponse(
                url: self.request.url ?? URL(string: "http://example.invalid")!,
                statusCode: code,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            self.client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            self.client?.urlProtocol(self, didLoad: body)
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}

final class LedgerSummariesTests: XCTestCase {
    func testDecodesV2BulletSummariesResponse() throws {
        let json = """
        {
          "summaries": {
            "thr:thr_abc12345": {
              "key": "thr:thr_abc12345",
              "kind": "thread",
              "sourceHash": "deadbeef12345678",
              "headline": "Mobile ledger overhaul",
              "summary": "Replaced cramped blurbs with bullet points.",
              "bullets": [
                "Fetched cached v2 summaries from fkd.",
                "Hid raw prompt blurbs on collapsed rows.",
                "Scoped doc chips strictly to each thread."
              ],
              "recap": "Replaced cramped blurbs with scannable bullets.",
              "source": "llm",
              "model": "qwen4-fast",
              "updatedAt": "2026-12-31T15:00:00.000Z"
            }
          }
        }
        """
        let decoded = try JSONDecoder().decode(LedgerSummariesResponse.self, from: Data(json.utf8))
        let item = try XCTUnwrap(decoded.summaries["thr:thr_abc12345"])
        XCTAssertEqual(item.headline, "Mobile ledger overhaul")
        XCTAssertEqual(item.bullets?.count, 3)
        XCTAssertEqual(item.source, "llm")
        XCTAssertEqual(item.model, "qwen4-fast")
        XCTAssertEqual(LedgerSummaryHelpers.extractSummaryBullets(from: item), [
            "Fetched cached v2 summaries from fkd.",
            "Hid raw prompt blurbs on collapsed rows.",
            "Scoped doc chips strictly to each thread.",
        ])
    }

    func testDecodesLegacyV1SummaryWithoutBulletsAndFallsBackToSentences() throws {
        let json = """
        {
          "summaries": {
            "thr:thr_legacy01": {
              "key": "thr:thr_legacy01",
              "kind": "thread",
              "headline": "Right-rail clamp fix",
              "summary": "Kept action pill below status cluster.",
              "recap": "Clamped the action pill below the hardware status cluster. Back and tab pills remain easy to tap on folded screens."
            }
          }
        }
        """
        let decoded = try JSONDecoder().decode(LedgerSummariesResponse.self, from: Data(json.utf8))
        let item = try XCTUnwrap(decoded.summaries["thr:thr_legacy01"])
        XCTAssertNil(item.bullets)
        XCTAssertEqual(item.source, "deterministic")
        let fallback = LedgerSummaryHelpers.extractSummaryBullets(from: item)
        XCTAssertEqual(fallback.count, 2)
        XCTAssertEqual(fallback[0], "Clamped the action pill below the hardware status cluster.")
        XCTAssertEqual(fallback[1], "Back and tab pills remain easy to tap on folded screens.")
    }

    func testExtractSummaryBulletsDropsDuplicateHeadlineAndCapsAtFive() {
        let bullets = LedgerSummaryHelpers.extractSummaryBullets(
            headline: "Contrast sweep across dark and light",
            bullets: [
                "Contrast sweep across dark and light",
                "Replaced low-contrast muted labels.",
                "Verified dark mode at 8.9:1.",
                "Verified light mode at 6.5:1.",
                "Updated ledger timestamps.",
                "Checked approval status dots.",
                "Overflow sixth bullet should be dropped.",
            ]
        )
        XCTAssertEqual(bullets.count, 5)
        XCTAssertFalse(bullets.contains("Contrast sweep across dark and light"))
        XCTAssertEqual(bullets.first, "Replaced low-contrast muted labels.")
        XCTAssertEqual(bullets.last, "Checked approval status dots.")
    }

    func testStripMachineryTextAndHumanizeJargonKeepRealEnglishWords() {
        let raw = "Fixed feedback facade on commit abc1234def5678 of thr_01MB6XYZ1234 in /Users/dev/worktrees/thr_01MB6XYZ1234/app.swift:42 via POST /api/v1/ledger-summaries with atomic cutover and undone tags"
        let cleaned = LedgerSummaryHelpers.humanizeLedgerJargon(LedgerSummaryHelpers.stripMachineryText(raw))
        XCTAssertTrue(cleaned.contains("feedback"))
        XCTAssertTrue(cleaned.contains("facade"))
        XCTAssertTrue(cleaned.contains("clean swap"))
        XCTAssertTrue(cleaned.contains("reverted tags"))
        XCTAssertFalse(cleaned.contains("abc1234def5678"))
        XCTAssertFalse(cleaned.contains("thr_01MB6XYZ1234"))
        XCTAssertFalse(cleaned.contains("/api/v1/"))
        XCTAssertFalse(cleaned.contains("app.swift:42"))
    }

    func testSourceHashIsDeterministicAndSensitiveToChanges() {
        let a = LedgerSummaryHelpers.SourceInput(
            key: "thr:1",
            kind: "thread",
            title: "Build ledger",
            goal: "Ship bullets",
            outcome: "Done",
            status: "landed",
            role: "worker"
        )
        let b = LedgerSummaryHelpers.SourceInput(
            key: "thr:1",
            kind: "thread",
            title: "Build ledger",
            goal: "Ship bullets",
            outcome: "Done v2",
            status: "landed",
            role: "worker"
        )
        let h1 = LedgerSummaryHelpers.computeSourceHash(a)
        let h2 = LedgerSummaryHelpers.computeSourceHash(a)
        let h3 = LedgerSummaryHelpers.computeSourceHash(b)
        XCTAssertEqual(h1.count, 16)
        XCTAssertEqual(h1, h2)
        XCTAssertNotEqual(h1, h3)
    }

    func testMonologueQuietEntryUsesReadableJobTitleWithoutDuplicatePrefix() {
        let sum = LedgerSummaryHelpers.summarizeDeterministic(.init(
            key: "quiet:e_mono_1",
            kind: "quiet",
            body: "Internal monologue — [chief-of-staff] Checked 4 active threads and daemon health; zero stuck approvals."
        ))
        XCTAssertEqual(sum.headline, "Chief of staff")
        XCTAssertEqual(sum.bullets, ["Checked 4 active threads and daemon health; zero stuck approvals."])
    }

    func testWikiCommitCoalescingGroupsWithinFiveMinutes() {
        let commits: [LedgerSummaryHelpers.WikiCommitCandidate] = [
            .init(id: "wc_1", seq: 10, createdAt: "2026-12-31T14:00:00.000Z", paths: ["/projects/pitchfork/mobile.md"]),
            .init(id: "wc_2", seq: 11, createdAt: "2026-12-31T14:03:00.000Z", paths: ["/projects/pitchfork/desktop.md"]),
            .init(id: "wc_3", seq: 12, createdAt: "2026-12-31T14:25:00.000Z", paths: ["/domains/design/visual-craft.md"]),
        ]
        let groups = LedgerSummaryHelpers.coalesceWikiCommits(commits)
        XCTAssertEqual(groups.count, 2)
        XCTAssertEqual(groups[0].headline, "Updated wiki page")
        XCTAssertEqual(groups[1].headline, "Updated 2 wiki pages")
    }

    func testThreadSpecificDocChipFilteringNeverLeaksProjectDocs() {
        let topic = Topic(
            id: "top_design",
            title: "Design QA",
            status: "active",
            threadIds: ["thr_owner", "thr_sibling"],
            pageIds: ["pg_project_shared", "pg_thread_owned"],
            designIds: ["dsn_project_shared", "dsn_thread_owned"]
        )
        let thrOwner = ThreadSummary(
            id: "thr_owner",
            title: "Typography audit",
            goal: "Review dsn_explicit_ref1 for contrast.",
            role: "supervisor",
            status: "active",
            createdAt: "2026-12-31T13:00:00.000Z",
            updatedAt: "2026-12-31T14:00:00.000Z"
        )
        let thrSibling = ThreadSummary(
            id: "thr_sibling",
            title: "Contrast sweep",
            goal: "Verify muted tokens meet 4.5:1.",
            role: "worker",
            status: "landed",
            landSummary: "All labels pass 4.9:1.",
            createdAt: "2026-12-31T12:00:00.000Z",
            updatedAt: "2026-12-31T12:30:00.000Z",
            sealedAt: "2026-12-31T12:30:00.000Z"
        )
        let thrChild = ThreadSummary(
            id: "thr_child",
            parentId: "thr_owner",
            title: "Child check",
            role: "worker",
            status: "active",
            createdAt: "2026-12-31T13:20:00.000Z",
            updatedAt: "2026-12-31T13:50:00.000Z"
        )
        let pages: [PageSummary] = [
            PageSummary(id: "pg_project_shared", relPath: "shared.md", title: "Shared Project Doc", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: "main", rootThreadId: "main"),
            PageSummary(id: "pg_thread_owned", relPath: "owned.md", title: "Owned Thread Doc", kind: "spec", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: "thr_owner", rootThreadId: "main"),
            PageSummary(id: "pg_child_owned", relPath: "child.md", title: "Child Thread Doc", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: "thr_child", rootThreadId: "thr_owner"),
        ]
        let designs: [DesignSummary] = [
            DesignSummary(id: "dsn_project_shared", title: "Shared Board", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil, threadId: "main", rootThreadId: "main"),
            DesignSummary(id: "dsn_thread_owned", title: "Owned Mockup", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil, threadId: "thr_owner", rootThreadId: "main"),
            DesignSummary(id: "dsn_explicit_ref1", title: "Explicitly Cited", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil, threadId: nil, rootThreadId: nil),
        ]

        let tree = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: [thrOwner, thrSibling, thrChild],
            entries: [],
            topics: [topic],
            topicFilters: [],
            serverSummaries: [:],
            pages: pages,
            designs: designs
        )
        let ownerItem = tree.first { $0.id == "thr:thr_owner" }
        let siblingItem = tree.first { $0.id == "thr:thr_sibling" }

        XCTAssertNotNil(ownerItem)
        XCTAssertNotNil(siblingItem)
        // Owner gets its own page/design + child's page + explicitly cited design — never the shared "main" docs.
        XCTAssertEqual(Set(ownerItem?.pageIds ?? []), Set(["pg_thread_owned", "pg_child_owned"]))
        XCTAssertEqual(Set(ownerItem?.designIds ?? []), Set(["dsn_thread_owned", "dsn_explicit_ref1"]))
        // Sibling in the exact same project gets zero leaked docs.
        XCTAssertEqual(siblingItem?.pageIds, [])
        XCTAssertEqual(siblingItem?.designIds, [])
    }

    func testServerEventDecodesLedgerSummaryUpdated() {
        let json = """
        {
          "type": "ledger_summary_updated",
          "summary": {
            "key": "thr:thr_ws1234",
            "kind": "thread",
            "sourceHash": "0011223344556677",
            "headline": "Updated headline",
            "summary": "Short outcome.",
            "bullets": ["Did step one.", "Verified result."],
            "source": "llm",
            "updatedAt": "2026-12-31T15:10:00.000Z"
          }
        }
        """
        let event = ServerEvent.decode(from: Data(json.utf8))
        guard case .ledgerSummaryUpdated(let summary) = event else {
            return XCTFail("Expected .ledgerSummaryUpdated, got \(event)")
        }
        XCTAssertEqual(summary.key, "thr:thr_ws1234")
        XCTAssertEqual(summary.bullets, ["Did step one.", "Verified result."])
    }

    @MainActor
    func testStoreDeduplicatesConcurrentFetchLedgerSummariesRequests() async {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.responseBody = Data("""
        {
          "summaries": {
            "thr:thr_dedupe": {
              "key": "thr:thr_dedupe",
              "kind": "thread",
              "sourceHash": "1122334455667788",
              "headline": "Batched summary",
              "summary": "Fetched once.",
              "bullets": ["First bullet.", "Second bullet."],
              "source": "llm",
              "updatedAt": "2026-12-31T15:15:00.000Z"
            }
          }
        }
        """.utf8)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790", token: ""), session: session)

        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.summaries.\(UUID().uuidString)")!)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(client)

        async let first = store.fetchLedgerSummaries()
        async let second = store.fetchLedgerSummaries()
        let (res1, res2) = await (first, second)

        XCTAssertEqual(StubLedgerSummariesURLProtocol.currentRequestCount(), 1)
        XCTAssertEqual(StubLedgerSummariesURLProtocol.lastPath, "/api/v1/ledger-summaries")
        XCTAssertEqual(res1["thr:thr_dedupe"]?.bullets, ["First bullet.", "Second bullet."])
        XCTAssertEqual(res2["thr:thr_dedupe"]?.headline, "Batched summary")
    }

    @MainActor
    func testOfflineDemoAndStressFixturesPopulateSummariesWithoutErrors() async {
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.demo.\(UUID().uuidString)")!)
        let store = PitchforkStore(settings: settings)
        store.activateDemoMode(showBanner: false)
        let fetched = await store.fetchLedgerSummaries()
        XCTAssertNil(store.lastError)
        XCTAssertEqual(fetched, store.ledgerSummaries)

        #if DEBUG || targetEnvironment(simulator)
        let snap = StressFixtures.snapshot()
        let summaries = snap.ledgerSummaries ?? [:]
        XCTAssertNotNil(summaries["thr:thr_stress_typo"]?.bullets)
        XCTAssertNil(summaries["thr:thr_stress_rail"]?.bullets)
        let railSummary = try! XCTUnwrap(summaries["thr:thr_stress_rail"])
        XCTAssertGreaterThanOrEqual(LedgerSummaryHelpers.extractSummaryBullets(from: railSummary).count, 2)
        // Verify source hash matches live thread state so server cache is never ignored as stale.
        let typo = try! XCTUnwrap(snap.threads.first { $0.id == "thr_stress_typo" })
        let expectedHash = LedgerSummaryHelpers.computeSourceHash(.init(
            key: "thr:\(typo.id)",
            kind: "thread",
            title: typo.title,
            goal: typo.goal,
            outcome: typo.landSummary,
            status: typo.status,
            role: typo.role
        ))
        XCTAssertEqual(summaries["thr:thr_stress_typo"]?.sourceHash, expectedHash)
        #endif
    }

    func testUnicodeUTF16GoldenSourceHashMatchesServerVector() {
        let input = LedgerSummaryHelpers.SourceInput(
            key: "wiki:unicode",
            kind: "wiki_group",
            title: "",
            goal: "",
            outcome: "",
            status: "",
            role: "",
            body: "Check café 🚀",
            paths: ["/docs/z-last.md", "/docs/𐐷-surrogate.md", "/docs/é-accent.md", "/docs/a-first.md"],
            count: 4
        )
        // Exact vector generated by Node.js Array.prototype.sort() + UTF-16 charCodeAt FNV-1a.
        XCTAssertEqual(LedgerSummaryHelpers.computeSourceHash(input), "fdc48558653fe0ca")
    }

    func testExplicitArtifactRefsRejectDocsOwnedByDifferentThread() {
        let thrOwner = ThreadSummary(
            id: "thr_owner",
            title: "Owner task",
            goal: "See pg_other_owned, dsn_other_owned, pg_unowned_doc, and pg_child_doc.",
            role: "supervisor",
            status: "active",
            createdAt: "2026-12-31T13:00:00.000Z",
            updatedAt: "2026-12-31T14:00:00.000Z"
        )
        let thrChild = ThreadSummary(
            id: "thr_child",
            parentId: "thr_owner",
            title: "Child task",
            role: "worker",
            status: "active",
            createdAt: "2026-12-31T13:10:00.000Z",
            updatedAt: "2026-12-31T13:50:00.000Z"
        )
        let quietEntry = LedgerEntry(
            seq: 50,
            id: "e_quiet_ref",
            kind: "message",
            actor: "system",
            createdAt: "2026-12-31T14:05:00.000Z",
            role: "assistant",
            text: "Summary mentions pg_other_owned and pg_unowned_doc.",
            visibility: "quiet",
            quiet: true
        )
        let pages: [PageSummary] = [
            PageSummary(id: "pg_other_owned", relPath: "o.md", title: "Other Doc", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: "thr_other", rootThreadId: "main"),
            PageSummary(id: "pg_unowned_doc", relPath: "u.md", title: "Unowned Doc", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: "main", rootThreadId: "main"),
            PageSummary(id: "pg_child_doc", relPath: "c.md", title: "Child Doc", kind: "note", status: "active", pinned: false, rev: "1", createdAt: "", updatedAt: "", bodyPreview: "", openCommentCount: 0, threadId: "thr_child", rootThreadId: "thr_owner"),
        ]
        let designs: [DesignSummary] = [
            DesignSummary(id: "dsn_other_owned", title: "Other Design", status: "active", rev: "1", updatedAt: "", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: 0, board: nil, threadId: "thr_other", rootThreadId: "main"),
        ]
        let tree = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: [thrOwner, thrChild],
            entries: [quietEntry],
            topics: [],
            topicFilters: [],
            serverSummaries: [:],
            pages: pages,
            designs: designs
        )
        let ownerRow = tree.first { $0.id == "thr:thr_owner" }
        let quietRow = tree.first { $0.id == "quiet:e_quiet_ref" }
        XCTAssertEqual(Set(ownerRow?.pageIds ?? []), Set(["pg_unowned_doc", "pg_child_doc"]))
        XCTAssertEqual(ownerRow?.designIds, [])
        XCTAssertEqual(quietRow?.pageIds, ["pg_unowned_doc"])
    }

    @MainActor
    func testModeSwitchAndDisconnectClearStaleSummaries() async {
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.clear.\(UUID().uuidString)")!)
        let store = PitchforkStore(settings: settings)
        store.handle(.ledgerSummaryUpdated(LedgerItemSummary(
            key: "thr:old_host",
            kind: "thread",
            sourceHash: "0000000000000000",
            headline: "Old server item",
            summary: "Should clear.",
            updatedAt: "2026-12-31T15:00:00.000Z"
        )))
        XCTAssertNotNil(store.ledgerSummaries["thr:old_host"])

        store.disconnect()
        XCTAssertTrue(store.ledgerSummaries.isEmpty)

        store.handle(.ledgerSummaryUpdated(LedgerItemSummary(
            key: "thr:old_host_2",
            kind: "thread",
            sourceHash: "0000000000000000",
            headline: "Before demo",
            summary: "Should clear.",
            updatedAt: "2026-12-31T15:01:00.000Z"
        )))
        store.activateDemoMode(showBanner: false)
        XCTAssertNil(store.ledgerSummaries["thr:old_host_2"])
    }

    @MainActor
    func testFullSnapshotReconciliationEvictsObsoleteEntriesAndKeepsNewerWS() async {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.responseDelayNs = 160_000_000
        StubLedgerSummariesURLProtocol.dynamicHandler = { req in
            let path = req.url?.path ?? ""
            if path == "/api/v1/snapshot" {
                let snapJSON = """
                {
                  "status": {
                    "latestSeq": 1,
                    "wikiCommit": "abc",
                    "defaultProvider": "demo",
                    "activeThreads": [],
                    "pendingApprovalsCount": 0,
                    "pendingWikiProposalsCount": 0
                  },
                  "ledger": { "entries": [], "latestSeq": 1 },
                  "threads": [],
                  "ledgerSummaries": {
                    "thr:kept": {
                      "key": "thr:kept",
                      "kind": "thread",
                      "sourceHash": "k1",
                      "headline": "Kept from snapshot",
                      "summary": "Ok",
                      "updatedAt": "2026-12-31T15:00:00.000Z"
                    }
                  }
                }
                """
                return (200, Data(snapJSON.utf8), 160_000_000)
            }
            return (200, Data(#"{"items":[],"approvals":[],"proposals":[],"providers":[],"extensions":[],"topics":[],"skills":[],"batches":[],"pages":[],"designs":[]}"#.utf8), 5_000_000)
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.recon.\(UUID().uuidString)")!)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session))

        // Seed an obsolete entry that existed before the snapshot fetch started.
        store.handle(.ledgerSummaryUpdated(LedgerItemSummary(
            key: "thr:obsolete",
            kind: "thread",
            sourceHash: "o1",
            headline: "Obsolete",
            summary: "Old",
            updatedAt: "2026-12-31T14:00:00.000Z"
        )))

        let refreshTask = Task { @MainActor in
            await store.refreshSnapshot()
        }
        try? await Task.sleep(for: .milliseconds(30))
        // Live WS summary arrives AFTER snapshot request started — must survive eviction!
        store.handle(.ledgerSummaryUpdated(LedgerItemSummary(
            key: "thr:ws_new",
            kind: "thread",
            sourceHash: "w1",
            headline: "New live WS",
            summary: "Fresh",
            updatedAt: "2026-12-31T15:02:00.000Z"
        )))
        await refreshTask.value

        XCTAssertNil(store.ledgerSummaries["thr:obsolete"])
        XCTAssertEqual(store.ledgerSummaries["thr:kept"]?.headline, "Kept from snapshot")
        XCTAssertEqual(store.ledgerSummaries["thr:ws_new"]?.headline, "New live WS")
    }

    @MainActor
    func testGenerationBumpCancelsAndUnregistersInFlightFetch() async {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.dynamicHandler = { req in
            if req.url?.port == 4790 {
                let data = Data(#"{"summaries":{"thr:stale":{"key":"thr:stale","kind":"thread","sourceHash":"1","headline":"Stale","summary":"Old","updatedAt":"2026-12-31T15:00:00.000Z"}}}"#.utf8)
                return (200, data, 250_000_000)
            }
            let data = Data(#"{"summaries":{"thr:fresh":{"key":"thr:fresh","kind":"thread","sourceHash":"2","headline":"Fresh","summary":"New","updatedAt":"2026-12-31T15:02:00.000Z"}}}"#.utf8)
            return (200, data, 20_000_000)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.gen.\(UUID().uuidString)")!)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session))

        let staleTask = Task { @MainActor in
            await store.fetchLedgerSummaries()
        }
        try? await Task.sleep(for: .milliseconds(30))
        // Bump generation with a brand-new client while the first fetch is still in flight.
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4791"), session: session))
        let fresh = await store.fetchLedgerSummaries()
        _ = await staleTask.value

        XCTAssertEqual(StubLedgerSummariesURLProtocol.currentRequestCount(), 2)
        XCTAssertNil(store.ledgerSummaries["thr:stale"])
        XCTAssertEqual(fresh["thr:fresh"]?.headline, "Fresh")
    }

    @MainActor
    func testConcurrentDistinctKeyedFetchesAwaitTheirOwnKeysWithoutDuplicatingOverlap() async {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.dynamicHandler = { req in
            let q = req.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.percentEncodedQuery } ?? ""
            if q.contains("thr%3Aa") {
                let data = Data(#"{"summaries":{"thr:a":{"key":"thr:a","kind":"thread","sourceHash":"1","headline":"A","summary":"sA","updatedAt":"2026-12-31T15:00:00.000Z"},"thr:b":{"key":"thr:b","kind":"thread","sourceHash":"1","headline":"B","summary":"sB","updatedAt":"2026-12-31T15:00:00.000Z"}}}"#.utf8)
                return (200, data, 180_000_000)
            }
            let data = Data(#"{"summaries":{"thr:c":{"key":"thr:c","kind":"thread","sourceHash":"1","headline":"C","summary":"sC","updatedAt":"2026-12-31T15:00:00.000Z"}}}"#.utf8)
            return (200, data, 120_000_000)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.keys.\(UUID().uuidString)")!)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session))

        async let first = store.fetchLedgerSummaries(keys: ["thr:a", "thr:b"])
        try? await Task.sleep(for: .milliseconds(25))
        async let second = store.fetchLedgerSummaries(keys: ["thr:b", "thr:c"])
        let (r1, r2) = await (first, second)

        XCTAssertEqual(StubLedgerSummariesURLProtocol.currentRequestCount(), 2)
        let urls = StubLedgerSummariesURLProtocol.currentCapturedURLs()
        XCTAssertEqual(urls.filter { $0.contains("thr%3Ab") }.count, 1)
        XCTAssertEqual(r1["thr:a"]?.headline, "A")
        XCTAssertEqual(r2["thr:b"]?.headline, "B")
        XCTAssertEqual(r2["thr:c"]?.headline, "C")
    }

    @MainActor
    func testOlderHTTPResponseNeverOverwritesNewerWebSocketSummary() async {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.responseDelayNs = 180_000_000
        StubLedgerSummariesURLProtocol.responseBody = Data(#"{"summaries":{"thr:race":{"key":"thr:race","kind":"thread","sourceHash":"old","headline":"Stale HTTP","summary":"Old","updatedAt":"2026-12-31T15:00:00.000Z"},"thr:tie":{"key":"thr:tie","kind":"thread","sourceHash":"old","headline":"Stale Tie HTTP","summary":"Old","updatedAt":""}}}"#.utf8)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.fresh.\(UUID().uuidString)")!)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session))

        let httpTask = Task { @MainActor in
            await store.fetchLedgerSummaries()
        }
        try? await Task.sleep(for: .milliseconds(30))
        // Live WS updates arrive while the HTTP request is still in flight.
        store.handle(.ledgerSummaryUpdated(LedgerItemSummary(
            key: "thr:race",
            kind: "thread",
            sourceHash: "new",
            headline: "Live WS Newer",
            summary: "New",
            updatedAt: "2026-12-31T15:05:00.000Z"
        )))
        store.handle(.ledgerSummaryUpdated(LedgerItemSummary(
            key: "thr:tie",
            kind: "thread",
            sourceHash: "new",
            headline: "Live WS Tie",
            summary: "New",
            updatedAt: ""
        )))
        _ = await httpTask.value

        XCTAssertEqual(store.ledgerSummaries["thr:race"]?.headline, "Live WS Newer")
        XCTAssertEqual(store.ledgerSummaries["thr:tie"]?.headline, "Live WS Tie")
    }

    func testFkdClientChunksKeyedRequestsAndUsesStrictRFC3986Encoding() async throws {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.responseDelayNs = 5_000_000
        StubLedgerSummariesURLProtocol.responseBody = Data(#"{"summaries":{}}"#.utf8)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session)

        var keys: [String] = ["thr:special&a=b+c d"]
        for i in 0..<94 {
            keys.append("thr:item_\(String(format: "%03d", i))")
        }
        _ = try await client.ledgerSummaries(keys: keys)

        let urls = StubLedgerSummariesURLProtocol.currentCapturedURLs()
        XCTAssertEqual(urls.count, 3)
        let firstQuery = try XCTUnwrap(urls.first?.components(separatedBy: "?").last)
        XCTAssertTrue(firstQuery.contains("thr%3Aspecial%26a%3Db%2Bc%20d"))
        XCTAssertFalse(firstQuery.contains("&"))
        XCTAssertFalse(firstQuery.contains("+"))
    }

    func testFkdClientCommaKeyUsesUnkeyedFallbackAndFiltersRequestedKeys() async throws {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.responseDelayNs = 5_000_000
        StubLedgerSummariesURLProtocol.responseBody = Data("""
        {
          "summaries": {
            "thr:has,comma": {
              "key": "thr:has,comma",
              "kind": "thread",
              "sourceHash": "c1",
              "headline": "Comma key item",
              "summary": "Matched cleanly",
              "updatedAt": "2026-12-31T15:00:00.000Z"
            },
            "thr:other": {
              "key": "thr:other",
              "kind": "thread",
              "sourceHash": "o1",
              "headline": "Unrequested",
              "summary": "Filtered out",
              "updatedAt": "2026-12-31T15:00:00.000Z"
            }
          }
        }
        """.utf8)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session)

        let result = try await client.ledgerSummaries(keys: ["thr:has,comma", "thr:normal"])
        let urls = StubLedgerSummariesURLProtocol.currentCapturedURLs()
        XCTAssertEqual(urls.count, 1)
        XCTAssertFalse(urls[0].contains("?keys="))
        XCTAssertEqual(result["thr:has,comma"]?.headline, "Comma key item")
        XCTAssertNil(result["thr:other"])
    }

    @MainActor
    func testSnapshotResolvedAfterDisconnectOrGenerationBumpIsIgnored() async {
        StubLedgerSummariesURLProtocol.reset()
        StubLedgerSummariesURLProtocol.dynamicHandler = { req in
            if req.url?.path == "/api/v1/snapshot" {
                let snapJSON = """
                {
                  "status": {
                    "latestSeq": 5,
                    "wikiCommit": "old",
                    "defaultProvider": "demo",
                    "activeThreads": [],
                    "pendingApprovalsCount": 0,
                    "pendingWikiProposalsCount": 0
                  },
                  "ledger": { "entries": [], "latestSeq": 5 },
                  "threads": [],
                  "ledgerSummaries": {
                    "thr:old_snap": {
                      "key": "thr:old_snap",
                      "kind": "thread",
                      "sourceHash": "s1",
                      "headline": "Old host snapshot",
                      "summary": "Must never repopulate",
                      "updatedAt": "2026-12-31T15:00:00.000Z"
                    }
                  }
                }
                """
                return (200, Data(snapJSON.utf8), 180_000_000)
            }
            return (200, Data(#"{}"#.utf8), 5_000_000)
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubLedgerSummariesURLProtocol.self]
        let session = URLSession(configuration: config)
        let settings = AppSettings(defaults: UserDefaults(suiteName: "test.ledger.snapgen.\(UUID().uuidString)")!)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790"), session: session))

        let refreshTask = Task { @MainActor in
            await store.refreshSnapshot()
        }
        try? await Task.sleep(for: .milliseconds(30))
        store.disconnect()
        await refreshTask.value

        XCTAssertTrue(store.ledgerSummaries.isEmpty)
        XCTAssertNil(store.ledgerSummaries["thr:old_snap"])
        XCTAssertNil(store.lastError)
    }
}
