import Foundation
import XCTest
@testable import PitchforkMobile

final class FiveConceptParityTests: XCTestCase {

    // MARK: - 1. Collapsed Model & Reasoning Effort Grouping

    func testCollapseModelEffortVariantsIntoSingleRow() {
        let models = [
            ModelInfo(id: "gemini-4-neon-low", label: "Gemini Neon (Low)", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "gemini-4-neon-high", label: "Gemini Neon (High)", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: true),
            ModelInfo(id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "claude-opus-4", label: "Opus 4", contextWindow: 200_000, reasoningLevels: ["medium", "high"], isDefault: false),
        ]

        let groups = ModelEffortCollapser.collapse(models, providerId: "antigravity")
        XCTAssertEqual(groups.count, 2, "Four baked Neon effort variants must collapse into one group")

        let neon = groups[0]
        XCTAssertEqual(neon.baseLabel, "Gemini Neon")
        XCTAssertTrue(neon.hasBakedVariants)
        XCTAssertEqual(neon.reasoningLevels, ["low", "medium", "high", "xhigh"])
        XCTAssertEqual(neon.defaultModel.id, "gemini-4-neon-high")
        XCTAssertEqual(neon.variantsByLevel["xhigh"]?.id, "gemini-4-neon-xhigh")
        XCTAssertEqual(neon.contextWindow, 1_000_000)

        let filtered = ModelEffortCollapser.filter(groups, query: "xhigh")
        XCTAssertEqual(filtered.count, 1)
        XCTAssertEqual(filtered[0].baseLabel, "Gemini Neon")

        let opus = groups[1]
        XCTAssertEqual(opus.baseLabel, "Opus 4")
        XCTAssertFalse(opus.hasBakedVariants)
        XCTAssertEqual(opus.reasoningLevels, ["medium", "high"])
    }

    // MARK: - 2. Binary Ownership Mode Decoding & Legacy Migration

    func testBinaryOwnershipModeDecodingAndLegacyMigration() throws {
        XCTAssertEqual(TopicOwnershipMode.allCases, [.pairing, .delegated])
        XCTAssertEqual(TopicOwnershipMode.fromLegacyRaw("pairing"), .pairing)
        XCTAssertEqual(TopicOwnershipMode.fromLegacyRaw("delegated"), .delegated)
        XCTAssertEqual(TopicOwnershipMode.fromLegacyRaw("act_and_notify"), .delegated)
        XCTAssertEqual(TopicOwnershipMode.fromLegacyRaw("cruise_control"), .delegated)
        XCTAssertEqual(TopicOwnershipMode.fromLegacyRaw("unknown_mode"), .pairing)
        XCTAssertEqual(TopicOwnershipMode.fromLegacyRaw(nil), .pairing)

        let legacyJSON = """
        {
          "id": "top_legacy",
          "title": "Docs",
          "status": "active",
          "ownership_mode": "cruise_control",
          "unread_quiet_count": 3,
          "standing_bar": "Keep exports green"
        }
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(Topic.self, from: legacyJSON)
        XCTAssertEqual(decoded.effectiveOwnershipMode, .delegated)
        XCTAssertTrue(decoded.isDelegated)
        XCTAssertEqual(decoded.unreadQuietCount, 3)
        XCTAssertEqual(decoded.standingBar, "Keep exports green")

        // Clearing standingBar explicitly emits NSNull so the backend clears it to null.
        let clearBody = FkdClient.patchTopicBody(standingBar: .some(nil))
        XCTAssertTrue(clearBody["standingBar"] is NSNull)
    }

    // MARK: - 3. Quiet-Update Filtering & Mark-Read Rollback

    func testQuietUpdateDirectTopicIdIsAuthoritativeWithNoBleed() {
        let projA = Topic(id: "a", title: "Alpha", threadIds: ["thr_a"])
        let projB = Topic(id: "b", title: "Beta", threadIds: ["thr_b"])

        let entries = [
            LedgerEntry(seq: 1, id: "e1", kind: "message", actor: "system", createdAt: "2026-12-30T10:00:00Z", role: "assistant", text: "Alpha quiet digest", visibility: "quiet", quiet: true, topicId: "a"),
            LedgerEntry(seq: 2, id: "e2", kind: "message", actor: "system", createdAt: "2026-12-30T10:05:00Z", role: "assistant", text: "Beta quiet digest", visibility: "quiet", quiet: true, topicId: "b"),
            LedgerEntry(seq: 3, id: "e3", kind: "message", actor: "system", createdAt: "2026-12-30T10:10:00Z", role: "assistant", text: "Untagged quiet digest", visibility: "quiet", quiet: true, topicId: nil),
        ]

        let timeline = TimelineItem.build(from: entries, threads: [:], topics: [projA, projB], ledgerTags: [:])
        XCTAssertEqual(timeline.count, 3)
        XCTAssertTrue(timeline.allSatisfy { $0.kind == .quietUpdate })

        let filteredA = TimelineItem.filterByTopic(timeline, topicId: "a", topicThreadIds: ["thr_a"])
        XCTAssertEqual(filteredA.map(\.entryId), ["e1"], "Only Alpha's direct quiet update should appear")
    }

    @MainActor
    func testMarkProjectQuietReadRollsBackOnFailure() async {
        final class FailingURLProtocol: URLProtocol {
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let res = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: #"{"error":"boom"}"#.data(using: .utf8)!)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [FailingURLProtocol.self]
        let session = URLSession(configuration: config)
        let store = PitchforkStore()
        store.settings.demoMode = false
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: session))
        store.topics = [Topic(id: "top_fail", title: "Alpha", status: "active", unreadQuietCount: 4)]

        let ok = await store.markProjectQuietRead(topicId: "top_fail")
        XCTAssertFalse(ok)
        XCTAssertEqual(store.topics.first(where: { $0.id == "top_fail" })?.unreadQuietCount, 4)
        XCTAssertNotNil(store.toastMessage)
    }

    // MARK: - 4. Async Review Batch Submission

    func testReviewSendPayloadUsesAsyncTrue() {
        let items = [
            ReviewSendItemPayload(artifactKind: "page", artifactId: "pg_1", commentIds: ["c1", "c2"]),
        ]
        let body = FkdClient.buildReviewSendPayload(items: items, targetThreadId: "main", async: true)
        XCTAssertEqual(body["targetThreadId"] as? String, "main")
        XCTAssertEqual(body["async"] as? Bool, true)
        let serializedItems = body["items"] as? [[String: Any]]
        XCTAssertEqual(serializedItems?.count, 1)
        XCTAssertEqual(serializedItems?.first?["artifactId"] as? String, "pg_1")
        XCTAssertEqual(serializedItems?.first?["commentIds"] as? [String], ["c1", "c2"])
    }

    @MainActor
    func testSendDraftReviewsClearsTrayInDemoMode() async {
        let store = PitchforkStore()
        store.activateDemoMode()
        store.addDraftReviewNote(ReviewNote(artifactKind: "page", artifactId: "pg_1", artifactTitle: "Spec", body: "Tighten header"))
        XCTAssertEqual(store.draftReviewNotes.count, 1)
        let ok = await store.sendDraftReviews()
        XCTAssertTrue(ok)
        XCTAssertTrue(store.draftReviewNotes.isEmpty)
    }

    // MARK: - 5. Dynamic Slash Skill Autocomplete

    func testSlashAutocompleteMergesInstalledSkillsWithoutDuplicates() {
        let skills = [
            InstalledSkill(slug: "swarm", title: "Swarm", summary: "Fan out parallel workers", source: "global"),
            InstalledSkill(slug: "wiki", title: "Duplicate Builtin", summary: "Should not override built-in", source: "global"),
            InstalledSkill(slug: "design", title: "Design", summary: "UI critique workflow", source: "global"),
        ]

        let all = ComposerSlashAutocomplete.items(installedSkills: skills, input: "/")
        XCTAssertTrue(all.contains { $0.cmd == "/swarm" && $0.isSkill })
        XCTAssertTrue(all.contains { $0.cmd == "/design" && $0.isSkill })
        XCTAssertEqual(all.filter { $0.cmd == "/wiki" }.count, 1)
        XCTAssertFalse(all.first { $0.cmd == "/wiki" }?.isSkill ?? true)

        let filtered = ComposerSlashAutocomplete.items(installedSkills: skills, input: "/sw")
        XCTAssertEqual(filtered.map(\.cmd), ["/swarm"])

        // No autocomplete after space or newline
        XCTAssertTrue(ComposerSlashAutocomplete.items(installedSkills: skills, input: "/swarm do x").isEmpty)
        XCTAssertTrue(ComposerSlashAutocomplete.items(installedSkills: skills, input: "hello").isEmpty)
    }

    // MARK: - 6. Wiki Cull Batch Parsing & Terminal Thread Transitions

    func testWikiCullBatchDecodingAndTerminalStatusRefresh() throws {
        let json = """
        {
          "id": "cull_1",
          "status": "pending_review",
          "summary": "2 stale pages ready",
          "threadId": "thr_cull_1",
          "createdAt": "2026-12-30T14:00:00Z",
          "proposals": [
            { "path": "/projects/stub.md", "action": "delete", "reason": "Zero hits" },
            { "path": "/skills/old.md", "action": "merge", "targetPath": "/skills/new.md", "reason": "Duplicate" }
          ]
        }
        """.data(using: .utf8)!
        let batch = try JSONDecoder().decode(WikiCullBatch.self, from: json)
        XCTAssertEqual(batch.id, "cull_1")
        XCTAssertEqual(batch.status, .pendingReview)
        XCTAssertEqual(batch.proposals.count, 2)
        XCTAssertEqual(batch.proposals[1].targetPath, "/skills/new.md")

        XCTAssertTrue(WikiCullBatch.shouldRefreshForThreadStatus("ready_to_land"))
        XCTAssertTrue(WikiCullBatch.shouldRefreshForThreadStatus("landed"))
        XCTAssertTrue(WikiCullBatch.shouldRefreshForThreadStatus("failed"))
        XCTAssertFalse(WikiCullBatch.shouldRefreshForThreadStatus("active"))
        XCTAssertFalse(WikiCullBatch.shouldRefreshForThreadStatus(nil))

        // Frontmatter stripping & human-friendly display names
        let stripped = WikiDisplayHelpers.stripFrontmatter("---\ntitle: Pitchfork\nsources:\n  - ledger:ent_123\n---\n# Pitchfork\n\nBody text.")
        XCTAssertFalse(stripped.contains("ent_123"))
        let deduped = WikiDisplayHelpers.stripDuplicateLeadingH1(stripped, title: "Pitchfork")
        XCTAssertEqual(deduped.trimmingCharacters(in: .whitespacesAndNewlines), "Body text.")
        XCTAssertEqual(WikiDisplayHelpers.displayName(for: "/projects/pitchfork/desktop.md"), "Desktop")
        XCTAssertEqual(WikiDisplayHelpers.breadcrumb(for: "/projects/pitchfork/desktop.md"), "Projects / Pitchfork / Desktop")
        XCTAssertNil(WikiDisplayHelpers.visibleInvolvementBadge("hands-off"))
        XCTAssertEqual(WikiDisplayHelpers.visibleInvolvementBadge("check-in"), "check-in")
    }

    // MARK: - 7. Unified Library & Project Sort

    func testUnifiedLibraryMergesPagesAndDesignsWithProjectFilter() {
        let proj = Topic(id: "p1", title: "Pitchfork", pageIds: ["pg1"], designIds: ["ds1"])
        let page = PageSummary(id: "pg1", relPath: "spec.md", title: "Spec", kind: "spec", status: "active", pinned: false, rev: "r1", createdAt: "2026-12-30T10:00:00Z", updatedAt: "2026-12-30T12:00:00Z", bodyPreview: "Body", openCommentCount: 0, threadId: nil)
        let design = DesignSummary(id: "ds1", title: "Mock", status: "active", rev: "r1", updatedAt: "2026-12-30T13:00:00Z", screens: [], openCommentCount: 0, draftCommentCount: 0, elementCount: nil, board: nil)
        let merged = UnifiedLibraryItem.merge(pages: [page], designs: [design], topics: [proj])
        XCTAssertEqual(merged.count, 2)
        XCTAssertEqual(merged[0].itemId, "ds1", "Most recently updated first")
        XCTAssertEqual(merged[0].projectLabel, "Pitchfork")
        XCTAssertEqual(merged[1].itemId, "pg1")
        XCTAssertEqual(merged[1].projectIds, ["p1"])
    }

    func testExtensionUpdatedEventDecodes() {
        let data = #"{"type":"extension_updated","extensionId":"wiki-cull"}"#.data(using: .utf8)!
        let event = ServerEvent.decode(from: data)
        if case .extensionUpdated(let extId) = event {
            XCTAssertEqual(extId, "wiki-cull")
        } else {
            XCTFail("Expected .extensionUpdated, got \(event)")
        }
    }

    // MARK: - 8. Codex Review Regression Tests

    func testDistinctModelIdsWithSameLabelDoNotOverwriteEachOther() {
        let models = [
            ModelInfo(id: "vendor-a-neon-high", label: "Gemini Neon (High)", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "vendor-b-neon-high", label: "Gemini Neon (High)", contextWindow: 200_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "vendor-a-neon-low", label: "Gemini Neon (Low)", contextWindow: 1_000_000, reasoningLevels: nil, isDefault: false),
        ]
        let groups = ModelEffortCollapser.collapse(models, providerId: "antigravity")
        XCTAssertEqual(groups.count, 2, "Distinct base model IDs sharing a label must remain separate groups")
        let groupA = groups.first { $0.variantsByLevel["high"]?.id == "vendor-a-neon-high" }
        let groupB = groups.first { $0.variantsByLevel["high"]?.id == "vendor-b-neon-high" }
        XCTAssertNotNil(groupA)
        XCTAssertNotNil(groupB)
        XCTAssertEqual(groupA?.reasoningLevels, ["low", "high"])
        XCTAssertEqual(groupB?.reasoningLevels, ["high"])
    }

    func testCrossProjectReplyAndAdjacentPairsNeverBleed() {
        let entries = [
            LedgerEntry(seq: 1, id: "e_b_user", kind: "message", actor: "human", createdAt: "2026-12-30T10:00:00Z", role: "human", text: "Beta question", topicId: "b"),
            LedgerEntry(seq: 2, id: "e_a_reply", kind: "message", actor: "main", createdAt: "2026-12-30T10:01:00Z", refs: [LedgerRef(target: "e_b_user", relation: "replies_to")], role: "assistant", text: "Alpha reply", topicId: "a"),
            LedgerEntry(seq: 3, id: "e_b_next", kind: "message", actor: "main", createdAt: "2026-12-30T10:02:00Z", role: "assistant", text: "Beta follow-up", topicId: "b"),
            LedgerEntry(seq: 4, id: "e_a_user", kind: "message", actor: "human", createdAt: "2026-12-30T10:03:00Z", role: "human", text: "Alpha question", topicId: "a"),
            LedgerEntry(seq: 5, id: "e_b_answer", kind: "message", actor: "main", createdAt: "2026-12-30T10:04:00Z", role: "assistant", text: "Beta answer", topicId: "b"),
        ]
        let projA = Topic(id: "a", title: "Alpha")
        let projB = Topic(id: "b", title: "Beta")
        let timeline = TimelineItem.build(from: entries, threads: [:], topics: [projA, projB], ledgerTags: [:])
        let filteredA = TimelineItem.filterByTopic(timeline, topicId: "a")
        XCTAssertEqual(filteredA.map(\.entryId), ["e_a_reply", "e_a_user"], "Entries directly tagged to Beta must never bleed into Alpha via reply or adjacency pairing")
    }

    @MainActor
    func testAddPageCommentAndAddDesignPinReturnExactCreatedComments() async {
        let store = PitchforkStore()
        store.activateDemoMode()
        let pageId = DemoFixtures.pages[0].id
        let existingCount = store.pageDetails[pageId]?.comments.count ?? 0
        let createdPage = await store.addPageComment(pageId: pageId, body: "Exact page note")
        XCTAssertNotNil(createdPage)
        XCTAssertEqual(createdPage?.body, "Exact page note")
        XCTAssertEqual(store.pageDetails[pageId]?.comments.count, existingCount + 1)

        let designId = DemoFixtures.designs[0].id
        let screenId = DemoFixtures.designs[0].screens[0].id
        let createdDesign = await store.addDesignPin(designId: designId, screenId: screenId, body: "Exact pin note", anchor: DesignPoint(x: 0.4, y: 0.6))
        XCTAssertNotNil(createdDesign)
        XCTAssertEqual(createdDesign?.body, "Exact pin note")
        XCTAssertEqual(createdDesign?.screenId, screenId)
    }

    @MainActor
    func testSendDraftReviewsPreservesDraftsWhenDisconnectedAndClearsOnHostSwitch() async {
        let store = PitchforkStore()
        store.settings.demoMode = false
        store.setClientForTesting(nil)
        store.addDraftReviewNote(ReviewNote(commentId: "c1", artifactKind: "page", artifactId: "pg_1", artifactTitle: "Spec", body: "Keep me"))

        let sent = await store.sendDraftReviews()
        XCTAssertFalse(sent)
        XCTAssertEqual(store.draftReviewNotes.count, 1, "Nil client outside demo mode must never clear drafts or claim success")
        XCTAssertEqual(store.toastMessage, "Connect a daemon in Settings first")

        // Switching server / entering demo mode clears in-memory review drafts so notes never leak across hosts.
        store.activateDemoMode(showBanner: false)
        XCTAssertTrue(store.draftReviewNotes.isEmpty)
    }

    @MainActor
    func testDesignReviewBatchUsesAsyncTrue() async throws {
        final class CapturingProtocol: URLProtocol {
            nonisolated(unsafe) static var lastBody: [String: Any]?
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                if let body = request.httpBody {
                    Self.lastBody = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
                } else if let stream = request.httpBodyStream {
                    stream.open()
                    defer { stream.close() }
                    var data = Data()
                    let buf = UnsafeMutablePointer<UInt8>.allocate(capacity: 4096)
                    defer { buf.deallocate() }
                    while stream.hasBytesAvailable {
                        let n = stream.read(buf, maxLength: 4096)
                        if n > 0 { data.append(buf, count: n) } else { break }
                    }
                    Self.lastBody = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                }
                let payload = #"{"ok":true,"sentCount":1,"sentCommentIds":["dc_exact_1"]}"#.data(using: .utf8)!
                let res = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: payload)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        CapturingProtocol.lastBody = nil
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CapturingProtocol.self]
        let store = PitchforkStore()
        store.settings.demoMode = false
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: URLSession(configuration: cfg)))
        store.addDraftReviewNote(ReviewNote(commentId: "dc_exact_1", artifactKind: "design", artifactId: "dsn_1", artifactTitle: "Mock", body: "Tighten spacing", screenId: "scr_1"))

        let ok = await store.sendDraftReviews()
        XCTAssertTrue(ok)
        XCTAssertTrue(store.draftReviewNotes.isEmpty)
        XCTAssertEqual(CapturingProtocol.lastBody?["async"] as? Bool, true)
        let items = CapturingProtocol.lastBody?["items"] as? [[String: Any]]
        XCTAssertEqual(items?.first?["artifactKind"] as? String, "design")
        XCTAssertEqual(items?.first?["commentIds"] as? [String], ["dc_exact_1"])
    }

    func testFoldedLibraryDeadZoneConstants() {
        XCTAssertGreaterThanOrEqual(DuoLiveRailLayout.topLeftDeadSpaceWidth, 180)
        XCTAssertEqual(DuoLiveRailLayout.topLeftDeadSpaceHeight, DuoLiveRailLayout.hardwareStatusClearanceY)
        XCTAssertEqual(DuoLiveRailLayout.topLeftDeadSpaceHeight, 156)
        // With 0pt safe-area top inset, full 156pt padding is applied so header + picker start at y >= 156.
        XCTAssertEqual(DuoLiveRailLayout.foldedContentTopClearance(safeAreaTop: 0), 156)
        // With 54pt safe-area top inset, 102pt additional padding places content at 54 + 102 = 156pt.
        XCTAssertEqual(DuoLiveRailLayout.foldedContentTopClearance(safeAreaTop: 54), 102)
        // With safe-area >= 156pt, zero extra padding is needed.
        XCTAssertEqual(DuoLiveRailLayout.foldedContentTopClearance(safeAreaTop: 180), 0)
    }

    func testThreeWayCaseVariantModelsNeverOverwriteEffortSlots() {
        let models = [
            ModelInfo(id: "model-a-high", label: "Model A (High)", contextWindow: 128_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "Model-A-high", label: "Model A (High)", contextWindow: 128_000, reasoningLevels: nil, isDefault: false),
            ModelInfo(id: "MODEL-A-high", label: "Model A (High)", contextWindow: 128_000, reasoningLevels: nil, isDefault: false),
        ]
        let groups = ModelEffortCollapser.collapse(models, providerId: "custom")
        XCTAssertEqual(groups.count, 3, "All 3 distinct case-variant IDs must survive without overwriting")
        let keptIds = Set(groups.compactMap { $0.variantsByLevel["high"]?.id })
        XCTAssertEqual(keptIds, Set(["model-a-high", "Model-A-high", "MODEL-A-high"]))
    }

    @MainActor
    func testStaleInFlightCommentResponsesIgnoredAfterHostSwitch() async {
        final class DelayedCommentProtocol: URLProtocol {
            nonisolated(unsafe) static var onRequestStarted: (() -> Void)?
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                Self.onRequestStarted?()
                let isDesign = request.url?.path.contains("designs") ?? false
                let body: Data = isDesign
                    ? #"{"id":"dc_stale","designId":"dsn_1","screenId":"scr_1","body":"stale","pin":1,"state":"draft","createdAt":"2026-12-30T10:00:00Z"}"#.data(using: .utf8)!
                    : #"{"id":"pc_stale","pageId":"pg_1","body":"stale","author":"human","state":"draft","status":"draft","createdAt":"2026-12-30T10:00:00Z"}"#.data(using: .utf8)!
                let url = request.url!
                DispatchQueue.global().asyncAfter(deadline: .now() + 0.08) { [weak self] in
                    guard let self else { return }
                    let res = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                    self.client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                    self.client?.urlProtocol(self, didLoad: body)
                    self.client?.urlProtocolDidFinishLoading(self)
                }
            }
            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [DelayedCommentProtocol.self]
        let session = URLSession(configuration: cfg)

        let store = PitchforkStore()
        store.settings.demoMode = false
        let hostA = FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: session)
        let hostB = FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4791", token: ""), session: session)
        store.setClientForTesting(hostA)
        store.pageDetails["pg_1"] = PageDetail(id: "pg_1", relPath: "p.md", title: "Spec", kind: "spec", status: "active", pinned: false, rev: "r1", createdAt: "", updatedAt: "", body: "", comments: [], threadId: nil)
        store.designDetails["dsn_1"] = DesignDetail(id: "dsn_1", title: "Mock", status: "active", rev: "r1", updatedAt: "", rounds: [], screens: [], comments: [], board: nil)

        DelayedCommentProtocol.onRequestStarted = {
            Task { @MainActor in
                store.setClientForTesting(hostB)
            }
        }
        let pageResult = await store.addPageComment(pageId: "pg_1", body: "stale page")
        XCTAssertNil(pageResult, "Stale page comment from old host must be ignored after host switch")
        XCTAssertTrue(store.pageDetails["pg_1"]?.comments.isEmpty ?? false)

        store.setClientForTesting(hostA)
        DelayedCommentProtocol.onRequestStarted = {
            Task { @MainActor in
                store.setClientForTesting(hostB)
            }
        }
        let designResult = await store.addDesignPin(designId: "dsn_1", screenId: "scr_1", body: "stale pin", anchor: DesignPoint(x: 0.5, y: 0.5))
        XCTAssertNil(designResult, "Stale design pin from old host must be ignored after host switch")
        XCTAssertTrue(store.designDetails["dsn_1"]?.comments.isEmpty ?? false)
    }
}
