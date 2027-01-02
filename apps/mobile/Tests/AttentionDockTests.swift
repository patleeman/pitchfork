import Foundation
import XCTest
@testable import PitchforkMobile

final class AttentionDockTests: XCTestCase {
    func testDecodesAllFourAttentionKindsFromBackendJSON() throws {
        let json = """
        {
          "items": [
            {
              "id": "att_dec_1",
              "kind": "decision",
              "source": "ask_directive",
              "threadKey": "main",
              "threadId": null,
              "segmentId": null,
              "topicId": "top_a",
              "anchorEntryId": "ent_10",
              "anchorEntrySeq": 10,
              "title": "Push squashed branch?",
              "body": "Keep commit history tidy.",
              "options": [
                { "id": "squash", "label": "Squash", "style": "primary" },
                { "id": "keep", "label": "Keep", "style": "default" }
              ],
              "action": null,
              "secretMeta": null,
              "blocking": false,
              "urgent": false,
              "dedupeKey": null,
              "cooldownUntil": null,
              "occurrenceCount": 1,
              "status": "open",
              "resolution": null,
              "legacyRef": null,
              "createdAt": "2027-01-01T10:00:00.000Z",
              "updatedAt": "2027-01-01T10:00:00.000Z",
              "resolvedAt": null
            },
            {
              "id": "att_apr_1",
              "kind": "approval",
              "source": "ask_human",
              "threadKey": "thr_1",
              "threadId": "thr_1",
              "segmentId": null,
              "topicId": "top_a",
              "anchorEntryId": null,
              "anchorEntrySeq": null,
              "title": "Approve release upload?",
              "body": "External upload gate.",
              "options": null,
              "action": null,
              "secretMeta": null,
              "blocking": true,
              "urgent": true,
              "dedupeKey": null,
              "cooldownUntil": null,
              "occurrenceCount": 1,
              "status": "open",
              "resolution": null,
              "legacyRef": "apr_9",
              "createdAt": "2027-01-01T10:01:00.000Z",
              "updatedAt": "2027-01-01T10:01:00.000Z",
              "resolvedAt": null
            },
            {
              "id": "att_sec_1",
              "kind": "secret",
              "source": "ask_human",
              "threadKey": "main",
              "threadId": null,
              "segmentId": null,
              "topicId": "top_b",
              "anchorEntryId": null,
              "anchorEntrySeq": null,
              "title": "Enter API key",
              "body": "Stored in vault.",
              "options": null,
              "action": null,
              "secretMeta": { "name": "DEMO_API_KEY", "envFile": ".env.local", "injectThreads": false },
              "blocking": false,
              "urgent": false,
              "dedupeKey": null,
              "cooldownUntil": null,
              "occurrenceCount": 1,
              "status": "open",
              "resolution": null,
              "legacyRef": null,
              "createdAt": "2027-01-01T10:02:00.000Z",
              "updatedAt": "2027-01-01T10:02:00.000Z",
              "resolvedAt": null
            },
            {
              "id": "att_not_1",
              "kind": "notice",
              "source": "monologue",
              "threadKey": "main",
              "threadId": null,
              "segmentId": null,
              "topicId": null,
              "anchorEntryId": null,
              "anchorEntrySeq": null,
              "title": "Loop paused",
              "body": "Retries exhausted.",
              "options": null,
              "action": { "label": "Resume", "kind": "resume_monologue", "target": "loop_1" },
              "secretMeta": null,
              "blocking": false,
              "urgent": false,
              "dedupeKey": "monologue:loop_1",
              "cooldownUntil": null,
              "occurrenceCount": 2,
              "status": "open",
              "resolution": null,
              "legacyRef": null,
              "createdAt": "2027-01-01T10:03:00.000Z",
              "updatedAt": "2027-01-01T10:03:00.000Z",
              "resolvedAt": null
            }
          ],
          "total": 4,
          "perTopic": { "top_a": 2, "top_b": 1 }
        }
        """

        let decoded = try JSONDecoder().decode(AttentionQueueResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.total, 4)
        XCTAssertEqual(decoded.perTopic["top_a"], 2)
        XCTAssertEqual(decoded.items.map(\.kind), [.decision, .approval, .secret, .notice])
        XCTAssertTrue(decoded.items[0].allowsAck)
        XCTAssertFalse(decoded.items[1].allowsAck)
        XCTAssertFalse(decoded.items[2].allowsAck)
        XCTAssertTrue(decoded.items[3].allowsAck)
        XCTAssertEqual(decoded.items[2].secretMeta?.name, "DEMO_API_KEY")
        XCTAssertEqual(decoded.items[3].action?.kind, .resumeMonologue)
        XCTAssertEqual(decoded.items[3].occurrenceCount, 2)
    }

    func testOrderingPlacesUrgentFirstThenOldestAndScopesByProject() {
        let older = AttentionItem(id: "att_1", kind: .decision, topicId: "p1", title: "Older", createdAt: "2027-01-01T08:00:00Z")
        let newerUrgent = AttentionItem(id: "att_2", kind: .approval, topicId: "p2", title: "Urgent", urgent: true, createdAt: "2027-01-01T09:00:00Z")
        let resolved = AttentionItem(id: "att_3", kind: .notice, topicId: "p1", title: "Done", status: .acknowledged, createdAt: "2027-01-01T07:00:00Z")

        let ordered = AttentionQueueOrdering.orderedOpen([older, resolved, newerUrgent])
        XCTAssertEqual(ordered.map(\.id), ["att_2", "att_1"])

        let scoped = AttentionQueueOrdering.scoped(items: [older, newerUrgent, resolved], selectedTopicIds: ["p1"])
        XCTAssertEqual(scoped.visible.map(\.id), ["att_1"])
        XCTAssertEqual(scoped.otherProjectsCount, 1)
    }

    func testServerEventDecodesAttentionCreatedUpdatedResolved() throws {
        let baseItem = """
        {
          "id": "att_ws_1", "kind": "notice", "source": "monologue", "threadKey": "main",
          "threadId": null, "segmentId": null, "topicId": "top_a",
          "anchorEntryId": null, "anchorEntrySeq": null,
          "title": "Check failed", "body": "", "options": null, "action": null, "secretMeta": null,
          "blocking": false, "urgent": true, "dedupeKey": null, "cooldownUntil": null,
          "occurrenceCount": 1, "status": "open", "resolution": null, "legacyRef": null,
          "createdAt": "2027-01-01T10:00:00Z", "updatedAt": "2027-01-01T10:00:00Z", "resolvedAt": null
        }
        """
        for type in ["attention_created", "attention_updated", "attention_resolved"] {
            let payload = Data("{\"type\":\"\(type)\",\"item\":\(baseItem),\"counts\":{\"total\":1,\"perTopic\":{\"top_a\":1}}}".utf8)
            let event = ServerEvent.decode(from: payload)
            switch (type, event) {
            case ("attention_created", .attentionCreated(let item, let counts)):
                XCTAssertEqual(item.id, "att_ws_1")
                XCTAssertEqual(counts?.total, 1)
            case ("attention_updated", .attentionUpdated(let item, let counts)):
                XCTAssertEqual(item.id, "att_ws_1")
                XCTAssertEqual(counts?.perTopic["top_a"], 1)
            case ("attention_resolved", .attentionResolved(let item, _)):
                XCTAssertEqual(item.id, "att_ws_1")
            default:
                XCTFail("Unexpected decode result for \(type)")
            }
        }
    }

    func testSendMainMessageBodyIncludesReplyToAttentionId() {
        let withTether = FkdClient.sendMainMessageBody(
            text: "Can we defer this?",
            replyToAttentionId: "att_abc123"
        )
        XCTAssertEqual(withTether["replyToAttentionId"] as? String, "att_abc123")

        let emptyTether = FkdClient.sendMainMessageBody(
            text: "Normal message",
            replyToAttentionId: "   "
        )
        XCTAssertNil(emptyTether["replyToAttentionId"])
    }

    @MainActor
    func testDiscussSemanticsKeepApprovalsAndSecretsOpenButResolveDecisionsAndNotices() async {
        let suite = "pitchfork.tests.attention.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = AppSettings(defaults: defaults)
        let store = PitchforkStore(settings: settings)
        store.activateDemoMode(showBanner: false)

        // Decision resolves on Discuss send
        let decision = store.attentionItems.first { $0.kind == .decision }!
        store.startDiscussingAttention(id: decision.id)
        XCTAssertEqual(store.discussingAttentionId, decision.id)
        let sentDecision = await store.sendMessage(text: "Let's hold for Friday", attachments: [])
        XCTAssertTrue(sentDecision)
        XCTAssertNil(store.discussingAttentionId)
        XCTAssertFalse(store.attentionItems.contains { $0.id == decision.id })
        XCTAssertTrue(store.entries.contains { $0.kind == "attention" && $0.attentionId == decision.id && $0.status == "resolved" })

        // Approval stays OPEN after Discuss send
        let approval = store.attentionItems.first { $0.kind == .approval }!
        store.startDiscussingAttention(id: approval.id)
        let sentApproval = await store.sendMessage(text: "Which key is this?", attachments: [])
        XCTAssertTrue(sentApproval)
        XCTAssertNil(store.discussingAttentionId)
        XCTAssertTrue(store.attentionItems.contains { $0.id == approval.id && $0.isOpen })

        // Secret stays OPEN after Discuss send
        let secret = store.attentionItems.first { $0.kind == .secret }!
        store.startDiscussingAttention(id: secret.id)
        let sentSecret = await store.sendMessage(text: "Where do I create this token?", attachments: [])
        XCTAssertTrue(sentSecret)
        XCTAssertTrue(store.attentionItems.contains { $0.id == secret.id && $0.isOpen })

        // Fulfill secret clears item without exposing raw value in toast or entries
        let fakeValue = "sk_test_super_secret_12345"
        let saved = await store.fulfillAttentionSecret(id: secret.id, value: fakeValue)
        XCTAssertTrue(saved)
        XCTAssertFalse(store.attentionItems.contains { $0.id == secret.id })
        XCTAssertFalse(store.toastMessage?.contains(fakeValue) ?? false)
    }

    @MainActor
    func testServerSwitchClearsAttentionState() async {
        let suite = "pitchfork.tests.attention-switch.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let settings = AppSettings(defaults: defaults)
        let store = PitchforkStore(settings: settings)
        store.activateDemoMode(showBanner: false)
        store.discussingAttentionId = store.attentionItems.first?.id
        store.activeAttentionId = store.attentionItems.first?.id
        store.busyAttentionIds.insert("att_busy")

        store.disconnect()

        XCTAssertTrue(store.attentionItems.isEmpty)
        XCTAssertTrue(store.attentionPerTopicCounts.isEmpty)
        XCTAssertNil(store.discussingAttentionId)
        XCTAssertNil(store.activeAttentionId)
        XCTAssertTrue(store.busyAttentionIds.isEmpty)
    }

    func testTimelineBuildsAttentionAnchorEntries() {
        let entry = LedgerEntry(
            seq: 42,
            id: "ent_42",
            kind: "attention",
            actor: "human",
            createdAt: "2027-01-01T10:15:00Z",
            topicId: "top_mobile",
            summary: "Ship build?",
            status: "resolved",
            attentionId: "att_42",
            attentionKind: "decision",
            urgent: false,
            resolution: "Answered: Ship now"
        )
        let items = TimelineItem.build(from: [entry], threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(items[0].kind, .attention)
        XCTAssertEqual(items[0].attentionId, "att_42")
        XCTAssertEqual(items[0].attentionResolution, "Answered: Ship now")
    }

    func testFoldedDockHeightBudgetRespectsContract() {
        XCTAssertLessThanOrEqual(AttentionDockView.foldedCollapsedMaxHeight, 124)
    }

    @MainActor
    func testProjectSwitchClearsDiscussingAttentionId() {
        let suite = "pitchfork.tests.attention-topic.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PitchforkStore(settings: AppSettings(defaults: defaults))
        store.activateDemoMode(showBanner: false)

        let item = store.attentionItems.first { $0.isOpen }!
        store.activeTopicId = "top_mobile"
        store.startDiscussingAttention(id: item.id)
        XCTAssertEqual(store.discussingAttentionId, item.id)

        // Switching to a different project MUST clear Discuss tether.
        store.selectSingleTopic("top_queue")
        XCTAssertNil(store.discussingAttentionId)

        // Same for clearing scope back to All.
        store.startDiscussingAttention(id: item.id)
        XCTAssertEqual(store.discussingAttentionId, item.id)
        store.clearTopicScope()
        XCTAssertNil(store.discussingAttentionId)
    }

    @MainActor
    func testFailedSendRestoreGuardRespectsProjectScopeOpenStateAndNewerTether() {
        let suite = "pitchfork.tests.attention-restore.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PitchforkStore(settings: AppSettings(defaults: defaults))
        store.activateDemoMode(showBanner: false)

        let itemA = store.attentionItems[0]
        let itemB = store.attentionItems[1]
        store.activeTopicId = "top_mobile"

        // Eligible restore when same project, nil active tether, and item still open.
        store.restoreDiscussingAttentionIfEligible(itemA.id, expectedTopicIds: ["top_mobile"])
        XCTAssertEqual(store.discussingAttentionId, itemA.id)

        // Does not overwrite a newer active tether.
        store.discussingAttentionId = itemB.id
        store.restoreDiscussingAttentionIfEligible(itemA.id, expectedTopicIds: ["top_mobile"])
        XCTAssertEqual(store.discussingAttentionId, itemB.id)

        // Does not restore if project scope changed.
        store.discussingAttentionId = nil
        store.activeTopicId = "top_queue"
        store.restoreDiscussingAttentionIfEligible(itemA.id, expectedTopicIds: ["top_mobile"])
        XCTAssertNil(store.discussingAttentionId)

        // Does not resurrect a resolved/removed item.
        store.activeTopicId = "top_mobile"
        store.removeOrResolveAttentionLocally(itemA, counts: nil)
        store.restoreDiscussingAttentionIfEligible(itemA.id, expectedTopicIds: ["top_mobile"])
        XCTAssertNil(store.discussingAttentionId)
    }

    @MainActor
    func testStaleAttentionFetchNeverResurrectsResolvedItem() {
        let suite = "pitchfork.tests.attention-epoch.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PitchforkStore(settings: AppSettings(defaults: defaults))
        let client = FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""))
        store.setClientForTesting(client)

        let openItem = AttentionItem(id: "att_race_1", kind: .notice, topicId: "top_a", title: "Stale item")
        let resolvedItem = openItem.withResolved(
            status: .acknowledged,
            resolution: AttentionResolution(actor: "human", method: "ack")
        )
        let startGen = store.connectionGeneration
        let startEpoch = store.attentionMutationEpoch

        // Simulate a resolve arriving while listAttention() is still in flight.
        store.upsertAttentionLocally(openItem, counts: nil)
        store.removeOrResolveAttentionLocally(resolvedItem, counts: nil)
        XCTAssertTrue(store.attentionItems.isEmpty)
        XCTAssertGreaterThan(store.attentionMutationEpoch, startEpoch)

        // Stale response containing openItem MUST be rejected.
        let staleResp = AttentionQueueResponse(items: [openItem], total: 1, perTopic: ["top_a": 1])
        let appliedStale = store.applyFetchedAttention(staleResp, startEpoch: startEpoch, generation: startGen, client: client)
        XCTAssertFalse(appliedStale)
        XCTAssertTrue(store.attentionItems.isEmpty)

        // Fresh response captured at current epoch applies cleanly.
        let freshEpoch = store.attentionMutationEpoch
        let appliedFresh = store.applyFetchedAttention(
            AttentionQueueResponse(items: [], total: 0, perTopic: [:]),
            startEpoch: freshEpoch,
            generation: startGen,
            client: client
        )
        XCTAssertTrue(appliedFresh)
    }

    @MainActor
    func testAttentionActionEffectsForOpenURLAndCustomDraft() async {
        // URL validation rejects unsafe schemes.
        XCTAssertEqual(
            AttentionAction(label: "Open", kind: .openURL, target: "https://example.com/run/42").clientEffect,
            .openURL(URL(string: "https://example.com/run/42")!)
        )
        XCTAssertEqual(
            AttentionAction(label: "Bad", kind: .openURL, target: "javascript:alert(1)").clientEffect,
            .none
        )
        XCTAssertEqual(
            AttentionAction(label: "Bad", kind: .openURL, target: "file:///etc/passwd").clientEffect,
            .none
        )

        let suite = "pitchfork.tests.attention-action.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PitchforkStore(settings: AppSettings(defaults: defaults))
        store.activateDemoMode(showBanner: false)

        let draftItem = AttentionItem(
            id: "att_draft_1",
            kind: .notice,
            topicId: "top_mobile",
            title: "Draft follow-up",
            action: AttentionAction(label: "Draft", kind: .customDraft, target: "Follow up on the CI failure")
        )
        store.attentionItems.append(draftItem)
        let draftResult = await store.performAttentionAction(id: draftItem.id)
        XCTAssertTrue(draftResult.ok)
        XCTAssertEqual(draftResult.effect, .draftText("Follow up on the CI failure"))
        XCTAssertEqual(store.mainDraftInjection?.text, "Follow up on the CI failure")

        let urlItem = AttentionItem(
            id: "att_url_1",
            kind: .notice,
            topicId: "top_mobile",
            title: "View docs",
            action: AttentionAction(label: "Open docs", kind: .openURL, target: "https://example.com/docs")
        )
        store.attentionItems.append(urlItem)
        let urlResult = await store.performAttentionAction(id: urlItem.id)
        XCTAssertTrue(urlResult.ok)
        XCTAssertEqual(urlResult.effect, .openURL(URL(string: "https://example.com/docs")!))
    }

    @MainActor
    func testCancelAttentionSupportsSecretAndDecisionsAndKeepsApprovalsFailClosed() async {
        let suite = "pitchfork.tests.attention-cancel.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PitchforkStore(settings: AppSettings(defaults: defaults))
        store.activateDemoMode(showBanner: false)

        let secret = store.attentionItems.first { $0.kind == .secret }!
        let decision = store.attentionItems.first { $0.kind == .decision }!
        let approval = store.attentionItems.first { $0.kind == .approval }!
        let notice = store.attentionItems.first { $0.kind == .notice }!

        XCTAssertTrue(secret.allowsCancel)
        XCTAssertTrue(decision.allowsCancel)
        XCTAssertFalse(approval.allowsCancel)
        XCTAssertFalse(notice.allowsCancel)

        let blockingDecision = AttentionItem(
            id: "att_dec_blocking",
            kind: .decision,
            title: "Blocking decision",
            options: [AttentionOption(id: "yes", label: "Yes")],
            blocking: true
        )
        XCTAssertTrue(blockingDecision.allowsCancel)
        store.attentionItems.append(blockingDecision)

        // Approval stays fail-closed
        let aprCancelled = await store.cancelAttention(id: approval.id)
        XCTAssertFalse(aprCancelled)
        XCTAssertTrue(store.attentionItems.contains { $0.id == approval.id && $0.isOpen })

        // Secret cancels cleanly
        let secCancelled = await store.cancelAttention(id: secret.id, reason: "Not secret")
        XCTAssertTrue(secCancelled)
        XCTAssertFalse(store.attentionItems.contains { $0.id == secret.id })

        // Non-blocking decision with options cancels cleanly
        let decCancelled = await store.cancelAttention(id: decision.id)
        XCTAssertTrue(decCancelled)
        XCTAssertFalse(store.attentionItems.contains { $0.id == decision.id })

        // Blocking decision with options cancels cleanly
        let blockCancelled = await store.cancelAttention(id: blockingDecision.id)
        XCTAssertTrue(blockCancelled)
        XCTAssertFalse(store.attentionItems.contains { $0.id == blockingDecision.id })
    }
}
