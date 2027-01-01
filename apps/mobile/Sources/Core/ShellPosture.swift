import CoreGraphics
import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// How Pitchfork Mobile lays itself out from the device, window size, and hinge state.
///
/// - `phone`: standard iPhone or narrow window — single column with native `TabView`.
/// - `folded`: foldable iPhone Duo closed (`466 × 678` outer screen either orientation) —
///   single column with native `TabView` (iOS places system tab bar and nav bar buttons
///   automatically into the reserved right column with zero overlap).
/// - `book`: Duo half open, hinge vertical (wide). Side-by-side Main + Workbench split.
/// - `flat`: Duo unfolded flat or wide iPad. Same 2-pane split as `book` (`ShellPanes`).
/// - `vertical`: Duo unfolded tall, hinge horizontal — single large column over both
///   halves with body typography stepped up (`largeType`).
public enum ShellPosture: String, CaseIterable, Equatable, Sendable {
    case phone, folded, book, flat, vertical

    /// Hinge status reported by `UIHinge.Status` when available.
    public enum Hinge: Equatable, Sendable {
        case closed
        case partiallyOpen
        case fullyOpen
    }

    /// The foldable iPhone Duo's outer screen size in points.
    public static let foldedScreen = CGSize(width: 466, height: 678)

    /// Resolves the logical posture for a window and screen.
    ///
    /// - Parameters:
    ///   - window: Current window bounds size in points.
    ///   - screen: Full physical screen bounds size in points.
    ///   - phone: `true` when running with `.phone` idiom.
    ///   - hinge: Optional hinge state (`nil` on non-foldable devices or simulators).
    ///   - forced: Optional override (such as `-qaPosture`).
    public static func resolve(
        window: CGSize,
        screen: CGSize,
        phone: Bool,
        hinge: Hinge?,
        forced: ShellPosture? = nil
    ) -> ShellPosture {
        if let forced { return forced }
        guard phone else { return window.width >= 900 ? .flat : .phone }

        // Outer Duo screen in either portrait or landscape orientation.
        let screenMin = min(screen.width, screen.height)
        let screenMax = max(screen.width, screen.height)
        if abs(screenMin - foldedScreen.width) < 1,
           abs(screenMax - foldedScreen.height) < 1 {
            return .folded
        }

        let wide = window.width >= 900 && window.height >= 600 && window.width > window.height
        if wide {
            // Half-open is the resting handheld posture; book and flat share the same split layout.
            return hinge == .fullyOpen ? .flat : .book
        }

        let tall = window.height >= 900 && window.width >= 600 && window.height > window.width
        return tall ? .vertical : .phone
    }

    /// Parses `-qaPosture folded|book|flat|vertical|phone` from launch arguments.
    public static func parseLaunchArgument(_ arguments: [String]) -> ShellPosture? {
        guard let at = arguments.firstIndex(of: "-qaPosture"),
              arguments.indices.contains(at + 1)
        else { return nil }
        return ShellPosture(rawValue: arguments[at + 1].lowercased())
    }

    /// True when Main and the Workbench render side by side.
    public var splitsWorkbench: Bool {
        self == .book || self == .flat
    }

    /// Effective posture after checking whether two panes are readable in `width`
    /// at the current body text size. Narrow splits fall back cleanly to `.vertical`.
    public func laidOut(width: CGFloat, body: CGFloat) -> ShellPosture {
        guard splitsWorkbench, !ShellPanes.splits(width: width, body: body) else {
            return self
        }
        return .vertical
    }

    /// Steps body typography up on the tall single-column Duo posture.
    public var largeType: Bool {
        self == .vertical
    }

    /// True on the unfolded inner Duo display, where iOS still reports a 34pt
    /// bottom home indicator inset even though no home indicator is drawn.
    public var innerScreen: Bool {
        self == .book || self == .flat || self == .vertical
    }
}

/// Computes readable pane widths for the unfolded 2-pane Main + Workbench layout,
/// scaling minimums with Dynamic Type so neither pane gets cramped.
public struct ShellPanes: Equatable, Sendable {
    public let main: CGFloat
    public let workbench: CGFloat

    /// Share of the horizontal space kept by Main Chat when both panes are open.
    public static let mainShare: CGFloat = 0.56

    /// Average SF Pro character width in ems for running prose.
    public static let characterWidth: CGFloat = 0.44

    /// Minimum readable width for Main Chat (~60 characters plus margins).
    public static func mainMinimum(body: CGFloat) -> CGFloat {
        (body * characterWidth * 60 + 32).rounded()
    }

    /// Minimum readable width for the side Workbench pane (Status, Thread, Pages, Wiki, etc.).
    public static func workbenchMinimum(body: CGFloat) -> CGFloat {
        (body * 16 + 32).rounded()
    }

    /// True when both Main Chat and Workbench meet their minimum readable widths.
    public static func splits(width: CGFloat, body: CGFloat) -> Bool {
        mainMinimum(body: body) + workbenchMinimum(body: body) <= width
    }

    /// Computes pane widths for `width` (available width between leading and trailing safe areas).
    public static func split(width: CGFloat, body: CGFloat, workbenchOpen: Bool) -> ShellPanes {
        guard workbenchOpen, splits(width: width, body: body) else {
            return ShellPanes(main: width, workbench: 0)
        }
        let mainMin = mainMinimum(body: body)
        let wbMin = workbenchMinimum(body: body)
        let mainWidth = min(max((width * mainShare).rounded(), mainMin), width - wbMin)
        return ShellPanes(main: mainWidth, workbench: width - mainWidth)
    }

    /// Resolves body point size for a SwiftUI `DynamicTypeSize`.
    public static func bodyPointSize(_ size: DynamicTypeSize) -> CGFloat {
        #if canImport(UIKit)
        return UIFont.preferredFont(
            forTextStyle: .body,
            compatibleWith: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size))
        ).pointSize
        #else
        switch size {
        case .xSmall: return 14
        case .small: return 15
        case .medium: return 16
        case .large: return 17
        case .xLarge: return 19
        case .xxLarge: return 21
        case .xxxLarge: return 23
        case .accessibility1: return 28
        case .accessibility2: return 33
        case .accessibility3: return 40
        case .accessibility4: return 47
        case .accessibility5: return 53
        @unknown default: return 17
        }
        #endif
    }
}

/// Window, screen, safe-area, and hinge metrics sampled from UIKit rather than
/// keyboard-shrunk SwiftUI geometry proposals.
public struct ShellGeometry: Equatable, Sendable {
    public var window: CGSize
    public var screen: CGSize
    public var phone: Bool
    public var hinge: ShellPosture.Hinge?
    public var trailingInset: CGFloat
    public var leadingInset: CGFloat
    public var topInset: CGFloat
    public var tabBarFrame: CGRect?
    public var keyboardInset: CGFloat
    public var settled: Bool

    public init(
        window: CGSize = .zero,
        screen: CGSize = .zero,
        phone: Bool = true,
        hinge: ShellPosture.Hinge? = nil,
        trailingInset: CGFloat = 0,
        leadingInset: CGFloat = 0,
        topInset: CGFloat = 0,
        tabBarFrame: CGRect? = nil,
        keyboardInset: CGFloat = 0,
        settled: Bool = false
    ) {
        self.window = window
        self.screen = screen
        self.phone = phone
        self.hinge = hinge
        self.trailingInset = trailingInset
        self.leadingInset = leadingInset
        self.topInset = topInset
        self.tabBarFrame = tabBarFrame
        self.keyboardInset = keyboardInset
        self.settled = settled
    }

    /// Available width between horizontal safe area insets.
    public var paneWidth: CGFloat {
        max(0, window.width - leadingInset - trailingInset)
    }

    /// True when the full physical screen matches the inner unfolded Duo display.
    public var innerScreen: Bool {
        Self.isInnerScreen(screen, phone: phone)
    }

    /// Inner Duo screen check from physical screen bounds (works even in split-app multitasking).
    public static func isInnerScreen(_ screen: CGSize, phone: Bool) -> Bool {
        phone && screen.width >= 900 && screen.height >= 600 && screen.width > screen.height
    }

    /// Current resolved posture including any `-qaPosture` launch argument.
    public var posture: ShellPosture {
        ShellPosture.resolve(
            window: window,
            screen: screen,
            phone: phone,
            hinge: hinge,
            forced: ShellQA.launchPosture
        )
    }
}

/// Stateless launch-argument reader for deterministic Simulator posture QA.
public enum ShellQA {
    /// Reads `-qaPosture folded|book|flat|vertical|phone` from the process launch arguments.
    public static var launchPosture: ShellPosture? {
        ShellPosture.parseLaunchArgument(ProcessInfo.processInfo.arguments)
    }
}

private struct ShellPostureKey: EnvironmentKey {
    static let defaultValue: ShellPosture = .phone
}

private struct ShellInnerScreenKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

private struct ShellWorkbenchEmbeddedKey: EnvironmentKey {
    static let defaultValue: Bool = false
}

public extension EnvironmentValues {
    var shellPosture: ShellPosture {
        get { self[ShellPostureKey.self] }
        set { self[ShellPostureKey.self] = newValue }
    }

    /// True on unfolded inner Duo displays where iOS reports a phantom bottom home indicator inset.
    var shellInnerScreen: Bool {
        get { self[ShellInnerScreenKey.self] }
        set { self[ShellInnerScreenKey.self] = newValue }
    }

    /// True when a detail view (such as `ThreadDetailView`) is embedded inline inside the Workbench pane.
    var shellWorkbenchEmbedded: Bool {
        get { self[ShellWorkbenchEmbeddedKey.self] }
        set { self[ShellWorkbenchEmbeddedKey.self] = newValue }
    }
}

/// Pure keyboard overlap math shared by `ShellGeometryReader` and unit tests.
public enum ShellKeyboardLayout {
    /// Returns the bottom overlap height (in points) between a window's bounds and a
    /// keyboard frame already converted into that window's coordinate space.
    ///
    /// Off-screen, horizontally disjoint, empty, hide, and above-window frames
    /// (floating keyboards that do not touch the bottom edge) strictly return `0`.
    public static func overlapInset(
        windowBounds: CGRect,
        keyboardFrameInWindow: CGRect,
        isHide: Bool = false
    ) -> CGFloat {
        guard !isHide,
              !windowBounds.isNull, !windowBounds.isEmpty,
              !keyboardFrameInWindow.isNull, !keyboardFrameInWindow.isEmpty else {
            return 0
        }
        let overlap = windowBounds.intersection(keyboardFrameInWindow)
        guard !overlap.isNull, !overlap.isEmpty, overlap.height > 1 else {
            return 0
        }
        guard keyboardFrameInWindow.maxY >= windowBounds.maxY else {
            return 0
        }
        return max(0, windowBounds.maxY - overlap.minY)
    }
}

#if canImport(UIKit)
/// Reports UIKit window bounds, screen bounds, safe-area insets, and optional hinge state.
struct ShellGeometryReader: UIViewRepresentable {
    var onChange: @MainActor (ShellGeometry) -> Void

    func makeUIView(context: Context) -> ProbeView {
        ProbeView(onChange: onChange)
    }

    func updateUIView(_ view: ProbeView, context: Context) {
        view.onChange = onChange
        view.report()
    }

    @MainActor
    final class ProbeView: UIView {
        var onChange: @MainActor (ShellGeometry) -> Void
        private var last: ShellGeometry?
        private var hinge: ShellPosture.Hinge?
        private(set) var keyboardInset: CGFloat = 0
        private var lastKeyboardScreenFrame: CGRect?
        private var generation = 0
        private var settled = false
        nonisolated(unsafe) private let notificationCenter: NotificationCenter
        nonisolated(unsafe) private var keyboardObservers: [NSObjectProtocol] = []

        init(
            notificationCenter: NotificationCenter = .default,
            onChange: @escaping @MainActor (ShellGeometry) -> Void
        ) {
            self.notificationCenter = notificationCenter
            self.onChange = onChange
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            #if os(iOS)
            // UIHinge / UIHingeInteraction only exist in the iOS 27.1+
            // SDK, which ships with Xcode 27+ / Swift 6.4+ (verified:
            // Xcode 27.3 / Swift 6.4.4). GitHub `macos-latest`
            // (macos-26-arm64) runs Xcode 26.6 with the iOS 26.5 SDK —
            // already Swift 6.2/6.3, but still without UIHinge — so a
            // 6.2 gate is not enough, and `#available` alone cannot hide
            // a compile error. Gate on the compiler (Swift 6.4 ships
            // with Xcode 27) so the hinge callback compiles only where
            // the SDK provides it; on Xcode 26.x / iOS 26.x SDKs
            // `hinge` stays nil and posture falls back to the
            // size-based `ShellPosture.resolve` below.
            #if compiler(>=6.4)
            if #available(iOS 27.1, *) {
                addInteraction(UIHingeInteraction { [weak self] _, update in
                    self?.hinge = update.hinge.flatMap { Self.mapHinge($0.status) }
                    self?.report()
                })
            }
            #endif
            registerKeyboardObservers()
            #endif
        }

        deinit {
            for token in keyboardObservers {
                notificationCenter.removeObserver(token)
            }
        }

        #if os(iOS)
        private func registerKeyboardObservers() {
            let names: [Notification.Name] = [
                UIResponder.keyboardWillShowNotification,
                UIResponder.keyboardWillChangeFrameNotification,
                UIResponder.keyboardDidChangeFrameNotification,
                UIResponder.keyboardWillHideNotification,
                UIResponder.keyboardDidHideNotification,
            ]
            for name in names {
                let token = notificationCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                    let isHide = note.name == UIResponder.keyboardWillHideNotification
                        || note.name == UIResponder.keyboardDidHideNotification
                    let screenID = (note.object as? UIScreen).map(ObjectIdentifier.init)
                    let endFrame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
                    let isLocal = (note.userInfo?[UIResponder.keyboardIsLocalUserInfoKey] as? Bool) ?? true
                    MainActor.assumeIsolated {
                        self?.handleKeyboardEvent(
                            isHide: isHide,
                            screenID: screenID,
                            endFrame: endFrame,
                            isLocal: isLocal
                        )
                    }
                }
                keyboardObservers.append(token)
            }
        }

        private func handleKeyboardEvent(
            isHide: Bool,
            screenID: ObjectIdentifier?,
            endFrame: CGRect?,
            isLocal: Bool
        ) {
            guard let window else {
                lastKeyboardScreenFrame = nil
                if keyboardInset != 0 {
                    keyboardInset = 0
                }
                return
            }

            // Ignore keyboard notifications targeting a different physical screen.
            if let screenID,
               let windowScreen = window.windowScene?.screen,
               screenID != ObjectIdentifier(windowScreen) {
                return
            }

            if isHide {
                lastKeyboardScreenFrame = nil
                setKeyboardInsetIfChanged(0)
                return
            }

            guard let endFrame,
                  !endFrame.isNull,
                  !endFrame.isEmpty else {
                lastKeyboardScreenFrame = nil
                setKeyboardInsetIfChanged(0)
                return
            }

            let kbInWindow = convertKeyboardFrame(endFrame, in: window)
            if !isLocal {
                let overlap = window.bounds.intersection(kbInWindow)
                if overlap.isNull || overlap.isEmpty {
                    return
                }
            }

            lastKeyboardScreenFrame = endFrame
            let nextInset = ShellKeyboardLayout.overlapInset(
                windowBounds: window.bounds,
                keyboardFrameInWindow: kbInWindow,
                isHide: false
            )
            setKeyboardInsetIfChanged(nextInset)
        }

        private func convertKeyboardFrame(_ screenFrame: CGRect, in window: UIWindow) -> CGRect {
            if let screen = window.windowScene?.screen {
                return window.convert(screenFrame, from: screen.coordinateSpace)
            }
            return window.convert(screenFrame, from: nil)
        }

        private func recomputeCachedKeyboardInset() {
            guard let window else {
                lastKeyboardScreenFrame = nil
                keyboardInset = 0
                return
            }
            guard let cachedFrame = lastKeyboardScreenFrame else {
                if keyboardInset != 0 {
                    keyboardInset = 0
                }
                return
            }
            let kbInWindow = convertKeyboardFrame(cachedFrame, in: window)
            let nextInset = ShellKeyboardLayout.overlapInset(
                windowBounds: window.bounds,
                keyboardFrameInWindow: kbInWindow,
                isHide: false
            )
            keyboardInset = nextInset
        }

        private func setKeyboardInsetIfChanged(_ nextInset: CGFloat) {
            guard abs(nextInset - keyboardInset) > 0.5 else { return }
            keyboardInset = nextInset
            report()
        }
        #endif

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        #if os(iOS) && compiler(>=6.4)
        @available(iOS 27.1, *)
        private static func mapHinge(_ status: UIHinge.Status) -> ShellPosture.Hinge? {
            switch status {
            case .closed: return .closed
            case .partiallyOpen: return .partiallyOpen
            case .fullyOpen: return .fullyOpen
            default: return nil
            }
        }
        #endif

        override func layoutSubviews() {
            super.layoutSubviews()
            #if os(iOS)
            recomputeCachedKeyboardInset()
            #endif
            report()
        }

        override func safeAreaInsetsDidChange() {
            super.safeAreaInsetsDidChange()
            #if os(iOS)
            recomputeCachedKeyboardInset()
            #endif
            report()
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            #if os(iOS)
            if window == nil {
                lastKeyboardScreenFrame = nil
                keyboardInset = 0
                return
            }
            recomputeCachedKeyboardInset()
            #endif
            report()
        }

        func report() {
            guard let window else { return }
            let screen = window.windowScene?.screen.bounds.size ?? window.bounds.size
            let insets = window.rootViewController?.view.safeAreaInsets ?? window.safeAreaInsets
            let pillFrame = Self.verticalTabBarPillFrame(in: window)
            let next = ShellGeometry(
                window: window.bounds.size,
                screen: screen,
                phone: traitCollection.userInterfaceIdiom == .phone,
                hinge: hinge,
                trailingInset: insets.right,
                leadingInset: insets.left,
                topInset: insets.top,
                tabBarFrame: pillFrame,
                keyboardInset: keyboardInset,
                settled: settled
            )
            guard next != last else { return }
            last = next
            Task { @MainActor [weak self] in
                self?.onChange(next)
            }
            guard !settled else { return }
            generation += 1
            let currentGen = generation
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(16))
                guard let self, !self.settled, self.generation == currentGen, var stable = self.last else {
                    return
                }
                if let window = self.window {
                    stable.tabBarFrame = Self.verticalTabBarPillFrame(in: window)
                }
                self.settled = true
                stable.settled = true
                self.last = stable
                self.onChange(stable)
            }
        }
        /// Finds the vertical floating right-rail tab bar pill frame in window coordinates
        /// when running in folded iPhone Duo posture (or `nil` for standard horizontal tab bars).
        ///
        /// On iOS 27.1 folded Duo, `UITabBar` stretches across the full rail height while the
        /// visible floating pill is hosted in a sibling container (`_UIFloatingBarContainerView`)
        /// under `_UITabContainerView`. This checks `UITabBar` first and then searches its
        /// enclosing tab container for the live floating vertical pill geometry.
        private static func verticalTabBarPillFrame(in window: UIWindow) -> CGRect? {
            let winBounds = window.bounds
            guard let tabBar = findTabBar(in: window),
                  !tabBar.isHidden,
                  tabBar.alpha > 0.01 else {
                return nil
            }
            let barFrame = tabBar.convert(tabBar.bounds, to: window)
            if isCompactVerticalPill(barFrame, in: winBounds) {
                return barFrame
            }

            // Walk up to the enclosing tab container so we can see iOS 27.1's floating pill sibling.
            var searchRoots: [UIView] = [tabBar]
            var cursor: UIView? = tabBar.superview
            var depth = 0
            while let parent = cursor, depth < 4 {
                searchRoots.append(parent)
                if String(describing: type(of: parent)).contains("TabContainerView") {
                    break
                }
                cursor = parent.superview
                depth += 1
            }

            // Search from the outermost tab container down for the vertical pill platter.
            for root in searchRoots.reversed() {
                if let platter = findTabBarPlatterFrame(in: root, window: window, winBounds: winBounds) {
                    return platter
                }
            }

            // Fallback: union visible controls/tab buttons in the trailing rail.
            for root in searchRoots.reversed() {
                var union = CGRect.null
                collectControlSubframes(from: root, window: window, winBounds: winBounds, into: &union)
                if !union.isNull {
                    let expanded = union.insetBy(dx: -2, dy: -2)
                    if isCompactVerticalPill(expanded, in: winBounds) {
                        return expanded
                    }
                }
            }
            return nil
        }

        private static func isCompactVerticalPill(_ rect: CGRect, in winBounds: CGRect) -> Bool {
            rect.minX > winBounds.width * 0.5 &&
            rect.width >= 36 && rect.width <= 120 &&
            rect.height >= 80 && rect.height <= winBounds.height * 0.65 &&
            rect.height > rect.width * 1.4 &&
            rect.minY > 0 && rect.maxY <= winBounds.height + 4
        }

        private static func findTabBar(in window: UIWindow) -> UITabBar? {
            var queue: [UIView] = [window]
            var idx = 0
            while idx < queue.count {
                let view = queue[idx]
                idx += 1
                if let tabBar = view as? UITabBar {
                    return tabBar
                }
                for sub in view.subviews {
                    queue.append(sub)
                }
            }
            return nil
        }

        private static func findTabBarPlatterFrame(
            in root: UIView,
            window: UIWindow,
            winBounds: CGRect
        ) -> CGRect? {
            var platterCandidates: [CGRect] = []
            var visualCandidates: [CGRect] = []
            var queue: [UIView] = [root]
            var idx = 0
            while idx < queue.count {
                let view = queue[idx]
                idx += 1
                guard !view.isHidden, view.alpha > 0.01 else { continue }
                let f = view.convert(view.bounds, to: window)
                if isCompactVerticalPill(f, in: winBounds) {
                    let typeName = String(describing: type(of: view))
                    if typeName.contains("TabBarItemPlatter") || typeName.contains("TabBarExpansionPlatter") {
                        platterCandidates.append(f)
                    } else if view.layer.cornerRadius >= 12 || view is UIVisualEffectView {
                        visualCandidates.append(f)
                    }
                }
                for sub in view.subviews {
                    queue.append(sub)
                }
            }
            if let platter = platterCandidates.first {
                return platter
            }
            return visualCandidates.max { $0.height < $1.height }
        }

        private static func collectControlSubframes(
            from root: UIView,
            window: UIWindow,
            winBounds: CGRect,
            into union: inout CGRect
        ) {
            for sub in root.subviews {
                guard !sub.isHidden, sub.alpha > 0.01 else { continue }
                let f = sub.convert(sub.bounds, to: window)
                let typeName = String(describing: type(of: sub))
                if (sub is UIControl || typeName.contains("TabButton")),
                   f.minX > winBounds.width * 0.5,
                   f.width >= 20, f.width <= 100,
                   f.height >= 20, f.height <= 90 {
                    union = union.union(f)
                } else {
                    collectControlSubframes(from: sub, window: window, winBounds: winBounds, into: &union)
                }
            }
        }
    }
}
#endif
