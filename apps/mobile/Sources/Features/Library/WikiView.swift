import SwiftUI

public struct WikiView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @State private var searchText = ""
    @State private var auditing = false
    @State private var cullExpanded = false
    @State private var searchBackActionId = UUID()
    @State private var confirmingCullApply = false

    public init() {}

    private var entriesByPath: [String: WikiTreeEntry] {
        Dictionary(store.wikiEntries.map { ($0.path, $0) }, uniquingKeysWith: { _, latest in latest })
    }

    private var activeCullBatch: WikiCullBatch? {
        store.wikiCullBatches.first(where: { $0.status == .pendingReview })
            ?? store.wikiCullBatches.first(where: { $0.status == .running })
    }

    private var flaggedPaths: Set<String> {
        guard let batch = activeCullBatch, batch.status == .pendingReview else { return [] }
        return Set(batch.proposals.map(\.path))
    }

    public var body: some View {
        let filtered = filteredEntries
        let groups = groupedFolders(from: filtered)
        let isFolded = posture == .folded
        let trailingPad: CGFloat = isFolded ? 0 : (foldedTrailingInset > 0 ? foldedTrailingInset : 0)

        VStack(spacing: 0) {
            if isFolded && duoNav.wikiSearchOpen {
                foldedSearchBar
            }

            List {
                if let batch = activeCullBatch {
                    Section {
                        wikiCullBanner(batch)
                            .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 4, trailing: 4))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }

                if let rootEntry = filtered.first(where: { $0.path == "/root.md" }) {
                    Section {
                        NavigationLink(value: LibraryRoute.wikiNode(rootEntry)) {
                            wikiRow(rootEntry)
                        }
                    }
                }

                ForEach(groups, id: \.folder) { group in
                    DisclosureGroup(
                        isExpanded: Binding(
                            get: { duoNav.wikiExpandedFolders.contains(group.folder) || !searchText.isEmpty },
                            set: { isOpen in
                                if isOpen { duoNav.wikiExpandedFolders.insert(group.folder) }
                                else { duoNav.wikiExpandedFolders.remove(group.folder) }
                                let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: store.wikiEntries)
                                duoNav.syncWikiExpandedFlag(allFolders: allFolders)
                            }
                        )
                    ) {
                        ForEach(group.entries) { entry in
                            NavigationLink(value: LibraryRoute.wikiNode(entry)) {
                                wikiRow(entry)
                            }
                        }
                    } label: {
                        HStack {
                            Label(group.folder.capitalized, systemImage: "folder")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                            Spacer()
                            Text("\(group.entries.count)")
                                .font(.caption2)
                                .tabularDigits()
                                .foregroundStyle(palette.inkMuted)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .padding(.trailing, isFolded ? 0 : max(0, trailingPad - 12))
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Wiki")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(isFolded ? .hidden : .visible, for: .navigationBar)
        .duoBackButtonHidden(isFolded)
        .conditionalSearchable(enabled: !isFolded, text: $searchText, prompt: "Search Wiki")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task {
                        auditing = true
                        defer { auditing = false }
                        _ = await store.triggerWikiCull()
                    }
                } label: {
                    if auditing {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Cull audit", systemImage: "arrow.triangle.2.circlepath")
                    }
                }
                .disabled(auditing)
                .accessibilityLabel("Run wiki cull audit")
            }
        }
        .onChange(of: duoNav.wikiSearchOpen) { _, isOpen in
            if !isOpen { searchText = "" }
            if isFolded && isOpen {
                duoNav.registerBackAction(id: searchBackActionId, on: .wiki, label: "Close search", rootOnly: true) {
                    withAnimation(.easeOut(duration: 0.18)) {
                        duoNav.wikiSearchOpen = false
                        searchText = ""
                    }
                }
            } else {
                duoNav.unregisterBackAction(id: searchBackActionId, on: .wiki)
            }
        }
        .onChange(of: posture) { _, next in
            if next != .folded {
                duoNav.unregisterBackAction(id: searchBackActionId, on: .wiki)
            }
        }
        .onAppear {
            let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: store.wikiEntries)
            duoNav.syncWikiExpandedFlag(allFolders: allFolders)
        }
        .refreshable {
            await store.loadWikiTree(forceRefresh: true)
            await store.loadWikiUsage()
            await store.loadWikiCullBatches()
        }
        .task {
            await store.loadWikiTree()
            await store.loadWikiUsage()
            await store.loadWikiCullBatches()
            consumeAutoExpandCullFlag()
        }
        .onAppear {
            consumeAutoExpandCullFlag()
        }
        .onChange(of: store.autoExpandWikiCullBatchId) { _, _ in
            consumeAutoExpandCullFlag()
        }
    }

    private func consumeAutoExpandCullFlag() {
        guard let targetId = store.autoExpandWikiCullBatchId else { return }
        if targetId == "__active__" || activeCullBatch?.id == targetId || store.wikiCullBatches.contains(where: { $0.id == targetId }) {
            cullExpanded = true
            store.autoExpandWikiCullBatchId = nil
        }
    }

    private var foldedSearchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
            TextField("Search Wiki…", text: $searchText)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
            if !searchText.isEmpty {
                Button { searchText = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.inkMuted)
                }
                .buttonStyle(.plain)
            }
            Button("Done") {
                withAnimation(.easeOut(duration: 0.18)) {
                    duoNav.wikiSearchOpen = false
                    searchText = ""
                }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(palette.accent)
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(palette.surface)
        .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
    }

    @ViewBuilder
    private func wikiCullBanner(_ batch: WikiCullBatch) -> some View {
        if batch.status == .running {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Wiki cull audit is running…")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                Spacer()
            }
            .padding(12)
            .background(palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
            )
            .accessibilityIdentifier("wiki-cull-banner-running")
        } else {
            let actionCopy = WikiCullActionCopy.make(for: batch.proposals)
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 8) {
                    Circle()
                        .fill(palette.warning)
                        .frame(width: 7, height: 7)
                        .padding(.top, 5)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(batch.summary.isEmpty
                             ? "Wiki cull — \(batch.proposals.count) suggested \(batch.proposals.count == 1 ? "cleanup" : "cleanups")"
                             : WikiCullApprovalMatcher.stripBatchIds(from: batch.summary))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                        Text(actionCopy.helperNote)
                            .font(.caption2)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    Spacer(minLength: 4)
                    Button {
                        Task { _ = await store.dismissWikiCullBatch(id: batch.id) }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 28, height: 28)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss cull batch")
                }

                HStack(spacing: 8) {
                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            cullExpanded.toggle()
                        }
                    } label: {
                        Text(cullExpanded ? "Hide items" : "Review items")
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                            .background(palette.surface, in: Capsule())
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)

                    if confirmingCullApply {
                        Button {
                            confirmingCullApply = false
                            Task { _ = await store.applyWikiCullBatch(id: batch.id) }
                        } label: {
                            Text(actionCopy.confirmLabel)
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .foregroundStyle(palette.isDark ? palette.bg : .white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(palette.danger, in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)

                        Button {
                            confirmingCullApply = false
                        } label: {
                            Text("Cancel")
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .foregroundStyle(palette.inkSecondary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button {
                            if actionCopy.isDestructive {
                                confirmingCullApply = true
                            } else {
                                Task { _ = await store.applyWikiCullBatch(id: batch.id) }
                            }
                        } label: {
                            Text(actionCopy.primaryLabel)
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .foregroundStyle(actionCopy.isDestructive ? (palette.isDark ? palette.bg : .white) : palette.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(actionCopy.isDestructive ? palette.positive : palette.surface, in: Capsule())
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }

                    Spacer(minLength: 0)
                }

                if cullExpanded && !batch.proposals.isEmpty {
                    Divider().overlay(palette.warning.opacity(0.35))
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(batch.proposals) { prop in
                            let actionLower = prop.action.lowercased()
                            let actionColor: Color = actionLower == "delete"
                                ? palette.danger
                                : (actionLower == "promote" ? palette.info : palette.warning)
                            Button {
                                let route = LibraryRoute.wikiNode(store.wikiEntry(for: prop.path))
                                if duoNav.wikiPath.last != route {
                                    duoNav.wikiPath.append(route)
                                }
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(prop.action.uppercased())
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(actionColor)
                                            .fixedSize()
                                        Text(WikiDisplayHelpers.displayName(for: prop.path, entriesByPath: entriesByPath))
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                        Spacer(minLength: 4)
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 9, weight: .semibold))
                                            .foregroundStyle(palette.inkMuted)
                                    }
                                    if let target = prop.targetPath, !target.isEmpty {
                                        Text("→ \(WikiDisplayHelpers.displayName(for: target, entriesByPath: entriesByPath))")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(palette.inkSecondary)
                                            .lineLimit(1)
                                            .truncationMode(.tail)
                                    }
                                    Text(WikiCullApprovalMatcher.stripBatchIds(from: prop.reason))
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkSecondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(12)
            .background(palette.warning.opacity(palette.isDark ? 0.14 : 0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(palette.warning.opacity(0.4), lineWidth: 0.75)
            )
            .accessibilityIdentifier("wiki-cull-banner-\(batch.id)")
        }
    }

    private var filteredEntries: [WikiTreeEntry] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return store.wikiEntries }
        return store.wikiEntries.filter {
            $0.title.lowercased().contains(q)
                || $0.summary.lowercased().contains(q)
                || WikiDisplayHelpers.displayName(for: $0.path, entriesByPath: entriesByPath).lowercased().contains(q)
        }
    }

    private func groupedFolders(from entries: [WikiTreeEntry]) -> [(folder: String, entries: [WikiTreeEntry])] {
        var map: [String: [WikiTreeEntry]] = [:]
        for entry in entries where entry.path != "/root.md" {
            let trimmed = entry.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            let folder = trimmed.split(separator: "/").first.map(String.init) ?? "other"
            map[folder, default: []].append(entry)
        }
        return map.keys.sorted().map { key in
            (folder: key, entries: (map[key] ?? []).sorted { $0.path < $1.path })
        }
    }

    private func wikiRow(_ entry: WikiTreeEntry) -> some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(WikiDisplayHelpers.displayName(for: entry.path, entriesByPath: entriesByPath))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                if !entry.summary.isEmpty {
                    Text(entry.summary)
                        .font(.caption2)
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(2)
                }
            }
            Spacer()
            if flaggedPaths.contains(entry.path) {
                Circle()
                    .fill(palette.warning)
                    .frame(width: 6.5, height: 6.5)
                    .accessibilityLabel("Suggested in pending cull batch")
            }
        }
        .padding(.vertical, 2)
    }
}

struct WikiReaderView: View {
    let entry: WikiTreeEntry
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @State private var bodyText = ""
    @State private var loading = true

    private var cleanTitle: String {
        let trimmed = entry.title.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? WikiDisplayHelpers.displayName(for: entry.path) : trimmed
    }

    private var usageStats: WikiUsageStats? {
        store.wikiUsageByPath[entry.path] ?? entry.usage
    }

    var body: some View {
        let trailingPad: CGFloat = foldedTrailingInset > 0 ? foldedTrailingInset : 16
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(WikiDisplayHelpers.breadcrumb(for: entry.path))
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.inkMuted)

                    HStack(spacing: 8) {
                        Text(cleanTitle)
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(palette.ink)

                        if let badge = WikiDisplayHelpers.visibleInvolvementBadge(entry.involvement) {
                            Text(badge)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(palette.inkSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(palette.surface, in: Capsule())
                                .overlay(
                                    Capsule().strokeBorder(palette.lineStrong, lineWidth: 0.6)
                                )
                        }
                    }

                    if !entry.summary.isEmpty {
                        Text(entry.summary)
                            .font(.subheadline)
                            .foregroundStyle(palette.inkSecondary)
                    }

                    Text(WikiDisplayHelpers.usageSummary(usageStats))
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                }
                .padding(.bottom, 8)
                .overlay(alignment: .bottom) {
                    Divider().overlay(palette.line)
                }

                if loading {
                    ProgressView("Loading page…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                } else {
                    MarkdownTableBodyView(markdown: bodyText)
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, trailingPad)
            .padding(.vertical, 16)
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle(cleanTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(posture == .folded ? .hidden : .visible, for: .navigationBar)
        .duoBackButtonHidden(posture == .folded)
        .task {
            let raw = await store.loadWikiBody(path: entry.path)
            let stripped = WikiDisplayHelpers.stripFrontmatter(raw)
            bodyText = WikiDisplayHelpers.stripDuplicateLeadingH1(stripped, title: cleanTitle)
            loading = false
            await store.recordWikiUsage(path: entry.path, kind: "read")
            store.reportViewport(kind: "wiki", title: cleanTitle, path: entry.path)
        }
    }
}
