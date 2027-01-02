import Foundation
import Observation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Typed navigation routes for the Main tab `NavigationStack`.
public enum MainRoute: Hashable, Sendable {
    case thread(id: String)
    case library(LibraryRoute)
}

/// Typed navigation routes for the Status tab `NavigationStack`.
public enum StatusRoute: Hashable, Sendable {
    case thread(id: String)
    case library(LibraryRoute)
}

/// Typed navigation routes for the Library tab `NavigationStack`.
public enum LibraryRoute: Hashable, Sendable {
    case topics
    case topicDetail(id: String, title: String)
    case pages
    case pageDetail(id: String, title: String)
    case designs
    case designDetail(id: String, title: String, screenId: String? = nil)
    case wiki
    case wikiNode(WikiTreeEntry)
    case ledger
    case settings
    case thread(id: String)
    case extensionView(extId: String, viewId: String, title: String)
    case extensionPanel(extId: String, panelId: String, title: String, fallbackViewId: String?)
}

/// Shared navigation back-stack coordinator optimized for the folded iPhone Duo right rail.
///
/// Tracks per-tab `NavigationStack` routes alongside optional transient overlay back actions
/// (such as dismissing an inline search bar) so a single right-rail Back button always pops
/// the active top screen or overlay cleanly.
@Observable
@MainActor
public final class DuoNavigationCoordinator {
    public struct BackAction: Identifiable {
        public let id: UUID
        public let label: String
        public let rootOnly: Bool
        public let handler: @MainActor () -> Void

        public init(
            id: UUID = UUID(),
            label: String = "Back",
            rootOnly: Bool = false,
            handler: @escaping @MainActor () -> Void
        ) {
            self.id = id
            self.label = label
            self.rootOnly = rootOnly
            self.handler = handler
        }
    }

    public var mainPath: [MainRoute] = []
    public var libraryPath: [LibraryRoute] = []
    public var wikiPath: [LibraryRoute] = []
    public var projectsWorkbenchPath: [LibraryRoute] = []
    public var designsWorkbenchPath: [LibraryRoute] = []

    /// Incremented whenever the user re-taps the already-selected Main tab at root.
    public var mainScrollToBottomToken: Int = 0

    /// Folded/EA inline Workers & Pages drawer state inside Main chat.
    public var showWorkersInMain: Bool = false

    /// Projects drawer sheet presentation on folded/phone/vertical postures.
    public var showProjectsSheet: Bool = false

    // MARK: - Folded iPhone Duo Right-Rail Contextual Control State

    /// Main inline search visibility (driven by right-rail Search button on folded Duo).
    public var mainSearchOpen: Bool = false

    /// Library filter / view / search / creation state (shared with folded right-rail action pill).
    public var libraryKindFilter: LibraryKindFilter = .all
    public var libraryProjectFilter: String = "all"
    public var libraryViewMode: LibraryViewMode = .list
    public var librarySearchOpen: Bool = false
    public var isCreatingLibraryItem: Bool = false

    /// Wiki search & tree expand/collapse state (single source of truth across tab switches).
    public var wikiSearchOpen: Bool = false
    public var wikiSearchText: String = ""
    public var wikiAllExpanded: Bool = false
    public var wikiExpandedFolders: Set<String> = ["root"]
    public var wikiCullAuditing: Bool = false
    /// Stable coordinator-owned identity so recreated `WikiView` instances across posture
    /// switches (`book` ↔ `folded`) always update or unregister the same `"Close search"` entry.
    private let wikiSearchBackActionId = UUID()

    /// True while a non-empty Wiki search query is active.
    public var isWikiFiltering: Bool {
        !wikiSearchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Resets per-server Wiki navigation, expansion, and search state on server switch.
    public func resetWikiNavigationState() {
        wikiPath.removeAll()
        wikiSearchOpen = false
        wikiSearchText = ""
        wikiAllExpanded = false
        wikiExpandedFolders = ["root"]
        wikiCullAuditing = false
        actionsByTab[.wiki] = nil
    }

    /// Synchronizes Wiki search visibility and the single coordinator-owned folded `"Close search"`
    /// back action across posture transitions (`book` ↔ `folded`) and view recreations.
    public func syncWikiSearchForPosture(
        isFolded: Bool,
        onCloseSearch: @escaping @MainActor () -> Void
    ) {
        if isFolded {
            if isWikiFiltering && !wikiSearchOpen {
                wikiSearchOpen = true
            }
            if wikiSearchOpen {
                registerBackAction(
                    id: wikiSearchBackActionId,
                    on: .wiki,
                    label: "Close search",
                    rootOnly: true,
                    handler: onCloseSearch
                )
            } else {
                unregisterBackAction(id: wikiSearchBackActionId, on: .wiki)
            }
        } else {
            unregisterBackAction(id: wikiSearchBackActionId, on: .wiki)
        }
    }

    /// Guards against duplicate Page/Design creations from rapid taps across rail & toolbar.
    @discardableResult
    public func beginLibraryCreation() -> Bool {
        guard !isCreatingLibraryItem else { return false }
        isCreatingLibraryItem = true
        return true
    }

    public func endLibraryCreation() {
        isCreatingLibraryItem = false
    }

    /// Collects every canonical expandable folder path (top-level and nested) from wiki entries.
    public static func wikiFolderNames(from entries: [WikiTreeEntry]) -> Set<String> {
        let forest = WikiTreeBuilder.build(from: entries)
        return WikiTreeBuilder.collectFolderKeys(in: forest)
    }

    /// Toggles Wiki tree expansion across every canonical folder and subfolder key.
    /// No-ops while search is active so saved pre-search expansion state is never corrupted.
    /// Keeps `wikiAllExpanded` false when no expandable content folders exist.
    public func toggleWikiTreeExpanded(allFolders: Set<String>) {
        guard !isWikiFiltering else { return }
        let contentFolders = allFolders.subtracting(["root"])
        guard !contentFolders.isEmpty else {
            wikiAllExpanded = false
            wikiExpandedFolders = ["root"]
            return
        }
        if wikiAllExpanded {
            wikiAllExpanded = false
            wikiExpandedFolders = ["root"]
        } else {
            wikiAllExpanded = true
            wikiExpandedFolders = allFolders
        }
    }

    /// Toggles one canonical folder path and keeps `wikiAllExpanded` in sync.
    public func toggleWikiFolder(_ dirPath: String, allFolders: Set<String>) {
        if wikiExpandedFolders.contains(dirPath) {
            wikiExpandedFolders.remove(dirPath)
        } else {
            wikiExpandedFolders.insert(dirPath)
        }
        syncWikiExpandedFlag(allFolders: allFolders)
    }

    /// Ensures `dirPath` is expanded (used when opening a folder overview page) and syncs the rail flag.
    public func expandWikiFolder(_ dirPath: String, allFolders: Set<String>) {
        guard !wikiExpandedFolders.contains(dirPath) else { return }
        wikiExpandedFolders.insert(dirPath)
        syncWikiExpandedFlag(allFolders: allFolders)
    }

    /// Keeps `wikiAllExpanded` in sync after individual folder or subfolder disclosure toggles.
    public func syncWikiExpandedFlag(allFolders: Set<String>) {
        let contentFolders = allFolders.subtracting(["root"])
        wikiAllExpanded = !contentFolders.isEmpty && contentFolders.isSubset(of: wikiExpandedFolders)
    }

    private var actionsByTab: [RootTab: [BackAction]] = [:]

    public init() {}

    /// Signals `MainChatView` to smoothly scroll to the latest message.
    public func requestMainScrollToBottom() {
        mainScrollToBottomToken += 1
    }

    /// Handles a tap on a root tab item.
    /// Returns `true` when the tab switch should proceed normally, or `false` when handled
    /// as a re-tap of the already-selected Main tab (scrolling to bottom at root, or popping to root).
    @discardableResult
    public func handleTabTap(current: RootTab, tapped: RootTab) -> Bool {
        guard current == tapped, tapped == .main else { return true }
        if showWorkersInMain {
            showWorkersInMain = false
            return false
        }
        if mainPath.isEmpty && overlayDepth(for: .main) == 0 {
            requestMainScrollToBottom()
            return false
        }
        popToRoot(on: .main)
        return false
    }

    /// Pushes a Library destination onto the active folded tab stack so Pages, Designs,
    /// Wiki, Ledger, Topics, and Settings work without a 4-icon capsule bar.
    public func pushLibrary(_ route: LibraryRoute, on tab: RootTab) {
        switch tab {
        case .main:
            let wrapped = MainRoute.library(route)
            if mainPath.last != wrapped { mainPath.append(wrapped) }
        case .library:
            if libraryPath.last != route { libraryPath.append(route) }
        case .wiki:
            if wikiPath.last != route { wikiPath.append(route) }
        }
    }

    // MARK: - Push Helpers

    public func push(_ route: MainRoute) {
        mainPath.append(route)
    }

    public func push(_ route: LibraryRoute) {
        libraryPath.append(route)
    }

    /// Pushes a thread detail view onto the currently active tab's navigation stack.
    public func pushThread(_ threadId: String, on tab: RootTab) {
        switch tab {
        case .main:
            let route = MainRoute.thread(id: threadId)
            if mainPath.last != route { mainPath.append(route) }
        case .library:
            let route = LibraryRoute.thread(id: threadId)
            if libraryPath.last != route { libraryPath.append(route) }
        case .wiki:
            let route = LibraryRoute.thread(id: threadId)
            if wikiPath.last != route { wikiPath.append(route) }
        }
    }

    // MARK: - Custom Overlay Back Actions

    public func registerBackAction(
        id: UUID = UUID(),
        on tab: RootTab,
        label: String = "Back",
        rootOnly: Bool = false,
        handler: @escaping @MainActor () -> Void
    ) {
        var list = actionsByTab[tab] ?? []
        list.removeAll { $0.id == id }
        list.append(BackAction(id: id, label: label, rootOnly: rootOnly, handler: handler))
        actionsByTab[tab] = list
    }

    public func unregisterBackAction(id: UUID, on tab: RootTab) {
        guard var list = actionsByTab[tab] else { return }
        list.removeAll { $0.id == id }
        actionsByTab[tab] = list.isEmpty ? nil : list
    }

    // MARK: - Stack Inspection & Pop

    public func pathDepth(for tab: RootTab) -> Int {
        switch tab {
        case .main: return mainPath.count
        case .library: return libraryPath.count
        case .wiki: return wikiPath.count
        }
    }

    public func overlayDepth(for tab: RootTab) -> Int {
        actionsByTab[tab]?.count ?? 0
    }

    public func totalDepth(for tab: RootTab) -> Int {
        pathDepth(for: tab) + overlayDepth(for: tab)
    }

    public func canGoBack(on tab: RootTab) -> Bool {
        totalDepth(for: tab) > 0
    }

    public func backLabel(on tab: RootTab) -> String {
        if let action = actionsByTab[tab]?.last {
            if action.rootOnly && pathDepth(for: tab) > 0 {
                return "Back"
            }
            return action.label
        }
        return "Back"
    }

    /// Pops a non-root overlay first; when a route is pushed on `tab`, pops the navigation
    /// route ahead of any `rootOnly` overlay (such as a root search bar sitting behind a detail view).
    /// Returns `true` when something was popped.
    @discardableResult
    public func pop(on tab: RootTab) -> Bool {
        let hasPushedRoute = pathDepth(for: tab) > 0
        if var actions = actionsByTab[tab], let top = actions.last, !(top.rootOnly && hasPushedRoute) {
            actions.removeLast()
            actionsByTab[tab] = actions.isEmpty ? nil : actions
            top.handler()
            return true
        }
        switch tab {
        case .main:
            guard !mainPath.isEmpty else { return false }
            mainPath.removeLast()
            return true
        case .library:
            guard !libraryPath.isEmpty else { return false }
            libraryPath.removeLast()
            return true
        case .wiki:
            guard !wikiPath.isEmpty else { return false }
            wikiPath.removeLast()
            return true
        }
    }

    public func popToRoot(on tab: RootTab) {
        actionsByTab[tab] = nil
        switch tab {
        case .main: mainPath.removeAll()
        case .library: libraryPath.removeAll()
        case .wiki: wikiPath.removeAll()
        }
    }
}

// MARK: - Shared Entity Routing

@MainActor
func routePitchforkEntity(
    _ target: ToolEntityTarget,
    store: PitchforkStore,
    duoNav: DuoNavigationCoordinator,
    posture: ShellPosture,
    screenId: String? = nil
) {
    switch target {
    case .thread(let id, _):
        store.selectedThreadId = id
    case .page(let id, let title):
        let route = LibraryRoute.pageDetail(id: id, title: title)
        if posture.splitsWorkbench {
            withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                store.workbenchTab = .library
                store.workbenchOpen = true
            }
        } else {
            store.selectedTab = .library
        }
        if duoNav.libraryPath.last != route {
            duoNav.push(route)
        }
    case .design(let id, let title):
        let route = LibraryRoute.designDetail(id: id, title: title, screenId: screenId)
        if posture.splitsWorkbench {
            withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                store.workbenchTab = .library
                store.workbenchOpen = true
            }
            if duoNav.libraryPath.last != route {
                duoNav.libraryPath.append(route)
            }
        } else {
            store.selectedTab = .library
            if duoNav.libraryPath.last != route {
                duoNav.push(route)
            }
        }
    case .topic(let id, let title):
        let route = LibraryRoute.topicDetail(id: id, title: title)
        if posture.splitsWorkbench {
            withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                store.workbenchTab = .projects
                store.workbenchOpen = true
            }
            if duoNav.projectsWorkbenchPath.last != route {
                duoNav.projectsWorkbenchPath.append(route)
            }
        } else {
            store.selectSingleTopic(id)
            store.selectedTab = .main
        }
    }
}

// MARK: - Folded Duo Right-Rail Back Button Layout

/// Pure, unit-testable layout solver for the folded iPhone Duo floating right-rail Back button.
public struct DuoRightRailBackLayout: Equatable, Sendable {
    public let trailingPadding: CGFloat
    public let bottomPadding: CGFloat
    public let buttonSize: CGFloat

    public static let defaultButtonSize: CGFloat = 48
    public static let defaultGapAboveTabBar: CGFloat = 14
    public static let defaultMinimumGapAboveTabBar: CGFloat = 10
    public static let defaultTopChromeClearance: CGFloat = 190
    public static let defaultTabBarBottomMargin: CGFloat = 24
    public static let defaultTabSlotHeight: CGFloat = 52
    public static let defaultTabBarVerticalChrome: CGFloat = 18

    /// Computes bottom-trailing padding (relative to the full window, ignoring trailing/bottom
    /// safe areas) so the floating circular Back button sits cleanly centered above the vertical
    /// Duo tab bar pill with zero overlap.
    public static func resolve(
        windowSize: CGSize,
        trailingInset: CGFloat,
        tabBarFrame: CGRect?,
        tabCount: Int,
        buttonSize: CGFloat = defaultButtonSize,
        gapAboveTabBar: CGFloat = defaultGapAboveTabBar
    ) -> DuoRightRailBackLayout {
        let fallbackTrailing: CGFloat = trailingInset >= 56
            ? max(12, ((trailingInset - buttonSize) / 2).rounded())
            : 24

        let effectiveCount = max(1, tabCount)
        let estimatedTabBarHeight = defaultTabBarVerticalChrome + CGFloat(effectiveCount) * defaultTabSlotHeight
        let rawFallbackBottom = (defaultTabBarBottomMargin + estimatedTabBarHeight + gapAboveTabBar).rounded()
        let maxBottom: CGFloat = windowSize.height > 0
            ? max(gapAboveTabBar + buttonSize, (windowSize.height - defaultTopChromeClearance - buttonSize).rounded())
            : rawFallbackBottom
        let fallbackBottom = min(rawFallbackBottom, maxBottom)

        guard windowSize.width > 0,
              windowSize.height > 0,
              let tabBarFrame,
              !tabBarFrame.isNull,
              tabBarFrame.width > 0,
              tabBarFrame.height > 0,
              tabBarFrame.minX > windowSize.width * 0.5,
              tabBarFrame.height > tabBarFrame.width,
              tabBarFrame.minY > 0,
              tabBarFrame.maxY <= windowSize.height + 4 else {
            return DuoRightRailBackLayout(
                trailingPadding: fallbackTrailing,
                bottomPadding: fallbackBottom,
                buttonSize: buttonSize
            )
        }

        let rawTrailing = windowSize.width - tabBarFrame.midX - (buttonSize / 2)
        let minTrailing: CGFloat = 8
        let maxTrailing = max(minTrailing, windowSize.width - buttonSize - 8)
        let trailing = min(max(rawTrailing.rounded(), minTrailing), maxTrailing)

        let rawBottom = (windowSize.height - tabBarFrame.minY + gapAboveTabBar).rounded()
        let minClearBottom = (windowSize.height - tabBarFrame.minY + defaultMinimumGapAboveTabBar).rounded()
        let bottom = min(max(rawBottom, minClearBottom), maxBottom)

        return DuoRightRailBackLayout(
            trailingPadding: trailing,
            bottomPadding: bottom,
            buttonSize: buttonSize
        )
    }

    /// Returns the Back button's frame in window coordinates for overlap/hit-test assertions.
    public func frame(in windowSize: CGSize) -> CGRect {
        CGRect(
            x: windowSize.width - trailingPadding - buttonSize,
            y: windowSize.height - bottomPadding - buttonSize,
            width: buttonSize,
            height: buttonSize
        )
    }
}

// MARK: - Folded Duo Back Button Modifier & Edge-Swipe Preservation

public extension View {
    /// Hides the unreachable top-left navigation back button when `hidden` is true (used in
    /// folded iPhone Duo posture) while keeping interactive left-edge swipe-back enabled.
    func duoBackButtonHidden(_ hidden: Bool) -> some View {
        modifier(DuoBackButtonHiddenModifier(hidden: hidden))
    }
}

private struct DuoBackButtonHiddenModifier: ViewModifier {
    let hidden: Bool

    func body(content: Content) -> some View {
        content
            .navigationBarBackButtonHidden(hidden)
            #if canImport(UIKit)
            .background(
                InteractivePopGestureEnabler(enabled: hidden)
                    .frame(width: 0, height: 0)
                    .accessibilityHidden(true)
            )
            #endif
    }
}

#if canImport(UIKit)
/// Re-enables UIKit's interactive left-edge pop gesture when SwiftUI hides the system back button.
private struct InteractivePopGestureEnabler: UIViewControllerRepresentable {
    let enabled: Bool

    func makeUIViewController(context: Context) -> Controller {
        Controller(enabled: enabled)
    }

    func updateUIViewController(_ uiViewController: Controller, context: Context) {
        uiViewController.enabled = enabled
        uiViewController.apply()
    }

    @MainActor
    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        var enabled: Bool
        private weak var attachedNavController: UINavigationController?
        private weak var previousDelegate: UIGestureRecognizerDelegate?

        init(enabled: Bool) {
            self.enabled = enabled
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            apply()
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            apply()
        }

        func apply() {
            guard enabled, let nav = navigationController, let pop = nav.interactivePopGestureRecognizer else {
                restoreIfNeeded()
                return
            }
            if attachedNavController !== nav {
                restoreIfNeeded()
                attachedNavController = nav
                previousDelegate = pop.delegate
            }
            pop.isEnabled = nav.viewControllers.count > 1
            pop.delegate = self
        }

        private func restoreIfNeeded() {
            if let nav = attachedNavController, let pop = nav.interactivePopGestureRecognizer, pop.delegate === self {
                pop.delegate = previousDelegate
            }
            attachedNavController = nil
            previousDelegate = nil
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let nav = attachedNavController else { return false }
            return nav.viewControllers.count > 1
        }
    }
}
#endif
