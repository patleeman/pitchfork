import XCTest
#if canImport(UIKit)
import UIKit
#endif
@testable import PitchforkMobile

final class AttachmentStripTests: XCTestCase {

    // MARK: - TimelineItem Attachment Preservation

    func testTimelineItemPreservesSingleAndMultipleAttachments() {
        let h1 = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        let h2 = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        let entries = [
            LedgerEntry(
                seq: 1,
                id: "e_1",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-30T10:00:00.000Z",
                role: "human",
                text: "Single image",
                attachmentBlobs: [h1]
            ),
            LedgerEntry(
                seq: 2,
                id: "e_2",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-30T10:01:00.000Z",
                role: "human",
                text: "Two images",
                attachmentBlobs: [h1, h2]
            ),
            LedgerEntry(
                seq: 3,
                id: "e_3",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-30T10:02:00.000Z",
                role: "human",
                text: "",
                attachmentBlobs: [h2]
            ),
            LedgerEntry(
                seq: 4,
                id: "optimistic_4",
                kind: "message",
                actor: "human",
                createdAt: "2026-12-30T10:03:00.000Z",
                role: "human",
                text: "Pending send",
                attachmentBlobs: ["local:att_1"]
            ),
        ]

        let items = TimelineItem.build(from: entries, threads: [:], topics: [], ledgerTags: [:])
        XCTAssertEqual(items.count, 4)
        XCTAssertEqual(items[0].attachmentBlobs, [h1])
        XCTAssertEqual(items[1].attachmentBlobs, [h1, h2])
        XCTAssertEqual(items[2].attachmentBlobs, [h2])
        XCTAssertFalse(AttachmentBubbleRules.shouldShowTextBubble(text: items[2].text, attachmentBlobs: items[2].attachmentBlobs))
        XCTAssertEqual(items[3].attachmentBlobs, ["local:att_1"])
    }

    func testThreadEventCodablePreservesAttachmentBlobs() throws {
        let json = """
        {
          "seq": 7,
          "ts": "2026-12-30T12:00:00.000Z",
          "kind": "message",
          "actor": "human",
          "text": "See attached",
          "attachmentBlobs": ["sha256:1111", "sha256:2222"]
        }
        """
        let decoded = try JSONDecoder().decode(ThreadEvent.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.attachmentBlobs, ["sha256:1111", "sha256:2222"])

        let withoutJson = """
        {
          "seq": 8,
          "ts": "2026-12-30T12:01:00.000Z",
          "kind": "message",
          "actor": "assistant",
          "text": "No images"
        }
        """
        let decodedWithout = try JSONDecoder().decode(ThreadEvent.self, from: Data(withoutJson.utf8))
        XCTAssertNil(decodedWithout.attachmentBlobs)
    }

    // MARK: - AttachmentBubbleRules

    func testShouldShowTextBubbleRules() {
        XCTAssertTrue(AttachmentBubbleRules.shouldShowTextBubble(text: "Hello", attachmentBlobs: []))
        XCTAssertTrue(AttachmentBubbleRules.shouldShowTextBubble(text: "Hello", attachmentBlobs: ["sha256:abc"]))
        XCTAssertFalse(AttachmentBubbleRules.shouldShowTextBubble(text: "", attachmentBlobs: ["sha256:abc"]))
        XCTAssertFalse(AttachmentBubbleRules.shouldShowTextBubble(text: "   \n\t  ", attachmentBlobs: ["sha256:abc"]))
        XCTAssertTrue(AttachmentBubbleRules.shouldShowTextBubble(text: "", attachmentBlobs: []))
        XCTAssertTrue(AttachmentBubbleRules.shouldShowTextBubble(text: "", attachmentBlobs: ["  "]))
    }

    func testNormalizedHashesAndDuplicateIdentity() {
        let items = AttachmentBubbleRules.items(from: ["  sha256:abc ", "", "sha256:abc", "local:xyz"])
        XCTAssertEqual(items.count, 3)
        XCTAssertEqual(items.map(\.hash), ["sha256:abc", "sha256:abc", "local:xyz"])
        XCTAssertEqual(Set(items.map(\.id)).count, 3)
        XCTAssertEqual(items.map(\.index), [0, 1, 2])
    }

    func testShortLabelStripsPrefixesAndTruncates() {
        XCTAssertEqual(AttachmentBubbleRules.shortLabel(for: "sha256:0123456789abcdef0123"), "0123456789ab…")
        XCTAssertEqual(AttachmentBubbleRules.shortLabel(for: "local:img-1"), "img-1")
        XCTAssertEqual(AttachmentBubbleRules.shortLabel(for: "demo:sample"), "sample")
    }

    func testFittedSingleImageSizePreservesAspectAndClamps() {
        let foldedMax = AttachmentBubbleRules.maxSingleImageSize(largeLayout: false)
        let unfoldedMax = AttachmentBubbleRules.maxSingleImageSize(largeLayout: true)

        XCTAssertEqual(foldedMax, CGSize(width: 240, height: 220))
        XCTAssertEqual(unfoldedMax, CGSize(width: 320, height: 260))

        // Wide landscape fits width bound while keeping 2:1 aspect.
        let wide = AttachmentBubbleRules.fittedSingleImageSize(pixelSize: CGSize(width: 1600, height: 800), maxSize: foldedMax)
        XCTAssertEqual(wide.width, 240)
        XCTAssertEqual(wide.height, 120)

        // Tall portrait fits height bound while keeping 1:2 aspect.
        let tall = AttachmentBubbleRules.fittedSingleImageSize(pixelSize: CGSize(width: 500, height: 1000), maxSize: foldedMax)
        XCTAssertEqual(tall.height, 220)
        XCTAssertEqual(tall.width, 110)

        // Small icon gets lifted gently for comfortable tapping without exceeding maxSize.
        let tiny = AttachmentBubbleRules.fittedSingleImageSize(pixelSize: CGSize(width: 24, height: 24), maxSize: foldedMax)
        XCTAssertEqual(tiny, CGSize(width: 72, height: 72))
    }

    func testTileRowsLayout() {
        let one = AttachmentBubbleRules.tileRows(for: AttachmentBubbleRules.items(from: ["a"]))
        XCTAssertEqual(one.map(\.count), [1])

        let two = AttachmentBubbleRules.tileRows(for: AttachmentBubbleRules.items(from: ["a", "b"]))
        XCTAssertEqual(two.map(\.count), [2])

        let three = AttachmentBubbleRules.tileRows(for: AttachmentBubbleRules.items(from: ["a", "b", "c"]))
        XCTAssertEqual(three.map(\.count), [3])

        let four = AttachmentBubbleRules.tileRows(for: AttachmentBubbleRules.items(from: ["a", "b", "c", "d"]))
        XCTAssertEqual(four.map(\.count), [2, 2])

        let five = AttachmentBubbleRules.tileRows(for: AttachmentBubbleRules.items(from: ["a", "b", "c", "d", "e"]))
        XCTAssertEqual(five.map(\.count), [2, 2, 1])
    }

    // MARK: - Bounded Image Cache & Demo Fixture

    #if canImport(UIKit)
    @MainActor
    func testAttachmentImageCacheBoundsAndDecode() {
        let cache = AttachmentImageCache(countLimit: 32, totalCostLimit: 4 * 1024 * 1024)
        XCTAssertEqual(cache.countLimit, 32)
        XCTAssertEqual(cache.totalCostLimit, 4 * 1024 * 1024)

        let png = makeTestPNG(width: 40, height: 30, color: .systemBlue)
        let decoded = cache.decodeAndCache(data: png, forKey: "k1")
        XCTAssertNotNil(decoded)
        XCTAssertTrue(cache.image(forKey: "k1") === decoded)

        XCTAssertNil(cache.decodeAndCache(data: Data("not-an-image".utf8), forKey: "bad"))
        XCTAssertNil(cache.image(forKey: "bad"))

        cache.removeObject(forKey: "k1")
        XCTAssertNil(cache.image(forKey: "k1"))

        _ = cache.decodeAndCache(data: png, forKey: "k2")
        cache.removeAll()
        XCTAssertNil(cache.image(forKey: "k2"))
    }

    @MainActor
    func testDemoFixturesSeedsValidAttachmentScreenshot() {
        let hash = DemoFixtures.composerScreenshotBlobHash
        guard let data = DemoFixtures.attachmentBlobs[hash] else {
            return XCTFail("Missing demo attachment blob for \(hash)")
        }
        let img = UIImage(data: data)
        XCTAssertNotNil(img)
        let entry = DemoFixtures.ledgerEntries.first { $0.id == "e_108" }
        XCTAssertEqual(entry?.attachmentBlobs, [hash])
    }

    @MainActor
    func testOptimisticDemoSendCarriesAttachmentsAndHidesEmptyBubble() async {
        let defaults = UserDefaults(suiteName: "test.pitchfork.attachments.\(UUID().uuidString)")!
        let settings = AppSettings(defaults: defaults)
        let store = PitchforkStore(settings: settings)
        store.activateDemoMode(showBanner: false)

        let png1 = makeTestPNG(width: 32, height: 32, color: .systemRed)
        let png2 = makeTestPNG(width: 32, height: 32, color: .systemGreen)
        let att1 = StagedImageAttachment(id: "a1", filename: "one.png", mimeType: "image/png", data: png1)
        let att2 = StagedImageAttachment(id: "a2", filename: "two.png", mimeType: "image/png", data: png2)

        await store.sendMessage(text: "", attachments: [att1, att2], mode: .immediate)

        let human = store.entries.last { $0.role == "human" }
        XCTAssertNotNil(human)
        XCTAssertEqual(human?.text, "")
        XCTAssertEqual(human?.attachmentBlobs, ["demo:a1", "demo:a2"])
        XCTAssertNotNil(store.blobCache["demo:a1"])
        XCTAssertNotNil(store.blobCache["demo:a2"])
        XCTAssertFalse(AttachmentBubbleRules.shouldShowTextBubble(text: human?.text ?? "", attachmentBlobs: human?.attachmentBlobs ?? []))
    }

    // MARK: - Review Fixes: Pan Clamping, Gesture Thresholds, Cache Epoch

    func testClampedPanOffsetAt1x2_5xAnd5x() {
        let container = CGSize(width: 400, height: 800)
        // Image matching container aspect (1:2) fits full container cleanly.
        let matchedImage = CGSize(width: 400, height: 800)

        // At 1x (or below), pan is always clamped to zero.
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: 120, height: -90), imageSize: matchedImage, containerSize: container, scale: 1.0),
            .zero
        )
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: 50, height: 50), imageSize: matchedImage, containerSize: container, scale: 0.8),
            .zero
        )

        // At 2.5x: maxX = (400*2.5 - 400)/2 = 300, maxY = (800*2.5 - 800)/2 = 600.
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: 500, height: -900), imageSize: matchedImage, containerSize: container, scale: 2.5),
            CGSize(width: 300, height: -600)
        )
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: -120, height: 240), imageSize: matchedImage, containerSize: container, scale: 2.5),
            CGSize(width: -120, height: 240)
        )

        // At 5x: maxX = (400*5 - 400)/2 = 800, maxY = (800*5 - 800)/2 = 1600.
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: -1200, height: 2000), imageSize: matchedImage, containerSize: container, scale: 5.0),
            CGSize(width: -800, height: 1600)
        )

        // Wide 16:4 (4:1) image inside a 400x400 square container fits to 400x100.
        // At 2.5x: fitW*2.5 = 1000 -> maxX = (1000 - 400)/2 = 300.
        //          fitH*2.5 = 250  -> STILL shorter than 400 -> maxY = 0 (cannot pan vertically!).
        let squareContainer = CGSize(width: 400, height: 400)
        let wideBanner = CGSize(width: 1600, height: 400)
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: 999, height: 250), imageSize: wideBanner, containerSize: squareContainer, scale: 2.5),
            CGSize(width: 300, height: 0)
        )
        // At 5x: fitH*5 = 500 -> maxY = (500 - 400)/2 = 50 (strictly bounded, NOT 800!).
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: -1500, height: -500), imageSize: wideBanner, containerSize: squareContainer, scale: 5.0),
            CGSize(width: -800, height: -50)
        )

        // Zero container or image never produces NaN or non-zero offset.
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: 100, height: 100), imageSize: matchedImage, containerSize: .zero, scale: 3.0),
            .zero
        )
        XCTAssertEqual(
            AttachmentBubbleRules.clampedPanOffset(CGSize(width: 100, height: 100), imageSize: .zero, containerSize: container, scale: 3.0),
            .zero
        )
    }

    func testVerticalDismissDragRulesRejectZoomedAndDiagonalDrags() {
        // Pure downward drag at 1x dismisses past threshold.
        XCTAssertTrue(AttachmentBubbleRules.isVerticalDismissDrag(translation: CGSize(width: 10, height: 50), scale: 1.0))
        XCTAssertTrue(AttachmentBubbleRules.shouldDismissFromVerticalDrag(translation: CGSize(width: 10, height: 95), scale: 1.0))
        XCTAssertFalse(AttachmentBubbleRules.shouldDismissFromVerticalDrag(translation: CGSize(width: 10, height: 60), scale: 1.0))

        // Diagonal drag does NOT dismiss.
        XCTAssertFalse(AttachmentBubbleRules.isVerticalDismissDrag(translation: CGSize(width: 80, height: 100), scale: 1.0))
        XCTAssertFalse(AttachmentBubbleRules.shouldDismissFromVerticalDrag(translation: CGSize(width: 80, height: 100), scale: 1.0))

        // Upward drag does NOT dismiss.
        XCTAssertFalse(AttachmentBubbleRules.isVerticalDismissDrag(translation: CGSize(width: 0, height: -120), scale: 1.0))

        // Zoomed drag (> 1.0) NEVER dismisses even when strongly vertical.
        XCTAssertFalse(AttachmentBubbleRules.isVerticalDismissDrag(translation: CGSize(width: 0, height: 200), scale: 1.05))
        XCTAssertFalse(AttachmentBubbleRules.shouldDismissFromVerticalDrag(translation: CGSize(width: 0, height: 250), scale: 2.5))
    }

    @MainActor
    func testAttachmentImageCacheEpochPreventsStaleRepopulation() {
        let cache = AttachmentImageCache(countLimit: 16, totalCostLimit: 4 * 1024 * 1024)
        let png = makeTestPNG(width: 24, height: 24, color: .systemPurple)
        let startGen = cache.generation

        // Simulate cache clear while an image fetch was in flight.
        cache.removeAll()
        XCTAssertEqual(cache.generation, startGen + 1)

        // Late completion carrying the stale generation must NOT repopulate the cache.
        let result = cache.decodeAndCache(data: png, forKey: "stale-key", expectedGeneration: startGen)
        XCTAssertNil(result)
        XCTAssertNil(cache.image(forKey: "stale-key"))

        // Current generation populates normally.
        let fresh = cache.decodeAndCache(data: png, forKey: "fresh-key", expectedGeneration: cache.generation)
        XCTAssertNotNil(fresh)
        XCTAssertNotNil(cache.image(forKey: "fresh-key"))
    }

    // MARK: - Review Fixes: Live Optimistic Send Lifecycle (Mock Client)

    @MainActor
    func testSendSucceedsWithFailedSnapshotRefreshReconcilesOnNextEventWithoutDuplicates() async {
        MockAttachmentURLProtocol.reset()
        let uploadedHash = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
        let realEntry = LedgerEntry(
            seq: 11,
            id: "e_real_11",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T12:00:00.000Z",
            role: "human",
            text: "Check screenshot",
            attachmentBlobs: [uploadedHash]
        )

        MockAttachmentURLProtocol.handler = { req in
            let path = req.url?.path ?? ""
            if path == "/api/v1/blobs" && req.httpMethod == "POST" {
                let body = #"{"hash":"\#(uploadedHash)"}"#
                return (200, Data(body.utf8))
            }
            if path == "/api/v1/main/message" && req.httpMethod == "POST" {
                return (200, Data(#"{"action":"dispatched","turnId":"t1"}"#.utf8))
            }
            if path == "/api/v1/snapshot" {
                return (500, Data(#"{"error":"transient snapshot failure"}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockAttachmentURLProtocol.self]
        let defaults = UserDefaults(suiteName: "test.pitchfork.opt-refresh.\(UUID().uuidString)")!
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: URLSession(configuration: cfg)))

        let png = makeTestPNG(width: 20, height: 20, color: .systemTeal)
        let att = StagedImageAttachment(id: "att_retry", filename: "shot.png", mimeType: "image/png", data: png)

        await store.sendMessage(text: "Check screenshot", attachments: [att], mode: .immediate)

        // Send succeeded, follow-up snapshot failed: optimistic entry stays visible with negative seq.
        XCTAssertNotNil(store.lastError)
        let optItemsAfterFail = store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }
        XCTAssertEqual(optItemsAfterFail.count, 1)
        XCTAssertLessThan(optItemsAfterFail[0].seq, 0)
        XCTAssertNotNil(store.blobCache[uploadedHash])
        let localKey = optItemsAfterFail[0].attachmentBlobs.first ?? ""
        XCTAssertTrue(localKey.hasPrefix("local:"))
        XCTAssertNotNil(store.blobCache[localKey])

        // Delivering the matching real server entry via WS reconciles & cleans up with zero duplicates.
        store.handle(.ledgerEntry(realEntry))

        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }.count, 0)
        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId == "e_real_11" }.count, 1)
        XCTAssertNil(store.blobCache[localKey])
        XCTAssertNotNil(store.blobCache[uploadedHash])
    }

    @MainActor
    func testConcurrentOptimisticSendsUseDistinctNegativeSeqsSurviveRefreshAndProtectRealTags() async {
        MockAttachmentURLProtocol.reset()
        let firstUploadStarted = expectation(description: "first upload started")
        let secondUploadStarted = expectation(description: "second upload started")
        let releaseSecond = DispatchSemaphore(value: 0)
        let releaseFirst = DispatchSemaphore(value: 0)

        let existingEntry = LedgerEntry(
            seq: 1,
            id: "e_real_1",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T11:00:00.000Z",
            role: "human",
            text: "Existing message"
        )
        let existingTag = LedgerTag(
            ledgerSeq: 1,
            topicId: "top_real",
            threadId: nil,
            routing: "stay_main",
            confidence: 1.0,
            reason: "real_tag",
            source: "human",
            undone: false,
            shadowRouting: nil,
            shadowForkTitle: nil,
            updatedAt: "2026-12-31T11:00:00.000Z"
        )

        var uploadCount = 0
        let lock = NSLock()
        MockAttachmentURLProtocol.handler = { req in
            let path = req.url?.path ?? ""
            if path == "/api/v1/blobs" && req.httpMethod == "POST" {
                lock.lock()
                uploadCount += 1
                let idx = uploadCount
                lock.unlock()
                if idx == 1 {
                    firstUploadStarted.fulfill()
                    _ = releaseFirst.wait(timeout: .now() + 5)
                    return (200, Data(#"{"hash":"sha256:1111111111111111111111111111111111111111111111111111111111111111"}"#.utf8))
                } else {
                    secondUploadStarted.fulfill()
                    _ = releaseSecond.wait(timeout: .now() + 5)
                    return (200, Data(#"{"hash":"sha256:2222222222222222222222222222222222222222222222222222222222222222"}"#.utf8))
                }
            }
            if path == "/api/v1/main/message" && req.httpMethod == "POST" {
                return (200, Data(#"{"action":"dispatched","turnId":"t_concurrent"}"#.utf8))
            }
            if path == "/api/v1/snapshot" {
                let snapJSON = """
                {
                  "status": {
                    "latestSeq": 1,
                    "wikiCommit": "abc",
                    "defaultProvider": "demo",
                    "activeThreads": [],
                    "activeTurns": [],
                    "pendingApprovalsCount": 0,
                    "pendingWikiProposalsCount": 0
                  },
                  "ledger": {
                    "entries": [
                      {"seq": 1, "id": "e_real_1", "kind": "message", "actor": "human", "createdAt": "2026-12-31T11:00:00.000Z", "refs": [], "role": "human", "text": "Existing message"}
                    ],
                    "latestSeq": 1
                  },
                  "threads": [],
                  "ledgerTags": {
                    "1": {
                      "ledgerSeq": 1,
                      "topicId": "top_real",
                      "routing": "stay_main",
                      "confidence": 1.0,
                      "reason": "real_tag",
                      "source": "human",
                      "undone": false,
                      "updatedAt": "2026-12-31T11:00:00.000Z"
                    }
                  }
                }
                """
                return (200, Data(snapJSON.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockAttachmentURLProtocol.self]
        let defaults = UserDefaults(suiteName: "test.pitchfork.concurrent.\(UUID().uuidString)")!
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.entries = [existingEntry]
        store.ledgerTags = [1: existingTag]
        store.latestSeq = 1
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: URLSession(configuration: cfg)))

        let png = makeTestPNG(width: 16, height: 16, color: .systemOrange)
        let att1 = StagedImageAttachment(id: "c1", filename: "c1.png", mimeType: "image/png", data: png)
        let att2 = StagedImageAttachment(id: "c2", filename: "c2.png", mimeType: "image/png", data: png)

        let task1 = Task { await store.sendMessage(text: "First", attachments: [att1], mode: .immediate) }
        await fulfillment(of: [firstUploadStarted], timeout: 5)
        let task2 = Task { await store.sendMessage(text: "Second", attachments: [att2], mode: .immediate) }
        await fulfillment(of: [secondUploadStarted], timeout: 5)

        // Both optimistic sends are live simultaneously with unique negative seqs.
        let bothOpt = store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }
        XCTAssertEqual(bothOpt.count, 2)
        XCTAssertEqual(Set(bothOpt.map(\.seq)), Set([-1, -2]))
        XCTAssertEqual(store.ledgerTags[1]?.topicId, "top_real")

        // Finish send #1 (triggers snapshot refresh). Send #2 MUST remain visible and seq 1's tag untouched.
        releaseFirst.signal()
        await task1.value

        let remainingAfterFirst = store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }
        XCTAssertEqual(remainingAfterFirst.count, 1)
        XCTAssertEqual(remainingAfterFirst[0].text, "Second")
        XCTAssertEqual(remainingAfterFirst[0].seq, -2)
        XCTAssertEqual(store.ledgerTags[1]?.topicId, "top_real")

        // Finish send #2 cleanly.
        releaseSecond.signal()
        await task2.value

        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }.count, 0)
        XCTAssertEqual(store.ledgerTags[1]?.topicId, "top_real")
    }

    @MainActor
    func testSSEEntryArrivingBeforeHTTPResolvesReconcilesImmediatelyEvenWhenRefreshFails() async {
        MockAttachmentURLProtocol.reset()
        let uploadedHash = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
        let sendStarted = expectation(description: "send HTTP started")
        let releaseSend = DispatchSemaphore(value: 0)

        let realEntry = LedgerEntry(
            seq: 20,
            id: "e_sse_first_20",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T12:10:00.000Z",
            role: "human",
            text: "Race condition check",
            attachmentBlobs: [uploadedHash]
        )

        MockAttachmentURLProtocol.handler = { req in
            let path = req.url?.path ?? ""
            if path == "/api/v1/blobs" && req.httpMethod == "POST" {
                return (200, Data(#"{"hash":"\#(uploadedHash)"}"#.utf8))
            }
            if path == "/api/v1/main/message" && req.httpMethod == "POST" {
                sendStarted.fulfill()
                _ = releaseSend.wait(timeout: .now() + 5)
                return (200, Data(#"{"action":"dispatched","turnId":"t_race"}"#.utf8))
            }
            if path == "/api/v1/snapshot" {
                return (500, Data(#"{"error":"refresh failed"}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockAttachmentURLProtocol.self]
        let defaults = UserDefaults(suiteName: "test.pitchfork.sse-before-http.\(UUID().uuidString)")!
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: URLSession(configuration: cfg)))

        let png = makeTestPNG(width: 20, height: 20, color: .systemIndigo)
        let att = StagedImageAttachment(id: "att_race", filename: "race.png", mimeType: "image/png", data: png)

        let sendTask = Task { await store.sendMessage(text: "Race condition check", attachments: [att], mode: .immediate) }
        await fulfillment(of: [sendStarted], timeout: 5)

        let localKey = store.unfilteredTimelineItems.first(where: { $0.entryId.hasPrefix("optimistic_") })?.attachmentBlobs.first ?? ""
        XCTAssertTrue(localKey.hasPrefix("local:"))

        // SSE delivers real entry BEFORE HTTP sendMainMessage resolves.
        store.handle(.ledgerEntry(realEntry))
        releaseSend.signal()
        await sendTask.value

        // Even though follow-up snapshot refresh fails (500), reconciliation against existing entries
        // removes the optimistic duplicate and local cache key immediately.
        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }.count, 0)
        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId == "e_sse_first_20" }.count, 1)
        XCTAssertNil(store.blobCache[localKey])
    }

    @MainActor
    func testClearOfflineCacheMidUploadPreventsStaleBlobRepopulation() async {
        MockAttachmentURLProtocol.reset()
        let uploadedHash = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
        let uploadStarted = expectation(description: "upload started")
        let releaseUpload = DispatchSemaphore(value: 0)

        MockAttachmentURLProtocol.handler = { req in
            let path = req.url?.path ?? ""
            if path == "/api/v1/blobs" && req.httpMethod == "POST" {
                uploadStarted.fulfill()
                _ = releaseUpload.wait(timeout: .now() + 5)
                return (200, Data(#"{"hash":"\#(uploadedHash)"}"#.utf8))
            }
            if path == "/api/v1/main/message" && req.httpMethod == "POST" {
                return (200, Data(#"{"action":"dispatched","turnId":"t_clear"}"#.utf8))
            }
            if path == "/api/v1/snapshot" {
                return (500, Data(#"{"error":"skip refresh"}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockAttachmentURLProtocol.self]
        let defaults = UserDefaults(suiteName: "test.pitchfork.clear-upload.\(UUID().uuidString)")!
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: URLSession(configuration: cfg)))

        let png = makeTestPNG(width: 18, height: 18, color: .systemMint)
        let att = StagedImageAttachment(id: "att_clear", filename: "clear.png", mimeType: "image/png", data: png)

        let sendTask = Task { await store.sendMessage(text: "Clear mid upload", attachments: [att], mode: .immediate) }
        await fulfillment(of: [uploadStarted], timeout: 5)

        // User clears offline cache while upload is still in flight.
        store.clearOfflineCache()
        releaseUpload.signal()
        await sendTask.value

        // Upload completion MUST NOT repopulate blobCache after the cache generation bumped.
        XCTAssertNil(store.blobCache[uploadedHash])
    }

    @MainActor
    func testTwoIdenticalConcurrentSendsDoNotClaimTheSameSSEEntryTwice() async {
        MockAttachmentURLProtocol.reset()
        let uploadedHash = "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
        let firstSendStarted = expectation(description: "first send started")
        let secondSendStarted = expectation(description: "second send started")
        let releaseFirst = DispatchSemaphore(value: 0)
        let releaseSecond = DispatchSemaphore(value: 0)

        var sendCount = 0
        let lock = NSLock()
        MockAttachmentURLProtocol.handler = { req in
            let path = req.url?.path ?? ""
            if path == "/api/v1/blobs" && req.httpMethod == "POST" {
                return (200, Data(#"{"hash":"\#(uploadedHash)"}"#.utf8))
            }
            if path == "/api/v1/main/message" && req.httpMethod == "POST" {
                lock.lock()
                sendCount += 1
                let idx = sendCount
                lock.unlock()
                if idx == 1 {
                    firstSendStarted.fulfill()
                    _ = releaseFirst.wait(timeout: .now() + 5)
                    return (200, Data(#"{"action":"dispatched","turnId":"t_dup_1"}"#.utf8))
                } else {
                    secondSendStarted.fulfill()
                    _ = releaseSecond.wait(timeout: .now() + 5)
                    return (200, Data(#"{"action":"dispatched","turnId":"t_dup_2"}"#.utf8))
                }
            }
            if path == "/api/v1/snapshot" {
                return (500, Data(#"{"error":"snapshot failed"}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockAttachmentURLProtocol.self]
        let defaults = UserDefaults(suiteName: "test.pitchfork.dup-sse.\(UUID().uuidString)")!
        let settings = AppSettings(defaults: defaults)
        settings.demoMode = false
        let store = PitchforkStore(settings: settings)
        store.latestSeq = 10
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:4790", token: ""), session: URLSession(configuration: cfg)))

        let png = makeTestPNG(width: 20, height: 20, color: .systemBrown)
        let att1 = StagedImageAttachment(id: "dup_1", filename: "dup.png", mimeType: "image/png", data: png)
        let att2 = StagedImageAttachment(id: "dup_2", filename: "dup.png", mimeType: "image/png", data: png)

        let task1 = Task { await store.sendMessage(text: "Same text", attachments: [att1], mode: .immediate) }
        await fulfillment(of: [firstSendStarted], timeout: 5)
        let task2 = Task { await store.sendMessage(text: "Same text", attachments: [att2], mode: .immediate) }
        await fulfillment(of: [secondSendStarted], timeout: 5)

        // Only ONE real SSE entry arrives while both identical sends are in flight.
        let realFirst = LedgerEntry(
            seq: 11,
            id: "e_dup_real_11",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T12:20:00.000Z",
            role: "human",
            text: "Same text",
            attachmentBlobs: [uploadedHash]
        )
        store.handle(.ledgerEntry(realFirst))

        // First HTTP send resolves -> claims e_dup_real_11 and clears ONLY optimistic #1.
        releaseFirst.signal()
        await task1.value

        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }.count, 1)
        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId == "e_dup_real_11" }.count, 1)

        // Second HTTP send resolves -> MUST NOT re-claim e_dup_real_11; optimistic #2 stays pending!
        releaseSecond.signal()
        await task2.value

        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }.count, 1)
        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId == "e_dup_real_11" }.count, 1)

        // Second real SSE entry arrives -> now optimistic #2 reconciles cleanly.
        let realSecond = LedgerEntry(
            seq: 12,
            id: "e_dup_real_12",
            kind: "message",
            actor: "human",
            createdAt: "2026-12-31T12:20:01.000Z",
            role: "human",
            text: "Same text",
            attachmentBlobs: [uploadedHash]
        )
        store.handle(.ledgerEntry(realSecond))

        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.entryId.hasPrefix("optimistic_") }.count, 0)
        XCTAssertEqual(store.unfilteredTimelineItems.filter { $0.id.hasPrefix("e-") && $0.text == "Same text" }.count, 2)
    }

    private func makeTestPNG(width: Int, height: Int, color: UIColor) -> Data {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height))
        return renderer.pngData { ctx in
            color.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
    }
    #endif
}

private final class MockAttachmentURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data))?

    static func reset() {
        handler = nil
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let req = request
        let clientRef = client
        let handler = Self.handler
        DispatchQueue.global(qos: .userInitiated).async {
            let (status, data) = handler?(req) ?? (500, Data())
            let response = HTTPURLResponse(
                url: req.url ?? URL(string: "http://127.0.0.1:4790")!,
                statusCode: status,
                httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            clientRef?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            clientRef?.urlProtocol(self, didLoad: data)
            clientRef?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}
