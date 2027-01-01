import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Pure Pixel-Pin Model & Coordinate Math (Desktop Parity)

public struct VisualPin: Identifiable, Sendable, Equatable {
    public let id: String
    public let index: Int
    public let blobHash: String
    /// Horizontal offset as a percentage in `[0, 100]`, rounded to 1 decimal place.
    public let xPct: Double
    /// Vertical offset as a percentage in `[0, 100]`, rounded to 1 decimal place.
    public let yPct: Double
    public var note: String
    /// Optional label for galleries (e.g. "Folded Dark") or comparison side ("Before", "After").
    public let viewLabel: String?
    /// Optional frame timestamp in seconds (`>= 0`, rounded to 1 decimal place) for motion clips.
    public let timestampSec: Double?

    public init(
        id: String = VisualPin.makeId(),
        index: Int,
        blobHash: String,
        xPct: Double,
        yPct: Double,
        note: String = "",
        viewLabel: String? = nil,
        timestampSec: Double? = nil
    ) {
        self.id = id
        self.index = index
        self.blobHash = blobHash
        self.xPct = VisualPinHelpers.clampPct(xPct)
        self.yPct = VisualPinHelpers.clampPct(yPct)
        self.note = note
        let cleanLabel = viewLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.viewLabel = (cleanLabel?.isEmpty == false) ? cleanLabel : nil
        self.timestampSec = timestampSec.map(VisualPinHelpers.clampTimestampSec)
    }

    public static func makeId() -> String {
        "vp_\(UUID().uuidString.prefix(10).lowercased())"
    }
}

public enum VisualPinHelpers: Sendable {
    public static func clampPct(_ value: Double) -> Double {
        guard value.isFinite else { return 0 }
        let clamped = min(100, max(0, value))
        return (clamped * 10).rounded() / 10
    }

    public static func clampTimestampSec(_ value: Double) -> Double {
        guard value.isFinite, value >= 0 else { return 0 }
        let bounded = min(value, AudioDirective.maxDurationSeconds)
        return (bounded * 10).rounded() / 10
    }

    /// Formats a video frame timestamp concisely for pin pills (e.g. `t=1.4s`).
    public static func formatPinTimestamp(_ seconds: Double) -> String {
        let t = clampTimestampSec(seconds)
        return String(format: "t=%.1fs", t)
    }

    /// Formats elapsed or total media duration as tabular `m:ss` (or `m:ss.d` when requested).
    /// Clamps absurdly large values safely before `Int` conversion so overflow traps are impossible.
    public static func formatMediaClock(_ seconds: Double, showTenths: Bool = false) -> String {
        guard seconds.isFinite, seconds >= 0 else {
            return showTenths ? "0:00.0" : "0:00"
        }
        let maxDisplaySeconds: Double = 864_000
        let bounded = min(seconds, maxDisplaySeconds)
        let rounded = showTenths ? (bounded * 10).rounded() / 10 : floor(bounded)
        let whole = Int(floor(rounded))
        let mins = whole / 60
        let secs = whole % 60
        if !showTenths {
            return String(format: "%d:%02d", mins, secs)
        }
        let tenths = Int(floor((rounded - floor(rounded)) * 10 + 1e-6))
        return String(format: "%d:%02d.%d", mins, secs, min(9, max(0, tenths)))
    }

    public static func describeRegion(xPct: Double, yPct: Double) -> String {
        let x = clampPct(xPct)
        let y = clampPct(yPct)
        let v: String = y < 33.4 ? "top" : (y > 66.6 ? "bottom" : "middle")
        let h: String = x < 33.4 ? "left" : (x > 66.6 ? "right" : "center")
        if v == "middle" && h == "center" { return "center" }
        return "\(v)-\(h)"
    }

    public static func addPin(
        to pins: [VisualPin],
        blobHash: String,
        xPct: Double,
        yPct: Double,
        note: String = "",
        viewLabel: String? = nil,
        timestampSec: Double? = nil,
        id: String = VisualPin.makeId()
    ) -> (pins: [VisualPin], created: VisualPin) {
        let created = VisualPin(
            id: id,
            index: pins.count + 1,
            blobHash: blobHash,
            xPct: xPct,
            yPct: yPct,
            note: note,
            viewLabel: viewLabel,
            timestampSec: timestampSec
        )
        return (pins + [created], created)
    }

    public static func updateNote(in pins: [VisualPin], pinId: String, note: String) -> [VisualPin] {
        pins.map { pin in
            guard pin.id == pinId else { return pin }
            var copy = pin
            copy.note = note
            return copy
        }
    }

    public static func removePin(from pins: [VisualPin], pinId: String) -> [VisualPin] {
        pins.filter { $0.id != pinId }.enumerated().map { idx, pin in
            VisualPin(
                id: pin.id,
                index: idx + 1,
                blobHash: pin.blobHash,
                xPct: pin.xPct,
                yPct: pin.yPct,
                note: pin.note,
                viewLabel: pin.viewLabel,
                timestampSec: pin.timestampSec
            )
        }
    }

    /// Formats a single pixel pin identically to Desktop's `formatVisualPinLine`.
    public static func formatPinLine(_ pin: VisualPin, visualTitle: String?) -> String {
        let viewPart = pin.viewLabel.map { " · \($0)" } ?? ""
        let timePart = pin.timestampSec.map { " · \(formatPinTimestamp($0))" } ?? ""
        let x = Int(clampPct(pin.xPct).rounded())
        let y = Int(clampPct(pin.yPct).rounded())
        let region = describeRegion(xPct: pin.xPct, yPct: pin.yPct)
        let compactNote = pin.note
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let noteText = compactNote.isEmpty ? "Review this spot" : compactNote
        let cleanTitle = visualTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let titlePart = cleanTitle.isEmpty ? "" : ", \(cleanTitle)"
        return "Pin #\(pin.index)\(viewPart)\(timePart): \(noteText) (\(x)%, \(y)% \(region)\(titlePart))"
    }

    /// Converts placed pins into ordered `ComposerPillData` quote pills matching Desktop.
    public static func buildComposerPills(
        from pins: [VisualPin],
        visualTitle: String?,
        entryId: String?,
        seq: Int?
    ) -> [ComposerPillData] {
        guard !pins.isEmpty else { return [] }
        let fallbackId: String = {
            let hash = pins[0].blobHash
            let stripped = hash.hasPrefix("sha256:") ? String(hash.dropFirst(7)) : hash
            return "visual:\(stripped.prefix(8))"
        }()
        let cleanEntry = entryId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedEntryId = cleanEntry.isEmpty ? fallbackId : cleanEntry
        return pins.map { pin in
            ComposerPillData(
                kind: .quote,
                entryId: resolvedEntryId,
                seq: seq,
                snippet: formatPinLine(pin, visualTitle: visualTitle)
            )
        }
    }

    /// Pure guard ensuring pins can only be dropped onto loaded, non-failed media.
    public static func canDropPin(
        blobHash: String,
        isMediaLoaded: Bool,
        failedHashes: Set<String>
    ) -> Bool {
        !blobHash.isEmpty && isMediaLoaded && !failedHashes.contains(blobHash)
    }

    /// Computes the exact aspect-fitted image rectangle inside `containerSize`
    /// so tap-to-pin coordinates map cleanly to real image pixels (never letterbox bars).
    public static func aspectFittedRect(imageSize: CGSize, in containerSize: CGSize) -> CGRect {
        guard imageSize.width > 0, imageSize.height > 0,
              containerSize.width > 0, containerSize.height > 0 else {
            return CGRect(origin: .zero, size: containerSize)
        }
        let scale = min(containerSize.width / imageSize.width, containerSize.height / imageSize.height)
        let width = imageSize.width * scale
        let height = imageSize.height * scale
        let originX = (containerSize.width - width) / 2
        let originY = (containerSize.height - height) / 2
        return CGRect(x: originX, y: originY, width: width, height: height)
    }
}

// MARK: - Single Root Lightbox Presentation Request

public final class VisualInspectRequest: Identifiable, @unchecked Sendable {
    public let id = UUID()
    public let directive: VisualDirective
    public let initialGalleryIndex: Int
    public let sourceEntryId: String?
    public let sourceSeq: Int?

    public init(
        directive: VisualDirective,
        initialGalleryIndex: Int = 0,
        sourceEntryId: String? = nil,
        sourceSeq: Int? = nil
    ) {
        self.directive = directive
        self.initialGalleryIndex = initialGalleryIndex
        self.sourceEntryId = sourceEntryId
        self.sourceSeq = sourceSeq
    }
}

// MARK: - Native SwiftUI ::visual{...} Proof Card

struct VisualProofCardView: View {
    let directive: VisualDirective
    var sourceEntryId: String? = nil
    var sourceSeq: Int? = nil

    @Environment(PitchforkStore.self) private var store: PitchforkStore?
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var galleryIndex: Int = 0
    @State private var didAutoOpenQA = false
    @State private var imageRevision: Int = 0
    @State private var failedHashes: Set<String> = []
    @State private var loadingHashes: Set<String> = []
    @State private var videoMimeByHash: [String: String] = [:]

    private var hasInlineVideo: Bool {
        directive.mediaBlobHashes.contains { videoMimeByHash[$0] != nil }
    }

    private var iconName: String {
        switch directive.mode {
        case .compare: return "rectangle.split.2x1"
        case .gallery: return "square.grid.2x2"
        case .single: return hasInlineVideo ? "film" : "photo"
        }
    }

    private var maxInlineHeight: CGFloat {
        posture.splitsWorkbench ? 320 : 250
    }

    private var cardShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerRow
            Divider().overlay(palette.elevatedCardBorder)
            inlineBody
            if let caption = directive.caption, !caption.isEmpty {
                Divider().overlay(palette.elevatedCardBorder)
                Text(caption)
                    .font(.caption)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
            }
        }
        .background(palette.elevatedCardFill, in: cardShape)
        .clipShape(cardShape)
        .overlay(cardShape.strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("visual-proof-card-\(directive.mode.rawValue)")
        .task(id: directive.cacheSignature) {
            await loadAllBlobs()
        }
        .onAppear {
            #if DEBUG || targetEnvironment(simulator)
            if !didAutoOpenQA,
               let store,
               store.inspectedVisual == nil {
                if DuoLaunchFlags.qaOpenVideoLightbox,
                   directive.mode == .single,
                   let hash = directive.blob,
                   videoMimeByHash[hash] != nil || MediaBlobSniffer.isVideoMime(store.blobMimeCache[hash]) {
                    didAutoOpenQA = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(800))
                        if store.inspectedVisual == nil {
                            openLightbox(galleryIndex: 0)
                        }
                    }
                } else if DuoLaunchFlags.qaOpenVisualLightbox,
                          directive.mode == .compare {
                    didAutoOpenQA = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(750))
                        if store.inspectedVisual == nil {
                            openLightbox(galleryIndex: 0)
                        }
                    }
                }
            }
            #endif
        }
    }

    private func openLightbox(galleryIndex index: Int) {
        guard let store else { return }
        ActiveMediaCoordinator.shared.pauseAll()
        store.inspectedVisual = VisualInspectRequest(
            directive: directive,
            initialGalleryIndex: index,
            sourceEntryId: sourceEntryId,
            sourceSeq: sourceSeq
        )
    }

    @ViewBuilder
    private var headerRow: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 7) {
                    Image(systemName: iconName)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)

                    Text(directive.displayTitle)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                        .truncationMode(.tail)
                }

                HStack(spacing: 8) {
                    headerBadge
                    Spacer(minLength: 4)
                    inspectButton(allowShrink: true)
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.vertical, 4)
        } else {
            HStack(spacing: 7) {
                Image(systemName: iconName)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)

                Text(directive.displayTitle)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(1)

                headerBadge

                Spacer(minLength: 4)

                inspectButton(allowShrink: false)
            }
            .padding(.leading, 12)
            .padding(.trailing, 4)
            .padding(.vertical, 2)
        }
    }

    @ViewBuilder
    private var headerBadge: some View {
        if let badge = directive.modeBadgeText, !badge.isEmpty {
            Text(badge)
                .font(.caption2.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
                .truncationMode(.tail)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(palette.surfaceHover, in: Capsule())
        }
    }

    private func inspectButton(allowShrink: Bool) -> some View {
        Button {
            PitchforkHaptics.light()
            openLightbox(galleryIndex: galleryIndex)
        } label: {
            HStack(spacing: 3.5) {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.system(size: 10, weight: .semibold))
                Text("Inspect")
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            .fixedSize(horizontal: !allowShrink, vertical: false)
            .foregroundStyle(palette.accent)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize(horizontal: !allowShrink, vertical: false)
        .layoutPriority(allowShrink ? 1 : 2)
        .accessibilityLabel("Inspect \(directive.displayTitle)")
        .accessibilityIdentifier("visual-proof-inspect")
    }

    @ViewBuilder
    private var inlineBody: some View {
        switch directive.mode {
        case .single:
            if let hash = directive.blob {
                singleImageStage(hash: hash, index: 0)
            } else {
                failureState("Visual unavailable")
            }
        case .compare:
            if directive.before != nil && directive.after != nil {
                galleryPairRow(items: directive.displayItems)
            } else {
                failureState("Comparison images unavailable")
            }
        case .gallery:
            galleryStage
        }
    }

    @ViewBuilder
    private func singleImageStage(hash: String, index: Int) -> some View {
        #if canImport(UIKit)
        if let videoMime = resolvedVideoMime(for: hash) {
            MotionClipPlayerView(
                hash: hash,
                mimeType: videoMime,
                posterImage: directive.poster.flatMap { resolvedImage(for: $0) },
                alt: directive.displayTitle,
                shouldLoop: directive.shouldLoop,
                maxHeight: maxInlineHeight,
                onTapStage: {
                    PitchforkHaptics.light()
                    openLightbox(galleryIndex: index)
                }
            )
        } else if let image = resolvedImage(for: hash) {
            Button {
                PitchforkHaptics.light()
                openLightbox(galleryIndex: index)
            } label: {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: maxInlineHeight)
                    .background(palette.surface)
                    .contentShape(Rectangle())
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.surface)
            .clipped()
            .buttonStyle(.plain)
            .accessibilityLabel(directive.displayTitle)
            .accessibilityHint("Opens full-screen inspector with pin mode")
        } else if failedHashes.contains(hash) {
            failureState("Visual unavailable")
        } else {
            loadingSkeleton(height: 170, label: "Loading visual…")
        }
        #else
        failureState("Visual unavailable")
        #endif
    }

    @ViewBuilder
    private var galleryStage: some View {
        let items = directive.displayItems
        if items.count == 2 {
            galleryPairRow(items: items)
        } else if !items.isEmpty {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(items) { item in
                            let isActive = item.index == galleryIndex
                            Button {
                                PitchforkHaptics.selection()
                                withAnimation(.easeOut(duration: 0.18)) {
                                    galleryIndex = item.index
                                }
                            } label: {
                                Text(item.displayLabel)
                                    .font(.caption2.weight(isActive ? .semibold : .medium))
                                    .foregroundStyle(isActive ? palette.ink : palette.inkSecondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(
                                        isActive ? palette.surfaceHover : Color.clear,
                                        in: Capsule()
                                    )
                                    .overlay(
                                        Capsule().strokeBorder(
                                            isActive ? palette.lineStrong : palette.line,
                                            lineWidth: 0.75
                                        )
                                    )
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(isActive ? .isSelected : [])
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                }

                Divider().overlay(palette.elevatedCardBorder.opacity(0.7))

                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 0) {
                        ForEach(items) { item in
                            singleImageStage(hash: item.blob, index: item.index)
                                .containerRelativeFrame(.horizontal)
                                .frame(height: min(maxInlineHeight, 210))
                                .background(palette.surface)
                                .clipped()
                                .id(item.index)
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.paging)
                .scrollPosition(id: Binding<Int?>(
                    get: { galleryIndex },
                    set: { if let next = $0 { galleryIndex = next } }
                ))
                .frame(height: min(maxInlineHeight, 210))
                .frame(maxWidth: .infinity)
                .background(palette.surface)
                .clipped()
            }
        } else {
            failureState("No gallery images")
        }
    }

    private func galleryPairRow(items: [VisualGalleryItem]) -> some View {
        // Shared 2-up side-by-side layout for Before/After pairs and 2-image galleries.
        HStack(spacing: 8) {
            ForEach(items) { item in
                galleryPairTile(item: item)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(10)
    }

    @ViewBuilder
    private func galleryPairTile(item: VisualGalleryItem) -> some View {
        let tileShape = RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
        #if canImport(UIKit)
        if let videoMime = resolvedVideoMime(for: item.blob) {
            VStack(spacing: 5) {
                MotionClipPlayerView(
                    hash: item.blob,
                    mimeType: videoMime,
                    posterImage: directive.poster.flatMap { resolvedImage(for: $0) },
                    alt: "\(directive.displayTitle), \(item.displayLabel)",
                    shouldLoop: directive.shouldLoop,
                    maxHeight: 126,
                    compact: true,
                    onTapStage: {
                        PitchforkHaptics.light()
                        openLightbox(galleryIndex: item.index)
                    }
                )
                .clipShape(tileShape)
                .overlay(tileShape.strokeBorder(palette.line, lineWidth: 0.75))

                Text(item.displayLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
        } else {
            galleryImagePairTile(item: item, tileShape: tileShape)
        }
        #else
        galleryImagePairTile(item: item, tileShape: tileShape)
        #endif
    }

    private func galleryImagePairTile(item: VisualGalleryItem, tileShape: RoundedRectangle) -> some View {
        Button {
            PitchforkHaptics.light()
            openLightbox(galleryIndex: item.index)
        } label: {
            VStack(spacing: 5) {
                #if canImport(UIKit)
                if let image = resolvedImage(for: item.blob) {
                    // Use an aspect-neutral layout host so the image never reports a wider
                    // natural width (e.g. 16:10 or 21:9) into the parent stack, and fit cleanly
                    // so headers and side edges are never cropped.
                    Color.clear
                        .frame(maxWidth: .infinity)
                        .frame(height: 126)
                        .background(palette.surface)
                        .overlay {
                            Image(uiImage: image)
                                .resizable()
                                .scaledToFit()
                        }
                        .clipShape(tileShape)
                        .overlay(tileShape.strokeBorder(palette.line, lineWidth: 0.75))
                        .contentShape(tileShape)
                } else if failedHashes.contains(item.blob) {
                    failureState("Unavailable")
                        .frame(height: 126)
                        .background(palette.surface, in: tileShape)
                } else {
                    loadingSkeleton(height: 126, label: "Loading…")
                        .clipShape(tileShape)
                }
                #else
                failureState("Unavailable")
                    .frame(height: 126)
                #endif

                Text(item.displayLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity)
        .accessibilityLabel("\(directive.displayTitle), \(item.displayLabel)")
    }

    private func loadingSkeleton(height: CGFloat, label: String) -> some View {
        Rectangle()
            .fill(palette.surface.opacity(reduceMotion ? 0.85 : 0.7))
            .frame(maxWidth: .infinity)
            .frame(height: height)
            .overlay {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text(label)
                        .font(.caption2)
                        .foregroundStyle(palette.inkSecondary)
                }
            }
    }

    private func failureState(_ message: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "photo")
                .font(.caption)
                .foregroundStyle(palette.inkSecondary)
            Text(message)
                .font(.caption)
                .foregroundStyle(palette.inkSecondary)
        }
        .frame(maxWidth: .infinity)
        .frame(minHeight: 88)
        .padding(.horizontal, 12)
        .background(palette.surface.opacity(0.6))
    }

    #if canImport(UIKit)
    private func resolvedVideoMime(for hash: String) -> String? {
        if let mime = videoMimeByHash[hash] { return mime }
        if let cachedMime = store?.blobMimeCache[hash],
           MediaBlobSniffer.isVideoMime(cachedMime) {
            return cachedMime
        }
        if let rawData = store?.blobCache[hash],
           let sniffed = MediaBlobSniffer.detectVisualMimeType(rawData),
           MediaBlobSniffer.isVideoMime(sniffed) {
            return sniffed
        }
        return nil
    }

    private func resolvedImage(for hash: String) -> UIImage? {
        _ = imageRevision
        if resolvedVideoMime(for: hash) != nil { return nil }
        if let cached = AttachmentImageCache.shared.image(forKey: hash) {
            return cached
        }
        if let rawData = store?.blobCache[hash],
           let decoded = AttachmentImageCache.shared.decodeAndCache(data: rawData, forKey: hash) {
            return decoded
        }
        return nil
    }
    #endif

    private func loadAllBlobs() async {
        #if canImport(UIKit)
        let hashes = directive.allBlobHashes
        for hash in hashes {
            let isPosterOnly = hash == directive.poster && !directive.mediaBlobHashes.contains(hash)
            if !isPosterOnly, let existingVideoMime = resolvedVideoMime(for: hash) {
                videoMimeByHash[hash] = existingVideoMime
                continue
            }
            if resolvedImage(for: hash) != nil {
                continue
            }
            guard let store else {
                failedHashes.insert(hash)
                continue
            }
            loadingHashes.insert(hash)
            let startGen = AttachmentImageCache.shared.generation
            let media = await store.fetchBlobMedia(hash: hash)
            guard !Task.isCancelled, AttachmentImageCache.shared.generation == startGen else { return }
            loadingHashes.remove(hash)
            guard let media else {
                failedHashes.insert(hash)
                continue
            }
            if !isPosterOnly,
               let videoMime = MediaBlobSniffer.resolveVideoMime(contentType: media.contentType, data: media.data) {
                videoMimeByHash[hash] = videoMime
                failedHashes.remove(hash)
                imageRevision &+= 1
                continue
            }
            if AttachmentImageCache.shared.decodeAndCache(
                data: media.data,
                forKey: hash,
                expectedGeneration: startGen
            ) != nil {
                failedHashes.remove(hash)
                imageRevision &+= 1
            } else {
                failedHashes.insert(hash)
            }
        }
        #endif
    }
}

// MARK: - Full-Screen Lightbox with Pinch-to-Zoom & Tap-to-Pin Feedback

#if canImport(UIKit)
struct VisualProofLightboxView: View {
    let directive: VisualDirective
    let initialGalleryIndex: Int
    let sourceEntryId: String?
    let sourceSeq: Int?
    let store: PitchforkStore?
    let onSubmitPins: ([ComposerPillData]) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    @State private var imageRevision: Int = 0
    @State private var galleryIndex: Int
    @State private var pinMode = false
    @State private var pins: [VisualPin] = []
    @State private var activePinId: String?
    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var dragDismissOffset: CGFloat = 0
    @State private var videoController = MotionClipPlayerController()
    @State private var lightboxVideoTime: Double = 0
    @State private var videoMimeByHash: [String: String] = [:]
    @State private var failedHashes: Set<String> = []
    @FocusState private var noteFieldFocused: Bool

    init(
        directive: VisualDirective,
        initialGalleryIndex: Int,
        sourceEntryId: String?,
        sourceSeq: Int?,
        store: PitchforkStore?,
        onSubmitPins: @escaping ([ComposerPillData]) -> Void
    ) {
        self.directive = directive
        self.initialGalleryIndex = initialGalleryIndex
        self.sourceEntryId = sourceEntryId
        self.sourceSeq = sourceSeq
        self.store = store
        self.onSubmitPins = onSubmitPins
        let count = directive.displayItems.count
        self._galleryIndex = State(initialValue: min(max(0, initialGalleryIndex), max(0, count - 1)))
        #if DEBUG || targetEnvironment(simulator)
        if DuoLaunchFlags.qaOpenVideoLightbox {
            self._lightboxVideoTime = State(initialValue: 1.2)
        }
        #endif
    }

    private func resolvedVideoMime(for hash: String) -> String? {
        if let mime = videoMimeByHash[hash] { return mime }
        if let cachedMime = store?.blobMimeCache[hash],
           MediaBlobSniffer.isVideoMime(cachedMime) {
            return cachedMime
        }
        if let raw = store?.blobCache[hash],
           let sniffed = MediaBlobSniffer.detectVisualMimeType(raw),
           MediaBlobSniffer.isVideoMime(sniffed) {
            return sniffed
        }
        return nil
    }

    private var activeIsVideo: Bool {
        !activeBlobHash.isEmpty && resolvedVideoMime(for: activeBlobHash) != nil
    }

    private var activeMediaFailed: Bool {
        !activeBlobHash.isEmpty && failedHashes.contains(activeBlobHash)
    }

    private var activeMediaReady: Bool {
        let isLoaded = activeIsVideo || cachedImage(for: activeBlobHash) != nil
        return VisualPinHelpers.canDropPin(
            blobHash: activeBlobHash,
            isMediaLoaded: isLoaded,
            failedHashes: failedHashes
        )
    }

    private func cachedImage(for hash: String) -> UIImage? {
        _ = imageRevision
        if let cached = AttachmentImageCache.shared.image(forKey: hash) {
            return cached
        }
        if let raw = store?.blobCache[hash],
           let decoded = AttachmentImageCache.shared.decodeAndCache(data: raw, forKey: hash) {
            return decoded
        }
        return nil
    }

    private var activeBlobHash: String {
        switch directive.mode {
        case .single:
            return directive.blob ?? ""
        case .compare, .gallery:
            let views = directive.displayItems
            let safeIdx = min(max(0, galleryIndex), max(0, views.count - 1))
            return views.indices.contains(safeIdx) ? views[safeIdx].blob : ""
        }
    }

    private var activeViewLabel: String? {
        switch directive.mode {
        case .compare, .gallery:
            let views = directive.displayItems
            let safeIdx = min(max(0, galleryIndex), max(0, views.count - 1))
            return views.indices.contains(safeIdx) ? views[safeIdx].displayLabel : nil
        case .single:
            return directive.label
        }
    }

    private var activePinBinding: Binding<String>? {
        guard let activePinId, let idx = pins.firstIndex(where: { $0.id == activePinId }) else {
            return nil
        }
        return Binding(
            get: { pins.indices.contains(idx) ? pins[idx].note : "" },
            set: { newValue in
                pins = VisualPinHelpers.updateNote(in: pins, pinId: activePinId, note: newValue)
            }
        )
    }

    private var backdropOpacity: Double {
        let progress = min(1, abs(dragDismissOffset) / 260)
        return max(0.32, 0.96 - 0.62 * progress)
    }

    var body: some View {
        ZStack {
            Color.black.opacity(backdropOpacity)
                .ignoresSafeArea()

            VStack(spacing: 0) {
                topBar
                stageArea
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                if let activePinId,
                   let activePin = pins.first(where: { $0.id == activePinId }),
                   let noteBinding = activePinBinding {
                    activePinEditor(pin: activePin, note: noteBinding)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
                footerBar
            }
        }
        .statusBarHidden(false)
        .onAppear {
            #if DEBUG || targetEnvironment(simulator)
            if DuoLaunchFlags.qaOpenVideoLightbox, activeIsVideo, pins.isEmpty {
                pinMode = true
                let ts = 1.2
                lightboxVideoTime = ts
                let res = VisualPinHelpers.addPin(
                    to: pins,
                    blobHash: activeBlobHash,
                    xPct: 42,
                    yPct: 48,
                    note: "Rail edge eases slightly late",
                    viewLabel: activeViewLabel,
                    timestampSec: ts
                )
                pins = res.pins
                activePinId = res.created.id
            } else if DuoLaunchFlags.qaVisualPins, pins.isEmpty {
                pinMode = true
                let views = directive.displayItems
                let firstHash = views.first?.blob ?? activeBlobHash
                let secondHash = views.count > 1 ? views[1].blob : activeBlobHash
                let firstLabel = views.first?.displayLabel ?? activeViewLabel
                let secondLabel = views.count > 1 ? views[1].displayLabel : activeViewLabel
                let res1 = VisualPinHelpers.addPin(
                    to: pins,
                    blobHash: firstHash,
                    xPct: 24,
                    yPct: 32,
                    note: "Header contrast feels tight",
                    viewLabel: firstLabel
                )
                let res2 = VisualPinHelpers.addPin(
                    to: res1.pins,
                    blobHash: secondHash,
                    xPct: 76,
                    yPct: 68,
                    note: "Clean trailing margin here",
                    viewLabel: secondLabel
                )
                pins = res2.pins
                activePinId = res2.created.id
            }
            #endif
        }
        .onDisappear {
            videoController.teardown()
        }
        .task {
            await ensureAllLoaded()
        }
    }

    private var topBar: some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(directive.displayTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                if let badge = directive.modeBadgeText, directive.displayItems.count <= 1 {
                    Text(badge)
                        .font(.caption2)
                        .foregroundStyle(.white.opacity(0.72))
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            Button {
                PitchforkHaptics.selection()
                withAnimation(.easeOut(duration: 0.16)) {
                    pinMode.toggle()
                    if pinMode && scale > 1.05 {
                        resetZoom()
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: pinMode ? "mappin.circle.fill" : "mappin.and.ellipse")
                        .font(.system(size: 13, weight: .semibold))
                    Text(pinMode ? "Pinning" : "Pin")
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(pinMode ? Color.black : Color.white)
                .padding(.horizontal, 11)
                .padding(.vertical, 7)
                .background(
                    pinMode ? palette.accent : Color.white.opacity(0.14),
                    in: Capsule()
                )
                .overlay(
                    Capsule().strokeBorder(
                        pinMode ? Color.clear : Color.white.opacity(0.24),
                        lineWidth: 0.75
                    )
                )
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(pinMode ? "Exit pin mode" : "Enter pin mode")
            .accessibilityIdentifier("visual-lightbox-pin-toggle")

            Button {
                PitchforkHaptics.light()
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 34, height: 34)
                    .background(Color.white.opacity(0.16), in: Circle())
                    .overlay(Circle().strokeBorder(Color.white.opacity(0.24), lineWidth: 0.75))
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close visual inspector")
            .accessibilityIdentifier("visual-lightbox-close")
        }
        .padding(.horizontal, 14)
        .padding(.top, 6)
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private var stageArea: some View {
        VStack(spacing: 8) {
            let views = directive.displayItems
            if views.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(views) { item in
                            let isActive = item.index == galleryIndex
                            Button {
                                PitchforkHaptics.selection()
                                if galleryIndex != item.index {
                                    videoController.teardown()
                                    lightboxVideoTime = 0
                                    galleryIndex = item.index
                                    activePinId = nil
                                    resetZoom()
                                }
                            } label: {
                                Text(item.displayLabel)
                                    .font(.caption.weight(isActive ? .semibold : .medium))
                                    .foregroundStyle(isActive ? Color.black : Color.white.opacity(0.86))
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(isActive ? Color.white : Color.white.opacity(0.14), in: Capsule())
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(isActive ? .isSelected : [])
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }

            GeometryReader { geo in
                let containerSize = geo.size
                ZStack {
                    if activeIsVideo, let videoMime = resolvedVideoMime(for: activeBlobHash) {
                        let visiblePins = pins.filter { $0.blobHash == activeBlobHash }
                        MotionClipPlayerView(
                            hash: activeBlobHash,
                            mimeType: videoMime,
                            posterImage: directive.poster.flatMap { cachedImage(for: $0) },
                            alt: activeViewLabel.map { "\(directive.displayTitle) (\($0))" } ?? directive.displayTitle,
                            shouldLoop: directive.shouldLoop,
                            maxHeight: max(180, containerSize.height - 56),
                            darkChrome: true,
                            externalController: videoController,
                            interactivePinMode: pinMode,
                            initialSeekTime: lightboxVideoTime > 0 ? lightboxVideoTime : nil,
                            onTimeChange: { t in
                                lightboxVideoTime = t
                            },
                            onPinFrameTap: { xPct, yPct, ts in
                                dropPin(
                                    blobHash: activeBlobHash,
                                    xPct: xPct,
                                    yPct: yPct,
                                    viewLabel: activeViewLabel,
                                    timestampSec: ts
                                )
                            },
                            pinsOverlay: { fittedRect in
                                AnyView(pinsOverlay(visiblePins: visiblePins, imageRect: fittedRect, isVideo: true))
                            }
                        )
                    } else if let img = cachedImage(for: activeBlobHash) {
                        let imageRect = VisualPinHelpers.aspectFittedRect(imageSize: img.size, in: containerSize)
                        let visiblePins = pins.filter { $0.blobHash == activeBlobHash }
                        ZStack(alignment: .topLeading) {
                            Image(uiImage: img)
                                .resizable()
                                .scaledToFit()
                                .frame(width: containerSize.width, height: containerSize.height)
                            pinsOverlay(visiblePins: visiblePins, imageRect: imageRect)
                        }
                        .contentShape(Rectangle())
                        .scaleEffect(scale)
                        .offset(offset)
                        .onTapGesture(count: 2) {
                            guard !pinMode else { return }
                            withAnimation(.spring(duration: 0.25, bounce: 0.08)) {
                                if scale > 1.05 {
                                    resetZoom()
                                } else {
                                    scale = 2.5
                                    lastScale = 2.5
                                }
                            }
                        }
                        .onTapGesture { location in
                            guard pinMode, imageRect.contains(location), imageRect.width > 0, imageRect.height > 0 else { return }
                            let xPct = Double((location.x - imageRect.minX) / imageRect.width) * 100.0
                            let yPct = Double((location.y - imageRect.minY) / imageRect.height) * 100.0
                            dropPin(blobHash: activeBlobHash, xPct: xPct, yPct: yPct, viewLabel: activeViewLabel)
                        }
                        .gesture(zoomGesture(imageSize: img.size, containerSize: containerSize))
                        .gesture(panOrDismissGesture(imageSize: img.size, containerSize: containerSize), including: pinMode ? .none : .all)
                    } else if activeMediaFailed {
                        VStack(spacing: 8) {
                            Image(systemName: "photo")
                                .font(.title2)
                                .foregroundStyle(.white.opacity(0.6))
                            Text("Visual unavailable")
                                .font(.subheadline)
                                .foregroundStyle(.white.opacity(0.76))
                        }
                        .accessibilityIdentifier("visual-lightbox-error")
                    } else {
                        ProgressView().tint(.white)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .padding(.horizontal, 12)
        }
    }

    @ViewBuilder
    private func pinsOverlay(visiblePins: [VisualPin], imageRect: CGRect, isVideo: Bool = false) -> some View {
        ForEach(visiblePins) { pin in
            let px = imageRect.minX + imageRect.width * CGFloat(pin.xPct / 100.0)
            let py = imageRect.minY + imageRect.height * CGFloat(pin.yPct / 100.0)
            let isDimmed = isVideo
                && pin.id != activePinId
                && (pin.timestampSec.map { abs(lightboxVideoTime - $0) > 0.25 } ?? false)
            pinButton(pin, position: CGPoint(x: px, y: py), isDimmed: isDimmed)
        }
    }

    private func pinButton(_ pin: VisualPin, position: CGPoint, isDimmed: Bool = false) -> some View {
        let isActive = pin.id == activePinId
        let timeLabel = pin.timestampSec.map(VisualPinHelpers.formatPinTimestamp)
        return Button {
            PitchforkHaptics.selection()
            if let ts = pin.timestampSec, activeIsVideo {
                videoController.pause()
                videoController.seek(to: ts)
                lightboxVideoTime = ts
            }
            withAnimation(.easeOut(duration: 0.14)) {
                activePinId = isActive ? nil : pin.id
            }
        } label: {
            Text("\(pin.index)")
                .font(.system(size: 12, weight: .bold).monospacedDigit())
                .foregroundStyle(isActive ? Color.black : Color.white)
                .frame(width: 26, height: 26)
                .background(isActive ? palette.accent : Color.black.opacity(0.84), in: Circle())
                .overlay(Circle().strokeBorder(isActive ? Color.black.opacity(0.85) : Color.white, lineWidth: isActive ? 1.8 : 1.5))
                .shadow(color: .black.opacity(0.45), radius: 4, y: 1)
                .frame(width: 44, height: 44)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .opacity(isDimmed ? 0.45 : 1.0)
        .position(position)
        .accessibilityLabel("Pin \(pin.index)\(timeLabel.map { " at \($0)" } ?? "")\(pin.note.isEmpty ? "" : ": \(pin.note)")")
    }

    private func activePinEditor(pin: VisualPin, note: Binding<String>) -> some View {
        let region = VisualPinHelpers.describeRegion(xPct: pin.xPct, yPct: pin.yPct)
        let timePart = pin.timestampSec.map { " · \(VisualPinHelpers.formatPinTimestamp($0))" } ?? ""
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("#\(pin.index)")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(Color.black)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(palette.accent, in: Capsule())

                Text("\(timePart.isEmpty ? "" : String(timePart.dropFirst(3)) + " · ")\(Int(pin.xPct.rounded()))%, \(Int(pin.yPct.rounded()))% · \(region)\(pin.viewLabel.map { " · \($0)" } ?? "")")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.white.opacity(0.78))
                    .lineLimit(1)

                Spacer()

                Button {
                    PitchforkHaptics.light()
                    withAnimation(.easeOut(duration: 0.14)) {
                        pins = VisualPinHelpers.removePin(from: pins, pinId: pin.id)
                        activePinId = nil
                    }
                } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.danger)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Delete pin \(pin.index)")
            }

            HStack(spacing: 8) {
                TextField("Note for this spot…", text: note)
                    .font(.subheadline)
                    .foregroundStyle(.white)
                    .tint(palette.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 10)
                    .background(Color.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                    .focused($noteFieldFocused)
                    .submitLabel(.done)
                    .onSubmit {
                        activePinId = nil
                    }

                Button("Done") {
                    noteFieldFocused = false
                    activePinId = nil
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(.black)
                .padding(.horizontal, 14)
                .frame(minWidth: 56, minHeight: 44)
                .background(Color.white, in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(Color(white: 0.12))
        .overlay(alignment: .top) {
            Divider().overlay(Color.white.opacity(0.14))
        }
    }

    private var footerBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "mappin.and.ellipse")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.accent)
                Text(
                    pins.isEmpty
                        ? (!activeMediaReady
                            ? (activeMediaFailed
                                ? "Visual unavailable — pin placement disabled."
                                : "Loading image…")
                            : (activeIsVideo
                                ? (pinMode ? "Tap any frame to pause and drop a timestamped feedback pin." : "Turn on Pin mode to mark specific video frames.")
                                : (pinMode ? "Tap anywhere on the image to drop a pin." : "Turn on Pin mode to mark specific pixels.")))
                        : "\(pins.count) pin\(pins.count == 1 ? "" : "s") ready for reply"
                )
                .font(.caption)
                .foregroundStyle(.white.opacity(0.84))
                .lineLimit(2)
            }

            HStack(spacing: 8) {
                Button {
                    guard activeMediaReady else { return }
                    let offset = Double((pins.count % 5) * 4 - 8)
                    let xPct = VisualPinHelpers.clampPct(50 + offset)
                    let yPct = VisualPinHelpers.clampPct(50 + offset)
                    let ts = activeIsVideo ? videoController.pauseForPinAndReturnTimestamp() : nil
                    dropPin(blobHash: activeBlobHash, xPct: xPct, yPct: yPct, viewLabel: activeViewLabel, timestampSec: ts)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "mappin")
                            .font(.system(size: 11, weight: .semibold))
                        Text("Drop pin")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(activeMediaReady ? .white : .white.opacity(0.45))
                    .padding(.horizontal, 12)
                    .frame(minHeight: 44)
                    .background(Color.white.opacity(activeMediaReady ? 0.14 : 0.08), in: RoundedRectangle(cornerRadius: 9))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!activeMediaReady)
                .accessibilityIdentifier("visual-lightbox-drop-pin")

                if !pins.isEmpty {
                    Button("Clear") {
                        PitchforkHaptics.light()
                        pins = []
                        activePinId = nil
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.white.opacity(0.8))
                    .padding(.horizontal, 12)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
                    .buttonStyle(.plain)
                }

                Spacer(minLength: 4)

                Button {
                    let pills = VisualPinHelpers.buildComposerPills(
                        from: pins,
                        visualTitle: directive.displayTitle,
                        entryId: sourceEntryId,
                        seq: sourceSeq
                    )
                    guard !pills.isEmpty else { return }
                    PitchforkHaptics.success()
                    onSubmitPins(pills)
                    dismiss()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.up.right.square")
                            .font(.system(size: 12, weight: .semibold))
                        Text(pins.isEmpty ? "Add to reply" : "Add \(pins.count) pin\(pins.count == 1 ? "" : "s")")
                            .font(.caption.weight(.bold))
                    }
                    .foregroundStyle(pins.isEmpty ? .white.opacity(0.45) : .black)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(pins.isEmpty ? Color.white.opacity(0.1) : palette.accent, in: RoundedRectangle(cornerRadius: 9))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(pins.isEmpty)
                .accessibilityIdentifier("visual-lightbox-send-pins")
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
        .padding(.bottom, 14)
        .background(Color.black.opacity(0.88))
        .overlay(alignment: .top) {
            Divider().overlay(Color.white.opacity(0.14))
        }
    }

    private func dropPin(
        blobHash: String,
        xPct: Double,
        yPct: Double,
        viewLabel: String?,
        timestampSec: Double? = nil
    ) {
        guard VisualPinHelpers.canDropPin(blobHash: blobHash, isMediaLoaded: activeMediaReady, failedHashes: failedHashes) else {
            return
        }
        PitchforkHaptics.medium()
        let result = VisualPinHelpers.addPin(
            to: pins,
            blobHash: blobHash,
            xPct: xPct,
            yPct: yPct,
            note: "",
            viewLabel: viewLabel,
            timestampSec: timestampSec
        )
        withAnimation(.easeOut(duration: 0.14)) {
            pins = result.pins
            activePinId = result.created.id
        }
        noteFieldFocused = true
    }

    private func zoomGesture(imageSize: CGSize, containerSize: CGSize) -> some Gesture {
        MagnifyGesture()
            .onChanged { value in
                let next = min(5.0, max(1.0, lastScale * value.magnification))
                scale = next
                offset = AttachmentBubbleRules.clampedPanOffset(
                    offset,
                    imageSize: imageSize,
                    containerSize: containerSize,
                    scale: next
                )
            }
            .onEnded { _ in
                withAnimation(.spring(duration: 0.22, bounce: 0.06)) {
                    if scale <= 1.03 {
                        resetZoom()
                    } else {
                        lastScale = scale
                        offset = AttachmentBubbleRules.clampedPanOffset(
                            offset,
                            imageSize: imageSize,
                            containerSize: containerSize,
                            scale: scale
                        )
                        lastOffset = offset
                    }
                }
            }
    }

    private func panOrDismissGesture(imageSize: CGSize, containerSize: CGSize) -> some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                if scale > 1.02 {
                    let proposed = CGSize(
                        width: lastOffset.width + value.translation.width,
                        height: lastOffset.height + value.translation.height
                    )
                    offset = AttachmentBubbleRules.clampedPanOffset(
                        proposed,
                        imageSize: imageSize,
                        containerSize: containerSize,
                        scale: scale
                    )
                } else if AttachmentBubbleRules.isVerticalDismissDrag(translation: value.translation, scale: scale) {
                    offset = CGSize(width: 0, height: value.translation.height)
                    dragDismissOffset = value.translation.height
                }
            }
            .onEnded { value in
                if scale > 1.02 {
                    lastOffset = AttachmentBubbleRules.clampedPanOffset(
                        offset,
                        imageSize: imageSize,
                        containerSize: containerSize,
                        scale: scale
                    )
                    offset = lastOffset
                } else if AttachmentBubbleRules.shouldDismissFromVerticalDrag(translation: value.translation, scale: scale) {
                    dismiss()
                } else {
                    withAnimation(.spring(duration: 0.24, bounce: 0.1)) {
                        offset = .zero
                        lastOffset = .zero
                        dragDismissOffset = 0
                    }
                }
            }
    }

    private func resetZoom() {
        scale = 1.0
        lastScale = 1.0
        offset = .zero
        lastOffset = .zero
        dragDismissOffset = 0
    }

    private func ensureAllLoaded() async {
        guard let store else {
            failedHashes.formUnion(directive.allBlobHashes)
            return
        }
        for hash in directive.allBlobHashes {
            let isPosterOnly = hash == directive.poster && !directive.mediaBlobHashes.contains(hash)
            if !isPosterOnly, let existing = resolvedVideoMime(for: hash) {
                videoMimeByHash[hash] = existing
                failedHashes.remove(hash)
                continue
            }
            if cachedImage(for: hash) != nil {
                failedHashes.remove(hash)
                continue
            }
            let startGen = AttachmentImageCache.shared.generation
            let media = await store.fetchBlobMedia(hash: hash)
            guard !Task.isCancelled else { return }
            guard let media else {
                failedHashes.insert(hash)
                continue
            }
            if !isPosterOnly,
               let videoMime = MediaBlobSniffer.resolveVideoMime(contentType: media.contentType, data: media.data) {
                videoMimeByHash[hash] = videoMime
                failedHashes.remove(hash)
                imageRevision &+= 1
                continue
            }
            if AttachmentImageCache.shared.decodeAndCache(data: media.data, forKey: hash, expectedGeneration: startGen) != nil {
                failedHashes.remove(hash)
                imageRevision &+= 1
            } else {
                failedHashes.insert(hash)
            }
        }
    }
}
#endif
