import CoreGraphics
import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Topic Dot State (Shared by Main header & Topic views)

/// Quiet state dot tones for Project status indicators.
public enum DuoTopicRailDotState: String, Sendable, Equatable {
    case moving   // blue accent — active work in flight
    case waiting  // amber warning — pairing or open needs_reply item
    case cruise   // green positive — cruise control / healthy
    case resting  // muted — queued, parked, stalled, or idle
}

public enum DuoTopicRailBuilder {
    public static func resolveDotState(
        topic: Topic,
        hasNeedsReply: Bool,
        isRunning: Bool
    ) -> DuoTopicRailDotState {
        let status = topic.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if status == "parked" || status == "done" || status == "dropped" {
            return .resting
        }
        if hasNeedsReply {
            return .waiting
        }
        switch topic.effectiveDelegationState {
        case .waitingOnYou:
            return .waiting
        case .healthy:
            return .cruise
        case .stalled, .done:
            return .resting
        case .moving:
            if topic.isDelegated && !isRunning {
                return .cruise
            }
            if isRunning || topic.isDelegated {
                return .moving
            }
            return status == "queued" ? .resting : .moving
        }
    }
}

// MARK: - Folded iPhone Duo Right-Rail Geometry Solver (Pure, Unit-Testable)

/// Computes non-overlapping geometry for the folded iPhone Duo (`466 × 678` pt)
/// frosted right rail below the top-right hardware clock + battery cluster (`y = 0..156pt`):
/// - Contextual action pill anchored cleanly at `actionPillTopY = 170pt`
/// - Optional frosted Back button centered directly above the bottom 3-tab pill
/// - Bottom 3-tab nav pill (`Main`, `Library`, `Wiki`) anchored at `bottomMargin = 16pt`
/// - `contentTrailingReserve` stops the content container flush at the rail's leading edge
///   so cards & composer fill the full usable width up to a crisp `10–12pt` gutter with
///   zero double-application of `safeAreaInsets.right`.
public struct DuoLiveRailLayout: Equatable, Sendable {
    public let railWidth: CGFloat
    public let rightMargin: CGFloat
    public let bottomMargin: CGFloat
    public let actionPillTopY: CGFloat
    public let backButtonSize: CGFloat
    public let gapBetweenBackAndPill: CGFloat
    public let primaryPillHeight: CGFloat
    /// Full trailing distance from the window's right edge to the rail's left edge.
    /// Apply with `.ignoresSafeArea(.container, edges: .trailing)` so OS `safeAreaInsets.right`
    /// is never double-applied on real hardware.
    public let contentTrailingReserve: CGFloat
    /// Extra trailing padding needed beyond `trailingSafeInset` (0 when OS safe area already
    /// clears the rail, preventing the ~150pt left-juke on real hardware).
    public let contentTrailingInset: CGFloat

    /// Hardware clock + battery ring clearance on folded iPhone Duo (`466×678`).
    public static let hardwareStatusClearanceY: CGFloat = 156
    /// Top-left dead-space width kept completely free of interactive controls.
    public static let topLeftDeadSpaceWidth: CGFloat = 180
    /// Full folded iPhone Duo top dead-zone height (covers `y = 0..156pt` including safe-area top).
    public static let topLeftDeadSpaceHeight: CGFloat = hardwareStatusClearanceY

    /// Additional top padding required below the window's top safe-area inset so
    /// interactive controls in folded views strictly start at `y >= 156pt`.
    public static func foldedContentTopClearance(safeAreaTop: CGFloat) -> CGFloat {
        max(0, topLeftDeadSpaceHeight - max(0, safeAreaTop))
    }

    public static let defaultRailWidth: CGFloat = 68
    public static let defaultRightMargin: CGFloat = 8
    public static let defaultBottomMargin: CGFloat = 16
    public static let defaultActionPillTopY: CGFloat = 170
    public static let defaultBackButtonSize: CGFloat = 48
    public static let defaultGapBetweenBackAndPill: CGFloat = 10
    public static let defaultMinimumGapAboveTabBar: CGFloat = 10
    public static let defaultMinimumGapBetweenActionAndBack: CGFloat = 14
    public static let defaultKeyboardClearance: CGFloat = 8
    public static let defaultSlotHeight: CGFloat = 48
    public static let defaultActionSlotHeight: CGFloat = 46
    public static let defaultViewModeSegmentHeight: CGFloat = 44
    public static let defaultPillVerticalPadding: CGFloat = 10
    public static let defaultPillSlotSpacing: CGFloat = 2
    /// Hard lower bound for the contextual action pill top edge so it can never enter
    /// the top-right hardware clock/battery/Dynamic Island cluster (`y = 0..156pt`).
    public static let minimumActionPillTopY: CGFloat = hardwareStatusClearanceY + 14

    public static func resolve(
        windowSize: CGSize = ShellPosture.foldedScreen,
        trailingSafeInset: CGFloat = 0
    ) -> DuoLiveRailLayout {
        _ = windowSize
        let width = defaultRailWidth
        let rightMargin: CGFloat = trailingSafeInset >= 76
            ? max(8, ((trailingSafeInset - width) / 2).rounded())
            : defaultRightMargin
        let bottomMargin = defaultBottomMargin
        let backSize = defaultBackButtonSize
        let gap = defaultGapBetweenBackAndPill
        let pillHeight = defaultSlotHeight * 3 + defaultPillSlotSpacing * 2 + defaultPillVerticalPadding
        let contentTrailingReserve = rightMargin + width
        let extraInsetAfterSafeArea = max(0, contentTrailingReserve - max(0, trailingSafeInset))

        return DuoLiveRailLayout(
            railWidth: width,
            rightMargin: rightMargin,
            bottomMargin: bottomMargin,
            actionPillTopY: max(minimumActionPillTopY, defaultActionPillTopY),
            backButtonSize: backSize,
            gapBetweenBackAndPill: gap,
            primaryPillHeight: pillHeight,
            contentTrailingReserve: contentTrailingReserve,
            contentTrailingInset: extraInsetAfterSafeArea
        )
    }

    /// Inner trailing padding to apply to cards/composer INSIDE a safe-area-respecting
    /// content container so their right edge lands ~`desiredGutter` pt left of the rail
    /// across both Simulator (`safeRight=84` or `0`) and real hardware (`safeRight=76..84`).
    public func innerContentTrailingPadding(trailingSafeInset: CGFloat, desiredGutter: CGFloat = 12) -> CGFloat {
        let clampedSafe = max(0, trailingSafeInset)
        let containerRightFromWindowRight = max(contentTrailingReserve, clampedSafe)
        let gapBetweenContainerAndRail = containerRightFromWindowRight - contentTrailingReserve
        return max(2, desiredGutter - gapBetweenContainerAndRail)
    }

    public func primaryPillFrame(in windowSize: CGSize) -> CGRect {
        CGRect(
            x: windowSize.width - rightMargin - railWidth,
            y: windowSize.height - bottomMargin - primaryPillHeight,
            width: railWidth,
            height: primaryPillHeight
        )
    }

    public func backButtonFrame(in windowSize: CGSize) -> CGRect {
        let pill = primaryPillFrame(in: windowSize)
        let x = pill.midX - backButtonSize / 2
        let y = pill.minY - gapBetweenBackAndPill - backButtonSize
        return CGRect(x: x, y: y, width: backButtonSize, height: backButtonSize)
    }

    /// Maximum height available for the top contextual action pill without colliding
    /// with the optional Back button, the bottom 3-tab pill, or an open software keyboard
    /// (handles both folded landscape and portrait keyboard-open states).
    public func maxActionPillHeight(
        in windowSize: CGSize,
        showBackButton: Bool = true,
        keyboardInset: CGFloat = 0
    ) -> CGFloat {
        let clampedKeyboard = max(0, keyboardInset)
        let floorY: CGFloat
        if clampedKeyboard > 0 {
            let keyboardTopY = windowSize.height - clampedKeyboard
            floorY = keyboardTopY - Self.defaultKeyboardClearance
        } else {
            let pillTop = primaryPillFrame(in: windowSize).minY
            floorY = showBackButton
                ? (pillTop - gapBetweenBackAndPill - backButtonSize - Self.defaultMinimumGapBetweenActionAndBack)
                : (pillTop - Self.defaultMinimumGapBetweenActionAndBack)
        }
        return max(0, floorY - max(Self.minimumActionPillTopY, actionPillTopY))
    }

    /// Frame for the top contextual action pill (Main/Library/Wiki), strictly below
    /// `hardwareStatusClearanceY + 14pt` (`>= 170pt`) and strictly above the Back button
    /// or keyboard top edge in every posture.
    public func actionPillFrame(
        in windowSize: CGSize,
        height: CGFloat,
        showBackButton: Bool = true,
        keyboardInset: CGFloat = 0
    ) -> CGRect {
        let pill = primaryPillFrame(in: windowSize)
        let maxHeight = maxActionPillHeight(in: windowSize, showBackButton: showBackButton, keyboardInset: keyboardInset)
        let resolvedHeight = min(max(0, height), maxHeight)
        return CGRect(
            x: pill.minX,
            y: max(Self.minimumActionPillTopY, actionPillTopY),
            width: railWidth,
            height: resolvedHeight
        )
    }
}

// MARK: - Stateless QA Launch Flags (for deterministic Simulator verification)

public enum DuoLaunchFlags {
    public static func argumentValue(_ flag: String, in arguments: [String] = ProcessInfo.processInfo.arguments) -> String? {
        #if DEBUG || targetEnvironment(simulator)
        guard let idx = arguments.firstIndex(of: flag), arguments.indices.contains(idx + 1) else {
            return nil
        }
        return arguments[idx + 1]
        #else
        return nil
        #endif
    }

    public static var qaTab: String? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaTab")?.lowercased()
        #else
        nil
        #endif
    }

    public static var qaWikiExpand: String? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaWikiExpand")
        #else
        nil
        #endif
    }

    public static var qaTopic: String? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaTopic")
        #else
        nil
        #endif
    }

    public static var qaTheme: AppThemeMode? {
        #if DEBUG || targetEnvironment(simulator)
        switch argumentValue("-qaTheme")?.lowercased() {
        case "dark": return .studioDark
        case "light": return .studioLight
        default: return nil
        }
        #else
        nil
        #endif
    }

    public static var qaWorkers: Bool {
        #if DEBUG || targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("-qaWorkers")
        #else
        false
        #endif
    }

    public static var qaExpandInbox: Bool {
        #if DEBUG || targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("-qaExpandInbox")
        #else
        false
        #endif
    }

    public static var qaExtReview: String? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaExtReview")
        #else
        nil
        #endif
    }

    public static var qaExtView: String? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaExtView")
        #else
        nil
        #endif
    }

    public static var qaExtPanel: String? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaExtPanel")
        #else
        nil
        #endif
    }

    public static var qaSwapPanes: Bool {
        #if DEBUG || targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("-qaSwapPanes")
        #else
        false
        #endif
    }

    public static var qaExpandSeam: Bool {
        #if DEBUG || targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("-qaExpandSeam")
        #else
        false
        #endif
    }

    public static var qaJumpSeq: Int? {
        #if DEBUG || targetEnvironment(simulator)
        argumentValue("-qaJumpSeq").flatMap(Int.init)
        #else
        nil
        #endif
    }

    public static var qaMultiAttachments: Bool {
        #if DEBUG || targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("-qaMultiAttachments")
        #else
        false
        #endif
    }

    public static var qaOpenLightbox: Bool {
        #if DEBUG || targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("-qaOpenLightbox")
        #else
        false
        #endif
    }

    #if DEBUG || targetEnvironment(simulator)
    public static var qaProjects: Bool {
        ProcessInfo.processInfo.arguments.contains("-qaProjects")
    }

    public static var qaOpenVisualLightbox: Bool {
        ProcessInfo.processInfo.arguments.contains("-qaOpenVisualLightbox")
    }

    public static var qaOpenVideoLightbox: Bool {
        ProcessInfo.processInfo.arguments.contains("-qaOpenVideoLightbox")
    }

    public static var qaVisualPins: Bool {
        ProcessInfo.processInfo.arguments.contains("-qaVisualPins")
    }

    public static var qaComposerPills: Bool {
        ProcessInfo.processInfo.arguments.contains("-qaComposerPills")
    }

    public static var qaStreamingTopic: String? {
        argumentValue("-qaStreamingTopic")
    }
    #endif
}

// MARK: - Environment Inset for Folded Concept A Content Clearance

private struct FoldedContentTrailingInsetKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

private struct FoldedContentTopClearanceKey: EnvironmentKey {
    static let defaultValue: CGFloat = 0
}

public extension EnvironmentValues {
    /// Trailing clearance reserved on folded iPhone Duo so text, cards, and headers never
    /// collide with the top-right hardware clock/battery ring or bottom-right 3-tab pill.
    var foldedContentTrailingInset: CGFloat {
        get { self[FoldedContentTrailingInsetKey.self] }
        set { self[FoldedContentTrailingInsetKey.self] = newValue }
    }

    /// Top padding below the window's safe-area inset so folded views keep
    /// interactive controls strictly clear of `y = 0..156pt`.
    var foldedContentTopClearance: CGFloat {
        get { self[FoldedContentTopClearanceKey.self] }
        set { self[FoldedContentTopClearanceKey.self] = newValue }
    }
}

// MARK: - Folded iPhone Duo Frosted Right Rail (Action Pill + Back + 3-Tab Pill)

public struct DuoRailMainActions {
    public let isProjectFiltered: Bool
    public let hasProjectAlert: Bool
    public let viewMode: MainViewMode
    public let isSearchOpen: Bool
    public let onOpenProjects: () -> Void
    public let onSelectViewMode: (MainViewMode) -> Void
    public let onToggleSearch: () -> Void
    public let onOpenSettings: () -> Void
    public let onOpenConnection: () -> Void
    public let onOpenModelPicker: () -> Void
    public let onClearProjectFilter: () -> Void

    public init(
        isProjectFiltered: Bool,
        hasProjectAlert: Bool,
        viewMode: MainViewMode,
        isSearchOpen: Bool,
        onOpenProjects: @escaping () -> Void,
        onSelectViewMode: @escaping (MainViewMode) -> Void,
        onToggleSearch: @escaping () -> Void,
        onOpenSettings: @escaping () -> Void,
        onOpenConnection: @escaping () -> Void,
        onOpenModelPicker: @escaping () -> Void,
        onClearProjectFilter: @escaping () -> Void
    ) {
        self.isProjectFiltered = isProjectFiltered
        self.hasProjectAlert = hasProjectAlert
        self.viewMode = viewMode
        self.isSearchOpen = isSearchOpen
        self.onOpenProjects = onOpenProjects
        self.onSelectViewMode = onSelectViewMode
        self.onToggleSearch = onToggleSearch
        self.onOpenSettings = onOpenSettings
        self.onOpenConnection = onOpenConnection
        self.onOpenModelPicker = onOpenModelPicker
        self.onClearProjectFilter = onClearProjectFilter
    }
}

public struct DuoRailLibraryActions {
    public let kindFilter: LibraryKindFilter
    public let projectFilter: String
    public let projects: [Topic]
    public let viewMode: LibraryViewMode
    public let isSearchOpen: Bool
    public let isCreating: Bool
    public let onSelectKind: (LibraryKindFilter) -> Void
    public let onSelectProject: (String) -> Void
    public let onToggleSearch: () -> Void
    public let onCreatePage: () -> Void
    public let onCreateDesign: () -> Void
    public let onToggleViewMode: () -> Void
    public let onOpenSettings: () -> Void
    public let onOpenConnection: () -> Void

    public init(
        kindFilter: LibraryKindFilter,
        projectFilter: String,
        projects: [Topic],
        viewMode: LibraryViewMode,
        isSearchOpen: Bool,
        isCreating: Bool,
        onSelectKind: @escaping (LibraryKindFilter) -> Void,
        onSelectProject: @escaping (String) -> Void,
        onToggleSearch: @escaping () -> Void,
        onCreatePage: @escaping () -> Void,
        onCreateDesign: @escaping () -> Void,
        onToggleViewMode: @escaping () -> Void,
        onOpenSettings: @escaping () -> Void,
        onOpenConnection: @escaping () -> Void
    ) {
        self.kindFilter = kindFilter
        self.projectFilter = projectFilter
        self.projects = projects
        self.viewMode = viewMode
        self.isSearchOpen = isSearchOpen
        self.isCreating = isCreating
        self.onSelectKind = onSelectKind
        self.onSelectProject = onSelectProject
        self.onToggleSearch = onToggleSearch
        self.onCreatePage = onCreatePage
        self.onCreateDesign = onCreateDesign
        self.onToggleViewMode = onToggleViewMode
        self.onOpenSettings = onOpenSettings
        self.onOpenConnection = onOpenConnection
    }
}

public struct DuoRailWikiActions {
    public let isAllExpanded: Bool
    public let isSearchOpen: Bool
    public let isAuditing: Bool
    public let hasPendingCull: Bool
    public let onToggleTree: () -> Void
    public let onToggleSearch: () -> Void
    public let onTriggerCull: () -> Void

    public init(
        isAllExpanded: Bool,
        isSearchOpen: Bool,
        isAuditing: Bool,
        hasPendingCull: Bool,
        onToggleTree: @escaping () -> Void,
        onToggleSearch: @escaping () -> Void,
        onTriggerCull: @escaping () -> Void
    ) {
        self.isAllExpanded = isAllExpanded
        self.isSearchOpen = isSearchOpen
        self.isAuditing = isAuditing
        self.hasPendingCull = hasPendingCull
        self.onToggleTree = onToggleTree
        self.onToggleSearch = onToggleSearch
        self.onTriggerCull = onTriggerCull
    }
}

public enum DuoRailActionContext {
    case hidden
    case main(DuoRailMainActions)
    case library(DuoRailLibraryActions)
    case wiki(DuoRailWikiActions)
}

public struct DuoLiveTopicRailView: View {
    public let activeTab: DuoPrimaryTab
    public let hasNeedsReply: Bool
    public let showBackButton: Bool
    public let backLabel: String
    public let layout: DuoLiveRailLayout
    public let windowSize: CGSize
    public let keyboardInset: CGFloat
    public let actionContext: DuoRailActionContext
    public let onSelectTab: (DuoPrimaryTab) -> Void
    public let onBack: () -> Void

    @Environment(\.palette) private var palette

    public enum DuoPrimaryTab: String, Equatable, Sendable {
        case main
        case library
        case wiki
    }

    public init(
        activeTab: DuoPrimaryTab,
        hasNeedsReply: Bool,
        showBackButton: Bool,
        backLabel: String,
        layout: DuoLiveRailLayout,
        windowSize: CGSize = ShellPosture.foldedScreen,
        keyboardInset: CGFloat = 0,
        actionContext: DuoRailActionContext = .hidden,
        onSelectTab: @escaping (DuoPrimaryTab) -> Void,
        onBack: @escaping () -> Void
    ) {
        self.activeTab = activeTab
        self.hasNeedsReply = hasNeedsReply
        self.showBackButton = showBackButton
        self.backLabel = backLabel
        self.layout = layout
        self.windowSize = windowSize
        self.keyboardInset = keyboardInset
        self.actionContext = actionContext
        self.onSelectTab = onSelectTab
        self.onBack = onBack
    }

    private var activePillFill: Color {
        palette.isDark
            ? Color(red: 0.655, green: 0.769, blue: 0.984).opacity(0.24)
            : Color(red: 0.184, green: 0.373, blue: 0.702).opacity(0.15)
    }

    private var activePillInk: Color {
        palette.isDark
            ? Color(red: 0.800, green: 0.875, blue: 1.0)
            : Color(red: 0.110, green: 0.267, blue: 0.549)
    }

    private var inactiveRailInk: Color {
        palette.isDark
            ? Color(red: 0.733, green: 0.753, blue: 0.792) // >= 5.5:1 on dark glass
            : Color(red: 0.275, green: 0.298, blue: 0.341) // >= 7.0:1 on light glass
    }

    private var innerSlotWidth: CGFloat {
        max(48, layout.railWidth - 8)
    }

    private var keyboardVisible: Bool {
        keyboardInset > 1
    }

    private var resolvedActionPillTopY: CGFloat {
        max(DuoLiveRailLayout.minimumActionPillTopY, layout.actionPillTopY)
    }

    public var body: some View {
        GeometryReader { railGeo in
            let liveWidth = railGeo.size.width > 0 ? railGeo.size.width : windowSize.width
            let liveHeight: CGFloat = keyboardInset > 1
                ? max(railGeo.size.height, windowSize.height)
                : (railGeo.size.height > 0 ? railGeo.size.height : windowSize.height)
            let liveSize = CGSize(width: liveWidth, height: liveHeight)
            // Decouple top action pill from bottom 3-tab pill using ZStack (never a single VStack)
            // so reduced height or an open keyboard can NEVER shove the top pill into y < 170pt.
            ZStack(alignment: .topTrailing) {
                if case .hidden = actionContext {
                    EmptyView()
                } else {
                    contextualActionPill(in: liveSize)
                        .padding(.top, resolvedActionPillTopY)
                        .padding(.trailing, layout.rightMargin)
                        .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .top)))
                }

                VStack(spacing: layout.gapBetweenBackAndPill) {
                    if showBackButton {
                        Button {
                            PitchforkHaptics.light()
                            onBack()
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(palette.ink)
                                .frame(width: layout.backButtonSize, height: layout.backButtonSize)
                                .railGlassSurface(cornerRadius: PitchforkMetrics.radiusPill, palette: palette)
                                .contentShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("duo-right-rail-back")
                        .accessibilityLabel(backLabel)
                        #if DEBUG && canImport(UIKit)
                        .background(DuoRailDebugMarker(identifier: "duo-right-rail-back"))
                        #endif
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                    }

                    VStack(spacing: DuoLiveRailLayout.defaultPillSlotSpacing) {
                        primarySlot(
                            tab: .main,
                            title: "Main",
                            systemImage: "bubble.left",
                            showAlertDot: hasNeedsReply
                        )
                        primarySlot(
                            tab: .library,
                            title: "Library",
                            systemImage: "square.grid.2x2",
                            showAlertDot: false
                        )
                        primarySlot(
                            tab: .wiki,
                            title: "Wiki",
                            systemImage: "books.vertical",
                            showAlertDot: false
                        )
                    }
                    .padding(.horizontal, 4)
                    .padding(.vertical, 5)
                    .frame(width: layout.railWidth)
                    .railGlassSurface(cornerRadius: 30, palette: palette)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("duo-primary-pill")
                    #if DEBUG && canImport(UIKit)
                    .background(DuoRailDebugMarker(identifier: "duo-primary-pill"))
                    #endif
                }
                .padding(.trailing, layout.rightMargin)
                .padding(.bottom, layout.bottomMargin)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                .opacity(keyboardVisible ? 0 : 1)
                .allowsHitTesting(!keyboardVisible)
                .accessibilityHidden(keyboardVisible)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
            .animation(.spring(duration: 0.22, bounce: 0.12), value: showBackButton)
            .animation(.easeOut(duration: 0.16), value: activeTab)
            .animation(.easeOut(duration: 0.20), value: keyboardInset)
        }
        .ignoresSafeArea(.all)
    }

    private var actionPillEstimatedHeight: CGFloat {
        switch actionContext {
        case .hidden: return 0
        case .main: return 262
        case .library: return 258
        case .wiki: return 162
        }
    }

    @ViewBuilder
    private func contextualActionPill(in containerSize: CGSize) -> some View {
        let outerMaxHeight = layout.maxActionPillHeight(
            in: containerSize,
            showBackButton: showBackButton && !keyboardVisible,
            keyboardInset: keyboardInset
        )
        let innerMaxHeight = max(0, outerMaxHeight - 10)
        if outerMaxHeight >= 44 {
            let needsScroll = outerMaxHeight < actionPillEstimatedHeight
            Group {
                if !needsScroll {
                    actionPillButtons
                } else {
                    ScrollView(.vertical, showsIndicators: false) {
                        actionPillButtons
                            .padding(.bottom, 10)
                    }
                    .frame(height: innerMaxHeight)
                    .mask(
                        VStack(spacing: 0) {
                            Color.black
                            LinearGradient(
                                colors: [.black, .clear],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .frame(height: 18)
                        }
                    )
                }
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 5)
            .frame(width: layout.railWidth)
            .railGlassSurface(cornerRadius: 28, palette: palette)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("duo-action-pill")
            #if DEBUG && canImport(UIKit)
            .background(DuoRailDebugMarker(identifier: "duo-action-pill"))
            #endif
        }
    }

    @ViewBuilder
    private var actionPillButtons: some View {
        switch actionContext {
        case .hidden:
            EmptyView()
        case .main(let actions):
            mainActionPill(actions)
        case .library(let actions):
            libraryActionPill(actions)
        case .wiki(let actions):
            wikiActionPill(actions)
        }
    }

    // MARK: - Main Action Pill (Projects, Chat/Ledger, Search, More)

    private func mainActionPill(_ actions: DuoRailMainActions) -> some View {
        VStack(spacing: 3) {
            actionSlot(
                id: "duo-action-projects",
                title: "Projects",
                systemImage: actions.isProjectFiltered ? "folder.fill" : "folder",
                isActive: actions.isProjectFiltered,
                showAlertDot: actions.hasProjectAlert,
                action: {
                    PitchforkHaptics.light()
                    actions.onOpenProjects()
                }
            )

            railDivider

            // Compact stacked Chat / Ledger segmented switch
            VStack(spacing: 2) {
                viewModeSegment(
                    mode: .chat,
                    label: "Chat",
                    selected: actions.viewMode == .chat,
                    onSelect: { actions.onSelectViewMode(.chat) }
                )
                viewModeSegment(
                    mode: .ledger,
                    label: "Ledger",
                    selected: actions.viewMode == .ledger,
                    onSelect: { actions.onSelectViewMode(.ledger) }
                )
            }
            .padding(2)
            .frame(width: innerSlotWidth)
            .background(
                palette.isDark ? Color.white.opacity(0.06) : Color.black.opacity(0.055),
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("duo-action-mode-toggle")
            #if DEBUG && canImport(UIKit)
            .background(DuoRailDebugMarker(identifier: "duo-action-mode-toggle"))
            #endif

            railDivider

            actionSlot(
                id: "duo-action-search",
                title: "Search",
                systemImage: "magnifyingglass",
                isActive: actions.isSearchOpen,
                showAlertDot: false,
                action: {
                    PitchforkHaptics.light()
                    actions.onToggleSearch()
                }
            )

            Menu {
                if actions.isProjectFiltered {
                    Button {
                        PitchforkHaptics.light()
                        actions.onClearProjectFilter()
                    } label: {
                        Label("Show All Projects", systemImage: "line.3.horizontal.decrease.circle")
                    }
                    Divider()
                }
                Button {
                    PitchforkHaptics.light()
                    actions.onOpenModelPicker()
                } label: {
                    Label("Model", systemImage: "cpu")
                }
                Button {
                    PitchforkHaptics.light()
                    actions.onOpenConnection()
                } label: {
                    Label("Connection", systemImage: "network")
                }
                Divider()
                Button {
                    PitchforkHaptics.light()
                    actions.onOpenSettings()
                } label: {
                    Label("Settings", systemImage: "gearshape")
                }
            } label: {
                actionSlotLabel(
                    title: "More",
                    systemImage: "ellipsis",
                    isActive: false,
                    showAlertDot: false
                )
            }
            .accessibilityLabel("More options")
            .accessibilityIdentifier("duo-action-more")
            #if DEBUG && canImport(UIKit)
            .background(DuoRailDebugMarker(identifier: "duo-action-more"))
            #endif
        }
    }

    private func viewModeSegment(
        mode: MainViewMode,
        label: String,
        selected: Bool,
        onSelect: @escaping () -> Void
    ) -> some View {
        Button {
            PitchforkHaptics.selection()
            onSelect()
        } label: {
            Text(label)
                .font(.system(size: 11.5, weight: selected ? .bold : .semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .foregroundStyle(selected ? activePillInk : inactiveRailInk)
                .frame(maxWidth: .infinity)
                .frame(height: DuoLiveRailLayout.defaultViewModeSegmentHeight)
                .background(
                    selected ? activePillFill : Color.clear,
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("duo-mode-\(mode.rawValue)")
        .accessibilityLabel("\(label) view")
        .accessibilityAddTraits(selected ? .isSelected : [])
        #if DEBUG && canImport(UIKit)
        .background(DuoRailDebugMarker(identifier: "duo-mode-\(mode.rawValue)"))
        #endif
    }

    // MARK: - Library Action Pill (Filter, Search, New, Grid/List, More)

    private func libraryActionPill(_ actions: DuoRailLibraryActions) -> some View {
        let isFiltered = actions.kindFilter != .all || actions.projectFilter != "all"
        let filterLabel = actions.kindFilter == .all ? "Filter" : actions.kindFilter.label
        return VStack(spacing: 3) {
            Menu {
                ForEach(LibraryKindFilter.allCases) { kind in
                    Button {
                        PitchforkHaptics.selection()
                        actions.onSelectKind(kind)
                    } label: {
                        if actions.kindFilter == kind {
                            Label(kind.label, systemImage: "checkmark")
                        } else {
                            Text(kind.label)
                        }
                    }
                }
                if !actions.projects.isEmpty {
                    Divider()
                    Menu("Project") {
                        Button {
                            PitchforkHaptics.selection()
                            actions.onSelectProject("all")
                        } label: {
                            if actions.projectFilter == "all" {
                                Label("All Projects", systemImage: "checkmark")
                            } else {
                                Text("All Projects")
                            }
                        }
                        ForEach(actions.projects) { proj in
                            Button {
                                PitchforkHaptics.selection()
                                actions.onSelectProject(proj.id)
                            } label: {
                                if actions.projectFilter == proj.id {
                                    Label(proj.title, systemImage: "checkmark")
                                } else {
                                    Text(proj.title)
                                }
                            }
                        }
                    }
                }
            } label: {
                actionSlotLabel(
                    title: filterLabel,
                    systemImage: isFiltered ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle",
                    isActive: isFiltered,
                    showAlertDot: false
                )
            }
            .accessibilityLabel("Filter Library")
            .accessibilityIdentifier("duo-action-library-filter")

            actionSlot(
                id: "duo-action-search",
                title: "Search",
                systemImage: "magnifyingglass",
                isActive: actions.isSearchOpen,
                showAlertDot: false,
                action: {
                    PitchforkHaptics.light()
                    actions.onToggleSearch()
                }
            )

            Menu {
                Button {
                    PitchforkHaptics.light()
                    actions.onCreatePage()
                } label: {
                    Label("New Page", systemImage: "doc.richtext")
                }
                Button {
                    PitchforkHaptics.light()
                    actions.onCreateDesign()
                } label: {
                    Label("New Design", systemImage: "rectangle.3.group")
                }
            } label: {
                actionSlotLabel(
                    title: "New",
                    systemImage: "plus",
                    isActive: false,
                    showAlertDot: false
                )
            }
            .disabled(actions.isCreating)
            .accessibilityLabel("New Library item")
            .accessibilityIdentifier("duo-action-library-new")

            actionSlot(
                id: "duo-action-library-layout",
                title: actions.viewMode == .list ? "Grid" : "List",
                systemImage: actions.viewMode == .list ? "square.grid.2x2" : "list.bullet",
                isActive: false,
                showAlertDot: false,
                action: {
                    PitchforkHaptics.selection()
                    actions.onToggleViewMode()
                }
            )

            Menu {
                Button {
                    PitchforkHaptics.light()
                    actions.onOpenConnection()
                } label: {
                    Label("Connection", systemImage: "network")
                }
                Divider()
                Button {
                    PitchforkHaptics.light()
                    actions.onOpenSettings()
                } label: {
                    Label("Settings", systemImage: "gearshape")
                }
            } label: {
                actionSlotLabel(
                    title: "More",
                    systemImage: "ellipsis",
                    isActive: false,
                    showAlertDot: false
                )
            }
            .accessibilityLabel("More options")
            .accessibilityIdentifier("duo-action-more")
        }
    }

    // MARK: - Wiki Action Pill (Tree, Search, Cull)

    private func wikiActionPill(_ actions: DuoRailWikiActions) -> some View {
        VStack(spacing: 4) {
            actionSlot(
                id: "duo-action-wiki-tree",
                title: actions.isAllExpanded ? "Fold" : "Tree",
                systemImage: actions.isAllExpanded ? "rectangle.compress.vertical" : "list.bullet.indent",
                isActive: actions.isAllExpanded,
                showAlertDot: false,
                action: {
                    PitchforkHaptics.light()
                    actions.onToggleTree()
                }
            )

            actionSlot(
                id: "duo-action-search",
                title: "Search",
                systemImage: "magnifyingglass",
                isActive: actions.isSearchOpen,
                showAlertDot: false,
                action: {
                    PitchforkHaptics.light()
                    actions.onToggleSearch()
                }
            )

            Button {
                PitchforkHaptics.light()
                actions.onTriggerCull()
            } label: {
                ZStack(alignment: .topTrailing) {
                    VStack(spacing: 3) {
                        if actions.isAuditing {
                            ProgressView()
                                .controlSize(.mini)
                                .frame(height: 20)
                        } else {
                            Image(systemName: "arrow.triangle.2.circlepath")
                                .font(.system(size: 17.5, weight: actions.hasPendingCull ? .semibold : .regular))
                                .frame(height: 20)
                        }
                        Text("Cull")
                            .font(.system(size: 10.5, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(actions.hasPendingCull ? activePillInk : inactiveRailInk)
                    .frame(width: innerSlotWidth, height: DuoLiveRailLayout.defaultActionSlotHeight)
                    .background(
                        actions.hasPendingCull ? activePillFill : Color.clear,
                        in: RoundedRectangle(cornerRadius: 20, style: .continuous)
                    )

                    if actions.hasPendingCull {
                        Circle()
                            .fill(palette.warning)
                            .frame(width: 7, height: 7)
                            .padding(.top, 7)
                            .padding(.trailing, 9)
                            .accessibilityIdentifier("duo-wiki-cull-badge")
                    }
                }
                .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(actions.isAuditing)
            .accessibilityLabel(actions.hasPendingCull ? "Run wiki cull audit (proposals pending)" : "Run wiki cull audit")
            .accessibilityIdentifier("duo-action-wiki-cull")
            #if DEBUG && canImport(UIKit)
            .background(DuoRailDebugMarker(identifier: "duo-action-wiki-cull"))
            #endif
        }
    }

    private var railDivider: some View {
        Rectangle()
            .fill(palette.isDark ? Color.white.opacity(0.10) : Color.black.opacity(0.09))
            .frame(width: max(28, innerSlotWidth - 20), height: 0.75)
    }

    private func actionSlot(
        id: String,
        title: String,
        systemImage: String,
        isActive: Bool,
        showAlertDot: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            actionSlotLabel(
                title: title,
                systemImage: systemImage,
                isActive: isActive,
                showAlertDot: showAlertDot
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityIdentifier(id)
        .accessibilityAddTraits(isActive ? .isSelected : [])
        #if DEBUG && canImport(UIKit)
        .background(DuoRailDebugMarker(identifier: id))
        #endif
    }

    private func actionSlotLabel(
        title: String,
        systemImage: String,
        isActive: Bool,
        showAlertDot: Bool
    ) -> some View {
        ZStack(alignment: .topTrailing) {
            VStack(spacing: 3) {
                Image(systemName: systemImage)
                    .font(.system(size: 17.5, weight: isActive ? .semibold : .regular))
                    .frame(height: 20)
                Text(title)
                    .font(.system(size: 10.5, weight: .semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .foregroundStyle(isActive ? activePillInk : inactiveRailInk)
            .frame(width: innerSlotWidth, height: DuoLiveRailLayout.defaultActionSlotHeight)
            .background(
                isActive ? activePillFill : Color.clear,
                in: RoundedRectangle(cornerRadius: 20, style: .continuous)
            )

            if showAlertDot {
                Circle()
                    .fill(palette.warning)
                    .frame(width: 7, height: 7)
                    .padding(.top, 7)
                    .padding(.trailing, 9)
            }
        }
        .contentShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
    }

    private func primarySlot(
        tab: DuoPrimaryTab,
        title: String,
        systemImage: String,
        showAlertDot: Bool
    ) -> some View {
        let isActive = activeTab == tab
        return Button {
            onSelectTab(tab)
        } label: {
            ZStack(alignment: .topTrailing) {
                VStack(spacing: 3) {
                    Image(systemName: systemImage)
                        .font(.system(size: 18, weight: isActive ? .semibold : .regular))
                        .frame(height: 20)
                    Text(title)
                        .font(.system(size: 10.5, weight: .semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
                .foregroundStyle(isActive ? activePillInk : inactiveRailInk)
                .frame(width: innerSlotWidth, height: DuoLiveRailLayout.defaultSlotHeight)
                .background(
                    isActive ? activePillFill : Color.clear,
                    in: RoundedRectangle(cornerRadius: 24, style: .continuous)
                )

                if showAlertDot {
                    Circle()
                        .fill(palette.warning)
                        .frame(width: 7, height: 7)
                        .padding(.top, 7)
                        .padding(.trailing, 9)
                        .accessibilityLabel("Items need reply")
                        .accessibilityIdentifier("duo-inbox-amber-dot")
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("duo-tab-\(tab.rawValue)")
        .accessibilityAddTraits(isActive ? .isSelected : [])
        #if DEBUG && canImport(UIKit)
        .background(DuoRailDebugMarker(identifier: "duo-tab-\(tab.rawValue)"))
        #endif
    }
}

#if DEBUG && canImport(UIKit)
/// Zero-visual, non-interactive frame/identifier marker so non-VoiceOver `xctest`
/// bundles can inspect mounted SwiftUI rail geometry without private APIs.
private struct DuoRailDebugMarker: UIViewRepresentable {
    let identifier: String

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        view.accessibilityElementsHidden = true
        view.accessibilityIdentifier = identifier
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {
        uiView.accessibilityIdentifier = identifier
    }
}
#endif

private struct RailGlassSurfaceModifier: ViewModifier {
    let cornerRadius: CGFloat
    let palette: PitchforkPalette

    func body(content: Content) -> some View {
        let border = palette.isDark ? Color.white.opacity(0.14) : Color.black.opacity(0.12)
        let shadowOpacity: Double = palette.isDark ? 0.44 : 0.12
        content
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .background(
                (palette.isDark ? Color(red: 0.094, green: 0.102, blue: 0.118).opacity(0.62) : Color.white.opacity(0.72)),
                in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(border, lineWidth: 0.75)
            )
            .shadow(color: .black.opacity(shadowOpacity), radius: 12, y: 4)
    }
}

private extension View {
    func railGlassSurface(cornerRadius: CGFloat, palette: PitchforkPalette) -> some View {
        modifier(RailGlassSurfaceModifier(cornerRadius: cornerRadius, palette: palette))
    }
}

// MARK: - Compact Overflow Menu (retained for non-folded callers if needed)

struct DuoOverflowLibraryMenu: View {
    let onNavigate: (LibraryRoute) -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Menu {
            Button {
                PitchforkHaptics.light()
                onNavigate(.topics)
            } label: {
                Label("Projects", systemImage: "folder")
            }
            Divider()
            Button {
                PitchforkHaptics.light()
                onNavigate(.settings)
            } label: {
                Label("Settings", systemImage: "gearshape")
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(palette.inkSecondary)
                .frame(width: 32, height: 32)
                .contentShape(Circle())
        }
        .accessibilityLabel("Workspace menu")
        .accessibilityIdentifier("duo-overflow-menu")
    }
}
