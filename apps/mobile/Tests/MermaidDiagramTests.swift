import XCTest
@testable import PitchforkMobile

final class MermaidDiagramTests: XCTestCase {
    @MainActor
    func testMermaidFenceDetectionClosedAndUnclosed() {
        let md = """
        Intro text.

        ```mermaid
        flowchart LR
          A --> B
        ```

        Trailing text.
        """
        let blocks = MarkdownRenderCache.shared.blocks(for: md, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(blocks.count, 3)
        guard case .mermaid(let source) = blocks[1].kind else {
            return XCTFail("Expected .mermaid for closed mermaid fence, got \(blocks[1].kind)")
        }
        XCTAssertTrue(source.contains("flowchart LR"))
        XCTAssertTrue(source.contains("A --> B"))

        // Unclosed streaming mermaid fence stays raw .code rather than crashing or flashing syntax error.
        let streaming = "Streaming:\n\n```mermaid\nflowchart LR\n  A -->"
        let streamBlocks = MarkdownRenderCache.shared.blocks(for: streaming, fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(streamBlocks.count, 2)
        guard case .code(let lang, _, _) = streamBlocks[1].kind else {
            return XCTFail("Expected .code fallback for unclosed mermaid fence, got \(streamBlocks[1].kind)")
        }
        XCTAssertEqual(lang.lowercased(), "mermaid")
    }

    func testPlainTextStripperReplacesMermaidFence() {
        let md = """
        Before

        ```mermaid
        flowchart LR
          A --> B
        ```

        After
        """
        XCTAssertEqual(PitchforkMarkdownPlainText.strip(md), "Before [Diagram] After")
    }

    func testSandboxEnforcesZeroNetworkCSPAndBase64Isolation() {
        let hostile = "flowchart LR\n  A[\"</script><img src=x onerror=alert(1)>\"] --> B"
        let html = MermaidSandbox.buildRenderHTML(source: hostile, isDark: true, renderID: "t1")

        XCTAssertTrue(html.contains("Content-Security-Policy"))
        XCTAssertTrue(html.contains("default-src 'none'"))
        XCTAssertTrue(html.contains("connect-src 'none'"))
        XCTAssertTrue(html.contains("frame-src 'none'"))
        XCTAssertTrue(html.contains("base-uri 'none'"))
        XCTAssertFalse(html.contains("</script><img"))
        XCTAssertFalse(html.contains("https://"))
        XCTAssertFalse(html.contains("http://"))
        XCTAssertTrue(html.contains(MermaidSandbox.base64UTF8(hostile)))
        XCTAssertTrue(html.contains("securityLevel: \"strict\""))
        XCTAssertTrue(html.contains("htmlLabels: false"))
        XCTAssertTrue(html.contains("flowchart: { htmlLabels: false }"))
        XCTAssertTrue(html.contains("foreignobject"))
        XCTAssertTrue(html.contains("var RENDER_ID = \"t1\";"))
        XCTAssertTrue(html.contains("var IS_DARK = true;"))
    }

    func testLightboxHTMLStripsScriptsForeignObjectEventsAndDangerousURIs() {
        let rawSVG = """
        <svg viewBox="0 0 100 50" onload="alert(1)">
          <script>alert(1)</script>
          <script/>
          <iframe src="https://evil.example"></iframe>
          <a xlink:href="javascript:alert(2)"><rect width="100" height="50" onclick="alert(3)"/></a>
          <foreignObject width="50" height="20"><div onmouseover="alert(4)">Unsafe</div></foreignObject>
          <foreignObject width="10" height="10"/>
          <text x="10" y="20">Safe Label</text>
        </svg>
        """
        let sanitized = MermaidSandbox.sanitizeSVG(rawSVG)
        XCTAssertNotNil(sanitized)
        let lower = sanitized?.lowercased() ?? ""
        XCTAssertFalse(lower.contains("<script"))
        XCTAssertFalse(lower.contains("<iframe"))
        XCTAssertFalse(lower.contains("<foreignobject"))
        XCTAssertFalse(lower.contains("unsafe"))
        XCTAssertFalse(lower.contains("onload="))
        XCTAssertFalse(lower.contains("onclick="))
        XCTAssertFalse(lower.contains("onmouseover="))
        XCTAssertFalse(lower.contains("javascript:"))
        XCTAssertTrue(lower.contains("<rect"))
        XCTAssertTrue(lower.contains("safe label"))

        XCTAssertNil(MermaidSandbox.sanitizeSVG("not an svg at all"))

        let html = MermaidSandbox.buildLightboxHTML(svg: rawSVG, isDark: false)
        XCTAssertTrue(html.contains("default-src 'none'"))
        XCTAssertTrue(html.contains("connect-src 'none'"))
        XCTAssertTrue(html.contains("foreignobject"))
        XCTAssertFalse(html.contains("https://"))
    }

    func testLoadTrackerHandlesOverrideRemovalAndSourceThemeChanges() {
        var tracker = MermaidLoadTracker()
        let srcA = "flowchart LR\n  A --> B"
        let srcB = "flowchart LR\n  C --> D"
        let svgA1 = "<svg><text>A1</text></svg>"
        let svgA2 = "<svg><text>A2</text></svg>"

        // 1. Initial load with no override renders fresh.
        let step1 = tracker.decide(source: srcA, isDark: true, svgOverride: nil, interactiveZoom: false)
        guard case .render(let rid1) = step1 else {
            return XCTFail("Expected initial .render, got \(step1)")
        }

        // 2. Stale callback with wrong renderID or wrong theme is rejected.
        XCTAssertFalse(tracker.acceptCallback(renderID: "stale", isDark: true, deliveredSVG: svgA1))
        XCTAssertFalse(tracker.acceptCallback(renderID: rid1, isDark: false, deliveredSVG: svgA1))
        XCTAssertTrue(tracker.acceptCallback(renderID: rid1, isDark: true, deliveredSVG: svgA1))

        // 3. Parent passing back the exact delivered SVG skips redundant reload.
        XCTAssertEqual(
            tracker.decide(source: srcA, isDark: true, svgOverride: svgA1, interactiveZoom: false),
            .skip
        )

        // 4. Parent swapping in a different static SVG triggers loadStatic.
        XCTAssertEqual(
            tracker.decide(source: srcA, isDark: true, svgOverride: svgA2, interactiveZoom: false),
            .loadStatic(svg: svgA2)
        )

        // 5. Removing svgOverride (non-nil -> nil) on the SAME source re-renders instead of staying stale.
        let step5 = tracker.decide(source: srcA, isDark: true, svgOverride: nil, interactiveZoom: false)
        guard case .render(let rid2) = step5 else {
            return XCTFail("Expected .render when svgOverride cleared, got \(step5)")
        }
        XCTAssertNotEqual(rid1, rid2)

        // 6. Theme change always reloads cleanly even with same source.
        let step6 = tracker.decide(source: srcA, isDark: false, svgOverride: nil, interactiveZoom: false)
        guard case .render(let rid3) = step6 else {
            return XCTFail("Expected .render on theme change, got \(step6)")
        }
        XCTAssertNotEqual(rid2, rid3)

        // 7. Source change always loads static override or renders fresh.
        XCTAssertEqual(
            tracker.decide(source: srcB, isDark: false, svgOverride: svgA1, interactiveZoom: false),
            .loadStatic(svg: svgA1)
        )
        XCTAssertEqual(
            tracker.decide(source: srcB, isDark: false, svgOverride: nil, interactiveZoom: false),
            .render(renderID: "m4")
        )
    }

    func testBundledOfflineMermaidLicenseExists() {
        let url = Bundle.main.url(forResource: "mermaid.LICENSE", withExtension: "txt")
            ?? Bundle.main.url(forResource: "mermaid.LICENSE", withExtension: "txt", subdirectory: "Resources")
        XCTAssertNotNil(url, "Bundled Mermaid MIT license must be included alongside mermaid.min.js")
    }

    func testInlineHeightClamping() {
        // Wide flowchart scales down cleanly within floor/ceiling.
        let wide = MermaidSandbox.computedInlineHeight(naturalWidth: 1600, naturalHeight: 400, containerWidth: 400)
        XCTAssertGreaterThanOrEqual(wide, MermaidSandbox.inlineMinHeight)
        XCTAssertLessThanOrEqual(wide, MermaidSandbox.inlineMaxHeight)

        // Very tall diagram caps at inlineMaxHeight so it doesn't hijack chat scroll.
        let tall = MermaidSandbox.computedInlineHeight(naturalWidth: 300, naturalHeight: 2400, containerWidth: 380)
        XCTAssertEqual(tall, MermaidSandbox.inlineMaxHeight)

        // Missing or non-finite geometry falls back cleanly to default.
        XCTAssertEqual(
            MermaidSandbox.computedInlineHeight(naturalWidth: 0, naturalHeight: 0, containerWidth: 400),
            MermaidSandbox.inlineDefaultHeight
        )
        XCTAssertEqual(
            MermaidSandbox.computedInlineHeight(naturalWidth: .infinity, naturalHeight: 100, containerWidth: 400),
            MermaidSandbox.inlineDefaultHeight
        )
    }

    func testBundledOfflineMermaidResourceExists() {
        let url = Bundle.main.url(forResource: "mermaid.min", withExtension: "js")
            ?? Bundle.main.url(forResource: "mermaid.min", withExtension: "js", subdirectory: "Resources")
        XCTAssertNotNil(url, "Bundled offline mermaid.min.js must be included in app bundle Resources")
    }

    func testMonochromeThemePalettesHaveHighLabelContrast() {
        func luminance(_ hex: String) -> Double {
            let trimmed = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
            guard trimmed.count == 6, let value = UInt64(trimmed, radix: 16) else { return 0 }
            func channel(_ shift: UInt64) -> Double {
                let s = Double((value >> shift) & 0xFF) / 255.0
                return s <= 0.03928 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
        }
        func contrast(_ a: String, _ b: String) -> Double {
            let la = luminance(a)
            let lb = luminance(b)
            return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
        }

        let dark = MermaidThemePalette.dark
        XCTAssertGreaterThanOrEqual(contrast(dark.primaryTextColor, dark.primaryColor), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(dark.actorTextColor, dark.actorBkg), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(dark.lineColor, dark.background), 4.5)
        XCTAssertTrue(dark.themeCSS.contains("rect.actor"))
        XCTAssertTrue(dark.themeCSS.contains("stroke: none !important"))

        let light = MermaidThemePalette.light
        XCTAssertGreaterThanOrEqual(contrast(light.primaryTextColor, light.primaryColor), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(light.actorTextColor, light.actorBkg), 4.5)
        XCTAssertGreaterThanOrEqual(contrast(light.lineColor, light.background), 4.5)
        XCTAssertTrue(light.themeCSS.contains("rect.actor"))
        XCTAssertTrue(light.themeCSS.contains("stroke: none !important"))
    }
}
