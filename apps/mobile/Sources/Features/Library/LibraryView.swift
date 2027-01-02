import SwiftUI

@ViewBuilder
public func libraryRouteDestinationView(_ route: LibraryRoute) -> some View {
    switch route {
    case .topics:
        ProjectsSidebarView(embeddedInPane: false)
    case .topicDetail(let id, let title):
        TopicHubDetailView(topicId: id, initialTitle: title)
    case .pages:
        PagesView()
    case .pageDetail(let id, let title):
        PageDetailView(pageId: id, initialTitle: title)
    case .designs:
        DesignsView()
    case .designDetail(let id, let title, let screenId):
        DesignDetailView(designId: id, initialTitle: title, initialScreenId: screenId)
    case .wiki:
        WikiView()
    case .wikiNode(let entry):
        WikiReaderView(entry: entry)
    case .ledger:
        LedgerView()
    case .settings:
        SettingsView()
    case .thread(let threadId):
        ThreadDetailView(threadId: threadId, embedded: false, isPushed: true)
    case .extensionView(let extId, let viewId, let title):
        ExtensionViewScreen(extId: extId, viewId: viewId, initialTitle: title)
    case .extensionPanel(let extId, let panelId, let title, let fallbackViewId):
        ExtensionPanelScreen(extId: extId, panelId: panelId, initialTitle: title, fallbackViewId: fallbackViewId)
    }
}

public extension View {
    /// Registers typed `LibraryRoute` destinations for both the Library tab stack and
    /// the unfolded Duo / iPad Workbench stack.
    func libraryRouteDestinations() -> some View {
        navigationDestination(for: LibraryRoute.self) { route in
            libraryRouteDestinationView(route)
        }
    }
}

public struct LibraryView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset

    @State private var searchText = ""
    @State private var searchBackActionId = UUID()
    @State private var showBuiltinExtensionTools = false

    public init() {}

    public var body: some View {
        @Bindable var duoNav = duoNav
        let items = filteredItems
        let isFolded = posture == .folded
        let trailingPad: CGFloat = foldedTrailingInset > 0 ? foldedTrailingInset : (isFolded ? 2 : 14)

        NavigationStack(path: $duoNav.libraryPath) {
            VStack(spacing: 0) {
                if isFolded {
                    if duoNav.librarySearchOpen {
                        foldedSearchBar(trailingPad: trailingPad)
                    }
                    if duoNav.libraryKindFilter != .all || duoNav.libraryProjectFilter != "all" {
                        foldedActiveFilterStrip(trailingPad: trailingPad)
                    }
                } else {
                    filterBar(trailingPad: trailingPad)
                }

                if !store.draftReviewNotes.isEmpty {
                    reviewBatchTray(trailingPad: trailingPad)
                }

                ScrollView {
                    if duoNav.libraryKindFilter == .ext {
                    extensionToolsSection(trailingPad: trailingPad)
                } else if items.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "square.grid.2x2")
                                .font(.title2)
                                .foregroundStyle(palette.inkMuted)
                            Text("No matching items")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(palette.inkSecondary)
                            Text(isFolded ? "Use New on the right rail to create a Page or Design." : "Create a Page or Design with + New.")
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if duoNav.libraryViewMode == .grid {
                        LazyVGrid(
                            columns: [GridItem(.adaptive(minimum: 155), spacing: 10)],
                            spacing: 10
                        ) {
                            ForEach(items) { item in
                                NavigationLink(value: route(for: item)) {
                                    gridCard(item)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.leading, 12)
                        .padding(.trailing, trailingPad)
                        .padding(.vertical, 12)
                    } else {
                        LazyVStack(spacing: 0) {
                            ForEach(items) { item in
                                NavigationLink(value: route(for: item)) {
                                    listRow(item, trailingPad: trailingPad)
                                }
                                .buttonStyle(.plain)
                                Divider().overlay(palette.line.opacity(0.6)).padding(.leading, 48)
                            }
                        }
                        .padding(.trailing, isFolded ? 0 : max(0, trailingPad - 14))
                        .padding(.vertical, 4)
                    }
                }
                .refreshable {
                    await store.loadLibrary()
                }
            }
            .background(palette.bg.ignoresSafeArea())
            .navigationTitle("Library")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(isFolded ? .hidden : .visible, for: .navigationBar)
            .conditionalSearchable(enabled: !isFolded, text: $searchText, prompt: "Search Library")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink(value: LibraryRoute.settings) {
                        Image(systemName: "gearshape")
                    }
                    .accessibilityLabel("Settings")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button {
                            Task { await createNewPage() }
                        } label: {
                            Label("New Page", systemImage: "doc.richtext")
                        }
                        Button {
                            Task { await createNewDesign() }
                        } label: {
                            Label("New Design", systemImage: "rectangle.3.group")
                        }
                    } label: {
                        Image(systemName: "plus")
                    }
                    .disabled(duoNav.isCreatingLibraryItem)
                    .accessibilityLabel("New item")
                }
            }
            .libraryRouteDestinations()
            .onChange(of: duoNav.librarySearchOpen) { _, isOpen in
                if !isOpen { searchText = "" }
                if isFolded && isOpen {
                    duoNav.registerBackAction(id: searchBackActionId, on: .library, label: "Close search", rootOnly: true) {
                        withAnimation(.easeOut(duration: 0.18)) {
                            duoNav.librarySearchOpen = false
                            searchText = ""
                        }
                    }
                } else {
                    duoNav.unregisterBackAction(id: searchBackActionId, on: .library)
                }
            }
            .onChange(of: posture) { _, next in
                if next != .folded {
                    duoNav.unregisterBackAction(id: searchBackActionId, on: .library)
                }
            }
            .task {
                if !store.isDemo {
                    await store.loadLibrary()
                }
            }
        }
    }

    private func foldedSearchBar(trailingPad: CGFloat) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
            TextField("Search Library…", text: $searchText)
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
                    duoNav.librarySearchOpen = false
                    searchText = ""
                }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(palette.accent)
            .buttonStyle(.plain)
        }
        .padding(.leading, 12)
        .padding(.trailing, trailingPad)
        .padding(.vertical, 8)
        .background(palette.surface)
        .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
    }

    private func foldedActiveFilterStrip(trailingPad: CGFloat) -> some View {
        let projectTitle = store.topics.first(where: { $0.id == duoNav.libraryProjectFilter })?.title
        return HStack(spacing: 6) {
            if duoNav.libraryKindFilter != .all {
                Text(duoNav.libraryKindFilter.label)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(palette.accentSoft, in: Capsule())
            }
            if let projectTitle {
                Text(projectTitle)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(palette.surface, in: Capsule())
            }
            Spacer()
            Button("Clear") {
                withAnimation(.easeOut(duration: 0.16)) {
                    duoNav.libraryKindFilter = .all
                    duoNav.libraryProjectFilter = "all"
                }
            }
            .font(.caption2.weight(.semibold))
            .foregroundStyle(palette.accent)
            .buttonStyle(.plain)
        }
        .padding(.leading, 12)
        .padding(.trailing, trailingPad)
        .padding(.vertical, 10)
        .background(palette.bgElevated)
        .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
    }

    private func filterBar(trailingPad: CGFloat) -> some View {
        @Bindable var duoNav = duoNav
        let projects = store.topics.filter { $0.status.lowercased() != "dropped" }
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Picker("Type", selection: $duoNav.libraryKindFilter) {
                    ForEach(LibraryKindFilter.allCases) { f in
                        Text(f.label).tag(f)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 192)

                Menu {
                    Button {
                        duoNav.libraryProjectFilter = "all"
                    } label: {
                        if duoNav.libraryProjectFilter == "all" {
                            Label("All Projects", systemImage: "checkmark")
                        } else {
                            Text("All Projects")
                        }
                    }
                    Divider()
                    ForEach(projects) { proj in
                        Button {
                            duoNav.libraryProjectFilter = proj.id
                        } label: {
                            if duoNav.libraryProjectFilter == proj.id {
                                Label(proj.title, systemImage: "checkmark")
                            } else {
                                Text(proj.title)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(duoNav.libraryProjectFilter == "all"
                             ? "All Projects"
                             : (projects.first(where: { $0.id == duoNav.libraryProjectFilter })?.title ?? "Project"))
                            .font(.system(size: 12, weight: .medium))
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8.5, weight: .bold))
                    }
                    .foregroundStyle(palette.inkSecondary)
                    .padding(.horizontal, 10)
                    .frame(height: 30)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                    )
                }

                Button {
                    PitchforkHaptics.light()
                    duoNav.libraryViewMode = (duoNav.libraryViewMode == .list) ? .grid : .list
                } label: {
                    Image(systemName: duoNav.libraryViewMode == .list ? "square.grid.2x2" : "list.bullet")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 30, height: 30)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(duoNav.libraryViewMode == .list ? "Grid view" : "List view")
            }
            .padding(.leading, 14)
            .padding(.trailing, trailingPad)
            .padding(.vertical, 8)
        }
        .overlay(alignment: .bottom) {
            Divider().overlay(palette.line)
        }
    }

    @ViewBuilder
    private func extensionToolsSection(trailingPad: CGFloat) -> some View {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let eligible = store.extensionsList.filter { ext in
            guard ext.isEnabled else { return false }
            if !ext.isUserExtension && !showBuiltinExtensionTools { return false }
            return !((ext.views ?? []).isEmpty && (ext.panels ?? []).isEmpty)
        }
        let matchingViews: [(ext: ExtensionManifest, view: ExtensionViewDescriptor)] = eligible.flatMap { ext in
            (ext.views ?? []).compactMap { v in
                let hit = q.isEmpty
                    || v.title.lowercased().contains(q)
                    || v.description.lowercased().contains(q)
                    || ext.name.lowercased().contains(q)
                return hit ? (ext, v) : nil
            }
        }
        let matchingPanels: [(ext: ExtensionManifest, panel: ExtensionWebPanelDescriptor)] = eligible.flatMap { ext in
            (ext.panels ?? []).compactMap { p in
                let hit = q.isEmpty
                    || p.title.lowercased().contains(q)
                    || (p.description ?? "").lowercased().contains(q)
                    || ext.name.lowercased().contains(q)
                return hit ? (ext, p) : nil
            }
        }

        VStack(alignment: .leading, spacing: 10) {
            Toggle("Show built-in tools", isOn: $showBuiltinExtensionTools)
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
                .padding(.leading, 14)
                .padding(.trailing, trailingPad)
                .padding(.top, 10)

            if matchingViews.isEmpty && matchingPanels.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "puzzlepiece.extension")
                        .font(.title2)
                        .foregroundStyle(palette.inkMuted)
                    Text("No extension views")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                    Text("Enable extensions in Settings to browse declarative views and panels here.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 36)
                .padding(.horizontal, 20)
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(matchingPanels, id: \.panel.id) { pair in
                        NavigationLink(value: LibraryRoute.extensionPanel(
                            extId: pair.ext.id,
                            panelId: pair.panel.id,
                            title: pair.panel.title,
                            fallbackViewId: pair.panel.fallbackViewId
                        )) {
                            extensionSurfaceRow(
                                icon: "lock.rectangle",
                                title: pair.panel.title,
                                subtitle: "\(pair.ext.name) · Sandboxed panel",
                                badge: pair.ext.hasTrippedHookBreaker ? "Breaker" : "Tier B",
                                warn: pair.ext.hasTrippedHookBreaker,
                                trailingPad: trailingPad
                            )
                        }
                        .buttonStyle(.plain)
                        Divider().overlay(palette.line.opacity(0.6)).padding(.leading, 48)
                    }
                    ForEach(matchingViews, id: \.view.id) { pair in
                        NavigationLink(value: LibraryRoute.extensionView(
                            extId: pair.ext.id,
                            viewId: pair.view.id,
                            title: pair.view.title
                        )) {
                            extensionSurfaceRow(
                                icon: pair.ext.isTierCFrontend ? "desktopcomputer" : "rectangle.stack",
                                title: pair.view.title,
                                subtitle: pair.view.description.isEmpty ? pair.ext.name : pair.view.description,
                                badge: pair.ext.isTierCFrontend ? "Fallback" : humanizeViewKind(pair.view.kind),
                                warn: false,
                                trailingPad: trailingPad
                            )
                        }
                        .buttonStyle(.plain)
                        Divider().overlay(palette.line.opacity(0.6)).padding(.leading, 48)
                    }
                }
            }
        }
    }

    private func humanizeViewKind(_ raw: String) -> String {
        switch raw.lowercased() {
        case "list_detail": return "List"
        case "table": return "Table"
        case "kv": return "Metrics"
        case "markdown": return "Note"
        default: return raw.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    private func extensionSurfaceRow(
        icon: String,
        title: String,
        subtitle: String,
        badge: String,
        warn: Bool,
        trailingPad: CGFloat
    ) -> some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(warn ? palette.warning : palette.accent)
                .frame(width: 28, height: 28)
                .background((warn ? palette.warning : palette.accent).opacity(0.14), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(ExtensionTextSanitizer.sanitize(title))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(badge)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(warn ? palette.warning : palette.inkMuted)
                }
                Text(ExtensionTextSanitizer.sanitize(subtitle))
                    .font(.caption2)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, trailingPad)
        .padding(.vertical, 10)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    private func reviewBatchTray(trailingPad: CGFloat) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "bubble.and.pencil")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.accent)
            Text("\(store.draftReviewNotes.count) review \(store.draftReviewNotes.count == 1 ? "note" : "notes") ready")
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.ink)
            Spacer()
            Button("Send") {
                Task { await store.sendDraftReviews() }
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .background(palette.accent, in: Capsule())
            .buttonStyle(.plain)
        }
        .padding(.leading, 14)
        .padding(.trailing, trailingPad)
        .padding(.vertical, 8)
        .background(palette.accentSoft)
        .overlay(alignment: .bottom) {
            Divider().overlay(palette.line)
        }
    }

    private func listRow(_ item: UnifiedLibraryItem, trailingPad: CGFloat = 14) -> some View {
        HStack(spacing: 12) {
            Image(systemName: item.artifactKind == .page ? "doc.richtext" : "rectangle.3.group")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(palette.accent)
                .frame(width: 28, height: 28)
                .background(palette.accentSoft, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(item.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(PitchforkTime.compactAge(since: item.updatedAt))
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                }
                if !item.excerpt.isEmpty {
                    Text(item.excerpt)
                        .font(.caption2)
                        .foregroundStyle(palette.inkSecondary)
                        .lineLimit(1)
                }
                if !item.projectLabel.isEmpty {
                    Text(item.projectLabel)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(palette.inkMuted)
                }
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, trailingPad)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }

    private func gridCard(_ item: UnifiedLibraryItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: item.artifactKind == .page ? "doc.richtext" : "rectangle.3.group")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.accent)
                Spacer()
                Text(PitchforkTime.compactAge(since: item.updatedAt))
                    .font(.system(size: 10.5))
                    .tabularDigits()
                    .foregroundStyle(palette.inkMuted)
            }
            Text(item.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(2)
            if !item.excerpt.isEmpty {
                Text(item.excerpt)
                    .font(.caption2)
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(3)
            }
            Spacer(minLength: 0)
            if !item.projectLabel.isEmpty {
                Text(item.projectLabel)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(1)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, minHeight: 118, alignment: .topLeading)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 0.75)
        )
    }

    private var filteredItems: [UnifiedLibraryItem] {
        let merged = UnifiedLibraryItem.merge(
            pages: store.pages,
            designs: store.designs,
            topics: store.topics
        )
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return merged.filter { item in
            if duoNav.libraryKindFilter != .all && item.artifactKind != duoNav.libraryKindFilter { return false }
            if duoNav.libraryProjectFilter != "all" && !item.projectIds.contains(duoNav.libraryProjectFilter) { return false }
            guard !q.isEmpty else { return true }
            return item.title.lowercased().contains(q)
                || item.excerpt.lowercased().contains(q)
                || item.projectLabel.lowercased().contains(q)
        }
    }

    private func route(for item: UnifiedLibraryItem) -> LibraryRoute {
        if item.artifactKind == .page {
            return .pageDetail(id: item.itemId, title: item.title)
        }
        return .designDetail(id: item.itemId, title: item.title)
    }
}

extension View {
    @ViewBuilder
    func conditionalSearchable(enabled: Bool, text: Binding<String>, prompt: String) -> some View {
        if enabled {
            self.searchable(text: text, prompt: prompt)
        } else {
            self
        }
    }
}

private extension LibraryView {

    private func createNewPage() async {
        guard duoNav.beginLibraryCreation() else { return }
        defer { duoNav.endLibraryCreation() }
        if let created = await store.createPage(title: "Untitled page", body: "Untitled page\n\n") {
            duoNav.push(.pageDetail(id: created.id, title: created.title))
        }
    }

    private func createNewDesign() async {
        guard duoNav.beginLibraryCreation() else { return }
        defer { duoNav.endLibraryCreation() }
        if let created = await store.createDesign(title: "Untitled design") {
            duoNav.push(.designDetail(id: created.id, title: created.title))
        }
    }
}
