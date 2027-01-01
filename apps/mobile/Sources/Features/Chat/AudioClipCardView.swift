import AVFoundation
import SwiftUI

// MARK: - Shared Monochrome Scrub Bar (Audio Cards & Motion Clips)

struct MonochromeScrubBar: View {
    let value: Double
    let duration: Double
    let isEnabled: Bool
    let accessibilityLabel: String
    var trackHeight: CGFloat = 3
    var thumbDiameter: CGFloat = 11
    var fgColor: Color? = nil
    var trackColor: Color? = nil
    var onSeek: (Double) -> Void
    var onScrubbingChanged: ((Bool) -> Void)? = nil

    @Environment(\.palette) private var palette
    @State private var isDragging = false
    @State private var dragFraction: Double = 0

    private var activeFraction: Double {
        if isDragging { return min(1, max(0, dragFraction)) }
        guard duration > 0, value.isFinite else { return 0 }
        return min(1, max(0, value / duration))
    }

    var body: some View {
        let fg = fgColor ?? palette.ink
        let bg = trackColor ?? palette.lineStrong
        GeometryReader { geo in
            let width = max(1, geo.size.width)
            let clamped = activeFraction
            let thumbX = width * CGFloat(clamped)
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(bg)
                    .frame(height: trackHeight)
                Capsule()
                    .fill(fg)
                    .frame(width: max(0, thumbX), height: trackHeight)
                Circle()
                    .fill(fg)
                    .frame(width: thumbDiameter, height: thumbDiameter)
                    .scaleEffect(isDragging ? 1.2 : 1.0)
                    .offset(x: min(max(0, thumbX - thumbDiameter / 2), max(0, width - thumbDiameter)))
                    .animation(.easeOut(duration: 0.12), value: isDragging)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { gesture in
                        guard isEnabled, duration > 0 else { return }
                        if !isDragging {
                            isDragging = true
                            onScrubbingChanged?(true)
                        }
                        let frac = min(1, max(0, Double(gesture.location.x / width)))
                        dragFraction = frac
                        onSeek(frac * duration)
                    }
                    .onEnded { gesture in
                        guard isEnabled, duration > 0 else {
                            isDragging = false
                            onScrubbingChanged?(false)
                            return
                        }
                        let frac = min(1, max(0, Double(gesture.location.x / width)))
                        isDragging = false
                        onSeek(frac * duration)
                        onScrubbingChanged?(false)
                    }
            )
        }
        .frame(height: 36)
        .opacity(isEnabled ? 1.0 : 0.45)
        .accessibilityElement()
        .accessibilityLabel(accessibilityLabel)
        .accessibilityValue(VisualPinHelpers.formatMediaClock(activeFraction * max(0, duration)))
        .accessibilityAdjustableAction { direction in
            guard isEnabled, duration > 0 else { return }
            let step = max(1, duration * 0.1)
            let next = direction == .increment ? value + step : value - step
            onSeek(min(duration, max(0, next)))
        }
    }
}

// MARK: - AVPlayer Controller for Inline Audio Clips

@MainActor
@Observable
final class AudioClipPlayerController {
    enum LoadState: Equatable {
        case loading
        case ready
        case unsupported(String)
        case error(String)
    }

    static let playbackRates: [Float] = [1.0, 1.5, 2.0]

    let instanceId = UUID()
    private(set) var loadState: LoadState = .loading
    private(set) var isPlaying = false
    private(set) var currentTime: Double = 0
    private(set) var duration: Double = 0
    private(set) var rateIndex: Int = 0

    @ObservationIgnored private var player: AVPlayer?
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var statusObservation: NSKeyValueObservation?
    @ObservationIgnored private var endObserver: NSObjectProtocol?
    @ObservationIgnored private var isScrubbing = false
    @ObservationIgnored private var loadedHash: String?

    var currentRate: Float {
        Self.playbackRates[rateIndex]
    }

    var rateLabel: String {
        let r = currentRate
        if r == 1.0 { return "1×" }
        if r == 2.0 { return "2×" }
        return String(format: "%.1f×", r)
    }

    func prepare(directive: AudioDirective, store: PitchforkStore?) async {
        if loadedHash == directive.blob, case .ready = loadState { return }
        teardown()
        loadedHash = directive.blob
        loadState = .loading
        currentTime = 0
        duration = AudioDirective.parseHintedDuration(directive.duration)

        guard let store else {
            loadState = .error("Audio unavailable.")
            return
        }
        guard let media = await store.fetchBlobMedia(hash: directive.blob) else {
            guard !Task.isCancelled else { return }
            loadState = .error("Audio unavailable.")
            return
        }
        guard !Task.isCancelled else { return }

        guard let resolvedMime = MediaBlobSniffer.resolveAudioMime(contentType: media.contentType, data: media.data) else {
            loadState = .error("Unsupported audio format.")
            return
        }
        if !MediaBlobSniffer.isNativelyPlayableOnIOS(mimeType: resolvedMime) {
            if MediaBlobSniffer.isWebmMime(resolvedMime) {
                loadState = .unsupported("WebM audio isn't supported natively on iOS. Upload M4A, MP3, or WAV.")
            } else {
                loadState = .unsupported("This audio format isn't supported natively on iOS.")
            }
            return
        }

        guard let fileURL = MediaTempFileCache.shared.fileURL(
            forHash: directive.blob,
            data: media.data,
            mimeType: resolvedMime
        ) else {
            loadState = .error("Could not prepare audio file.")
            return
        }
        guard !Task.isCancelled else { return }

        let item = AVPlayerItem(url: fileURL)
        let avPlayer = AVPlayer(playerItem: item)
        self.player = avPlayer

        ActiveMediaCoordinator.shared.register(id: instanceId) { [weak self] in
            self?.pause()
        }

        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] observedItem, _ in
            let status = observedItem.status
            let secs = observedItem.duration.seconds
            Task { @MainActor [weak self] in
                guard let self, self.player?.currentItem === observedItem else { return }
                switch status {
                case .readyToPlay:
                    if secs.isFinite && secs > 0 {
                        self.duration = secs
                    }
                    self.loadState = .ready
                case .failed:
                    self.isPlaying = false
                    self.loadState = .error("Audio clip could not be played.")
                default:
                    break
                }
            }
        }

        let interval = CMTime(seconds: 0.1, preferredTimescale: 600)
        timeObserver = avPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            let sec = time.seconds
            Task { @MainActor [weak self] in
                guard let self, !self.isScrubbing, sec.isFinite, sec >= 0 else { return }
                self.currentTime = sec
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isPlaying = false
                self.currentTime = 0
                self.player?.seek(to: .zero)
                ActiveMediaCoordinator.shared.resignActive(id: self.instanceId)
            }
        }
    }

    func togglePlay() {
        guard case .ready = loadState, let player else { return }
        if isPlaying {
            pause()
        } else {
            ActiveMediaCoordinator.shared.claimActive(id: instanceId, activateAudioSession: true)
            if duration > 0, currentTime >= duration - 0.15 {
                currentTime = 0
                player.seek(to: .zero)
            }
            player.playImmediately(atRate: currentRate)
            isPlaying = true
        }
    }

    func pause() {
        player?.pause()
        isPlaying = false
        ActiveMediaCoordinator.shared.resignActive(id: instanceId)
    }

    func seek(to seconds: Double) {
        let clamped = duration > 0 ? min(duration, max(0, seconds)) : max(0, seconds)
        currentTime = clamped
        guard let player else { return }
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func setScrubbing(_ scrubbing: Bool) {
        isScrubbing = scrubbing
    }

    func cycleRate() {
        rateIndex = (rateIndex + 1) % Self.playbackRates.count
        if isPlaying, let player {
            player.rate = currentRate
        }
    }

    func teardown() {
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
        loadedHash = nil
        ActiveMediaCoordinator.shared.unregister(id: instanceId)
    }
}

// MARK: - Calm Monochrome Inline ::audio{...} Player Card

public struct AudioClipCardView: View {
    public static let shortTranscriptCharLimit = 220
    public static let shortTranscriptLineLimit = 3

    let directive: AudioDirective

    @Environment(PitchforkStore.self) private var store: PitchforkStore?
    @Environment(\.palette) private var palette
    @State private var controller = AudioClipPlayerController()
    @State private var transcriptExpanded = false

    private var cardShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
    }

    public static func isLongTranscript(_ text: String) -> Bool {
        if text.count > shortTranscriptCharLimit { return true }
        return text.components(separatedBy: "\n").count > shortTranscriptLineLimit
    }

    public var body: some View {
        let displayTitle = directive.displayTitle
        let transcript = directive.transcript
        let isLong = transcript.map(Self.isLongTranscript) ?? false

        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 12) {
                playButton(displayTitle: displayTitle)

                VStack(alignment: .leading, spacing: 2) {
                    headRow(displayTitle: displayTitle)

                    switch controller.loadState {
                    case .error(let message):
                        Text(message)
                            .font(.caption)
                            .foregroundStyle(palette.inkSecondary)
                            .padding(.vertical, 6)
                            .accessibilityIdentifier("audio-clip-error")

                    case .unsupported(let message):
                        Text(message)
                            .font(.caption)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.vertical, 4)
                            .accessibilityIdentifier("audio-clip-unsupported")

                    case .loading, .ready:
                        MonochromeScrubBar(
                            value: controller.currentTime,
                            duration: controller.duration,
                            isEnabled: controller.loadState == .ready && controller.duration > 0,
                            accessibilityLabel: "Seek \(displayTitle)",
                            onSeek: { controller.seek(to: $0) },
                            onScrubbingChanged: { controller.setScrubbing($0) }
                        )
                        .frame(height: 36)

                        HStack(alignment: .center, spacing: 8) {
                            let safeHinted = AudioDirective.parseHintedDuration(directive.duration)
                            let totalClock = controller.duration > 0
                                ? VisualPinHelpers.formatMediaClock(controller.duration)
                                : (safeHinted > 0
                                    ? VisualPinHelpers.formatMediaClock(safeHinted)
                                    : "0:00")
                            Text("\(VisualPinHelpers.formatMediaClock(controller.currentTime)) / \(totalClock)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(palette.inkSecondary)
                                .lineLimit(1)
                                .accessibilityIdentifier("audio-clip-clock")

                            Spacer(minLength: 4)

                            Button {
                                PitchforkHaptics.selection()
                                controller.cycleRate()
                            } label: {
                                Text(controller.rateLabel)
                                    .font(.caption2.weight(.medium).monospacedDigit())
                                    .foregroundStyle(palette.inkSecondary)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(palette.surfaceHover.opacity(0.6), in: Capsule())
                                    .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Playback speed \(controller.rateLabel)")
                            .accessibilityHint("Cycles between 1×, 1.5×, and 2×")
                            .accessibilityIdentifier("audio-clip-rate")
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            if let transcript, !transcript.isEmpty {
                Divider().overlay(palette.elevatedCardBorder)
                VStack(alignment: .leading, spacing: 4) {
                    Text(transcript)
                        .font(.caption)
                        .foregroundStyle(palette.inkSecondary)
                        .lineSpacing(2)
                        .lineLimit(isLong && !transcriptExpanded ? Self.shortTranscriptLineLimit : nil)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("audio-clip-transcript")

                    if isLong {
                        Button {
                            PitchforkHaptics.selection()
                            withAnimation(.easeOut(duration: 0.16)) {
                                transcriptExpanded.toggle()
                            }
                        } label: {
                            Text(transcriptExpanded ? "Hide transcript" : "Show transcript")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .frame(minHeight: 44, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("audio-clip-transcript-toggle")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(palette.elevatedCardFill, in: cardShape)
        .clipShape(cardShape)
        .overlay(cardShape.strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("audio-clip-card")
        .task(id: directive.blob) {
            await controller.prepare(directive: directive, store: store)
        }
        .onDisappear {
            controller.teardown()
        }
    }

    private func playButton(displayTitle: String) -> some View {
        let isReady = controller.loadState == .ready
        return Button {
            PitchforkHaptics.light()
            controller.togglePlay()
        } label: {
            ZStack {
                Circle()
                    .fill(palette.surface)
                    .frame(width: 44, height: 44)
                    .overlay(Circle().strokeBorder(palette.lineStrong, lineWidth: 0.75))
                if case .loading = controller.loadState {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: controller.isPlaying ? "pause.fill" : "play.fill")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(isReady ? palette.ink : palette.inkMuted)
                        .offset(x: controller.isPlaying ? 0 : 1)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!isReady)
        .accessibilityLabel(controller.isPlaying ? "Pause \(displayTitle)" : "Play \(displayTitle)")
        .accessibilityIdentifier("audio-clip-play")
    }

    @ViewBuilder
    private func headRow(displayTitle: String) -> some View {
        if let caption = directive.caption, !caption.isEmpty {
            Text("\(displayTitle) · \(caption)")
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
        } else {
            Text(displayTitle)
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
        }
    }
}
