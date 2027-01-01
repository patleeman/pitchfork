import SwiftUI

// MARK: - Pure Tray & Dock Models (unit-testable, zero View body work)

public struct AboveComposerTrayWorker: Identifiable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let shortTitle: String
    public let status: ThreadStatus
    public let startDate: Date?
    public let updatedAt: String

    public init(
        id: String,
        title: String,
        shortTitle: String,
        status: ThreadStatus,
        startDate: Date?,
        updatedAt: String
    ) {
        self.id = id
        self.title = title
        self.shortTitle = shortTitle
        self.status = status
        self.startDate = startDate
        self.updatedAt = updatedAt
    }
}

public struct AboveComposerTrayTopicSummary: Identifiable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let status: String
    public let needsYouCount: Int
    public let runningCount: Int
    public let lastUpdatedAt: String?

    public var isQuiet: Bool {
        needsYouCount == 0 && runningCount == 0
    }

    public func relativeTimeLabel(now: Date = Date()) -> String {
        PitchforkTime.compactAge(since: lastUpdatedAt, now: now)
    }

    public init(
        id: String,
        title: String,
        status: String,
        needsYouCount: Int,
        runningCount: Int,
        lastUpdatedAt: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.needsYouCount = max(0, needsYouCount)
        self.runningCount = max(0, runningCount)
        self.lastUpdatedAt = lastUpdatedAt
    }
}

public struct AboveComposerDockSummary: Sendable, Equatable {
    /// Neutral monochrome prefix: `"*"` for All Topics, `"#"` when scoped to one Topic.
    public let prefix: String
    public let title: String
    public let isScoped: Bool
    public let needsYouCount: Int
    public let runningCount: Int

    public var needsYouLabel: String? {
        needsYouCount > 0 ? "\(needsYouCount) need you" : nil
    }

    public var runningLabel: String? {
        runningCount > 0 ? "\(runningCount) running" : nil
    }

    /// Shows the dock ONLY when scoped to a Topic or when workers are actively running.
    /// Hidden when idle and filter is `All` so the chat stays quiet.
    public var shouldShowDock: Bool {
        isScoped || runningCount > 0
    }

    /// Plain-text representation matching the single-line dock strip.
    /// Drops `N need you` since the Feed/Status rail badge already owns it.
    public var formattedText: String {
        var parts: [String] = []
        if isScoped {
            parts.append("\(prefix) \(title)")
        }
        if let runningLabel { parts.append(runningLabel) }
        return parts.joined(separator: "  ·  ")
    }

    public var accessibilityLabel: String {
        var parts: [String] = []
        if isScoped {
            parts.append("Topic \(title)")
        }
        if let runningLabel { parts.append(runningLabel) }
        if parts.isEmpty { parts.append("All topics") }
        return "\(parts.joined(separator: ", ")). Tap to change topic or view running workers."
    }
}

public struct AboveComposerTraySnapshot: Sendable, Equatable {
    public static let defaultMaxInlineWorkers = 2
    public static let maxWorkerTitleLength = 20
    public static let maxTopicTitleLength = 18

    public let runningWorkers: [AboveComposerTrayWorker]
    public let inlineWorkers: [AboveComposerTrayWorker]
    public let overflowWorkerCount: Int
    public let needsYouCount: Int
    public let scopedNeedsYouCount: Int
    public let scopedRunningCount: Int
    public let openTopics: [Topic]
    public let topicSummaries: [AboveComposerTrayTopicSummary]
    public let activeTopic: Topic?
    public let activeTopics: [Topic]

    public var hasRunningWorkers: Bool { !runningWorkers.isEmpty }
    public var hasOverflowWorkers: Bool { overflowWorkerCount > 0 }
    public var hasNeedsYou: Bool { needsYouCount > 0 }

    /// Formats 0, 1, or 2+ watched Topics for the slim dock strip (`"All"`, `"Topic A"`, `"Topic A +1"`).
    public static func scopeTitle(for activeTopics: [Topic], maxLength: Int = maxTopicTitleLength) -> String {
        guard let first = activeTopics.first else { return "All" }
        let truncated = truncateLabel(first.title, maxLength: maxLength)
        if activeTopics.count == 1 {
            return truncated
        }
        return "\(truncated) +\(activeTopics.count - 1)"
    }

    /// Formatted single-line Topic & Status dock summary for the active global scope.
    public var dockSummary: AboveComposerDockSummary {
        let isScoped = !activeTopics.isEmpty
        let displayTitle = Self.scopeTitle(for: activeTopics, maxLength: Self.maxTopicTitleLength)
        return AboveComposerDockSummary(
            prefix: isScoped ? "#" : "*",
            title: displayTitle,
            isScoped: isScoped,
            needsYouCount: scopedNeedsYouCount,
            runningCount: scopedRunningCount
        )
    }

    /// Normalizes whitespace and truncates a chip label cleanly to fit a slim horizontal row.
    public static func truncateLabel(_ raw: String, maxLength: Int) -> String {
        raw.pitchforkTruncated(to: maxLength, wordBoundary: false, collapseWhitespace: true)
    }

    public static func topicStatusRank(_ status: String) -> Int? {
        switch status.lowercased() {
        case "active": return 0
        case "queued": return 1
        case "parked": return 2
        case "done", "dropped": return nil
        default: return nil
        }
    }

    /// Returns open topics (`active`, `queued`, `parked`), filtering out `done` and `dropped`
    /// and ordering active topics first (matching the TUI topics strip).
    public static func filterOpenTopics(_ topics: [Topic]) -> [Topic] {
        topics
            .enumerated()
            .compactMap { index, topic -> (Int, Int, Topic)? in
                guard let rank = topicStatusRank(topic.status) else { return nil }
                return (rank, index, topic)
            }
            .sorted { lhs, rhs in
                if lhs.0 != rhs.0 { return lhs.0 < rhs.0 }
                return lhs.1 < rhs.1
            }
            .map(\.2)
    }

    /// Returns running non-branch, non-reviewer worker threads (`active` or `waiting_children`), newest activity first.
    public static func filterRunningThreads(
        _ threads: [ThreadSummary],
        reviewerThreadIds: Set<String> = []
    ) -> [ThreadSummary] {
        threads
            .filter {
                !$0.isBranch
                    && !ReviewerProvenance.isReviewerThread($0)
                    && !reviewerThreadIds.contains($0.id)
                    && ($0.typedStatus == .active || $0.typedStatus == .waitingChildren)
            }
            .sorted { lhs, rhs in
                if lhs.updatedAt != rhs.updatedAt { return lhs.updatedAt > rhs.updatedAt }
                if lhs.createdAt != rhs.createdAt { return lhs.createdAt > rhs.createdAt }
                return lhs.id < rhs.id
            }
    }

    public static func itemMatchesTopic(_ item: StatusBoardItem, topicId: String) -> Bool {
        itemMatchesTopics(item, topicIds: [topicId])
    }

    public static func itemMatchesTopics(_ item: StatusBoardItem, topicIds: Set<String>) -> Bool {
        guard !topicIds.isEmpty else { return true }
        if let tid = item.topicId, topicIds.contains(tid) { return true }
        return item.children?.contains { child in
            guard let tid = child.topicId else { return false }
            return topicIds.contains(tid)
        } ?? false
    }

    /// Filters `statusBoard.running` down to genuinely active non-branch, non-reviewer worker threads.
    /// Excludes backlog tasks (`kind == "task"`), internal reviewer runs, supervisor-owned
    /// `ready_to_land` items, and settled statuses so phantom counts never linger in the tray.
    public static func filterTrulyRunningItems(
        _ items: [StatusBoardItem],
        threadsById: [String: ThreadSummary] = [:],
        reviewerThreadIds: Set<String> = []
    ) -> [StatusBoardItem] {
        items.filter { item in
            guard item.kind != "task", item.kind.lowercased() != "reviewer" else { return false }
            let lowerStatus = item.status.lowercased()
            guard lowerStatus == "active" || lowerStatus == "waiting_children" || lowerStatus == "waiting_approval" else {
                return false
            }
            if let tid = item.threadId {
                if reviewerThreadIds.contains(tid) { return false }
                if let thread = threadsById[tid] {
                    if thread.isBranch || ReviewerProvenance.isReviewerThread(thread) { return false }
                    let live = thread.typedStatus
                    return live == .active || live == .waitingChildren || live == .waitingApproval
                }
            }
            return true
        }
    }

    /// Builds a prioritized, pre-filtered tray & dock snapshot including per-topic live counts.
    public static func build(
        threads: [ThreadSummary],
        needsYouCount: Int,
        topics: [Topic],
        activeTopicId: String? = nil,
        selectedTopicIds: [String] = [],
        maxInlineWorkers: Int = defaultMaxInlineWorkers,
        needsYouItems: [StatusBoardItem] = [],
        runningItems: [StatusBoardItem] = [],
        reviewerThreadIds: Set<String> = []
    ) -> AboveComposerTraySnapshot {
        let threadsById = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let running = filterRunningThreads(threads, reviewerThreadIds: reviewerThreadIds).map { thread in
            AboveComposerTrayWorker(
                id: thread.id,
                title: thread.title,
                shortTitle: truncateLabel(thread.title, maxLength: maxWorkerTitleLength),
                status: thread.typedStatus,
                startDate: PitchforkTime.parse(thread.createdAt),
                updatedAt: thread.updatedAt
            )
        }
        let filteredBoardRunning = filterTrulyRunningItems(runningItems, threadsById: threadsById, reviewerThreadIds: reviewerThreadIds)
        let runningThreadIds = Set(running.map(\.id))
        let inlineLimit = max(0, maxInlineWorkers)
        let inline = Array(running.prefix(inlineLimit))
        let overflow = max(0, running.count - inline.count)
        let open = filterOpenTopics(topics)

        let effectiveIds: [String] = {
            if !selectedTopicIds.isEmpty {
                return selectedTopicIds
            }
            if let id = activeTopicId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
                return [id]
            }
            return []
        }()
        let activeList: [Topic] = effectiveIds.compactMap { id in
            topics.first { $0.id == id }
        }
        let activeIdSet = Set(activeList.map(\.id))
        let active: Topic? = activeList.count == 1 ? activeList.first : nil

        let totalNeeds = max(0, needsYouCount)
        let totalRunning = !runningItems.isEmpty ? filteredBoardRunning.count : running.count

        let summaries: [AboveComposerTrayTopicSummary] = open.map { topic in
            let topicNeeds = needsYouItems.filter { itemMatchesTopic($0, topicId: topic.id) }.count
            let topicRunning: Int = {
                if !runningItems.isEmpty {
                    return filteredBoardRunning.filter { itemMatchesTopic($0, topicId: topic.id) }.count
                }
                return topic.threadIds.filter { runningThreadIds.contains($0) }.count
            }()
            let latest = topic.lastTouchedAt ?? topic.updatedAt
            return AboveComposerTrayTopicSummary(
                id: topic.id,
                title: topic.title,
                status: topic.status,
                needsYouCount: topicNeeds,
                runningCount: topicRunning,
                lastUpdatedAt: latest
            )
        }

        let scopedNeeds: Int = {
            guard !activeIdSet.isEmpty else { return totalNeeds }
            return needsYouItems.filter { itemMatchesTopics($0, topicIds: activeIdSet) }.count
        }()
        let scopedRunning: Int = {
            guard !activeIdSet.isEmpty else { return totalRunning }
            if !runningItems.isEmpty {
                return filteredBoardRunning.filter { itemMatchesTopics($0, topicIds: activeIdSet) }.count
            }
            let unionThreads = Set(activeList.flatMap(\.threadIds))
            return unionThreads.filter { runningThreadIds.contains($0) }.count
        }()

        return AboveComposerTraySnapshot(
            runningWorkers: running,
            inlineWorkers: inline,
            overflowWorkerCount: overflow,
            needsYouCount: totalNeeds,
            scopedNeedsYouCount: scopedNeeds,
            scopedRunningCount: scopedRunning,
            openTopics: open,
            topicSummaries: summaries,
            activeTopic: active,
            activeTopics: activeList
        )
    }
}

// MARK: - Compact 1-Line Above-Composer Topic & Status Dock

/// Borderless single-line Topic & Status strip pinned directly above `ComposerView`.
///
/// Isolated in its own `View` struct so `threadsById`, `statusBoard`, and `topics` updates
/// only re-render this slim 1-line strip and never invalidate `MainChatView`'s transcript `ForEach`.
/// Uses neutral monochrome `*` / `#` prefixes (never colored topic dots) and hides zero counts
/// so idle state stays ultra-quiet (`* All ▾`).
struct AboveComposerTray: View {
    let onOpenWorker: (String) -> Void
    let onOpenTopics: () -> Void

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset

    var body: some View {
        let summary = store.aboveComposerTray.dockSummary

        if summary.shouldShowDock {
            Button {
                PitchforkHaptics.light()
                onOpenTopics()
            } label: {
                HStack(spacing: 6) {
                    if summary.isScoped {
                        Text(summary.prefix)
                            .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            .foregroundStyle(palette.inkMuted)

                        Text(summary.title)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                    }

                    if let runText = summary.runningLabel {
                        if summary.isScoped {
                            Text("·")
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted.opacity(0.45))
                        } else {
                            Circle()
                                .fill(palette.positive)
                                .frame(width: 5.5, height: 5.5)
                        }
                        Text(runText)
                            .font(.caption)
                            .tabularDigits()
                            .foregroundStyle(summary.isScoped ? palette.positive : palette.inkSecondary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 6)

                    Image(systemName: "chevron.down")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                }
                .padding(.leading, 16)
                .padding(.trailing, foldedTrailingInset > 0 ? foldedTrailingInset : 16)
                .frame(maxWidth: .infinity, minHeight: 30)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .background(palette.bg)
            .accessibilityLabel(summary.accessibilityLabel)
            .accessibilityIdentifier("above-composer-topic-dock")
        }
    }
}

// MARK: - Shared Topics & Status Bottom Sheet

/// Native bottom sheet opened from the 1-line Topic & Status dock or StatusView's `Change topic`.
/// Updates `store.activeTopicId` globally across Main Chat, StatusView, and Composer.
struct TopicsStatusSheet: View {
    var onOpenWorker: ((String) -> Void)? = nil

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let snapshot = store.aboveComposerTray
        let allRunningCount = !store.statusBoard.running.isEmpty
            ? AboveComposerTraySnapshot.filterTrulyRunningItems(
                store.statusBoard.running,
                threadsById: store.threadsById,
                reviewerThreadIds: store.reviewerThreadIds
            ).count
            : snapshot.runningWorkers.count

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            sheetSectionHeader("Topics")
                            Spacer()
                            if store.selectedTopicIds.count > 1 {
                                Button {
                                    PitchforkHaptics.selection()
                                    store.clearTopicScope()
                                } label: {
                                    Text("Watching \(store.selectedTopicIds.count) · Reset")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(palette.inkMuted)
                                        .padding(.horizontal, 10)
                                        .padding(.bottom, 4)
                                }
                                .buttonStyle(.plain)
                            }
                        }

                        topicRow(
                            prefix: "*",
                            title: "All Topics",
                            needsYouCount: snapshot.needsYouCount,
                            runningCount: allRunningCount,
                            relativeTime: nil,
                            isSelected: store.selectedTopicIds.isEmpty,
                            onSelect: {
                                PitchforkHaptics.selection()
                                store.clearTopicScope()
                                dismiss()
                            },
                            onToggleWatch: nil
                        )

                        ForEach(snapshot.topicSummaries) { topic in
                            let watched = store.selectedTopicIds.contains(topic.id)
                            topicRow(
                                prefix: "#",
                                title: topic.title,
                                needsYouCount: topic.needsYouCount,
                                runningCount: topic.runningCount,
                                relativeTime: topic.relativeTimeLabel(),
                                isSelected: watched,
                                onSelect: {
                                    PitchforkHaptics.selection()
                                    store.selectSingleTopic(topic.id)
                                    dismiss()
                                },
                                onToggleWatch: {
                                    PitchforkHaptics.selection()
                                    store.toggleWatchedTopic(topic.id)
                                }
                            )
                        }

                        if snapshot.topicSummaries.isEmpty {
                            Text("No active topics yet.")
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                        }
                    }

                    if !snapshot.runningWorkers.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            sheetSectionHeader("Running workers")

                            ForEach(snapshot.runningWorkers) { worker in
                                Button {
                                    PitchforkHaptics.light()
                                    dismiss()
                                    if let onOpenWorker {
                                        onOpenWorker(worker.id)
                                    } else {
                                        store.selectedThreadId = worker.id
                                    }
                                } label: {
                                    HStack(spacing: 10) {
                                        Circle()
                                            .fill(palette.positive)
                                            .frame(width: 6, height: 6)

                                        Text(worker.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)

                                        Spacer(minLength: 8)

                                        workerElapsedText(worker)

                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundStyle(palette.inkMuted)
                                    }
                                    .padding(.horizontal, 10)
                                    .frame(maxWidth: .infinity, minHeight: 42, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if store.needsYouCount > 0 {
                        Rectangle()
                            .fill(palette.line.opacity(0.6))
                            .frame(height: 0.75)

                        Button {
                            PitchforkHaptics.light()
                            dismiss()
                            store.selectedTab = .main
                        } label: {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(palette.warning)
                                    .frame(width: 6, height: 6)
                                Text("Needs you")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                Text("\(store.pendingApprovals.count)")
                                    .font(.caption.weight(.semibold))
                                    .tabularDigits()
                                    .foregroundStyle(palette.warning)
                                Spacer()
                                Text("Open Main")
                                    .font(.caption)
                                    .foregroundStyle(palette.inkMuted)
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .padding(.horizontal, 12)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .background(
                                palette.isDark ? Color.white.opacity(0.05) : Color.black.opacity(0.04),
                                in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                    Button {
                        PitchforkHaptics.light()
                        dismiss()
                        if posture.splitsWorkbench {
                            store.workbenchTab = .projects
                            store.workbenchOpen = true
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Text("Browse all Projects")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(palette.inkSecondary)
                            Image(systemName: "arrow.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.inkMuted)
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
            .background(palette.bgElevated.ignoresSafeArea())
            .navigationTitle("Topics & Status")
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
    }

    private func sheetSectionHeader(_ title: String) -> some View {
        Text(title.uppercased())
            .font(.system(size: 11, weight: .semibold))
            .tracking(0.5)
            .foregroundStyle(palette.inkMuted)
            .padding(.horizontal, 10)
            .padding(.bottom, 4)
    }

    private func topicRow(
        prefix: String,
        title: String,
        needsYouCount: Int,
        runningCount: Int,
        relativeTime: String?,
        isSelected: Bool,
        onSelect: @escaping () -> Void,
        onToggleWatch: (() -> Void)?
    ) -> some View {
        HStack(spacing: 2) {
            Button(action: onSelect) {
                HStack(spacing: 10) {
                    Text(prefix)
                        .font(.system(size: 13, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: 14)

                    Text(title)
                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)

                    Spacer(minLength: 6)

                    HStack(spacing: 6) {
                        if needsYouCount > 0 {
                            Text("\(needsYouCount) need you")
                                .font(.caption2.weight(.medium))
                                .tabularDigits()
                                .foregroundStyle(palette.warning)
                        }
                        if runningCount > 0 {
                            Text("\(runningCount) running")
                                .font(.caption2.weight(.medium))
                                .tabularDigits()
                                .foregroundStyle(palette.positive)
                        }
                        if let relativeTime, !relativeTime.isEmpty {
                            Text(relativeTime)
                                .font(.caption2)
                                .tabularDigits()
                                .foregroundStyle(palette.inkMuted)
                        }
                        if needsYouCount == 0 && runningCount == 0 && (relativeTime?.isEmpty ?? true) {
                            Text("quiet")
                                .font(.caption2)
                                .foregroundStyle(palette.inkMuted.opacity(0.75))
                        }
                        if onToggleWatch == nil && isSelected {
                            Image(systemName: "checkmark")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.inkSecondary)
                                .padding(.leading, 2)
                        }
                    }
                }
                .padding(.leading, 10)
                .padding(.trailing, onToggleWatch == nil ? 10 : 4)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if let onToggleWatch {
                Button(action: onToggleWatch) {
                    Image(systemName: isSelected ? "checkmark.circle.fill" : "plus.circle")
                        .font(.system(size: 16, weight: .regular))
                        .foregroundStyle(isSelected ? palette.inkSecondary : palette.inkMuted.opacity(0.65))
                        .frame(width: 38, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isSelected ? "Stop watching \(title)" : "Watch \(title) alongside other topics")
            }
        }
        .background(
            isSelected
                ? (palette.isDark ? Color.white.opacity(0.06) : Color.black.opacity(0.05))
                : Color.clear,
            in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
        )
    }

    @ViewBuilder
    private func workerElapsedText(_ worker: AboveComposerTrayWorker) -> some View {
        if worker.status == .waitingChildren {
            Text("waiting")
                .font(.caption2)
                .foregroundStyle(palette.inkMuted)
        } else if let startDate = worker.startDate {
            Text(startDate, style: .relative)
                .font(.caption2)
                .tabularDigits()
                .foregroundStyle(palette.positive.opacity(0.9))
                .lineLimit(1)
        }
    }
}
