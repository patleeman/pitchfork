import SwiftUI

public struct WikiView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @State private var searchCollapsedFolders: Set<String> = []
    @State private var auditing = false
    @State private var cullExpanded = false
    @State private var confirmingCullApply = false

    private static let visualIndentStep: CGFloat = 14
    private static let baseLeadingPadding: CGFloat = 14
    private static let baseTrailingPadding: CGFloat = 16
    private static let folderIconWidth: CGFloat = 18
    private static let maxVisualIndentDepth: Int = 4
    private static let chevronFrameWidth: CGFloat = 12

    public init() {}

    private var entriesByPath: [String: WikiTreeEntry] {
        Dictionary(
            store.wikiEntries.map { (WikiTreeBuilder.canonicalPath($0.path), $0) },
            uniquingKeysWith: { _, latest in latest }
        )
    }

    private var activeCullBatch: WikiCullBatch? {
        store.wikiCullBatches.first(where: { $0.status == .pendingReview })
            ?? store.wikiCullBatches.first(where: { $0.status == .running })
    }

    private var flaggedPaths: Set<String> {
        guard let batch = activeCullBatch, batch.status == .pendingReview else { return [] }
        return Set(batch.proposals.map(\.path))
    }

    private var isFiltering: Bool {
        duoNav.isWikiFiltering
    }

    private var searchTextBinding: Binding<String> {
        Binding(
            get: { duoNav.wikiSearchText },
            set: { duoNav.wikiSearchText = $0 }
        )
    }

    private var guideLineColor: Color {
        palette.isDark ? Color.white.opacity(0.18) : Color.black.opacity(0.16)
    }

    private var splitDividerColor: Color {
        palette.isDark ? Color.white.opacity(0.28) : Color.black.opacity(0.24)
    }

    private var rowSeparatorColor: Color {
        palette.isDark ? Color.white.opacity(0.12) : Color.black.opacity(0.11)
    }

    public var body: some View {
        let fullForest = WikiTreeBuilder.build(from: store.wikiEntries)
        let allFolderKeys = WikiTreeBuilder.collectFolderKeys(in: fullForest)
        let cullFlaggedKeys = WikiTreeBuilder.cullFlaggedKeys(in: fullForest, flaggedPaths: flaggedPaths)
        let filteredForest = WikiTreeBuilder.filter(fullForest, query: duoNav.wikiSearchText)
        let filteredFolderKeys = WikiTreeBuilder.collectFolderKeys(in: filteredForest)
        let effectiveExpanded = WikiTreeBuilder.resolveExpansion(
            filtering: isFiltering,
            filteredFolderKeys: filteredFolderKeys,
            searchCollapsed: searchCollapsedFolders,
            expandedFolders: duoNav.wikiExpandedFolders
        )
        let sections = WikiTreeBuilder.buildTopSections(from: filteredForest)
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

                if sections.isEmpty && isFiltering {
                    Section {
                        VStack(spacing: 8) {
                            Text("No wiki pages match “\(duoNav.wikiSearchText.trimmingCharacters(in: .whitespacesAndNewlines))”.")
                                .font(.subheadline)
                                .foregroundStyle(palette.inkSecondary)
                                .multilineTextAlignment(.center)
                            Button("Clear search") {
                                duoNav.wikiSearchText = ""
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.accent)
                            .buttonStyle(.plain)
                            .frame(minHeight: 36)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 16)
                    }
                } else {
                    ForEach(sections) { section in
                        switch section {
                        case .singleFile(let node):
                            Section {
                                fileRowView(
                                    node: node,
                                    depth: 0,
                                    leadingIcon: "book",
                                    isFlagged: node.path.map { cullFlaggedKeys.contains($0) } ?? false,
                                    summaryLineLimit: 2
                                )
                                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                                .listRowSeparator(.hidden)
                            }
                        case .folder(let folderNode):
                            let rows = WikiTreeBuilder.flatten(
                                [folderNode],
                                expandedFolders: effectiveExpanded,
                                startingDepth: 0
                            )
                            Section {
                                // Render each folder card inside a single VStack(spacing: 0) so
                                // nested vertical guide hairlines stay strictly continuous (0px gap)
                                // and group-closing separators outdent precisely to the next row depth.
                                VStack(spacing: 0) {
                                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                                        let nextDepth = (index + 1 < rows.count) ? rows[index + 1].depth : 0
                                        treeRowView(
                                            row: row,
                                            allFolderKeys: allFolderKeys,
                                            cullFlaggedKeys: cullFlaggedKeys
                                        )
                                        .overlay(alignment: .bottom) {
                                            if index + 1 < rows.count {
                                                let sepLeading = leadingIndent(for: min(row.depth, nextDepth))
                                                Rectangle()
                                                    .fill(rowSeparatorColor)
                                                    .frame(height: 0.5)
                                                    .padding(.leading, sepLeading)
                                                    .padding(.trailing, Self.baseTrailingPadding)
                                                    .allowsHitTesting(false)
                                            }
                                        }
                                    }
                                }
                                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                                .listRowSeparator(.hidden)
                            }
                        case .files(let files):
                            Section {
                                VStack(spacing: 0) {
                                    ForEach(Array(files.enumerated()), id: \.element.id) { index, fileNode in
                                        fileRowView(
                                            node: fileNode,
                                            depth: 0,
                                            leadingIcon: nil,
                                            isFlagged: fileNode.path.map { cullFlaggedKeys.contains($0) } ?? false,
                                            summaryLineLimit: 1
                                        )
                                        .overlay(alignment: .bottom) {
                                            if index + 1 < files.count {
                                                Rectangle()
                                                    .fill(rowSeparatorColor)
                                                    .frame(height: 0.5)
                                                    .padding(.leading, Self.baseLeadingPadding)
                                                    .padding(.trailing, Self.baseTrailingPadding)
                                                    .allowsHitTesting(false)
                                            }
                                        }
                                    }
                                }
                                .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
                                .listRowSeparator(.hidden)
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(10)
            .scrollContentBackground(.hidden)
            .padding(.trailing, isFolded ? 0 : max(0, trailingPad - 12))
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Wiki")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(isFolded ? .hidden : .visible, for: .navigationBar)
        .duoBackButtonHidden(isFolded)
        .conditionalSearchable(enabled: !isFolded, text: searchTextBinding, prompt: "Search Wiki")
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
        .onChange(of: duoNav.wikiSearchText) { _, next in
            if next.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !searchCollapsedFolders.isEmpty {
                searchCollapsedFolders.removeAll()
            }
            syncSearchPresentation()
        }
        .onChange(of: duoNav.wikiSearchOpen) { _, isOpen in
            if !isOpen {
                duoNav.wikiSearchText = ""
                searchCollapsedFolders.removeAll()
            }
            syncSearchPresentation()
        }
        .onChange(of: posture) { _, next in
            syncSearchPresentation(for: next)
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            searchCollapsedFolders.removeAll()
            cullExpanded = false
            confirmingCullApply = false
            auditing = false
        }
        .onChange(of: store.wikiEntries) { _, nextEntries in
            let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: nextEntries)
            duoNav.syncWikiExpandedFlag(allFolders: allFolders)
        }
        .onAppear {
            let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: store.wikiEntries)
            duoNav.syncWikiExpandedFlag(allFolders: allFolders)
            syncSearchPresentation()
            consumeAutoExpandCullFlag()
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
        .onChange(of: store.autoExpandWikiCullBatchId) { _, _ in
            consumeAutoExpandCullFlag()
        }
    }

    // MARK: - Tree Rows

    private func visualDepth(for depth: Int) -> Int {
        min(max(depth, 0), Self.maxVisualIndentDepth)
    }

    private func leadingIndent(for depth: Int) -> CGFloat {
        Self.baseLeadingPadding + CGFloat(visualDepth(for: depth)) * Self.visualIndentStep
    }

    private func guideLinePositions(for depth: Int) -> [CGFloat] {
        let count = visualDepth(for: depth)
        guard count > 0 else { return [] }
        return (0..<count).map { level in
            Self.baseLeadingPadding + CGFloat(level) * Self.visualIndentStep + (Self.folderIconWidth / 2)
        }
    }

    @ViewBuilder
    private func treeRowView(
        row: FlatWikiTreeRow,
        allFolderKeys: Set<String>,
        cullFlaggedKeys: Set<String>
    ) -> some View {
        let node = row.node
        if node.kind == .folder {
            let dirPath = node.dirPath ?? node.key
            let isFlagged = cullFlaggedKeys.contains(dirPath)
            if node.pagePath != nil {
                folderWithOverviewRow(
                    node: node,
                    dirPath: dirPath,
                    depth: row.depth,
                    isExpanded: row.isExpanded,
                    isFlagged: isFlagged,
                    allFolderKeys: allFolderKeys
                )
            } else {
                bareFolderRow(
                    node: node,
                    dirPath: dirPath,
                    depth: row.depth,
                    isExpanded: row.isExpanded,
                    isFlagged: isFlagged,
                    allFolderKeys: allFolderKeys
                )
            }
        } else {
            let isFlagged = node.path.map { cullFlaggedKeys.contains($0) } ?? false
            fileRowView(
                node: node,
                depth: row.depth,
                leadingIcon: nil,
                isFlagged: isFlagged,
                summaryLineLimit: 1
            )
        }
    }

    private func folderWithOverviewRow(
        node: WikiTreeNode,
        dirPath: String,
        depth: Int,
        isExpanded: Bool,
        isFlagged: Bool,
        allFolderKeys: Set<String>
    ) -> some View {
        let indent = leadingIndent(for: depth)
        let guides = guideLinePositions(for: depth)
        let count = node.descendantCount
        let isTopLevel = depth == 0

        return HStack(spacing: 0) {
            Button {
                openFolderOverview(node, dirPath: dirPath, allFolderKeys: allFolderKeys)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: isExpanded ? "folder.fill" : "folder")
                        .font(.system(size: isTopLevel ? 14 : 13, weight: .regular))
                        .foregroundStyle(isExpanded ? palette.ink : palette.inkSecondary)
                        .frame(width: Self.folderIconWidth)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(node.name)
                            .font(isTopLevel ? .subheadline.weight(.semibold) : .subheadline.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if let summary = node.entry?.summary, !summary.isEmpty, depth <= 1 {
                            Text(summary)
                                .font(.caption2)
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }

                    Spacer(minLength: 6)
                }
                .padding(.leading, indent)
                .padding(.vertical, 8)
                .frame(minHeight: 46, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open \(node.name) overview")

            Rectangle()
                .fill(splitDividerColor)
                .frame(width: 1, height: 24)

            Button {
                toggleFolder(dirPath, allFolderKeys: allFolderKeys)
            } label: {
                HStack(spacing: 5) {
                    if isFlagged {
                        cullDot
                            .accessibilityHidden(true)
                    }
                    Text("\(count)")
                        .font(.caption2.weight(.medium))
                        .tabularDigits()
                        .foregroundStyle(palette.inkSecondary)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: Self.chevronFrameWidth)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
                .padding(.leading, 10)
                .padding(.trailing, Self.baseTrailingPadding)
                .frame(minWidth: 58, minHeight: 46, alignment: .trailing)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                "\(isExpanded ? "Collapse" : "Expand") \(node.name), \(count) \(count == 1 ? "page" : "pages")\(isFlagged ? ", pending cleanup" : "")"
            )
            .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        }
        .background(alignment: .leading) {
            guideLinesOverlay(positions: guides)
        }
    }

    private func bareFolderRow(
        node: WikiTreeNode,
        dirPath: String,
        depth: Int,
        isExpanded: Bool,
        isFlagged: Bool,
        allFolderKeys: Set<String>
    ) -> some View {
        let indent = leadingIndent(for: depth)
        let guides = guideLinePositions(for: depth)
        let count = node.descendantCount
        let isTopLevel = depth == 0

        return Button {
            toggleFolder(dirPath, allFolderKeys: allFolderKeys)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: isExpanded ? "folder.fill" : "folder")
                    .font(.system(size: isTopLevel ? 14 : 13, weight: .regular))
                    .foregroundStyle(isExpanded ? palette.ink : palette.inkSecondary)
                    .frame(width: Self.folderIconWidth)

                Text(node.name)
                    .font(isTopLevel ? .subheadline.weight(.semibold) : .subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 6)

                HStack(spacing: 5) {
                    if isFlagged {
                        cullDot
                            .accessibilityHidden(true)
                    }
                    Text("\(count)")
                        .font(.caption2.weight(.medium))
                        .tabularDigits()
                        .foregroundStyle(palette.inkSecondary)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: Self.chevronFrameWidth)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                }
                .padding(.trailing, Self.baseTrailingPadding)
            }
            .padding(.leading, indent)
            .padding(.vertical, 8)
            .frame(minHeight: 46, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            "\(isExpanded ? "Collapse" : "Expand") \(node.name), \(count) \(count == 1 ? "page" : "pages")\(isFlagged ? ", pending cleanup" : "")"
        )
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        .background(alignment: .leading) {
            guideLinesOverlay(positions: guides)
        }
    }

    private func fileRowView(
        node: WikiTreeNode,
        depth: Int,
        leadingIcon: String?,
        isFlagged: Bool,
        summaryLineLimit: Int
    ) -> some View {
        let indent = leadingIndent(for: depth)
        let guides = guideLinePositions(for: depth)

        return Button {
            guard let targetEntry = node.entry else { return }
            let route = LibraryRoute.wikiNode(targetEntry)
            if duoNav.wikiPath.last != route {
                duoNav.wikiPath.append(route)
            }
        } label: {
            HStack(alignment: .center, spacing: 8) {
                if let leadingIcon {
                    Image(systemName: leadingIcon)
                        .font(.system(size: 13.5, weight: .regular))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: Self.folderIconWidth)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(node.name)
                        .font(depth == 0 ? .subheadline.weight(.medium) : .subheadline)
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if let summary = node.entry?.summary, !summary.isEmpty {
                        Text(summary)
                            .font(.caption2)
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(summaryLineLimit)
                            .truncationMode(.tail)
                    }
                }

                Spacer(minLength: 6)

                if isFlagged {
                    cullDot
                        .accessibilityLabel("Suggested in pending cull batch")
                }
            }
            .padding(.leading, indent)
            .padding(.trailing, Self.baseTrailingPadding + 3)
            .padding(.vertical, 8)
            .frame(minHeight: 46, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(alignment: .leading) {
            guideLinesOverlay(positions: guides)
        }
    }

    @ViewBuilder
    private func guideLinesOverlay(positions: [CGFloat]) -> some View {
        if !positions.isEmpty {
            GeometryReader { geo in
                ForEach(positions, id: \.self) { x in
                    Rectangle()
                        .fill(guideLineColor)
                        .frame(width: 1, height: geo.size.height)
                        .offset(x: x - 0.5)
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }

    private var cullDot: some View {
        Circle()
            .fill(palette.warning)
            .frame(width: 6.5, height: 6.5)
    }

    // MARK: - Actions

    private func syncSearchPresentation(for targetPosture: ShellPosture? = nil) {
        let folded = (targetPosture ?? posture) == .folded
        duoNav.syncWikiSearchForPosture(isFolded: folded) {
            withAnimation(.easeOut(duration: 0.18)) {
                duoNav.wikiSearchOpen = false
                duoNav.wikiSearchText = ""
                searchCollapsedFolders.removeAll()
            }
        }
    }

    private func toggleFolder(_ dirPath: String, allFolderKeys: Set<String>) {
        PitchforkHaptics.light()
        withAnimation(.easeOut(duration: 0.18)) {
            if isFiltering {
                if searchCollapsedFolders.contains(dirPath) {
                    searchCollapsedFolders.remove(dirPath)
                } else {
                    searchCollapsedFolders.insert(dirPath)
                }
            } else {
                duoNav.toggleWikiFolder(dirPath, allFolders: allFolderKeys)
            }
        }
    }

    private func openFolderOverview(_ node: WikiTreeNode, dirPath: String, allFolderKeys: Set<String>) {
        guard let pageEntry = node.entry else { return }
        PitchforkHaptics.light()
        if isFiltering {
            searchCollapsedFolders.remove(dirPath)
        } else {
            duoNav.expandWikiFolder(dirPath, allFolders: allFolderKeys)
        }
        let route = LibraryRoute.wikiNode(pageEntry)
        if duoNav.wikiPath.last != route {
            duoNav.wikiPath.append(route)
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
            TextField("Search Wiki…", text: searchTextBinding)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
            if !duoNav.wikiSearchText.isEmpty {
                Button { duoNav.wikiSearchText = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.inkMuted)
                }
                .buttonStyle(.plain)
            }
            Button("Done") {
                withAnimation(.easeOut(duration: 0.18)) {
                    duoNav.wikiSearchOpen = false
                    duoNav.wikiSearchText = ""
                    searchCollapsedFolders.removeAll()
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
}

struct WikiReaderView: View {
    let entry: WikiTreeEntry
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @State private var bodyText = ""
    @State private var rawContent = ""
    @State private var loading = true
    @State private var showEditor = false
    @State private var editDraft = ""
    @State private var editReason = ""
    @State private var saving = false
    @State private var editError: String?
    @State private var openEditorError: String?
    @State private var loadingEditor = false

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
                    HStack(alignment: .center, spacing: 8) {
                        Text(WikiDisplayHelpers.breadcrumb(for: entry.path))
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 8)
                        if !loading {
                            Button {
                                guard !loadingEditor else { return }
                                loadingEditor = true
                                openEditorError = nil
                                Task {
                                    defer { loadingEditor = false }
                                    switch await store.loadWikiRaw(path: entry.path) {
                                    case .success(let latestRaw):
                                        rawContent = latestRaw
                                        editDraft = latestRaw
                                        editReason = ""
                                        editError = nil
                                        showEditor = true
                                    case .failure(let error):
                                        let msg = "Couldn't load raw page for editing: \(error.localizedDescription)"
                                        openEditorError = msg
                                        store.showToast(msg)
                                    }
                                }
                            } label: {
                                Group {
                                    if loadingEditor {
                                        ProgressView().controlSize(.mini)
                                    } else {
                                        Label("Edit", systemImage: "square.and.pencil")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(palette.accent)
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(palette.surface, in: Capsule())
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(loadingEditor)
                            .accessibilityLabel("Edit \(cleanTitle)")
                        }
                    }

                    if let openEditorError {
                        Text(openEditorError)
                            .font(.caption2)
                            .foregroundStyle(palette.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }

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
        .sheet(isPresented: $showEditor) {
            WikiEditorSheet(
                title: cleanTitle,
                reason: $editReason,
                draft: $editDraft,
                saving: saving,
                errorText: editError,
                onCancel: { showEditor = false },
                onSave: {
                    Task {
                        saving = true
                        editError = nil
                        let outcome = await store.saveWikiNode(
                            path: entry.path,
                            content: editDraft,
                            reason: editReason
                        )
                        saving = false
                        switch outcome {
                        case .success(let updated):
                            let nextRaw = updated.raw.isEmpty ? editDraft : updated.raw
                            rawContent = nextRaw
                            let stripped = WikiDisplayHelpers.stripFrontmatter(nextRaw)
                            bodyText = WikiDisplayHelpers.stripDuplicateLeadingH1(stripped, title: cleanTitle)
                            showEditor = false
                        case .failure(let error):
                            editError = error.localizedDescription
                        }
                    }
                }
            )
            .interactiveDismissDisabled(saving)
        }
        .task {
            let raw = await store.loadWikiBody(path: entry.path)
            rawContent = raw
            let stripped = WikiDisplayHelpers.stripFrontmatter(raw)
            bodyText = WikiDisplayHelpers.stripDuplicateLeadingH1(stripped, title: cleanTitle)
            loading = false
            await store.recordWikiUsage(path: entry.path, kind: "read")
            store.reportViewport(kind: "wiki", title: cleanTitle, path: entry.path)
        }
    }
}

struct WikiEditorSheet: View {
    let title: String
    @Binding var reason: String
    @Binding var draft: String
    let saving: Bool
    let errorText: String?
    let onCancel: () -> Void
    let onSave: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let errorText {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.caption.weight(.semibold))
                        Text(errorText)
                            .font(.caption)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                    }
                    .foregroundStyle(palette.danger)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(palette.danger.opacity(0.12))
                }

                TextField("Commit reason (optional)", text: $reason)
                    .font(.subheadline)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(palette.surface)
                    .overlay(alignment: .bottom) { Divider().overlay(palette.line) }

                TextEditor(text: $draft)
                    .font(.system(.caption, design: .monospaced))
                    .padding(10)
                    .scrollContentBackground(.hidden)
                    .background(palette.bg)
                    .disabled(saving)
            }
            .background(palette.bg)
            .navigationTitle("Edit \(title)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel", action: onCancel)
                        .disabled(saving)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: onSave) {
                        if saving {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("Save").fontWeight(.semibold)
                        }
                    }
                    .disabled(saving || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}
