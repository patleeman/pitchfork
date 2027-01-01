import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Attachment Rules & Layout Helpers

public struct AttachmentItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(index)-\(hash)" }
    public let index: Int
    public let hash: String

    public init(index: Int, hash: String) {
        self.index = index
        self.hash = hash
    }
}

public enum AttachmentBubbleRules: Sendable {
    /// Returns `true` when the text bubble should render below any attachment strip.
    /// Image-only messages (empty/whitespace text with non-empty attachments) hide the blank bubble.
    public static func shouldShowTextBubble(text: String, attachmentBlobs: [String]) -> Bool {
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasText { return true }
        return normalizedHashes(attachmentBlobs).isEmpty
    }

    public static func normalizedHashes(_ hashes: [String]) -> [String] {
        hashes
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    public static func items(from hashes: [String]) -> [AttachmentItem] {
        normalizedHashes(hashes).enumerated().map { AttachmentItem(index: $0.offset, hash: $0.element) }
    }

    public static func shortLabel(for hash: String) -> String {
        let stripped: String
        if hash.hasPrefix("sha256:") {
            stripped = String(hash.dropFirst("sha256:".count))
        } else if hash.hasPrefix("local:") {
            stripped = String(hash.dropFirst("local:".count))
        } else if hash.hasPrefix("demo:") {
            stripped = String(hash.dropFirst("demo:".count))
        } else {
            stripped = hash
        }
        return stripped.count > 14 ? "\(stripped.prefix(12))…" : stripped
    }

    public static func maxSingleImageSize(largeLayout: Bool) -> CGSize {
        largeLayout
            ? CGSize(width: 320, height: 260)
            : CGSize(width: 240, height: 220)
    }

    public static func loadingSinglePlaceholderSize(largeLayout: Bool) -> CGSize {
        largeLayout
            ? CGSize(width: 240, height: 158)
            : CGSize(width: 196, height: 132)
    }

    /// Computes an aspect-preserving thumbnail size fitted inside `maxSize`.
    /// Never distorts aspect ratio and keeps small assets readable/tappable.
    public static func fittedSingleImageSize(
        pixelSize: CGSize,
        maxSize: CGSize,
        minEdge: CGFloat = 72
    ) -> CGSize {
        guard pixelSize.width > 0, pixelSize.height > 0,
              maxSize.width > 0, maxSize.height > 0 else {
            return CGSize(
                width: min(maxSize.width, max(minEdge, 160)),
                height: min(maxSize.height, max(minEdge, 120))
            )
        }
        let widthRatio = maxSize.width / pixelSize.width
        let heightRatio = maxSize.height / pixelSize.height
        var scale = min(widthRatio, heightRatio)
        // Only downscale or gently lift tiny images so icons stay tappable without blowing up.
        if scale > 1.0 {
            let minScaleForTap = min(minEdge / min(pixelSize.width, pixelSize.height), min(widthRatio, heightRatio))
            scale = max(1.0, min(scale, minScaleForTap))
        }
        return CGSize(
            width: min(maxSize.width, max(1, (pixelSize.width * scale).rounded())),
            height: min(maxSize.height, max(1, (pixelSize.height * scale).rounded()))
        )
    }

    public static func gridTileSize(itemCount: Int, largeLayout: Bool) -> CGSize {
        if itemCount == 3 {
            return largeLayout
                ? CGSize(width: 102, height: 102)
                : CGSize(width: 76, height: 76)
        }
        return largeLayout
            ? CGSize(width: 154, height: 118)
            : CGSize(width: 116, height: 96)
    }

    /// Groups items into explicit horizontal rows so right-aligned stacks stay flush with the bubble edge.
    public static func tileRows(for items: [AttachmentItem]) -> [[AttachmentItem]] {
        guard !items.isEmpty else { return [] }
        if items.count <= 3 {
            return [items]
        }
        var rows: [[AttachmentItem]] = []
        rows.reserveCapacity((items.count + 1) / 2)
        var idx = 0
        while idx < items.count {
            let end = min(idx + 2, items.count)
            rows.append(Array(items[idx..<end]))
            idx = end
        }
        return rows
    }

    /// Clamps pan offset inside the visible viewport bounds for an aspect-fitted image at `scale`.
    public static func clampedPanOffset(
        _ proposed: CGSize,
        imageSize: CGSize,
        containerSize: CGSize,
        scale: CGFloat
    ) -> CGSize {
        guard scale > 1.0,
              containerSize.width > 0, containerSize.height > 0,
              imageSize.width > 0, imageSize.height > 0 else {
            return .zero
        }
        let fitScale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let fitW = imageSize.width * fitScale
        let fitH = imageSize.height * fitScale
        let maxX = max(0, (fitW * scale - containerSize.width) / 2)
        let maxY = max(0, (fitH * scale - containerSize.height) / 2)
        return CGSize(
            width: min(maxX, max(-maxX, proposed.width)),
            height: min(maxY, max(-maxY, proposed.height))
        )
    }

    /// Returns `true` when an unzoomed drag is predominantly downward vertical motion.
    public static func isVerticalDismissDrag(translation: CGSize, scale: CGFloat) -> Bool {
        guard scale <= 1.0 else { return false }
        return translation.height > 0 && abs(translation.height) > abs(translation.width) * 1.5
    }

    /// Returns `true` when releasing an unzoomed vertical drag should dismiss the lightbox.
    public static func shouldDismissFromVerticalDrag(
        translation: CGSize,
        scale: CGFloat,
        threshold: CGFloat = 80
    ) -> Bool {
        guard scale <= 1.0 else { return false }
        return translation.height > threshold && abs(translation.height) > abs(translation.width) * 1.5
    }
}

// MARK: - Bounded Decoded Image Cache

#if canImport(UIKit)
@MainActor
public final class AttachmentImageCache {
    public static let shared = AttachmentImageCache()

    public static let defaultCountLimit = 64
    public static let defaultTotalCostLimit = 48 * 1024 * 1024

    private let cache: NSCache<NSString, UIImage>
    public private(set) var generation: UInt64 = 0

    public init(
        countLimit: Int = AttachmentImageCache.defaultCountLimit,
        totalCostLimit: Int = AttachmentImageCache.defaultTotalCostLimit
    ) {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = countLimit
        cache.totalCostLimit = totalCostLimit
        self.cache = cache
    }

    public var countLimit: Int { cache.countLimit }
    public var totalCostLimit: Int { cache.totalCostLimit }

    public func image(forKey key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    public func setImage(_ image: UIImage, forKey key: String) {
        let cost = Self.estimatedByteCost(for: image)
        cache.setObject(image, forKey: key as NSString, cost: cost)
    }

    @discardableResult
    public func decodeAndCache(data: Data, forKey key: String, expectedGeneration: UInt64? = nil) -> UIImage? {
        if let expectedGeneration, generation != expectedGeneration {
            return nil
        }
        if let existing = image(forKey: key) {
            return existing
        }
        guard let decoded = UIImage(data: data) else {
            return nil
        }
        if let expectedGeneration, generation != expectedGeneration {
            return nil
        }
        setImage(decoded, forKey: key)
        return decoded
    }

    public func removeObject(forKey key: String) {
        cache.removeObject(forKey: key as NSString)
    }

    public func removeAll() {
        generation &+= 1
        cache.removeAllObjects()
    }

    public static func estimatedByteCost(for image: UIImage) -> Int {
        if let cgImage = image.cgImage {
            return max(1, cgImage.bytesPerRow * cgImage.height)
        }
        let pixelsW = max(1, Int((image.size.width * image.scale).rounded()))
        let pixelsH = max(1, Int((image.size.height * image.scale).rounded()))
        return max(1, pixelsW * pixelsH * 4)
    }
}
#endif

// MARK: - Reusable Attachment Strip

struct AttachmentStripView: View {
    let hashes: [String]
    var alignment: HorizontalAlignment = .trailing
    var largeLayout: Bool = false

    @Environment(PitchforkStore.self) private var store
    @State private var selectedIndex: Int?

    private var items: [AttachmentItem] {
        AttachmentBubbleRules.items(from: hashes)
    }

    var body: some View {
        let currentItems = items
        if !currentItems.isEmpty {
            let rows = AttachmentBubbleRules.tileRows(for: currentItems)
            let isSingle = currentItems.count == 1
            let tileSize = AttachmentBubbleRules.gridTileSize(itemCount: currentItems.count, largeLayout: largeLayout)

            VStack(alignment: alignment, spacing: 6) {
                ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                    HStack(spacing: 6) {
                        ForEach(row) { item in
                            AttachmentThumbnailTile(
                                item: item,
                                totalCount: currentItems.count,
                                isSingle: isSingle,
                                largeLayout: largeLayout,
                                gridTileSize: tileSize,
                                onTap: {
                                    selectedIndex = item.index
                                }
                            )
                        }
                    }
                }
            }
            #if canImport(UIKit)
            .fullScreenCover(item: Binding(
                get: { selectedIndex.map { LightboxSelection(index: $0) } },
                set: { selectedIndex = $0?.index }
            )) { selection in
                AttachmentLightboxView(
                    items: currentItems,
                    initialIndex: selection.index,
                    store: store
                )
            }
            .onAppear {
                if DuoLaunchFlags.qaOpenLightbox, selectedIndex == nil {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) {
                        if selectedIndex == nil {
                            selectedIndex = 0
                        }
                    }
                }
            }
            #endif
        }
    }
}

private struct LightboxSelection: Identifiable {
    let index: Int
    var id: Int { index }
}

private struct AttachmentThumbnailTile: View {
    let item: AttachmentItem
    let totalCount: Int
    let isSingle: Bool
    let largeLayout: Bool
    let gridTileSize: CGSize
    let onTap: () -> Void

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    #if canImport(UIKit)
    @State private var loadedImage: UIImage?
    #endif
    @State private var loadState: LoadState = .loading
    @State private var pulseOpacity: Double = 0.62

    private enum LoadState: Equatable {
        case loading
        case loaded
        case failed
    }

    private var resolvedImage: UIImage? {
        #if canImport(UIKit)
        if let loadedImage { return loadedImage }
        if let cached = AttachmentImageCache.shared.image(forKey: item.hash) {
            return cached
        }
        if let rawData = store.blobCache[item.hash],
           let decoded = AttachmentImageCache.shared.decodeAndCache(data: rawData, forKey: item.hash) {
            return decoded
        }
        return nil
        #else
        return nil
        #endif
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
        Group {
            #if canImport(UIKit)
            if let uiImage = resolvedImage {
                let displaySize: CGSize = isSingle
                    ? AttachmentBubbleRules.fittedSingleImageSize(
                        pixelSize: uiImage.size,
                        maxSize: AttachmentBubbleRules.maxSingleImageSize(largeLayout: largeLayout)
                    )
                    : gridTileSize
                Button {
                    PitchforkHaptics.light()
                    onTap()
                } label: {
                    Image(uiImage: uiImage)
                        .resizable()
                        .modifier(AttachmentImageFitModifier(isSingle: isSingle))
                        .frame(width: displaySize.width, height: displaySize.height)
                        .background(palette.surface)
                        .clipShape(shape)
                        .overlay(shape.strokeBorder(palette.userBubbleBorder, lineWidth: 1))
                        .contentShape(shape)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Image attachment \(item.index + 1) of \(totalCount)")
                .accessibilityHint("Double tap to view full screen")
            } else if loadState == .failed {
                failureTile(shape: shape)
            } else {
                loadingTile(shape: shape)
            }
            #else
            failureTile(shape: shape)
            #endif
        }
        .task(id: item.hash) {
            await loadIfNeeded()
        }
    }

    private func loadingTile(shape: RoundedRectangle) -> some View {
        let size = isSingle
            ? AttachmentBubbleRules.loadingSinglePlaceholderSize(largeLayout: largeLayout)
            : gridTileSize
        return shape
            .fill(palette.surface.opacity(reduceMotion ? 0.8 : pulseOpacity))
            .frame(width: size.width, height: size.height)
            .overlay(shape.strokeBorder(palette.userBubbleBorder, lineWidth: 1))
            .overlay {
                Image(systemName: "photo")
                    .font(.system(size: isSingle ? 18 : 14, weight: .regular))
                    .foregroundStyle(palette.inkMuted.opacity(0.45))
            }
            .onAppear {
                guard !reduceMotion else { return }
                withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) {
                    pulseOpacity = 0.95
                }
            }
            .accessibilityLabel("Loading attachment \(AttachmentBubbleRules.shortLabel(for: item.hash))")
    }

    private func failureTile(shape: RoundedRectangle) -> some View {
        let label = AttachmentBubbleRules.shortLabel(for: item.hash)
        return HStack(spacing: 6) {
            Image(systemName: "photo")
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.inkMuted)
            Text(label)
                .font(.caption2.monospaced())
                .foregroundStyle(palette.inkMuted)
                .lineLimit(1)
        }
        .padding(.horizontal, 10)
        .frame(height: 36)
        .background(palette.surface, in: shape)
        .overlay(shape.strokeBorder(palette.userBubbleBorder, lineWidth: 1))
        .accessibilityLabel("Attachment unavailable \(label)")
    }

    private func loadIfNeeded() async {
        #if canImport(UIKit)
        if let existing = resolvedImage {
            loadedImage = existing
            loadState = .loaded
            return
        }
        loadState = .loading
        let startGeneration = AttachmentImageCache.shared.generation
        guard let data = await store.fetchBlobData(hash: item.hash) else {
            guard !Task.isCancelled, AttachmentImageCache.shared.generation == startGeneration else { return }
            loadState = .failed
            return
        }
        guard !Task.isCancelled, AttachmentImageCache.shared.generation == startGeneration else { return }
        guard let decoded = AttachmentImageCache.shared.decodeAndCache(
            data: data,
            forKey: item.hash,
            expectedGeneration: startGeneration
        ) else {
            loadState = .failed
            return
        }
        loadedImage = decoded
        loadState = .loaded
        #else
        loadState = .failed
        #endif
    }
}

private struct AttachmentImageFitModifier: ViewModifier {
    let isSingle: Bool

    @ViewBuilder
    func body(content: Content) -> some View {
        if isSingle {
            content.scaledToFit()
        } else {
            content.scaledToFill()
        }
    }
}

// MARK: - Full-Screen Lightbox Viewer

#if canImport(UIKit)
private struct AttachmentLightboxView: View {
    let items: [AttachmentItem]
    let initialIndex: Int
    let store: PitchforkStore

    @Environment(\.dismiss) private var dismiss
    @State private var currentIndex: Int
    @State private var scrollTargetIndex: Int?
    @State private var dragDismissOffset: CGFloat = 0
    @State private var isZoomed = false

    init(items: [AttachmentItem], initialIndex: Int, store: PitchforkStore) {
        self.items = items
        self.initialIndex = initialIndex
        self.store = store
        let clamped = min(max(0, initialIndex), max(0, items.count - 1))
        self._currentIndex = State(initialValue: clamped)
        self._scrollTargetIndex = State(initialValue: clamped)
    }

    private var backdropOpacity: Double {
        let progress = min(1, abs(dragDismissOffset) / 260)
        return max(0.25, 0.96 - (0.65 * progress))
    }

    var body: some View {
        ZStack {
            Color.black
                .opacity(backdropOpacity)
                .ignoresSafeArea()

            if items.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 0) {
                        ForEach(items) { item in
                            AttachmentZoomPane(
                                hash: item.hash,
                                index: item.index,
                                totalCount: items.count,
                                store: store,
                                isZoomed: item.index == currentIndex ? $isZoomed : .constant(false),
                                onDragDismissChanged: { offset in
                                    dragDismissOffset = offset
                                },
                                onDismiss: { dismiss() }
                            )
                            .containerRelativeFrame(.horizontal)
                            .id(item.index)
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.paging)
                .scrollPosition(id: $scrollTargetIndex)
                .scrollDisabled(isZoomed)
                .onChange(of: scrollTargetIndex) { _, newValue in
                    if let newValue, newValue != currentIndex {
                        currentIndex = newValue
                        isZoomed = false
                        dragDismissOffset = 0
                    }
                }
            } else if let only = items.first {
                AttachmentZoomPane(
                    hash: only.hash,
                    index: 0,
                    totalCount: 1,
                    store: store,
                    isZoomed: $isZoomed,
                    onDragDismissChanged: { offset in
                        dragDismissOffset = offset
                    },
                    onDismiss: { dismiss() }
                )
            }

            VStack {
                HStack(spacing: 12) {
                    if items.count > 1 {
                        Text("\(currentIndex + 1) / \(items.count)")
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .foregroundStyle(.white.opacity(0.92))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(.black.opacity(0.55), in: Capsule())
                            .overlay(Capsule().strokeBorder(.white.opacity(0.18), lineWidth: 0.75))
                    }

                    Spacer()

                    Button {
                        PitchforkHaptics.light()
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 36, height: 36)
                            .background(.black.opacity(0.6), in: Circle())
                            .overlay(Circle().strokeBorder(.white.opacity(0.22), lineWidth: 1))
                            .frame(width: 44, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Close image preview")
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                Spacer()
            }
        }
        .statusBarHidden(false)
    }
}

private struct AttachmentZoomPane: View {
    let hash: String
    let index: Int
    let totalCount: Int
    let store: PitchforkStore
    @Binding var isZoomed: Bool
    let onDragDismissChanged: (CGFloat) -> Void
    let onDismiss: () -> Void

    @State private var image: UIImage?
    @State private var failed = false
    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero

    private var accessibilityImageLabel: String {
        totalCount > 1 ? "Attached image \(index + 1) of \(totalCount)" : "Attached image"
    }

    var body: some View {
        GeometryReader { proxy in
            let containerSize = proxy.size
            ZStack {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .scaleEffect(scale)
                        .offset(offset)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                        .accessibilityLabel(accessibilityImageLabel)
                        .onTapGesture(count: 2) {
                            withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                                if scale > 1.05 {
                                    resetZoom()
                                } else {
                                    scale = 2.5
                                    lastScale = 2.5
                                    offset = .zero
                                    lastOffset = .zero
                                    isZoomed = true
                                }
                            }
                        }
                        .gesture(
                            MagnifyGesture()
                                .onChanged { value in
                                    let next = min(5.0, max(1.0, lastScale * value.magnification))
                                    scale = next
                                    let clamped = AttachmentBubbleRules.clampedPanOffset(
                                        offset,
                                        imageSize: image.size,
                                        containerSize: containerSize,
                                        scale: next
                                    )
                                    offset = clamped
                                    isZoomed = next > 1.0
                                }
                                .onEnded { _ in
                                    withAnimation(.spring(duration: 0.24, bounce: 0.06)) {
                                        if scale <= 1.02 {
                                            resetZoom()
                                        } else {
                                            lastScale = scale
                                            let clamped = AttachmentBubbleRules.clampedPanOffset(
                                                offset,
                                                imageSize: image.size,
                                                containerSize: containerSize,
                                                scale: scale
                                            )
                                            offset = clamped
                                            lastOffset = clamped
                                            isZoomed = true
                                        }
                                    }
                                }
                        )
                        .gesture(
                            DragGesture(minimumDistance: 12)
                                .onChanged { value in
                                    if scale > 1.0 {
                                        let proposed = CGSize(
                                            width: lastOffset.width + value.translation.width,
                                            height: lastOffset.height + value.translation.height
                                        )
                                        offset = AttachmentBubbleRules.clampedPanOffset(
                                            proposed,
                                            imageSize: image.size,
                                            containerSize: containerSize,
                                            scale: scale
                                        )
                                    } else if AttachmentBubbleRules.isVerticalDismissDrag(
                                        translation: value.translation,
                                        scale: scale
                                    ) {
                                        offset = CGSize(width: 0, height: value.translation.height)
                                        onDragDismissChanged(value.translation.height)
                                    }
                                }
                                .onEnded { value in
                                    if scale > 1.0 {
                                        lastOffset = AttachmentBubbleRules.clampedPanOffset(
                                            offset,
                                            imageSize: image.size,
                                            containerSize: containerSize,
                                            scale: scale
                                        )
                                        offset = lastOffset
                                    } else if AttachmentBubbleRules.shouldDismissFromVerticalDrag(
                                        translation: value.translation,
                                        scale: scale
                                    ) {
                                        onDragDismissChanged(value.translation.height)
                                        onDismiss()
                                    } else {
                                        withAnimation(.spring(duration: 0.25, bounce: 0.1)) {
                                            offset = .zero
                                            lastOffset = .zero
                                            onDragDismissChanged(0)
                                        }
                                    }
                                },
                            including: scale > 1.0 ? .all : .gesture
                        )
                        .padding(.horizontal, 12)
                        .padding(.vertical, 64)
                } else if failed {
                    VStack(spacing: 10) {
                        Image(systemName: "photo")
                            .font(.title)
                            .foregroundStyle(.white.opacity(0.6))
                        Text("Unable to load image")
                            .font(.subheadline)
                            .foregroundStyle(.white.opacity(0.75))
                    }
                } else {
                    ProgressView()
                        .tint(.white)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .task(id: hash) {
            let startGeneration = AttachmentImageCache.shared.generation
            if let cached = AttachmentImageCache.shared.image(forKey: hash) {
                image = cached
                return
            }
            if let raw = store.blobCache[hash],
               let decoded = AttachmentImageCache.shared.decodeAndCache(
                   data: raw,
                   forKey: hash,
                   expectedGeneration: startGeneration
               ) {
                image = decoded
                return
            }
            guard let raw = await store.fetchBlobData(hash: hash) else {
                guard !Task.isCancelled, AttachmentImageCache.shared.generation == startGeneration else { return }
                failed = true
                return
            }
            guard !Task.isCancelled, AttachmentImageCache.shared.generation == startGeneration else { return }
            if let decoded = AttachmentImageCache.shared.decodeAndCache(
                data: raw,
                forKey: hash,
                expectedGeneration: startGeneration
            ) {
                image = decoded
            } else {
                failed = true
            }
        }
    }

    private func resetZoom() {
        scale = 1.0
        lastScale = 1.0
        offset = .zero
        lastOffset = .zero
        isZoomed = false
        onDragDismissChanged(0)
    }
}
#endif
