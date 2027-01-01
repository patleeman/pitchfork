import CoreGraphics
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct MainScrollSnapshot: Equatable, Sendable {
    let nearBottom: Bool
    let contentOffsetY: CGFloat
    let contentHeight: CGFloat
    let topInset: CGFloat
    let bottomInset: CGFloat
    let containerWidth: CGFloat
    let containerHeight: CGFloat
}

struct MainScrollChangeDecision: Equatable, Sendable {
    let nextPinnedToBottom: Bool
    let shouldReanchorToBottom: Bool
    let isLayoutReflow: Bool
    let contentDidChange: Bool
}

enum MainScrollMetrics {
    static let bottomThreshold: CGFloat = 80
    static let layoutEpsilon: CGFloat = 1
    static let settleTolerance: CGFloat = 2.0
    static let farJumpViewportMultiplier: CGFloat = 2.0

    static func distanceFromBottom(
        contentHeight: CGFloat,
        bottomInset: CGFloat,
        visibleMaxY: CGFloat
    ) -> CGFloat {
        max(0, (contentHeight + bottomInset) - visibleMaxY)
    }

    /// Computes the exact maximum legal vertical scroll offset so scrolling to bottom
    /// never overshoots into empty dead space below the last message.
    static func clampedBottomOffsetY(
        contentHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat,
        containerHeight: CGFloat
    ) -> CGFloat {
        let minOffsetY = -topInset
        guard containerHeight > 0 else { return minOffsetY }
        return max(minOffsetY, (contentHeight + bottomInset) - containerHeight)
    }

    static func isNearBottom(
        contentHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat,
        containerHeight: CGFloat,
        visibleMaxY: CGFloat,
        threshold: CGFloat = bottomThreshold
    ) -> Bool {
        guard containerHeight > 0 else { return true }
        if contentHeight + topInset + bottomInset <= containerHeight + 1 {
            return true
        }
        return distanceFromBottom(
            contentHeight: contentHeight,
            bottomInset: bottomInset,
            visibleMaxY: visibleMaxY
        ) <= threshold
    }

    /// Returns the exact clamped bottom offset when the scroll view has either
    /// undershot or overshot the tail by more than `tolerance` points.
    static func scrollCorrectionOffsetY(
        contentOffsetY: CGFloat,
        contentHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat,
        containerHeight: CGFloat,
        tolerance: CGFloat = settleTolerance
    ) -> CGFloat? {
        guard containerHeight > 0 else { return nil }
        let targetY = clampedBottomOffsetY(
            contentHeight: contentHeight,
            topInset: topInset,
            bottomInset: bottomInset,
            containerHeight: containerHeight
        )
        return abs(contentOffsetY - targetY) > tolerance ? targetY : nil
    }

    /// Returns the exact clamped bottom offset ONLY when the scroll view has overshot
    /// past the tail by more than `tolerance` points (never jumps forward into
    /// unmaterialized `LazyVStack` space).
    static func overshootCorrectionOffsetY(
        contentOffsetY: CGFloat,
        contentHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat,
        containerHeight: CGFloat,
        tolerance: CGFloat = settleTolerance
    ) -> CGFloat? {
        guard containerHeight > 0 else { return nil }
        let targetY = clampedBottomOffsetY(
            contentHeight: contentHeight,
            topInset: topInset,
            bottomInset: bottomInset,
            containerHeight: containerHeight
        )
        return contentOffsetY > targetY + tolerance ? targetY : nil
    }

    /// Returns `true` when bottom following should issue `ScrollViewProxy.scrollTo`
    /// so `LazyVStack` materializes tail rows before any UIKit offset clamping.
    static func needsProxyScrollToBottom(
        contentOffsetY: CGFloat,
        contentHeight: CGFloat,
        topInset: CGFloat,
        bottomInset: CGFloat,
        containerHeight: CGFloat,
        tolerance: CGFloat = settleTolerance
    ) -> Bool {
        guard containerHeight > 0 else { return true }
        let targetY = clampedBottomOffsetY(
            contentHeight: contentHeight,
            topInset: topInset,
            bottomInset: bottomInset,
            containerHeight: containerHeight
        )
        return contentOffsetY < targetY - tolerance
    }

    /// Decides whether to keep the transcript pinned at bottom and whether to re-anchor
    /// after a scroll geometry update. Layout/orientation/inset/content reflows never
    /// unpin a user who was already following the bottom.
    static func evaluateChange(
        previous: MainScrollSnapshot?,
        current: MainScrollSnapshot,
        isPinnedToBottom: Bool,
        isUserScrolling: Bool,
        isProgrammaticScrolling: Bool,
        hasActiveTextInput: Bool = false
    ) -> MainScrollChangeDecision {
        let isLayoutReflow: Bool = {
            guard let previous else { return false }
            return abs(previous.containerWidth - current.containerWidth) > layoutEpsilon
                || abs(previous.containerHeight - current.containerHeight) > layoutEpsilon
                || abs(previous.topInset - current.topInset) > layoutEpsilon
                || abs(previous.bottomInset - current.bottomInset) > layoutEpsilon
        }()

        let contentDidChange: Bool = {
            guard let previous else { return false }
            return abs(previous.contentHeight - current.contentHeight) > layoutEpsilon
        }()

        if current.nearBottom {
            return MainScrollChangeDecision(
                nextPinnedToBottom: true,
                shouldReanchorToBottom: false,
                isLayoutReflow: isLayoutReflow,
                contentDidChange: contentDidChange
            )
        }

        // Never yank the transcript back down while UIKit is scrolling a focused text
        // input inside the ScrollView (e.g., an InlineApprovalCard reply TextField) into view.
        if hasActiveTextInput {
            return MainScrollChangeDecision(
                nextPinnedToBottom: isPinnedToBottom,
                shouldReanchorToBottom: false,
                isLayoutReflow: isLayoutReflow,
                contentDidChange: contentDidChange
            )
        }

        // Only a deliberate user scroll outside a layout reflow unpins bottom auto-follow.
        if isUserScrolling && !isLayoutReflow && !isProgrammaticScrolling {
            return MainScrollChangeDecision(
                nextPinnedToBottom: false,
                shouldReanchorToBottom: false,
                isLayoutReflow: isLayoutReflow,
                contentDidChange: contentDidChange
            )
        }

        if isPinnedToBottom {
            let shouldReanchor = !isProgrammaticScrolling && (isLayoutReflow || contentDidChange || !current.nearBottom)
            return MainScrollChangeDecision(
                nextPinnedToBottom: true,
                shouldReanchorToBottom: shouldReanchor,
                isLayoutReflow: isLayoutReflow,
                contentDidChange: contentDidChange
            )
        }

        return MainScrollChangeDecision(
            nextPinnedToBottom: false,
            shouldReanchorToBottom: false,
            isLayoutReflow: isLayoutReflow,
            contentDidChange: contentDidChange
        )
    }

    static func shouldAutoScrollForIncomingEntries(
        isTranscriptVisible: Bool,
        hasTopicFilter: Bool,
        oldCount: Int,
        newCount: Int,
        hasJumpTarget: Bool,
        isPinnedToBottom: Bool,
        hasActiveTextInput: Bool
    ) -> Bool {
        guard isTranscriptVisible, !hasTopicFilter, !hasActiveTextInput else {
            return false
        }
        return (oldCount == 0 && newCount > 0 && !hasJumpTarget) || isPinnedToBottom
    }

    static func shouldJumpWithoutAnimation(
        snapshot: MainScrollSnapshot?,
        animated: Bool
    ) -> Bool {
        guard animated else { return true }
        guard let snapshot, snapshot.containerHeight > 0 else { return true }
        let distance = distanceFromBottom(
            contentHeight: snapshot.contentHeight,
            bottomInset: snapshot.bottomInset,
            visibleMaxY: snapshot.contentOffsetY + snapshot.containerHeight
        )
        return distance > snapshot.containerHeight * farJumpViewportMultiplier
    }
}

/// Non-observable box holding high-frequency scroll geometry values so scrolling
/// never invalidates `MainChatView.body` on every frame.
@MainActor
final class MainScrollTracker {
    var isPinnedToBottom = true
    var savedWasAtBottom = true
    var lastScrollOffsetY: CGFloat?
    var currentObservedOffsetY: CGFloat = 0
    var lastSnapshot: MainScrollSnapshot?
    var isTranscriptVisible = true
    var isUserScrolling = false
    var isProgrammaticScrolling = false
    var isReanchoring = false
    var taskGeneration = 0
    var settleTask: Task<Void, Never>?
    #if canImport(UIKit)
    let scrollViewHandle = MainScrollViewHandle()
    #endif

    @discardableResult
    func nextTaskGeneration() -> Int {
        taskGeneration &+= 1
        return taskGeneration
    }

    @discardableResult
    func beginReanchor() -> Int? {
        guard !isReanchoring else { return nil }
        taskGeneration &+= 1
        settleTask?.cancel()
        settleTask = nil
        isReanchoring = true
        isProgrammaticScrolling = true
        return taskGeneration
    }

    func beginProgrammaticScrollToBottom() {
        cancelTasks()
        isPinnedToBottom = true
        savedWasAtBottom = true
        isUserScrolling = false
        isProgrammaticScrolling = true
    }

    func beginProgrammaticJumpToEntry() {
        cancelTasks()
        isPinnedToBottom = false
        savedWasAtBottom = false
        isUserScrolling = false
        isProgrammaticScrolling = true
    }

    func cancelTasks() {
        taskGeneration &+= 1
        settleTask?.cancel()
        settleTask = nil
        isReanchoring = false
    }
}

#if canImport(UIKit)
/// Weak wrapper around the `ScrollView`'s backing `UIScrollView` so bottom jumps
/// and orientation re-anchors converge against live UIKit geometry without fighting
/// SwiftUI's `ScrollPosition` binding.
@MainActor
final class MainScrollViewHandle {
    weak var scrollView: UIScrollView?

    var isUserInteracting: Bool {
        guard let sv = scrollView else { return false }
        return sv.isDragging || sv.isDecelerating || sv.isTracking
    }

    /// True when a descendant inside the transcript `UIScrollView` (such as an
    /// `InlineApprovalCard` reply `TextField`) currently owns keyboard focus.
    func hasActiveTextInputDescendant() -> Bool {
        guard let sv = scrollView else { return false }
        return Self.containsFirstResponder(in: sv)
    }

    private static func containsFirstResponder(in view: UIView) -> Bool {
        if view.isFirstResponder { return true }
        for subview in view.subviews {
            if containsFirstResponder(in: subview) { return true }
        }
        return false
    }

    func liveSnapshot() -> MainScrollSnapshot? {
        guard let sv = scrollView, sv.bounds.height > 0 else { return nil }
        let insets = sv.adjustedContentInset
        let contentHeight = sv.contentSize.height
        let containerWidth = sv.bounds.width
        let containerHeight = sv.bounds.height
        let offsetY = sv.contentOffset.y
        return MainScrollSnapshot(
            nearBottom: MainScrollMetrics.isNearBottom(
                contentHeight: contentHeight,
                topInset: insets.top,
                bottomInset: insets.bottom,
                containerHeight: containerHeight,
                visibleMaxY: offsetY + containerHeight
            ),
            contentOffsetY: offsetY,
            contentHeight: contentHeight,
            topInset: insets.top,
            bottomInset: insets.bottom,
            containerWidth: containerWidth,
            containerHeight: containerHeight
        )
    }

    @discardableResult
    func scrollToClampedBottom(
        animated: Bool,
        tolerance: CGFloat = MainScrollMetrics.settleTolerance
    ) -> Bool {
        guard let sv = scrollView, sv.bounds.height > 0 else { return false }
        let insets = sv.adjustedContentInset
        guard let targetY = MainScrollMetrics.scrollCorrectionOffsetY(
            contentOffsetY: sv.contentOffset.y,
            contentHeight: sv.contentSize.height,
            topInset: insets.top,
            bottomInset: insets.bottom,
            containerHeight: sv.bounds.height,
            tolerance: tolerance
        ) else {
            return false
        }
        sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: targetY), animated: animated)
        return true
    }

    /// Clamps ONLY overshoot past the legal bottom offset so scrolling to bottom
    /// never jumps forward into unmaterialized `LazyVStack` space.
    @discardableResult
    func clampOvershootIfNeeded(
        tolerance: CGFloat = MainScrollMetrics.settleTolerance
    ) -> Bool {
        guard let sv = scrollView, sv.bounds.height > 0 else { return false }
        let insets = sv.adjustedContentInset
        guard let targetY = MainScrollMetrics.overshootCorrectionOffsetY(
            contentOffsetY: sv.contentOffset.y,
            contentHeight: sv.contentSize.height,
            topInset: insets.top,
            bottomInset: insets.bottom,
            containerHeight: sv.bounds.height,
            tolerance: tolerance
        ) else {
            return false
        }
        sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: targetY), animated: false)
        return true
    }

    func setContentOffsetY(_ y: CGFloat, animated: Bool) {
        guard let sv = scrollView, sv.bounds.height > 0 else { return }
        sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: y), animated: animated)
    }

    func restoreOffset(y: CGFloat) {
        guard let sv = scrollView, sv.bounds.height > 0 else { return }
        let insets = sv.adjustedContentInset
        let maxY = MainScrollMetrics.clampedBottomOffsetY(
            contentHeight: sv.contentSize.height,
            topInset: insets.top,
            bottomInset: insets.bottom,
            containerHeight: sv.bounds.height
        )
        let clamped = min(max(-insets.top, y), maxY)
        if abs(sv.contentOffset.y - clamped) > MainScrollMetrics.settleTolerance {
            sv.setContentOffset(CGPoint(x: sv.contentOffset.x, y: clamped), animated: false)
        }
    }
}

/// Captures the enclosing transcript `UIScrollView` and disables UIKit's `scrollsToTop`
/// so tapping the active tab or status bar never yanks a bottom-anchored chat upward.
struct MainScrollViewBridge: UIViewRepresentable {
    let handle: MainScrollViewHandle

    func makeUIView(context: Context) -> AnchorView {
        AnchorView(handle: handle)
    }

    func updateUIView(_ uiView: AnchorView, context: Context) {
        uiView.handle = handle
        uiView.attachEnclosingScrollView()
    }

    @MainActor
    final class AnchorView: UIView {
        var handle: MainScrollViewHandle

        init(handle: MainScrollViewHandle) {
            self.handle = handle
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            attachEnclosingScrollView()
        }

        override func didMoveToSuperview() {
            super.didMoveToSuperview()
            attachEnclosingScrollView()
        }

        func attachEnclosingScrollView() {
            var cursor: UIView? = superview
            while let view = cursor {
                if let scrollView = view as? UIScrollView {
                    if scrollView.scrollsToTop {
                        scrollView.scrollsToTop = false
                    }
                    if handle.scrollView !== scrollView {
                        handle.scrollView = scrollView
                    }
                    return
                }
                cursor = view.superview
            }
        }
    }
}

/// Intercepts re-taps on the already-selected Main tab via a forwarding `UITabBarControllerDelegate`
/// proxy so UIKit does not yank the chat transcript up, firing `onMainRetap` instead.
struct TabBarRetapInterceptor: UIViewControllerRepresentable {
    var isMainSelected: @MainActor () -> Bool
    var onMainRetap: @MainActor () -> Void

    func makeUIViewController(context: Context) -> Controller {
        Controller(isMainSelected: isMainSelected, onMainRetap: onMainRetap)
    }

    func updateUIViewController(_ uiViewController: Controller, context: Context) {
        uiViewController.isMainSelected = isMainSelected
        uiViewController.onMainRetap = onMainRetap
        uiViewController.installIfNeeded()
    }

    @MainActor
    final class Controller: UIViewController {
        var isMainSelected: @MainActor () -> Bool
        var onMainRetap: @MainActor () -> Void
        private weak var attachedTabBarController: UITabBarController?
        private var proxy: DelegateProxy?

        init(
            isMainSelected: @escaping @MainActor () -> Bool,
            onMainRetap: @escaping @MainActor () -> Void
        ) {
            self.isMainSelected = isMainSelected
            self.onMainRetap = onMainRetap
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        override func didMove(toParent parent: UIViewController?) {
            super.didMove(toParent: parent)
            installIfNeeded()
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            installIfNeeded()
        }

        func installIfNeeded() {
            guard let tbc = findTabBarController() else { return }
            if attachedTabBarController === tbc, tbc.delegate === proxy {
                proxy?.isMainSelected = isMainSelected
                proxy?.onMainRetap = onMainRetap
                return
            }
            if let existing = tbc.delegate, existing === proxy { return }
            attachedTabBarController = tbc
            let newProxy = DelegateProxy(
                original: tbc.delegate,
                isMainSelected: isMainSelected,
                onMainRetap: onMainRetap
            )
            proxy = newProxy
            tbc.delegate = newProxy
        }

        private func findTabBarController() -> UITabBarController? {
            if let tbc = tabBarController { return tbc }
            var cursor = parent
            while let vc = cursor {
                if let tbc = vc as? UITabBarController { return tbc }
                cursor = vc.parent
            }
            return nil
        }

        @MainActor
        final class DelegateProxy: NSObject, UITabBarControllerDelegate {
            nonisolated(unsafe) weak var original: UITabBarControllerDelegate?
            var isMainSelected: @MainActor () -> Bool
            var onMainRetap: @MainActor () -> Void

            init(
                original: UITabBarControllerDelegate?,
                isMainSelected: @escaping @MainActor () -> Bool,
                onMainRetap: @escaping @MainActor () -> Void
            ) {
                self.original = original
                self.isMainSelected = isMainSelected
                self.onMainRetap = onMainRetap
            }

            func tabBarController(
                _ tabBarController: UITabBarController,
                shouldSelect viewController: UIViewController
            ) -> Bool {
                if let index = tabBarController.viewControllers?.firstIndex(of: viewController),
                   index == 0,
                   isMainSelected(),
                   tabBarController.selectedViewController === viewController {
                    onMainRetap()
                    return false
                }
                return original?.tabBarController?(tabBarController, shouldSelect: viewController) ?? true
            }

            nonisolated override func responds(to aSelector: Selector!) -> Bool {
                if super.responds(to: aSelector) { return true }
                guard let original, original !== self else { return false }
                return original.responds(to: aSelector)
            }

            nonisolated override func forwardingTarget(for aSelector: Selector!) -> Any? {
                if let original, original !== self, original.responds(to: aSelector) {
                    return original
                }
                return super.forwardingTarget(for: aSelector)
            }
        }
    }
}
#endif
