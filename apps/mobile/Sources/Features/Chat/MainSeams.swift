import SwiftUI

// MARK: - Pure 1-Line Seams Model (Unit-Testable)

public struct MainTimelineSeam: Identifiable, Sendable, Equatable {
    public let id: String
    public let items: [TimelineItem]
    public let topicNames: [String]

    public var count: Int { items.count }

    /// Full readable seam label (used on unfolded Duo / Desktop widths).
    public var fullLabel: String {
        let noun = count == 1 ? "turn" : "turns"
        let topicsPart = topicNames.isEmpty ? "" : " · \(topicNames.joined(separator: ", "))"
        return "\(count) other \(noun)\(topicsPart)"
    }

    /// Compact single-line seam label tailored for folded `466×678` iPhone Duo.
    public var compactLabel: String {
        let topicsPart = topicNames.isEmpty ? "" : " · \(topicNames.joined(separator: ", "))"
        return "\(count) other\(topicsPart)"
    }

    public init(id: String, items: [TimelineItem], topicNames: [String]) {
        self.id = id
        self.items = items
        self.topicNames = topicNames
    }
}

public enum MainTimelineBlock: Identifiable, Sendable, Equatable {
    case item(TimelineItem)
    case seam(MainTimelineSeam)

    public var id: String {
        switch self {
        case .item(let item): return item.id
        case .seam(let seam): return seam.id
        }
    }
}

public enum MainSeamBuilder {
    /// Groups chronological Main timeline items into matching turns and quiet, clickable
    /// 1-line seams for contiguous runs of unrelated turns.
    ///
    /// Preserves paired Q&A turns and reply parents using the same matching rules as
    /// `TimelineItem.filterByTopics`. When `topicIds` is empty, returns all items flat
    /// with zero seams.
    public static func build(
        items: [TimelineItem],
        topicIds: Set<String>,
        topicThreadIds: Set<String> = [],
        topicsById: [String: Topic] = [:]
    ) -> [MainTimelineBlock] {
        guard !topicIds.isEmpty else {
            return items.map { .item($0) }
        }

        let matched = TimelineItem.filterByTopics(
            items,
            topicIds: topicIds,
            topicThreadIds: topicThreadIds
        )
        let matchedByEntryId = Dictionary(matched.map { ($0.entryId, $0) }, uniquingKeysWith: { _, latest in latest })
        let scopeKey = topicIds.sorted().joined(separator: ",")

        var blocks: [MainTimelineBlock] = []
        var run: [TimelineItem] = []

        func flushRun() {
            guard !run.isEmpty else { return }
            let firstSeq = run.first?.seq ?? 0
            let lastSeq = run.last?.seq ?? firstSeq
            let names = uniqueTopicNames(in: run, topicsById: topicsById)
            blocks.append(.seam(MainTimelineSeam(
                id: "seam:\(scopeKey):\(firstSeq)-\(lastSeq)",
                items: run,
                topicNames: names
            )))
            run.removeAll(keepingCapacity: true)
        }

        for item in items {
            if let matchedItem = matchedByEntryId[item.entryId] {
                flushRun()
                blocks.append(.item(matchedItem))
            } else {
                run.append(item)
            }
        }
        flushRun()
        return blocks
    }

    public static func uniqueTopicNames(
        in items: [TimelineItem],
        topicsById: [String: Topic]
    ) -> [String] {
        var names: [String] = []
        var seen = Set<String>()
        for item in items {
            let resolved: String? = {
                if let title = item.topicTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                    return title
                }
                if let tid = item.topicId, let title = topicsById[tid]?.title.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
                    return title
                }
                return nil
            }()
            if let name = resolved {
                if seen.insert(name.lowercased()).inserted {
                    names.append(name)
                }
            }
        }
        if names.isEmpty && !items.isEmpty {
            names.append("Other")
        }
        return names
    }
}

// MARK: - Quiet Clickable 1-Line Seam Row

private struct HorizontalDashedLine: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let y = rect.midY
        path.move(to: CGPoint(x: rect.minX, y: y))
        path.addLine(to: CGPoint(x: rect.maxX, y: y))
        return path
    }
}

struct MainSeamRow: View {
    let seam: MainTimelineSeam
    let isExpanded: Bool
    let compact: Bool
    let onToggle: () -> Void
    let onDraft: (String) -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                PitchforkHaptics.light()
                withAnimation(.easeOut(duration: 0.16)) {
                    onToggle()
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))

                    Text(compact ? seam.compactLabel : seam.fullLabel)
                        .font(.system(size: 11.5, weight: .regular))
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)

                    HorizontalDashedLine()
                        .stroke(style: StrokeStyle(lineWidth: 0.75, dash: [3, 3]))
                        .foregroundStyle(palette.lineStrong)
                        .frame(minWidth: 10, maxWidth: .infinity)
                        .frame(height: 1)
                }
                .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("main-seam-\(seam.id)")
            .accessibilityLabel(isExpanded ? "Collapse \(seam.fullLabel)" : "Expand \(seam.fullLabel)")
            .accessibilityAddTraits(.isButton)

            if isExpanded {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(seam.items) { hiddenItem in
                        TimelineRowView(
                            item: hiddenItem,
                            isInterleaved: false,
                            showBtw: false,
                            onDraft: onDraft
                        )
                        .equatable()
                    }
                }
                .padding(.vertical, 10)
                .padding(.horizontal, 6)
                .overlay(alignment: .top) {
                    dashedHairline
                }
                .overlay(alignment: .bottom) {
                    dashedHairline
                }
                .transition(.opacity)
            }
        }
        .padding(.vertical, 2)
    }

    private var dashedHairline: some View {
        HorizontalDashedLine()
            .stroke(style: StrokeStyle(lineWidth: 0.75, dash: [3, 3]))
            .foregroundStyle(palette.line)
            .frame(height: 1)
    }
}

// MARK: - Inline Project Header Strip (Status / Delegated / Goal / Cadence / Priority / Archive / Merge)

struct MainTopicStrip: View {
    let topic: Topic
    let compact: Bool
    let showWorkers: Bool
    let onSelectMode: (TopicOwnershipMode) -> Void
    let onToggleWorkers: () -> Void
    let onShowAll: () -> Void

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @State private var showGoalEditor = false
    @State private var goalDraft = ""

    private var currentStatus: String {
        topic.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private var statusDisplayLabel: String {
        switch currentStatus {
        case "parked": return "Parked"
        case "done": return "Done"
        case "dropped", "archived": return "Archived"
        default: return "Active"
        }
    }

    private var priorityDisplayLabel: String {
        let p = topic.priority ?? 0
        if p >= 2 { return "High" }
        if p <= -1 { return "Low" }
        return "Normal"
    }

    private var mergeTargets: [Topic] {
        store.topics.filter {
            $0.id != topic.id && $0.status.lowercased() != "done" && $0.status.lowercased() != "dropped"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if compact {
                        Button {
                            PitchforkHaptics.light()
                            onShowAll()
                        } label: {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(topic.isDelegated ? palette.accent : palette.warning)
                                    .frame(width: 6, height: 6)
                                Text(topic.title)
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Image(systemName: "xmark")
                                    .font(.system(size: 8.5, weight: .bold))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .padding(.horizontal, 9)
                            .frame(height: 28)
                            .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear project filter \(topic.title)")
                        .accessibilityIdentifier("topic-filter-clear")
                    }

                    Menu {
                        ForEach([("active", "Active"), ("parked", "Parked"), ("done", "Done"), ("dropped", "Archived")], id: \.0) { value, label in
                            Button {
                                Task { _ = await store.patchProject(topicId: topic.id, status: value) }
                            } label: {
                                if currentStatus == value {
                                    Label(label, systemImage: "checkmark")
                                } else {
                                    Text(label)
                                }
                            }
                        }
                    } label: {
                        chipLabel(statusDisplayLabel, chevron: true)
                    }

                    Button {
                        PitchforkHaptics.selection()
                        let next: TopicOwnershipMode = topic.isDelegated ? .pairing : .delegated
                        onSelectMode(next)
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: topic.isDelegated ? "sparkles" : "person")
                                .font(.system(size: 10, weight: .semibold))
                            Text("Delegated")
                                .font(.system(size: 11.5, weight: topic.isDelegated ? .semibold : .medium))
                        }
                        .foregroundStyle(topic.isDelegated ? palette.accent : palette.inkSecondary)
                        .padding(.horizontal, 9)
                        .frame(height: 28)
                        .background(topic.isDelegated ? palette.accentSoft : palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .strokeBorder(topic.isDelegated ? palette.accent.opacity(0.45) : palette.lineStrong, lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(topic.isDelegated ? "Delegated on. Tap to switch to Collaborative." : "Delegated off. Tap to delegate.")
                    .accessibilityIdentifier("project-delegated-toggle")

                    if topic.isDelegated {
                        Menu {
                            ForEach([(60, "Every 1h"), (180, "Every 3h"), (360, "Every 6h"), (720, "Every 12h"), (1440, "Daily")], id: \.0) { mins, label in
                                Button {
                                    Task { _ = await store.patchProject(topicId: topic.id, checkIntervalMinutes: .some(mins)) }
                                } label: {
                                    if (topic.checkIntervalMinutes ?? 360) == mins {
                                        Label(label, systemImage: "checkmark")
                                    } else {
                                        Text(label)
                                    }
                                }
                            }
                        } label: {
                            let label = ProjectPresentation.formatCadenceShort(minutes: topic.checkIntervalMinutes ?? 360)
                            chipLabel("Every \(label)", chevron: true)
                        }
                    }

                    Menu {
                        ForEach([(2, "High"), (0, "Normal"), (-1, "Low")], id: \.0) { val, label in
                            Button {
                                Task { _ = await store.patchProject(topicId: topic.id, priority: val) }
                            } label: {
                                if (topic.priority ?? 0) == val {
                                    Label(label, systemImage: "checkmark")
                                } else {
                                    Text(label)
                                }
                            }
                        }
                    } label: {
                        chipLabel("P: \(priorityDisplayLabel)", chevron: true)
                    }

                    Button {
                        PitchforkHaptics.light()
                        onToggleWorkers()
                    } label: {
                        Text("Workers")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(showWorkers ? palette.ink : palette.inkSecondary)
                            .padding(.horizontal, 9)
                            .frame(height: 28)
                            .background(showWorkers ? palette.surfaceHover : palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("topic-workers-toggle")

                    Menu {
                        Button(role: .destructive) {
                            Task { _ = await store.patchProject(topicId: topic.id, status: "dropped") }
                        } label: {
                            Label("Archive project", systemImage: "archivebox")
                        }
                        if !mergeTargets.isEmpty {
                            Divider()
                            Menu("Merge into…") {
                                ForEach(mergeTargets.prefix(8)) { target in
                                    Button(target.title) {
                                        Task { _ = await store.mergeProject(sourceId: topic.id, targetId: target.id) }
                                    }
                                }
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 28, height: 28)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                    }
                    .accessibilityLabel("Project actions")

                    if !compact {
                        Button {
                            PitchforkHaptics.light()
                            onShowAll()
                        } label: {
                            Text("All")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(palette.inkSecondary)
                                .padding(.horizontal, 8)
                                .frame(height: 28)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("topic-filter-clear")
                    }
                }
            }

            if topic.effectiveOwnershipMode == .delegated {
                if currentStatus == "parked" || currentStatus == "queued" {
                    Text("Paused while \(currentStatus)")
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkMuted)
                        .accessibilityIdentifier("project-delegated-inactive")
                } else if store.monologueEnabled == false {
                    HStack(spacing: 8) {
                        Text("Monologue paused")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(palette.warning)
                        Button {
                            PitchforkHaptics.selection()
                            Task { _ = await store.enableMonologue() }
                        } label: {
                            Text(store.isEnablingMonologue ? "Enabling…" : "Enable Monologue")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.warning)
                                .padding(.horizontal, 9)
                                .frame(minHeight: 26)
                                .background(palette.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .strokeBorder(palette.warning.opacity(0.35), lineWidth: 0.75)
                                )
                                .padding(.vertical, 6)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(store.isEnablingMonologue)
                        .accessibilityIdentifier("project-enable-monologue")
                        Spacer(minLength: 0)
                    }
                    .accessibilityIdentifier("project-monologue-paused")
                } else {
                    Text(Topic.formatLastCheckedLabel(iso: topic.lastReconciledAt))
                        .font(.system(size: 11))
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                        .accessibilityIdentifier("project-last-checked")
                }
            }

            if showGoalEditor {
                HStack(spacing: 6) {
                    TextField(
                        topic.isDelegated ? "Standing goal…" : "Optional goal…",
                        text: $goalDraft
                    )
                    .font(.system(size: 12))
                    .foregroundStyle(palette.ink)
                    .textFieldStyle(.plain)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                    )

                    if !goalDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (topic.standingBar?.isEmpty == false) {
                        Button("Clear") {
                            goalDraft = ""
                            Task { _ = await store.patchProject(topicId: topic.id, standingBar: .some(nil)) }
                            showGoalEditor = false
                        }
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(palette.inkMuted)
                        .buttonStyle(.plain)
                    }

                    Button("Save") {
                        let clean = goalDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        let value: String? = clean.isEmpty ? nil : clean
                        Task { _ = await store.patchProject(topicId: topic.id, standingBar: .some(value)) }
                        showGoalEditor = false
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(palette.accent)
                    .buttonStyle(.plain)
                }
            } else {
                Button {
                    goalDraft = topic.standingBar ?? ""
                    showGoalEditor = true
                } label: {
                    HStack(spacing: 5) {
                        Text("Goal")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(palette.inkMuted)
                        Text(topic.standingBar?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
                             ? (topic.standingBar ?? "")
                             : (topic.isDelegated ? "Set standing goal…" : "Optional goal…"))
                            .font(.system(size: 11.5))
                            .foregroundStyle(topic.standingBar?.isEmpty == false ? palette.inkSecondary : palette.inkMuted)
                            .lineLimit(1)
                        Spacer()
                    }
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, 6)
        .background(palette.bg)
        .overlay(alignment: .bottom) {
            Rectangle().fill(palette.line).frame(height: 0.5)
        }
        .task(id: topic.effectiveOwnershipMode == .delegated) {
            if topic.effectiveOwnershipMode == .delegated && store.monologueEnabled == nil {
                await store.refreshMonologueStatus()
            }
        }
        .onChange(of: topic.id) { _, _ in
            showGoalEditor = false
            goalDraft = topic.standingBar ?? ""
        }
    }

    private func chipLabel(_ text: String, chevron: Bool) -> some View {
        HStack(spacing: 4) {
            Text(text)
                .font(.system(size: 11.5, weight: .medium))
                .lineLimit(1)
            if chevron {
                Image(systemName: "chevron.down")
                    .font(.system(size: 8.5, weight: .bold))
            }
        }
        .foregroundStyle(palette.inkSecondary)
        .padding(.horizontal, 9)
        .frame(height: 28)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(palette.lineStrong, lineWidth: 0.75)
        )
    }
}

// MARK: - In-Place Workers & Pages Subview for Filtered Topic

struct MainTopicWorkersView: View {
    let topic: Topic
    let onOpenThread: (String) -> Void
    let onOpenPage: (String, String) -> Void
    let onOpenDesign: (String, String) -> Void
    let onBackToChat: () -> Void

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture

    private var linkedThreads: [ThreadSummary] {
        let idSet = Set(topic.threadIds)
        return store.sortedThreads.filter { idSet.contains($0.id) }
    }

    private var linkedPages: [PageSummary] {
        let idSet = Set(topic.pageIds)
        return store.pages.filter { idSet.contains($0.id) }
    }

    private var linkedDesigns: [DesignSummary] {
        let idSet = Set(topic.designIds)
        return store.designs.filter { idSet.contains($0.id) }
    }

    private var dotColor: Color {
        switch DuoTopicRailBuilder.resolveDotState(
            topic: topic,
            hasNeedsReply: store.topicHasNeedsReply(topic.id),
            isRunning: linkedThreads.contains(where: { $0.typedStatus == .active || $0.typedStatus == .waitingChildren })
        ) {
        case .moving: return palette.accent
        case .waiting: return palette.warning
        case .cruise: return palette.positive
        case .resting: return palette.inkMuted.opacity(0.65)
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    if posture != .folded {
                        Button {
                            PitchforkHaptics.light()
                            onBackToChat()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "chevron.left")
                                    .font(.system(size: 11, weight: .semibold))
                                Text("Back to \(topic.title) chat")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(palette.inkSecondary)
                        }
                        .buttonStyle(.plain)
                    } else {
                        Text("Workers / Pages")
                            .font(.caption)
                            .foregroundStyle(palette.inkMuted)
                    }
                    Spacer()
                    Text(topic.effectiveOwnershipMode.label)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.inkMuted)
                }

                // Standing bar / topic summary
                let standingText = (topic.standingBar?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? topic.standingBar!
                    : (topic.summary.isEmpty ? "No standing bar set for \(topic.title)." : topic.summary)
                HStack(alignment: .top, spacing: 8) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 6.5, height: 6.5)
                        .padding(.top, 6)
                    Text(standingText)
                        .font(.system(size: 12.5))
                        .foregroundStyle(palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .strokeBorder(palette.line, lineWidth: 0.75)
                )

                sectionHeader("Worker tree", count: linkedThreads.count)

                if linkedThreads.isEmpty {
                    Text("No active or recent workers linked to this topic.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(linkedThreads.enumerated()), id: \.element.id) { index, thread in
                            Button {
                                PitchforkHaptics.light()
                                onOpenThread(thread.id)
                            } label: {
                                HStack(alignment: .center, spacing: 8) {
                                    Circle()
                                        .fill(threadDotColor(thread.typedStatus))
                                        .frame(width: 6, height: 6)
                                    VStack(alignment: .leading, spacing: 1.5) {
                                        Text(thread.title)
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                        Text(thread.landSummary ?? thread.typedStatus.label)
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(palette.inkSecondary)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 4)
                                    Text(PitchforkTime.compactAge(since: thread.updatedAt))
                                        .font(.system(size: 11))
                                        .tabularDigits()
                                        .foregroundStyle(palette.inkMuted)
                                }
                                .padding(.vertical, 7)
                                .padding(.leading, index == 0 ? 0 : 12)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if index < linkedThreads.count - 1 {
                                Rectangle()
                                    .fill(palette.line.opacity(0.6))
                                    .frame(height: 0.5)
                            }
                        }
                    }
                }

                sectionHeader("Linked Pages", count: linkedPages.count + linkedDesigns.count)

                if linkedPages.isEmpty && linkedDesigns.isEmpty {
                    Text("No linked Pages or Designs yet.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(linkedPages) { page in
                            Button {
                                PitchforkHaptics.light()
                                onOpenPage(page.id, page.title)
                            } label: {
                                HStack {
                                    Text(page.title)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(palette.inkSecondary)
                                        .lineLimit(1)
                                    Spacer()
                                    Text("Page")
                                        .font(.system(size: 11))
                                        .foregroundStyle(palette.inkMuted)
                                }
                                .padding(.vertical, 8)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Rectangle().fill(palette.line.opacity(0.6)).frame(height: 0.5)
                        }
                        ForEach(linkedDesigns) { design in
                            Button {
                                PitchforkHaptics.light()
                                onOpenDesign(design.id, design.title)
                            } label: {
                                HStack {
                                    Text(design.title)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(palette.inkSecondary)
                                        .lineLimit(1)
                                    Spacer()
                                    Text("Design")
                                        .font(.system(size: 11))
                                        .foregroundStyle(palette.inkMuted)
                                }
                                .padding(.vertical, 8)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Rectangle().fill(palette.line.opacity(0.6)).frame(height: 0.5)
                        }
                    }
                }
            }
            .padding(.top, 8)
            .padding(.bottom, 24)
        }
        .accessibilityIdentifier("main-topic-workers-view")
    }

    private func sectionHeader(_ title: String, count: Int) -> some View {
        HStack {
            Text(title.uppercased())
                .font(.system(size: 11, weight: .semibold))
                .tracking(0.35)
                .foregroundStyle(palette.inkMuted)
            Spacer()
            Text("\(count)")
                .font(.system(size: 11, weight: .medium))
                .tabularDigits()
                .foregroundStyle(palette.inkMuted)
        }
        .padding(.bottom, 4)
        .overlay(alignment: .bottom) {
            Rectangle().fill(palette.line).frame(height: 0.75)
        }
    }

    private func threadDotColor(_ status: ThreadStatus) -> Color {
        switch status {
        case .active, .waitingChildren: return palette.accent
        case .waitingApproval, .waitingHuman, .readyToLand: return palette.warning
        case .landed: return palette.positive
        case .failed, .interrupted: return palette.danger
        case .discarded: return palette.inkMuted.opacity(0.65)
        }
    }
}
