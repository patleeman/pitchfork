import CoreGraphics
import SwiftUI
import XCTest
#if canImport(UIKit)
import UIKit
#endif
@testable import PitchforkMobile

final class ConceptATests: XCTestCase {

    // MARK: - Project Dot States (Shared by Main Header & Project Views)

    func testProjectDotStatesResolveCleanly() {
        let moving = Topic(id: "t1", title: "Local LLM", status: "active", unreadQuietCount: 2, ownershipMode: "delegated", delegationState: "moving")
        let pairing = Topic(id: "t2", title: "Job search", status: "active", ownershipMode: "pairing", delegationState: "waiting_on_you")
        let cruise = Topic(id: "t3", title: "Docs", status: "active", ownershipMode: "delegated", delegationState: "healthy")
        let parked = Topic(id: "t4", title: "Old project", status: "parked", ownershipMode: "delegated", delegationState: "moving")

        XCTAssertEqual(DuoTopicRailBuilder.resolveDotState(topic: moving, hasNeedsReply: true, isRunning: false), .waiting)
        XCTAssertEqual(DuoTopicRailBuilder.resolveDotState(topic: moving, hasNeedsReply: false, isRunning: true), .moving)
        XCTAssertEqual(DuoTopicRailBuilder.resolveDotState(topic: pairing, hasNeedsReply: false, isRunning: false), .waiting)
        XCTAssertEqual(DuoTopicRailBuilder.resolveDotState(topic: cruise, hasNeedsReply: false, isRunning: false), .cruise)
        XCTAssertEqual(DuoTopicRailBuilder.resolveDotState(topic: parked, hasNeedsReply: true, isRunning: true), .resting)
    }

    // MARK: - Folded Duo Layout Geometry (Right Rail Action Pill + Back + 3-Tab Pill, zero left-juke)

    func testFoldedRailKeepsThreeTabPillAndBackButtonWithoutTopicRail() {
        let window = ShellPosture.foldedScreen // 466 × 678
        let layout = DuoLiveRailLayout.resolve(windowSize: window, trailingSafeInset: 0)
        let pillFrame = layout.primaryPillFrame(in: window)
        let backFrame = layout.backButtonFrame(in: window)
        let actionFrame = layout.actionPillFrame(in: window, height: 228)

        // Back sits strictly above the 3-slot Main/Library/Wiki pill with comfortable 48pt touch target
        XCTAssertLessThanOrEqual(backFrame.maxY, pillFrame.minY - DuoLiveRailLayout.defaultMinimumGapAboveTabBar, "Back button must clear primary pill")
        XCTAssertEqual(backFrame.width, DuoLiveRailLayout.defaultBackButtonSize)
        XCTAssertEqual(backFrame.height, DuoLiveRailLayout.defaultBackButtonSize)
        XCTAssertGreaterThanOrEqual(backFrame.width, 48)
        XCTAssertGreaterThanOrEqual(backFrame.height, 48)
        XCTAssertEqual(backFrame.midX, pillFrame.midX, accuracy: 0.5)

        // Action pill sits strictly below hardware clock/battery cluster and strictly above Back button
        XCTAssertGreaterThanOrEqual(actionFrame.minY, DuoLiveRailLayout.minimumActionPillTopY)
        XCTAssertGreaterThanOrEqual(actionFrame.minY, 170)
        XCTAssertLessThanOrEqual(actionFrame.maxY, backFrame.minY - DuoLiveRailLayout.defaultMinimumGapBetweenActionAndBack)
        XCTAssertFalse(actionFrame.intersects(backFrame))
        XCTAssertFalse(actionFrame.intersects(pillFrame))
        XCTAssertEqual(actionFrame.midX, pillFrame.midX, accuracy: 0.5)

        // Trailing edge clears screen safely and content stops flush at rail.minX (zero ~150pt left-juke)
        XCTAssertLessThanOrEqual(pillFrame.maxX, window.width - 8)
        XCTAssertEqual(layout.contentTrailingReserve, window.width - pillFrame.minX, accuracy: 0.5)
        XCTAssertEqual(layout.contentTrailingInset, window.width - pillFrame.minX, accuracy: 0.5)
        XCTAssertGreaterThanOrEqual(pillFrame.minX, 385, "Usable content column must span >= 385pt up to the compact right rail")
        XCTAssertGreaterThanOrEqual(backFrame.minY, DuoLiveRailLayout.hardwareStatusClearanceY)
    }

    func testFoldedRailComfortableThumbTargetsAndHardwareCentering() {
        let window = ShellPosture.foldedScreen // 466 × 678
        let layout = DuoLiveRailLayout.resolve(windowSize: window, trailingSafeInset: 84)
        let pillFrame = layout.primaryPillFrame(in: window)
        let backFrame = layout.backButtonFrame(in: window)

        XCTAssertGreaterThanOrEqual(layout.railWidth, 68, "Widened rail should give comfortable thumb targets")
        XCTAssertLessThanOrEqual(layout.contentTrailingReserve, 76, "Rail must stay strictly inside OS 76..84pt trailing safe area")
        XCTAssertEqual(pillFrame.midX, 424, accuracy: 0.5, "Rail should visually center under the 84pt hardware status column")
        XCTAssertGreaterThanOrEqual(backFrame.width, 48)
        XCTAssertGreaterThanOrEqual(backFrame.height, 48)
        XCTAssertGreaterThanOrEqual(DuoLiveRailLayout.defaultSlotHeight, 48)
        XCTAssertGreaterThanOrEqual(DuoLiveRailLayout.defaultActionSlotHeight, 46)
        XCTAssertGreaterThanOrEqual(DuoLiveRailLayout.defaultViewModeSegmentHeight, 44)
    }

    func testShellKeyboardLayoutOverlapMath() {
        let win = CGRect(x: 0, y: 0, width: 466, height: 678)
        // Docked software keyboard at bottom.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 0, y: 388, width: 466, height: 290)),
            290
        )
        // Partial / shorter keyboard docked at bottom.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 0, y: 624, width: 466, height: 54)),
            54
        )
        // Hide event always returns 0.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 0, y: 388, width: 466, height: 290), isHide: true),
            0
        )
        // Off-screen below window returns 0.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 0, y: 678, width: 466, height: 290)),
            0
        )
        // Above-window / floating keyboard frame (maxY well above window bottom) returns 0.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 40, y: 120, width: 320, height: 200)),
            0
        )
        // Horizontally disjoint keyboard returns 0.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 500, y: 388, width: 466, height: 290)),
            0
        )
        // Floating frame ending even 1pt above the window bottom (maxY=677 in 678pt window) returns 0.
        XCTAssertEqual(
            ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: CGRect(x: 0, y: 387, width: 466, height: 290)),
            0
        )
        // Empty / null frames return 0.
        XCTAssertEqual(ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: .zero), 0)
        XCTAssertEqual(ShellKeyboardLayout.overlapInset(windowBounds: win, keyboardFrameInWindow: .null), 0)
        XCTAssertEqual(ShellKeyboardLayout.overlapInset(windowBounds: .zero, keyboardFrameInWindow: CGRect(x: 0, y: 388, width: 466, height: 290)), 0)
    }

    #if canImport(UIKit) && os(iOS)
    @MainActor
    func testShellGeometryProbeKeyboardObserverLifecycle() async {
        let center = NotificationCenter()
        var changeCount = 0
        var latestGeometry: ShellGeometry?
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 466, height: 678))
        var probe: ShellGeometryReader.ProbeView? = ShellGeometryReader.ProbeView(notificationCenter: center) { geom in
            changeCount += 1
            latestGeometry = geom
        }
        let activeProbe = probe!
        window.addSubview(activeProbe)
        await Task.yield()
        XCTAssertEqual(activeProbe.keyboardInset, 0)

        func flushMainQueue() async {
            try? await Task.sleep(for: .milliseconds(25))
            await Task.yield()
        }

        // 1. Real NotificationCenter post for willShow updates inset through registered observer.
        center.post(
            name: UIResponder.keyboardWillShowNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 388, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 290, accuracy: 0.5)
        XCTAssertEqual(latestGeometry?.keyboardInset ?? -1, 290, accuracy: 0.5)

        // 2. Non-local notification that does not intersect this window is ignored.
        center.post(
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 900, y: 388, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: false,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 290, accuracy: 0.5, "Non-local disjoint keyboard must not alter inset")

        // 3. Window resize / rotation recomputes inset from cached keyboard frame.
        window.frame = CGRect(x: 0, y: 0, width: 678, height: 466)
        activeProbe.layoutSubviews()
        // Cached keyboard frame (0, 388, 466, 290) still extends past y=466, so overlap is 466 - 388 = 78pt.
        XCTAssertEqual(activeProbe.keyboardInset, 78, accuracy: 0.5)

        // Restore portrait and verify recomputation back to 290pt.
        window.frame = CGRect(x: 0, y: 0, width: 466, height: 678)
        activeProbe.layoutSubviews()
        XCTAssertEqual(activeProbe.keyboardInset, 290, accuracy: 0.5)

        // 4. Floating frame ending 1pt above bottom edge resets inset to 0.
        center.post(
            name: UIResponder.keyboardWillChangeFrameNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 387, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 0, accuracy: 0.5, "Keyboard ending 1pt above bottom edge must return 0")

        // 5. Re-show then verify willHide and didHide both clear inset cleanly to 0.
        center.post(
            name: UIResponder.keyboardWillShowNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 388, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 290, accuracy: 0.5)

        center.post(
            name: UIResponder.keyboardWillHideNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 678, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 0, accuracy: 0.5)

        center.post(
            name: UIResponder.keyboardWillShowNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 388, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 290, accuracy: 0.5)

        center.post(
            name: UIResponder.keyboardDidHideNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 678, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 0, accuracy: 0.5)

        // 6. Detaching clears cached frame and inset cleanly.
        center.post(
            name: UIResponder.keyboardWillShowNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 388, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        await flushMainQueue()
        XCTAssertEqual(activeProbe.keyboardInset, 290, accuracy: 0.5)
        activeProbe.removeFromSuperview()
        XCTAssertEqual(activeProbe.keyboardInset, 0, accuracy: 0.5)
        _ = probe
        _ = changeCount
    }

    @MainActor
    func testShellGeometryProbeTeardownRemovesObservers() async {
        let center = NotificationCenter()
        var changeCount = 0
        weak var weakProbe: ShellGeometryReader.ProbeView?

        do {
            let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 466, height: 678))
            let probe = ShellGeometryReader.ProbeView(notificationCenter: center) { _ in
                changeCount += 1
            }
            weakProbe = probe
            window.addSubview(probe)
            try? await Task.sleep(for: .milliseconds(25))
            await Task.yield()
            probe.removeFromSuperview()
        }

        try? await Task.sleep(for: .milliseconds(25))
        await Task.yield()
        XCTAssertNil(weakProbe, "ProbeView must deallocate after removal so deinit unregisters observers")

        let countAfterRelease = changeCount
        center.post(
            name: UIResponder.keyboardWillShowNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 388, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        center.post(
            name: UIResponder.keyboardDidHideNotification,
            object: nil,
            userInfo: [
                UIResponder.keyboardFrameEndUserInfoKey: CGRect(x: 0, y: 678, width: 466, height: 290),
                UIResponder.keyboardIsLocalUserInfoKey: true,
            ]
        )
        try? await Task.sleep(for: .milliseconds(25))
        await Task.yield()
        XCTAssertEqual(changeCount, countAfterRelease, "Posting after deinit must not invoke onChange")
    }
    #endif

    func testFoldedRailKeepsActionPillBelowHardwareClusterAcrossKeyboardStates() {
        let portrait = ShellPosture.foldedScreen // 466 × 678
        let portraitLayout = DuoLiveRailLayout.resolve(windowSize: portrait, trailingSafeInset: 84)
        for kb in [CGFloat(0), 54, 216, 260, 290, 330, 420, 520, 620] {
            let actionFrame = portraitLayout.actionPillFrame(in: portrait, height: 262, showBackButton: true, keyboardInset: kb)
            XCTAssertGreaterThanOrEqual(actionFrame.minY, 170, "Action pill must stay >= 170pt for keyboardInset=\(kb)")
            XCTAssertGreaterThanOrEqual(actionFrame.minY, DuoLiveRailLayout.hardwareStatusClearanceY + 14)
            if kb > 0 {
                let kbTopY = portrait.height - kb
                if kbTopY - DuoLiveRailLayout.defaultKeyboardClearance > actionFrame.minY {
                    XCTAssertLessThanOrEqual(
                        actionFrame.maxY,
                        kbTopY - DuoLiveRailLayout.defaultKeyboardClearance + 0.5,
                        "Action pill must clear keyboard top edge for keyboardInset=\(kb)"
                    )
                } else {
                    XCTAssertEqual(actionFrame.height, 0, "Action pill must collapse cleanly when keyboard fills available height (kb=\(kb))")
                }
            } else {
                let backFrame = portraitLayout.backButtonFrame(in: portrait)
                XCTAssertLessThanOrEqual(actionFrame.maxY, backFrame.minY - DuoLiveRailLayout.defaultMinimumGapBetweenActionAndBack)
            }
        }

        let landscape = CGSize(width: 678, height: 466)
        let landscapeLayout = DuoLiveRailLayout.resolve(windowSize: landscape, trailingSafeInset: 84)
        for kb in [CGFloat(0), 160, 216, 290] {
            let actionFrame = landscapeLayout.actionPillFrame(in: landscape, height: 262, showBackButton: true, keyboardInset: kb)
            XCTAssertGreaterThanOrEqual(actionFrame.minY, 170, "Landscape action pill must stay >= 170pt for keyboardInset=\(kb)")
            if kb > 0 {
                let kbTopY = landscape.height - kb
                if kbTopY - DuoLiveRailLayout.defaultKeyboardClearance > actionFrame.minY {
                    XCTAssertLessThanOrEqual(actionFrame.maxY, kbTopY - DuoLiveRailLayout.defaultKeyboardClearance + 0.5)
                } else {
                    XCTAssertEqual(actionFrame.height, 0)
                }
            }
        }
    }

    func testFoldedRailNeverDoubleAppliesHardwareTrailingSafeInset() {
        let window = ShellPosture.foldedScreen // 466 × 678
        for hwInset in [CGFloat(76), 80, 84] {
            let layout = DuoLiveRailLayout.resolve(windowSize: window, trailingSafeInset: hwInset)
            let pillFrame = layout.primaryPillFrame(in: window)
            let actionFrame = layout.actionPillFrame(in: window, height: 228)
            let backFrame = layout.backButtonFrame(in: window)
            let innerPad = layout.innerContentTrailingPadding(trailingSafeInset: hwInset, desiredGutter: 12)
            let cardRightEdge = window.width - hwInset - layout.contentTrailingInset - innerPad
            let gutter = pillFrame.minX - cardRightEdge

            // Extra inset after OS trailingSafeInset MUST be 0 so cards never lose ~150pt on real hardware.
            XCTAssertEqual(layout.contentTrailingInset, 0, "Must never double-apply safeAreaInsets.right=\(hwInset)")
            XCTAssertEqual(layout.contentTrailingReserve, window.width - pillFrame.minX, accuracy: 0.5)
            XCTAssertGreaterThanOrEqual(gutter, 10, "Card must stay >=10pt left of rail for hwInset=\(hwInset)")
            XCTAssertLessThanOrEqual(gutter, 15, "Card must fill right up to a crisp gutter beside rail for hwInset=\(hwInset)")
            XCTAssertLessThanOrEqual(pillFrame.maxX, window.width - 8)
            XCTAssertGreaterThanOrEqual(actionFrame.minY, DuoLiveRailLayout.hardwareStatusClearanceY + 10)
            XCTAssertFalse(actionFrame.intersects(backFrame))
            XCTAssertFalse(backFrame.intersects(pillFrame))
        }
    }

    #if canImport(UIKit)
    @MainActor
    func testFoldedDuoOmitsProjectsMonogramPillAndPreservesNavPill() async throws {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.screen.bounds.size == ShellPosture.foldedScreen })
            ?? scenes.first else {
            throw XCTSkip("No UIWindowScene available")
        }
        let screenSize = scene.screen.bounds.size
        guard abs(min(screenSize.width, screenSize.height) - ShellPosture.foldedScreen.width) < 1,
              abs(max(screenSize.width, screenSize.height) - ShellPosture.foldedScreen.height) < 1 else {
            throw XCTSkip("Requires folded iPhone Duo screen (466x678); got \(screenSize)")
        }

        let window = UIWindow(windowScene: scene)
        window.frame = scene.screen.bounds
        let store = PitchforkStore()
        store.activateDemoMode()
        store.settings.themeMode = .studioDark
        store.selectedTab = .main
        store.mainViewMode = .chat

        let root = RootView()
            .environment(store)
            .environment(\.palette, .dark)
        window.rootViewController = UIHostingController(rootView: root)
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        for _ in 0..<25 {
            try await Task.sleep(for: .milliseconds(35))
            window.layoutIfNeeded()
        }

        func collectDebugViews(in win: UIWindow) -> (Set<String>, [String: CGRect]) {
            var ids = Set<String>()
            var frames: [String: CGRect] = [:]
            func walk(_ view: UIView) {
                if let id = view.accessibilityIdentifier, !id.isEmpty {
                    ids.insert(id)
                    frames[id] = view.convert(view.bounds, to: win)
                }
                for sub in view.subviews {
                    walk(sub)
                }
            }
            walk(win)
            return (ids, frames)
        }

        let (identifiers, framesById) = collectDebugViews(in: window)
        let safeRight = window.safeAreaInsets.right
        let safeTop = window.safeAreaInsets.top
        print("DUO_SIM_METRICS window=\(window.bounds) safeTop=\(safeTop) safeRight=\(safeRight)")

        // No legacy Projects monogram pill, no legacy top header bar controls.
        XCTAssertFalse(identifiers.contains("duo-live-topic-rail"), "Folded Duo must not render the Projects monogram pill")
        XCTAssertFalse(identifiers.contains(where: { $0.hasPrefix("duo-topic-mono-") }), "Folded Duo must not render topic monogram buttons")
        XCTAssertFalse(identifiers.contains("main-view-mode-toggle"), "Old top Chat/Ledger bar must not render on folded Duo Main")
        XCTAssertFalse(identifiers.contains("duo-overflow-menu"), "Old top overflow menu must not render on folded Duo Main")

        // All Main actions + 3-tab nav pill are mounted on the right rail.
        let requiredMainRailIds = [
            "duo-action-pill",
            "duo-action-projects",
            "duo-action-mode-toggle",
            "duo-mode-chat",
            "duo-mode-ledger",
            "duo-action-search",
            "duo-action-more",
            "duo-primary-pill",
            "duo-tab-main",
            "duo-tab-library",
            "duo-tab-wiki",
        ]
        for id in requiredMainRailIds {
            XCTAssertTrue(identifiers.contains(id), "Folded Duo Main must mount \(id); found: \(identifiers.sorted())")
        }

        let actionFrame = try XCTUnwrap(framesById["duo-action-pill"])
        let pillFrame = try XCTUnwrap(framesById["duo-primary-pill"])
        let composerFrame = try XCTUnwrap(framesById["composer-card"])
        print("DUO_SIM_FRAMES action=\(actionFrame) pill=\(pillFrame) composer=\(composerFrame)")

        XCTAssertGreaterThanOrEqual(actionFrame.minY, DuoLiveRailLayout.hardwareStatusClearanceY, "Action pill must clear top-right clock/battery cluster")
        XCTAssertLessThanOrEqual(actionFrame.maxY, pillFrame.minY - DuoLiveRailLayout.defaultMinimumGapBetweenActionAndBack, "Action pill must clear bottom 3-tab pill")
        XCTAssertFalse(actionFrame.intersects(pillFrame))
        XCTAssertGreaterThanOrEqual(pillFrame.minY, DuoLiveRailLayout.hardwareStatusClearanceY, "3-tab pill must clear clock/battery zone")
        XCTAssertTrue(window.bounds.contains(pillFrame), "Retained 3-tab pill \(pillFrame) must sit inside window \(window.bounds)")
        XCTAssertTrue(window.bounds.contains(actionFrame), "Action pill \(actionFrame) must sit inside window \(window.bounds)")

        // Composer card fills full usable width up to a crisp ~10-16pt gutter left of the rail (zero ~150pt left-juke!).
        let gutter = pillFrame.minX - composerFrame.maxX
        XCTAssertGreaterThanOrEqual(gutter, 6, "Composer must leave a crisp gutter before the right rail (got \(gutter))")
        XCTAssertLessThanOrEqual(gutter, 20, "Composer must NOT leave a giant left-juke gap before the right rail (got \(gutter))")
        XCTAssertGreaterThanOrEqual(composerFrame.width, 355, "Composer should span ~368pt on folded 466pt Duo (got \(composerFrame.width))")

        for tabId in ["duo-tab-main", "duo-tab-library", "duo-tab-wiki"] {
            let tabFrame = try XCTUnwrap(framesById[tabId])
            XCTAssertTrue(pillFrame.insetBy(dx: -1, dy: -1).contains(tabFrame), "\(tabId) \(tabFrame) must sit inside pill \(pillFrame)")
            XCTAssertNotNil(window.hitTest(CGPoint(x: tabFrame.midX, y: tabFrame.midY), with: nil), "\(tabId) must be hittable")
        }

        for modeId in ["duo-mode-chat", "duo-mode-ledger"] {
            let modeFrame = try XCTUnwrap(framesById[modeId])
            XCTAssertGreaterThanOrEqual(modeFrame.height, 44.0 - 0.01, "\(modeId) must meet 44pt minimum touch target height (got \(modeFrame.height))")
        }

        if let renderPath = ProcessInfo.processInfo.environment["DUO_FOLDED_RENDER_PATH"], !renderPath.isEmpty {
            let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
            let img = renderer.image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let data = try XCTUnwrap(img.pngData())
            try data.write(to: URL(fileURLWithPath: renderPath))
        }
    }

    @MainActor
    func testFoldedDuoRenderGalleryIfRequested() async throws {
        guard let renderDir = ProcessInfo.processInfo.environment["DUO_RENDER_DIR"], !renderDir.isEmpty else {
            return
        }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.screen.bounds.size == ShellPosture.foldedScreen })
            ?? scenes.first else {
            throw XCTSkip("No UIWindowScene available")
        }
        let dirURL = URL(fileURLWithPath: renderDir)
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)

        let cases: [(name: String, tab: RootTab, mode: MainViewMode, dark: Bool, topicId: String?, pushedPage: Bool, pushedWiki: Bool, size: CGSize?)] = [
            ("main-chat-dark", .main, .chat, true, nil, false, false, nil),
            ("main-chat-light", .main, .chat, false, nil, false, false, nil),
            ("main-chat-project-dark", .main, .chat, true, DemoFixtures.topicMobile.id, false, false, nil),
            ("main-ledger-dark", .main, .ledger, true, nil, false, false, nil),
            ("main-ledger-light", .main, .ledger, false, nil, false, false, nil),
            ("library-dark", .library, .chat, true, nil, false, false, nil),
            ("library-light", .library, .chat, false, nil, false, false, nil),
            ("wiki-dark", .wiki, .chat, true, nil, false, false, nil),
            ("wiki-light", .wiki, .chat, false, nil, false, false, nil),
            ("page-detail-dark", .library, .chat, true, nil, true, false, nil),
            ("wiki-reader-dark", .wiki, .chat, true, nil, false, true, nil),
            ("library-landscape-dark", .library, .chat, true, nil, false, false, CGSize(width: 678, height: 466)),
        ]

        for entry in cases {
            let window = UIWindow(windowScene: scene)
            let targetSize = entry.size ?? scene.screen.bounds.size
            window.frame = CGRect(origin: .zero, size: targetSize)
            window.overrideUserInterfaceStyle = entry.dark ? .dark : .light
            let store = PitchforkStore()
            store.activateDemoMode()
            store.settings.themeMode = entry.dark ? .studioDark : .studioLight
            store.selectedTab = entry.tab
            store.mainViewMode = entry.mode
            if let topicId = entry.topicId {
                store.selectSingleTopic(topicId)
            }
            let nav = DuoNavigationCoordinator()
            if entry.pushedPage, let firstPage = DemoFixtures.pages.first {
                nav.push(.pageDetail(id: firstPage.id, title: firstPage.title))
            }
            if entry.pushedWiki, let firstEntry = DemoFixtures.wikiEntries.first(where: { $0.path != "/root.md" }) ?? DemoFixtures.wikiEntries.first {
                nav.wikiPath.append(.wikiNode(firstEntry))
            }
            let root = RootView(duoNav: nav)
                .environment(store)
                .environment(\.palette, entry.dark ? .dark : .light)
            window.rootViewController = UIHostingController(rootView: root)
            window.makeKeyAndVisible()

            for _ in 0..<22 {
                try await Task.sleep(for: .milliseconds(35))
                window.layoutIfNeeded()
            }

            if entry.pushedPage || entry.pushedWiki {
                var pushedIds = Set<String>()
                func walkIds(_ v: UIView) {
                    if let id = v.accessibilityIdentifier, !id.isEmpty { pushedIds.insert(id) }
                    for s in v.subviews { walkIds(s) }
                }
                walkIds(window)
                XCTAssertTrue(pushedIds.contains("duo-right-rail-back"), "\(entry.name) must show right-rail Back button")
                XCTAssertFalse(pushedIds.contains("duo-action-pill"), "\(entry.name) must hide contextual action pill on pushed detail")
            }

            let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
            let img = renderer.image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let data = try XCTUnwrap(img.pngData())
            try data.write(to: dirURL.appendingPathComponent("\(entry.name).png"))

            window.isHidden = true
            window.rootViewController = nil
        }
    }

    // MARK: - Codex Edge-Case Regression Tests

    func testFoldedLandscapeRailClampsActionPillWithoutOverlap() {
        let landscape = CGSize(width: 678, height: 466)
        let layout = DuoLiveRailLayout.resolve(windowSize: landscape, trailingSafeInset: 84)
        let pillFrame = layout.primaryPillFrame(in: landscape)
        let backFrame = layout.backButtonFrame(in: landscape)

        // With Back button shown: Library's 246pt action pill must clamp strictly above Back.
        let clampedWithBack = layout.actionPillFrame(in: landscape, height: 246, showBackButton: true)
        XCTAssertGreaterThanOrEqual(clampedWithBack.minY, DuoLiveRailLayout.hardwareStatusClearanceY)
        XCTAssertLessThanOrEqual(clampedWithBack.maxY, backFrame.minY - DuoLiveRailLayout.defaultMinimumGapBetweenActionAndBack)
        XCTAssertFalse(clampedWithBack.intersects(backFrame))
        XCTAssertFalse(clampedWithBack.intersects(pillFrame))
        XCTAssertEqual(clampedWithBack.height, layout.maxActionPillHeight(in: landscape, showBackButton: true), accuracy: 0.5)

        // Without Back button: action pill still clamps strictly above 3-tab pill.
        let clampedNoBack = layout.actionPillFrame(in: landscape, height: 246, showBackButton: false)
        XCTAssertLessThanOrEqual(clampedNoBack.maxY, pillFrame.minY - DuoLiveRailLayout.defaultMinimumGapBetweenActionAndBack)
        XCTAssertFalse(clampedNoBack.intersects(pillFrame))
    }

    #if canImport(UIKit)
    @MainActor
    func testFoldedLandscapeMountedRailDoesNotOverlapPrimaryPill() async throws {
        let landscape = CGSize(width: 678, height: 466)
        let window = UIWindow(frame: CGRect(origin: .zero, size: landscape))
        let store = PitchforkStore()
        store.activateDemoMode()
        store.selectedTab = .library
        let root = RootView(forcedPosture: .folded)
            .environment(store)
            .environment(\.shellPosture, .folded)
            .environment(\.palette, .dark)
            .frame(width: landscape.width, height: landscape.height)
        let host = UIHostingController(rootView: root)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        for _ in 0..<18 {
            try await Task.sleep(for: .milliseconds(30))
            window.layoutIfNeeded()
        }

        var frames: [String: CGRect] = [:]
        func walk(_ view: UIView) {
            if let id = view.accessibilityIdentifier, !id.isEmpty {
                frames[id] = view.convert(view.bounds, to: window)
            }
            for sub in view.subviews { walk(sub) }
        }
        walk(window)

        let pillFrame = try XCTUnwrap(frames["duo-primary-pill"])
        if let actionFrame = frames["duo-action-pill"] {
            XCTAssertFalse(actionFrame.intersects(pillFrame), "Landscape action pill \(actionFrame) must never overlap primary pill \(pillFrame)")
            XCTAssertLessThanOrEqual(actionFrame.maxY, pillFrame.minY - DuoLiveRailLayout.defaultMinimumGapBetweenActionAndBack + 1)
        }
    }
    #endif

    @MainActor
    func testBackButtonPopsPushedDetailAheadOfRootSearchOverlay() {
        let nav = DuoNavigationCoordinator()
        var searchClosedCount = 0
        let searchActionId = UUID()

        // Library: root search open + pushed PageDetailView
        nav.librarySearchOpen = true
        nav.registerBackAction(id: searchActionId, on: .library, label: "Close search", rootOnly: true) {
            searchClosedCount += 1
            nav.librarySearchOpen = false
        }
        nav.push(.pageDetail(id: "pg_1", title: "Spec"))

        // While detail is pushed, Back MUST say "Back" and pop the detail route FIRST.
        XCTAssertEqual(nav.backLabel(on: .library), "Back")
        XCTAssertTrue(nav.pop(on: .library))
        XCTAssertTrue(nav.libraryPath.isEmpty, "Pushed detail route must pop first")
        XCTAssertTrue(nav.librarySearchOpen, "Root search must remain open behind popped detail")
        XCTAssertEqual(searchClosedCount, 0)

        // Now at root, Back MUST show "Close search" and dismiss search.
        XCTAssertEqual(nav.backLabel(on: .library), "Close search")
        XCTAssertTrue(nav.pop(on: .library))
        XCTAssertFalse(nav.librarySearchOpen)
        XCTAssertEqual(searchClosedCount, 1)

        // Wiki: same precedence check
        var wikiSearchClosed = false
        nav.wikiSearchOpen = true
        nav.registerBackAction(id: UUID(), on: .wiki, label: "Close search", rootOnly: true) {
            wikiSearchClosed = true
            nav.wikiSearchOpen = false
        }
        nav.wikiPath.append(.wikiNode(WikiTreeEntry(path: "/root.md", title: "Root", summary: "")))
        XCTAssertEqual(nav.backLabel(on: .wiki), "Back")
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertTrue(nav.wikiPath.isEmpty)
        XCTAssertFalse(wikiSearchClosed)
        XCTAssertTrue(nav.pop(on: .wiki))
        XCTAssertTrue(wikiSearchClosed)
    }

    @MainActor
    func testWikiTreeExpansionStatePersistsInCoordinatorAndSyncsFlag() {
        let nav = DuoNavigationCoordinator()
        let entries = [
            WikiTreeEntry(path: "/root.md", title: "Root", summary: ""),
            WikiTreeEntry(path: "/domains/design.md", title: "Design", summary: ""),
            WikiTreeEntry(path: "/domains/design/anti-slop.md", title: "Anti Slop", summary: ""),
            WikiTreeEntry(path: "/projects/pitchfork.md", title: "Pitchfork", summary: ""),
            WikiTreeEntry(path: "/skills/swarm.md", title: "Swarm", summary: ""),
        ]
        let allFolders = DuoNavigationCoordinator.wikiFolderNames(from: entries)
        XCTAssertEqual(allFolders, Set(["/domains", "/domains/design", "/projects", "/skills"]))
        XCTAssertFalse(nav.wikiAllExpanded)

        // Expanding via rail toggles all top-level and nested folders open.
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertTrue(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, allFolders)

        // Simulate user manually collapsing one nested folder while viewing Wiki.
        nav.toggleWikiFolder("/domains/design", allFolders: allFolders)
        XCTAssertFalse(nav.wikiAllExpanded)

        // Manually re-expanding it brings the rail flag back in sync cleanly.
        nav.toggleWikiFolder("/domains/design", allFolders: allFolders)
        XCTAssertTrue(nav.wikiAllExpanded)

        // Toggling via rail folds all back to ["root"].
        nav.toggleWikiTreeExpanded(allFolders: allFolders)
        XCTAssertFalse(nav.wikiAllExpanded)
        XCTAssertEqual(nav.wikiExpandedFolders, Set(["root"]))
    }

    @MainActor
    func testLibraryCreationGuardSuppressesDuplicateRapidTaps() {
        let nav = DuoNavigationCoordinator()
        var creations = 0

        func simulateCreateTap() {
            guard nav.beginLibraryCreation() else { return }
            creations += 1
        }

        simulateCreateTap()
        simulateCreateTap()
        simulateCreateTap()
        XCTAssertTrue(nav.isCreatingLibraryItem)
        XCTAssertEqual(creations, 1, "Rapid taps while in-flight must only trigger one creation")

        nav.endLibraryCreation()
        XCTAssertFalse(nav.isCreatingLibraryItem)
        simulateCreateTap()
        XCTAssertEqual(creations, 2, "After creation finishes, next tap must proceed")
    }
    #endif

    // MARK: - 1-Line Seams Grouping & Pairing

    func testMainSeamBuilderCollapsesUnrelatedRunsAndPreservesPairedQA() {
        let topics = [
            Topic(id: "pf", title: "Pitchfork"),
            Topic(id: "ll", title: "Local LLM"),
            Topic(id: "js", title: "Job search"),
        ]
        let topicsById = Dictionary(topics.map { ($0.id, $0) }, uniquingKeysWith: { _, l in l })

        let items = [
            TimelineItem(key: "e-1", seq: 1, entryId: "e1", kind: .user, text: "Fix paste jump", at: "2026-12-30T08:00:00Z", timeLabel: "08:00", provider: nil, model: nil, toolCalls: [], traceRef: nil, attachmentBlobs: [], threadId: nil, threadTitle: nil, threadGoal: nil, approvalId: nil, approvalStatus: nil, wikiPaths: [], replyToEntryId: nil, replyToSeq: nil, replyPreview: nil, topicId: "pf", topicTitle: "Pitchfork", showTopicPill: true, tag: nil),
            TimelineItem(key: "e-2", seq: 2, entryId: "e2", kind: .assistant, text: "Fixed it.", at: "2026-12-30T08:01:00Z", timeLabel: "08:01", provider: nil, model: nil, toolCalls: [], traceRef: nil, attachmentBlobs: [], threadId: nil, threadTitle: nil, threadGoal: nil, approvalId: nil, approvalStatus: nil, wikiPaths: [], replyToEntryId: "e1", replyToSeq: 1, replyPreview: nil, topicId: nil, topicTitle: nil, showTopicPill: false, tag: nil),
            TimelineItem(key: "e-3", seq: 3, entryId: "e3", kind: .assistant, text: "Dual-card sweep started.", at: "2026-12-30T08:02:00Z", timeLabel: "08:02", provider: nil, model: nil, toolCalls: [], traceRef: nil, attachmentBlobs: [], threadId: nil, threadTitle: nil, threadGoal: nil, approvalId: nil, approvalStatus: nil, wikiPaths: [], replyToEntryId: nil, replyToSeq: nil, replyPreview: nil, topicId: "ll", topicTitle: "Local LLM", showTopicPill: true, tag: nil),
            TimelineItem(key: "e-4", seq: 4, entryId: "e4", kind: .assistant, text: "Northstar scored.", at: "2026-12-30T08:03:00Z", timeLabel: "08:03", provider: nil, model: nil, toolCalls: [], traceRef: nil, attachmentBlobs: [], threadId: nil, threadTitle: nil, threadGoal: nil, approvalId: nil, approvalStatus: nil, wikiPaths: [], replyToEntryId: nil, replyToSeq: nil, replyPreview: nil, topicId: "js", topicTitle: "Job search", showTopicPill: true, tag: nil),
            TimelineItem(key: "e-5", seq: 5, entryId: "e5", kind: .assistant, text: "Signing awaits reply.", at: "2026-12-30T08:04:00Z", timeLabel: "08:04", provider: nil, model: nil, toolCalls: [], traceRef: nil, attachmentBlobs: [], threadId: nil, threadTitle: nil, threadGoal: nil, approvalId: nil, approvalStatus: nil, wikiPaths: [], replyToEntryId: nil, replyToSeq: nil, replyPreview: nil, topicId: "pf", topicTitle: "Pitchfork", showTopicPill: true, tag: nil),
        ]

        let unfiltered = MainSeamBuilder.build(items: items, topicIds: [], topicsById: topicsById)
        XCTAssertEqual(unfiltered.count, 5)
        XCTAssertTrue(unfiltered.allSatisfy { if case .item = $0 { return true }; return false })

        let filtered = MainSeamBuilder.build(items: items, topicIds: ["pf"], topicsById: topicsById)
        XCTAssertEqual(filtered.count, 4)

        guard case .item(let first) = filtered[0],
              case .item(let second) = filtered[1],
              case .seam(let seam) = filtered[2],
              case .item(let last) = filtered[3] else {
            return XCTFail("Expected [item, item, seam, item], got \(filtered)")
        }
        XCTAssertEqual(first.entryId, "e1")
        XCTAssertEqual(second.entryId, "e2")
        XCTAssertEqual(seam.count, 2)
        XCTAssertEqual(seam.topicNames, ["Local LLM", "Job search"])
        XCTAssertEqual(last.entryId, "e5")
    }

    @MainActor
    func testDuoNavRetapClosesWorkersDrawerAndLibraryPushWorks() {
        let nav = DuoNavigationCoordinator()
        nav.showWorkersInMain = true
        let initialToken = nav.mainScrollToBottomToken

        let proceed1 = nav.handleTabTap(current: .main, tapped: .main)
        XCTAssertFalse(proceed1)
        XCTAssertFalse(nav.showWorkersInMain)
        XCTAssertEqual(nav.mainScrollToBottomToken, initialToken)

        let proceed2 = nav.handleTabTap(current: .main, tapped: .main)
        XCTAssertFalse(proceed2)
        XCTAssertEqual(nav.mainScrollToBottomToken, initialToken + 1)

        nav.pushLibrary(.settings, on: .main)
        XCTAssertTrue(nav.canGoBack(on: .main))
        XCTAssertTrue(nav.pop(on: .main))
        XCTAssertFalse(nav.canGoBack(on: .main))
    }

    func testMainSeamSingularLabel() {
        let one = TimelineItem(key: "e-3", seq: 3, entryId: "e3", kind: .assistant, text: "Run ok", at: "2026-12-30T08:02:00Z", timeLabel: "08:02", provider: nil, model: nil, toolCalls: [], traceRef: nil, attachmentBlobs: [], threadId: nil, threadTitle: nil, threadGoal: nil, approvalId: nil, approvalStatus: nil, wikiPaths: [], replyToEntryId: nil, replyToSeq: nil, replyPreview: nil, topicId: "ll", topicTitle: "Local LLM", showTopicPill: true, tag: nil)
        let seam = MainTimelineSeam(id: "s1", items: [one], topicNames: ["Local LLM"])
        XCTAssertEqual(seam.fullLabel, "1 other turn · Local LLM")
        XCTAssertEqual(seam.compactLabel, "1 other · Local LLM")
    }

    func testComposerScopedPlaceholder() {
        XCTAssertEqual(ComposerTopicChip.scopedPlaceholder(for: nil), "Message Main…")
        let topic = Topic(id: "t1", title: "Pitchfork")
        XCTAssertEqual(ComposerTopicChip.scopedPlaceholder(for: topic), "Message Main · Pitchfork")
    }

    func testTopicSnakeCaseAndLegacyDefaultDecoding() throws {
        let topicJSON = """
        {
          "id": "top_1",
          "title": "Pitchfork",
          "status": "active",
          "summary": "Core app",
          "ownership_mode": "delegated",
          "delegation_state": "moving",
          "standing_bar": "All tests green",
          "check_interval_minutes": 180,
          "last_reconciled_at": "2026-12-30T12:00:00.000Z"
        }
        """.data(using: .utf8)!
        let topic = try JSONDecoder().decode(Topic.self, from: topicJSON)
        XCTAssertEqual(topic.effectiveOwnershipMode, .delegated)
        XCTAssertEqual(topic.effectiveDelegationState, .moving)
        XCTAssertEqual(topic.standingBar, "All tests green")
        XCTAssertEqual(topic.checkIntervalMinutes, 180)
        XCTAssertEqual(topic.lastReconciledAt, "2026-12-30T12:00:00.000Z")

        let legacyTopic = try JSONDecoder().decode(Topic.self, from: #"{"id":"t0","title":"Legacy"}"#.data(using: .utf8)!)
        XCTAssertEqual(legacyTopic.effectiveOwnershipMode, .pairing)
        XCTAssertEqual(legacyTopic.effectiveDelegationState, .moving)
    }

    #if canImport(UIKit)
    @MainActor
    func testFoldedDuoKeyboardOpenStaysBelowHardwareCluster() async throws {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first(where: { $0.screen.bounds.size == ShellPosture.foldedScreen }) ?? scenes.first
        let fullSize = ShellPosture.foldedScreen
        let kbHeight: CGFloat = 290
        let kbTopY = fullSize.height - kbHeight
        let renderDir = ProcessInfo.processInfo.environment["DUO_RENDER_DIR"]

        func runCase(name: String, tab: RootTab, dark: Bool, shrinkContainer: Bool) async throws {
            let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(origin: .zero, size: fullSize))
            window.frame = CGRect(origin: .zero, size: fullSize)
            window.overrideUserInterfaceStyle = dark ? .dark : .light
            let layout = DuoLiveRailLayout.resolve(windowSize: fullSize, trailingSafeInset: 84)
            let palette: PitchforkPalette = dark ? .dark : .light
            let actionContext: DuoRailActionContext = {
                switch tab {
                case .main:
                    return .main(DuoRailMainActions(
                        isProjectFiltered: false,
                        hasProjectAlert: true,
                        viewMode: .chat,
                        isSearchOpen: false,
                        onOpenProjects: {},
                        onSelectViewMode: { _ in },
                        onToggleSearch: {},
                        onOpenSettings: {},
                        onOpenConnection: {},
                        onOpenModelPicker: {},
                        onClearProjectFilter: {}
                    ))
                case .library:
                    return .library(DuoRailLibraryActions(
                        kindFilter: .all,
                        projectFilter: "all",
                        projects: [],
                        viewMode: .list,
                        isSearchOpen: false,
                        isCreating: false,
                        onSelectKind: { _ in },
                        onSelectProject: { _ in },
                        onToggleSearch: {},
                        onCreatePage: {},
                        onCreateDesign: {},
                        onToggleViewMode: {},
                        onOpenSettings: {},
                        onOpenConnection: {}
                    ))
                case .wiki:
                    return .wiki(DuoRailWikiActions(
                        isAllExpanded: false,
                        isSearchOpen: false,
                        isAuditing: false,
                        hasPendingCull: true,
                        onToggleTree: {},
                        onToggleSearch: {},
                        onTriggerCull: {}
                    ))
                }
            }()

            let store = PitchforkStore()
            store.activateDemoMode()
            store.settings.themeMode = dark ? .studioDark : .studioLight
            store.selectedTab = tab
            store.mainViewMode = .chat

            // Simulate the exact live-hardware layout: content sits above the keyboard while
            // DuoLiveTopicRailView stays pinned at full window coordinates with keyboardInset.
            let contentAndRail = ZStack(alignment: .topLeading) {
                Group {
                    switch tab {
                    case .main: MainChatView()
                    case .library: LibraryView()
                    case .wiki: WikiView()
                    }
                }
                .padding(.trailing, layout.contentTrailingInset)
                .padding(.bottom, shrinkContainer ? 0 : kbHeight)
                .environment(\.shellPosture, .folded)
                .environment(\.foldedContentTrailingInset, layout.innerContentTrailingPadding(trailingSafeInset: 84))
                .environment(\.foldedContentTopClearance, DuoLiveRailLayout.foldedContentTopClearance(safeAreaTop: 0))
                .environment(DuoNavigationCoordinator())

                DuoLiveTopicRailView(
                    activeTab: tab == .library ? .library : (tab == .wiki ? .wiki : .main),
                    hasNeedsReply: true,
                    showBackButton: false,
                    backLabel: "Back",
                    layout: layout,
                    windowSize: fullSize,
                    keyboardInset: kbHeight,
                    actionContext: actionContext,
                    onSelectTab: { _ in },
                    onBack: {}
                )
                .ignoresSafeArea(.all)
            }
            .frame(maxWidth: .infinity, maxHeight: shrinkContainer ? kbTopY : .infinity, alignment: .topLeading)

            let root = ZStack(alignment: .topLeading) {
                contentAndRail

                // Subtle translucent keyboard band marker only when saving visual QA renders.
                if renderDir != nil {
                    ZStack {
                        Color(white: dark ? 0.14 : 0.85)
                        Text("Software keyboard (290 pt)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(dark ? Color.white.opacity(0.6) : Color.black.opacity(0.55))
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: kbHeight)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                    .ignoresSafeArea(.all)
                    .allowsHitTesting(false)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(palette.bg.ignoresSafeArea())
            .environment(store)
            .environment(\.palette, palette)

            window.rootViewController = UIHostingController(rootView: root)
            window.makeKeyAndVisible()
            defer {
                window.isHidden = true
                window.rootViewController = nil
            }

            for _ in 0..<20 {
                try await Task.sleep(for: .milliseconds(30))
                window.layoutIfNeeded()
            }

            var frames: [String: CGRect] = [:]
            func walk(_ v: UIView) {
                if let id = v.accessibilityIdentifier, !id.isEmpty {
                    frames[id] = v.convert(v.bounds, to: window)
                }
                for s in v.subviews { walk(s) }
            }
            walk(window)

            let actionFrame = try XCTUnwrap(frames["duo-action-pill"], "\(name) must mount action pill")
            print("DUO_KB_FRAMES[\(name)] action=\(actionFrame) kbTopY=\(kbTopY)")
            XCTAssertGreaterThanOrEqual(actionFrame.minY, 170, "\(name) action pill minY must stay >= 170pt (below clock/battery cluster)")
            XCTAssertLessThanOrEqual(actionFrame.maxY, kbTopY - DuoLiveRailLayout.defaultKeyboardClearance + 1, "\(name) action pill must clear keyboard top edge")

            if let renderDir, !renderDir.isEmpty {
                let dirURL = URL(fileURLWithPath: renderDir)
                try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
                let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
                let img = renderer.image { _ in
                    window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
                }
                let data = try XCTUnwrap(img.pngData())
                try data.write(to: dirURL.appendingPathComponent("\(name).png"))
            }
        }

        try await runCase(name: "main-chat-kb-dark", tab: .main, dark: true, shrinkContainer: false)
        try await runCase(name: "main-chat-kb-light", tab: .main, dark: false, shrinkContainer: false)
        try await runCase(name: "main-chat-kb-shrunk-dark", tab: .main, dark: true, shrinkContainer: true)
        try await runCase(name: "library-kb-dark", tab: .library, dark: true, shrinkContainer: false)
    }

    @MainActor
    func testUnfoldedTwoPaneFiveConceptRenderIfRequested() async throws {
        guard let renderPath = ProcessInfo.processInfo.environment["DUO_UNFOLDED_RENDER_PATH"],
              !renderPath.isEmpty else {
            return
        }
        let isLight = ProcessInfo.processInfo.environment["DUO_THEME"] == "light"
        let store = PitchforkStore()
        store.activateDemoMode()
        store.settings.themeMode = isLight ? .studioLight : .studioDark
        store.workbenchOnLeft = true
        store.workbenchTab = .projects
        store.workbenchOpen = true
        store.selectSingleTopic(DemoFixtures.topicMobile.id)

        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window: UIWindow = scenes.first.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 1024, height: 720))
        window.frame = CGRect(x: 0, y: 0, width: 1024, height: 720)
        window.overrideUserInterfaceStyle = isLight ? .light : .dark
        let root = RootView()
            .environment(store)
            .environment(\.palette, isLight ? .light : .dark)
            .environment(\.shellPosture, .book)
            .frame(width: 1024, height: 720)
        window.rootViewController = UIHostingController(rootView: root)
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }

        for _ in 0..<20 {
            try await Task.sleep(for: .milliseconds(35))
            window.layoutIfNeeded()
        }

        let renderer = UIGraphicsImageRenderer(bounds: window.bounds)
        let img = renderer.image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let data = try XCTUnwrap(img.pngData())
        try data.write(to: URL(fileURLWithPath: renderPath))
    }
    #endif
}
