import SwiftUI
import XCTest
#if canImport(UIKit)
import UIKit
#endif
@testable import PitchforkMobile

final class FoldedDuoWidthContainmentTests: XCTestCase {
    func testComposerLayoutMetricsMatchFoldedAndUnfoldedMargins() {
        // Real folded iPhone Duo hardware (466x678, safeAreaInsets.trailing = 84)
        let hardwareLayout = DuoLiveRailLayout.resolve(
            windowSize: ShellPosture.foldedScreen,
            trailingSafeInset: 84
        )
        let hardwareTrailing = hardwareLayout.innerContentTrailingPadding(trailingSafeInset: 84)
        XCTAssertEqual(hardwareTrailing, 4, accuracy: 0.5)
        let foldedHardware = ComposerLayoutMetrics.horizontalMargins(
            posture: .folded,
            foldedTrailingInset: hardwareTrailing
        )
        XCTAssertEqual(foldedHardware.leading, 12, accuracy: 0.5)
        XCTAssertEqual(foldedHardware.trailing, 4, accuracy: 0.5)

        // Folded fallback when OS reports zero trailing safe inset
        let simLayout = DuoLiveRailLayout.resolve(
            windowSize: ShellPosture.foldedScreen,
            trailingSafeInset: 0
        )
        let simTrailing = simLayout.innerContentTrailingPadding(trailingSafeInset: 0)
        XCTAssertEqual(simTrailing, 12, accuracy: 0.5)
        let foldedSim = ComposerLayoutMetrics.horizontalMargins(
            posture: .folded,
            foldedTrailingInset: simTrailing
        )
        XCTAssertEqual(foldedSim.leading, 12, accuracy: 0.5)
        XCTAssertEqual(foldedSim.trailing, 12, accuracy: 0.5)

        // Zero foldedTrailingInset fallback on folded posture stays tight beside rail
        let foldedZero = ComposerLayoutMetrics.horizontalMargins(
            posture: .folded,
            foldedTrailingInset: 0
        )
        XCTAssertEqual(foldedZero.leading, 12, accuracy: 0.5)
        XCTAssertEqual(foldedZero.trailing, 2, accuracy: 0.5)

        // Vertical posture (largeType) uses wider symmetric margins
        let vertical = ComposerLayoutMetrics.horizontalMargins(
            posture: .vertical,
            foldedTrailingInset: 0
        )
        XCTAssertEqual(vertical.leading, 16, accuracy: 0.5)
        XCTAssertEqual(vertical.trailing, 16, accuracy: 0.5)

        // Unfolded book posture uses standard symmetric margins
        let book = ComposerLayoutMetrics.horizontalMargins(
            posture: .book,
            foldedTrailingInset: 0
        )
        XCTAssertEqual(book.leading, 12, accuracy: 0.5)
        XCTAssertEqual(book.trailing, 12, accuracy: 0.5)
    }

    func testAttachmentGridTilesStayWithinFoldedSafeWidth() {
        // 382pt safe area - 12pt leading - 4pt trailing = 366pt usable content column
        let usableWidth: CGFloat = 366
        let twoUp = AttachmentBubbleRules.gridTileSize(itemCount: 2, largeLayout: false)
        let threeUp = AttachmentBubbleRules.gridTileSize(itemCount: 3, largeLayout: false)
        XCTAssertLessThanOrEqual(twoUp.width * 2 + 8, usableWidth)
        XCTAssertLessThanOrEqual(threeUp.width * 3 + 16, usableWidth)

        let singleMax = AttachmentBubbleRules.maxSingleImageSize(largeLayout: false)
        XCTAssertLessThanOrEqual(singleMax.width, usableWidth)
    }

    #if canImport(UIKit) && os(iOS)
    private func makeSolidImage(width: CGFloat, height: CGFloat, color: UIColor) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { ctx in
            color.setFill()
            ctx.fill(CGRect(origin: .zero, size: CGSize(width: width, height: height)))
        }
    }

    @MainActor
    private func findScrollViews(in view: UIView) -> [UIScrollView] {
        var result: [UIScrollView] = []
        if let sv = view as? UIScrollView { result.append(sv) }
        for sub in view.subviews {
            result.append(contentsOf: findScrollViews(in: sub))
        }
        return result
    }

    @MainActor
    private func findFramesByIdentifier(in view: UIView, root: UIView) -> [String: CGRect] {
        var out: [String: CGRect] = [:]
        if let id = view.accessibilityIdentifier, !id.isEmpty {
            out[id] = view.convert(view.bounds, to: root)
        }
        for sub in view.subviews {
            out.merge(findFramesByIdentifier(in: sub, root: root)) { current, _ in current }
        }
        return out
    }

    @MainActor
    private func assertContainedInScrollWindow(
        label: String,
        cardView: some View,
        columnWidth: CGFloat = 366,
        windowWidth: CGFloat = 382,
        cardIdentifier: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        // 1. Direct card width measurement (no outer fixed frame masking overflow or collapse).
        let directHost = UIHostingController(rootView: cardView)
        directHost.view.frame = CGRect(x: 0, y: 0, width: columnWidth, height: 800)
        directHost.view.layoutIfNeeded()
        let directFitted = directHost.sizeThatFits(in: CGSize(width: columnWidth, height: UIView.layoutFittingExpandedSize.height))
        XCTAssertLessThanOrEqual(
            directFitted.width,
            columnWidth + 0.5,
            "\(label) blew out folded Duo column width: \(directFitted.width)pt > \(columnWidth)pt",
            file: file,
            line: line
        )
        XCTAssertGreaterThanOrEqual(
            directFitted.width,
            columnWidth - 1.0,
            "\(label) collapsed below expected folded Duo column width: \(directFitted.width)pt < \(columnWidth - 1.0)pt",
            file: file,
            line: line
        )

        // 2. Real UIWindow + ScrollView layout measuring actual UIScrollView.contentSize.width
        //    and the measured SwiftUI card frame in global coordinates (never merely the outer frame).
        var measuredCardFrame: CGRect?
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: windowWidth, height: 678))
        let wrapped = VStack(alignment: .leading, spacing: 0) {
            GeometryReader { geo in
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        cardView
                            .onGeometryChange(for: CGRect.self) { proxy in
                                proxy.frame(in: .global)
                            } action: { _, nextFrame in
                                measuredCardFrame = nextFrame
                            }
                    }
                    .padding(.leading, 12)
                    .padding(.trailing, 4)
                    .frame(width: geo.size.width > 0 ? geo.size.width : nil, alignment: .leading)
                }
                .frame(width: geo.size.width, height: geo.size.height)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        let host = UIHostingController(rootView: wrapped)
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.frame = window.bounds
        host.view.setNeedsLayout()
        host.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        host.view.layoutIfNeeded()

        let scrollViews = findScrollViews(in: host.view)
        XCTAssertFalse(scrollViews.isEmpty, "\(label) expected a mounted UIScrollView", file: file, line: line)
        for sv in scrollViews {
            XCTAssertLessThanOrEqual(
                sv.contentSize.width,
                windowWidth + 0.5,
                "\(label) expanded UIScrollView.contentSize.width: \(sv.contentSize.width)pt > \(windowWidth)pt",
                file: file,
                line: line
            )
            XCTAssertLessThanOrEqual(
                sv.frame.width,
                windowWidth + 0.5,
                "\(label) expanded UIScrollView.frame.width: \(sv.frame.width)pt > \(windowWidth)pt",
                file: file,
                line: line
            )
        }

        let frames = findFramesByIdentifier(in: host.view, root: window)
        let cardFrame = measuredCardFrame ?? frames[cardIdentifier]
        guard let resolvedFrame = cardFrame else {
            XCTFail("\(label) failed to measure card frame for \(cardIdentifier)", file: file, line: line)
            window.isHidden = true
            window.rootViewController = nil
            return
        }
        XCTAssertGreaterThanOrEqual(resolvedFrame.minX, 11.0, "\(label) clipped left: \(resolvedFrame)", file: file, line: line)
        XCTAssertLessThanOrEqual(resolvedFrame.maxX, windowWidth - 3.0, "\(label) overflowed right: \(resolvedFrame)", file: file, line: line)
        XCTAssertGreaterThanOrEqual(resolvedFrame.width, columnWidth - 1.0, "\(label) card frame collapsed: \(resolvedFrame)", file: file, line: line)

        window.isHidden = true
        window.rootViewController = nil
    }

    @MainActor
    func testTwoUpVisualProofGalleryNeverExceedsFoldedColumnWidth() {
        let store = PitchforkStore()
        let columnWidth: CGFloat = 366 // 466 - 84 safeRight - 12 leading - 4 trailing
        let hashA = "sha256:" + String(repeating: "9", count: 63) + "1"
        let hashB = "sha256:" + String(repeating: "9", count: 63) + "2"
        let hashWideA = "sha256:" + String(repeating: "9", count: 63) + "3"
        let hashWideB = "sha256:" + String(repeating: "9", count: 63) + "4"
        let hashTall = "sha256:" + String(repeating: "9", count: 63) + "5"

        let pairs: [(String, String, UIImage, String, UIImage)] = [
            ("16:10 desktop pair", hashA, makeSolidImage(width: 1440, height: 900, color: .systemBlue), hashB, makeSolidImage(width: 1440, height: 900, color: .systemGreen)),
            ("21:9 ultrawide pair", hashWideA, makeSolidImage(width: 1260, height: 540, color: .systemOrange), hashWideB, makeSolidImage(width: 1260, height: 540, color: .systemPurple)),
            ("mixed 21:9 + 9:16 pair", hashWideA, makeSolidImage(width: 1260, height: 540, color: .systemRed), hashTall, makeSolidImage(width: 540, height: 960, color: .systemTeal)),
        ]

        let cache = AttachmentImageCache.shared
        for (label, h1, img1, h2, img2) in pairs {
            guard let d1 = img1.pngData(), let d2 = img2.pngData() else {
                XCTFail("Failed to encode test PNG for \(label)")
                continue
            }
            XCTAssertNotNil(cache.decodeAndCache(data: d1, forKey: h1))
            XCTAssertNotNil(cache.decodeAndCache(data: d2, forKey: h2))
            store.blobCache[h1] = d1
            store.blobCache[h2] = d2

            guard let directive = VisualDirective.parseLine(
                #"::visual{blobs="\#(h1)|\#(h2)" labels="Before|After" title="\#(label)"}"#
            ) else {
                XCTFail("Failed to parse 2-up directive for \(label)")
                continue
            }

            let rootView = VisualProofCardView(directive: directive)
                .environment(store)
                .environment(\.palette, .dark)
                .environment(\.shellPosture, .folded)

            // Verify real UIWindow + UIScrollView contentSize.width and direct card sizing
            assertContainedInScrollWindow(
                label: label,
                cardView: rootView,
                columnWidth: columnWidth,
                cardIdentifier: "visual-proof-card-gallery"
            )

            // Verify plain ScrollView WITHOUT GeometryReader also stays bounded
            let plainWindow = UIWindow(frame: CGRect(x: 0, y: 0, width: 382, height: 678))
            let plainHost = UIHostingController(
                rootView: ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        rootView
                    }
                    .padding(.leading, 12)
                    .padding(.trailing, 4)
                }
            )
            plainWindow.rootViewController = plainHost
            plainWindow.makeKeyAndVisible()
            plainHost.view.frame = plainWindow.bounds
            plainHost.view.layoutIfNeeded()
            let plainScrollViews = findScrollViews(in: plainHost.view)
            XCTAssertFalse(plainScrollViews.isEmpty, "\(label) expected a mounted plain UIScrollView")
            for sv in plainScrollViews {
                XCTAssertLessThanOrEqual(
                    sv.contentSize.width,
                    382.5,
                    "\(label) widened plain UIScrollView.contentSize.width: \(sv.contentSize.width)pt > 382pt"
                )
            }
            plainWindow.isHidden = true
            plainWindow.rootViewController = nil
        }
    }

    @MainActor
    func testVisualProofHeaderLongLabelsAndAccessibilitySizesStayContained() {
        let store = PitchforkStore()
        let hashSingle = "sha256:" + String(repeating: "8", count: 63) + "1"
        let hashBefore = "sha256:" + String(repeating: "8", count: 63) + "2"
        let hashAfter = "sha256:" + String(repeating: "8", count: 63) + "3"

        let img = makeSolidImage(width: 1440, height: 900, color: .systemIndigo)
        guard let png = img.pngData() else {
            XCTFail("Failed to encode test PNG")
            return
        }
        let cache = AttachmentImageCache.shared
        for h in [hashSingle, hashBefore, hashAfter] {
            XCTAssertNotNil(cache.decodeAndCache(data: png, forKey: h))
            store.blobCache[h] = png
        }

        let cases: [(String, String, String, DynamicTypeSize)] = [
            (
                "single 48-char label (.large)",
                #"::visual{blob="\#(hashSingle)" label="Very long forty-eight character desktop caption!" title="Single long title"}"#,
                "visual-proof-card-single",
                .large
            ),
            (
                "single 48-char label (AX3)",
                #"::visual{blob="\#(hashSingle)" label="Very long forty-eight character desktop caption!" title="Single long title"}"#,
                "visual-proof-card-single",
                .accessibility3
            ),
            (
                "compare long labels (.large)",
                #"::visual{before="\#(hashBefore)" after="\#(hashAfter)" beforeLabel="Old Header Layout Long" afterLabel="New Header Layout Long" title="Compare long title"}"#,
                "visual-proof-card-compare",
                .large
            ),
            (
                "compare long labels (AX3)",
                #"::visual{before="\#(hashBefore)" after="\#(hashAfter)" beforeLabel="Old Header Layout Long" afterLabel="New Header Layout Long" title="Compare long title"}"#,
                "visual-proof-card-compare",
                .accessibility3
            ),
            (
                "2-up gallery (AX3)",
                #"::visual{blobs="\#(hashBefore)|\#(hashAfter)" labels="Before|After" title="2-up desktop gallery"}"#,
                "visual-proof-card-gallery",
                .accessibility3
            ),
        ]

        for (label, line, identifier, dtSize) in cases {
            guard let directive = VisualDirective.parseLine(line) else {
                XCTFail("Failed to parse directive for \(label)")
                continue
            }
            let card = VisualProofCardView(directive: directive)
                .environment(store)
                .environment(\.palette, .dark)
                .environment(\.shellPosture, .folded)
                .environment(\.dynamicTypeSize, dtSize)

            assertContainedInScrollWindow(
                label: label,
                cardView: card,
                columnWidth: 366,
                cardIdentifier: identifier
            )

            if let renderDir = ProcessInfo.processInfo.environment["DUO_HEADER_RENDER_DIR"],
               !renderDir.isEmpty,
               (label.contains("AX3") || label.contains("48-char label (.large)") || label.contains("compare long labels (.large)")) {
                let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
                let win = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 382, height: 360))
                win.frame = CGRect(x: 0, y: 0, width: 382, height: 360)
                let snapHost = UIHostingController(
                    rootView: VStack(alignment: .leading) {
                        card
                        Spacer(minLength: 0)
                    }
                    .padding(.leading, 12)
                    .padding(.trailing, 4)
                    .padding(.top, 12)
                    .frame(width: 382, height: 360, alignment: .topLeading)
                    .background(Color(red: 0.067, green: 0.071, blue: 0.078))
                )
                win.rootViewController = snapHost
                win.makeKeyAndVisible()
                snapHost.view.frame = win.bounds
                snapHost.view.layoutIfNeeded()
                RunLoop.main.run(until: Date().addingTimeInterval(0.15))
                snapHost.view.layoutIfNeeded()
                let safeName = label
                    .lowercased()
                    .replacingOccurrences(of: " ", with: "-")
                    .replacingOccurrences(of: "(", with: "")
                    .replacingOccurrences(of: ")", with: "")
                    .replacingOccurrences(of: ".", with: "")
                let renderer = UIGraphicsImageRenderer(bounds: win.bounds)
                let png = renderer.image { _ in
                    win.drawHierarchy(in: win.bounds, afterScreenUpdates: true)
                }.pngData()
                if let png {
                    let url = URL(fileURLWithPath: renderDir).appendingPathComponent("\(safeName).png")
                    try? FileManager.default.createDirectory(atPath: renderDir, withIntermediateDirectories: true)
                    try? png.write(to: url)
                }
                win.isHidden = true
                win.rootViewController = nil
            }
        }
    }

    @MainActor
    func testSmartQueueTrayMatchesFoldedTrailingInset() {
        let store = PitchforkStore()
        store.queuedMain = [
            QueuedMessageItem(
                id: "q_test_1",
                text: "Verify folded trailing edge stays clear of right rail.",
                createdAt: "2026-12-31T14:12:00.000Z"
            )
        ]

        let root = SmartQueueTray()
            .environment(store)
            .environment(\.palette, .dark)
            .environment(\.shellPosture, .folded)
            .environment(\.foldedContentTrailingInset, 4)

        let host = UIHostingController(rootView: root)
        let width: CGFloat = 382
        let fitted = host.sizeThatFits(in: CGSize(width: width, height: 400))
        XCTAssertLessThanOrEqual(fitted.width, width + 0.5)
        XCTAssertGreaterThan(fitted.height, 40)
    }
    #endif
}
