import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - All Topics Hub List

public struct TopicsHubView: View {
    public var isTabRoot: Bool

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var selectedFilter: TopicsHubFilter = .active
    @State private var searchText = ""

    public init(isTabRoot: Bool = false) {
        self.isTabRoot = isTabRoot
    }

    private var filteredTopics: [Topic] {
        TopicsHubFilter.filter(store.topics, by: selectedFilter, query: searchText)
    }

    public var body: some View {
        let hideFoldedRootChrome = isTabRoot && posture == .folded
        VStack(spacing: 0) {
            if hideFoldedRootChrome {
                foldedHeaderBar
            }

            filterBar

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    let topics = filteredTopics
                    if topics.isEmpty {
                        emptyState
                    } else {
                        ForEach(Array(topics.enumerated()), id: \.element.id) { index, topic in
                            NavigationLink(value: LibraryRoute.topicDetail(id: topic.id, title: topic.title)) {
                                topicRow(topic)
                            }
                            .buttonStyle(.plain)

                            if index < topics.count - 1 {
                                Rectangle()
                                    .fill(palette.line.opacity(0.6))
                                    .frame(height: 0.75)
                                    .padding(.leading, 16)
                            }
                        }
                    }
                }
                .padding(.bottom, 28)
            }
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Topics")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(hideFoldedRootChrome ? .hidden : .visible, for: .navigationBar)
        .duoBackButtonHidden(posture == .folded && !isTabRoot)
        .modifier(TopicsSearchableModifier(enabled: !hideFoldedRootChrome, text: $searchText))
        .refreshable {
            await store.refreshStatusBoard()
            if !store.isDemo {
                async let p: Void = store.loadPages()
                async let d: Void = store.loadDesigns()
                _ = await (p, d)
            }
        }
        .task {
            if !store.isDemo {
                async let s: Void = store.refreshStatusBoard()
                async let p: Void = store.loadPages()
                async let d: Void = store.loadDesigns()
                _ = await (s, p, d)
            }
        }
    }

    private var foldedHeaderBar: some View {
        HStack {
            Spacer()
            Text("Topics")
                .font(.headline.weight(.semibold))
                .foregroundStyle(palette.ink)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(palette.bgElevated.opacity(0.92))
        .overlay(alignment: .bottom) {
            Divider().overlay(palette.line)
        }
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(TopicsHubFilter.allCases) { filter in
                    let isSelected = selectedFilter == filter
                    Button {
                        PitchforkHaptics.selection()
                        withAnimation(.easeOut(duration: 0.16)) {
                            selectedFilter = filter
                        }
                    } label: {
                        Text(filter.label)
                            .font(.caption.weight(isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(
                                isSelected
                                    ? (palette.isDark ? Color.white.opacity(0.09) : Color.black.opacity(0.07))
                                    : Color.clear,
                                in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(palette.bg)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.line.opacity(0.65))
                .frame(height: 0.75)
        }
    }

    private var emptyState: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                 ? "No \(selectedFilter == .all ? "" : selectedFilter.label.lowercased() + " ")topics"
                 : "No matching topics")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
            Text("Topics gather related pages, designs, messages, and workers.")
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.vertical, 28)
    }

    private func topicRow(_ topic: Topic) -> some View {
        let needsCount = store.deduplicatedNeedsYou.filter {
            AboveComposerTraySnapshot.itemMatchesTopic($0, topicId: topic.id)
        }.count
        let runningCount = AboveComposerTraySnapshot.filterTrulyRunningItems(
            store.statusBoard.running,
            threadsById: store.threadsById,
            reviewerThreadIds: store.reviewerThreadIds
        ).filter {
            AboveComposerTraySnapshot.itemMatchesTopic($0, topicId: topic.id)
        }.count
        let counts = store.topicCounts(for: topic)
        let countsText = TopicScopeFilter.countsLabel(
            pages: counts.pages,
            designs: counts.designs,
            workers: counts.workers
        )
        let updatedAge = PitchforkTime.compactAge(since: topic.lastTouchedAt ?? topic.updatedAt)

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("#")
                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.inkMuted)

                Text(topic.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 8)

                Text(topic.status.lowercased())
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkMuted)

                if !updatedAge.isEmpty {
                    Text("·")
                        .font(.caption2)
                        .foregroundStyle(palette.inkMuted.opacity(0.5))
                    Text(updatedAge)
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(palette.inkMuted.opacity(0.7))
            }

            if !topic.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(topic.summary)
                    .font(.caption)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(2)
                    .padding(.leading, 18)
            }

            if let next = topic.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines), !next.isEmpty {
                Text("Next: \(next)")
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(1)
                    .padding(.leading, 18)
            }

            if needsCount > 0 || runningCount > 0 || !countsText.isEmpty {
                HStack(spacing: 8) {
                    if needsCount > 0 {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(palette.warning)
                                .frame(width: 5, height: 5)
                            Text("\(needsCount) need")
                                .font(.caption2.weight(.medium))
                                .tabularDigits()
                                .foregroundStyle(palette.warning)
                        }
                    }

                    if runningCount > 0 {
                        HStack(spacing: 4) {
                            Circle()
                                .fill(palette.positive)
                                .frame(width: 5, height: 5)
                            Text("\(runningCount) run")
                                .font(.caption2.weight(.medium))
                                .tabularDigits()
                                .foregroundStyle(palette.positive)
                        }
                    }

                    if !countsText.isEmpty {
                        Text(countsText)
                            .font(.caption2)
                            .tabularDigits()
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(1)
                    }
                }
                .padding(.leading, 18)
                .padding(.top, 1)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

// MARK: - Topic Hub Detail Dossier

public struct TopicHubDetailView: View {
    let topicId: String
    let initialTitle: String

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var hub: TopicHubResponse?
    @State private var isLoading = true

    public init(topicId: String, initialTitle: String) {
        self.topicId = topicId
        self.initialTitle = initialTitle
    }

    private var activeTopic: Topic? {
        hub?.topic ?? store.topics.first(where: { $0.id == topicId })
    }

    private var displayTitle: String {
        activeTopic?.title ?? initialTitle
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 20) {
                headerSection

                if let topic = activeTopic {
                    summarySection(topic)
                }

                if isLoading && hub == nil {
                    ProgressView("Loading topic…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                } else if let hub {
                    pagesAndDesignsSection(pages: hub.pages, designs: hub.designs)

                    let wikiPaths = hub.relatedWikiPaths
                    if !wikiPaths.isEmpty {
                        relatedWikiSection(wikiPaths)
                    }

                    if !hub.attachments.isEmpty {
                        attachmentsSection(hub.attachments)
                    }

                    messagesSection(hub.messages)

                    workersSection(hub.threads)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle(displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .refreshable {
            await loadHub()
        }
        .task(id: topicId) {
            if let cached = store.topicHubCache[topicId] ?? store.synthesizeTopicHub(id: topicId) {
                hub = cached
            }
            isLoading = hub == nil
            await loadHub()
            isLoading = false
            store.reportViewport(kind: "topic", title: displayTitle, artifactId: topicId)
        }
    }

    private func loadHub() async {
        if let loaded = await store.loadTopicHub(id: topicId) {
            hub = loaded
        }
    }

    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text("#")
                    .font(.system(size: 19, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.inkMuted)
                Text(displayTitle)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                if let status = activeTopic?.status {
                    Text(status.lowercased())
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.inkMuted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            palette.isDark ? Color.white.opacity(0.06) : Color.black.opacity(0.05),
                            in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                        )
                }
            }

            HStack(spacing: 10) {
                Button {
                    PitchforkHaptics.light()
                    store.selectedTopicId = topicId
                    if posture.splitsWorkbench {
                        store.workbenchOpen = true
                    } else {
                        store.selectedTab = .main
                    }
                    store.showToast("Scoped to #\(displayTitle)")
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "scope")
                            .font(.caption.weight(.semibold))
                        Text("Zoom Chat")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(palette.ink)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(
                        palette.isDark ? Color.white.opacity(0.08) : Color.black.opacity(0.06),
                        in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                    )
                }
                .buttonStyle(.plain)

                if let seq = activeTopic?.ledgerSeq, seq > 0 {
                    Button {
                        PitchforkHaptics.light()
                        store.jumpToMain(seq: seq)
                        if posture == .folded {
                            duoNav.popToRoot(on: store.selectedTab)
                        }
                    } label: {
                        Text("Origin #\(seq)")
                            .font(.caption.weight(.medium))
                            .tabularDigits()
                            .foregroundStyle(palette.inkMuted)
                    }
                    .buttonStyle(.plain)
                }

                Spacer()
            }
        }
        .padding(.bottom, 4)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.line.opacity(0.65))
                .frame(height: 0.75)
                .offset(y: 10)
        }
    }

    @ViewBuilder
    private func summarySection(_ topic: Topic) -> some View {
        let hasSummary = !topic.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasNext = !(topic.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if hasSummary || hasNext {
            VStack(alignment: .leading, spacing: 8) {
                sectionHeader("Summary")

                if hasSummary {
                    MarkdownTextView(markdown: topic.summary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let next = topic.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines), !next.isEmpty {
                    HStack(alignment: .top, spacing: 6) {
                        Text("Next")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(palette.inkMuted)
                            .padding(.top, 2)
                        MarkdownTextView(markdown: next)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private func pagesAndDesignsSection(pages: [PageSummary], designs: [DesignSummary]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Pages & Designs")

            if pages.isEmpty && designs.isEmpty {
                Text("No linked pages or designs yet.")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                    .padding(.vertical, 4)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(pages.enumerated()), id: \.element.id) { index, page in
                        NavigationLink(value: LibraryRoute.pageDetail(id: page.id, title: page.title)) {
                            HStack(spacing: 10) {
                                Image(systemName: "doc.richtext")
                                    .font(.caption)
                                    .foregroundStyle(palette.inkMuted)
                                    .frame(width: 18)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(page.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    Text("\(page.kind.capitalized) · \(PitchforkTime.compactAge(since: page.updatedAt))")
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(palette.inkMuted.opacity(0.7))
                            }
                            .padding(.vertical, 9)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if index < pages.count - 1 || !designs.isEmpty {
                            Rectangle()
                                .fill(palette.line.opacity(0.5))
                                .frame(height: 0.75)
                                .padding(.leading, 28)
                        }
                    }

                    ForEach(Array(designs.enumerated()), id: \.element.id) { index, design in
                        NavigationLink(value: LibraryRoute.designDetail(id: design.id, title: design.title)) {
                            HStack(spacing: 10) {
                                Image(systemName: "rectangle.3.group")
                                    .font(.caption)
                                    .foregroundStyle(palette.inkMuted)
                                    .frame(width: 18)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(design.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    Text("\(design.screens.count) \(design.screens.count == 1 ? "screen" : "screens") · \(PitchforkTime.compactAge(since: design.updatedAt))")
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(palette.inkMuted.opacity(0.7))
                            }
                            .padding(.vertical, 9)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if index < designs.count - 1 {
                            Rectangle()
                                .fill(palette.line.opacity(0.5))
                                .frame(height: 0.75)
                                .padding(.leading, 28)
                        }
                    }
                }
            }
        }
    }

    private func relatedWikiSection(_ paths: [String]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Related Wiki")

            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(paths.enumerated()), id: \.element) { index, path in
                    let entry = WikiTreeEntry.resolve(path: path, in: store.wikiEntries)
                    NavigationLink(value: LibraryRoute.wikiNode(entry)) {
                        HStack(spacing: 10) {
                            Image(systemName: "book.closed")
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 18)
                            Text(path)
                                .font(.system(size: 13.5, design: .monospaced))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.inkMuted.opacity(0.7))
                        }
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if index < paths.count - 1 {
                        Rectangle()
                            .fill(palette.line.opacity(0.5))
                            .frame(height: 0.75)
                            .padding(.leading, 28)
                    }
                }
            }
        }
    }

    private func attachmentsSection(_ attachments: [TopicHubAttachment]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Attachments")

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 10) {
                    ForEach(attachments) { attachment in
                        Button {
                            PitchforkHaptics.light()
                            store.jumpToMain(seq: attachment.seq)
                            if posture == .folded {
                                duoNav.popToRoot(on: store.selectedTab)
                            }
                        } label: {
                            TopicAttachmentThumb(attachment: attachment)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.vertical, 2)
            }
        }
    }

    private func messagesSection(_ messages: [LedgerEntry]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Messages")

            if messages.isEmpty {
                Text("No tagged messages yet.")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                    .padding(.vertical, 4)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    let ordered = Array(messages.sorted { $0.seq > $1.seq }.prefix(25))
                    ForEach(Array(ordered.enumerated()), id: \.element.id) { index, entry in
                        Button {
                            PitchforkHaptics.light()
                            store.jumpToMain(seq: entry.seq)
                            if posture == .folded {
                                duoNav.popToRoot(on: store.selectedTab)
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(entry.role == "human" ? "You" : "Main")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(entry.role == "human" ? palette.ink : palette.inkSecondary)
                                    Text("#\(entry.seq)")
                                        .font(.caption2.monospaced())
                                        .tabularDigits()
                                        .foregroundStyle(palette.inkMuted)
                                    Spacer()
                                    Text(PitchforkTime.clockLabel(entry.createdAt))
                                        .font(.caption2)
                                        .tabularDigits()
                                        .foregroundStyle(palette.inkMuted)
                                }
                                Text(PitchforkMarkdownPlainText.preview(for: entry.text, maxLength: 160))
                                    .font(.caption)
                                    .foregroundStyle(palette.inkSecondary)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                            }
                            .padding(.vertical, 9)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if index < ordered.count - 1 {
                            Rectangle()
                                .fill(palette.line.opacity(0.5))
                                .frame(height: 0.75)
                        }
                    }
                }
            }
        }
    }

    private func workersSection(_ threads: [ThreadSummary]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeader("Workers & Activity")

            if threads.isEmpty {
                Text("No linked workers yet.")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                    .padding(.vertical, 4)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(threads.enumerated()), id: \.element.id) { index, thread in
                        Button {
                            PitchforkHaptics.light()
                            store.selectedThreadId = thread.id
                        } label: {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(workerStatusColor(thread.typedStatus))
                                    .frame(width: 6, height: 6)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(thread.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    Text(thread.typedStatus.label)
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                }

                                Spacer(minLength: 8)

                                workerDurationText(thread)

                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(palette.inkMuted.opacity(0.7))
                            }
                            .padding(.vertical, 9)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if index < threads.count - 1 {
                            Rectangle()
                                .fill(palette.line.opacity(0.5))
                                .frame(height: 0.75)
                                .padding(.leading, 16)
                        }
                    }
                }
            }
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title.uppercased())
            .font(.system(size: 11, weight: .semibold))
            .tracking(0.5)
            .foregroundStyle(palette.inkMuted)
    }

    private func workerStatusColor(_ status: ThreadStatus) -> Color {
        switch status {
        case .active, .waitingChildren: return palette.positive
        case .waitingApproval, .waitingHuman, .readyToLand: return palette.warning
        case .failed, .interrupted: return palette.danger
        case .landed, .discarded: return palette.inkMuted.opacity(0.6)
        }
    }

    @ViewBuilder
    private func workerDurationText(_ thread: ThreadSummary) -> some View {
        if thread.typedStatus.isActive, let start = PitchforkTime.parse(thread.createdAt) {
            Text(start, style: .relative)
                .font(.caption2)
                .tabularDigits()
                .foregroundStyle(palette.positive.opacity(0.9))
                .lineLimit(1)
        } else if let finished = WorkerStatsSummary.finishedDurationLabel(for: thread) {
            Text(finished)
                .font(.caption2)
                .tabularDigits()
                .foregroundStyle(palette.inkMuted)
        }
    }
}

private struct TopicsSearchableModifier: ViewModifier {
    let enabled: Bool
    @Binding var text: String

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            content.searchable(text: $text, prompt: "Search topics")
        } else {
            content
        }
    }
}

private struct TopicAttachmentThumb: View {
    let attachment: TopicHubAttachment

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    #if canImport(UIKit)
    @State private var uiImage: UIImage?
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Group {
                #if canImport(UIKit)
                if let resolved = uiImage ?? AttachmentImageCache.shared.image(forKey: attachment.blobHash) {
                    Image(uiImage: resolved)
                        .resizable()
                        .scaledToFill()
                } else {
                    placeholderView
                }
                #else
                placeholderView
                #endif
            }
            .frame(width: 96, height: 72)
            .clipShape(RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                    .strokeBorder(palette.line, lineWidth: 0.75)
            )

            Text("#\(attachment.seq)")
                .font(.caption2.monospaced())
                .tabularDigits()
                .foregroundStyle(palette.inkMuted)
        }
        .frame(width: 96, alignment: .leading)
        .task(id: attachment.blobHash) {
            #if canImport(UIKit)
            let startGeneration = AttachmentImageCache.shared.generation
            if let cached = AttachmentImageCache.shared.image(forKey: attachment.blobHash) {
                uiImage = cached
                return
            }
            guard let data = await store.fetchBlobData(hash: attachment.blobHash) else { return }
            guard !Task.isCancelled, AttachmentImageCache.shared.generation == startGeneration else { return }
            if let decoded = AttachmentImageCache.shared.decodeAndCache(
                data: data,
                forKey: attachment.blobHash,
                expectedGeneration: startGeneration
            ) {
                uiImage = decoded
            }
            #endif
        }
    }

    private var placeholderView: some View {
        ZStack {
            palette.surface
            Image(systemName: "photo")
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
        }
    }
}
