import Foundation
import Security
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
    /// Strict Content-Security-Policy unified with Desktop (`@pitchfork/core` `STRICT_PANEL_CSP`).
    /// Blocks all network requests, external frames, objects, form actions, and base-URI hijacks.
    public static let cspPolicy =
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';"

    private static let cspMetaTag = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(cspPolicy)\">"

    private static let fullDocumentRegex = try? NSRegularExpression(
        pattern: #"(?:<!doctype\b|<html\b)"#,
        options: [.caseInsensitive]
    )

    private static let metaCSPEquivRegex = try? NSRegularExpression(
        pattern: #"\bhttp-equiv\s*=\s*(?:"\s*(?:content-security-policy|refresh)\s*"|'\s*(?:content-security-policy|refresh)\s*'|(?:content-security-policy|refresh)(?=[\s/>]))"#,
        options: [.caseInsensitive]
    )

    private static let leadingDoctypeRegex = try? NSRegularExpression(
        pattern: #"^\s*<!doctype\b[^>]*>"#,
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

    /// Strips any existing CSP/refresh `<meta>` and `<base>` tags (and existing viewport `<meta>` tags
    /// when `viewportWidth` is supplied), then UNCONDITIONALLY prepends a synthetic `<head>` with the
    /// strict CSP policy at byte 0 before any untrusted comments, scripts, or markup.
    public static func wrap(_ rawHTML: String, viewportWidth: Double? = nil, containerWidth: Double? = nil) -> String {
        let overrideViewport = (viewportWidth ?? 0) > 0 ? viewportWidth : nil
        let injectedViewportTag = overrideViewport.map { viewportMetaTag(viewportWidth: $0, containerWidth: containerWidth) }
        let sanitized = stripUntrustedAndViewportTags(in: rawHTML, stripViewport: overrideViewport != nil)

        let fullRange = NSRange(sanitized.startIndex..., in: sanitized)
        let isFullDocument = fullDocumentRegex?.firstMatch(in: sanitized, options: [], range: fullRange) != nil

        if isFullDocument {
            let bodyContent: String
            if let docMatch = leadingDoctypeRegex?.firstMatch(in: sanitized, options: [], range: fullRange),
               let swiftRange = Range(docMatch.range, in: sanitized) {
                bodyContent = String(sanitized[swiftRange.upperBound...])
            } else {
                bodyContent = sanitized
            }
            let vpLine = injectedViewportTag.map { "\n\($0)" } ?? ""
            return "<!doctype html><head>\(cspMetaTag)\(vpLine)</head>\n\(bodyContent)"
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

// MARK: - Tier-B `pf-panel-rpc/v1` Bridge Protocol

public enum PanelRpcBridge {
    public static let protocolName = "pf-panel-rpc/v1"
    public static let handlerName = "pitchforkPanelBridge"
    public static let maxBytes = 256 * 1024

    public static let allowedMethods: Set<String> = [
        "view.get",
        "action.invoke",
        "action.run",
        "route.fetch",
        "nav.openFallbackView",
        "nav.openExternalUrl",
        "theme.get",
        "toast",
    ]

    private static let allowedThemeVars: Set<String> = [
        "--orbit-bg",
        "--orbit-surface",
        "--orbit-text",
        "--orbit-muted",
        "--orbit-border",
        "--orbit-accent",
    ]

    public struct ValidatedRequest: Sendable, Equatable {
        public let id: String
        public let method: String
        public let paramsJSON: String

        public var paramsObject: [String: Any] {
            guard let data = paramsJSON.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return [:] }
            return obj
        }
    }

    public enum ValidationResult: Sendable, Equatable {
        case ok(ValidatedRequest)
        case error(code: String, message: String, id: String?)
    }

    /// Generates a 128-bit cryptographic random hex nonce for a single WKWebView mount.
    public static func generateNonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status != errSecSuccess {
            for idx in bytes.indices {
                bytes[idx] = UInt8.random(in: 0...255)
            }
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Sanitizes CSS custom property values before injecting into panel `<style>`.
    public static func sanitizeCSSValue(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let blocked = [";", "<", ">", "{", "}", "\\", "/"]
        if blocked.contains(where: { trimmed.contains($0) }) { return nil }
        let lower = trimmed.lowercased()
        if lower.contains("url(") || lower.contains("expression(") { return nil }
        return trimmed
    }

    /// Validates incoming `WKScriptMessage` body against protocol, mount nonce, size cap, and allowlist.
    public static func validateRequest(_ raw: Any, expectedNonce: String) -> ValidationResult {
        guard let msg = raw as? [String: Any] else {
            return .error(code: "bad_envelope", message: "RPC message must be an object", id: nil)
        }
        let reqId = msg["id"] as? String
        guard (msg["protocol"] as? String) == protocolName else {
            return .error(code: "bad_protocol", message: "Unsupported panel RPC protocol", id: reqId)
        }
        guard !expectedNonce.isEmpty, let nonce = msg["nonce"] as? String, nonce == expectedNonce else {
            return .error(code: "bad_nonce", message: "Invalid panel channel nonce", id: reqId)
        }
        guard let id = reqId, !id.isEmpty, id.count <= 128 else {
            return .error(code: "bad_id", message: "RPC request id must be a non-empty string", id: nil)
        }
        guard JSONSerialization.isValidJSONObject(msg),
              let encoded = try? JSONSerialization.data(withJSONObject: msg)
        else {
            return .error(code: "bad_payload", message: "RPC payload is not serializable", id: id)
        }
        guard encoded.count <= maxBytes else {
            return .error(code: "payload_too_large", message: "RPC payload exceeds \(maxBytes) bytes", id: id)
        }
        guard let method = msg["method"] as? String, allowedMethods.contains(method) else {
            return .error(code: "method_not_allowed", message: "Method is not allowlisted", id: id)
        }
        let paramsJSON: String
        if let params = msg["params"] {
            guard let paramsObj = params as? [String: Any],
                  JSONSerialization.isValidJSONObject(paramsObj),
                  let data = try? JSONSerialization.data(withJSONObject: paramsObj),
                  let text = String(data: data, encoding: .utf8)
            else {
                return .error(code: "bad_params", message: "RPC params must be an object", id: id)
            }
            paramsJSON = text
        } else {
            paramsJSON = "{}"
        }
        return .ok(ValidatedRequest(id: id, method: method, paramsJSON: paramsJSON))
    }

    /// Fail-closed mount & connection validity check enforced both at queued Task entry
    /// (before any network/action dispatch) and again post-await (before replying to JS).
    public static func isMountActive(
        disposed: Bool,
        hasWebView: Bool,
        currentMount: UUID,
        expectedMount: UUID,
        currentConnection: UInt64,
        expectedConnection: UInt64
    ) -> Bool {
        !disposed && hasWebView && currentMount == expectedMount && currentConnection == expectedConnection
    }

    /// Runs `operation` only when the captured mount and connection are still active at entry.
    @MainActor
    @discardableResult
    public static func runIfMountActive(
        isActive: () -> Bool,
        operation: () async -> Void
    ) async -> Bool {
        guard isActive() else { return false }
        await operation()
        return true
    }

    /// Validates untrusted identifiers (`viewId`, `actionId`) passed over the panel RPC bridge.
    public static func isValidIdentifier(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw != ".", !raw.contains("..") else { return false }
        return raw.range(of: #"^[a-zA-Z0-9._-]{1,128}$"#, options: .regularExpression) != nil
    }

    /// Fail-closed capability gate matching Desktop `ExtensionPanelTab.tsx`.
    public static func canInvoke(method: String, capabilities: [String]?) -> Bool {
        guard let capabilities, !capabilities.isEmpty else { return false }
        let caps = Set(capabilities)
        switch method {
        case "view.get", "action.invoke", "action.run":
            return caps.contains("ui:slots") || caps.contains("ui:web-panel")
        case "route.fetch":
            return caps.contains("routes:private") || caps.contains("routes:public")
        default:
            return true
        }
    }

    /// Validates canonical `/ext/<extId>/<subPath>` scoping so panels cannot escape their namespace.
    public static func validateRouteSubPath(_ subPath: String, extId: String) -> String? {
        guard !extId.isEmpty,
              extId.range(of: #"^[a-z0-9][a-z0-9_-]{0,47}$"#, options: .regularExpression) != nil
        else { return nil }

        let trimmed = subPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"),
              !trimmed.hasPrefix("//"),
              !trimmed.contains("\\"),
              !trimmed.contains("\0")
        else { return nil }

        let lower = trimmed.lowercased()
        if trimmed.contains("..")
            || lower.contains("%2e")
            || lower.contains("%2f")
            || lower.contains("%5c")
            || lower.contains("%00") {
            return nil
        }

        // Split path from query/fragment before normalizing so query values don't break path check.
        let cutIdx = trimmed.firstIndex(where: { $0 == "?" || $0 == "#" }) ?? trimmed.endIndex
        let pathPart = String(trimmed[..<cutIdx])
        let suffix = String(trimmed[cutIdx...])
        guard let decoded = pathPart.removingPercentEncoding,
              !decoded.contains(".."),
              !decoded.contains("\\"),
              !decoded.contains("\0"),
              !decoded.hasPrefix("//")
        else { return nil }

        let base = URL(string: "http://local.invalid")!
        let expectedPrefix = "/ext/\(extId)/"
        guard let candidate = URL(string: "/ext/\(extId)\(pathPart)\(suffix)", relativeTo: base)?.standardized else {
            return nil
        }
        let resolvedPath = candidate.path
        guard resolvedPath == "/ext/\(extId)" || resolvedPath.hasPrefix(expectedPrefix) else {
            return nil
        }
        return "\(pathPart)\(suffix)"
    }

    /// Validates that an external link requested by a panel is strictly `https://`.
    public static func validateExternalHTTPSURL(_ raw: String) -> URL? {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme?.lowercased() == "https",
              url.host != nil
        else { return nil }
        return url
    }

    /// Builds the frozen `window.pitchfork` RPC stub injected after CSP meta and before author scripts.
    public static func buildStubScript(nonce: String) -> String {
        let safeNonce = (try? String(data: JSONSerialization.data(withJSONObject: [nonce]), encoding: .utf8)) ?? "[\"\"]"
        let nonceExpr = "\(safeNonce)[0]"
        return """
        (function(){
          var PROTO=\(protocolName.debugDescription);
          var NONCE=\(nonceExpr);
          var HANDLER=\(handlerName.debugDescription);
          var pending=new Map();
          var listeners=new Map();
          var seq=0;
          function applyTheme(vars){
            if(!vars||typeof vars!=='object')return;
            var root=document.documentElement;
            if(!root||!root.style)return;
            var keys=['--orbit-bg','--orbit-surface','--orbit-text','--orbit-muted','--orbit-border','--orbit-accent'];
            for(var i=0;i<keys.length;i++){
              var k=keys[i],v=vars[k];
              if(typeof v==='string'&&v&&!/[;<>{}\\\\/]|url\\s*\\(|expression\\s*\\(/i.test(v)){
                root.style.setProperty(k,v);
              }
            }
          }
          function receive(d){
            if(!d||typeof d!=='object'||d.protocol!==PROTO||d.nonce!==NONCE)return;
            if(typeof d.event==='string'){
              if(d.event==='theme'&&d.data&&d.data.vars){applyTheme(d.data.vars);}
              var list=listeners.get(d.event);
              if(list){list.forEach(function(fn){try{fn(d.data);}catch(_e){}});}
              return;
            }
            if(typeof d.id==='string'&&pending.has(d.id)){
              var entry=pending.get(d.id);
              pending.delete(d.id);
              clearTimeout(entry.timer);
              if(d.ok){entry.resolve(d.result);}
              else{entry.reject(new Error((d.error&&d.error.message)||'Panel RPC error'));}
            }
          }
          Object.defineProperty(window,'__pfPanelReceive',{value:receive,writable:false,configurable:false});
          function call(method,params){
            var bridge=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers[HANDLER];
            if(!bridge){return Promise.reject(new Error('Panel bridge unavailable'));}
            var id='rpc_'+(++seq);
            return new Promise(function(resolve,reject){
              var timer=setTimeout(function(){pending.delete(id);reject(new Error('Panel RPC timed out: '+method));},15000);
              pending.set(id,{resolve:resolve,reject:reject,timer:timer});
              bridge.postMessage({protocol:PROTO,nonce:NONCE,id:id,method:method,params:params||{}});
            });
          }
          function onEvent(name,fn){
            if(typeof fn!=='function')return function(){};
            var set=listeners.get(name);
            if(!set){set=new Set();listeners.set(name,set);}
            set.add(fn);
            return function(){set.delete(fn);};
          }
          var api=Object.freeze({
            protocol:PROTO,
            call:call,
            onEvent:onEvent,
            view:Object.freeze({get:function(viewId){return call('view.get',{viewId:viewId});}}),
            action:Object.freeze({
              invoke:function(actionId,payload){return call('action.invoke',{actionId:actionId,payload:payload||{}});},
              run:function(actionId,payload){return call('action.run',{actionId:actionId,payload:payload||{}});}
            }),
            route:Object.freeze({fetch:function(method,subPath,body){return call('route.fetch',{method:method,subPath:subPath,body:body});}}),
            nav:Object.freeze({
              openFallbackView:function(){return call('nav.openFallbackView',{});},
              openExternalUrl:function(url){return call('nav.openExternalUrl',{url:url});}
            }),
            toast:function(message){return call('toast',{message:String(message||'')});},
            theme:Object.freeze({get:function(){return call('theme.get',{});}})
          });
          try{Object.defineProperty(window,'pitchfork',{value:api,writable:false,configurable:false});}
          catch(_e){window.pitchfork=api;}
        })();
        """
    }

    /// Wraps untrusted Tier-B HTML with strict CSP, Orbit theme CSS vars, and `window.pitchfork` stub
    /// placed unconditionally inside our synthetic leading `<head>` BEFORE any untrusted comments/scripts.
    public static func wrapPanelHTML(_ rawHTML: String, nonce: String, themeVars: [String: String]) -> String {
        let stripped = SandboxedHTMLEmbed.wrap(rawHTML)
        let themeDecls = themeVars
            .filter { allowedThemeVars.contains($0.key) }
            .sorted(by: { $0.key < $1.key })
            .compactMap { pair -> String? in
                guard let clean = sanitizeCSSValue(pair.value) else { return nil }
                return "\(pair.key): \(clean);"
            }
            .joined(separator: " ")
        let themeTag = themeDecls.isEmpty ? "" : "<style data-pf-orbit-theme>:root { \(themeDecls) }</style>\n"
        let stubTag = "<script data-pf-panel-rpc>\(buildStubScript(nonce: nonce))</script>\n"
        let cspTag = "<meta http-equiv=\"Content-Security-Policy\" content=\"\(SandboxedHTMLEmbed.cspPolicy)\">"
        let prefix = "<!doctype html><head>\(cspTag)"
        if stripped.hasPrefix(prefix) {
            let tail = stripped.dropFirst(prefix.count)
            return "\(prefix)\n\(themeTag)\(stubTag)\(tail)"
        }
        return "<!doctype html><head>\(cspTag)\n\(themeTag)\(stubTag)</head>\n\(stripped)"
    }
}

#if canImport(WebKit)
/// Weak trampoline preventing retain cycles between `WKUserContentController` and Coordinators.
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?

    init(_ target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
#endif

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
