import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public struct RootView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var geometry = ShellGeometry()
    @State private var duoNav: DuoNavigationCoordinator
    private let forcedPosture: ShellPosture?

    public init(duoNav: DuoNavigationCoordinator = DuoNavigationCoordinator(), forcedPosture: ShellPosture? = nil) {
        _duoNav = State(initialValue: duoNav)
        self.forcedPosture = forcedPosture
    }

    private var posture: ShellPosture {
        let bodySize = ShellPanes.bodyPointSize(dynamicTypeSize)
        return (forcedPosture ?? geometry.posture).laidOut(width: geometry.paneWidth, body: bodySize)
    }

    private var innerScreen: Bool {
        geometry.innerScreen || posture.innerScreen
    }

    public var body: some View {
        @Bindable var store = store
        let effectivePosture = posture
        let bodySize = ShellPanes.bodyPointSize(dynamicTypeSize)

        Group {
            if store.needsOnboarding {
                OnboardingView()
            } else if effectivePosture.splitsWorkbench {
                dualPaneWorkbench(width: geometry.paneWidth, bodySize: bodySize)
            } else if effectivePosture == .folded {
                foldedConceptAShell
            } else {
                nativeTabShell
            }
        }
        .task {
            applyLaunchFlagsIfPresent()
        }
        .onChange(of: store.connectionGeneration) { _, _ in
            duoNav.resetWikiNavigationState()
            #if DEBUG || targetEnvironment(simulator)
            if store.connectionState == .demo {
                applyLaunchFlagsIfPresent()
            }
            #endif
        }
        .environment(\.shellPosture, effectivePosture)
        .environment(\.shellInnerScreen, innerScreen)
        .environment(duoNav)
        .dynamicTypeSize(effectivePosture.largeType ? .xLarge ... .accessibility5 : .xSmall ... .accessibility5)
        #if canImport(UIKit)
        .background(ShellGeometryReader { next in
            geometry = next
        }.accessibilityHidden(true))
        #endif
        .onChange(of: store.selectedThreadId) { _, newThreadId in
            guard let threadId = newThreadId else { return }
            if effectivePosture.splitsWorkbench {
                withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                    store.workbenchTab = .thread
                    store.workbenchOpen = true
                }
                if let seq = store.threadsById[threadId]?.forkSeq, seq > 0 {
                    store.jumpToLedgerSeq = seq
                }
            } else if effectivePosture == .folded {
                duoNav.pushThread(threadId, on: store.selectedTab)
                store.selectedThreadId = nil
            }
        }
        .onChange(of: effectivePosture.splitsWorkbench) { _, splits in
            guard splits, let threadId = store.selectedThreadId else { return }
            store.workbenchTab = .thread
            store.workbenchOpen = true
            if let seq = store.threadsById[threadId]?.forkSeq, seq > 0 {
                store.jumpToLedgerSeq = seq
            }
        }
        .sheet(isPresented: Binding(
            get: { !effectivePosture.splitsWorkbench && effectivePosture != .folded && store.selectedThreadId != nil },
            set: { if !$0 { store.selectedThreadId = nil } }
        )) {
            if let threadId = store.selectedThreadId {
                ThreadDetailSheet(threadId: threadId)
            }
        }
        .sheet(isPresented: $store.showHostSheet) {
            HostConnectionSheet()
        }
        #if canImport(UIKit)
        .fullScreenCover(item: $store.inspectedVisual) { request in
            VisualProofLightboxView(
                directive: request.directive,
                initialGalleryIndex: request.initialGalleryIndex,
                sourceEntryId: request.sourceEntryId,
                sourceSeq: request.sourceSeq,
                store: store,
                onSubmitPins: { pills in
                    for pill in pills {
                        store.addComposerPill(pill)
                    }
                    store.showToast(
                        pills.count == 1 ? "Added 1 visual pin to reply" : "Added \(pills.count) visual pins to reply"
                    )
                }
            )
            .environment(\.palette, .dark)
            .preferredColorScheme(.dark)
        }
        #endif
        .sheet(isPresented: $store.showModelPicker) {
            ModelPickerSheet()
        }
        .sheet(isPresented: Binding(
            get: { duoNav.showProjectsSheet },
            set: { duoNav.showProjectsSheet = $0 }
        )) {
            ProjectsSwitcherSheet()
        }
        .overlay(alignment: .bottom) {
            if let toast = store.toastMessage {
                let railLayout = DuoLiveRailLayout.resolve(windowSize: geometry.window.width > 0 ? geometry.window : ShellPosture.foldedScreen, trailingSafeInset: geometry.trailingInset)
                let trailingPad: CGFloat = effectivePosture == .folded
                    ? railLayout.innerContentTrailingPadding(trailingSafeInset: geometry.trailingInset) + 12
                    : 16
                Text(toast)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.bg)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(palette.ink, in: Capsule())
                    .shadow(color: .black.opacity(0.22), radius: 8, y: 2)
                    .padding(.leading, 16)
                    .padding(.trailing, trailingPad)
                    .padding(.bottom, effectivePosture == .folded ? 108 : 24)
                    .allowsHitTesting(false)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.spring(duration: 0.25), value: store.toastMessage)
    }

    // MARK: - Folded iPhone Duo Shell (Right Rail Action Pill + Back Button + 3-Tab Pill)

    private var foldedConceptAShell: some View {
        let activePrimaryTab: DuoLiveTopicRailView.DuoPrimaryTab = {
            switch store.selectedTab {
            case .main: return .main
            case .library: return .library
            case .wiki: return .wiki
            }
        }()
        let effectiveWindowSize: CGSize = {
            if geometry.window.width > 0 && geometry.window.height > 0 {
                return geometry.window
            }
            return ShellPosture.foldedScreen
        }()
        let railLayout = DuoLiveRailLayout.resolve(
            windowSize: effectiveWindowSize,
            trailingSafeInset: geometry.trailingInset
        )
        let showBackButton: Bool = {
            switch activePrimaryTab {
            case .library:
                return !duoNav.libraryPath.isEmpty || duoNav.overlayDepth(for: .library) > 0
            case .wiki:
                return !duoNav.wikiPath.isEmpty || duoNav.overlayDepth(for: .wiki) > 0
            case .main:
                return !duoNav.mainPath.isEmpty
                    || duoNav.overlayDepth(for: .main) > 0
                    || duoNav.showWorkersInMain
                    || store.activeTopicId != nil
            }
        }()
        let backLabel: String = {
            switch activePrimaryTab {
            case .library:
                return !duoNav.libraryPath.isEmpty ? "Back" : duoNav.backLabel(on: .library)
            case .wiki:
                return !duoNav.wikiPath.isEmpty ? "Back" : duoNav.backLabel(on: .wiki)
            case .main:
                if !duoNav.mainPath.isEmpty { return "Back" }
                if duoNav.overlayDepth(for: .main) > 0 { return duoNav.backLabel(on: .main) }
                if duoNav.showWorkersInMain { return "Back to chat" }
                return "Show all projects"
            }
        }()
        let actionContext: DuoRailActionContext = {
            switch activePrimaryTab {
            case .main:
                guard duoNav.mainPath.isEmpty && !duoNav.showWorkersInMain else { return .hidden }
                let hasProjectAlert = store.topics.contains { store.topicHasNeedsReply($0.id) }
                return .main(DuoRailMainActions(
                    isProjectFiltered: store.activeTopicId != nil,
                    hasProjectAlert: hasProjectAlert,
                    viewMode: store.mainViewMode,
                    isSearchOpen: duoNav.mainSearchOpen,
                    onOpenProjects: { duoNav.showProjectsSheet = true },
                    onSelectViewMode: { mode in
                        withAnimation(.easeOut(duration: 0.16)) {
                            store.mainViewMode = mode
                        }
                    },
                    onToggleSearch: {
                        withAnimation(.easeOut(duration: 0.18)) {
                            duoNav.mainSearchOpen.toggle()
                        }
                    },
                    onOpenSettings: { duoNav.pushLibrary(.settings, on: .main) },
                    onOpenConnection: { store.showHostSheet = true },
                    onOpenModelPicker: { store.showModelPicker = true },
                    onClearProjectFilter: {
                        withAnimation(.easeOut(duration: 0.16)) {
                            duoNav.showWorkersInMain = false
                            store.clearTopicScope()
                        }
                    }
                ))
            case .library:
                guard duoNav.libraryPath.isEmpty else { return .hidden }
                let projects = store.topics.filter { $0.status.lowercased() != "dropped" }
                return .library(DuoRailLibraryActions(
                    kindFilter: duoNav.libraryKindFilter,
                    projectFilter: duoNav.libraryProjectFilter,
                    projects: projects,
                    viewMode: duoNav.libraryViewMode,
                    isSearchOpen: duoNav.librarySearchOpen,
                    isCreating: duoNav.isCreatingLibraryItem,
                    onSelectKind: { kind in
                        withAnimation(.easeOut(duration: 0.16)) {
                            duoNav.libraryKindFilter = kind
                        }
                    },
                    onSelectProject: { projectId in
                        withAnimation(.easeOut(duration: 0.16)) {
                            duoNav.libraryProjectFilter = projectId
                        }
                    },
                    onToggleSearch: {
                        withAnimation(.easeOut(duration: 0.18)) {
                            duoNav.librarySearchOpen.toggle()
                        }
                    },
                    onCreatePage: {
                        guard duoNav.beginLibraryCreation() else { return }
                        Task {
                            defer { duoNav.endLibraryCreation() }
                            if let created = await store.createPage(title: "Untitled page", body: "Untitled page\n\n") {
                                duoNav.push(.pageDetail(id: created.id, title: created.title))
                            }
                        }
                    },
                    onCreateDesign: {
                        guard duoNav.beginLibraryCreation() else { return }
                        Task {
                            defer { duoNav.endLibraryCreation() }
                            if let created = await store.createDesign(title: "Untitled design") {
                                duoNav.push(.designDetail(id: created.id, title: created.title))
                            }
                        }
                    },
                    onToggleViewMode: {
                        withAnimation(.easeOut(duration: 0.16)) {
                            duoNav.libraryViewMode = (duoNav.libraryViewMode == .list) ? .grid : .list
                        }
                    },
                    onOpenSettings: { duoNav.push(.settings) },
                    onOpenConnection: { store.showHostSheet = true }
                ))
            case .wiki:
                guard duoNav.wikiPath.isEmpty else { return .hidden }
                let hasPendingCull = store.wikiCullBatches.contains { $0.status == .pendingReview }
                return .wiki(DuoRailWikiActions(
                    isAllExpanded: duoNav.wikiAllExpanded,
                    isSearchOpen: duoNav.wikiSearchOpen,
                    isAuditing: duoNav.wikiCullAuditing,
                    hasPendingCull: hasPendingCull,
                    onToggleTree: {
                        let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: store.wikiEntries)
                        withAnimation(.easeOut(duration: 0.18)) {
                            duoNav.toggleWikiTreeExpanded(allFolders: allFolders)
                        }
                    },
                    onToggleSearch: {
                        withAnimation(.easeOut(duration: 0.18)) {
                            duoNav.wikiSearchOpen.toggle()
                        }
                    },
                    onTriggerCull: {
                        guard !duoNav.wikiCullAuditing else { return }
                        Task {
                            duoNav.wikiCullAuditing = true
                            defer { duoNav.wikiCullAuditing = false }
                            _ = await store.triggerWikiCull()
                        }
                    }
                ))
            }
        }()

        return ZStack(alignment: .topLeading) {
            Group {
                switch activePrimaryTab {
                case .main:
                    MainChatView()
                case .library:
                    LibraryView()
                case .wiki:
                    NavigationStack(path: Binding(
                        get: { duoNav.wikiPath },
                        set: { duoNav.wikiPath = $0 }
                    )) {
                        WikiView()
                            .libraryRouteDestinations()
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // Reserve ONLY the deficit beyond OS trailingSafeInset so real hardware never
            // double-applies safeAreaInsets.right, while keeping NavigationStack safe areas intact.
            .padding(.trailing, railLayout.contentTrailingInset)
            .environment(
                \.foldedContentTrailingInset,
                railLayout.innerContentTrailingPadding(trailingSafeInset: geometry.trailingInset)
            )
            .environment(\.foldedContentTopClearance, DuoLiveRailLayout.foldedContentTopClearance(safeAreaTop: geometry.topInset))

            DuoLiveTopicRailView(
                activeTab: activePrimaryTab,
                hasNeedsReply: store.needsReplyInboxCount > 0,
                showBackButton: showBackButton,
                backLabel: backLabel,
                layout: railLayout,
                windowSize: effectiveWindowSize,
                keyboardInset: geometry.keyboardInset,
                actionContext: actionContext,
                onSelectTab: { tab in
                    handleConceptAPrimaryTabTap(tab)
                },
                onBack: {
                    handleConceptABackTap(activePrimaryTab)
                }
            )
            // Expand strictly into window edges WITHOUT setting a fixed frame larger than
            // the safe area (which would center-shift the parent ZStack by -safeRight/2, -safeBottom/2).
            .ignoresSafeArea(.all)
        }
        // Top-leading anchor keeps full-window overlays pinned at y=0 even if keyboard shrinks ZStack.
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(palette.bg.ignoresSafeArea())
        .onChange(of: store.selectedTab) { _, tab in
            PitchforkHaptics.light()
            store.reportViewport(kind: tab.rawValue, title: tab.title)
        }
    }

    private func handleConceptAPrimaryTabTap(_ tab: DuoLiveTopicRailView.DuoPrimaryTab) {
        let target: RootTab = {
            switch tab {
            case .main: return .main
            case .library: return .library
            case .wiki: return .wiki
            }
        }()
        if target == .main {
            if store.selectedTab == .main {
                if duoNav.showWorkersInMain {
                    PitchforkHaptics.light()
                    withAnimation(.easeOut(duration: 0.16)) {
                        duoNav.showWorkersInMain = false
                    }
                    return
                }
                PitchforkHaptics.light()
                _ = duoNav.handleTabTap(current: .main, tapped: .main)
                return
            }
            PitchforkHaptics.light()
            store.selectedTab = .main
        } else if store.selectedTab == target {
            PitchforkHaptics.light()
            duoNav.popToRoot(on: target)
        } else {
            PitchforkHaptics.light()
            store.selectedTab = target
        }
    }

    private func handleConceptABackTap(_ activeTab: DuoLiveTopicRailView.DuoPrimaryTab) {
        withAnimation(.spring(duration: 0.22, bounce: 0.1)) {
            switch activeTab {
            case .library:
                _ = duoNav.pop(on: .library)
            case .wiki:
                _ = duoNav.pop(on: .wiki)
            case .main:
                if duoNav.overlayDepth(for: .main) > 0 || !duoNav.mainPath.isEmpty {
                    _ = duoNav.pop(on: .main)
                } else if duoNav.showWorkersInMain {
                    duoNav.showWorkersInMain = false
                } else if store.activeTopicId != nil {
                    store.clearTopicScope()
                }
            }
        }
    }

    private func applyLaunchFlagsIfPresent() {
        #if DEBUG || targetEnvironment(simulator)
        if let qaTheme = DuoLaunchFlags.qaTheme {
            store.settings.themeMode = qaTheme
        }
        if DuoLaunchFlags.qaSwapPanes {
            store.workbenchOnLeft = true
        }
        if let qaTab = DuoLaunchFlags.qaTab {
            switch qaTab {
            case "library":
                store.selectedTab = .library
                store.workbenchTab = .library
            case "wiki":
                store.selectedTab = .wiki
                store.workbenchTab = .wiki
            case "ledger":
                store.selectedTab = .main
                store.mainViewMode = .ledger
            case "settings":
                store.selectedTab = .library
                duoNav.libraryPath = [.settings]
            case "main":
                store.selectedTab = .main
            default:
                break
            }
        }
        if let qaExtView = DuoLaunchFlags.qaExtView {
            let parts = qaExtView.split(separator: "/", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                store.selectedTab = .library
                duoNav.libraryPath = [.extensionView(extId: parts[0], viewId: parts[1], title: parts[1])]
            }
        }
        if let qaExtPanel = DuoLaunchFlags.qaExtPanel {
            let parts = qaExtPanel.split(separator: "/", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                store.selectedTab = .library
                let fallback = store.extensionsList.first(where: { $0.id == parts[0] })?.preferredFallbackViewId
                duoNav.libraryPath = [.extensionPanel(extId: parts[0], panelId: parts[1], title: parts[1], fallbackViewId: fallback)]
            }
        }
        if let qaTopic = DuoLaunchFlags.qaTopic {
            if qaTopic == "none" || qaTopic == "all" {
                store.clearTopicScope()
            } else {
                store.selectSingleTopic(qaTopic)
            }
        }
        if DuoLaunchFlags.qaWorkers {
            duoNav.showWorkersInMain = true
        }
        if let qaJumpSeq = DuoLaunchFlags.qaJumpSeq {
            store.jumpToLedgerSeq = qaJumpSeq
        }
        if DuoLaunchFlags.qaProjects {
            duoNav.showProjectsSheet = true
        }
        if let qaWikiExpand = DuoLaunchFlags.qaWikiExpand {
            let trimmed = qaWikiExpand.trimmingCharacters(in: .whitespacesAndNewlines)
            let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: store.wikiEntries)
            if trimmed.lowercased() == "all" {
                duoNav.wikiExpandedFolders = allFolders
                duoNav.syncWikiExpandedFlag(allFolders: allFolders)
            } else if trimmed.lowercased() == "none" {
                duoNav.wikiExpandedFolders = ["root"]
                duoNav.syncWikiExpandedFlag(allFolders: allFolders)
            } else if !trimmed.isEmpty {
                let requested = Set(
                    trimmed
                        .split(separator: ",")
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { !$0.isEmpty }
                )
                duoNav.wikiExpandedFolders.formUnion(requested)
                duoNav.syncWikiExpandedFlag(allFolders: allFolders)
            }
        }
        #endif
    }

    // MARK: - Single-Column Native System TabView (.phone, .vertical)

    private var nativeTabShell: some View {
        @Bindable var store = store
        let isFolded = posture == .folded
        let showRightRailBack = isFolded && duoNav.canGoBack(on: store.selectedTab)
        let backLayout = DuoRightRailBackLayout.resolve(
            windowSize: geometry.window,
            trailingInset: geometry.trailingInset,
            tabBarFrame: geometry.tabBarFrame,
            tabCount: RootTab.allCases.count
        )

        let tabSelection = Binding<RootTab>(
            get: { store.selectedTab },
            set: { newTab in
                if duoNav.handleTabTap(current: store.selectedTab, tapped: newTab) {
                    store.selectedTab = newTab
                } else {
                    PitchforkHaptics.light()
                }
            }
        )

        return TabView(selection: tabSelection) {
            MainChatView()
                .tabItem {
                    Label(RootTab.main.title, systemImage: RootTab.main.sfSymbol)
                }
                .badge(store.pendingApprovals.count)
                .tag(RootTab.main)

            LibraryView()
                .tabItem {
                    Label(RootTab.library.title, systemImage: RootTab.library.sfSymbol)
                }
                .tag(RootTab.library)

            NavigationStack(path: Binding(
                get: { duoNav.wikiPath },
                set: { duoNav.wikiPath = $0 }
            )) {
                WikiView()
                    .libraryRouteDestinations()
            }
            .tabItem {
                Label(RootTab.wiki.title, systemImage: RootTab.wiki.sfSymbol)
            }
            .tag(RootTab.wiki)
        }
        .tint(palette.accent)
        .overlay {
            if showRightRailBack {
                ZStack(alignment: .bottomTrailing) {
                    Color.clear
                        .allowsHitTesting(false)
                    Button {
                        PitchforkHaptics.light()
                        withAnimation(.spring(duration: 0.24, bounce: 0.12)) {
                            _ = duoNav.pop(on: store.selectedTab)
                        }
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .frame(width: backLayout.buttonSize, height: backLayout.buttonSize)
                            .pitchforkGlass(cornerRadius: PitchforkMetrics.radiusPill)
                            .shadow(color: .black.opacity(0.24), radius: 8, y: 3)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("duo-right-rail-back")
                    .accessibilityLabel(duoNav.backLabel(on: store.selectedTab))
                    .padding(.trailing, backLayout.trailingPadding)
                    .padding(.bottom, backLayout.bottomPadding)
                }
                .ignoresSafeArea(edges: [.trailing, .bottom])
                .transition(.scale(scale: 0.85).combined(with: .opacity))
            }
        }
        .animation(.spring(duration: 0.22, bounce: 0.12), value: showRightRailBack)
        .onChange(of: store.selectedTab) { _, tab in
            PitchforkHaptics.light()
            store.reportViewport(kind: tab.rawValue, title: tab.title)
        }
    }

    // MARK: - Unfolded Duo / iPad 2-Pane Split (.book, .flat)

    private func dualPaneWorkbench(width: CGFloat, bodySize: CGFloat) -> some View {
        let panes = ShellPanes.split(
            width: max(width, 900),
            body: bodySize,
            workbenchOpen: store.workbenchOpen
        )
        let showWorkbench = store.workbenchOpen && panes.workbench > 0

        return HStack(spacing: 0) {
            if store.workbenchOnLeft && showWorkbench {
                workbenchPane
                    .frame(width: panes.workbench)
                    .transition(.move(edge: .leading).combined(with: .opacity))
                Divider().overlay(palette.lineStrong)
            }

            MainChatView()
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            if !store.workbenchOnLeft && showWorkbench {
                Divider().overlay(palette.lineStrong)
                workbenchPane
                    .frame(width: panes.workbench)
                    .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .background(palette.bg.ignoresSafeArea())
        .ignoresSafeArea(.container, edges: innerScreen ? .bottom : [])
        .animation(.spring(duration: 0.28, bounce: 0.08), value: store.workbenchOpen)
        .animation(.spring(duration: 0.28, bounce: 0.08), value: store.workbenchOnLeft)
    }

    private var workbenchPane: some View {
        VStack(spacing: 0) {
            workbenchHeader
            workbenchContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .environment(\.shellWorkbenchEmbedded, true)
        }
        .background(palette.bg)
    }

    private var visibleWorkbenchTabs: [WorkbenchTab] {
        WorkbenchTab.allCases.filter { tab in
            tab != .thread || store.selectedThreadId != nil
        }
    }

    private var workbenchHeader: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(visibleWorkbenchTabs) { tab in
                        let selected = store.workbenchTab == tab
                        Button {
                            PitchforkHaptics.light()
                            store.workbenchTab = tab
                            store.reportViewport(kind: tab.rawValue, title: tab.title)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: tab.sfSymbol)
                                    .font(.system(size: 11, weight: selected ? .semibold : .regular))
                                Text(workbenchTabLabel(tab))
                                    .font(.caption2.weight(selected ? .semibold : .medium))
                                    .lineLimit(1)
                                if tab == .projects && store.needsReplyInboxCount > 0 {
                                    Circle()
                                        .fill(palette.warning)
                                        .frame(width: 6, height: 6)
                                        .accessibilityLabel("Approvals waiting")
                                }
                            }
                            .foregroundStyle(selected ? palette.ink : palette.inkMuted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(
                                selected ? palette.surfaceHover : Color.clear,
                                in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(tab.title)
                    }
                }
            }

            Divider()
                .frame(height: 16)
                .overlay(palette.line)

            Button {
                PitchforkHaptics.light()
                withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                    store.workbenchOnLeft.toggle()
                }
            } label: {
                Image(systemName: "arrow.left.arrow.right")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 26, height: 26)
                    .background(palette.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(store.workbenchOnLeft ? "Move Workbench to right" : "Move Workbench to left")

            Button {
                PitchforkHaptics.light()
                withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                    store.workbenchOpen = false
                }
            } label: {
                Image(systemName: store.workbenchOnLeft ? "sidebar.left" : "sidebar.right")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 26, height: 26)
                    .background(palette.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Collapse Workbench")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(palette.bgElevated.opacity(0.95))
        .overlay(alignment: .bottom) {
            Divider().overlay(palette.line)
        }
    }

    private func workbenchTabLabel(_ tab: WorkbenchTab) -> String {
        if tab == .thread, let tid = store.selectedThreadId, let title = store.threadsById[tid]?.title {
            return String(title.prefix(16))
        }
        return tab.title
    }

    @ViewBuilder
    private var workbenchContent: some View {
        switch store.workbenchTab {
        case .projects:
            projectsRailPane
        case .library:
            NavigationStack(path: Binding(
                get: { duoNav.libraryPath },
                set: { duoNav.libraryPath = $0 }
            )) { LibraryView().libraryRouteDestinations() }
        case .wiki:
            NavigationStack(path: Binding(
                get: { duoNav.wikiPath },
                set: { duoNav.wikiPath = $0 }
            )) { WikiView().libraryRouteDestinations() }
        case .thread:
            if let threadId = store.selectedThreadId {
                ThreadDetailView(
                    threadId: threadId,
                    embedded: true,
                    onClose: {
                        withAnimation(.spring(duration: 0.22)) {
                            store.closeThreadInWorkbench()
                        }
                    }
                )
            } else {
                projectsRailPane
            }
        case .settings:
            NavigationStack { SettingsView().libraryRouteDestinations() }
        }
    }

    private var projectsRailPane: some View {
        ProjectsSidebarView(
            embeddedInPane: true,
            onSelectProject: { _ in
                duoNav.showWorkersInMain = false
            },
            onOpenLibrary: {
                withAnimation(.spring(duration: 0.22)) {
                    store.workbenchTab = .library
                }
            },
            onOpenWiki: {
                withAnimation(.spring(duration: 0.22)) {
                    store.workbenchTab = .wiki
                }
            },
            onOpenSettings: {
                withAnimation(.spring(duration: 0.22)) {
                    store.workbenchTab = .settings
                }
            }
        )
    }
}

struct OnboardingView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.scenePhase) private var scenePhase

    @State private var urlText = ""
    @State private var tokenText = ""
    @State private var connecting = false
    @State private var errorMessage: String?
    @State private var showQRScanner = false
    @State private var clipboardPairing: PairingPayload?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    VStack(alignment: .leading, spacing: 6) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 26, weight: .medium))
                            .foregroundStyle(palette.accent)
                        Text("Pitchfork")
                            .font(.title.weight(.semibold))
                            .foregroundStyle(palette.ink)
                        Text("Your single-trunk companion to fkd. Pair your daemon or launch the built-in preview.")
                            .font(.subheadline)
                            .foregroundStyle(palette.inkSecondary)
                    }
                    .padding(.top, 12)

                    VStack(spacing: 10) {
                        Button {
                            PitchforkHaptics.light()
                            showQRScanner = true
                        } label: {
                            Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                                .font(.body.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 13)
                                .background(palette.accent, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                                .foregroundStyle(.white)
                        }
                        .buttonStyle(.plain)

                        if let clipboardPairing {
                            Button {
                                PitchforkHaptics.success()
                                urlText = clipboardPairing.url
                                tokenText = clipboardPairing.token ?? ""
                                Task {
                                    await store.pair(with: clipboardPairing)
                                }
                            } label: {
                                Label("Paste Pairing Link", systemImage: "doc.on.clipboard")
                                    .font(.subheadline.weight(.medium))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 10)
                                    .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                                    .foregroundStyle(palette.ink)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                                            .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    HStack(spacing: 10) {
                        Rectangle()
                            .fill(palette.lineStrong)
                            .frame(height: 0.75)
                        Text("or enter manually")
                            .font(.caption)
                            .foregroundStyle(palette.inkMuted)
                            .fixedSize()
                        Rectangle()
                            .fill(palette.lineStrong)
                            .frame(height: 0.75)
                    }

                    VStack(spacing: 10) {
                        TextField("http://your-host.ts.net:4790", text: $urlText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                            .padding(11)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                            .foregroundStyle(palette.ink)

                        SecureField("Bearer token (optional, stored in Keychain)", text: $tokenText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(11)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                            .foregroundStyle(palette.ink)
                    }

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundStyle(palette.danger)
                    }

                    VStack(spacing: 8) {
                        Button {
                            Task {
                                await connectManually()
                            }
                        } label: {
                            HStack {
                                if connecting { ProgressView().controlSize(.small).tint(palette.ink) }
                                Text("Connect to Daemon")
                                    .fontWeight(.semibold)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                            .foregroundStyle(palette.ink)
                            .overlay(
                                RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(urlText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || connecting)

                        Button {
                            store.activateDemoMode()
                        } label: {
                            Text("Try Demo")
                                .fontWeight(.medium)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                                .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                                .foregroundStyle(palette.inkSecondary)
                                .overlay(
                                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                                        .strokeBorder(palette.line, lineWidth: 0.75)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(palette.bg.ignoresSafeArea())
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheet { payload in
                    showQRScanner = false
                    urlText = payload.url
                    tokenText = payload.token ?? ""
                    Task {
                        await store.pair(with: payload)
                    }
                }
            }
            .task {
                refreshClipboardPairing()
            }
            .onChange(of: scenePhase) { _, newPhase in
                if newPhase == .active {
                    refreshClipboardPairing()
                }
            }
        }
    }

    private func connectManually() async {
        let trimmed = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let payload = PairingURI.parse(trimmed) else {
            errorMessage = "Enter a valid http:// or https:// server URL."
            return
        }
        connecting = true
        errorMessage = nil
        let token = tokenText.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedToken = token.isEmpty ? payload.token : token
        let result = await store.testConnection(url: payload.url, token: resolvedToken ?? "")
        connecting = false
        switch result {
        case .success:
            PitchforkHaptics.success()
            let resolved = PairingPayload(url: payload.url, token: resolvedToken, hostName: payload.hostName)
            await store.pair(with: resolved)
        case .failure(let err):
            errorMessage = err.localizedDescription
        }
    }

    private func refreshClipboardPairing() {
        #if canImport(UIKit)
        if let text = UIPasteboard.general.string,
           PairingURI.looksLikePairingLink(text),
           let payload = PairingURI.parse(text) {
            clipboardPairing = payload
        } else {
            clipboardPairing = nil
        }
        #endif
    }
}

struct HostConnectionSheet: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var displayName = ""
    @State private var urlText = ""
    @State private var tokenText = ""
    @State private var connecting = false
    @State private var showManualForm = false
    @State private var switchingServerID: String?
    @State private var errorMessage: String?
    @State private var showQRScanner = false
    @State private var clipboardPairing: PairingPayload?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    HStack {
                        Text("Connection")
                            .font(.headline)
                            .foregroundStyle(palette.ink)
                        Spacer()
                        Button("Done") { dismiss() }
                            .font(.body.weight(.medium))
                            .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                            .contentShape(Rectangle())
                            .foregroundStyle(palette.inkSecondary)
                            .buttonStyle(.plain)
                    }

                    VStack(spacing: 10) {
                        ScanQRCodeButton {
                            PitchforkHaptics.light()
                            showQRScanner = true
                        }

                        if let clipboardPairing {
                            PastePairingLinkButton(payload: clipboardPairing) {
                                PitchforkHaptics.success()
                                displayName = clipboardPairing.hostName ?? ""
                                urlText = clipboardPairing.url
                                tokenText = clipboardPairing.token ?? ""
                                Task { await store.pair(with: clipboardPairing) }
                            }
                        }
                    }

                    if !store.settings.savedServers.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Saved Servers")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(palette.ink)
                            SavedServersList(
                                servers: store.settings.savedServers,
                                activeServerID: store.settings.activeServerId,
                                activeConnectionState: store.connectionState,
                                switchingServerID: switchingServerID
                            ) { server in
                                Task {
                                    switchingServerID = server.id
                                    await store.switchServer(id: server.id)
                                    switchingServerID = nil
                                }
                            }
                        }
                    }

                    DisclosureGroup(isExpanded: $showManualForm) {
                        ServerManualForm(
                            displayName: $displayName,
                            serverURL: $urlText,
                            token: $tokenText,
                            busy: connecting,
                            testStatus: errorMessage,
                            onTestAndSave: { Task { await saveManualConnection() } }
                        )
                    } label: {
                        Text("Add Server")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }

                    VStack(spacing: 0) {
                        LabeledContent("Host", value: store.currentHostLabel)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                        Divider().overlay(palette.line)
                        LabeledContent("Status", value: store.connectionState.rawValue.capitalized)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                        Divider().overlay(palette.line)
                        LabeledContent("Ledger seq", value: "#\(store.latestSeq)")
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                    }
                    .font(.subheadline)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))

                    VStack(spacing: 8) {
                        if !store.isDemo {
                            Button("Refresh Snapshot") {
                                Task {
                                    await store.refreshSnapshot()
                                    dismiss()
                                }
                            }
                            .padding(.vertical, 12)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                            .foregroundStyle(palette.accent)
                            .buttonStyle(.plain)

                            Button("Switch to Demo Preview") {
                                store.activateDemoMode()
                                dismiss()
                            }
                            .padding(.vertical, 12)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                            .foregroundStyle(palette.inkSecondary)
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(16)
            }
            .background(palette.bg.ignoresSafeArea())
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheet { payload in
                    showQRScanner = false
                    displayName = payload.hostName ?? ""
                    urlText = payload.url
                    tokenText = payload.token ?? ""
                    Task {
                        await store.pair(with: payload)
                    }
                }
            }
            .task {
                displayName = ""
                urlText = ""
                tokenText = ""
                showManualForm = store.settings.savedServers.isEmpty
                refreshClipboardPairing()
            }
            .onChange(of: scenePhase) { _, newPhase in
                if newPhase == .active {
                    refreshClipboardPairing()
                }
            }
        }
        .presentationDetents([.large])
    }

    private func saveManualConnection() async {
        let trimmed = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let payload = PairingURI.parse(trimmed) else {
            errorMessage = "Enter a valid http:// or https:// server URL."
            return
        }
        connecting = true
        errorMessage = nil
        let token = tokenText.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedToken = token.isEmpty ? payload.token : token
        let result = await store.testConnection(url: payload.url, token: resolvedToken ?? "")
        connecting = false
        switch result {
        case .success:
            PitchforkHaptics.success()
            let resolved = PairingPayload(
                url: payload.url,
                token: resolvedToken,
                hostName: displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? payload.hostName
                    : displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            )
            await store.pair(with: resolved)
        case .failure(let err):
            errorMessage = "Failed: \(err.localizedDescription)"
        }
    }

    private func refreshClipboardPairing() {
        #if canImport(UIKit)
        if let text = UIPasteboard.general.string,
           PairingURI.looksLikePairingLink(text),
           let payload = PairingURI.parse(text) {
            clipboardPairing = payload
        } else {
            clipboardPairing = nil
        }
        #endif
    }
}
