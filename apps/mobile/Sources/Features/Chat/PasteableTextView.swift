import Foundation
import SwiftUI
import UniformTypeIdentifiers
#if canImport(UIKit)
import UIKit
#endif

/// Normalized image payload produced from pasted clipboard contents.
public struct PastedImagePayload: Equatable, Sendable {
    public let data: Data
    public let mimeType: String
    public let filename: String

    public init(data: Data, mimeType: String, filename: String) {
        self.data = data
        self.mimeType = mimeType
        self.filename = filename
    }
}

/// Pure, unit-testable helpers for detecting and normalizing pasted images.
public enum PasteboardImageExtractor {
    /// PNG payloads larger than this threshold are re-encoded as JPEG (0.88) to keep uploads snappy.
    public static let maxRawPNGBytes: Int = 2_500_000

    /// JPEG quality used when compressing large or raw `UIImage` pasteboard entries.
    public static let jpegCompressionQuality: CGFloat = 0.88

    /// Preferred UTType order for reading image bytes straight from `UIPasteboard.items`.
    public static let preferredImageTypeIdentifiers: [String] = [
        UTType.heic.identifier,
        UTType.png.identifier,
        UTType.jpeg.identifier,
        UTType.gif.identifier,
        UTType.webP.identifier,
        UTType.image.identifier,
    ]

    /// True when the given UTType identifier conforms to `UTType.image`.
    public static func isImageTypeIdentifier(_ identifier: String) -> Bool {
        UTType(identifier)?.conforms(to: .image) == true
    }

    /// True when any pasteboard item metadata indicates pasteable images, text, or URLs.
    public static func hasPasteableContent(
        hasImages: Bool,
        hasStrings: Bool,
        hasURLs: Bool,
        itemTypeIdentifiers: [[String]] = []
    ) -> Bool {
        if hasImages || hasStrings || hasURLs { return true }
        return itemTypeIdentifiers.contains { types in
            types.contains(where: isImageTypeIdentifier)
        }
    }

    /// Maps an image UTType identifier to a MIME type and file extension.
    public static func format(forTypeIdentifier identifier: String) -> (mimeType: String, fileExtension: String) {
        guard let type = UTType(identifier) else {
            return ("image/jpeg", "jpg")
        }
        if type.conforms(to: .png) {
            return ("image/png", "png")
        }
        if type.conforms(to: .heic) {
            return ("image/heic", "heic")
        }
        if type.conforms(to: .gif) {
            return ("image/gif", "gif")
        }
        if type.conforms(to: .webP) {
            return ("image/webp", "webp")
        }
        return ("image/jpeg", "jpg")
    }

    /// Builds a normalized `PastedImagePayload` from raw pasteboard bytes or fallback encoders.
    ///
    /// - Preserves compact HEIC/JPEG/GIF/WebP/PNG bytes directly.
    /// - Compresses oversized PNGs or untyped raw images to JPEG at `jpegCompressionQuality`.
    public static func makePayload(
        rawData: Data?,
        typeIdentifier: String?,
        jpegFallback: (() -> Data?)? = nil,
        pngFallback: (() -> Data?)? = nil,
        index: Int
    ) -> PastedImagePayload? {
        let safeIndex = max(1, index)

        if let rawData, !rawData.isEmpty, let typeIdentifier {
            let (mimeType, ext) = format(forTypeIdentifier: typeIdentifier)
            let isGenericOrLargePNG = (mimeType == "image/png" && rawData.count > maxRawPNGBytes)
                || (UTType(typeIdentifier) == .image)
            if isGenericOrLargePNG, let jpegData = jpegFallback?(), !jpegData.isEmpty {
                return PastedImagePayload(
                    data: jpegData,
                    mimeType: "image/jpeg",
                    filename: "pasted-image-\(safeIndex).jpg"
                )
            }
            return PastedImagePayload(
                data: rawData,
                mimeType: mimeType,
                filename: "pasted-image-\(safeIndex).\(ext)"
            )
        }

        if let pngData = pngFallback?(), !pngData.isEmpty, pngData.count <= maxRawPNGBytes {
            return PastedImagePayload(
                data: pngData,
                mimeType: "image/png",
                filename: "pasted-image-\(safeIndex).png"
            )
        }

        if let jpegData = jpegFallback?(), !jpegData.isEmpty {
            return PastedImagePayload(
                data: jpegData,
                mimeType: "image/jpeg",
                filename: "pasted-image-\(safeIndex).jpg"
            )
        }

        if let pngData = pngFallback?(), !pngData.isEmpty {
            return PastedImagePayload(
                data: pngData,
                mimeType: "image/png",
                filename: "pasted-image-\(safeIndex).png"
            )
        }

        return nil
    }

    #if canImport(UIKit)
    /// Checks metadata on `UIPasteboard` without triggering an unnecessary data read.
    @MainActor
    public static func pasteboardHasImages(_ pasteboard: UIPasteboard = .general) -> Bool {
        if pasteboard.hasImages { return true }
        return pasteboard.contains(pasteboardTypes: [
            UTType.heic.identifier,
            UTType.png.identifier,
            UTType.jpeg.identifier,
            UTType.gif.identifier,
            UTType.webP.identifier,
            UTType.image.identifier,
        ])
    }

    /// Checks whether `UIPasteboard` contains anything pasteable into the chat composer.
    @MainActor
    public static func pasteboardHasSupportedContent(_ pasteboard: UIPasteboard = .general) -> Bool {
        hasPasteableContent(
            hasImages: pasteboardHasImages(pasteboard),
            hasStrings: pasteboard.hasStrings,
            hasURLs: pasteboard.hasURLs
        )
    }

    /// Extracts one or more normalized image payloads from a `UIPasteboard`.
    @MainActor
    public static func extractImages(
        from pasteboard: UIPasteboard = .general,
        startIndex: Int = 1
    ) -> [PastedImagePayload] {
        var results: [PastedImagePayload] = []
        var nextIndex = max(1, startIndex)

        let itemCount = pasteboard.numberOfItems
        if itemCount > 0 {
            for itemIndex in 0..<itemCount {
                let itemSet = IndexSet(integer: itemIndex)
                guard let itemTypes = pasteboard.types(forItemSet: itemSet)?.first else { continue }
                let matchedType = preferredImageTypeIdentifiers.first { candidate in
                    itemTypes.contains(candidate)
                } ?? itemTypes.first(where: isImageTypeIdentifier)

                guard let matchedType else { continue }
                let rawData = pasteboard.data(forPasteboardType: matchedType, inItemSet: itemSet)?.first
                let fallbackImage = rawData.flatMap { UIImage(data: $0) }
                if let payload = makePayload(
                    rawData: rawData,
                    typeIdentifier: matchedType,
                    jpegFallback: { fallbackImage?.jpegData(compressionQuality: jpegCompressionQuality) },
                    pngFallback: { fallbackImage?.pngData() },
                    index: nextIndex
                ) {
                    results.append(payload)
                    nextIndex += 1
                }
            }
        }

        if results.isEmpty {
            let uiImages: [UIImage]
            if let multiple = pasteboard.images, !multiple.isEmpty {
                uiImages = multiple
            } else if let single = pasteboard.image {
                uiImages = [single]
            } else {
                uiImages = []
            }

            for image in uiImages {
                if let payload = makePayload(
                    rawData: nil,
                    typeIdentifier: nil,
                    jpegFallback: { image.jpegData(compressionQuality: jpegCompressionQuality) },
                    pngFallback: { image.pngData() },
                    index: nextIndex
                ) {
                    results.append(payload)
                    nextIndex += 1
                }
            }
        }

        return results
    }
    #endif
}

/// Pure, unit-testable height calculator for multi-line expanding text inputs.
public enum PasteableTextSizing {
    public static let defaultMaxLines: Int = 6

    public struct Result: Equatable, Sendable {
        public let height: CGFloat
        public let shouldScroll: Bool

        public init(height: CGFloat, shouldScroll: Bool) {
            self.height = height
            self.shouldScroll = shouldScroll
        }
    }

    /// Clamps measured text height between 1 line and `maxLines`, enabling internal scrolling once exceeded
    /// with hysteresis so heights hovering near `maxLines` never oscillate `isScrollEnabled`.
    public static func compute(
        fittedHeight: CGFloat,
        lineHeight: CGFloat,
        verticalInset: CGFloat,
        maxLines: Int = defaultMaxLines,
        currentlyScrolling: Bool = false
    ) -> Result {
        let safeMaxLines = max(1, maxLines)
        let safeLineHeight = max(1, lineHeight)
        let minHeight = ceil(safeLineHeight + verticalInset)
        let maxHeight = ceil(safeLineHeight * CGFloat(safeMaxLines) + verticalInset)
        let targetHeight = min(max(ceil(fittedHeight), minHeight), maxHeight)
        let shouldScroll: Bool = currentlyScrolling
            ? (fittedHeight >= maxHeight - 2)
            : (fittedHeight > maxHeight + 1)
        return Result(height: targetHeight, shouldScroll: shouldScroll)
    }
}

/// Isolates high-frequency keystroke edits from SwiftUI view trees.
///
/// `text` is `@ObservationIgnored` so typing characters never invalidates `ComposerView`
/// or `MainChatView`. SwiftUI only observes `hasContent` (empty <-> non-empty transitions)
/// and `syncRevision` (external replacements such as Send clear, DraftInjection, or dictation).
@MainActor
@Observable
public final class ComposerDraftBuffer {
    @ObservationIgnored
    public private(set) var text: String = ""

    /// Flips only when trimmed text transitions between empty and non-empty.
    public private(set) var hasContent: Bool = false

    /// Incremented only on external programmatic replacements (not keystrokes).
    public private(set) var syncRevision: Int = 0

    public init(initialText: String = "") {
        self.text = initialText
        self.hasContent = !initialText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Updates `text` from interactive typing without triggering SwiftUI observation
    /// unless `hasContent` flips.
    public func updateText(_ newValue: String) {
        guard text != newValue else { return }
        text = newValue
        let nextHasContent = !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasContent != nextHasContent {
            hasContent = nextHasContent
        }
    }

    /// Replaces `text` programmatically and bumps `syncRevision` so the underlying
    /// `UITextView` syncs the new value cleanly.
    public func replaceTextExternally(_ newValue: String) {
        text = newValue
        let nextHasContent = !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasContent != nextHasContent {
            hasContent = nextHasContent
        }
        syncRevision &+= 1
    }

    /// Returns the current draft text and clears the buffer for submission.
    public func takeText() -> String {
        let current = text
        replaceTextExternally("")
        return current
    }
}

#if canImport(UIKit)
/// Native `UITextView` wrapper that supports pasting images (HEIC/PNG/JPEG/GIF/WebP) directly
/// from the iOS clipboard alongside smooth dynamic multi-line growth.
@MainActor
public struct PasteableTextView: UIViewRepresentable {
    var draftBuffer: ComposerDraftBuffer
    var placeholder: String
    var textColor: UIColor
    var placeholderColor: UIColor
    var tintColor: UIColor
    var font: UIFont
    var maxLines: Int
    var isFocused: Binding<Bool>?
    var onPasteImages: ([PastedImagePayload]) -> Void

    public init(
        draftBuffer: ComposerDraftBuffer,
        placeholder: String,
        textColor: UIColor,
        placeholderColor: UIColor,
        tintColor: UIColor,
        font: UIFont = .preferredFont(forTextStyle: .subheadline),
        maxLines: Int = PasteableTextSizing.defaultMaxLines,
        isFocused: Binding<Bool>? = nil,
        onPasteImages: @escaping ([PastedImagePayload]) -> Void
    ) {
        self.draftBuffer = draftBuffer
        self.placeholder = placeholder
        self.textColor = textColor
        self.placeholderColor = placeholderColor
        self.tintColor = tintColor
        self.font = font
        self.maxLines = max(1, maxLines)
        self.isFocused = isFocused
        self.onPasteImages = onPasteImages
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeUIView(context: Context) -> ImagePasteUITextView {
        let view = ImagePasteUITextView()
        view.delegate = context.coordinator
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 8, left: 0, bottom: 6, right: 0)
        view.textContainer.lineFragmentPadding = 0
        view.textContainer.widthTracksTextView = true
        view.contentInsetAdjustmentBehavior = .never
        view.font = font
        view.textColor = textColor
        view.tintColor = tintColor
        view.adjustsFontForContentSizeCategory = true
        view.autocorrectionType = .yes
        view.spellCheckingType = .yes
        view.autocapitalizationType = .sentences
        view.keyboardDismissMode = .interactive
        view.returnKeyType = .default
        view.isScrollEnabled = false
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultHigh, for: .vertical)

        view.placeholderText = placeholder
        view.placeholderColor = placeholderColor
        view.text = draftBuffer.text
        context.coordinator.lastSyncRevision = draftBuffer.syncRevision
        view.updatePlaceholderVisibility()
        view.onPasteImages = { images in
            context.coordinator.parent.onPasteImages(images)
        }
        view.onWidthChanged = { [weak coordinator = context.coordinator, weak view] width in
            guard let view else { return }
            coordinator?.recalculateHeight(for: view, availableWidth: width)
        }
        return view
    }

    public func updateUIView(_ uiView: ImagePasteUITextView, context: Context) {
        context.coordinator.parent = self
        var needsMeasure = false
        let targetRevision = draftBuffer.syncRevision
        if context.coordinator.lastSyncRevision != targetRevision {
            context.coordinator.lastSyncRevision = targetRevision
            let externalText = draftBuffer.text
            if uiView.text != externalText {
                uiView.text = externalText
                needsMeasure = true
            }
        }
        if uiView.font != font {
            uiView.font = font
            needsMeasure = true
        }
        if uiView.textColor != textColor {
            uiView.textColor = textColor
        }
        if uiView.tintColor != tintColor {
            uiView.tintColor = tintColor
        }
        if uiView.placeholderText != placeholder {
            uiView.placeholderText = placeholder
        }
        if uiView.placeholderColor != placeholderColor {
            uiView.placeholderColor = placeholderColor
        }
        uiView.updatePlaceholderVisibility()
        uiView.onPasteImages = { images in
            context.coordinator.parent.onPasteImages(images)
        }
        uiView.onWidthChanged = { [weak coordinator = context.coordinator, weak uiView] width in
            guard let uiView else { return }
            coordinator?.recalculateHeight(for: uiView, availableWidth: width)
        }
        if needsMeasure {
            context.coordinator.recalculateHeight(for: uiView, availableWidth: uiView.bounds.width)
        }

        if let isFocused {
            let wantFocus = isFocused.wrappedValue
            if wantFocus && !uiView.isFirstResponder {
                DispatchQueue.main.async {
                    if isFocused.wrappedValue && uiView.window != nil && !uiView.isFirstResponder {
                        uiView.becomeFirstResponder()
                    }
                }
            } else if !wantFocus && uiView.isFirstResponder {
                DispatchQueue.main.async {
                    if !isFocused.wrappedValue && uiView.isFirstResponder {
                        uiView.resignFirstResponder()
                    }
                }
            }
        }
    }

    public func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: ImagePasteUITextView,
        context: Context
    ) -> CGSize? {
        let proposedWidth = proposal.width ?? uiView.bounds.width
        guard proposedWidth > 0 else { return nil }
        let result = context.coordinator.measure(textView: uiView, width: proposedWidth)
        context.coordinator.recordAppliedLayout(result)
        // Never mutate isScrollEnabled, contentOffset, or SwiftUI @State inside sizeThatFits;
        // defer scrolling-mode transitions cleanly to after layout completes, and cancel any
        // stale queued transition if the latest measurement matches UIKit's current state.
        context.coordinator.syncScrollMode(for: uiView, shouldScroll: result.shouldScroll)
        return CGSize(width: proposedWidth, height: result.height)
    }

    @MainActor
    public final class Coordinator: NSObject, UITextViewDelegate {
        private struct MeasureKey: Equatable {
            let text: String
            let quantizedWidth: Int
            let fontPointSize: Int
            let maxLines: Int
            let currentlyScrolling: Bool
        }

        var parent: PasteableTextView
        var lastSyncRevision: Int = 0
        private var lastMeasureKey: MeasureKey?
        private var lastMeasureResult: PasteableTextSizing.Result?
        private var lastAppliedHeight: CGFloat?
        private var lastAppliedShouldScroll: Bool?
        private var pendingScrollSyncTask: Task<Void, Never>?
        private var pendingScrollSyncTarget: Bool?

        /// Counters and state inspected by regression tests to verify zero per-keystroke invalidations.
        var measureCallCount: Int = 0
        var measureCacheHitCount: Int = 0
        var intrinsicInvalidationCount: Int = 0
        var scrollModeSyncCount: Int = 0
        var hasPendingScrollModeSync: Bool { pendingScrollSyncTask != nil }

        init(parent: PasteableTextView) {
            self.parent = parent
        }

        func recordAppliedLayout(_ result: PasteableTextSizing.Result) {
            lastAppliedHeight = result.height
            lastAppliedShouldScroll = result.shouldScroll
        }

        func cancelPendingScrollModeSync() {
            pendingScrollSyncTask?.cancel()
            pendingScrollSyncTask = nil
            pendingScrollSyncTarget = nil
        }

        func syncScrollMode(for textView: UITextView, shouldScroll: Bool) {
            if textView.isScrollEnabled == shouldScroll {
                cancelPendingScrollModeSync()
                return
            }
            if pendingScrollSyncTask != nil, pendingScrollSyncTarget == shouldScroll {
                return
            }
            scheduleScrollModeSync(for: textView, shouldScroll: shouldScroll)
        }

        func scheduleScrollModeSync(for textView: UITextView, shouldScroll: Bool) {
            cancelPendingScrollModeSync()
            pendingScrollSyncTarget = shouldScroll
            pendingScrollSyncTask = Task { @MainActor [weak self, weak textView] in
                await Task.yield()
                guard !Task.isCancelled,
                      let self,
                      let textView,
                      self.pendingScrollSyncTarget == shouldScroll else {
                    return
                }
                self.pendingScrollSyncTask = nil
                self.pendingScrollSyncTarget = nil
                self.applyScrollModeIfNeeded(for: textView, shouldScroll: shouldScroll)
            }
        }

        func applyScrollModeIfNeeded(for textView: UITextView, shouldScroll: Bool) {
            cancelPendingScrollModeSync()
            guard textView.isScrollEnabled != shouldScroll else { return }
            scrollModeSyncCount += 1
            textView.isScrollEnabled = shouldScroll
            if !shouldScroll {
                textView.contentOffset = .zero
            }
        }

        func measure(textView: UITextView, width: CGFloat) -> PasteableTextSizing.Result {
            let safeWidth = max(1, width)
            let activeFont = textView.font ?? parent.font
            let currentText = textView.text ?? ""
            let currentlyScrolling = lastAppliedShouldScroll ?? textView.isScrollEnabled
            let key = MeasureKey(
                text: currentText,
                quantizedWidth: Int((safeWidth * 2).rounded()),
                fontPointSize: Int((activeFont.pointSize * 10).rounded()),
                maxLines: parent.maxLines,
                currentlyScrolling: currentlyScrolling
            )
            if lastMeasureKey == key, let cached = lastMeasureResult {
                measureCacheHitCount += 1
                return cached
            }

            measureCallCount += 1
            let lineHeight = activeFont.lineHeight
            let verticalInset = textView.textContainerInset.top + textView.textContainerInset.bottom

            let size = textView.sizeThatFits(CGSize(width: safeWidth, height: .greatestFiniteMagnitude))
            var fitted = size.height

            // Trailing newlines sometimes aren't counted by TextKit until another glyph arrives;
            // ensure Return immediately expands the input by a line.
            if currentText.hasSuffix("\n") {
                let extraLineFloor = ceil(lineHeight * CGFloat(currentText.split(separator: "\n", omittingEmptySubsequences: false).count) + verticalInset)
                fitted = max(fitted, extraLineFloor)
            }

            let result = PasteableTextSizing.compute(
                fittedHeight: fitted,
                lineHeight: lineHeight,
                verticalInset: verticalInset,
                maxLines: parent.maxLines,
                currentlyScrolling: currentlyScrolling
            )
            lastMeasureKey = key
            lastMeasureResult = result
            return result
        }

        func recalculateHeight(for textView: UITextView, availableWidth: CGFloat? = nil) {
            let width = availableWidth ?? textView.bounds.width
            guard width > 0 else { return }
            let result = measure(textView: textView, width: width)
            applyScrollModeIfNeeded(for: textView, shouldScroll: result.shouldScroll)
            let heightChanged = lastAppliedHeight.map { abs($0 - result.height) > 0.5 } ?? true
            let scrollChanged = lastAppliedShouldScroll != result.shouldScroll
            guard heightChanged || scrollChanged else {
                // Keep the parent transcript layout completely untouched while typing on the same line.
                return
            }
            recordAppliedLayout(result)
            intrinsicInvalidationCount += 1
            textView.invalidateIntrinsicContentSize()
        }

        public func textViewDidChange(_ textView: UITextView) {
            let updated = textView.text ?? ""
            parent.draftBuffer.updateText(updated)
            (textView as? ImagePasteUITextView)?.updatePlaceholderVisibility()
            recalculateHeight(for: textView)
        }

        public func textViewDidBeginEditing(_ textView: UITextView) {
            if let binding = parent.isFocused, !binding.wrappedValue {
                binding.wrappedValue = true
            }
        }

        public func textViewDidEndEditing(_ textView: UITextView) {
            if let binding = parent.isFocused, binding.wrappedValue {
                binding.wrappedValue = false
            }
        }
    }
}

/// Custom `UITextView` subclass enabling clipboard image paste with haptic feedback.
@MainActor
public final class ImagePasteUITextView: UITextView {
    var onPasteImages: (([PastedImagePayload]) -> Void)?
    var onWidthChanged: ((CGFloat) -> Void)?
    private let placeholderLabel = UILabel()
    private var lastMeasuredWidth: CGFloat = 0
    private var pendingWidthTask: Task<Void, Never>?

    var placeholderText: String = "" {
        didSet {
            placeholderLabel.text = placeholderText
            updatePlaceholderVisibility()
        }
    }

    var placeholderColor: UIColor = .placeholderText {
        didSet {
            placeholderLabel.textColor = placeholderColor
        }
    }

    override public var font: UIFont? {
        didSet {
            placeholderLabel.font = font
        }
    }

    override public var text: String! {
        didSet {
            updatePlaceholderVisibility()
        }
    }

    override public init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        configurePlaceholder()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override public func layoutSubviews() {
        super.layoutSubviews()
        layoutPlaceholder()
        let width = bounds.width
        if width > 0 && abs(width - lastMeasuredWidth) > 0.5 {
            lastMeasuredWidth = width
            pendingWidthTask?.cancel()
            pendingWidthTask = Task { @MainActor [weak self] in
                await Task.yield()
                guard !Task.isCancelled, let self, self.bounds.width > 0 else { return }
                self.pendingWidthTask = nil
                self.onWidthChanged?(self.bounds.width)
            }
        }
    }

    private func configurePlaceholder() {
        placeholderLabel.numberOfLines = 1
        placeholderLabel.lineBreakMode = .byTruncatingTail
        placeholderLabel.isUserInteractionEnabled = false
        placeholderLabel.adjustsFontForContentSizeCategory = true
        placeholderLabel.font = font
        placeholderLabel.textColor = placeholderColor
        addSubview(placeholderLabel)
        layoutPlaceholder()
    }

    private func layoutPlaceholder() {
        let inset = textContainerInset
        let pad = textContainer.lineFragmentPadding
        let x = inset.left + pad
        let y = inset.top
        let maxWidth = max(0, bounds.width - x - inset.right - pad)
        let lineHeight = ceil((font ?? .preferredFont(forTextStyle: .subheadline)).lineHeight)
        placeholderLabel.frame = CGRect(x: x, y: y, width: maxWidth, height: lineHeight)
    }

    func updatePlaceholderVisibility() {
        placeholderLabel.isHidden = !(text ?? "").isEmpty
    }

    override public func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(UIResponderStandardEditActions.paste(_:)) {
            if PasteboardImageExtractor.pasteboardHasSupportedContent(.general) {
                return true
            }
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override public func paste(_ sender: Any?) {
        let images = PasteboardImageExtractor.extractImages(from: .general)
        if !images.isEmpty {
            PitchforkHaptics.light()
            onPasteImages?(images)
            return
        }
        super.paste(sender)
    }
}
#endif
