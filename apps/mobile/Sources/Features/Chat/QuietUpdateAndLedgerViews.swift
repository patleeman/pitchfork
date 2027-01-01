import SwiftUI

// MARK: - Unified Borderless Activity Drawer

struct ActivityGroupRowView: View {
    let item: TimelineItem
    var isTrailingGroup: Bool = false
    var autoExpandToken: Int = 0

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @State private var userOverride: Bool? = nil
    @State private var transientJumpExpanded = false
    @State private var showAllPreview = false
    @State private var lastKnownMaxSeq: Int = 0
    @State private var wasLiveRunning = false
    @State private var lastStreamEventDate: Date? = nil
    @State private var graceReferenceNow: Date = Date()
    @State private var graceTask: Task<Void, Never>? = nil
    @State private var expandedWorkerKeys: Set<String> = []
    @State private var lastHandledExpandToken: Int = 0

    private var summary: ActivityGroupSummary {
        ActivityGroupSummary.build(
            entries: item.activityEntries,
            threadsById: store.threadsById
        )
    }

    private var dotColor: Color {
        switch summary.tone {
        case .critical: return palette.danger
        case .attention: return palette.warning
        case .running: return palette.positive
        case .neutral: return palette.inkSecondary
        }
    }

    private var latestSeq: Int {
        item.activityEntries.map(\.seq).max() ?? item.seq
    }

    private var liveStatusSignature: String {
        item.activityEntries.map { entry in
            let st = entry.threadId.flatMap { store.threadsById[$0]?.status } ?? ""
            let sealed = entry.threadId.flatMap { store.threadsById[$0]?.sealedAt } ?? ""
            let ek = entry.workerEventKind.map { "\($0)" } ?? ""
            return "\(entry.key):\(entry.seq):\(ek):\(entry.active):\(st):\(sealed)"
        }.joined(separator: "|")
    }

    private var isExpanded: Bool {
        ActivityDrawerVisibility.shouldShowExpanded(
            isTrailingGroup: isTrailingGroup,
            hasLiveRunningItem: summary.hasLiveRunning,
            lastStreamEventDate: lastStreamEventDate,
            now: graceReferenceNow,
            userOverride: userOverride,
            transientJumpExpanded: transientJumpExpanded
        )
    }

    private var displaySlice: (visible: [ActivityGroupEntry], hiddenCount: Int) {
        ActivityDrawerVisibility.sliceForDisplay(
            entries: item.activityEntries,
            userExpanded: userOverride == true || transientJumpExpanded,
            showAllPreview: showAllPreview
        )
    }

    private var singleWorkerEntry: ActivityGroupEntry? {
        guard item.activityEntries.count == 1, item.activityEntries[0].kind == .worker else {
            return nil
        }
        return item.activityEntries[0]
    }

    var body: some View {
        let currentSummary = summary
        let expanded = isExpanded
        let slice = displaySlice
        let timeLabel = item.activityTimeRange ?? item.timeLabel

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Button {
                    PitchforkHaptics.light()
                    graceTask?.cancel()
                    graceTask = nil
                    let next = ActivityDrawerVisibility.manualToggleState(currentlyExpanded: expanded)
                    withAnimation(.easeOut(duration: 0.18)) {
                        userOverride = next.userOverride
                        transientJumpExpanded = next.transientJumpExpanded
                        if expanded {
                            showAllPreview = false
                        }
                    }
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 11, alignment: .leading)

                        Circle()
                            .fill(dotColor)
                            .frame(width: 6, height: 6)

                        if let verb = currentSummary.singleWorkerVerb,
                           let title = currentSummary.singleWorkerTitle {
                            Text(verb)
                                .font(.caption.weight(currentSummary.tone == .attention || currentSummary.tone == .critical ? .semibold : .medium))
                                .foregroundStyle((currentSummary.tone == .attention || currentSummary.tone == .critical || currentSummary.tone == .running) ? dotColor : palette.inkSecondary)
                                .fixedSize(horizontal: true, vertical: false)

                            Text(title)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        } else {
                            Text(currentSummary.label)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.inkSecondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }

                        Spacer(minLength: 6)

                        if !timeLabel.isEmpty {
                            Text(timeLabel)
                                .font(.caption)
                                .tabularDigits()
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    .frame(minHeight: 36)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(currentSummary.label)
                .accessibilityHint(expanded ? "Collapses activity drawer" : "Expands activity drawer")
                .accessibilityIdentifier("activity-drawer-toggle-\(item.seq)")

                if expanded, let solo = singleWorkerEntry, let tid = solo.threadId {
                    Button {
                        PitchforkHaptics.light()
                        store.selectedThreadId = tid
                    } label: {
                        Text("Open")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(currentSummary.tone == .attention || currentSummary.tone == .critical ? dotColor : palette.link)
                            .frame(minWidth: 44, minHeight: 36, alignment: .trailing)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityLabel("Open \(solo.title)")
                }
            }

            if expanded {
                if let solo = singleWorkerEntry {
                    if let tid = solo.threadId {
                        WorkerTranscriptPeekView(
                            item: solo.asWorkerTimelineItem(),
                            threadId: tid,
                            tint: dotColor,
                            isAttentionState: currentSummary.tone == .attention || currentSummary.tone == .critical
                        )
                        .padding(.leading, 18)
                        .padding(.bottom, 6)
                        .transition(.opacity)
                    } else if !solo.detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text(solo.detail)
                            .font(.caption)
                            .foregroundStyle(palette.inkSecondary)
                            .padding(.leading, 18)
                            .padding(.bottom, 8)
                            .transition(.opacity)
                    }
                } else {
                    VStack(alignment: .leading, spacing: 1) {
                        if slice.hiddenCount > 0 {
                            Button {
                                PitchforkHaptics.light()
                                withAnimation(.easeOut(duration: 0.16)) {
                                    showAllPreview = true
                                }
                            } label: {
                                Text("Show \(slice.hiddenCount) earlier")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(palette.inkSecondary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .frame(minHeight: 30)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }

                        ForEach(slice.visible) { entry in
                            activityEntryRow(entry)
                        }
                    }
                    .padding(.leading, 18)
                    .padding(.bottom, 2)
                    .transition(.opacity)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("activity-drawer-\(item.seq)")
        .onAppear {
            #if DEBUG || targetEnvironment(simulator)
            if userOverride == nil
                && ProcessInfo.processInfo.arguments.contains("-qaExpandActivity")
                && item.activityEntries.count > 1 {
                userOverride = true
            }
            #endif
            if autoExpandToken > 0 && autoExpandToken != lastHandledExpandToken {
                lastHandledExpandToken = autoExpandToken
                applyExternalExpand()
            }
            lastKnownMaxSeq = latestSeq
            wasLiveRunning = summary.hasLiveRunning
            reconcileGraceOnAppear(now: Date())
        }
        .onChange(of: autoExpandToken) { _, nextToken in
            guard nextToken > 0 && nextToken != lastHandledExpandToken else { return }
            lastHandledExpandToken = nextToken
            applyExternalExpand()
        }
        .onChange(of: liveStatusSignature) { _, _ in
            handleStreamChange()
        }
        .onChange(of: isTrailingGroup) { _, nowTrailing in
            if !nowTrailing {
                graceTask?.cancel()
                graceTask = nil
                lastStreamEventDate = nil
            }
        }
        .onDisappear {
            graceTask?.cancel()
            graceTask = nil
            transientJumpExpanded = false
        }
    }

    private func applyExternalExpand() {
        let next = ActivityDrawerVisibility.externalJumpState()
        withAnimation(.easeOut(duration: 0.18)) {
            userOverride = next.userOverride
            transientJumpExpanded = next.transientJumpExpanded
        }
        // Keep any active grace timer running so jumping during grace still collapses on expiry.
        if isTrailingGroup,
           !summary.hasLiveRunning,
           graceTask == nil,
           ActivityDrawerVisibility.remainingGraceSeconds(lastStreamEventDate: lastStreamEventDate, now: Date()) > 0 {
            scheduleGraceCollapse()
        }
    }

    private func reconcileGraceOnAppear(now: Date) {
        let action = ActivityDrawerVisibility.reappearAction(
            isTrailingGroup: isTrailingGroup,
            hasLiveRunningItem: summary.hasLiveRunning,
            userOverride: userOverride,
            lastStreamEventDate: lastStreamEventDate,
            itemEventDate: PitchforkTime.parse(item.at),
            now: now
        )
        switch action {
        case .none:
            return
        case .collapseNow(let ref):
            graceTask?.cancel()
            graceTask = nil
            withAnimation(.easeOut(duration: 0.2)) {
                ActivityDrawerVisibility.applyGraceExpiry(
                    transientJumpExpanded: &transientJumpExpanded,
                    graceReferenceNow: &graceReferenceNow,
                    at: ref
                )
            }
        case .resumeGrace(_, let ref):
            graceReferenceNow = ref
            scheduleGraceCollapse()
        case .startGrace(let eventDate, _, let ref):
            lastStreamEventDate = eventDate
            graceReferenceNow = ref
            scheduleGraceCollapse()
        }
    }

    private func handleStreamChange() {
        let now = Date()
        let nextSeq = latestSeq
        let nextRunning = summary.hasLiveRunning
        let grew = nextSeq > lastKnownMaxSeq
        let justFinished = wasLiveRunning && !nextRunning
        lastKnownMaxSeq = nextSeq
        wasLiveRunning = nextRunning

        guard isTrailingGroup, userOverride == nil else { return }
        if grew || justFinished {
            withAnimation(.easeOut(duration: 0.2)) {
                transientJumpExpanded = false
                lastStreamEventDate = now
                graceReferenceNow = now
            }
            if !nextRunning {
                scheduleGraceCollapse()
            } else {
                graceTask?.cancel()
                graceTask = nil
            }
        }
    }

    private func scheduleGraceCollapse() {
        graceTask?.cancel()
        let remaining = ActivityDrawerVisibility.remainingGraceSeconds(
            lastStreamEventDate: lastStreamEventDate,
            now: Date()
        )
        guard remaining > 0 else {
            ActivityDrawerVisibility.applyGraceExpiry(
                transientJumpExpanded: &transientJumpExpanded,
                graceReferenceNow: &graceReferenceNow,
                at: Date()
            )
            return
        }
        graceTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(Int((remaining * 1000).rounded()) + 40))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.24)) {
                ActivityDrawerVisibility.applyGraceExpiry(
                    transientJumpExpanded: &transientJumpExpanded,
                    graceReferenceNow: &graceReferenceNow,
                    at: Date()
                )
            }
            graceTask = nil
        }
    }

    @ViewBuilder
    private func activityEntryRow(_ entry: ActivityGroupEntry) -> some View {
        switch entry.kind {
        case .worker:
            workerEntryRow(entry)
        case .wikiCommit, .monologueWiki:
            wikiEntryRow(entry)
        case .monologueWake, .monologueJob:
            monologueEntryRow(entry)
        }
    }

    private func workerEntryRow(_ entry: ActivityGroupEntry) -> some View {
        let workerItem = entry.asWorkerTimelineItem()
        let liveThread = entry.threadId.flatMap { store.threadsById[$0] }
        let liveStatus = ActivityGroupSummary.liveWorkerStatus(for: entry, threadsById: store.threadsById)
        let childCount = entry.threadId.map { tid in
            ThreadSummary.directNonReviewerChildren(
                of: tid,
                in: Array(store.threadsById.values),
                reviewerThreadIds: store.reviewerThreadIds
            ).count
        } ?? 0
        let stripState = WorkerActivityStripState.build(
            item: workerItem,
            liveStatus: liveStatus,
            thread: liveThread,
            childCount: childCount
        )
        let isPeekOpen = expandedWorkerKeys.contains(entry.key)
        let tint: Color = {
            switch liveStatus {
            case .waitingApproval, .waitingHuman, .readyToLand: return palette.warning
            case .failed, .interrupted, .discarded: return palette.danger
            case .active, .waitingChildren, .landed: return palette.positive
            default:
                if entry.workerEventKind == .threadLand { return palette.positive }
                return palette.inkSecondary
            }
        }()

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Button {
                    PitchforkHaptics.light()
                    if stripState.canExpand {
                        withAnimation(.easeOut(duration: 0.16)) {
                            if isPeekOpen {
                                expandedWorkerKeys.remove(entry.key)
                            } else {
                                expandedWorkerKeys.insert(entry.key)
                            }
                        }
                    } else if let tid = entry.threadId {
                        store.selectedThreadId = tid
                    }
                } label: {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(tint)
                            .frame(width: 5.5, height: 5.5)
                            .frame(width: 12, alignment: .center)

                        Text(stripState.verb)
                            .font(.caption.weight(stripState.isAttentionState ? .semibold : .medium))
                            .foregroundStyle(stripState.isAttentionState ? tint : palette.inkSecondary)
                            .fixedSize(horizontal: true, vertical: false)

                        Text(stripState.title)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)

                        Spacer(minLength: 4)

                        if !stripState.timeLabel.isEmpty {
                            Text(stripState.timeLabel)
                                .font(.caption)
                                .tabularDigits()
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    .padding(.vertical, 2)
                    .frame(minHeight: 30)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(stripState.verb) \(stripState.title)")
                .accessibilityHint(stripState.canExpand ? (isPeekOpen ? "Collapses worker details" : "Expands worker details") : "Opens worker")

                if let tid = entry.threadId {
                    Button {
                        PitchforkHaptics.light()
                        store.selectedThreadId = tid
                    } label: {
                        Text("Open")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(stripState.isAttentionState ? tint : palette.link)
                            .frame(minWidth: 44, minHeight: 30, alignment: .trailing)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityLabel("Open \(stripState.title)")
                }
            }

            if isPeekOpen && stripState.canExpand {
                if let tid = entry.threadId {
                    WorkerTranscriptPeekView(
                        item: workerItem,
                        threadId: tid,
                        tint: tint,
                        isAttentionState: stripState.isAttentionState
                    )
                    .padding(.leading, 12)
                    .padding(.bottom, 6)
                } else if stripState.hasDetails {
                    Text(entry.detail)
                        .font(.caption)
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.leading, 12)
                        .padding(.bottom, 8)
                }
            }
        }
    }

    private func wikiEntryRow(_ entry: ActivityGroupEntry) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "books.vertical")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 12, alignment: .center)

            Text(entry.title)
                .font(.caption)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 4)

            if !entry.timeLabel.isEmpty {
                Text(entry.timeLabel)
                    .font(.caption)
                    .tabularDigits()
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: true, vertical: false)
            }

            if entry.wikiPath != nil || !entry.wikiPaths.isEmpty {
                Button {
                    PitchforkHaptics.light()
                    store.selectedTab = .wiki
                } label: {
                    Text("Open")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.link)
                        .frame(minWidth: 44, minHeight: 30, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityLabel("Open Wiki for \(entry.title)")
            }
        }
        .padding(.vertical, 2)
        .frame(minHeight: 30)
    }

    private func monologueEntryRow(_ entry: ActivityGroupEntry) -> some View {
        let isRunning = ActivityGroupSummary.isEntryLiveRunning(entry, threadsById: store.threadsById)
        return HStack(spacing: 8) {
            Circle()
                .fill(isRunning ? palette.positive : palette.inkSecondary)
                .frame(width: 5.5, height: 5.5)
                .frame(width: 12, alignment: .center)

            Text(entry.title)
                .font(.caption)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
                .truncationMode(.tail)

            Spacer(minLength: 4)

            if !entry.timeLabel.isEmpty {
                Text(entry.timeLabel)
                    .font(.caption)
                    .tabularDigits()
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: true, vertical: false)
            }

            if let tid = entry.threadId {
                Button {
                    PitchforkHaptics.light()
                    store.selectedThreadId = tid
                } label: {
                    Text("Open")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.link)
                        .frame(minWidth: 44, minHeight: 30, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityLabel("Open \(entry.title)")
            }
        }
        .padding(.vertical, 2)
        .frame(minHeight: 30)
    }
}

// MARK: - Inline Borderless Quiet Update Row (Dark & Light >= 4.5:1 Contrast)

struct QuietUpdateRowView: View {
    let item: TimelineItem
    @Environment(\.palette) private var palette
    @State private var expanded = false

    private var headline: String {
        let first = item.text
            .split(separator: "\n", omittingEmptySubsequences: true)
            .first
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            ?? item.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return first.isEmpty ? "Quiet update" : first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button {
                PitchforkHaptics.light()
                withAnimation(.easeOut(duration: 0.16)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 11, alignment: .leading)

                    Circle()
                        .fill(palette.inkSecondary)
                        .frame(width: 5.5, height: 5.5)

                    Group {
                        if let topicTitle = item.topicTitle, !topicTitle.isEmpty {
                            Text("\(Text(topicTitle).fontWeight(.medium)) · \(headline)")
                        } else {
                            Text(headline)
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Text(item.timeLabel)
                        .font(.caption)
                        .tabularDigits()
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.vertical, 2)
                .frame(minHeight: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(item.topicTitle ?? "Project") quiet update: \(headline)")

            if expanded {
                Text(item.text)
                    .font(.caption)
                    .foregroundStyle(palette.inkSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 18)
                    .padding(.bottom, 4)
                    .textSelection(.enabled)
            }
        }
        .accessibilityIdentifier("quiet-update-\(item.entryId)")
    }
}

// MARK: - Wrapping Flow Layout for Ledger Artifact Chips & Actions

struct LedgerChipFlowLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widest: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                widest = max(widest, x - spacing)
                x = 0
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        widest = max(widest, x > 0 ? x - spacing : 0)
        return CGSize(width: maxWidth.isFinite ? maxWidth : widest, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + lineSpacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

// MARK: - Shared Ledger Chip Styling

struct LedgerQuietBadge: View {
    let label: String
    @Environment(\.palette) private var palette

    var body: some View {
        Text(label)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(palette.inkSecondary)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(palette.surface, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .strokeBorder(palette.line, lineWidth: 0.6)
            )
            .fixedSize(horizontal: true, vertical: false)
    }
}

struct LedgerMonologueTag: View {
    var body: some View {
        LedgerQuietBadge(label: "Monologue")
    }
}

struct LedgerReviewTag: View {
    var body: some View {
        LedgerQuietBadge(label: "Review")
    }
}

struct LedgerActionChipButton: View {
    let label: String
    var systemImage: String? = nil
    var isGhost: Bool = false
    let action: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            PitchforkHaptics.light()
            action()
        } label: {
            HStack(spacing: 5) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(palette.inkSecondary)
                }
                Text(label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(isGhost ? palette.inkSecondary : palette.ink)
                    .lineLimit(1)
            }
            .padding(.horizontal, isGhost ? 6 : 10)
            .padding(.vertical, 6)
            .background(
                isGhost ? Color.clear : palette.surface,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(isGhost ? Color.clear : palette.lineStrong, lineWidth: 0.6)
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Inline Main Ledger View (Desktop-Parity Bullet Summaries, Blurb-Free Rows & Thread-Scoped Chips)

struct MainLedgerInlineView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    var searchQuery: String = ""
    var onJumpToSeq: (Int) -> Void

    @State private var filterMode: LedgerFilterMode = .all
    @State private var expandedIds: Set<String> = Self.initialExpandedIds()

    private static func initialExpandedIds() -> Set<String> {
        #if DEBUG || targetEnvironment(simulator)
        if ProcessInfo.processInfo.arguments.contains("-qaExpandLedger") {
            return ["thr:thr_stress_rev_2", "thr:thr_stress_rev_1"]
        }
        #endif
        return []
    }

    enum LedgerFilterMode: String, CaseIterable, Identifiable {
        case all
        case active
        case decisions

        var id: String { rawValue }
        var label: String {
            switch self {
            case .all: return "All"
            case .active: return "Active"
            case .decisions: return "Decisions"
            }
        }
    }

    var body: some View {
        let items = LedgerSummaryHelpers.buildMainLedgerTree(
            threads: store.sortedThreads,
            entries: store.entries,
            topics: store.topics,
            topicFilters: store.selectedTopicIds,
            serverSummaries: store.ledgerSummaries,
            pages: store.pages,
            designs: store.designs,
            filterMode: filterMode.rawValue,
            searchQuery: searchQuery
        )
        let pageTitles = Dictionary(store.pages.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
        let designTitles = Dictionary(store.designs.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
        let sections: [(key: String, label: String)] = [
            ("active", "Active Now"),
            ("today", "Earlier Today"),
            ("earlier", "Earlier"),
        ]
        let leadingPad: CGFloat = posture.largeType ? 18 : 14
        let trailingPad: CGFloat = foldedTrailingInset > 0 ? foldedTrailingInset : leadingPad
        let isCompact = posture == .folded || posture == .phone

        VStack(spacing: 0) {
            HStack(spacing: 22) {
                ForEach(LedgerFilterMode.allCases) { mode in
                    let selected = filterMode == mode
                    Button {
                        PitchforkHaptics.selection()
                        filterMode = mode
                    } label: {
                        Text(mode.label)
                            .font(.system(size: 13.5, weight: selected ? .semibold : .medium))
                            .foregroundStyle(selected ? palette.ink : palette.inkSecondary)
                            .padding(.vertical, 10)
                            .frame(minHeight: 44)
                            .overlay(alignment: .bottom) {
                                Rectangle()
                                    .fill(selected ? palette.ink : Color.clear)
                                    .frame(height: 1.5)
                            }
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityAddTraits(selected ? [.isSelected] : [])
                }
                Spacer(minLength: 8)
                Text("\(items.count)")
                    .font(.caption.weight(.medium))
                    .tabularDigits()
                    .foregroundStyle(palette.inkSecondary)
            }
            .padding(.leading, leadingPad)
            .padding(.trailing, trailingPad)
            .overlay(alignment: .bottom) {
                Rectangle().fill(palette.line).frame(height: 0.5)
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if items.isEmpty {
                        Text("No matching work items.")
                            .font(.subheadline)
                            .foregroundStyle(palette.inkSecondary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 44)
                    } else {
                        ForEach(sections, id: \.key) { section in
                            let group = items.filter { $0.section == section.key }
                            if !group.isEmpty {
                                VStack(alignment: .leading, spacing: 0) {
                                    Text(section.label.uppercased())
                                        .font(.system(size: 11, weight: .semibold))
                                        .tracking(0.5)
                                        .foregroundStyle(palette.inkSecondary)
                                        .padding(.top, 16)
                                        .padding(.bottom, 6)

                                    Rectangle()
                                        .fill(palette.line)
                                        .frame(height: 0.5)

                                    ForEach(group) { item in
                                        MainLedgerWorkRow(
                                            item: item,
                                            isExpanded: expandedIds.contains(item.id),
                                            isCompact: isCompact,
                                            pageTitles: pageTitles,
                                            designTitles: designTitles,
                                            onToggle: { toggleRow(item.id) },
                                            onOpenThread: { tid in store.selectedThreadId = tid },
                                            onOpenPage: { pid, title in
                                                routePitchforkEntity(.page(id: pid, title: title), store: store, duoNav: duoNav, posture: posture)
                                            },
                                            onOpenDesign: { did, title in
                                                routePitchforkEntity(.design(id: did, title: title), store: store, duoNav: duoNav, posture: posture)
                                            },
                                            onOpenWiki: { _ in
                                                if posture.splitsWorkbench {
                                                    withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                                                        store.workbenchTab = .wiki
                                                        store.workbenchOpen = true
                                                    }
                                                } else {
                                                    store.selectedTab = .wiki
                                                }
                                            },
                                            onJumpToSeq: { seq in onJumpToSeq(seq) }
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.leading, leadingPad)
                .padding(.trailing, trailingPad)
                .padding(.bottom, 24)
            }
        }
        .background(palette.bg)
        .task {
            _ = await store.fetchLedgerSummaries()
        }
    }

    private func toggleRow(_ id: String) {
        PitchforkHaptics.light()
        withAnimation(.easeOut(duration: 0.16)) {
            if expandedIds.contains(id) {
                expandedIds.remove(id)
            } else {
                expandedIds.insert(id)
            }
        }
    }
}

private struct MainLedgerWorkRow: View {
    let item: LedgerSummaryHelpers.WorkTreeItem
    let isExpanded: Bool
    let isCompact: Bool
    let pageTitles: [String: String]
    let designTitles: [String: String]
    let onToggle: () -> Void
    let onOpenThread: (String) -> Void
    let onOpenPage: (String, String) -> Void
    let onOpenDesign: (String, String) -> Void
    let onOpenWiki: (String) -> Void
    let onJumpToSeq: (Int) -> Void

    @Environment(\.palette) private var palette
    @State private var showPrior = false
    @State private var showRaw = false

    private var dotColor: Color {
        switch item.tone {
        case "success": return palette.positive
        case "warning": return palette.warning
        case "info": return palette.info
        default: return palette.inkSecondary
        }
    }

    private var compactMetaLine: String? {
        guard isCompact else { return nil }
        var parts: [String] = []
        if let status = item.statusLabel, !status.isEmpty { parts.append(status) }
        if let rollup = item.rollupLabel, !rollup.isEmpty { parts.append(rollup) }
        if let project = item.projectLabel, !project.isEmpty { parts.append(project) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: onToggle) {
                HStack(alignment: isCompact && compactMetaLine != nil ? .top : .center, spacing: 8) {
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 12, alignment: .center)
                        .padding(.top, isCompact && compactMetaLine != nil ? 4 : 0)

                    Circle()
                        .fill(dotColor)
                        .frame(width: 6.5, height: 6.5)
                        .padding(.top, isCompact && compactMetaLine != nil ? 6 : 0)

                    if isCompact {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(item.title)
                                    .font(.system(size: 14, weight: item.kind == "wiki" ? .medium : .semibold))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                if item.isMonologue {
                                    LedgerMonologueTag()
                                }
                                if item.isReviewer {
                                    LedgerReviewTag()
                                }
                                Spacer(minLength: 4)
                                Text(PitchforkTime.compactAge(since: item.timestamp))
                                    .font(.system(size: 11.5))
                                    .tabularDigits()
                                    .foregroundStyle(palette.inkSecondary)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            if let meta = compactMetaLine {
                                Text(meta)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(palette.inkSecondary)
                                    .lineLimit(1)
                            }
                        }
                    } else {
                        Text(item.title)
                            .font(.system(size: 13.5, weight: item.kind == "wiki" ? .medium : .semibold))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .layoutPriority(1)

                        if item.isMonologue {
                            LedgerMonologueTag()
                        }
                        if item.isReviewer {
                            LedgerReviewTag()
                        }

                        Spacer(minLength: 8)

                        if let status = item.statusLabel, !status.isEmpty {
                            Text(status)
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        if let rollup = item.rollupLabel, !rollup.isEmpty {
                            Text(rollup)
                                .font(.system(size: 11.5))
                                .tabularDigits()
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: true, vertical: false)
                        }

                        if let project = item.projectLabel, !project.isEmpty {
                            Text(project)
                                .font(.system(size: 11.5))
                                .foregroundStyle(palette.inkSecondary)
                                .lineLimit(1)
                                .frame(maxWidth: 116, alignment: .trailing)
                        }

                        Text(PitchforkTime.compactAge(since: item.timestamp))
                            .font(.system(size: 11.5))
                            .tabularDigits()
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 28, alignment: .trailing)
                    }
                }
                .padding(.vertical, isCompact && compactMetaLine != nil ? 9 : 10)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(item.title), \(PitchforkTime.compactAge(since: item.timestamp))")
            .accessibilityHint(isExpanded ? "Collapses details" : "Expands bullet summary and attached docs")

            if isExpanded {
                VStack(alignment: .leading, spacing: 10) {
                    if !item.bullets.isEmpty {
                        VStack(alignment: .leading, spacing: 7) {
                            ForEach(Array(item.bullets.enumerated()), id: \.offset) { _, bullet in
                                HStack(alignment: .top, spacing: 9) {
                                    Circle()
                                        .fill(palette.inkSecondary)
                                        .frame(width: 4, height: 4)
                                        .padding(.top, 7.5)
                                    Text(bullet)
                                        .font(.system(size: 13.5))
                                        .foregroundStyle(palette.ink)
                                        .lineSpacing(2.5)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                        .frame(maxWidth: 620, alignment: .leading)
                    }

                    if !item.wikiPages.isEmpty {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(item.wikiPages) { page in
                                Button {
                                    PitchforkHaptics.light()
                                    onOpenWiki(page.path)
                                } label: {
                                    HStack(spacing: 8) {
                                        Image(systemName: "doc.text")
                                            .font(.system(size: 12))
                                            .foregroundStyle(palette.inkSecondary)
                                        Text(page.label)
                                            .font(.system(size: 13, weight: .medium))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.leading, 12)
                        .overlay(alignment: .leading) {
                            Rectangle().fill(palette.lineStrong).frame(width: 1)
                        }
                    }

                    if !item.children.isEmpty || !item.discardedChildren.isEmpty {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(item.children) { child in
                                childRow(child)
                            }
                            if !item.discardedChildren.isEmpty {
                                Button {
                                    PitchforkHaptics.light()
                                    withAnimation(.easeOut(duration: 0.14)) { showPrior.toggle() }
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: showPrior ? "chevron.down" : "chevron.right")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(palette.inkSecondary)
                                        Text("\(showPrior ? "Hide" : "Show") \(item.discardedChildren.count) earlier \(item.discardedChildren.count == 1 ? "round" : "rounds")")
                                            .font(.system(size: 12))
                                            .foregroundStyle(palette.inkSecondary)
                                        Spacer()
                                    }
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if showPrior {
                                    ForEach(item.discardedChildren) { child in
                                        childRow(child)
                                            .padding(.leading, 10)
                                    }
                                }
                            }
                        }
                        .padding(.leading, 12)
                        .overlay(alignment: .leading) {
                            Rectangle().fill(palette.lineStrong).frame(width: 1)
                        }
                    }

                    if showRaw, let raw = item.rawDetail, !raw.isEmpty {
                        Text(raw)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(palette.line, lineWidth: 0.6)
                            )
                            .textSelection(.enabled)
                    }

                    if hasFooterItems {
                        VStack(alignment: .leading, spacing: 2) {
                            if !item.pageIds.isEmpty || !item.designIds.isEmpty {
                                LedgerChipFlowLayout(spacing: 8, lineSpacing: 0) {
                                    ForEach(item.pageIds, id: \.self) { pid in
                                        let label = pageTitles[pid] ?? "Untitled page"
                                        LedgerActionChipButton(label: label, systemImage: "doc.text") {
                                            onOpenPage(pid, label)
                                        }
                                    }
                                    ForEach(item.designIds, id: \.self) { did in
                                        let label = designTitles[did] ?? "Untitled design"
                                        LedgerActionChipButton(label: label, systemImage: "square.grid.2x2") {
                                            onOpenDesign(did, label)
                                        }
                                    }
                                }
                            }
                            if item.rawDetail != nil || item.threadId != nil || (!item.isMonologue && !item.isReviewer && item.ledgerSeq != nil) {
                                LedgerChipFlowLayout(spacing: 12, lineSpacing: 0) {
                                    if let tid = item.threadId {
                                        LedgerActionChipButton(label: "Open Worker", systemImage: "arrow.up.right.square", isGhost: true) {
                                            onOpenThread(tid)
                                        }
                                    }
                                    if !item.isMonologue, !item.isReviewer, let seq = item.ledgerSeq {
                                        LedgerActionChipButton(
                                            label: item.kind == "approval" ? "Review in Chat" : "Open in Chat",
                                            systemImage: "bubble.left",
                                            isGhost: true
                                        ) {
                                            onJumpToSeq(seq)
                                        }
                                    }
                                    if item.rawDetail != nil {
                                        LedgerActionChipButton(label: showRaw ? "Hide raw" : "Raw details", isGhost: true) {
                                            withAnimation(.easeOut(duration: 0.14)) { showRaw.toggle() }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(.leading, 27)
                .padding(.trailing, 4)
                .padding(.top, 2)
                .padding(.bottom, 12)
            }
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(palette.line).frame(height: 0.5)
        }
        .accessibilityIdentifier("ledger-row-\(item.id)")
    }

    private var hasFooterItems: Bool {
        !item.pageIds.isEmpty
            || !item.designIds.isEmpty
            || item.rawDetail != nil
            || item.threadId != nil
            || (!item.isMonologue && !item.isReviewer && item.ledgerSeq != nil)
    }

    private func childRow(_ child: LedgerSummaryHelpers.WorkTreeChildItem) -> some View {
        let color: Color = {
            switch child.tone {
            case "success": return palette.positive
            case "warning": return palette.warning
            case "info": return palette.info
            default: return palette.inkSecondary
            }
        }()
        return Button {
            if let tid = child.threadId {
                PitchforkHaptics.light()
                onOpenThread(tid)
            }
        } label: {
            HStack(spacing: 8) {
                Circle()
                    .fill(color)
                    .frame(width: 5.5, height: 5.5)
                Text(child.title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                if child.isMonologue {
                    LedgerMonologueTag()
                }
                if child.isReview {
                    LedgerReviewTag()
                }
                Spacer(minLength: 4)
                if child.discarded {
                    Text("Prior round")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkSecondary)
                }
                Text(child.timestamp)
                    .font(.system(size: 11))
                    .tabularDigits()
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 30, alignment: .trailing)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
