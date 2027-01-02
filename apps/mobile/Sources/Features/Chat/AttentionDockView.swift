import SwiftUI

// MARK: - Compact Above-Composer Attention Dock (Slice 3)

/// Unified above-composer Attention Dock capped at `<= 124pt` when folded (`466×678`).
/// Replaces bloated inline approval cards and ephemeral `::next{reply}` bars with one calm,
/// explicit-ACK queue supporting `decision`, `approval`, `secret`, and `notice`.
public struct AttentionDockView: View {
    public static let foldedCollapsedMaxHeight: CGFloat = 124

    public let onDiscuss: (AttentionItem) -> Void
    public let onJumpToSeq: (Int) -> Void

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @Environment(\.openURL) private var openURL

    @State private var showExpandSheet = false
    /// Masked secret drafts strictly keyed by stable `item.id` (never array index).
    /// Cleared on submit, dismiss, disappear, or server switch.
    @State private var secretDrafts: [String: String] = [:]

    public init(
        onDiscuss: @escaping (AttentionItem) -> Void,
        onJumpToSeq: @escaping (Int) -> Void
    ) {
        self.onDiscuss = onDiscuss
        self.onJumpToSeq = onJumpToSeq
    }

    public var body: some View {
        let scoped = store.scopedAttentionQueue
        let visible = scoped.visible
        let otherCount = scoped.otherProjectsCount
        let isFolded = posture == .folded
        let margins = ComposerLayoutMetrics.horizontalMargins(
            posture: posture,
            foldedTrailingInset: foldedTrailingInset
        )

        Group {
            if let current = resolvedCurrent(in: visible) {
                let currentIndex = visible.firstIndex(where: { $0.id == current.id }) ?? 0
                VStack(alignment: .leading, spacing: 3) {
                    dockHeader(
                        item: current,
                        index: currentIndex,
                        total: visible.count,
                        otherProjectsCount: otherCount
                    )

                    dockTitleRow(item: current)

                    dockActionRow(item: current)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity, maxHeight: isFolded ? Self.foldedCollapsedMaxHeight : nil, alignment: .leading)
                .background(
                    palette.isDark ? Color.white.opacity(0.045) : Color.black.opacity(0.032),
                    in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 0.75)
                )
                .padding(.leading, margins.leading)
                .padding(.trailing, margins.trailing)
                .padding(.top, 6)
                .padding(.bottom, 2)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("attention-dock")
            } else if otherCount > 0 {
                Button {
                    PitchforkHaptics.light()
                    store.clearTopicScope()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "bell")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                        Text("\(otherCount) waiting in other projects")
                            .font(.caption.weight(.medium))
                            .tabularDigits()
                            .foregroundStyle(palette.inkSecondary)
                        Spacer(minLength: 4)
                        Text("Show all")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.accent)
                    }
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 34)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.leading, margins.leading)
                .padding(.trailing, margins.trailing)
                .padding(.top, 4)
                .accessibilityIdentifier("attention-dock-other-projects")
            }
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            // Purge every in-memory secret draft immediately on server switch or disconnect.
            secretDrafts.removeAll()
        }
        .onChange(of: store.openAttentionItems.map(\.id)) { _, openIds in
            let validIds = Set(openIds)
            secretDrafts = secretDrafts.filter { validIds.contains($0.key) }
        }
        .onDisappear {
            secretDrafts.removeAll()
        }
        .onAppear {
            #if DEBUG || targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("-qaAttentionExpanded"), !visible.isEmpty {
                showExpandSheet = true
            }
            #endif
        }
        .sheet(isPresented: $showExpandSheet) {
            AttentionQueueSheet(
                items: visible,
                otherProjectsCount: otherCount,
                secretDrafts: $secretDrafts,
                onDiscuss: { item in
                    showExpandSheet = false
                    onDiscuss(item)
                },
                onJumpToSeq: { seq in
                    showExpandSheet = false
                    onJumpToSeq(seq)
                }
            )
        }
    }

    private func resolvedCurrent(in visible: [AttentionItem]) -> AttentionItem? {
        guard !visible.isEmpty else { return nil }
        if let activeId = store.activeAttentionId,
           let match = visible.first(where: { $0.id == activeId }) {
            return match
        }
        return visible.first
    }

    private func dockHeader(
        item: AttentionItem,
        index: Int,
        total: Int,
        otherProjectsCount: Int
    ) -> some View {
        let headerLabel: String = {
            var parts: [String] = []
            if item.urgent { parts.append("Urgent") }
            parts.append(item.kind.label)
            if total > 1 {
                parts.append("\(index + 1) of \(total)")
            } else if otherProjectsCount > 0 {
                parts.append("+\(otherProjectsCount) other")
            }
            return parts.joined(separator: " · ")
        }()

        return HStack(spacing: 4) {
            HStack(spacing: 5) {
                Circle()
                    .fill(statusDotColor(for: item))
                    .frame(width: 6, height: 6)
                Text(headerLabel)
                    .font(.caption2.weight(.semibold))
                    .tabularDigits()
                    .foregroundStyle(item.urgent ? palette.warning : palette.inkSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            if total > 1 {
                HStack(spacing: 4) {
                    Button {
                        store.cycleAttention(delta: -1)
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minWidth: 36, minHeight: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Previous attention item")

                    Button {
                        store.cycleAttention(delta: 1)
                    } label: {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(minWidth: 36, minHeight: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Next attention item")
                }
            }

            Button {
                PitchforkHaptics.light()
                showExpandSheet = true
            } label: {
                Text(total > 1 ? "All" : "Details")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 8)
                    .frame(minWidth: 36, minHeight: 32)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Expand attention queue")
            .accessibilityIdentifier("attention-dock-expand")
        }
        .frame(height: 28)
    }

    @ViewBuilder
    private func dockTitleRow(item: AttentionItem) -> some View {
        let subtitle: String? = {
            if item.kind == .secret, let name = item.secretMeta?.name, !name.isEmpty {
                return name
            }
            let trimmed = item.body.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }()

        let content = VStack(alignment: .leading, spacing: 1) {
            Text(item.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            if let subtitle {
                Text(subtitle)
                    .font(item.kind == .secret ? .caption2.monospaced() : .caption2)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)

        if let seq = item.anchorEntrySeq {
            Button {
                PitchforkHaptics.light()
                onJumpToSeq(seq)
            } label: {
                HStack(spacing: 4) {
                    content
                    Image(systemName: "arrow.up.left")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(palette.inkMuted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Jumps to message #\(seq)")
        } else {
            content
        }
    }

    @ViewBuilder
    private func dockActionRow(item: AttentionItem) -> some View {
        let isBusy = store.busyAttentionIds.contains(item.id)
        let isFolded = posture == .folded

        switch item.kind {
        case .secret:
            HStack(spacing: isFolded ? 5 : 6) {
                SecureField(
                    isFolded ? "Secret value…" : "Paste secret value…",
                    text: secretBinding(for: item.id)
                )
                .id(item.id)
                .textContentType(.password)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.caption)
                .foregroundStyle(palette.ink)
                .padding(.horizontal, isFolded ? 8 : 10)
                .frame(minWidth: isFolded ? 104 : 140, minHeight: 40)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                        .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                )
                .disabled(isBusy)
                .accessibilityIdentifier("attention-secret-field")

                dockButton(
                    label: "Save",
                    style: .primary,
                    disabled: isBusy || (secretDrafts[item.id] ?? "").isEmpty,
                    accessibilityId: "attention-secret-save",
                    horizontalPadding: isFolded ? 9 : 12
                ) {
                    submitSecret(for: item.id)
                }

                if isFolded {
                    dockIconButton(
                        systemImage: "bubble.left",
                        accessibilityLabel: "Discuss",
                        disabled: isBusy,
                        accessibilityId: "attention-discuss"
                    ) {
                        onDiscuss(item)
                    }
                } else {
                    dockButton(
                        label: "Discuss",
                        style: .subtle,
                        disabled: isBusy,
                        accessibilityId: "attention-discuss"
                    ) {
                        onDiscuss(item)
                    }
                }

                dockButton(
                    label: "Cancel",
                    style: .subtle,
                    disabled: isBusy,
                    accessibilityId: "attention-cancel",
                    horizontalPadding: isFolded ? 8 : 10
                ) {
                    cancelSecret(for: item.id)
                }
            }
            .frame(minHeight: 44)

        case .approval:
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    dockButton(label: "Allow", style: .primary, disabled: isBusy, accessibilityId: "attention-approve-allow") {
                        Task { await store.approveAttention(id: item.id, decision: "allow") }
                    }
                    dockButton(label: "Session", style: .neutral, disabled: isBusy, accessibilityId: "attention-approve-session") {
                        Task { await store.approveAttention(id: item.id, decision: "allow_session") }
                    }
                    dockButton(label: "Deny", style: .danger, disabled: isBusy, accessibilityId: "attention-approve-deny") {
                        Task { await store.approveAttention(id: item.id, decision: "deny") }
                    }
                    dockButton(label: "Discuss", style: .subtle, disabled: isBusy, accessibilityId: "attention-discuss") {
                        onDiscuss(item)
                    }
                }
            }
            .frame(minHeight: 44)

        case .decision:
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if let options = item.options, !options.isEmpty {
                        ForEach(options) { opt in
                            let style: DockButtonStyle = opt.style == .primary ? .primary : (opt.style == .danger ? .danger : .neutral)
                            dockButton(label: opt.label, style: style, disabled: isBusy, accessibilityId: "attention-option-\(opt.id)") {
                                Task { await store.answerAttention(id: item.id, optionId: opt.id) }
                            }
                        }
                    }
                    dockButton(label: "Discuss", style: .subtle, disabled: isBusy, accessibilityId: "attention-discuss") {
                        onDiscuss(item)
                    }
                    dockButton(label: "Dismiss", style: .subtle, disabled: isBusy, accessibilityId: "attention-cancel") {
                        Task { _ = await store.cancelAttention(id: item.id) }
                    }
                }
            }
            .frame(minHeight: 44)

        case .notice:
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if let action = item.action {
                        dockButton(label: action.label, style: .primary, disabled: isBusy, accessibilityId: "attention-notice-action") {
                            Task {
                                let result = await store.performAttentionAction(id: item.id)
                                if result.ok, case .openURL(let url) = result.effect {
                                    openURL(url)
                                }
                            }
                        }
                    }
                    dockButton(label: "Discuss", style: .subtle, disabled: isBusy, accessibilityId: "attention-discuss") {
                        onDiscuss(item)
                    }
                    if item.allowsAck {
                        dockButton(label: "Got it", style: .neutral, disabled: isBusy, accessibilityId: "attention-ack") {
                            Task { await store.ackAttention(id: item.id) }
                        }
                    }
                }
            }
            .frame(minHeight: 44)
        }
    }

    private func secretBinding(for itemId: String) -> Binding<String> {
        Binding(
            get: { secretDrafts[itemId] ?? "" },
            set: { secretDrafts[itemId] = $0 }
        )
    }

    private func cancelSecret(for itemId: String) {
        // Clear any in-progress draft immediately before sending the cancel request.
        secretDrafts.removeValue(forKey: itemId)
        Task { _ = await store.cancelAttention(id: itemId) }
    }

    private func submitSecret(for itemId: String) {
        let value = secretDrafts[itemId] ?? ""
        guard !value.isEmpty else { return }
        secretDrafts.removeValue(forKey: itemId)
        Task {
            let ok = await store.fulfillAttentionSecret(id: itemId, value: value)
            if !ok {
                // Keep UI clean and never retain raw failed secrets across screens;
                // user re-enters on retry if needed.
                secretDrafts.removeValue(forKey: itemId)
            }
        }
    }

    private func statusDotColor(for item: AttentionItem) -> Color {
        if item.urgent { return palette.warning }
        switch item.kind {
        case .approval: return palette.warning
        case .secret: return palette.accent
        case .decision: return palette.accent
        case .notice: return palette.inkSecondary
        }
    }

    private enum DockButtonStyle {
        case primary
        case neutral
        case danger
        case subtle
    }

    private static let darkDangerInk = Color(red: 0.965, green: 0.580, blue: 0.561) // #F6948F >= 6.7:1 on dark card

    private func dockButton(
        label: String,
        style: DockButtonStyle,
        disabled: Bool,
        accessibilityId: String,
        horizontalPadding: CGFloat? = nil,
        action: @escaping () -> Void
    ) -> some View {
        let bg: Color = {
            if disabled && style == .primary { return palette.surfaceHover }
            switch style {
            case .primary: return palette.accent
            case .danger: return palette.danger.opacity(palette.isDark ? 0.11 : 0.10)
            case .neutral: return palette.surfaceHover
            case .subtle: return Color.clear
            }
        }()
        let fg: Color = {
            if disabled && style == .primary { return palette.inkSecondary }
            switch style {
            case .primary: return palette.isDark ? palette.bg : .white
            case .danger: return palette.isDark ? Self.darkDangerInk : palette.danger
            case .neutral: return palette.ink
            case .subtle: return palette.inkSecondary
            }
        }()
        let border: Color = {
            if disabled && style == .primary { return palette.lineStrong }
            switch style {
            case .primary: return Color.clear
            case .danger: return (palette.isDark ? Self.darkDangerInk : palette.danger).opacity(0.45)
            case .neutral: return palette.lineStrong
            case .subtle: return palette.line
            }
        }()
        let padX = horizontalPadding ?? (style == .subtle ? 10 : 12)

        return Button {
            guard !disabled else { return }
            action()
        } label: {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(fg)
                .lineLimit(1)
                .padding(.horizontal, padX)
                .frame(minWidth: 44, minHeight: 36)
                .background(bg, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                        .strokeBorder(border, lineWidth: border == .clear ? 0 : 0.75)
                )
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(accessibilityId)
        .accessibilityValue(disabled ? "Disabled" : "")
    }

    private func dockIconButton(
        systemImage: String,
        accessibilityLabel: String,
        disabled: Bool,
        accessibilityId: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            guard !disabled else { return }
            action()
        } label: {
            Image(systemName: systemImage)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(palette.inkSecondary)
                .frame(minWidth: 40, minHeight: 36)
                .background(Color.clear, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 0.75)
                )
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier(accessibilityId)
        .accessibilityValue(disabled ? "Disabled" : "")
    }
}

// MARK: - Expanded Attention Queue Sheet

struct AttentionQueueSheet: View {
    private static let darkDangerInk = Color(red: 0.965, green: 0.580, blue: 0.561)

    let items: [AttentionItem]
    let otherProjectsCount: Int
    @Binding var secretDrafts: [String: String]
    let onDiscuss: (AttentionItem) -> Void
    let onJumpToSeq: (Int) -> Void

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Waiting on you")
                    .font(.headline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Spacer()
                Button {
                    PitchforkHaptics.light()
                    dismiss()
                } label: {
                    Text("Done")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 14)
                        .frame(minWidth: 44, minHeight: 36)
                        .background(palette.surfaceHover, in: Capsule())
                        .overlay(Capsule().strokeBorder(palette.lineStrong, lineWidth: 0.75))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("attention-sheet-done")
            }
            .padding(.horizontal, 16)
            .padding(.top, 16)
            .padding(.bottom, 10)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if otherProjectsCount > 0 {
                        Button {
                            PitchforkHaptics.light()
                            store.clearTopicScope()
                        } label: {
                            HStack(spacing: 6) {
                                Text("\(otherProjectsCount) more waiting in other projects")
                                    .font(.caption)
                                    .foregroundStyle(palette.inkSecondary)
                                Spacer()
                                Text("Show all")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(palette.accent)
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM))
                        }
                        .buttonStyle(.plain)
                    }

                    ForEach(items) { item in
                        expandedCard(item)
                    }

                    if items.isEmpty {
                        Text("Nothing waiting on you.")
                            .font(.subheadline)
                            .foregroundStyle(palette.inkMuted)
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 32)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
                .padding(.bottom, 20)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(palette.bgElevated.ignoresSafeArea())
        // Override folded Duo's inherited trailing rail safe area so sheet header & cards align symmetrically.
        .ignoresSafeArea(.container, edges: .trailing)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .preferredColorScheme(palette.isDark ? .dark : .light)
    }

    private func expandedCard(_ item: AttentionItem) -> some View {
        let isBusy = store.busyAttentionIds.contains(item.id)
        let saveDisabled = isBusy || (secretDrafts[item.id] ?? "").isEmpty

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: item.kind.systemImage)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(item.urgent ? palette.warning : palette.inkSecondary)
                Text(item.urgent ? "Urgent · \(item.kind.label)" : item.kind.label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(item.urgent ? palette.warning : palette.inkSecondary)
                Spacer()
                if let seq = item.anchorEntrySeq {
                    Button {
                        onJumpToSeq(seq)
                    } label: {
                        Text(verbatim: "Jump #\(seq)")
                            .font(.caption2.weight(.semibold))
                            .tabularDigits()
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 8)
                            .frame(minHeight: 36)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("attention-sheet-jump-\(seq)")
                }
                Text(PitchforkTime.compactAge(since: item.createdAt))
                    .font(.caption2)
                    .tabularDigits()
                    .foregroundStyle(palette.inkMuted)
            }

            Text(item.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)

            if !item.body.isEmpty {
                Text(item.body)
                    .font(.caption)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if item.kind == .secret, let meta = item.secretMeta {
                Text("Vault key: \(meta.name)\(meta.envFile.map { " · \($0)" } ?? "")")
                    .font(.caption2.monospaced())
                    .foregroundStyle(palette.inkSecondary)
                HStack(spacing: 8) {
                    SecureField("Paste secret value…", text: Binding(
                        get: { secretDrafts[item.id] ?? "" },
                        set: { secretDrafts[item.id] = $0 }
                    ))
                    .id(item.id)
                    .textContentType(.password)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.subheadline)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 44)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                    .overlay(RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS).strokeBorder(palette.lineStrong, lineWidth: 0.75))

                    Button {
                        guard !saveDisabled else { return }
                        let val = secretDrafts[item.id] ?? ""
                        secretDrafts.removeValue(forKey: item.id)
                        guard !val.isEmpty else { return }
                        Task { _ = await store.fulfillAttentionSecret(id: item.id, value: val) }
                    } label: {
                        Text("Save secret")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .background(saveDisabled ? palette.surfaceHover : palette.accent, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                            .foregroundStyle(saveDisabled ? palette.inkSecondary : (palette.isDark ? palette.bg : .white))
                            .overlay(
                                RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS)
                                    .strokeBorder(saveDisabled ? palette.lineStrong : .clear, lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(saveDisabled ? "Disabled" : "")
                }
            }

            WrappingChipLayout(horizontalSpacing: 8, verticalSpacing: 8) {
                if item.kind == .approval {
                    sheetActionButton("Allow", primary: true, disabled: isBusy) {
                        Task { _ = await store.approveAttention(id: item.id, decision: "allow") }
                    }
                    sheetActionButton("Allow session", disabled: isBusy) {
                        Task { _ = await store.approveAttention(id: item.id, decision: "allow_session") }
                    }
                    sheetActionButton("Deny", danger: true, disabled: isBusy) {
                        Task { _ = await store.approveAttention(id: item.id, decision: "deny") }
                    }
                } else if item.kind == .decision, let options = item.options {
                    ForEach(options) { opt in
                        sheetActionButton(opt.label, primary: opt.style == .primary, danger: opt.style == .danger, disabled: isBusy) {
                            Task { await store.answerAttention(id: item.id, optionId: opt.id) }
                        }
                    }
                } else if item.kind == .notice, let action = item.action {
                    sheetActionButton(action.label, primary: true, disabled: isBusy) {
                        Task {
                            let result = await store.performAttentionAction(id: item.id)
                            if result.ok, case .openURL(let url) = result.effect {
                                openURL(url)
                            }
                        }
                    }
                }

                sheetActionButton("Discuss", disabled: isBusy) {
                    onDiscuss(item)
                }

                if item.kind == .secret {
                    sheetActionButton("Cancel", disabled: isBusy) {
                        secretDrafts.removeValue(forKey: item.id)
                        Task { _ = await store.cancelAttention(id: item.id) }
                    }
                } else if item.kind == .decision {
                    sheetActionButton("Dismiss", disabled: isBusy) {
                        Task { _ = await store.cancelAttention(id: item.id) }
                    }
                } else if item.kind == .notice && item.allowsAck {
                    sheetActionButton("Got it", disabled: isBusy) {
                        Task { _ = await store.ackAttention(id: item.id) }
                    }
                }
            }
        }
        .padding(13)
        .background(palette.elevatedCardFill, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                .strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75)
        )
    }

    private func sheetActionButton(
        _ label: String,
        primary: Bool = false,
        danger: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        let fg: Color = primary
            ? (palette.isDark ? palette.bg : .white)
            : (danger ? (palette.isDark ? Self.darkDangerInk : palette.danger) : palette.ink)
        let bg: Color = primary
            ? palette.accent
            : (danger ? palette.danger.opacity(palette.isDark ? 0.11 : 0.10) : palette.surfaceHover)
        let border: Color = danger
            ? (palette.isDark ? Self.darkDangerInk : palette.danger).opacity(0.45)
            : (primary ? .clear : palette.lineStrong)

        return Button {
            guard !disabled else { return }
            action()
        } label: {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(fg)
                .padding(.horizontal, 12)
                .frame(minWidth: 44, minHeight: 44)
                .background(bg, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                        .strokeBorder(border, lineWidth: primary ? 0 : 0.75)
                )
        }
        .buttonStyle(.plain)
        .accessibilityValue(disabled ? "Disabled" : "")
    }
}

// MARK: - Inline Transcript Anchor Card (Zero Duplicate Action Buttons)

/// Compact inline anchor rendered inside chat scrollback for `kind == "attention"` ledger entries.
/// Shows `"In queue above"` when still open, or collapses to a single muted audit line once resolved.
struct AttentionAnchorCardView: View {
    let item: AttentionItem?
    let timelineItem: TimelineItem
    let onFocusDock: (String) -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        let isOpen = (timelineItem.attentionStatus == "opened" || timelineItem.attentionStatus == "open") && (item?.isOpen ?? false)

        if isOpen, let openItem = item {
            Button {
                PitchforkHaptics.light()
                onFocusDock(openItem.id)
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(openItem.urgent ? palette.warning : palette.accent)
                        .frame(width: 6, height: 6)
                    Text(openItem.kind.label)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.inkSecondary)
                    Text(openItem.title)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Text("In queue above")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.accent)
                    Text(timelineItem.timeLabel)
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                .background(
                    palette.isDark ? Color.white.opacity(0.035) : Color.black.opacity(0.025),
                    in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 0.75)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("attention-anchor-open")
        } else {
            let summary = timelineItem.attentionResolution ?? item?.resolutionSummary ?? timelineItem.attentionStatus?.capitalized ?? "Resolved"
            HStack(spacing: 6) {
                Circle()
                    .fill(palette.inkMuted.opacity(0.5))
                    .frame(width: 5, height: 5)
                Text("\(summary) · \(timelineItem.text)")
                    .font(.caption2)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Text(timelineItem.timeLabel)
                    .font(.caption2)
                    .tabularDigits()
                    .foregroundStyle(palette.inkMuted)
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("attention-anchor-resolved")
        }
    }
}
