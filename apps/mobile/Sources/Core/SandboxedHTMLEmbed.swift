import Foundation
import SwiftUI
#if canImport(WebKit)
import WebKit
#endif
#if canImport(UIKit)
import UIKit
#endif

/// Pure helper that sanitizes and wraps inline HTML embeds and Design screen previews
/// in a strict non-network Content-Security-Policy sandbox.
public enum SandboxedHTMLEmbed {
    /// Strict Content-Security-Policy allowing only inline scripts/styles and data/blob media.
    /// Blocks all network requests, external frames, objects, form actions, and base-URI hijacks.
    public static let cspPolicy =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"

    private static let cspMetaTag = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(cspPolicy)\">"

    private static let fullDocumentRegex = try? NSRegularExpression(
        pattern: #"(?:<!doctype\b|<html\b)"#,
        options: [.caseInsensitive]
    )

    private static let headOpenRegex = try? NSRegularExpression(
        pattern: #"<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>"#,
        options: [.caseInsensitive]
    )

    private static let htmlOpenRegex = try? NSRegularExpression(
        pattern: #"<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>"#,
        options: [.caseInsensitive]
    )

    private static let metaCSPEquivRegex = try? NSRegularExpression(
        pattern: #"\bhttp-equiv\s*=\s*(?:"\s*content-security-policy\s*"|'\s*content-security-policy\s*'|content-security-policy(?=[\s/>]))"#,
        options: [.caseInsensitive]
    )

    private static let metaViewportRegex = try? NSRegularExpression(
        pattern: #"\bname\s*=\s*(?:"\s*viewport\s*"|'\s*viewport\s*'|viewport(?=[\s/>]))"#,
        options: [.caseInsensitive]
    )

    /// Computes a proportional initial zoom scale when rendering a wide desktop screen
    /// (e.g. 1440px) inside a narrower mobile container (e.g. 393pt).
    public static func scaledViewportScale(viewportWidth: Double, containerWidth: Double?) -> Double {
        guard viewportWidth > 0, let containerWidth, containerWidth > 0 else { return 1.0 }
        guard viewportWidth > containerWidth else { return 1.0 }
        return max(0.1, min(1.0, containerWidth / viewportWidth))
    }

    /// Builds a responsive `<meta name="viewport">` tag honoring an explicit design viewport width.
    public static func viewportMetaTag(viewportWidth: Double, containerWidth: Double? = nil) -> String {
        let vpWidth = max(1, Int(viewportWidth.rounded()))
        let scale = scaledViewportScale(viewportWidth: viewportWidth, containerWidth: containerWidth)
        let scaleText = String(format: "%.4f", locale: Locale(identifier: "en_US_POSIX"), scale)
        return "<meta name=\"viewport\" content=\"width=\(vpWidth), initial-scale=\(scaleText), minimum-scale=0.1, maximum-scale=3.0, user-scalable=yes\">"
    }

    /// Quote-aware scanner that strips `<meta http-equiv="Content-Security-Policy" ...>`, `<base ...>`,
    /// and (when `stripViewport` is true) `<meta name="viewport" ...>` tags (quoted or unquoted),
    /// while preserving HTML comments and raw `<script>` / `<style>` bodies intact.
    private static func stripUntrustedAndViewportTags(in html: String, stripViewport: Bool) -> String {
        let lower = html.lowercased()
        let chars = Array(html.utf16)
        let lowerChars = Array(lower.utf16)
        let len = chars.count
        var out = ""
        out.reserveCapacity(html.count)

        func matchesASCII(_ pos: Int, _ token: [UInt16]) -> Bool {
            guard pos + token.count <= len else { return false }
            for k in 0..<token.count where lowerChars[pos + k] != token[k] {
                return false
            }
            return true
        }

        func isTagBoundary(_ codeUnit: UInt16) -> Bool {
            codeUnit == 32 || codeUnit == 9 || codeUnit == 10 || codeUnit == 13 || codeUnit == 12 || codeUnit == 47 || codeUnit == 62
        }

        func appendUTF16Slice(_ start: Int, _ end: Int) {
            guard start < end else { return }
            let slice = String(utf16CodeUnits: Array(chars[start..<end]), count: end - start)
            out.append(slice)
        }

        func findClosingTagEnd(after start: Int, tag: [UInt16]) -> Int {
            var k = start
            while k < len {
                if chars[k] == 60 && k + 1 < len && chars[k + 1] == 47 && matchesASCII(k + 2, tag) {
                    var m = k + 2 + tag.count
                    while m < len && (chars[m] == 32 || chars[m] == 9 || chars[m] == 10 || chars[m] == 13) {
                        m += 1
                    }
                    if m < len && chars[m] == 62 {
                        return m + 1
                    }
                }
                k += 1
            }
            return len
        }

        let commentOpen: [UInt16] = Array("<!--".utf16)
        let commentClose: [UInt16] = Array("-->".utf16)
        let metaToken: [UInt16] = Array("<meta".utf16)
        let baseToken: [UInt16] = Array("<base".utf16)
        let scriptOpen: [UInt16] = Array("<script".utf16)
        let scriptName: [UInt16] = Array("script".utf16)
        let styleOpen: [UInt16] = Array("<style".utf16)
        let styleName: [UInt16] = Array("style".utf16)

        var i = 0
        var copyStart = 0

        while i < len {
            if chars[i] != 60 { // '<'
                i += 1
                continue
            }

            // Preserve HTML comments verbatim.
            if matchesASCII(i, commentOpen) {
                var end = i + commentOpen.count
                var found = false
                while end + commentClose.count <= len {
                    if matchesASCII(end, commentClose) {
                        end += commentClose.count
                        found = true
                        break
                    }
                    end += 1
                }
                i = found ? end : len
                continue
            }

            // Preserve raw <script>...</script> and <style>...</style> bodies verbatim.
            if matchesASCII(i, scriptOpen) && (i + scriptOpen.count == len || isTagBoundary(chars[i + scriptOpen.count])) {
                var tagEnd = i + scriptOpen.count
                var quote: UInt16 = 0
                while tagEnd < len {
                    let c = chars[tagEnd]
                    if quote != 0 {
                        if c == quote { quote = 0 }
                    } else if c == 34 || c == 39 {
                        quote = c
                    } else if c == 62 {
                        tagEnd += 1
                        break
                    }
                    tagEnd += 1
                }
                i = findClosingTagEnd(after: tagEnd, tag: scriptName)
                continue
            }
            if matchesASCII(i, styleOpen) && (i + styleOpen.count == len || isTagBoundary(chars[i + styleOpen.count])) {
                var tagEnd = i + styleOpen.count
                var quote: UInt16 = 0
                while tagEnd < len {
                    let c = chars[tagEnd]
                    if quote != 0 {
                        if c == quote { quote = 0 }
                    } else if c == 34 || c == 39 {
                        quote = c
                    } else if c == 62 {
                        tagEnd += 1
                        break
                    }
                    tagEnd += 1
                }
                i = findClosingTagEnd(after: tagEnd, tag: styleName)
                continue
            }

            let isMeta = matchesASCII(i, metaToken) && (i + metaToken.count < len && isTagBoundary(chars[i + metaToken.count]))
            let isBase = !isMeta && matchesASCII(i, baseToken) && (i + baseToken.count < len && isTagBoundary(chars[i + baseToken.count]))
            guard isMeta || isBase else {
                i += 1
                continue
            }

            // Scan to matching '>' honoring quoted attribute values.
            var j = i + (isMeta ? metaToken.count : baseToken.count)
            var quote: UInt16 = 0
            while j < len {
                let c = chars[j]
                if quote != 0 {
                    if c == quote { quote = 0 }
                } else if c == 34 || c == 39 {
                    quote = c
                } else if c == 62 {
                    j += 1
                    break
                }
                j += 1
            }

            if isBase {
                appendUTF16Slice(copyStart, i)
                copyStart = j
                i = j
                continue
            }

            let rawTag = String(utf16CodeUnits: Array(chars[i..<j]), count: j - i)
            let rawRange = NSRange(rawTag.startIndex..., in: rawTag)
            let isCSP = metaCSPEquivRegex?.firstMatch(in: rawTag, options: [], range: rawRange) != nil
            let isViewport = stripViewport && (metaViewportRegex?.firstMatch(in: rawTag, options: [], range: rawRange) != nil)
            if isCSP || isViewport {
                appendUTF16Slice(copyStart, i)
                copyStart = j
            }
            i = j
        }

        appendUTF16Slice(copyStart, len)
        return out
    }

    /// Strips any existing CSP `<meta>` and `<base>` tags (and existing viewport `<meta>` tags
    /// when `viewportWidth` is supplied), injects the strict CSP policy allowing inline scripts
    /// with zero network access, and wraps HTML fragments in a dark-theme mobile HTML5 shell.
    public static func wrap(_ rawHTML: String, viewportWidth: Double? = nil, containerWidth: Double? = nil) -> String {
        let overrideViewport = (viewportWidth ?? 0) > 0 ? viewportWidth : nil
        let injectedViewportTag = overrideViewport.map { viewportMetaTag(viewportWidth: $0, containerWidth: containerWidth) }
        let sanitized = stripUntrustedAndViewportTags(in: rawHTML, stripViewport: overrideViewport != nil)

        let fullRange = NSRange(sanitized.startIndex..., in: sanitized)
        let isFullDocument = fullDocumentRegex?.firstMatch(in: sanitized, options: [], range: fullRange) != nil

        if isFullDocument {
            let headInjection = injectedViewportTag.map { "\n\(cspMetaTag)\n\($0)" } ?? "\n\(cspMetaTag)"
            let syntheticHead = injectedViewportTag.map { "<head>\(cspMetaTag)\($0)</head>" } ?? "<head>\(cspMetaTag)</head>"
            if let headMatch = headOpenRegex?.firstMatch(in: sanitized, options: [], range: fullRange),
               let swiftRange = Range(headMatch.range, in: sanitized) {
                var result = sanitized
                result.insert(contentsOf: headInjection, at: swiftRange.upperBound)
                return result
            }
            if let htmlMatch = htmlOpenRegex?.firstMatch(in: sanitized, options: [], range: fullRange),
               let swiftRange = Range(htmlMatch.range, in: sanitized) {
                var result = sanitized
                result.insert(contentsOf: "\n\(syntheticHead)", at: swiftRange.upperBound)
                return result
            }
            return "\(syntheticHead)\n\(sanitized)"
        }

        let fragmentViewport = injectedViewportTag ?? "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        \(cspMetaTag)
        \(fragmentViewport)
        <style>
        *, *::before, *::after { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 12px;
          background: #111214;
          color: #e6e8ec;
          font-family: -apple-system, BlinkMacSystemFont, sans-serif;
          -webkit-text-size-adjust: 100%;
        }
        </style>
        </head>
        <body>
        \(sanitized)
        </body>
        </html>
        """
    }

    /// Deterministic FNV-1a 64-bit hash used by `SandboxedHTMLWebView.Coordinator`
    /// to avoid reloading unchanged HTML across unrelated SwiftUI updates.
    public static func contentHash(_ string: String) -> UInt64 {
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in string.utf8 {
            hash ^= UInt64(byte)
            hash &*= 0x100000001b3
        }
        return hash
    }
}

#if canImport(UIKit) && canImport(WebKit)
/// Strictly sandboxed `WKWebView` for inline HTML embeds and Design screen previews.
///
/// Uses a non-persistent `WKWebsiteDataStore`, blocks all external navigations,
/// strips server nonce CSP headers to safely allow inline design scripts with zero network access,
/// scales wide desktop viewports proportionally, supports pinch-to-zoom, and skips reloads unless
/// the HTML content hash or effective viewport scale changes.
struct SandboxedHTMLWebView: UIViewRepresentable {
    let html: String
    var surfaceColor: UIColor = UIColor(red: 0.067, green: 0.071, blue: 0.078, alpha: 1.0) // #111214
    var designViewport: DesignViewport? = nil
    var containerWidth: CGFloat? = nil
    var forceNaturalScale: Bool = false

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: config)
        view.isOpaque = false
        view.backgroundColor = surfaceColor
        view.scrollView.backgroundColor = surfaceColor
        view.scrollView.bounces = true
        view.scrollView.bouncesZoom = true
        view.scrollView.minimumZoomScale = 0.1
        view.scrollView.maximumZoomScale = 3.0
        view.isMultipleTouchEnabled = true
        view.navigationDelegate = context.coordinator
        context.coordinator.loadIfNeeded(
            html: html,
            viewportWidth: effectiveViewportWidth,
            containerWidth: effectiveContainerWidth(for: view),
            into: view
        )
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        if uiView.backgroundColor != surfaceColor {
            uiView.backgroundColor = surfaceColor
            uiView.scrollView.backgroundColor = surfaceColor
        }
        context.coordinator.loadIfNeeded(
            html: html,
            viewportWidth: effectiveViewportWidth,
            containerWidth: effectiveContainerWidth(for: uiView),
            into: uiView
        )
    }

    private var effectiveViewportWidth: Double? {
        guard let vp = designViewport, vp.width > 0 else { return nil }
        return vp.width
    }

    private func effectiveContainerWidth(for webView: WKWebView) -> Double? {
        if forceNaturalScale { return nil }
        if let containerWidth, containerWidth > 0 {
            return Double(containerWidth)
        }
        let boundsWidth = Double(webView.bounds.width)
        return boundsWidth > 0 ? boundsWidth : nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private var lastLoadedHash: UInt64?
        private var lastLoadedLength: Int = -1
        private var lastLoadedViewportKey: String = ""

        func loadIfNeeded(html: String, viewportWidth: Double?, containerWidth: Double?, into webView: WKWebView) {
            let hash = SandboxedHTMLEmbed.contentHash(html)
            let length = html.utf8.count
            let vpKey: String
            if let viewportWidth, viewportWidth > 0 {
                let scale = SandboxedHTMLEmbed.scaledViewportScale(viewportWidth: viewportWidth, containerWidth: containerWidth)
                // Quantize scale to avoid reloads on sub-pixel layout jitter.
                vpKey = "\(Int(viewportWidth.rounded())):\(Int((scale * 1000).rounded()))"
            } else {
                vpKey = "none"
            }
            guard lastLoadedHash != hash || lastLoadedLength != length || lastLoadedViewportKey != vpKey else { return }
            lastLoadedHash = hash
            lastLoadedLength = length
            lastLoadedViewportKey = vpKey
            let wrapped = SandboxedHTMLEmbed.wrap(html, viewportWidth: viewportWidth, containerWidth: containerWidth)
            webView.loadHTMLString(wrapped, baseURL: nil)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            guard navigationAction.navigationType == .other else {
                decisionHandler(.cancel)
                return
            }
            guard let url = navigationAction.request.url else {
                decisionHandler(.allow)
                return
            }
            let absolute = url.absoluteString.lowercased()
            if absolute == "about:blank" || url.scheme?.lowercased() == "about" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }
    }
}
#endif

/// Full-screen interactive sheet for expanded `::design` or `html-embed` previews.
struct SandboxedHTMLSheetView: View {
    let title: String
    let subtitle: String?
    let html: String
    var allowCodeToggle: Bool = false
    var designViewport: DesignViewport? = nil

    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @State private var showCode = false
    @State private var fitWideScreen = true

    var body: some View {
        NavigationStack {
            Group {
                if showCode {
                    ScrollView([.horizontal, .vertical]) {
                        #if canImport(UIKit)
                        let sig = palette.isDark ? "dark" : "light"
                        SelectableTextView(
                            text: html,
                            font: UIFont.monospacedSystemFont(ofSize: 12, weight: .regular),
                            textColor: UIColor(palette.ink),
                            lineSpacing: 1.5,
                            wrapsLines: false,
                            fillsProposedWidth: false,
                            textContainerInset: UIEdgeInsets(top: 14, left: 14, bottom: 14, right: 14),
                            tintColor: UIColor(palette.accent),
                            contentKey: "\(sig)|html-sheet|\(html)"
                        )
                        #else
                        Text(html)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                            .padding(14)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        #endif
                    }
                    .background(palette.bgElevated)
                } else {
                    #if canImport(UIKit) && canImport(WebKit)
                    GeometryReader { geo in
                        let isWide = (designViewport?.width ?? 0) > Double(geo.size.width) && geo.size.width > 0
                        if isWide && fitWideScreen, let vp = designViewport, vp.height > 0 {
                            let aspectHeight = min(geo.size.height, geo.size.width * CGFloat(vp.height / vp.width))
                            VStack(spacing: 10) {
                                Spacer(minLength: 0)
                                SandboxedHTMLWebView(
                                    html: html,
                                    surfaceColor: UIColor(palette.bg),
                                    designViewport: vp,
                                    containerWidth: geo.size.width,
                                    forceNaturalScale: false
                                )
                                .frame(width: geo.size.width, height: max(180, aspectHeight))
                                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .strokeBorder(palette.line, lineWidth: 0.75)
                                )
                                if let subtitle, !subtitle.isEmpty {
                                    Text(subtitle)
                                        .font(.caption)
                                        .foregroundStyle(palette.inkMuted)
                                        .multilineTextAlignment(.center)
                                        .padding(.horizontal, 16)
                                }
                                Spacer(minLength: 0)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            SandboxedHTMLWebView(
                                html: html,
                                surfaceColor: UIColor(palette.bg),
                                designViewport: designViewport,
                                containerWidth: geo.size.width,
                                forceNaturalScale: isWide && !fitWideScreen
                            )
                        }
                    }
                    .background(palette.bg)
                    #else
                    ScrollView {
                        Text(html)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(palette.ink)
                            .padding(14)
                    }
                    .background(palette.bg)
                    #endif
                }
            }
            .background(palette.bg.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if allowCodeToggle {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            PitchforkHaptics.selection()
                            showCode.toggle()
                        } label: {
                            Text(showCode ? "Preview" : "Code")
                                .font(.subheadline.weight(.medium))
                        }
                    }
                } else if let vp = designViewport, vp.width > 500 {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            PitchforkHaptics.selection()
                            fitWideScreen.toggle()
                        } label: {
                            Text(fitWideScreen ? "1:1" : "Fit")
                                .font(.subheadline.weight(.medium))
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .font(.subheadline.weight(.semibold))
                }
            }
        }
    }
}
