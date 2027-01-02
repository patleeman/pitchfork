import AVFoundation
import PhotosUI
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public enum ComposerTopicChip {
    /// Returns a compact `# <Topic>` label ONLY when actively scoped to a specific Topic.
    /// Returns `nil` for `All Topics` (`selectedTopicId == nil`) so the composer has zero `To: All` noise.
    public static func label(for topic: Topic?) -> String? {
        guard let topic else { return nil }
        let clean = topic.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        return "# \(AboveComposerTraySnapshot.truncateLabel(clean, maxLength: AboveComposerTraySnapshot.maxTopicTitleLength))"
    }

    public static func placeholder(for topic: Topic?) -> String {
        guard let topic else { return "Message Main…" }
        let clean = topic.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "Message Main…" }
        return "Message # \(AboveComposerTraySnapshot.truncateLabel(clean, maxLength: AboveComposerTraySnapshot.maxTopicTitleLength))…"
    }

    /// EA scoped composer placeholder (`Message Main · <Topic>`).
    public static func scopedPlaceholder(for topic: Topic?) -> String {
        guard let topic else { return "Message Main…" }
        let clean = topic.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "Message Main…" }
        return "Message Main · \(AboveComposerTraySnapshot.truncateLabel(clean, maxLength: AboveComposerTraySnapshot.maxTopicTitleLength))"
    }
}

public struct ComposerActionButtonsState: Equatable, Sendable {
    public let showStop: Bool
    public let showSend: Bool
    public let sendEnabled: Bool

    public static func compute(
        isStreaming: Bool,
        canSend: Bool,
        dictating: Bool = false,
        isSending: Bool = false
    ) -> ComposerActionButtonsState {
        let showStop = isStreaming
        let showSend = !isStreaming || (canSend && !dictating)
        return ComposerActionButtonsState(
            showStop: showStop,
            showSend: showSend,
            sendEnabled: canSend && !isSending && !dictating
        )
    }
}

public enum ComposerLayoutMetrics: Sendable {
    /// Shared horizontal margins for ComposerView, staged attachments, and SmartQueueTray
    /// so every composer-stack surface stays aligned clear of the folded Duo right rail.
    public static func horizontalMargins(
        posture: ShellPosture,
        foldedTrailingInset: CGFloat
    ) -> (leading: CGFloat, trailing: CGFloat) {
        let leading: CGFloat = posture == .folded ? 12 : (posture.largeType ? 16 : 12)
        let trailing: CGFloat = foldedTrailingInset > 0
            ? foldedTrailingInset
            : (posture == .folded ? 2 : (posture.largeType ? 16 : 12))
        return (leading, trailing)
    }
}

public struct ComposerView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.shellInnerScreen) private var innerScreen
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @Environment(\.scenePhase) private var scenePhase

    @Binding private var draftInjection: DraftInjection?
    @State private var draftBuffer = ComposerDraftBuffer()
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var attachments: [StagedImageAttachment] = []
    @State private var isSending = false
    @State private var isRecording = false
    @State private var isTranscribing = false
    @State private var recorder: AVAudioRecorder?
    @State private var recordingURL: URL?
    @State private var inputFocused = false
    @State private var isKeyboardVisible = false
    @State private var pasteboardHasImage = false
    @State private var showSendMenu = false
    @State private var qaForcePasteChip = false

    public init(draftInjection: Binding<DraftInjection?> = .constant(nil)) {
        self._draftInjection = draftInjection
    }

    public var body: some View {
        VStack(spacing: 6) {
            if !store.visibleQueuedMain.isEmpty {
                SmartQueueTray()
            }

            if let discussing = store.discussingAttentionItem {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(palette.accent)
                    Text("Discussing: \(discussing.title)")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Button {
                        PitchforkHaptics.light()
                        store.clearDiscussingAttention()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 36, height: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear discussing attention item")
                    .accessibilityIdentifier("composer-discuss-clear")
                }
                .padding(.leading, 10)
                .padding(.trailing, 0)
                .frame(minHeight: 36)
                .background(
                    palette.accent.opacity(palette.isDark ? 0.14 : 0.09),
                    in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                        .strokeBorder(palette.accent.opacity(0.32), lineWidth: 0.75)
                )
                .padding(.leading, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).leading)
                .padding(.trailing, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).trailing)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("composer-discuss-chip")
            }

            if !slashSuggestions.isEmpty {
                slashAutocompleteBar
            }

            if let chipLabel = ComposerTopicChip.label(for: store.activeTopic), posture != .folded {
                HStack(spacing: 6) {
                    HStack(spacing: 5) {
                        Text(chipLabel)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                        Button {
                            PitchforkHaptics.light()
                            store.activeTopicId = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 8.5, weight: .bold))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 18, height: 18)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear topic scope")
                    }
                    .padding(.leading, 9)
                    .padding(.trailing, 3)
                    .padding(.vertical, 3)
                    .background(
                        palette.isDark ? Color.white.opacity(0.06) : Color.black.opacity(0.05),
                        in: Capsule()
                    )
                    Spacer()
                }
                .padding(.horizontal, posture.largeType ? 16 : 12)
            }

            if !attachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 10) {
                        ForEach(attachments) { att in
                            ZStack(alignment: .topTrailing) {
                                #if canImport(UIKit)
                                if let uiImage = UIImage(data: att.data) {
                                    Image(uiImage: uiImage)
                                        .resizable()
                                        .scaledToFill()
                                        .frame(width: 62, height: 62)
                                        .clipShape(RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM)
                                                .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                                        )
                                } else {
                                    placeholderThumb
                                }
                                #else
                                placeholderThumb
                                #endif
                                Button {
                                    PitchforkHaptics.light()
                                    attachments.removeAll { $0.id == att.id }
                                } label: {
                                    Image(systemName: "xmark.circle.fill")
                                        .font(.system(size: 20, weight: .semibold))
                                        .symbolRenderingMode(.palette)
                                        .foregroundStyle(.white, Color.black.opacity(0.78))
                                        .frame(width: 36, height: 36)
                                        .contentShape(Circle())
                                }
                                .buttonStyle(.plain)
                                .offset(x: 12, y: -12)
                                .accessibilityLabel("Remove attachment")
                            }
                            .padding(.top, 8)
                            .padding(.trailing, 8)
                        }
                    }
                    .padding(.leading, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).leading)
                    .padding(.trailing, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).trailing)
                    .padding(.top, 2)
                }
            }

            VStack(spacing: 4) {
                if !store.composerPills.isEmpty {
                    composerPillsStrip
                        .padding(.horizontal, 10)
                        .padding(.top, 8)
                }

                #if canImport(UIKit)
                PasteableTextView(
                    draftBuffer: draftBuffer,
                    placeholder: ComposerTopicChip.scopedPlaceholder(for: store.activeTopic),
                    textColor: UIColor(palette.ink),
                    placeholderColor: UIColor(palette.inkMuted),
                    tintColor: UIColor(palette.accent),
                    font: UIFont.preferredFont(forTextStyle: .body),
                    maxLines: PasteableTextSizing.defaultMaxLines,
                    isFocused: $inputFocused,
                    onPasteImages: { pasted in
                        attachPastedImages(pasted)
                    }
                )
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 12)
                .padding(.top, 6)
                #else
                ComposerFallbackTextField(
                    draftBuffer: draftBuffer,
                    placeholder: ComposerTopicChip.scopedPlaceholder(for: store.activeTopic),
                    textColor: palette.ink
                )
                .padding(.horizontal, 12)
                .padding(.top, 10)
                #endif

                let showPasteButton = pasteboardHasImage || qaForcePasteChip
                HStack(spacing: 0) {
                    PhotosPicker(selection: $pickerItems, maxSelectionCount: 4, matching: .images) {
                        Image(systemName: "plus")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .frame(width: 36, height: 36)
                            .background(palette.surfaceHover, in: Circle())
                            .frame(width: 40, height: 44)
                            .contentShape(Circle())
                    }
                    .accessibilityLabel("Attach photos")
                    .onChange(of: pickerItems) { _, items in
                        Task { await loadPickedImages(items) }
                    }

                    if showPasteButton {
                        Button {
                            pasteImageFromClipboard()
                        } label: {
                            Image(systemName: "doc.on.clipboard.fill")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(palette.accent)
                                .frame(width: 36, height: 36)
                                .background(palette.accentSoft, in: Circle())
                                .overlay(Circle().strokeBorder(palette.accent.opacity(0.28), lineWidth: 0.75))
                                .frame(width: 40, height: 44)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Paste image from clipboard")
                        .accessibilityIdentifier("composer-paste-image-button")
                        .transition(.opacity.combined(with: .scale(scale: 0.92)))
                    }

                    Button {
                        PitchforkHaptics.light()
                        store.showModelPicker = true
                    } label: {
                        HStack(spacing: 3) {
                            Text(compactModelLabel)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9, weight: .bold))
                        }
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.horizontal, 8)
                        .frame(minHeight: 36)
                        .background(palette.surfaceHover, in: Capsule())
                        .frame(minHeight: 44)
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .layoutPriority(1)
                    .padding(.leading, 2)
                    .accessibilityLabel("Model: \(shortModelLabel)")

                    Spacer(minLength: 2)

                    if mainContextRatio >= 0.75 {
                        contextRing
                    }

                    Button {
                        Task { await toggleRecording() }
                    } label: {
                        ZStack {
                            if isTranscribing {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: isRecording ? "stop.circle.fill" : "mic")
                                    .font(.system(size: 19, weight: .medium))
                                    .foregroundStyle(isRecording ? palette.danger : palette.inkSecondary)
                                    .symbolEffect(.pulse, isActive: isRecording)
                            }
                        }
                        .frame(width: 34, height: 36)
                        .frame(width: 36, height: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isTranscribing)
                    .accessibilityLabel(isRecording ? "Stop recording" : "Voice dictation")

                    let actionButtons = ComposerActionButtonsState.compute(
                        isStreaming: store.hasVisibleMainActiveTurns,
                        canSend: canSend,
                        dictating: isRecording,
                        isSending: isSending
                    )

                    if actionButtons.showStop {
                        Button {
                            Task { await store.interruptVisibleMain() }
                        } label: {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 13.5, weight: .bold))
                                .foregroundStyle(.white)
                                .frame(width: 38, height: 38)
                                .background(palette.danger, in: Circle())
                                .frame(width: 42, height: 44)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Stop turn")
                        .accessibilityIdentifier("composer-stop-button")
                    }

                    if actionButtons.showSend {
                        if actionButtons.showStop && canSend {
                            splitSendControl(enabled: actionButtons.sendEnabled)
                        } else {
                            Button {
                                Task { await submit(mode: .immediate) }
                            } label: {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 16, weight: .bold))
                                    .foregroundStyle(actionButtons.sendEnabled ? (palette.isDark ? Color.black : Color.white) : Color.white.opacity(0.75))
                                    .frame(width: 38, height: 38)
                                    .background(actionButtons.sendEnabled ? palette.accent : palette.inkMuted.opacity(0.4), in: Circle())
                                    .frame(width: 42, height: 44)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .disabled(!actionButtons.sendEnabled)
                            .accessibilityLabel("Send message")
                            .accessibilityIdentifier("composer-send-button")
                        }
                    }
                }
                .padding(.horizontal, 4)
                .padding(.bottom, 4)
            }
            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusLG, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: PitchforkMetrics.radiusLG, style: .continuous)
                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
            )
            #if DEBUG && canImport(UIKit)
            .background(ComposerDebugMarker(identifier: "composer-card"))
            #endif
            .padding(.leading, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).leading)
            .padding(.trailing, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).trailing)
            .padding(.bottom, resolvedBottomPadding)
        }
        .onAppear {
            refreshPasteboardImageState()
            if store.installedSkills.isEmpty {
                Task { await store.loadSkills() }
            }
            #if DEBUG || targetEnvironment(simulator)
            let args = ProcessInfo.processInfo.arguments
            if DuoLaunchFlags.qaComposerPills && store.composerPills.isEmpty {
                store.addComposerPill(
                    ComposerPillData(
                        kind: .quote,
                        entryId: "e_s_3113",
                        seq: 3113,
                        snippet: "Pin #1 · After: Align trailing gutter (84%, 42% middle-right)"
                    )
                )
                store.addComposerPill(
                    ComposerPillData(
                        kind: .emoji,
                        entryId: "e_s_3117",
                        seq: 3117,
                        snippet: "Multi-image bubbles wrap cleanly",
                        emoji: "👍",
                        label: "Agree"
                    )
                )
                store.addComposerPill(
                    ComposerPillData(
                        kind: .quote,
                        entryId: "e_s_3106",
                        seq: 3106,
                        snippet: "Routine checks live in Ledger"
                    )
                )
            }
            if args.contains("-qaComposerCrowded") {
                qaForcePasteChip = true
                if attachments.isEmpty,
                   let png = StressFixtures.syntheticBlobs[StressFixtures.BlobHashes.attachSingle] {
                    attachments.append(
                        StagedImageAttachment(filename: "qa-shot.png", mimeType: "image/png", data: png)
                    )
                }
                if !draftBuffer.hasContent {
                    draftBuffer.replaceTextExternally("Checking thumb-sized controls on Duo!")
                }
                if store.mainActiveTurns.isEmpty {
                    store.activeTurns["main"] = ActiveTurn(
                        ownerId: "main",
                        provider: "demo",
                        model: "gemini-4-neon-high",
                        startedAt: PitchforkTime.isoString(),
                        streamingText: "Working through the layout check…",
                        thinkingText: "",
                        tools: []
                    )
                }
            }
            if args.contains("-qaKeyboardOpen") {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) {
                    inputFocused = true
                }
            }
            #endif
            if let pending = store.mainDraftInjection {
                applyMainDraft(pending)
            }
        }
        .onChange(of: store.discussingAttentionId) { _, nextId in
            #if DEBUG || targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-qaAttentionDiscuss") { return }
            #endif
            if nextId != nil && !inputFocused {
                inputFocused = true
            }
        }
        .onChange(of: store.composerPills.count) { oldCount, newCount in
            #if DEBUG || targetEnvironment(simulator)
            if DuoLaunchFlags.qaComposerPills { return }
            #endif
            if newCount > oldCount && !inputFocused {
                inputFocused = true
            }
        }
        .onDisappear {
            cleanupDictationRecorder(deleteFile: true)
        }
        .onChange(of: draftInjection) { _, injection in
            guard let injection else { return }
            draftBuffer.replaceTextExternally(injection.applied(to: draftBuffer.text))
            inputFocused = true
            draftInjection = nil
        }
        .onChange(of: store.mainDraftInjection) { _, injection in
            guard let injection else { return }
            applyMainDraft(injection)
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                refreshPasteboardImageState()
            }
        }
        #if canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
            refreshPasteboardImageState()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            isKeyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            isKeyboardVisible = false
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
            isKeyboardVisible = false
        }
        #endif
    }

    private var resolvedBottomPadding: CGFloat {
        if isKeyboardVisible {
            return 8
        }
        if innerScreen {
            return 8
        }
        if posture == .folded {
            // MainChatView ignores container bottom safe area when folded, so 16pt matches
            // the bottom-right Main / Library / Wiki rail pill's 16pt margin cleanly.
            return 16
        }
        return 8
    }

    private var compactModelLabel: String {
        let full = shortModelLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard posture == .folded else { return full }
        // Trim parenthetical effort suffix (e.g. "Gemini Neon (High)" -> "Gemini Neon")
        // so the model name never truncates to "Gemini..." alongside Stop + Split Send.
        if let parenIdx = full.firstIndex(of: "(") {
            let trimmed = String(full[..<parenIdx]).trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty { return trimmed }
        }
        return full
    }

    private var canSend: Bool {
        draftBuffer.hasContent || !attachments.isEmpty || !store.composerPills.isEmpty
    }

    private var composerPillsStrip: some View {
        Group {
            if store.composerPills.count > 4 {
                ScrollView(.vertical, showsIndicators: false) {
                    WrappingChipLayout(horizontalSpacing: 6, verticalSpacing: 6) {
                        ForEach(store.composerPills) { pill in
                            composerPillView(pill)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(minHeight: 36, maxHeight: 112)
            } else {
                WrappingChipLayout(horizontalSpacing: 6, verticalSpacing: 6) {
                    ForEach(store.composerPills) { pill in
                        composerPillView(pill)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer-pills-strip")
    }

    private func composerPillView(_ pill: ComposerPillData) -> some View {
        let isEmoji = pill.kind == .emoji
        let isPin = pill.isVisualPin
        let tintBg: Color = isEmoji ? palette.accentSoft : palette.surfaceHover
        let tintBorder: Color = isEmoji ? palette.accent.opacity(0.32) : palette.lineStrong

        return HStack(spacing: 5) {
            if isEmoji, let emoji = pill.emoji {
                Text(emoji)
                    .font(.system(size: 12))
                if let label = pill.label, !label.isEmpty {
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                }
                if let seq = pill.seq {
                    Text("#\(String(seq))")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(palette.inkSecondary)
                }
            } else {
                Image(systemName: isPin ? "mappin.and.ellipse" : "arrowshape.turn.up.left")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isPin ? palette.accent : palette.inkSecondary)
                if let seq = pill.seq {
                    Text("#\(String(seq))")
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.inkSecondary)
                }
                if !pill.previewText.isEmpty {
                    Text(pill.previewText)
                        .font(.caption)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }

            Button {
                PitchforkHaptics.light()
                withAnimation(.easeOut(duration: 0.14)) {
                    store.removeComposerPill(id: pill.id)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(isEmoji ? "reaction" : "quote") pill")
        }
        .padding(.leading, 10)
        .padding(.trailing, 3)
        .padding(.vertical, 3)
        .frame(minHeight: 36)
        .background(tintBg, in: Capsule())
        .overlay(Capsule().strokeBorder(tintBorder, lineWidth: 0.75))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(pill.accessibleLabel)
    }

    private var shortModelLabel: String {
        store.currentModelDisplayName
    }

    private var placeholderThumb: some View {
        RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS)
            .fill(palette.surfaceHover)
            .frame(width: 52, height: 52)
            .overlay(Image(systemName: "photo").foregroundStyle(palette.inkMuted))
    }

    private var slashSuggestions: [SlashCommandEntry] {
        _ = draftBuffer.syncRevision
        return ComposerSlashAutocomplete.items(
            installedSkills: store.installedSkills,
            extensions: store.extensionsList,
            input: draftBuffer.text
        )
    }

    private var slashAutocompleteBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(slashSuggestions.prefix(8)) { entry in
                    Button {
                        PitchforkHaptics.light()
                        applySlashCommand(entry)
                    } label: {
                        HStack(spacing: 5) {
                            Text(ExtensionTextSanitizer.sanitize(entry.cmd))
                                .font(.system(size: 12, weight: .semibold).monospaced())
                                .foregroundStyle(entry.isSkill ? palette.accent : palette.ink)
                            if !entry.desc.isEmpty {
                                Text(ExtensionTextSanitizer.sanitize(entry.desc))
                                    .font(.system(size: 11))
                                    .foregroundStyle(palette.inkMuted)
                                    .lineLimit(1)
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(palette.surface, in: Capsule())
                        .overlay(
                            Capsule()
                                .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
        }
        .accessibilityIdentifier("composer-slash-autocomplete")
    }

    private func applySlashCommand(_ entry: SlashCommandEntry) {
        switch entry.cmd {
        case "/model":
            _ = draftBuffer.takeText()
            store.showModelPicker = true
        case "/library":
            _ = draftBuffer.takeText()
            store.selectedTab = .library
        case "/wiki":
            _ = draftBuffer.takeText()
            store.selectedTab = .wiki
        case "/ledger":
            _ = draftBuffer.takeText()
            store.mainViewMode = (store.mainViewMode == .ledger) ? .chat : .ledger
        case "/settings":
            _ = draftBuffer.takeText()
            duoNav.pushLibrary(.settings, on: store.selectedTab)
        default:
            if let extId = entry.extensionId, let cmdName = entry.commandName {
                _ = draftBuffer.takeText()
                Task {
                    do {
                        let res = try await store.runExtensionCommand(extId: extId, cmdName: cmdName)
                        if let open = res.openView {
                            duoNav.pushLibrary(
                                .extensionView(extId: open.extensionId, viewId: open.viewId, title: entry.desc),
                                on: store.selectedTab
                            )
                        } else if let out = res.output, !out.isEmpty {
                            store.showToast(ExtensionTextSanitizer.sanitize(out))
                        } else {
                            store.showToast(res.ok ? "Ran \(entry.cmd)" : "Command failed")
                        }
                    } catch {
                        store.showToast("Command failed: \(error.localizedDescription)")
                    }
                }
            } else {
                draftBuffer.replaceTextExternally("\(entry.cmd) ")
                inputFocused = true
            }
        }
    }

    private func splitSendControl(enabled: Bool) -> some View {
        let fgColor: Color = enabled ? (palette.isDark ? Color.black : Color.white) : Color.white.opacity(0.75)
        let dividerColor: Color = enabled && palette.isDark ? Color.black.opacity(0.24) : Color.white.opacity(0.32)
        return HStack(spacing: 0) {
            Button {
                Task { await submit(mode: .immediate) }
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(fgColor)
                    .frame(width: 32, height: 38)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!enabled)
            .accessibilityLabel("Send now")

            Rectangle()
                .fill(dividerColor)
                .frame(width: 1, height: 18)

            Menu {
                Button {
                    Task { await submit(mode: .immediate) }
                } label: {
                    Label("Send now", systemImage: "arrow.up")
                }
                Button {
                    Task { await submit(mode: .queue) }
                } label: {
                    Label("Queue after turn", systemImage: "text.append")
                }
            } label: {
                Image(systemName: "chevron.down")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(fgColor)
                    .frame(width: 23, height: 38)
                    .contentShape(Rectangle())
            }
            .disabled(!enabled)
            .accessibilityLabel("Send options")
        }
        .background(enabled ? palette.accent : palette.inkMuted.opacity(0.4), in: Capsule())
        .frame(minHeight: 44)
        .accessibilityIdentifier("composer-split-send")
    }

    private var mainContextRatio: Double {
        store.mainUsage.fillRatio(
            modelId: store.currentModel,
            catalogContextWindow: store.currentModelContextWindow
        )
    }

    private var contextRing: some View {
        let usage = store.mainUsage
        let ratio = mainContextRatio
        let ringColor: Color = {
            if ratio >= 0.90 { return palette.danger }
            if ratio >= 0.75 { return palette.warning }
            return palette.inkSecondary
        }()
        let label = usage.tooltipText(
            modelId: store.currentModel,
            catalogContextWindow: store.currentModelContextWindow
        )
        return Button {
            PitchforkHaptics.light()
            store.showToast(label)
        } label: {
            ZStack {
                Circle()
                    .stroke(palette.lineStrong, lineWidth: 2)
                Circle()
                    .trim(from: 0, to: ratio)
                    .stroke(ringColor, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 16, height: 16)
            .frame(width: 28, height: 28)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private func applyMainDraft(_ injection: DraftInjection) {
        draftBuffer.replaceTextExternally(injection.applied(to: draftBuffer.text))
        store.mainDraftInjection = nil
        inputFocused = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(220))
            if !inputFocused {
                inputFocused = true
            }
        }
    }

    private func submit(mode: SendMode = .immediate) async {
        let text = draftBuffer.takeText()
        let staged = attachments
        attachments = []
        inputFocused = false
        isSending = true
        defer { isSending = false }
        let succeeded = await store.sendMessage(text: text, attachments: staged, mode: mode)
        if !succeeded {
            let restored = PitchforkStore.mergeRestoredDraftText(failed: text, current: draftBuffer.text)
            if restored != draftBuffer.text {
                draftBuffer.replaceTextExternally(restored)
            }
            if !staged.isEmpty {
                let existingIds = Set(attachments.map(\.id))
                let uniqueStaged = staged.filter { !existingIds.contains($0.id) }
                attachments = uniqueStaged + attachments
            }
        }
    }

    private func loadPickedImages(_ items: [PhotosPickerItem]) async {
        for item in items {
            if let data = try? await item.loadTransferable(type: Data.self) {
                attachments.append(
                    StagedImageAttachment(
                        filename: "photo-\(attachments.count + 1).jpg",
                        mimeType: "image/jpeg",
                        data: data
                    )
                )
            }
        }
        pickerItems = []
    }

    private func attachPastedImages(_ payloads: [PastedImagePayload]) {
        guard !payloads.isEmpty else { return }
        let startIndex = attachments.count + 1
        withAnimation(.spring(duration: 0.22)) {
            for (offset, payload) in payloads.enumerated() {
                let ext = payload.filename.split(separator: ".").last.map(String.init) ?? "jpg"
                attachments.append(
                    StagedImageAttachment(
                        filename: "pasted-image-\(startIndex + offset).\(ext)",
                        mimeType: payload.mimeType,
                        data: payload.data
                    )
                )
            }
        }
    }

    private func pasteImageFromClipboard() {
        #if canImport(UIKit)
        let images = PasteboardImageExtractor.extractImages(from: .general, startIndex: attachments.count + 1)
        guard !images.isEmpty else {
            refreshPasteboardImageState()
            store.showToast("No image on clipboard")
            return
        }
        PitchforkHaptics.light()
        attachPastedImages(images)
        #endif
    }

    private func refreshPasteboardImageState() {
        #if canImport(UIKit)
        let hasImage = PasteboardImageExtractor.pasteboardHasImages(.general)
        if pasteboardHasImage != hasImage {
            withAnimation(.easeOut(duration: 0.16)) {
                pasteboardHasImage = hasImage
            }
        }
        #endif
    }

    private func cleanupDictationRecorder(deleteFile: Bool = true) {
        if let active = recorder {
            active.stop()
            recorder = nil
        }
        isRecording = false
        if deleteFile, let url = recordingURL {
            try? FileManager.default.removeItem(at: url)
            recordingURL = nil
        }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func toggleRecording() async {
        if isRecording {
            let capturedURL = recordingURL
            cleanupDictationRecorder(deleteFile: false)
            recordingURL = nil
            guard let url = capturedURL else { return }
            defer {
                try? FileManager.default.removeItem(at: url)
            }
            guard let data = try? Data(contentsOf: url) else {
                store.showToast("Couldn't read recorded audio")
                return
            }
            isTranscribing = true
            defer { isTranscribing = false }
            if let text = await store.transcribe(audioData: data), !text.isEmpty {
                let current = draftBuffer.text
                draftBuffer.replaceTextExternally(current.isEmpty ? text : "\(current) \(text)")
                PitchforkHaptics.success()
            }
            return
        }

        let granted = await AVAudioApplication.requestRecordPermission()
        guard granted else {
            store.showToast("Microphone permission denied")
            return
        }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playAndRecord, mode: .default)
            try session.setActive(true)
        } catch {
            store.showToast("Couldn't activate microphone: \(error.localizedDescription)")
            return
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("pitchfork-dictation-\(UUID().uuidString).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
        ]
        do {
            let rec = try AVAudioRecorder(url: url, settings: settings)
            guard rec.record() else {
                cleanupDictationRecorder(deleteFile: true)
                try? FileManager.default.removeItem(at: url)
                store.showToast("Couldn't start audio recorder")
                return
            }
            recorder = rec
            recordingURL = url
            isRecording = true
            PitchforkHaptics.light()
        } catch {
            try? FileManager.default.removeItem(at: url)
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            store.showToast("Couldn't start audio recorder: \(error.localizedDescription)")
        }
    }
}

// MARK: - Isolated Non-UIKit Fallback Input

#if !canImport(UIKit)
private struct ComposerFallbackTextField: View {
    let draftBuffer: ComposerDraftBuffer
    let placeholder: String
    let textColor: Color
    @State private var localText = ""

    var body: some View {
        TextField(placeholder, text: $localText, axis: .vertical)
            .font(.subheadline)
            .foregroundStyle(textColor)
            .textInputAutocapitalization(.sentences)
            .autocorrectionDisabled(false)
            .lineLimit(1...6)
            .onChange(of: localText) { _, newValue in
                draftBuffer.updateText(newValue)
            }
            .onChange(of: draftBuffer.syncRevision) { _, _ in
                if localText != draftBuffer.text {
                    localText = draftBuffer.text
                }
            }
    }
}
#endif

#if DEBUG && canImport(UIKit)
private struct ComposerDebugMarker: UIViewRepresentable {
    let identifier: String
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        view.accessibilityElementsHidden = true
        view.accessibilityIdentifier = identifier
        return view
    }
    func updateUIView(_ uiView: UIView, context: Context) {
        uiView.accessibilityIdentifier = identifier
    }
}
#endif

// MARK: - Smart Queue Tray

struct SmartQueueTray: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @State private var expanded = true

    private var groups: [QueueDisplayGroup] {
        QueueDisplayGroup.build(from: store.visibleQueuedMain)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.spring(duration: 0.22)) { expanded.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .bold))
                    Text("\(store.visibleQueuedMain.count) queued")
                        .font(.caption2.weight(.semibold))
                        .tabularDigits()
                    Spacer()
                }
                .foregroundStyle(palette.inkMuted)
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(spacing: 5) {
                    ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
                        queueGroupRow(group: group, index: index, total: groups.count)
                    }
                }
            }
        }
        .padding(10)
        .background(palette.surface.opacity(0.9), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD))
        .overlay(
            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD)
                .strokeBorder(palette.line, lineWidth: 0.75)
        )
        .padding(.leading, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).leading)
        .padding(.trailing, ComposerLayoutMetrics.horizontalMargins(posture: posture, foldedTrailingInset: foldedTrailingInset).trailing)
        .padding(.top, 6)
    }

    private func queueGroupRow(group: QueueDisplayGroup, index: Int, total: Int) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(group.items) { item in
                HStack(spacing: 8) {
                    Text(item.text)
                        .font(.caption)
                        .foregroundStyle(palette.ink)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)

                    if let first = group.items.first, first.id == item.id {
                        Button {
                            Task { await store.sendQueuedNow(item) }
                        } label: {
                            Text("Send")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(palette.accentSoft, in: Capsule())
                                .foregroundStyle(palette.accent)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            HStack(spacing: 6) {
                if group.isBatch, let gid = group.groupId {
                    Text("Batch (\(group.items.count))")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                    Button("Ungroup") {
                        Task { await store.ungroupQueue(groupId: gid) }
                    }
                    .font(.caption2)
                    .foregroundStyle(palette.accent)
                    .buttonStyle(.plain)
                }

                if let decision = group.primaryDecision, let badge = decision.badgeLabel {
                    Text(badge)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(decision.action == "would_fork" ? palette.warning.opacity(0.18) : palette.surfaceHover, in: Capsule())
                        .foregroundStyle(decision.action == "would_fork" ? palette.warning : palette.inkSecondary)
                    if decision.action == "would_fork", let first = group.items.first {
                        Button("Fork now") {
                            Task { await store.forkQueuedNow(first) }
                        }
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .buttonStyle(.plain)
                    }
                }

                Spacer()

                if index > 0 {
                    Button {
                        moveGroup(at: index, direction: -1)
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Move up")
                }

                if index + 1 < total {
                    Button {
                        moveGroup(at: index, direction: 1)
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Move down")
                }

                if !group.isBatch && index + 1 < total {
                    Button {
                        let ids = group.items.map(\.id) + groups[index + 1].items.map(\.id)
                        Task { await store.groupQueued(ids: ids) }
                    } label: {
                        Image(systemName: "link")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Group with next")
                }

                if let first = group.items.first {
                    Button {
                        Task { await store.deleteQueued(first) }
                    } label: {
                        Image(systemName: "trash")
                            .font(.system(size: 10))
                            .foregroundStyle(palette.danger)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Delete queued message")
                }
            }
        }
        .padding(8)
        .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
    }

    private func moveGroup(at index: Int, direction: Int) {
        let visible = groups
        let target = index + direction
        guard index >= 0, index < visible.count, target >= 0, target < visible.count else { return }
        let sourceKey = visible[index].key
        let targetKey = visible[target].key
        var fullGroups = QueueDisplayGroup.build(from: store.queuedMain)
        guard let fullFrom = fullGroups.firstIndex(where: { $0.key == sourceKey }),
              let fullTo = fullGroups.firstIndex(where: { $0.key == targetKey }) else { return }
        fullGroups.swapAt(fullFrom, fullTo)
        let flatIds = fullGroups.flatMap { $0.items.map(\.id) }
        Task { await store.reorderQueue(orderedIds: flatIds) }
    }
}
