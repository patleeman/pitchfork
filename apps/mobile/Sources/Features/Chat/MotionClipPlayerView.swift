#if canImport(UIKit)
import AVFoundation
import SwiftUI
import UIKit

// MARK: - Zero-Chrome AVPlayerLayer Surface

private final class PlayerLayerContainerView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }
}

private struct AVPlayerLayerView: UIViewRepresentable {
    let player: AVPlayer?
    let videoGravity: AVLayerVideoGravity

    func makeUIView(context: Context) -> PlayerLayerContainerView {
        let view = PlayerLayerContainerView()
        view.backgroundColor = .clear
        view.playerLayer.videoGravity = videoGravity
        view.playerLayer.player = player
        return view
    }

    func updateUIView(_ uiView: PlayerLayerContainerView, context: Context) {
        if uiView.playerLayer.player !== player {
            uiView.playerLayer.player = player
        }
        if uiView.playerLayer.videoGravity != videoGravity {
            uiView.playerLayer.videoGravity = videoGravity
        }
    }
}

// MARK: - Motion Clip AVPlayer Controller

@MainActor
@Observable
final class MotionClipPlayerController {
    enum LoadState: Equatable {
        case loading
        case ready
        case unsupported(String)
        case error(String)
    }

    let instanceId = UUID()
    private(set) var loadState: LoadState = .loading
    private(set) var isPlaying = false
    private(set) var isMuted = true
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var naturalSize: CGSize = .zero
    private(set) var player: AVPlayer?

    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var statusObservation: NSKeyValueObservation?
    @ObservationIgnored private var endObserver: NSObjectProtocol?
    @ObservationIgnored private var isScrubbing = false
    @ObservationIgnored private var loadedSignature: String?
    @ObservationIgnored private var loopEnabled = true
    @ObservationIgnored private var awaitingInitialSeek = false
    @ObservationIgnored private var generation: UInt64 = 0
    @ObservationIgnored private var onTimeChangeCallback: ((Double) -> Void)?

    public var currentGeneration: UInt64 { generation }

    func prepare(
        hash: String,
        mimeType: String?,
        data: Data?,
        store: PitchforkStore?,
        shouldLoop: Bool,
        autoplayMuted: Bool,
        initialSeekTime: Double? = nil,
        onTimeChange: ((Double) -> Void)? = nil
    ) async {
        self.loopEnabled = shouldLoop
        self.onTimeChangeCallback = onTimeChange
        let sig = "\(hash)|\(mimeType ?? "")|\(shouldLoop)"
        if loadedSignature == sig, case .ready = loadState { return }

        teardown()
        let loadGen = generation
        loadedSignature = sig
        loadState = .loading
        currentTime = initialSeekTime.map(VisualPinHelpers.clampTimestampSec) ?? 0
        awaitingInitialSeek = (initialSeekTime ?? 0) > 0
        duration = 0
        naturalSize = .zero
        isMuted = true

        let resolvedData: Data?
        let resolvedMimeRaw: String?
        if let data {
            resolvedData = data
            resolvedMimeRaw = mimeType
        } else if let store {
            let media = await store.fetchBlobMedia(hash: hash)
            resolvedData = media?.data
            resolvedMimeRaw = media?.contentType ?? mimeType
        } else {
            resolvedData = nil
            resolvedMimeRaw = mimeType
        }
        guard !Task.isCancelled, generation == loadGen else { return }

        guard let bytes = resolvedData,
              let resolvedMime = MediaBlobSniffer.resolveVideoMime(contentType: resolvedMimeRaw, data: bytes) else {
            loadState = .error("Motion clip unavailable.")
            return
        }

        if !MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: resolvedMime) {
            if MediaBlobSniffer.isWebmMime(resolvedMime) {
                loadState = .unsupported("WebM clips aren't supported natively on iOS. Upload MP4 (H.264/HEVC) for playback.")
            } else {
                loadState = .unsupported("This video format isn't supported natively on iOS.")
            }
            return
        }

        guard let fileURL = MediaTempFileCache.shared.fileURL(
            forHash: hash,
            data: bytes,
            mimeType: resolvedMime
        ) else {
            loadState = .error("Could not prepare motion clip.")
            return
        }
        guard !Task.isCancelled, generation == loadGen else { return }

        let asset = AVURLAsset(url: fileURL)
        let item = AVPlayerItem(asset: asset)
        let avPlayer = AVPlayer(playerItem: item)
        avPlayer.isMuted = true
        avPlayer.actionAtItemEnd = .none
        self.player = avPlayer

        ActiveMediaCoordinator.shared.register(id: instanceId) { [weak self] in
            self?.pause()
        }

        // Load rotated natural dimensions asynchronously so portrait clips pin accurately.
        Task { [weak self] in
            if let tracks = try? await asset.loadTracks(withMediaType: .video),
               let track = tracks.first,
               let (rawSize, transform) = try? await track.load(.naturalSize, .preferredTransform) {
                let transformed = rawSize.applying(transform)
                let size = CGSize(width: abs(transformed.width), height: abs(transformed.height))
                await MainActor.run { [weak self] in
                    guard let self, self.generation == loadGen, self.player === avPlayer, size.width > 0, size.height > 0 else { return }
                    self.naturalSize = size
                }
            }
        }

        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] observedItem, _ in
            let status = observedItem.status
            let secs = observedItem.duration.seconds
            Task { @MainActor [weak self] in
                guard let self, self.generation == loadGen, self.player?.currentItem === observedItem else { return }
                switch status {
                case .readyToPlay:
                    if secs.isFinite && secs > 0 {
                        self.duration = secs
                    }
                    self.loadState = .ready
                    if let initialSeekTime, initialSeekTime > 0 {
                        let target = secs.isFinite && secs > 0 ? min(secs, initialSeekTime) : initialSeekTime
                        self.currentTime = target
                        self.onTimeChangeCallback?(target)
                        self.player?.seek(
                            to: CMTime(seconds: target, preferredTimescale: 600),
                            toleranceBefore: .zero,
                            toleranceAfter: .zero
                        ) { [weak self] _ in
                            Task { @MainActor [weak self] in
                                guard let self, self.generation == loadGen else { return }
                                self.awaitingInitialSeek = false
                            }
                        }
                    }
                    if autoplayMuted {
                        self.player?.isMuted = true
                        self.isMuted = true
                        self.player?.play()
                        self.isPlaying = true
                    }
                case .failed:
                    self.isPlaying = false
                    self.loadState = .error("Motion clip could not be decoded.")
                default:
                    break
                }
            }
        }

        let interval = CMTime(seconds: 0.05, preferredTimescale: 600)
        timeObserver = avPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            let sec = time.seconds
            Task { @MainActor [weak self] in
                guard let self, self.generation == loadGen, !self.isScrubbing, sec.isFinite, sec >= 0 else { return }
                if self.awaitingInitialSeek { return }
                self.currentTime = sec
                self.onTimeChangeCallback?(sec)
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.generation == loadGen, let player = self.player else { return }
                if self.loopEnabled && self.isPlaying {
                    player.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
                    player.play()
                } else {
                    self.isPlaying = false
                    ActiveMediaCoordinator.shared.resignActive(id: self.instanceId)
                }
            }
        }
    }

    func togglePlay() {
        guard case .ready = loadState, let player else { return }
        awaitingInitialSeek = false
        if isPlaying {
            pause()
        } else {
            if !isMuted {
                ActiveMediaCoordinator.shared.claimActive(id: instanceId, activateAudioSession: true)
            }
            if duration > 0, currentTime >= duration - 0.1 {
                currentTime = 0
                player.seek(to: .zero, toleranceBefore: .zero, toleranceAfter: .zero)
            }
            player.play()
            isPlaying = true
        }
    }

    func pause() {
        player?.pause()
        isPlaying = false
        ActiveMediaCoordinator.shared.resignActive(id: instanceId)
    }

    func toggleMute() {
        guard let player else { return }
        let nextMuted = !isMuted
        isMuted = nextMuted
        player.isMuted = nextMuted
        if !nextMuted && isPlaying {
            ActiveMediaCoordinator.shared.claimActive(id: instanceId, activateAudioSession: true)
        }
    }

    func seek(to seconds: Double) {
        awaitingInitialSeek = false
        let clamped = duration > 0 ? min(duration, max(0, seconds)) : max(0, seconds)
        currentTime = clamped
        onTimeChangeCallback?(clamped)
        guard let player else { return }
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func setScrubbing(_ scrubbing: Bool) {
        isScrubbing = scrubbing
    }

    func pauseForPinAndReturnTimestamp() -> Double {
        let playerSeconds = player?.currentTime().seconds
        pause()
        let raw = (playerSeconds.map { $0.isFinite && $0 >= 0 ? $0 : nil } ?? nil) ?? currentTime
        let ts = VisualPinHelpers.clampTimestampSec(raw)
        currentTime = ts
        onTimeChangeCallback?(ts)
        return ts
    }

    func teardown() {
        generation &+= 1
        if let observer = timeObserver, let player {
            player.removeTimeObserver(observer)
        }
        timeObserver = nil
        statusObservation?.invalidate()
        statusObservation = nil
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = nil
        player?.pause()
        player?.replaceCurrentItem(with: nil)
        player = nil
        isPlaying = false
        isScrubbing = false
        awaitingInitialSeek = false
        loadedSignature = nil
        ActiveMediaCoordinator.shared.unregister(id: instanceId)
    }
}

// MARK: - Inline & Lightbox Motion Clip Surface

struct MotionClipPlayerView: View {
    let hash: String
    let mimeType: String?
    var posterImage: UIImage? = nil
    let alt: String
    var shouldLoop: Bool = true
    var maxHeight: CGFloat? = 250
    var compact: Bool = false
    var darkChrome: Bool = false
    var externalController: MotionClipPlayerController? = nil
    var interactivePinMode: Bool = false
    var initialSeekTime: Double? = nil
    var onTimeChange: ((Double) -> Void)? = nil
    var onTapStage: (() -> Void)? = nil
    var onPinFrameTap: ((Double, Double, Double) -> Void)? = nil
    var pinsOverlay: ((CGRect) -> AnyView)? = nil

    @Environment(PitchforkStore.self) private var store: PitchforkStore?
    @Environment(\.palette) private var palette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var ownedController = MotionClipPlayerController()

    private var controller: MotionClipPlayerController {
        externalController ?? ownedController
    }

    private var displayAspect: CGFloat {
        let sz = controller.naturalSize.width > 0 ? controller.naturalSize : (posterImage?.size ?? .zero)
        guard sz.width > 0, sz.height > 0 else { return 16.0 / 10.0 }
        return sz.width / sz.height
    }

    private var fgColor: Color { darkChrome ? .white : palette.ink }
    private var secondaryColor: Color { darkChrome ? .white.opacity(0.76) : palette.inkSecondary }
    private var borderColor: Color { darkChrome ? .white.opacity(0.16) : palette.elevatedCardBorder }
    private var stageBg: Color { darkChrome ? .black : palette.surface }

    var body: some View {
        VStack(spacing: 0) {
            switch controller.loadState {
            case .unsupported(let message):
                unsupportedFallbackView(message: message)
            case .error(let message):
                errorFallbackView(message: message)
            case .loading, .ready:
                videoStageView
                Divider().overlay(borderColor)
                controlsBar
            }
        }
        .background(darkChrome ? Color.black : Color.clear)
        .task(id: "\(hash)|\(mimeType ?? "")|\(shouldLoop)") {
            let cachedData = store?.blobCache[hash]
            let autoplay = !interactivePinMode && !reduceMotion && externalController == nil
            await controller.prepare(
                hash: hash,
                mimeType: mimeType,
                data: cachedData,
                store: store,
                shouldLoop: shouldLoop,
                autoplayMuted: autoplay,
                initialSeekTime: initialSeekTime,
                onTimeChange: onTimeChange
            )
        }
        .onDisappear {
            if externalController == nil {
                ownedController.teardown()
            } else {
                controller.pause()
            }
        }
    }

    private var videoStageView: some View {
        Color.clear
            .aspectRatio(displayAspect, contentMode: .fit)
            .frame(maxWidth: .infinity)
            .frame(maxHeight: maxHeight)
            .overlay {
                GeometryReader { geo in
                    let containerSize = geo.size
                    let mediaSize = controller.naturalSize.width > 0
                        ? controller.naturalSize
                        : (posterImage?.size ?? containerSize)
                    let fittedRect = VisualPinHelpers.aspectFittedRect(imageSize: mediaSize, in: containerSize)

                    ZStack(alignment: .topLeading) {
                        stageBg
                            .frame(width: containerSize.width, height: containerSize.height)

                        if let posterImage, (!controller.isPlaying && controller.currentTime <= 0.01) || controller.loadState == .loading {
                            Image(uiImage: posterImage)
                                .resizable()
                                .scaledToFit()
                                .frame(width: containerSize.width, height: containerSize.height)
                        }

                        if controller.player != nil {
                            AVPlayerLayerView(player: controller.player, videoGravity: .resizeAspect)
                                .frame(width: containerSize.width, height: containerSize.height)
                                .opacity(controller.loadState == .ready ? 1.0 : 0.0)
                        }

                        if case .loading = controller.loadState {
                            ProgressView()
                                .tint(fgColor)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                        }

                        if let pinsOverlay {
                            pinsOverlay(fittedRect)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture { location in
                        if interactivePinMode, let onPinFrameTap {
                            let ts = controller.pauseForPinAndReturnTimestamp()
                            guard fittedRect.contains(location), fittedRect.width > 0, fittedRect.height > 0 else {
                                return
                            }
                            let xPct = VisualPinHelpers.clampPct(Double((location.x - fittedRect.minX) / fittedRect.width) * 100.0)
                            let yPct = VisualPinHelpers.clampPct(Double((location.y - fittedRect.minY) / fittedRect.height) * 100.0)
                            onPinFrameTap(xPct, yPct, ts)
                        } else if let onTapStage {
                            onTapStage()
                        } else {
                            controller.togglePlay()
                        }
                    }
                }
            }
            .clipped()
    }

    private var controlsBar: some View {
        HStack(spacing: compact ? 4 : 6) {
            Button {
                PitchforkHaptics.light()
                controller.togglePlay()
            } label: {
                Image(systemName: controller.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: compact ? 11 : 12, weight: .semibold))
                    .foregroundStyle(controller.loadState == .ready ? fgColor : secondaryColor)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(controller.loadState != .ready)
            .accessibilityLabel(controller.isPlaying ? "Pause \(alt)" : "Play \(alt)")
            .accessibilityIdentifier("visual-video-play")

            MonochromeScrubBar(
                value: controller.currentTime,
                duration: controller.duration,
                isEnabled: controller.loadState == .ready && controller.duration > 0,
                accessibilityLabel: "Scrub \(alt)",
                trackHeight: 3,
                thumbDiameter: compact ? 9 : 11,
                fgColor: fgColor,
                trackColor: darkChrome ? .white.opacity(0.28) : palette.lineStrong,
                onSeek: { controller.seek(to: $0) },
                onScrubbingChanged: { controller.setScrubbing($0) }
            )
            .frame(height: 36)

            if !compact {
                let clockText = controller.duration > 0
                    ? "\(VisualPinHelpers.formatMediaClock(controller.currentTime, showTenths: true)) / \(VisualPinHelpers.formatMediaClock(controller.duration, showTenths: true))"
                    : VisualPinHelpers.formatMediaClock(controller.currentTime, showTenths: true)
                Text(clockText)
                    .font(.system(size: 11, weight: .regular, design: .monospaced).monospacedDigit())
                    .foregroundStyle(secondaryColor)
                    .lineLimit(1)
                    .accessibilityIdentifier("visual-video-clock")
            }

            Button {
                PitchforkHaptics.selection()
                controller.toggleMute()
            } label: {
                Image(systemName: controller.isMuted ? "speaker.slash" : "speaker.wave.2")
                    .font(.system(size: compact ? 11 : 12, weight: .medium))
                    .foregroundStyle(fgColor)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(controller.loadState != .ready)
            .accessibilityLabel(controller.isMuted ? "Unmute \(alt)" : "Mute \(alt)")
            .accessibilityIdentifier("visual-video-mute")
        }
        .padding(.horizontal, compact ? 2 : 4)
        .frame(minHeight: 44)
    }

    private func unsupportedFallbackView(message: String) -> some View {
        VStack(spacing: 8) {
            if let posterImage {
                Image(uiImage: posterImage)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: 160)
                    .clipShape(RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
            }
            HStack(spacing: 6) {
                Image(systemName: "film")
                    .font(.caption)
                    .foregroundStyle(secondaryColor)
                Text(message)
                    .font(.caption)
                    .foregroundStyle(secondaryColor)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .padding(.top, 10)
        .frame(maxWidth: .infinity, minHeight: 96)
        .background(stageBg)
        .accessibilityIdentifier("visual-video-unsupported")
    }

    private func errorFallbackView(message: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: "film")
                .font(.caption)
                .foregroundStyle(secondaryColor)
            Text(message)
                .font(.caption)
                .foregroundStyle(secondaryColor)
        }
        .frame(maxWidth: .infinity, minHeight: 96)
        .padding(.horizontal, 12)
        .background(stageBg)
        .accessibilityIdentifier("visual-video-error")
    }
}
#endif
