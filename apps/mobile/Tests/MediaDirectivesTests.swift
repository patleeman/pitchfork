import XCTest
@testable import PitchforkMobile

final class MediaDirectivesTests: XCTestCase {
    private let validHash = "sha256:" + String(repeating: "a", count: 64)
    private let posterHash = "sha256:" + String(repeating: "f", count: 64)

    // MARK: - ::audio{...} Directive Parsing & Strict Validation

    func testAudioDirectiveParsesValidAttributesAndPreservesTranscriptNewlines() {
        let line = "::audio{blob=\"\(validHash)\" title=\"Standup recap\" caption=\"3 min sync\" duration=\"0:42\" transcript=\"Line one.\\n\\n\\nLine two.\r\nLine   three.\"}"
        let parsed = AudioDirective.parseLine(line)
        XCTAssertNotNil(parsed)
        XCTAssertEqual(parsed?.blob, validHash)
        XCTAssertEqual(parsed?.title, "Standup recap")
        XCTAssertEqual(parsed?.caption, "3 min sync")
        XCTAssertEqual(parsed?.duration, "0:42")
        XCTAssertEqual(parsed?.displayTitle, "Standup recap")
        XCTAssertEqual(parsed?.displayText, "Audio: Standup recap")
        XCTAssertEqual(parsed?.transcript, "Line one.\n\nLine two.\nLine three.")
    }

    func testAudioDirectiveDefaultsUntitledDisplayTitle() {
        let parsed = AudioDirective.parseLine(#"::audio{blob="\#(validHash)"}"#)
        XCTAssertEqual(parsed?.displayTitle, "Audio clip")
        XCTAssertEqual(parsed?.displayText, "Audio: Audio clip")
    }

    func testAudioDirectiveStrictLowercaseASCIIHashValidation() {
        let upper = "sha256:" + String(repeating: "A", count: 64)
        let mixed = "sha256:" + String(repeating: "a", count: 63) + "F"
        let short = "sha256:" + String(repeating: "a", count: 63)
        let nonHex = "sha256:" + String(repeating: "z", count: 64)
        let keycap = "sha256:" + String(repeating: "a", count: 63) + "1\u{FE0F}\u{20E3}"

        XCTAssertTrue(AudioDirective.isValidBlobHash(validHash))
        XCTAssertFalse(AudioDirective.isValidBlobHash(upper))
        XCTAssertFalse(AudioDirective.isValidBlobHash(mixed))
        XCTAssertFalse(AudioDirective.isValidBlobHash(short))
        XCTAssertFalse(AudioDirective.isValidBlobHash(nonHex))
        XCTAssertFalse(AudioDirective.isValidBlobHash(keycap))
        XCTAssertNil(AudioDirective.parseLine(#"::audio{blob="\#(upper)"}"#))
        XCTAssertNil(AudioDirective.parseLine(#"::audio{blob="\#(short)"}"#))
        XCTAssertNil(AudioDirective.parseLine(#"::audio{blob="\#(keycap)"}"#))
        XCTAssertNil(AudioDirective.parseLine(#"::audio{blob="\#(validHash)"} trailing"#))
    }

    func testAudioDurationHintParsing() {
        XCTAssertEqual(AudioDirective.parseHintedDuration("0:42"), 42, accuracy: 0.001)
        XCTAssertEqual(AudioDirective.parseHintedDuration("1:05.5"), 65.5, accuracy: 0.001)
        XCTAssertEqual(AudioDirective.parseHintedDuration("12s"), 12, accuracy: 0.001)
        XCTAssertEqual(AudioDirective.parseHintedDuration("12.5"), 12.5, accuracy: 0.001)
        XCTAssertEqual(AudioDirective.parseHintedDuration("0:65"), 0)
        XCTAssertEqual(AudioDirective.parseHintedDuration("bad"), 0)
        XCTAssertEqual(AudioDirective.parseHintedDuration(nil), 0)
        // Overflow & absurd-duration safety (zero Int trap)
        XCTAssertEqual(AudioDirective.parseHintedDuration("1e100"), 0)
        XCTAssertEqual(AudioDirective.parseHintedDuration("9e307"), 0)
        XCTAssertEqual(AudioDirective.parseHintedDuration("999999999999:00"), 0)
        XCTAssertEqual(AudioDirective.parseHintedDuration("86401"), 0)
        XCTAssertEqual(VisualPinHelpers.formatMediaClock(1e100), "14400:00")
        XCTAssertEqual(VisualPinHelpers.formatMediaClock(Double.greatestFiniteMagnitude, showTenths: true), "14400:00.0")
        XCTAssertEqual(VisualPinHelpers.clampTimestampSec(1e100), AudioDirective.maxDurationSeconds)
    }

    func testAudioDirectiveUnbalancedLinearScanning() {
        let repeatedUnclosed = String(repeating: "::audio{blob=\"unclosed ", count: 2_000)
        let start = CFAbsoluteTimeGetCurrent()
        let extracted = InlineDirectives.extract(from: repeatedUnclosed)
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        XCTAssertFalse(extracted.hasDirectives)
        XCTAssertLessThan(elapsed, 0.5, "Unbalanced scanning must remain linear O(N)")

        let repeatedWithTail = String(repeating: "::audio{", count: 1_500) + "}"
        let start2 = CFAbsoluteTimeGetCurrent()
        _ = InlineDirectives.extract(from: repeatedWithTail)
        XCTAssertLessThan(CFAbsoluteTimeGetCurrent() - start2, 0.5)

        // Repeated escaped quotes followed by trailing '}' must stay strictly linear O(N) (< 500ms)
        let escapedAudio = String(repeating: "::audio{ \\\" ", count: 3_000) + "}"
        let start3 = CFAbsoluteTimeGetCurrent()
        let res3 = InlineDirectives.extract(from: escapedAudio)
        let elapsed3 = CFAbsoluteTimeGetCurrent() - start3
        XCTAssertFalse(res3.hasDirectives)
        XCTAssertLessThan(elapsed3, 0.5, "Escaped-quote ::audio scan exceeded 500ms linear budget: \(elapsed3)s")

        let escapedVisual = String(repeating: "::visual{ \\\" ", count: 3_000) + "}"
        let start4 = CFAbsoluteTimeGetCurrent()
        let res4 = InlineDirectives.extract(from: escapedVisual)
        let elapsed4 = CFAbsoluteTimeGetCurrent() - start4
        XCTAssertFalse(res4.hasDirectives)
        XCTAssertLessThan(elapsed4, 0.5, "Escaped-quote ::visual scan exceeded 500ms linear budget: \(elapsed4)s")

        // Closed-quote unmatched-brace case ('::audio{ \" '.repeat(3000) + '"{} ') must stay O(N) (< 500ms)
        let closedQuoteAudio = String(repeating: "::audio{ \\\" ", count: 3_000) + "\"{} "
        let start5 = CFAbsoluteTimeGetCurrent()
        let res5 = InlineDirectives.extract(from: closedQuoteAudio)
        let elapsed5 = CFAbsoluteTimeGetCurrent() - start5
        XCTAssertFalse(res5.hasDirectives)
        XCTAssertLessThan(elapsed5, 0.5, "Closed-quote unmatched-brace ::audio scan exceeded 500ms budget: \(elapsed5)s")

        let closedQuoteVisual = String(repeating: "::visual{ \\\" ", count: 3_000) + "\"{} "
        let start6 = CFAbsoluteTimeGetCurrent()
        let res6 = InlineDirectives.extract(from: closedQuoteVisual)
        let elapsed6 = CFAbsoluteTimeGetCurrent() - start6
        XCTAssertFalse(res6.hasDirectives)
        XCTAssertLessThan(elapsed6, 0.5, "Closed-quote unmatched-brace ::visual scan exceeded 500ms budget: \(elapsed6)s")

        // Closed-quote + N spaces + '{}' counterexample (provably O(N) via nextToken + nextUnmatchedClose)
        let spacedCounterexample = String(repeating: "::audio{ \\\" ", count: 3_000)
            + "\""
            + String(repeating: " ", count: 3_000)
            + "{}"
        let start7 = CFAbsoluteTimeGetCurrent()
        let res7 = InlineDirectives.extract(from: spacedCounterexample)
        let elapsed7 = CFAbsoluteTimeGetCurrent() - start7
        XCTAssertFalse(res7.hasDirectives)
        XCTAssertLessThan(elapsed7, 0.5, "Spaced closed-quote counterexample exceeded 500ms budget: \(elapsed7)s")

        // Deep nesting (5,000 open braces + trailing '}') genuinely exercises matcher unwinding with zero stack overflow
        let deepNesting = "::audio{" + String(repeating: "{", count: 5_000) + "}"
        let start8 = CFAbsoluteTimeGetCurrent()
        let res8 = InlineDirectives.extract(from: deepNesting)
        let elapsed8 = CFAbsoluteTimeGetCurrent() - start8
        XCTAssertFalse(res8.hasDirectives)
        XCTAssertLessThan(elapsed8, 0.5, "Deep nesting exceeded 500ms budget: \(elapsed8)s")

        // Unterminated directive must never cross a newline to swallow subsequent lines
        let multilineInput = "::audio{blob=\"\(validHash)\"\nNext line with }"
        let res9 = InlineDirectives.extract(from: multilineInput)
        XCTAssertFalse(res9.hasDirectives)
        XCTAssertEqual(res9.rewrittenText, multilineInput)

        let crInput = "::audio{blob=\"\(validHash)\"\rNext line with }"
        let res10 = InlineDirectives.extract(from: crInput)
        XCTAssertFalse(res10.hasDirectives)
        XCTAssertEqual(res10.rewrittenText, crInput)

        // Valid escaped quotes inside directive attributes still parse cleanly
        let validEscaped = "Check ::audio{blob=\"\(validHash)\" title=\"Say \\\"hi\\\"\"} now."
        let extractedEscaped = InlineDirectives.extract(from: validEscaped)
        XCTAssertTrue(extractedEscaped.hasDirectives)
        XCTAssertEqual(extractedEscaped.directivesByToken.values.first?.title, "Say \"hi\"")
    }

    func testAudioPlainTextStrippingAndStreamingScrub() {
        let md = "Listen here:\n\n::audio{blob=\"\(validHash)\" title=\"Launch memo\" duration=\"0:18\" transcript=\"Ship it\"}\n\nDone."
        let stripped = PitchforkMarkdownPlainText.strip(md)
        XCTAssertTrue(stripped.contains("Audio: Launch memo"))
        XCTAssertFalse(stripped.contains("::audio{"))
        XCTAssertFalse(stripped.contains("sha256:"))

        let inline = "Note ::audio{blob=\"\(validHash)\" title=\"Clip\"} ready."
        XCTAssertFalse(InlineDirectives.stripForPlainText(inline).contains("sha256:"))
        XCTAssertEqual(
            NextDirective.stripStreamingTrailingDirective(from: "Ready.\n::audio{blob=\"sha256:abc"),
            "Ready."
        )
        XCTAssertEqual(
            InlineDirectives.stripIncompleteTrailing(from: "Look ::audio{title=\"unclosed"),
            "Look"
        )
        XCTAssertEqual(
            InlineDirectives.stripIncompleteTrailing(from: "Keep `::audio{title=\"code"),
            "Keep `::audio{title=\"code"
        )
    }

    @MainActor
    func testMarkdownCacheEmitsAudioEmbedBlock() {
        let line = #"::audio{blob="\#(validHash)" title="Recap" duration="0:12" transcript="All green."}"#
        let blocks = MarkdownRenderCache.shared.blocks(for: line, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 1)
        guard case .audioEmbed(let directive) = blocks[0].kind else {
            return XCTFail("Expected .audioEmbed, got \(blocks[0].kind)")
        }
        XCTAssertEqual(directive.blob, validHash)
        XCTAssertEqual(directive.title, "Recap")
        XCTAssertEqual(directive.transcript, "All green.")
    }

    // MARK: - ::visual{...} poster & loop Attributes

    func testVisualDirectivePosterAndLoopParsing() {
        let line = #"::visual{blob="\#(validHash)" poster="\#(posterHash)" loop="false" title="Transition"}"#
        let parsed = VisualDirective.parseLine(line)
        XCTAssertEqual(parsed?.mode, .single)
        XCTAssertEqual(parsed?.blob, validHash)
        XCTAssertEqual(parsed?.poster, posterHash)
        XCTAssertEqual(parsed?.loop, false)
        XCTAssertEqual(parsed?.shouldLoop, false)
        XCTAssertEqual(parsed?.mediaBlobHashes, [validHash])
        XCTAssertEqual(parsed?.allBlobHashes, [validHash, posterHash])

        let defaultLoop = VisualDirective.parseLine(#"::visual{blob="\#(validHash)" poster="sha256:bad" loop="maybe"}"#)
        XCTAssertNil(defaultLoop?.poster)
        XCTAssertNil(defaultLoop?.loop)
        XCTAssertEqual(defaultLoop?.shouldLoop, true)

        // Strict lowercase ASCII required across ALL ::visual hash attributes (including poster)
        let upperHex = "sha256:" + String(repeating: "A", count: 64)
        let upperPrefix = "SHA256:" + String(repeating: "a", count: 64)
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="\#(upperHex)"}"#))
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="\#(upperPrefix)"}"#))
        XCTAssertNil(VisualDirective.parseLine(#"::visual{before="\#(validHash)" after="\#(upperHex)"}"#))
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blobs="\#(validHash)|\#(upperHex)"}"#))
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="\#(validHash)" poster="\#(upperHex)"}"#)?.poster)
        XCTAssertNil(VisualDirective.parseLine(#"::visual{blob="\#(validHash)" poster="\#(upperPrefix)"}"#)?.poster)
    }

    // MARK: - Strict Magic-Byte MIME Sniffing & iOS Native Playability

    func testMediaBlobSnifferVideoAndAudioContainers() {
        // MP4 video (ftyp isom)
        let mp4 = Data([0x00, 0x00, 0x00, 0x18] + Array("ftypisom".utf8) + [0x00, 0x00, 0x02, 0x00] + Array("isomavc1".utf8))
        XCTAssertEqual(MediaBlobSniffer.detectVisualMimeType(mp4), "video/mp4")
        XCTAssertNil(MediaBlobSniffer.detectAudioMimeType(mp4))
        XCTAssertTrue(MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: "video/mp4"))

        // HEIC disguised with isom compatible brand must be rejected (even with spoofed video/mp4 header)
        let heic = Data([0x00, 0x00, 0x00, 0x18] + Array("ftypheic".utf8) + [0x00, 0x00, 0x00, 0x00] + Array("isomheic".utf8))
        XCTAssertNil(MediaBlobSniffer.detectVisualMimeType(heic))
        XCTAssertNil(MediaBlobSniffer.detectAudioMimeType(heic))
        XCTAssertNil(MediaBlobSniffer.resolveVideoMime(contentType: "video/mp4", data: heic))
        XCTAssertNil(MediaBlobSniffer.resolveAudioMime(contentType: "audio/mp4", data: heic))
        XCTAssertEqual(MediaBlobSniffer.resolveVideoMime(contentType: "video/mp4", data: nil), "video/mp4")

        // M4A audio (ftyp M4A )
        let m4a = Data([0x00, 0x00, 0x00, 0x18] + Array("ftypM4A ".utf8) + [0x00, 0x00, 0x00, 0x00] + Array("mp4aM4A ".utf8))
        XCTAssertNil(MediaBlobSniffer.detectVisualMimeType(m4a))
        XCTAssertEqual(MediaBlobSniffer.detectAudioMimeType(m4a), "audio/mp4")
        XCTAssertTrue(MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: "audio/mp4"))

        // WebM EBML with DocType == "webm" (trailing NUL allowed; interior NUL junk rejected)
        let webmDoc = [UInt8]([0x42, 0x82, 0x84]) + Array("webm".utf8)
        let webm = Data([0x1A, 0x45, 0xDF, 0xA3, UInt8(0x80 | webmDoc.count)] + webmDoc + [0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
        XCTAssertEqual(MediaBlobSniffer.detectVisualMimeType(webm), "video/webm")
        XCTAssertEqual(MediaBlobSniffer.detectAudioMimeType(webm), "audio/webm")
        XCTAssertFalse(MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: "video/webm"))
        XCTAssertTrue(MediaBlobSniffer.isWebmMime("video/webm"))

        let webmTrailNul = [UInt8]([0x42, 0x82, 0x86]) + Array("webm".utf8) + [0x00, 0x00]
        let webmTrailData = Data([0x1A, 0x45, 0xDF, 0xA3, UInt8(0x80 | webmTrailNul.count)] + webmTrailNul + [0x00, 0x00])
        XCTAssertEqual(MediaBlobSniffer.detectVisualMimeType(webmTrailData), "video/webm")

        let webmJunk = [UInt8]([0x42, 0x82, 0x89]) + Array("webm".utf8) + [0x00] + Array("junk".utf8)
        let webmJunkData = Data([0x1A, 0x45, 0xDF, 0xA3, UInt8(0x80 | webmJunk.count)] + webmJunk + [0x00, 0x00])
        XCTAssertNil(MediaBlobSniffer.detectVisualMimeType(webmJunkData))
        XCTAssertNil(MediaBlobSniffer.detectAudioMimeType(webmJunkData))
        XCTAssertNil(MediaBlobSniffer.resolveVideoMime(contentType: "video/webm", data: webmJunkData))

        // Non-WebM Matroska rejected
        let mkvDoc = [UInt8]([0x42, 0x82, 0x88]) + Array("matroska".utf8)
        let mkv = Data([0x1A, 0x45, 0xDF, 0xA3, UInt8(0x80 | mkvDoc.count)] + mkvDoc + [0x00, 0x00, 0x00, 0x00])
        XCTAssertNil(MediaBlobSniffer.detectVisualMimeType(mkv))
        XCTAssertNil(MediaBlobSniffer.detectAudioMimeType(mkv))

        // WAV
        let wav = Data(Array("RIFF".utf8) + [0x24, 0x00, 0x00, 0x00] + Array("WAVEfmt ".utf8))
        XCTAssertEqual(MediaBlobSniffer.detectAudioMimeType(wav), "audio/wav")
        XCTAssertTrue(MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: "audio/wav"))

        // ID3v2 + MPEG frame sync accepted; bare ID3 rejected
        let mp3Sync = Data([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xFB, 0x90, 0x64])
        let bareID3 = Data([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
        XCTAssertEqual(MediaBlobSniffer.detectAudioMimeType(mp3Sync), "audio/mpeg")
        XCTAssertNil(MediaBlobSniffer.detectAudioMimeType(bareID3))

        // Ogg Opus accepted (and flagged non-native for iOS AVPlayer fallback)
        var ogg = Data(Array("OggS".utf8) + [0x00, 0x02] + Array(repeating: 0x00, count: 20) + [0x01, 0x08] + Array("OpusHead".utf8))
        XCTAssertEqual(MediaBlobSniffer.detectAudioMimeType(ogg), "audio/ogg")
        XCTAssertFalse(MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: "audio/ogg"))
        ogg[28] = 0x58 // corrupt codec id
        XCTAssertNil(MediaBlobSniffer.detectAudioMimeType(ogg))
    }

    // MARK: - Timestamped Video Frame Pins & Letterbox Geometry

    func testTimestampedVideoPinFormattingAndReindex() {
        XCTAssertEqual(VisualPinHelpers.clampTimestampSec(-2.5), 0)
        XCTAssertEqual(VisualPinHelpers.clampTimestampSec(1.24), 1.2)
        XCTAssertEqual(VisualPinHelpers.formatPinTimestamp(1.2), "t=1.2s")
        XCTAssertEqual(VisualPinHelpers.formatMediaClock(42), "0:42")
        XCTAssertEqual(VisualPinHelpers.formatMediaClock(65.4, showTenths: true), "1:05.4")
        XCTAssertEqual(VisualPinHelpers.formatMediaClock(-1, showTenths: true), "0:00.0")

        let added = VisualPinHelpers.addPin(
            to: [],
            blobHash: validHash,
            xPct: 42,
            yPct: 48,
            note: "Rail edge eases slightly late",
            timestampSec: 1.2,
            id: "vp_1"
        )
        let line = VisualPinHelpers.formatPinLine(added.created, visualTitle: "Scroll transition clip")
        XCTAssertEqual(line, "Pin #1 · t=1.2s: Rail edge eases slightly late (42%, 48% center, Scroll transition clip)")

        let second = VisualPinHelpers.addPin(
            to: added.pins,
            blobHash: validHash,
            xPct: 80,
            yPct: 20,
            note: "Flash frame",
            timestampSec: 2.4,
            id: "vp_2"
        )
        let afterRemove = VisualPinHelpers.removePin(from: second.pins, pinId: "vp_1")
        XCTAssertEqual(afterRemove.count, 1)
        XCTAssertEqual(afterRemove[0].index, 1)
        XCTAssertEqual(afterRemove[0].timestampSec, 2.4)

        // Letterboxed 16:9 video inside 400x400 square container leaves top/bottom 87.5pt bars
        let fitted = VisualPinHelpers.aspectFittedRect(
            imageSize: CGSize(width: 1600, height: 900),
            in: CGSize(width: 400, height: 400)
        )
        XCTAssertEqual(fitted.origin.x, 0, accuracy: 0.1)
        XCTAssertEqual(fitted.width, 400, accuracy: 0.1)
        XCTAssertEqual(fitted.height, 225, accuracy: 0.1)
        XCTAssertEqual(fitted.origin.y, 87.5, accuracy: 0.1)
        XCTAssertFalse(fitted.contains(CGPoint(x: 200, y: 20)))
        XCTAssertTrue(fitted.contains(CGPoint(x: 200, y: 200)))
    }

    // MARK: - Secure Temp File Cache & Single-Active Coordinator

    func testMediaTempFileCacheBoundsAndSanitization() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pf-test-media-\(UUID().uuidString)", isDirectory: true)
        let cache = MediaTempFileCache(directoryURL: dir, maxFiles: 2, maxBytes: 1024 * 1024)
        defer { cache.removeAll() }

        let h1 = "sha256:" + String(repeating: "1", count: 64)
        let h2 = "sha256:" + String(repeating: "2", count: 64)
        let h3 = "sha256:" + String(repeating: "3", count: 64)
        let payload = Data([0x01, 0x02, 0x03])

        XCTAssertNil(cache.fileURL(forHash: "../escape", data: payload, mimeType: "video/mp4"))
        let u1 = cache.fileURL(forHash: h1, data: payload, mimeType: "video/mp4")
        XCTAssertNotNil(u1)
        XCTAssertEqual(u1?.pathExtension, "mp4")
        XCTAssertNotNil(cache.fileURL(forHash: h2, data: payload, mimeType: "audio/wav"))
        XCTAssertNotNil(cache.fileURL(forHash: h3, data: payload, mimeType: "audio/mpeg"))
        XCTAssertLessThanOrEqual(cache.cachedFileCount, 2)

        cache.removeAll()
        XCTAssertEqual(cache.cachedFileCount, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: dir.path))

        // Byte-ceiling enforcement & restart pre-existing file accounting
        let byteDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pf-test-media-bytes-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: byteDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: byteDir) }

        let oldHex = String(repeating: "9", count: 64)
        let oldURL = byteDir.appendingPathComponent("\(oldHex).mp4")
        try Data(repeating: 0xAA, count: 700).write(to: oldURL)

        let restartCache = MediaTempFileCache(directoryURL: byteDir, maxFiles: 10, maxBytes: 1024)
        XCTAssertEqual(restartCache.cachedFileCount, 1)
        XCTAssertEqual(restartCache.cachedTotalBytes, 700)

        // Single payload larger than maxBytes is refused without breaking ceiling
        XCTAssertNil(restartCache.fileURL(forHash: h1, data: Data(repeating: 0xBB, count: 2048), mimeType: "video/mp4"))
        XCTAssertEqual(restartCache.cachedTotalBytes, 700)

        // Adding a 600-byte payload evicts the pre-existing 700-byte file so total stays <= 1024
        XCTAssertNotNil(restartCache.fileURL(forHash: h2, data: Data(repeating: 0xCC, count: 600), mimeType: "audio/wav"))
        XCTAssertEqual(restartCache.cachedFileCount, 1)
        XCTAssertEqual(restartCache.cachedTotalBytes, 600)
        XCTAssertFalse(FileManager.default.fileExists(atPath: oldURL.path))

        // Configured maxBytes below 1,024 must be respected strictly (never silently clamped to 1,024)
        let smallDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pf-test-media-small-\(UUID().uuidString)", isDirectory: true)
        let smallCache = MediaTempFileCache(directoryURL: smallDir, maxFiles: 10, maxBytes: 512)
        defer { smallCache.removeAll() }
        XCTAssertNil(smallCache.fileURL(forHash: h1, data: Data(repeating: 0xDD, count: 768), mimeType: "audio/wav"))
        XCTAssertEqual(smallCache.cachedTotalBytes, 0)
        XCTAssertNotNil(smallCache.fileURL(forHash: h2, data: Data(repeating: 0xEE, count: 400), mimeType: "audio/wav"))
        XCTAssertEqual(smallCache.cachedTotalBytes, 400)
    }

    @MainActor
    func testActiveMediaCoordinatorPausesPreviousAndAll() {
        let coord = ActiveMediaCoordinator()
        let idA = UUID()
        let idB = UUID()
        var pausedA = 0
        var pausedB = 0
        coord.register(id: idA) { pausedA += 1 }
        coord.register(id: idB) { pausedB += 1 }

        coord.claimActive(id: idA, activateAudioSession: true)
        XCTAssertEqual(coord.currentActiveId, idA)
        XCTAssertTrue(coord.isAudioSessionActive)
        coord.claimActive(id: idB, activateAudioSession: false)
        XCTAssertEqual(pausedA, 1)
        XCTAssertEqual(coord.currentActiveId, idB)

        coord.pauseAll()
        XCTAssertEqual(pausedB, 1)
        XCTAssertNil(coord.currentActiveId)
        XCTAssertFalse(coord.isAudioSessionActive)
        coord.unregister(id: idA)
        coord.unregister(id: idB)
    }

    #if canImport(UIKit)
    @MainActor
    func testMotionClipPlayerControllerTeardownAdvancesGeneration() {
        let controller = MotionClipPlayerController()
        let initial = controller.currentGeneration
        controller.teardown()
        XCTAssertGreaterThan(controller.currentGeneration, initial)
    }
    #endif

    func testLongTranscriptThreshold() {
        XCTAssertFalse(AudioClipCardView.isLongTranscript("Short transcript."))
        XCTAssertTrue(AudioClipCardView.isLongTranscript(String(repeating: "a", count: 221)))
        XCTAssertTrue(AudioClipCardView.isLongTranscript("1\n2\n3\n4"))
    }

    #if DEBUG || targetEnvironment(simulator)
    func testSyntheticMediaFixturesAreValid() {
        let wav = StressFixtures.encodeSyntheticWAV(durationSeconds: 1.0, sampleRate: 8000)
        XCTAssertEqual(MediaBlobSniffer.detectAudioMimeType(wav), "audio/wav")

        let mp4 = StressFixtures.encodeSyntheticMP4(width: 160, height: 100, fps: 6, durationSeconds: 1.0)
        XCTAssertNotNil(mp4)
        if let mp4 {
            XCTAssertEqual(MediaBlobSniffer.detectVisualMimeType(mp4), "video/mp4")
        }
    }
    #endif
}
