import Observation
import SwiftUI
import XCTest
#if canImport(UIKit)
import UIKit
#endif
@testable import PitchforkMobile

final class ComposerTypingPerfTests: XCTestCase {

    // MARK: - Composer Draft Isolation

    private final class AtomicCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var _value = 0

        func increment() {
            lock.lock()
            _value += 1
            lock.unlock()
        }

        var value: Int {
            lock.lock()
            defer { lock.unlock() }
            return _value
        }
    }

    @MainActor
    func testComposerDraftBufferDoesNotNotifyObserversOnPerKeystrokeEdits() {
        let buffer = ComposerDraftBuffer()

        // First transition (empty -> non-empty) flips hasContent once.
        let hasContentNotifications = AtomicCounter()
        withObservationTracking {
            _ = buffer.hasContent
        } onChange: {
            hasContentNotifications.increment()
        }
        buffer.updateText("H")
        XCTAssertTrue(buffer.hasContent)
        XCTAssertEqual(hasContentNotifications.value, 1, "Empty -> non-empty must notify once so Send enables")
        XCTAssertEqual(buffer.syncRevision, 0, "Typing must never bump syncRevision")

        // Subsequent 50 keystrokes must fire zero observation notifications for hasContent or syncRevision.
        let typingNotifications = AtomicCounter()
        var typed = "H"
        for ch in "ello world, typing a long message into Pitchfork!" {
            typed.append(ch)
            withObservationTracking {
                _ = buffer.hasContent
                _ = buffer.syncRevision
            } onChange: {
                typingNotifications.increment()
            }
            buffer.updateText(typed)
        }
        XCTAssertEqual(typingNotifications.value, 0, "Typing characters after the first must fire zero SwiftUI invalidations")
        XCTAssertEqual(buffer.text, typed)
        XCTAssertEqual(buffer.syncRevision, 0)

        // takeText clears text, flips hasContent back to false, and bumps syncRevision once.
        let taken = buffer.takeText()
        XCTAssertEqual(taken, typed)
        XCTAssertEqual(buffer.text, "")
        XCTAssertFalse(buffer.hasContent)
        XCTAssertEqual(buffer.syncRevision, 1)

        // External replacement (e.g. DraftInjection / dictation) updates text and bumps syncRevision.
        buffer.replaceTextExternally("Follow up question")
        XCTAssertEqual(buffer.text, "Follow up question")
        XCTAssertTrue(buffer.hasContent)
        XCTAssertEqual(buffer.syncRevision, 2)
    }

    #if canImport(UIKit)
    @MainActor
    func testPasteableTextViewDoesNotInvalidateIntrinsicSizeOnSameLineTyping() {
        let buffer = ComposerDraftBuffer()
        let representable = PasteableTextView(
            draftBuffer: buffer,
            placeholder: "Message Main…",
            textColor: .white,
            placeholderColor: .lightGray,
            tintColor: .systemBlue,
            font: UIFont.systemFont(ofSize: 15),
            maxLines: 6,
            onPasteImages: { _ in }
        )
        let coordinator = representable.makeCoordinator()
        let textView = ImagePasteUITextView(frame: CGRect(x: 0, y: 0, width: 320, height: 34))
        textView.delegate = coordinator
        textView.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 6, right: 0)
        textView.textContainer.lineFragmentPadding = 0
        textView.font = representable.font

        // Seed initial single-line layout just like SwiftUI's first sizeThatFits pass.
        let initial = coordinator.measure(textView: textView, width: 320)
        coordinator.recordAppliedLayout(initial)
        let baselineInvalidations = coordinator.intrinsicInvalidationCount

        // Simulate typing 25 characters on the same line.
        var typed = ""
        for ch in "hello world test typing!!" {
            typed.append(ch)
            textView.text = typed
            coordinator.textViewDidChange(textView)
        }

        XCTAssertEqual(buffer.text, typed)
        XCTAssertEqual(
            coordinator.intrinsicInvalidationCount,
            baselineInvalidations,
            "Same-line keystrokes must never invalidate intrinsic content size or trigger transcript reflow"
        )

        // Repeated measure at same text & width hits cache cleanly.
        let measuresBefore = coordinator.measureCallCount
        let hitsBefore = coordinator.measureCacheHitCount
        let repeated = coordinator.measure(textView: textView, width: 320)
        XCTAssertEqual(repeated, initial)
        XCTAssertEqual(coordinator.measureCallCount, measuresBefore)
        XCTAssertEqual(coordinator.measureCacheHitCount, hitsBefore + 1)

        // Inserting a newline grows height and triggers exactly one invalidation.
        textView.text = typed + "\nsecond line"
        coordinator.textViewDidChange(textView)
        XCTAssertEqual(
            coordinator.intrinsicInvalidationCount,
            baselineInvalidations + 1,
            "Wrapping to a new line must invalidate height once"
        )
        let twoLine = coordinator.measure(textView: textView, width: 320)
        XCTAssertGreaterThan(twoLine.height, initial.height)
    }

    @MainActor
    func testPasteableTextSizingHysteresisPreventsScrollModeOscillation() {
        let lineHeight: CGFloat = 18
        let inset: CGFloat = 14
        let maxLines = 6
        let maxHeight = ceil(lineHeight * CGFloat(maxLines) + inset) // 122

        // Slightly below maxHeight + 1 stays non-scrolling.
        let nonScrolling = PasteableTextSizing.compute(
            fittedHeight: maxHeight + 0.5,
            lineHeight: lineHeight,
            verticalInset: inset,
            maxLines: maxLines,
            currentlyScrolling: false
        )
        XCTAssertEqual(nonScrolling.height, maxHeight)
        XCTAssertFalse(nonScrolling.shouldScroll)

        // Crossing maxHeight + 1 enters scrolling.
        let entered = PasteableTextSizing.compute(
            fittedHeight: maxHeight + 1.5,
            lineHeight: lineHeight,
            verticalInset: inset,
            maxLines: maxLines,
            currentlyScrolling: false
        )
        XCTAssertEqual(entered.height, maxHeight)
        XCTAssertTrue(entered.shouldScroll)

        // While already scrolling, small dips within hysteresis band (maxHeight - 2 .. maxHeight + 1) stay scrolling.
        let held = PasteableTextSizing.compute(
            fittedHeight: maxHeight - 1.5,
            lineHeight: lineHeight,
            verticalInset: inset,
            maxLines: maxLines,
            currentlyScrolling: true
        )
        XCTAssertTrue(held.shouldScroll, "Hysteresis must prevent rapid isScrollEnabled oscillation near maxLines")

        // Dropping clearly below maxHeight - 2 exits scrolling cleanly.
        let exited = PasteableTextSizing.compute(
            fittedHeight: maxHeight - 3.0,
            lineHeight: lineHeight,
            verticalInset: inset,
            maxLines: maxLines,
            currentlyScrolling: true
        )
        XCTAssertFalse(exited.shouldScroll)
    }

    @MainActor
    func testPasteableTextViewSizeThatFitsDoesNotMutateScrollModeSynchronously() async {
        let buffer = ComposerDraftBuffer(initialText: Array(repeating: "Line of text", count: 12).joined(separator: "\n"))
        let representable = PasteableTextView(
            draftBuffer: buffer,
            placeholder: "Message Main…",
            textColor: .white,
            placeholderColor: .lightGray,
            tintColor: .systemBlue,
            font: UIFont.systemFont(ofSize: 15),
            maxLines: 6,
            onPasteImages: { _ in }
        )
        let coordinator = representable.makeCoordinator()
        let textView = ImagePasteUITextView(frame: CGRect(x: 0, y: 0, width: 320, height: 34))
        textView.delegate = coordinator
        textView.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 6, right: 0)
        textView.textContainer.lineFragmentPadding = 0
        textView.font = representable.font
        textView.text = buffer.text
        textView.isScrollEnabled = false
        textView.contentOffset = CGPoint(x: 0, y: 12)

        let result = coordinator.measure(textView: textView, width: 320)
        XCTAssertTrue(result.shouldScroll, "12-line input must exceed 6-line cap")
        // Exercise the exact deferred synchronization path used by sizeThatFits.
        coordinator.recordAppliedLayout(result)
        coordinator.syncScrollMode(for: textView, shouldScroll: result.shouldScroll)
        XCTAssertFalse(textView.isScrollEnabled, "sizeThatFits path must not flip isScrollEnabled synchronously mid-layout")
        XCTAssertEqual(textView.contentOffset, CGPoint(x: 0, y: 12))
        XCTAssertTrue(coordinator.hasPendingScrollModeSync, "Mismatched scroll mode must schedule a deferred sync task")

        // Let the real deferred MainActor task execute cleanly outside layout.
        for _ in 0..<20 where coordinator.hasPendingScrollModeSync {
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertTrue(textView.isScrollEnabled)
        XCTAssertEqual(coordinator.scrollModeSyncCount, 1)
        XCTAssertFalse(coordinator.hasPendingScrollModeSync)
    }

    @MainActor
    func testPasteableTextViewCancelsStaleDeferredScrollModeTaskWhenMeasurementMatchesState() async {
        let buffer = ComposerDraftBuffer(initialText: "Single line")
        let representable = PasteableTextView(
            draftBuffer: buffer,
            placeholder: "Message Main…",
            textColor: .white,
            placeholderColor: .lightGray,
            tintColor: .systemBlue,
            font: UIFont.systemFont(ofSize: 15),
            maxLines: 6,
            onPasteImages: { _ in }
        )
        let coordinator = representable.makeCoordinator()
        let textView = ImagePasteUITextView(frame: CGRect(x: 0, y: 0, width: 320, height: 34))
        textView.delegate = coordinator
        textView.font = representable.font
        textView.isScrollEnabled = false

        // Queue a deferred transition to scrolling mode...
        coordinator.syncScrollMode(for: textView, shouldScroll: true)
        XCTAssertTrue(coordinator.hasPendingScrollModeSync)
        XCTAssertFalse(textView.isScrollEnabled)

        // ...then a subsequent measurement agrees with UIKit's current non-scrolling state.
        coordinator.syncScrollMode(for: textView, shouldScroll: false)
        XCTAssertFalse(coordinator.hasPendingScrollModeSync, "Matching measurement must cancel stale deferred scroll-mode task")

        // Wait past a full MainActor turn to confirm the cancelled task never fires.
        try? await Task.sleep(for: .milliseconds(25))
        XCTAssertFalse(textView.isScrollEnabled)
        XCTAssertEqual(coordinator.scrollModeSyncCount, 0)
    }

    @MainActor
    func testMainScrollMetricsSuppressesIncomingEntryAutoScrollWhileInlineInputFocused() {
        // Suppressed during initial load arrival when inline reply field owns focus.
        XCTAssertFalse(
            MainScrollMetrics.shouldAutoScrollForIncomingEntries(
                isTranscriptVisible: true,
                hasTopicFilter: false,
                oldCount: 0,
                newCount: 3,
                hasJumpTarget: false,
                isPinnedToBottom: true,
                hasActiveTextInput: true
            )
        )
        // Suppressed for subsequent incoming messages while pinned at bottom if inline field is focused.
        XCTAssertFalse(
            MainScrollMetrics.shouldAutoScrollForIncomingEntries(
                isTranscriptVisible: true,
                hasTopicFilter: false,
                oldCount: 10,
                newCount: 11,
                hasJumpTarget: false,
                isPinnedToBottom: true,
                hasActiveTextInput: true
            )
        )
        // Allowed normally when no inline input owns focus.
        XCTAssertTrue(
            MainScrollMetrics.shouldAutoScrollForIncomingEntries(
                isTranscriptVisible: true,
                hasTopicFilter: false,
                oldCount: 10,
                newCount: 11,
                hasJumpTarget: false,
                isPinnedToBottom: true,
                hasActiveTextInput: false
            )
        )
        // Still respects topic filter and visibility guards.
        XCTAssertFalse(
            MainScrollMetrics.shouldAutoScrollForIncomingEntries(
                isTranscriptVisible: true,
                hasTopicFilter: true,
                oldCount: 10,
                newCount: 11,
                hasJumpTarget: false,
                isPinnedToBottom: true,
                hasActiveTextInput: false
            )
        )
        XCTAssertFalse(
            MainScrollMetrics.shouldAutoScrollForIncomingEntries(
                isTranscriptVisible: false,
                hasTopicFilter: false,
                oldCount: 10,
                newCount: 11,
                hasJumpTarget: false,
                isPinnedToBottom: true,
                hasActiveTextInput: false
            )
        )
    }

    @MainActor
    func testMainScrollMetricsDoesNotReanchorWhileTextInputInsideScrollViewIsActive() {
        let before = MainScrollSnapshot(
            nearBottom: true,
            contentOffsetY: 400,
            contentHeight: 900,
            topInset: 0,
            bottomInset: 0,
            containerWidth: 380,
            containerHeight: 500
        )
        // Simulate UIKit scrolling a focused reply TextField inside ScrollView upward while keyboard settles.
        let after = MainScrollSnapshot(
            nearBottom: false,
            contentOffsetY: 220,
            contentHeight: 900,
            topInset: 0,
            bottomInset: 260,
            containerWidth: 380,
            containerHeight: 500
        )

        let blocked = MainScrollMetrics.evaluateChange(
            previous: before,
            current: after,
            isPinnedToBottom: true,
            isUserScrolling: false,
            isProgrammaticScrolling: false,
            hasActiveTextInput: true
        )
        XCTAssertFalse(blocked.shouldReanchorToBottom, "Must never fight focused text input inside ScrollView")
        XCTAssertTrue(blocked.nextPinnedToBottom, "Must preserve pinned state until user manually scrolls away")

        let allowed = MainScrollMetrics.evaluateChange(
            previous: before,
            current: after,
            isPinnedToBottom: true,
            isUserScrolling: false,
            isProgrammaticScrolling: false,
            hasActiveTextInput: false
        )
        XCTAssertTrue(allowed.shouldReanchorToBottom)
    }

    @MainActor
    func testMainScrollViewHandleDetectsActiveTextInputDescendant() {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 600))
        let scrollView = UIScrollView(frame: window.bounds)
        let field = UITextField(frame: CGRect(x: 20, y: 100, width: 200, height: 40))
        scrollView.addSubview(field)
        window.addSubview(scrollView)
        window.makeKeyAndVisible()
        defer {
            field.resignFirstResponder()
            window.isHidden = true
        }

        let handle = MainScrollViewHandle()
        handle.scrollView = scrollView
        XCTAssertFalse(handle.hasActiveTextInputDescendant())

        XCTAssertTrue(field.becomeFirstResponder())
        XCTAssertTrue(handle.hasActiveTextInputDescendant())

        field.resignFirstResponder()
        XCTAssertFalse(handle.hasActiveTextInputDescendant())
    }

    // MARK: - SelectableTextView sizeThatFits Caching

    @MainActor
    func testSelectableTextViewSizeThatFitsCachesRepeatedPassesAndInvalidatesOnChanges() {
        let prose = "Pitchfork Mobile renders long markdown replies with native UITextView selection. Repeated layout passes during typing or scrolling must hit the coordinator size cache instead of invoking TextKit 2."
        let initial = SelectableTextView(
            text: prose,
            font: UIFont.systemFont(ofSize: 15),
            textColor: UIColor(PitchforkPalette.dark.ink),
            wrapsLines: true,
            fillsProposedWidth: true,
            contentKey: "dark|150|msg-perf-1"
        )
        let coordinator = initial.makeCoordinator()
        let view = PitchforkSelectableUITextView()
        view.delegate = coordinator
        initial.applyConfiguration(to: view, coordinator: coordinator)

        let first = initial.measureSize(for: view, proposedWidth: 320, coordinator: coordinator)
        XCTAssertEqual(coordinator.measurementCallCount, 1)
        XCTAssertEqual(coordinator.sizeCacheHitCount, 0)

        let start = CFAbsoluteTimeGetCurrent()
        for _ in 0..<100 {
            let repeated = initial.measureSize(for: view, proposedWidth: 320, coordinator: coordinator)
            XCTAssertEqual(repeated, first)
        }
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - start) * 1000.0
        XCTAssertEqual(coordinator.measurementCallCount, 1, "100 repeated sizeThatFits passes must only measure once")
        XCTAssertEqual(coordinator.sizeCacheHitCount, 100)
        XCTAssertLessThan(elapsedMs, 50, "100 cached sizeThatFits passes should complete well under 50ms (took \(elapsedMs)ms)")

        // Changing width invalidates and re-measures cleanly.
        let narrow = initial.measureSize(for: view, proposedWidth: 160, coordinator: coordinator)
        XCTAssertEqual(coordinator.measurementCallCount, 2)
        XCTAssertGreaterThan(narrow.height, first.height)

        // Returning to 320 still hits cache (bounded LRU holds up to 8 widths).
        let backTo320 = initial.measureSize(for: view, proposedWidth: 320, coordinator: coordinator)
        XCTAssertEqual(backTo320, first)
        XCTAssertEqual(coordinator.measurementCallCount, 2)

        // Changing content invalidates the coordinator size cache.
        let updated = SelectableTextView(
            text: "Short",
            font: UIFont.systemFont(ofSize: 15),
            textColor: UIColor(PitchforkPalette.dark.ink),
            wrapsLines: true,
            fillsProposedWidth: true,
            contentKey: "dark|150|msg-perf-2"
        )
        coordinator.parent = updated
        updated.applyConfiguration(to: view, coordinator: coordinator)
        let shortSize = updated.measureSize(for: view, proposedWidth: 320, coordinator: coordinator)
        XCTAssertEqual(coordinator.measurementCallCount, 3)
        XCTAssertLessThan(shortSize.height, first.height)

        // Changing font size invalidates via contentKey and re-measures taller.
        let largerFont = SelectableTextView(
            text: "Short",
            font: UIFont.systemFont(ofSize: 28),
            textColor: UIColor(PitchforkPalette.dark.ink),
            wrapsLines: true,
            fillsProposedWidth: true,
            contentKey: "dark|280|msg-perf-2"
        )
        coordinator.parent = largerFont
        largerFont.applyConfiguration(to: view, coordinator: coordinator)
        let tallSize = largerFont.measureSize(for: view, proposedWidth: 320, coordinator: coordinator)
        XCTAssertEqual(coordinator.measurementCallCount, 4)
        XCTAssertGreaterThan(tallSize.height, shortSize.height)

        // Changing dark -> light palette updates contentKey and text color cleanly.
        let light = SelectableTextView(
            text: "Short",
            font: UIFont.systemFont(ofSize: 28),
            textColor: UIColor(PitchforkPalette.light.ink),
            wrapsLines: true,
            fillsProposedWidth: true,
            contentKey: "light|280|msg-perf-2"
        )
        coordinator.parent = light
        light.applyConfiguration(to: view, coordinator: coordinator)
        _ = light.measureSize(for: view, proposedWidth: 320, coordinator: coordinator)
        XCTAssertEqual(coordinator.measurementCallCount, 5)
        let fg = view.attributedText?.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        fg?.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertLessThan(r, 0.3, "Palette switch dark -> light must update ink color")
    }

    @MainActor
    func testSelectableTextViewWithNilContentKeyStillCachesAndInvalidates() {
        let firstView = SelectableTextView(
            text: "Uncached key fallback still caches layout.",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            contentKey: nil
        )
        let coordinator = firstView.makeCoordinator()
        let uiView = PitchforkSelectableUITextView()
        uiView.delegate = coordinator
        firstView.applyConfiguration(to: uiView, coordinator: coordinator)

        let s1 = firstView.measureSize(for: uiView, proposedWidth: 260, coordinator: coordinator)
        let s2 = firstView.measureSize(for: uiView, proposedWidth: 260, coordinator: coordinator)
        XCTAssertEqual(s1, s2)
        XCTAssertEqual(coordinator.measurementCallCount, 1)
        XCTAssertEqual(coordinator.sizeCacheHitCount, 1)

        // Mutating attributedText without a contentKey bumps contentGeneration and re-measures.
        let longerView = SelectableTextView(
            text: "Uncached key fallback still caches layout across a much longer multi-line paragraph that wraps.",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            contentKey: nil
        )
        coordinator.parent = longerView
        longerView.applyConfiguration(to: uiView, coordinator: coordinator)
        let s3 = longerView.measureSize(for: uiView, proposedWidth: 260, coordinator: coordinator)
        XCTAssertEqual(coordinator.measurementCallCount, 2)
        XCTAssertGreaterThan(s3.height, s1.height)
    }

    // MARK: - SelectableAttributedTextBuilder Memoization

    @MainActor
    func testSelectableAttributedTextBuilderCaches100PassesAndInvalidatesCleanly() {
        SelectableAttributedTextBuilder.clearCache()
        SelectableAttributedTextBuilder.resetCacheStats()

        let mdCache = MarkdownRenderCache(countLimit: 16)
        let markdown = "# Heading\n\nBody with **bold**, `code`, and [link](https://example.com)."
        let blocks = mdCache.blocks(for: markdown, fontSize: 15, paletteSignature: "dark", entities: .empty)
        let darkStyle = SelectableTextStyle.from(palette: .dark, basePointSize: 15)

        let flowKey = "dark|150||flow|\(blocks.map { "\(MarkdownTextView.blockCacheTag(for: $0)):\($0.text)" }.joined(separator: "\u{1E}"))"
        let first = SelectableAttributedTextBuilder.cachedFlowAttributedString(
            cacheKey: flowKey,
            blocks: blocks,
            style: darkStyle
        )
        XCTAssertEqual(SelectableAttributedTextBuilder.cacheMissCount, 1)
        XCTAssertEqual(SelectableAttributedTextBuilder.cacheHitCount, 0)

        let start = CFAbsoluteTimeGetCurrent()
        for _ in 0..<100 {
            let cached = SelectableAttributedTextBuilder.cachedFlowAttributedString(
                cacheKey: flowKey,
                blocks: blocks,
                style: darkStyle
            )
            XCTAssertTrue(cached === first, "Cache hit must return the identical NSAttributedString instance")
        }
        let elapsedMs = (CFAbsoluteTimeGetCurrent() - start) * 1000.0
        XCTAssertEqual(SelectableAttributedTextBuilder.cacheMissCount, 1)
        XCTAssertEqual(SelectableAttributedTextBuilder.cacheHitCount, 100)
        XCTAssertLessThan(elapsedMs, 50, "100 cached NSAttributedString lookups should finish well under 50ms")

        // Different palette invalidates cleanly.
        let lightStyle = SelectableTextStyle.from(palette: .light, basePointSize: 15)
        let lightKey = flowKey.replacingOccurrences(of: "dark|", with: "light|")
        let lightAttr = SelectableAttributedTextBuilder.cachedFlowAttributedString(
            cacheKey: lightKey,
            blocks: blocks,
            style: lightStyle
        )
        XCTAssertFalse(lightAttr === first)
        XCTAssertEqual(SelectableAttributedTextBuilder.cacheMissCount, 2)

        // Block-kind discriminator separates "# Title" from plain paragraph "Title".
        let headingBlocks = mdCache.blocks(for: "# Title", fontSize: 15, paletteSignature: "dark", entities: .empty)
        let paraBlocks = mdCache.blocks(for: "Title", fontSize: 15, paletteSignature: "dark", entities: .empty)
        let hTag = headingBlocks.map { MarkdownTextView.blockCacheTag(for: $0) }.joined()
        let pTag = paraBlocks.map { MarkdownTextView.blockCacheTag(for: $0) }.joined()
        XCTAssertNotEqual(hTag, pTag, "Heading and paragraph with identical text must produce distinct cache keys")

        // Diff cache hits cleanly.
        let diffLines = MarkdownDiffLine.parseAll("+let a = 1\n-let b = 2")
        let diff1 = SelectableAttributedTextBuilder.cachedDiff(cacheKey: "dark|120|diff|1", lines: diffLines, pointSize: 12, palette: .dark)
        let diff2 = SelectableAttributedTextBuilder.cachedDiff(cacheKey: "dark|120|diff|1", lines: diffLines, pointSize: 12, palette: .dark)
        XCTAssertTrue(diff1.attributed === diff2.attributed)
        XCTAssertEqual(diff1.lineBackgrounds.count, diff2.lineBackgrounds.count)

        // Code cache hits cleanly.
        let code1 = SelectableAttributedTextBuilder.cachedCodeAttributedString(
            cacheKey: "dark|120|code|swift|let x = 1",
            raw: "let x = 1",
            highlighted: nil,
            pointSize: 12,
            palette: .dark
        )
        let code2 = SelectableAttributedTextBuilder.cachedCodeAttributedString(
            cacheKey: "dark|120|code|swift|let x = 1",
            raw: "let x = 1",
            highlighted: nil,
            pointSize: 12,
            palette: .dark
        )
        XCTAssertTrue(code1 === code2)
    }
    #endif
}
