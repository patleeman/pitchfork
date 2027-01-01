import Foundation
import SwiftUI
#if canImport(WebKit)
import WebKit
#endif
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Offline Theme & Zero-Network Sandbox

/// Studio Dark / Studio Light monochrome color palette shared with Pitchfork Desktop's
/// Mermaid theme (`apps/desktop/src/lib/mermaid-lightbox.ts`).
public struct MermaidThemePalette: Equatable, Sendable {
    public let isDark: Bool
    public let background: String
    public let primaryColor: String
    public let primaryTextColor: String
    public let primaryBorderColor: String
    public let secondaryColor: String
    public let tertiaryColor: String
    public let clusterBkg: String
    public let clusterBorder: String
    public let edgeLabelBackground: String
    public let lineColor: String
    public let actorBkg: String
    public let actorBorder: String
    public let actorTextColor: String
    public let actorLineColor: String
    public let signalColor: String
    public let signalTextColor: String
    public let labelBoxBkgColor: String
    public let labelBoxBorderColor: String
    public let noteBkgColor: String
    public let noteBorderColor: String
    public let activationBkgColor: String
    public let activationBorderColor: String
    public let sequenceNumberColor: String
    public let loopTextColor: String

    public static let dark = MermaidThemePalette(
        isDark: true,
        background: "#18191c",
        primaryColor: "#1f2127",
        primaryTextColor: "#eff1f6",
        primaryBorderColor: "#4b5162",
        secondaryColor: "#262930",
        tertiaryColor: "#1a1c21",
        clusterBkg: "#181a1f",
        clusterBorder: "#3a3f4b",
        edgeLabelBackground: "#181a1f",
        lineColor: "#9aa2b1",
        actorBkg: "#1f2127",
        actorBorder: "#565d70",
        actorTextColor: "#eff1f6",
        actorLineColor: "#636b7f",
        signalColor: "#a5adbc",
        signalTextColor: "#eff1f6",
        labelBoxBkgColor: "#262930",
        labelBoxBorderColor: "#4b5162",
        noteBkgColor: "#262930",
        noteBorderColor: "#4b5162",
        activationBkgColor: "#2c303b",
        activationBorderColor: "#636b7f",
        sequenceNumberColor: "#141518",
        loopTextColor: "#d3d8e2"
    )

    public static let light = MermaidThemePalette(
        isDark: false,
        background: "#ffffff",
        primaryColor: "#f2f3f5",
        primaryTextColor: "#1c1e22",
        primaryBorderColor: "#b5bcc8",
        secondaryColor: "#e9ebef",
        tertiaryColor: "#f6f7f9",
        clusterBkg: "#f4f5f7",
        clusterBorder: "#cfd4dc",
        edgeLabelBackground: "#ffffff",
        lineColor: "#4a505c",
        actorBkg: "#f2f3f5",
        actorBorder: "#8c93a0",
        actorTextColor: "#1c1e22",
        actorLineColor: "#757d8a",
        signalColor: "#4a505c",
        signalTextColor: "#1c1e22",
        labelBoxBkgColor: "#e9ebef",
        labelBoxBorderColor: "#b5bcc8",
        noteBkgColor: "#eef0f4",
        noteBorderColor: "#c3c9d3",
        activationBkgColor: "#e2e5ea",
        activationBorderColor: "#8c93a0",
        sequenceNumberColor: "#fafafa",
        loopTextColor: "#333842"
    )

    public static func forMode(isDark: Bool) -> MermaidThemePalette {
        isDark ? .dark : .light
    }

    /// JSON dictionary passed straight to `mermaid.initialize({ theme: "base", themeVariables })`.
    public var themeVariablesJSON: String {
        let dict: [String: String] = [
            "fontFamily": "-apple-system, BlinkMacSystemFont, sans-serif",
            "fontSize": "14px",
            "background": background,
            "primaryColor": primaryColor,
            "primaryTextColor": primaryTextColor,
            "primaryBorderColor": primaryBorderColor,
            "secondaryColor": secondaryColor,
            "secondaryTextColor": primaryTextColor,
            "secondaryBorderColor": primaryBorderColor,
            "tertiaryColor": tertiaryColor,
            "tertiaryTextColor": primaryTextColor,
            "tertiaryBorderColor": clusterBorder,
            "mainBkg": primaryColor,
            "nodeBkg": primaryColor,
            "nodeBorder": primaryBorderColor,
            "nodeTextColor": primaryTextColor,
            "textColor": primaryTextColor,
            "titleColor": primaryTextColor,
            "lineColor": lineColor,
            "defaultLinkColor": lineColor,
            "clusterBkg": clusterBkg,
            "clusterBorder": clusterBorder,
            "edgeLabelBackground": edgeLabelBackground,
            "actorBkg": actorBkg,
            "actorBorder": actorBorder,
            "actorTextColor": actorTextColor,
            "actorLineColor": actorLineColor,
            "signalColor": signalColor,
            "signalTextColor": signalTextColor,
            "labelBoxBkgColor": labelBoxBkgColor,
            "labelBoxBorderColor": labelBoxBorderColor,
            "labelTextColor": primaryTextColor,
            "loopTextColor": loopTextColor,
            "noteBkgColor": noteBkgColor,
            "noteBorderColor": noteBorderColor,
            "noteTextColor": primaryTextColor,
            "activationBkgColor": activationBkgColor,
            "activationBorderColor": activationBorderColor,
            "sequenceNumberColor": sequenceNumberColor,
            "fillType0": primaryColor,
            "fillType1": secondaryColor,
            "fillType2": tertiaryColor,
            "fillType3": primaryColor,
            "classText": primaryTextColor,
            "labelColor": primaryTextColor,
            "cScale0": primaryColor,
            "cScale1": secondaryColor,
            "cScale2": tertiaryColor,
            "cScale3": primaryColor,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return json
    }

    /// Targeted CSS override preventing Mermaid v13 actor/sequence color defaults from leaking.
    public var themeCSS: String {
        """
        rect.actor, .actor-top, .actor-bottom { fill: \(actorBkg) !important; stroke: \(actorBorder) !important; stroke-width: 1.25px !important; }
        text.actor, text.actor > tspan { fill: \(actorTextColor) !important; stroke: none !important; }
        .actor-man line, .actor-man circle { stroke: \(actorTextColor) !important; }
        .messageLine0, .messageLine1, .flowchart-link { stroke: \(lineColor) !important; }
        .messageText, .edgeLabel, .edgeLabel span, .nodeLabel, .label { color: \(primaryTextColor) !important; fill: \(primaryTextColor) !important; stroke: none !important; }
        .node rect, .node circle, .node ellipse, .node polygon, .node path { fill: \(primaryColor); stroke: \(actorBorder); }
        """
    }
}

/// Pure, testable builder for strictly offline, zero-network Mermaid WKWebView documents.
public enum MermaidSandbox {
    /// Strict Content-Security-Policy matching `SandboxedHTMLEmbed.cspPolicy` verbatim:
    /// blocks all network requests, external frames, objects, form actions, and base-URI hijacks.
    public static let cspPolicy = SandboxedHTMLEmbed.cspPolicy

    public static let inlineMinHeight: CGFloat = 96
    public static let inlineMaxHeight: CGFloat = 420
    public static let inlineDefaultHeight: CGFloat = 148
    public static let messageHandlerName = "pfMermaid"

    /// Computes a clamped inline card height from natural SVG dimensions and container width.
    public static func computedInlineHeight(
        naturalWidth: CGFloat,
        naturalHeight: CGFloat,
        containerWidth: CGFloat
    ) -> CGFloat {
        guard naturalWidth.isFinite, naturalHeight.isFinite,
              naturalWidth > 0, naturalHeight > 0 else {
            return inlineDefaultHeight
        }
        let safeContainer = containerWidth.isFinite && containerWidth > 0 ? containerWidth : 340
        let targetWidth = max(120, safeContainer - 28)
        let scaled = targetWidth * (naturalHeight / naturalWidth)
        let padded = (scaled + 28).rounded(.up)
        return min(inlineMaxHeight, max(inlineMinHeight, padded))
    }

    /// Defensively strips executable SVG/HTML payloads (`<script>`, `<script/>`, `<foreignObject>`,
    /// `<iframe>`, `<object>`, `<embed>`, `<form>`, inline `on*=` event handlers, and
    /// `javascript:`/`vbscript:`/`data:text/html` URIs). Mermaid renders native SVG text labels
    /// with `htmlLabels: false`, so `<foreignObject>` is never needed.
    public static func sanitizeSVG(_ rawSVG: String) -> String? {
        var result = rawSVG.trimmingCharacters(in: .whitespacesAndNewlines)
        guard result.lowercased().contains("<svg") else { return nil }

        let patterns: [(String, String)] = [
            // Paired dangerous tags (including foreignObject)
            (#"<(script|foreignobject|iframe|object|embed|form|meta|link|base)\b[\s\S]*?</\1\s*>"#, ""),
            // Self-closing or unclosed dangerous tags
            (#"<(script|foreignobject|iframe|object|embed|form|meta|link|base)\b[^>]*?/?>"#, ""),
            // Inline event handler attributes (double-quoted, single-quoted, or unquoted)
            (#"\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#, ""),
            // Dangerous URI schemes on href / xlink:href / src / action / formaction
            (#"(\s+(?:xlink:)?(?:href|src|action|formaction)\s*=\s*)(?:"\s*(?:javascript|vbscript|data\s*:\s*text/html):[^"]*"|'\s*(?:javascript|vbscript|data\s*:\s*text/html):[^']*')"#, "$1\"\""),
        ]
        for (pattern, template) in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let range = NSRange(result.startIndex..., in: result)
                result = regex.stringByReplacingMatches(in: result, options: [], range: range, withTemplate: template)
            }
        }
        return result.lowercased().contains("<svg") ? result : nil
    }

    /// Base64-encodes arbitrary UTF-8 text so source payloads (`</script>`, quotes, Unicode)
    /// can never break out of inline JavaScript strings.
    public static func base64UTF8(_ text: String) -> String {
        Data(text.utf8).base64EncodedString()
    }

    /// Builds the self-contained zero-network HTML shell that invokes the `WKUserScript`-injected
    /// offline `mermaid` runtime and posts measured SVG geometry back via `webkit.messageHandlers`.
    public static func buildRenderHTML(
        source: String,
        isDark: Bool,
        renderID: String = "mmd0",
        fillViewport: Bool = false
    ) -> String {
        let palette = MermaidThemePalette.forMode(isDark: isDark)
        let sourceB64 = base64UTF8(source)
        let cssB64 = base64UTF8(palette.themeCSS)
        let varsJSON = palette.themeVariablesJSON
        let safeID = renderID.filter { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
        let safeRenderID = safeID.isEmpty ? "mmd0" : safeID
        let stagePadding = fillViewport ? "16px" : "26px 14px 12px 14px"
        let viewportContent = fillViewport
            ? "width=device-width, initial-scale=1.0, minimum-scale=0.5, maximum-scale=5.0, user-scalable=yes"
            : "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no"
        let overflowCSS = fillViewport ? "auto" : "hidden"
        let stageLayoutCSS = fillViewport
            ? "width: 100%; min-height: 100vh; overflow-x: auto; -webkit-overflow-scrolling: touch; display: flex; align-items: center; justify-content: flex-start;"
            : "width: 100%; display: flex; align-items: center; justify-content: center;"

        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="\(cspPolicy)">
        <meta name="viewport" content="\(viewportContent)">
        <style>
        *, *::before, *::after { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          background: \(palette.background);
          color: \(palette.primaryTextColor);
          font-family: -apple-system, BlinkMacSystemFont, sans-serif;
          -webkit-text-size-adjust: 100%;
          overflow: \(overflowCSS);
        }
        #pf-mmd-stage {
          \(stageLayoutCSS)
          padding: \(stagePadding);
        }
        #pf-mmd-stage svg {
          display: block;
          width: 100%;
          max-width: 100%;
          height: auto;
          margin: 0 auto;
        }
        </style>
        </head>
        <body>
        <div id="pf-mmd-stage"></div>
        <script>
        (function () {
          var RENDER_ID = "\(safeRenderID)";
          var IS_DARK = \(isDark ? "true" : "false");
          var FILL_VIEWPORT = \(fillViewport ? "true" : "false");
          function decodeB64(b64) {
            var bin = atob(b64);
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return new TextDecoder("utf-8").decode(bytes);
          }
          function sanitizeElement(root) {
            var blocked = root.querySelectorAll("script,foreignobject,iframe,object,embed,form,meta,link,base");
            for (var b = 0; b < blocked.length; b++) blocked[b].remove();
            var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll("*")));
            for (var i = 0; i < all.length; i++) {
              var el = all[i];
              var tag = (el.tagName || "").toLowerCase();
              if (tag === "script" || tag === "foreignobject" || tag === "iframe" || tag === "object" || tag === "embed" || tag === "form" || tag === "meta" || tag === "link" || tag === "base") {
                el.remove();
                continue;
              }
              var attrs = Array.prototype.slice.call(el.attributes || []);
              for (var j = 0; j < attrs.length; j++) {
                var name = attrs[j].name.toLowerCase();
                var val = (attrs[j].value || "").trim().toLowerCase();
                if (name.indexOf("on") === 0) {
                  el.removeAttribute(attrs[j].name);
                } else if (
                  (name === "href" || name === "xlink:href" || name === "src" || name === "action" || name === "formaction") &&
                  (val.indexOf("javascript:") === 0 || val.indexOf("vbscript:") === 0 || val.indexOf("data:text/html") === 0)
                ) {
                  el.removeAttribute(attrs[j].name);
                }
              }
            }
          }
          function post(payload) {
            try {
              payload.renderID = RENDER_ID;
              payload.isDark = IS_DARK;
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(messageHandlerName)) {
                window.webkit.messageHandlers.\(messageHandlerName).postMessage(payload);
              }
            } catch (_) {}
          }
          function measure(svgEl) {
            var vb = svgEl.getAttribute("viewBox");
            if (vb) {
              var parts = vb.trim().split(/[\\s,]+/).map(Number);
              if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
                return { width: parts[2], height: parts[3] };
              }
            }
            var rect = svgEl.getBoundingClientRect();
            return { width: Math.max(1, rect.width || 320), height: Math.max(1, rect.height || 180) };
          }
          function applyReadableLightboxSizing(svgEl, dims) {
            if (!FILL_VIEWPORT || !dims.width || !dims.height) return;
            var aspect = dims.width / dims.height;
            var vw = window.innerWidth || 380;
            if (aspect > 2.0 && vw < 600) {
              var targetW = Math.min(dims.width, Math.max(vw * 2.1, 780));
              var targetH = Math.round(targetW / aspect);
              svgEl.style.width = Math.round(targetW) + "px";
              svgEl.style.height = targetH + "px";
              svgEl.style.minWidth = Math.round(targetW) + "px";
              svgEl.style.maxWidth = "none";
              svgEl.style.flexShrink = "0";
            } else {
              svgEl.style.margin = "0 auto";
            }
          }
          async function run() {
            try {
              if (!window.mermaid || typeof window.mermaid.render !== "function") {
                post({ type: "error", message: "Mermaid runtime unavailable" });
                return;
              }
              var src = decodeB64("\(sourceB64)");
              var themeCSS = decodeB64("\(cssB64)");
              window.mermaid.initialize({
                startOnLoad: false,
                securityLevel: "strict",
                htmlLabels: false,
                flowchart: { htmlLabels: false },
                theme: "base",
                themeVariables: \(varsJSON),
                themeCSS: themeCSS
              });
              var out = await window.mermaid.render("pf-\(safeRenderID)", src);
              var stage = document.getElementById("pf-mmd-stage");
              var parser = new DOMParser();
              var doc = parser.parseFromString(out.svg, "text/html");
              var svgEl = doc.querySelector("svg");
              if (!svgEl) {
                post({ type: "error", message: "Empty SVG output" });
                return;
              }
              sanitizeElement(svgEl);
              var imported = document.importNode(svgEl, true);
              var dims = measure(imported);
              applyReadableLightboxSizing(imported, dims);
              stage.replaceChildren(imported);
              post({
                type: "ready",
                width: dims.width,
                height: dims.height,
                svg: imported.outerHTML
              });
            } catch (err) {
              post({ type: "error", message: String(err && err.message ? err.message : err) });
            }
          }
          if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", run, { once: true });
          } else {
            run();
          }
        })();
        </script>
        </body>
        </html>
        """
    }

    /// Builds a strict zero-network vector viewer shell for a previously rendered SVG
    /// with smooth native WebKit pinch-to-zoom (`0.5x–5.0x`) and readable initial scaling
    /// for wide horizontal flowcharts on narrow folded screens.
    public static func buildLightboxHTML(svg: String, isDark: Bool, interactiveZoom: Bool = true) -> String {
        let palette = MermaidThemePalette.forMode(isDark: isDark)
        let cleanSVG = sanitizeSVG(svg) ?? ""
        let svgB64 = base64UTF8(cleanSVG)
        let bg = isDark ? (interactiveZoom ? "#0d0e11" : palette.background) : palette.background
        let overflowCSS = interactiveZoom ? "auto" : "hidden"
        let padCSS = interactiveZoom ? "16px" : "10px"
        let justifyCSS = interactiveZoom ? "flex-start" : "center"

        return """
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="\(cspPolicy)">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, minimum-scale=0.5, maximum-scale=5.0, user-scalable=yes">
        <style>
        *, *::before, *::after { box-sizing: border-box; }
        html, body {
          margin: 0;
          padding: 0;
          width: 100%;
          height: 100%;
          background: \(bg);
          color: \(palette.primaryTextColor);
          overflow: \(overflowCSS);
        }
        #pf-mmd-stage {
          width: 100%;
          min-height: 100%;
          overflow-x: \(interactiveZoom ? "auto" : "hidden");
          -webkit-overflow-scrolling: touch;
          display: flex;
          align-items: center;
          justify-content: \(justifyCSS);
          padding: \(interactiveZoom ? "16px" : "26px 14px 12px 14px");
        }
        #pf-mmd-stage svg {
          display: block;
          width: 100%;
          height: auto;
          max-width: 100%;
          margin: 0 auto;
        }
        </style>
        </head>
        <body>
        <div id="pf-mmd-stage"></div>
        <script>
        (function () {
          var INTERACTIVE = \(interactiveZoom ? "true" : "false");
          function sanitizeElement(root) {
            var blocked = root.querySelectorAll("script,foreignobject,iframe,object,embed,form,meta,link,base");
            for (var b = 0; b < blocked.length; b++) blocked[b].remove();
            var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll("*")));
            for (var i = 0; i < all.length; i++) {
              var el = all[i];
              var tag = (el.tagName || "").toLowerCase();
              if (tag === "script" || tag === "foreignobject" || tag === "iframe" || tag === "object" || tag === "embed" || tag === "form" || tag === "meta" || tag === "link" || tag === "base") {
                el.remove();
                continue;
              }
              var attrs = Array.prototype.slice.call(el.attributes || []);
              for (var j = 0; j < attrs.length; j++) {
                var name = attrs[j].name.toLowerCase();
                var val = (attrs[j].value || "").trim().toLowerCase();
                if (name.indexOf("on") === 0) {
                  el.removeAttribute(attrs[j].name);
                } else if (
                  (name === "href" || name === "xlink:href" || name === "src" || name === "action" || name === "formaction") &&
                  (val.indexOf("javascript:") === 0 || val.indexOf("vbscript:") === 0 || val.indexOf("data:text/html") === 0)
                ) {
                  el.removeAttribute(attrs[j].name);
                }
              }
            }
          }
          try {
            var bin = atob("\(svgB64)");
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            var raw = new TextDecoder("utf-8").decode(bytes);
            var doc = new DOMParser().parseFromString(raw, "text/html");
            var svgEl = doc.querySelector("svg");
            if (!svgEl) return;
            sanitizeElement(svgEl);
            var imported = document.importNode(svgEl, true);
            if (INTERACTIVE) {
              var vb = imported.getAttribute("viewBox");
              var vw = window.innerWidth || 380;
              if (vb) {
                var parts = vb.trim().split(/[\\s,]+/).map(Number);
                if (parts.length === 4 && parts[2] > 0 && parts[3] > 0 && (parts[2] / parts[3]) > 2.0 && vw < 600) {
                  var targetW = Math.min(parts[2], Math.max(vw * 2.1, 780));
                  imported.style.width = Math.round(targetW) + "px";
                  imported.style.height = Math.round(targetW / (parts[2] / parts[3])) + "px";
                  imported.style.minWidth = Math.round(targetW) + "px";
                  imported.style.maxWidth = "none";
                  imported.style.flexShrink = "0";
                }
              }
            }
            document.getElementById("pf-mmd-stage").replaceChildren(imported);
          } catch (_) {}
        })();
        </script>
        </body>
        </html>
        """
    }
}

// MARK: - Reused WebView Load State Machine

/// Pure, unit-testable state tracker deciding when a reused `WKWebView` must render via
/// Mermaid, load a cached static SVG, or skip a redundant reload.
public struct MermaidLoadTracker: Sendable, Equatable {
    public enum Action: Equatable, Sendable {
        case skip
        case render(renderID: String)
        case loadStatic(svg: String)
    }

    public private(set) var lastSourceKey: String?
    public private(set) var lastLoadedSVG: String?
    public private(set) var activeRenderID: String?
    public private(set) var activeIsDark: Bool = true
    public private(set) var renderCounter: Int = 0

    public init() {}

    public mutating func decide(
        source: String,
        isDark: Bool,
        svgOverride: String?,
        interactiveZoom: Bool
    ) -> Action {
        let sourceKey = "\(isDark ? "dark" : "light")|\(interactiveZoom ? "zoom" : "fit")|\(SandboxedHTMLEmbed.contentHash(source))|\(source.utf8.count)"

        if lastSourceKey == sourceKey {
            if let svgOverride {
                // Skip redundant reload when onReady just delivered this exact SVG.
                if lastLoadedSVG == svgOverride {
                    return .skip
                }
                activeRenderID = nil
                activeIsDark = isDark
                lastLoadedSVG = svgOverride
                return .loadStatic(svg: svgOverride)
            } else {
                // If we previously displayed a static SVG (override removed), re-render fresh.
                if lastLoadedSVG != nil {
                    return beginRender(sourceKey: sourceKey, isDark: isDark)
                }
                return .skip
            }
        }

        lastSourceKey = sourceKey
        activeIsDark = isDark
        if let svgOverride {
            activeRenderID = nil
            lastLoadedSVG = svgOverride
            return .loadStatic(svg: svgOverride)
        }
        return beginRender(sourceKey: sourceKey, isDark: isDark)
    }

    /// Marks the active render callback as accepted so passing that same SVG back through
    /// `svgOverride` skips a redundant reload, while rejecting stale callbacks.
    public mutating func acceptCallback(renderID: String?, isDark: Bool?, deliveredSVG: String?) -> Bool {
        guard let expectedID = activeRenderID,
              let renderID, renderID == expectedID,
              let isDark, isDark == activeIsDark else {
            return false
        }
        if let deliveredSVG {
            lastLoadedSVG = deliveredSVG
        }
        return true
    }

    private mutating func beginRender(sourceKey: String, isDark: Bool) -> Action {
        renderCounter += 1
        let rid = "m\(renderCounter)"
        lastSourceKey = sourceKey
        activeIsDark = isDark
        activeRenderID = rid
        lastLoadedSVG = nil
        return .render(renderID: rid)
    }
}

// MARK: - Bundled Offline Runtime & Bounded Cache

enum MermaidRuntime {
    private static let lock = NSLock()
    private static nonisolated(unsafe) var cachedScript: String?

    /// Loads the bundled offline `mermaid.min.js` script once per process.
    static func scriptSource() -> String? {
        lock.lock()
        defer { lock.unlock() }
        if let cachedScript {
            return cachedScript
        }
        let url = Bundle.main.url(forResource: "mermaid.min", withExtension: "js")
            ?? Bundle.main.url(forResource: "mermaid.min", withExtension: "js", subdirectory: "Resources")
        guard let url, let text = try? String(contentsOf: url, encoding: .utf8), !text.isEmpty else {
            return nil
        }
        cachedScript = text
        return text
    }
}

final class CachedMermaidRender: NSObject {
    let svg: String
    let width: CGFloat
    let height: CGFloat

    init(svg: String, width: CGFloat, height: CGFloat) {
        self.svg = svg
        self.width = width
        self.height = height
    }
}

@MainActor
final class MermaidSVGCache {
    static let shared = MermaidSVGCache()
    private let cache = NSCache<NSString, CachedMermaidRender>()

    init(countLimit: Int = 120) {
        cache.countLimit = max(1, countLimit)
    }

    static func key(source: String, isDark: Bool) -> NSString {
        "\(isDark ? "dark" : "light")|\(SandboxedHTMLEmbed.contentHash(source))|\(source.utf8.count)" as NSString
    }

    func get(source: String, isDark: Bool) -> CachedMermaidRender? {
        cache.object(forKey: Self.key(source: source, isDark: isDark))
    }

    func set(source: String, isDark: Bool, svg: String, width: CGFloat, height: CGFloat) {
        cache.setObject(
            CachedMermaidRender(svg: svg, width: width, height: height),
            forKey: Self.key(source: source, isDark: isDark)
        )
    }
}

// MARK: - SwiftUI Inline Card & Lightbox Views

/// Inline theme-matched offline Mermaid diagram card sitting quietly on the reading surface.
/// Tapping the rendered diagram (or its subtle expand affordance) opens the full-screen
/// pinch-to-zoom `MermaidLightboxView`; invalid syntax falls back cleanly to raw source.
struct MermaidDiagramCardView: View {
    let source: String

    @Environment(\.palette) private var palette
    @State private var measuredWidth: CGFloat = 0
    @State private var renderedSVG: String?
    @State private var naturalSize: CGSize = .zero
    @State private var renderFailed = false
    @State private var showLightbox = false

    private var isDark: Bool { palette.isDark }

    private var inlineHeight: CGFloat {
        MermaidSandbox.computedInlineHeight(
            naturalWidth: naturalSize.width,
            naturalHeight: naturalSize.height,
            containerWidth: measuredWidth
        )
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
        Group {
            if renderFailed {
                syntaxFallbackView(shape: shape)
            } else {
                ZStack(alignment: .topTrailing) {
                    #if canImport(UIKit) && canImport(WebKit)
                    MermaidWebView(
                        source: source,
                        svgOverride: renderedSVG,
                        isDark: isDark,
                        interactiveZoom: false,
                        surfaceColor: UIColor(palette.bgElevated),
                        onReady: { svg, width, height in
                            if renderedSVG == nil {
                                renderedSVG = svg
                            }
                            if width > 0, height > 0 {
                                naturalSize = CGSize(width: width, height: height)
                            }
                            MermaidSVGCache.shared.set(
                                source: source,
                                isDark: isDark,
                                svg: svg,
                                width: width,
                                height: height
                            )
                        },
                        onError: {
                            renderFailed = true
                        }
                    )
                    .frame(maxWidth: .infinity)
                    .frame(height: inlineHeight)
                    .opacity(renderedSVG == nil ? 0.01 : 1.0)
                    .allowsHitTesting(false)
                    #else
                    syntaxFallbackView(shape: shape)
                    #endif

                    if renderedSVG == nil {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.mini)
                            Text("Rendering diagram…")
                                .font(.caption)
                                .foregroundStyle(palette.inkSecondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        Button {
                            PitchforkHaptics.selection()
                            showLightbox = true
                        } label: {
                            Image(systemName: "arrow.up.left.and.arrow.down.right")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(palette.inkSecondary)
                                .frame(width: 24, height: 24)
                                .background(palette.surface.opacity(0.84), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .strokeBorder(palette.line, lineWidth: 0.5)
                                )
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Zoom diagram")
                        .accessibilityIdentifier("mermaid-zoom-button")
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: inlineHeight)
                .background(palette.bgElevated, in: shape)
                .clipShape(shape)
                .overlay(shape.strokeBorder(palette.lineStrong, lineWidth: 0.5))
                .contentShape(shape)
                .onTapGesture {
                    guard renderedSVG != nil else { return }
                    PitchforkHaptics.selection()
                    showLightbox = true
                }
                .accessibilityIdentifier("inline-mermaid-card")
            }
        }
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { newWidth in
            if abs(newWidth - measuredWidth) > 1 {
                measuredWidth = newWidth
            }
        }
        .onAppear {
            hydrateFromCache()
        }
        .onChange(of: isDark) { _, _ in
            renderedSVG = nil
            renderFailed = false
            hydrateFromCache()
        }
        .onChange(of: source) { _, _ in
            renderedSVG = nil
            renderFailed = false
            hydrateFromCache()
        }
        .fullScreenCover(isPresented: $showLightbox) {
            MermaidLightboxView(source: source, initialSVG: renderedSVG)
                .environment(\.palette, palette)
        }
    }

    private func hydrateFromCache() {
        if let cached = MermaidSVGCache.shared.get(source: source, isDark: isDark) {
            renderedSVG = cached.svg
            naturalSize = CGSize(width: cached.width, height: cached.height)
            renderFailed = false
        }
    }

    private func syntaxFallbackView(shape: RoundedRectangle) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("mermaid")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(palette.inkSecondary)
                Spacer()
                Text("Syntax issue")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(palette.surface.opacity(0.6))
            .overlay(alignment: .bottom) {
                Rectangle().fill(palette.line).frame(height: 0.5)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                Text(source)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(palette.bgElevated, in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(palette.lineStrong, lineWidth: 0.5))
        .accessibilityIdentifier("inline-mermaid-fallback")
    }
}

/// Full-screen pinch-to-zoom + pan diagram lightbox matched to Studio Dark / Studio Light,
/// with `>= 44pt` close, `Source` / `Diagram` toggle, and `Copy` source controls.
struct MermaidLightboxView: View {
    let source: String
    let initialSVG: String?
    var initialShowSource: Bool = false

    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette
    @State private var svg: String?
    @State private var showSource: Bool
    @State private var renderFailed = false
    @State private var copied = false
    @State private var copyResetTask: Task<Void, Never>?

    init(source: String, initialSVG: String?, initialShowSource: Bool = false) {
        self.source = source
        self.initialSVG = initialSVG
        self.initialShowSource = initialShowSource
        self._svg = State(initialValue: initialSVG)
        self._showSource = State(initialValue: initialShowSource)
    }

    private var stageBackground: Color {
        palette.isDark
            ? Color(red: 0.051, green: 0.055, blue: 0.067) // #0D0E11
            : palette.bg
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    PitchforkHaptics.selection()
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showSource.toggle()
                    }
                } label: {
                    Text(showSource ? "Diagram" : "Source")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .padding(.horizontal, 12)
                        .frame(minWidth: 44, minHeight: 44)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(showSource ? "Show rendered diagram" : "View Mermaid source")
                .accessibilityIdentifier("mermaid-lightbox-source-toggle")

                Spacer(minLength: 8)

                Button {
                    PitchforkHaptics.selection()
                    #if canImport(UIKit)
                    UIPasteboard.general.string = source
                    #endif
                    copied = true
                    copyResetTask?.cancel()
                    copyResetTask = Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.5))
                        guard !Task.isCancelled else { return }
                        copied = false
                    }
                } label: {
                    Text(copied ? "Copied" : "Copy")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.horizontal, 12)
                        .frame(minWidth: 44, minHeight: 44)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy Mermaid source")
                .accessibilityIdentifier("mermaid-lightbox-copy")

                Button {
                    PitchforkHaptics.selection()
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.ink)
                        .frame(width: 44, height: 44)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.75)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close diagram viewer")
                .accessibilityIdentifier("mermaid-lightbox-close")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(palette.bgElevated)
            .overlay(alignment: .bottom) {
                Rectangle().fill(palette.line).frame(height: 0.5)
            }

            Group {
                if showSource || renderFailed {
                    ScrollView([.horizontal, .vertical], showsIndicators: true) {
                        #if canImport(UIKit)
                        SelectableTextView(
                            text: source,
                            font: UIFont.monospacedSystemFont(ofSize: 13, weight: .regular),
                            textColor: UIColor(palette.ink),
                            lineSpacing: 2.0,
                            wrapsLines: false,
                            fillsProposedWidth: false,
                            textContainerInset: UIEdgeInsets(top: 18, left: 18, bottom: 18, right: 18),
                            tintColor: UIColor(palette.accent),
                            contentKey: "\(palette.isDark ? "dark" : "light")|mmd-lb-src|\(source)"
                        )
                        #else
                        Text(source)
                            .font(.system(.callout, design: .monospaced))
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                            .padding(18)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        #endif
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(stageBackground)
                } else {
                    #if canImport(UIKit) && canImport(WebKit)
                    ZStack {
                        MermaidWebView(
                            source: source,
                            svgOverride: svg,
                            isDark: palette.isDark,
                            interactiveZoom: true,
                            surfaceColor: UIColor(stageBackground),
                            onReady: { rendered, width, height in
                                svg = rendered
                                MermaidSVGCache.shared.set(
                                    source: source,
                                    isDark: palette.isDark,
                                    svg: rendered,
                                    width: width,
                                    height: height
                                )
                            },
                            onError: {
                                renderFailed = true
                            }
                        )
                        if svg == nil {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text("Rendering diagram…")
                                    .font(.subheadline)
                                    .foregroundStyle(palette.inkSecondary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(stageBackground)
                    #else
                    Text("Preview available on iOS")
                        .font(.subheadline)
                        .foregroundStyle(palette.inkSecondary)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(stageBackground)
                    #endif
                }
            }
        }
        .background(stageBackground.ignoresSafeArea())
        .onDisappear {
            copyResetTask?.cancel()
            copyResetTask = nil
        }
        .accessibilityIdentifier("mermaid-lightbox")
    }
}

// MARK: - Hardened Zero-Network WKWebView

#if canImport(UIKit) && canImport(WebKit)
@MainActor
private final class WeakMermaidMessageHandler: NSObject, WKScriptMessageHandler {
    weak var owner: MermaidWebView.Coordinator?

    init(owner: MermaidWebView.Coordinator) {
        self.owner = owner
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        owner?.handleScriptMessage(message)
    }
}

struct MermaidWebView: UIViewRepresentable {
    let source: String
    let svgOverride: String?
    let isDark: Bool
    let interactiveZoom: Bool
    let surfaceColor: UIColor
    var onReady: ((String, CGFloat, CGFloat) -> Void)? = nil
    var onError: (() -> Void)? = nil

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        let proxy = WeakMermaidMessageHandler(owner: context.coordinator)
        controller.add(proxy, name: MermaidSandbox.messageHandlerName)
        // Always inject bundled offline mermaid.min.js so reused WKWebViews can render
        // cleanly if svgOverride is later removed or source/theme changes.
        if let runtimeScript = MermaidRuntime.scriptSource() {
            let userScript = WKUserScript(
                source: runtimeScript,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            controller.addUserScript(userScript)
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController = controller

        let view = WKWebView(frame: .zero, configuration: config)
        view.isOpaque = false
        view.backgroundColor = surfaceColor
        view.scrollView.backgroundColor = surfaceColor
        view.scrollView.bounces = interactiveZoom
        view.scrollView.bouncesZoom = interactiveZoom
        view.scrollView.isScrollEnabled = interactiveZoom
        view.scrollView.minimumZoomScale = interactiveZoom ? 0.5 : 1.0
        view.scrollView.maximumZoomScale = interactiveZoom ? 5.0 : 1.0
        view.scrollView.showsHorizontalScrollIndicator = false
        view.scrollView.showsVerticalScrollIndicator = false
        view.isMultipleTouchEnabled = interactiveZoom
        view.navigationDelegate = context.coordinator

        if interactiveZoom {
            let doubleTap = UITapGestureRecognizer(
                target: context.coordinator,
                action: #selector(Coordinator.handleDoubleTap(_:))
            )
            doubleTap.numberOfTapsRequired = 2
            view.scrollView.addGestureRecognizer(doubleTap)
        }

        context.coordinator.webView = view
        context.coordinator.loadIfNeeded(source: source, svgOverride: svgOverride, isDark: isDark, interactiveZoom: interactiveZoom, into: view)
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.parent = self
        if uiView.backgroundColor != surfaceColor {
            uiView.backgroundColor = surfaceColor
            uiView.scrollView.backgroundColor = surfaceColor
        }
        context.coordinator.loadIfNeeded(source: source, svgOverride: svgOverride, isDark: isDark, interactiveZoom: interactiveZoom, into: uiView)
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.stopLoading()
        uiView.configuration.userContentController.removeAllUserScripts()
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: MermaidSandbox.messageHandlerName)
        uiView.navigationDelegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var parent: MermaidWebView
        weak var webView: WKWebView?
        private var tracker = MermaidLoadTracker()

        init(parent: MermaidWebView) {
            self.parent = parent
        }

        func loadIfNeeded(
            source: String,
            svgOverride: String?,
            isDark: Bool,
            interactiveZoom: Bool,
            into webView: WKWebView
        ) {
            let action = tracker.decide(
                source: source,
                isDark: isDark,
                svgOverride: svgOverride,
                interactiveZoom: interactiveZoom
            )
            switch action {
            case .skip:
                return
            case .loadStatic(let svg):
                let html = MermaidSandbox.buildLightboxHTML(
                    svg: svg,
                    isDark: isDark,
                    interactiveZoom: interactiveZoom
                )
                webView.loadHTMLString(html, baseURL: nil)
            case .render(let rid):
                let html = MermaidSandbox.buildRenderHTML(
                    source: source,
                    isDark: isDark,
                    renderID: rid,
                    fillViewport: interactiveZoom
                )
                webView.loadHTMLString(html, baseURL: nil)
            }
        }

        func handleScriptMessage(_ message: WKScriptMessage) {
            guard message.name == MermaidSandbox.messageHandlerName,
                  let body = message.body as? [String: Any],
                  let type = body["type"] as? String else {
                return
            }
            let msgID = body["renderID"] as? String
            let msgIsDark = body["isDark"] as? Bool
            switch type {
            case "ready":
                guard let rawSVG = body["svg"] as? String,
                      let cleanSVG = MermaidSandbox.sanitizeSVG(rawSVG) else {
                    if tracker.acceptCallback(renderID: msgID, isDark: msgIsDark, deliveredSVG: nil) {
                        parent.onError?()
                    }
                    return
                }
                guard tracker.acceptCallback(renderID: msgID, isDark: msgIsDark, deliveredSVG: cleanSVG) else {
                    return
                }
                let width = CGFloat((body["width"] as? Double) ?? Double((body["width"] as? Int) ?? 320))
                let height = CGFloat((body["height"] as? Double) ?? Double((body["height"] as? Int) ?? 180))
                parent.onReady?(cleanSVG, width, height)
            case "error":
                guard tracker.acceptCallback(renderID: msgID, isDark: msgIsDark, deliveredSVG: nil) else {
                    return
                }
                parent.onError?()
            default:
                break
            }
        }

        @objc func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
            guard let scrollView = gesture.view as? UIScrollView else { return }
            if scrollView.zoomScale > 1.25 {
                scrollView.setZoomScale(1.0, animated: true)
            } else {
                let point = gesture.location(in: webView)
                let targetScale: CGFloat = 2.2
                let width = scrollView.bounds.width / targetScale
                let height = scrollView.bounds.height / targetScale
                let rect = CGRect(x: point.x - width / 2, y: point.y - height / 2, width: width, height: height)
                scrollView.zoom(to: rect, animated: true)
            }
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
