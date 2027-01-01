import SwiftUI

// MARK: - Pinned ::next Decision Choices

/// Active unanswered `reply` / `do` decision chips extracted from the latest unanswered
/// assistant turn so they live in one fixed slot above the composer instead of in scrollback.
public struct PinnedNextChoices: Equatable, Sendable {
    public let sourceEntryId: String
    public let sourceSeq: Int
    public let reply: [String]
    public let ask: [String]

    public var isEmpty: Bool { reply.isEmpty && ask.isEmpty }

    public init(sourceEntryId: String, sourceSeq: Int, reply: [String], ask: [String]) {
        self.sourceEntryId = sourceEntryId
        self.sourceSeq = sourceSeq
        self.reply = reply
        self.ask = ask
    }

    /// Returns the active unanswered decision chips after the latest human message.
    /// Stops at the first `.user` item so answered decisions never linger.
    /// A later prose-only assistant update does not erase an unanswered decision;
    /// a newer assistant decision supersedes it.
    public static func active(
        in items: [TimelineItem],
        dismissedEntryIds: Set<String> = [],
        directiveLookup: (String) -> NextDirective? = { NextDirective.parse(in: $0) }
    ) -> PinnedNextChoices? {
        for item in items.reversed() {
            if item.kind == .user { return nil }
            guard item.kind == .assistant else { continue }
            guard let directive = directiveLookup(item.text),
                  !directive.reply.isEmpty || !directive.ask.isEmpty
            else { continue }
            guard !dismissedEntryIds.contains(item.entryId) else { return nil }
            return PinnedNextChoices(
                sourceEntryId: item.entryId,
                sourceSeq: item.seq,
                reply: directive.reply,
                ask: directive.ask
            )
        }
        return nil
    }

    /// Returns the entry ID of the latest unanswered assistant turn that contains `btw` notes.
    /// Older `btw` notes before a newer user message are hidden from scrollback.
    public static func latestUnansweredBtwEntryId(
        in items: [TimelineItem],
        directiveLookup: (String) -> NextDirective? = { NextDirective.parse(in: $0) }
    ) -> String? {
        for item in items.reversed() {
            if item.kind == .user { return nil }
            guard item.kind == .assistant else { continue }
            if let directive = directiveLookup(item.text), !directive.notes.isEmpty {
                return item.entryId
            }
        }
        return nil
    }
}

// MARK: - Timeline Declutter Helpers

public enum ChatTimelineDeclutter {
    /// Default quiet gap (15 minutes) before inserting a centered timestamp divider.
    public static let defaultTimeGapSeconds: TimeInterval = 15 * 60

    /// Settled tool-call summary tombstones are hidden in Main chat once a turn settles;
    /// live tool activity renders inside `ActiveTurnBubble` and full traces live in the context menu.
    public static func shouldShowToolTombstone(for item: TimelineItem) -> Bool {
        false
    }

    /// Collapses `thread_fork` + `thread_land` / `thread_discard` sharing the same `threadId`
    /// into one single inline row positioned at the fork and updated with the settled outcome.
    /// Standalone land/discard items whose fork is outside the loaded window are preserved.
    public static func mergeWorkerItems(_ items: [TimelineItem]) -> [TimelineItem] {
        var result: [TimelineItem] = []
        result.reserveCapacity(items.count)
        var forkIndexByThreadId: [String: Int] = [:]

        for item in items {
            switch item.kind {
            case .threadFork:
                let tid = item.threadId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !tid.isEmpty {
                    forkIndexByThreadId[tid] = result.count
                }
                result.append(item)

            case .threadLand, .threadDiscard:
                let tid = item.threadId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !tid.isEmpty, let forkIdx = forkIndexByThreadId[tid] {
                    let fork = result[forkIdx]
                    let settledText = item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? fork.text
                        : item.text
                    let resolvedTitle: String? = {
                        let ft = fork.threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        if !ft.isEmpty && ft != "Worker" { return fork.threadTitle }
                        return item.threadTitle ?? fork.threadTitle
                    }()
                    var mergedItem = TimelineItem(
                        key: fork.key,
                        seq: fork.seq,
                        entryId: fork.entryId,
                        kind: item.kind,
                        text: settledText,
                        at: item.at,
                        timeLabel: item.timeLabel,
                        provider: fork.provider,
                        model: fork.model,
                        toolCalls: fork.toolCalls,
                        traceRef: fork.traceRef,
                        attachmentBlobs: fork.attachmentBlobs,
                        threadId: fork.threadId,
                        threadTitle: resolvedTitle,
                        threadGoal: fork.threadGoal,
                        approvalId: fork.approvalId,
                        approvalStatus: fork.approvalStatus,
                        wikiPaths: fork.wikiPaths,
                        replyToEntryId: fork.replyToEntryId,
                        replyToSeq: fork.replyToSeq,
                        replyPreview: fork.replyPreview,
                        topicId: fork.topicId ?? item.topicId,
                        topicTitle: fork.topicTitle ?? item.topicTitle,
                        showTopicPill: fork.showTopicPill,
                        tag: fork.tag
                    )
                    var seqs = fork.memberSeqs.isEmpty ? [fork.seq] : fork.memberSeqs
                    if !seqs.contains(item.seq) {
                        seqs.append(item.seq)
                    }
                    mergedItem.memberSeqs = seqs
                    result[forkIdx] = mergedItem
                } else {
                    result.append(item)
                }

            default:
                result.append(item)
            }
        }
        return result
    }

    /// Returns `true` only when there is a meaningful time gap or a new calendar day
    /// between consecutive visible timeline items.
    public static func shouldShowTimeSeparator(
        previousAt: String?,
        currentAt: String,
        gapSeconds: TimeInterval = defaultTimeGapSeconds,
        calendar: Calendar = .current
    ) -> Bool {
        guard let currDate = PitchforkTime.parse(currentAt) else { return false }
        guard let previousAt, let prevDate = PitchforkTime.parse(previousAt) else { return true }
        if !calendar.isDate(prevDate, inSameDayAs: currDate) {
            return true
        }
        return currDate.timeIntervalSince(prevDate) >= gapSeconds
    }

    public static func timeSeparatorLabel(
        for isoString: String,
        now: Date = Date(),
        calendar: Calendar = .current
    ) -> String {
        guard let date = PitchforkTime.parse(isoString) else { return "" }
        let clock = PitchforkTime.clockLabel(isoString)
        if calendar.isDate(date, inSameDayAs: now) {
            return clock
        }
        if calendar.isDateInYesterday(date) {
            return "Yesterday \(clock)"
        }
        let day = date.formatted(.dateTime.month(.abbreviated).day())
        return "\(day), \(clock)"
    }
}

// MARK: - Pinned Choices Bar View

/// Single calm, horizontally scrollable row pinned above the composer holding the
/// active unanswered `reply` / `do` chips with a quiet dismiss button.
struct PinnedNextChoicesBar: View {
    let choices: PinnedNextChoices
    let onSelectDraft: (String) -> Void
    let onDismiss: () -> Void

    @Environment(\.palette) private var palette
    @State private var hasTrailingOverflow = false

    var body: some View {
        HStack(spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 7) {
                    ForEach(choices.reply, id: \.self) { item in
                        chip(item, isAsk: false)
                    }
                    ForEach(choices.ask, id: \.self) { item in
                        chip(item, isAsk: true)
                    }
                }
                .padding(.leading, 12)
                .padding(.trailing, 20)
                .padding(.vertical, 6)
            }
            .onScrollGeometryChange(for: Bool.self) { geo in
                let maxOffset = max(0, geo.contentSize.width - geo.containerSize.width)
                return maxOffset > 2 && geo.contentOffset.x < maxOffset - 2
            } action: { _, overflows in
                if hasTrailingOverflow != overflows {
                    hasTrailingOverflow = overflows
                }
            }
            .mask {
                if hasTrailingOverflow {
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0),
                            .init(color: .black, location: 0.84),
                            .init(color: .clear, location: 1.0),
                        ],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                } else {
                    Color.black
                }
            }

            Button {
                PitchforkHaptics.light()
                onDismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss suggested replies")
            .accessibilityIdentifier("pinned-next-dismiss")
        }
        .background(palette.bg)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pinned-next-bar")
    }

    private func chip(_ text: String, isAsk: Bool) -> some View {
        Button {
            PitchforkHaptics.selection()
            onSelectDraft(text)
        } label: {
            Text(text)
                .font(.footnote.weight(.medium))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
                .padding(.horizontal, 13)
                .padding(.vertical, 8)
                .frame(minHeight: 36)
                .background(
                    isAsk ? palette.bgElevated : palette.accent.opacity(0.11),
                    in: Capsule()
                )
                .overlay(
                    Capsule().strokeBorder(
                        isAsk ? palette.lineStrong : palette.accent.opacity(0.32),
                        style: isAsk
                            ? StrokeStyle(lineWidth: 0.75, dash: [4, 3])
                            : StrokeStyle(lineWidth: 0.75)
                    )
                )
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityHint(isAsk ? "Drafts this request" : "Drafts this reply")
        .accessibilityIdentifier(isAsk ? "pinned-next-ask" : "pinned-next-reply")
    }
}

// MARK: - Swipe-to-Reply Modifier

struct SwipeToReplyModifier: ViewModifier {
    let onReply: () -> Void

    @Environment(\.palette) private var palette
    @State private var dragX: CGFloat = 0
    @State private var triggered = false

    private let threshold: CGFloat = 52

    func body(content: Content) -> some View {
        content
            .offset(x: dragX)
            .overlay(alignment: .leading) {
                if dragX > 10 {
                    let progress = min(1, dragX / threshold)
                    Image(systemName: "arrowshape.turn.up.left")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(progress >= 1 ? palette.accent : palette.inkMuted)
                        .opacity(Double(progress))
                        .scaleEffect(0.8 + 0.2 * progress)
                        .offset(x: -26)
                }
            }
            .simultaneousGesture(
                DragGesture(minimumDistance: 24, coordinateSpace: .local)
                    .onChanged { value in
                        let dx = value.translation.width
                        let dy = value.translation.height
                        guard dx > 0, dx > abs(dy) * 2.2 else {
                            if dragX != 0 { dragX = 0; triggered = false }
                            return
                        }
                        let clamped = min(threshold * 1.15, dx * 0.65)
                        dragX = clamped
                        if clamped >= threshold && !triggered {
                            triggered = true
                            PitchforkHaptics.light()
                        } else if clamped < threshold && triggered {
                            triggered = false
                        }
                    }
                    .onEnded { _ in
                        let shouldReply = triggered
                        withAnimation(.spring(duration: 0.22, bounce: 0.15)) {
                            dragX = 0
                        }
                        triggered = false
                        if shouldReply {
                            onReply()
                        }
                    }
            )
    }
}

extension View {
    func swipeToReply(action: @escaping () -> Void) -> some View {
        modifier(SwipeToReplyModifier(onReply: action))
    }
}

// MARK: - On-Demand Tool Trace Sheet

struct ToolTraceSheet: View {
    let seq: Int
    let inlineTools: [CompactToolCall]
    let hasTraceRef: Bool

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.dismiss) private var dismiss
    @State private var loadedTools: [CompactToolCall]?
    @State private var loading = false

    private var activeTools: [CompactToolCall] {
        loadedTools ?? inlineTools
    }

    var body: some View {
        NavigationStack {
            List {
                if loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading tool trace…")
                            .font(.subheadline)
                            .foregroundStyle(palette.inkMuted)
                    }
                    .listRowBackground(palette.surface)
                } else if activeTools.isEmpty {
                    Text("No trace details recorded.")
                        .font(.subheadline)
                        .foregroundStyle(palette.inkMuted)
                        .listRowBackground(palette.surface)
                } else {
                    let entities = store.toolEntityIndex
                    ForEach(Array(activeTools.enumerated()), id: \.offset) { _, tool in
                        let row = ToolFormatter.resolveRow(
                            name: tool.name,
                            label: tool.label,
                            summary: tool.summary,
                            durationMs: tool.durationMs,
                            entities: entities
                        )
                        ToolCallRowView(row: row, ok: tool.ok) { target in
                            dismiss()
                            PitchforkHaptics.light()
                            routePitchforkEntity(target, store: store, duoNav: duoNav, posture: posture)
                        }
                        .listRowBackground(palette.surface)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(palette.bgElevated.ignoresSafeArea())
            .navigationTitle("Tool trace")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .foregroundStyle(palette.inkSecondary)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: seq) {
            if inlineTools.isEmpty && hasTraceRef && loadedTools == nil {
                loading = true
                loadedTools = await store.loadTrace(seq: seq)
                loading = false
            }
        }
    }
}

@MainActor
func openToolEntityTarget(
    _ target: ToolEntityTarget,
    store: PitchforkStore,
    duoNav: DuoNavigationCoordinator,
    posture: ShellPosture
) {
    PitchforkHaptics.light()
    routePitchforkEntity(target, store: store, duoNav: duoNav, posture: posture)
}

struct ToolTombstoneView: View {
    let seq: Int
    let inlineTools: [CompactToolCall]
    let hasTraceRef: Bool

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var expanded = false
    @State private var loadedTools: [CompactToolCall]?
    @State private var loading = false

    private var activeTools: [CompactToolCall] {
        loadedTools ?? inlineTools
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                PitchforkHaptics.light()
                withAnimation(.spring(duration: 0.22)) {
                    expanded.toggle()
                }
                if expanded && inlineTools.isEmpty && hasTraceRef && loadedTools == nil {
                    loading = true
                    Task {
                        loadedTools = await store.loadTrace(seq: seq)
                        loading = false
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                    Text(inlineTools.isEmpty ? "View tool trace" : ToolFormatter.summarize(inlineTools))
                        .font(.caption2.weight(.medium))
                        .lineLimit(1)
                }
                .foregroundStyle(palette.inkMuted)
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    if loading {
                        ProgressView().controlSize(.mini)
                    } else if activeTools.isEmpty {
                        Text("No trace details recorded.")
                            .font(.caption2)
                            .foregroundStyle(palette.inkMuted)
                    } else {
                        let entities = store.toolEntityIndex
                        ForEach(Array(activeTools.enumerated()), id: \.offset) { _, tool in
                            let row = ToolFormatter.resolveRow(
                                name: tool.name,
                                label: tool.label,
                                summary: tool.summary,
                                durationMs: tool.durationMs,
                                entities: entities
                            )
                            ToolCallRowView(row: row, ok: tool.ok) { target in
                                openToolEntityTarget(target, store: store, duoNav: duoNav, posture: posture)
                            }
                        }
                    }
                }
                .padding(.leading, 14)
                .padding(.vertical, 3)
            }
        }
    }
}

struct ToolCallRowView: View {
    let row: ResolvedToolRow
    let ok: Bool
    var onOpenTarget: ((ToolEntityTarget) -> Void)?

    @Environment(\.palette) private var palette

    private var tappableTarget: ToolEntityTarget? {
        guard let target = row.target else { return nil }
        switch target {
        case .thread, .page, .design:
            return onOpenTarget != nil ? target : nil
        case .topic:
            return nil
        }
    }

    var body: some View {
        let content = VStack(alignment: .leading, spacing: 1.5) {
            HStack(spacing: 6) {
                Image(systemName: row.descriptor.sfSymbol)
                    .font(.caption2)
                    .foregroundStyle(ok ? palette.inkMuted : palette.danger)
                    .frame(width: 14, alignment: .center)

                Text(row.descriptor.label)
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: true, vertical: false)

                if let subject = row.subject, !subject.isEmpty {
                    Text(subject)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(tappableTarget != nil ? palette.ink : palette.inkSecondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if let duration = row.durationText {
                    Text(duration)
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                }

                if tappableTarget != nil {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(palette.inkMuted.opacity(0.65))
                }
            }

            if let detail = row.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(1)
                    .padding(.leading, 20)
            }
        }
        .contentShape(Rectangle())

        if let target = tappableTarget {
            Button {
                onOpenTarget?(target)
            } label: {
                content
            }
            .buttonStyle(.plain)
        } else {
            content
        }
    }
}
