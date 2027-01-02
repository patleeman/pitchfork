import SwiftUI
#if canImport(UIKit)
import UIKit
#endif
#if canImport(WebKit)
import WebKit
#endif

/// Best-effort Tier-B sandboxed extension panel host using a `.nonPersistent()` `WKWebView`
/// with strict zero-network CSP (`connect-src 'none'`), zero bearer tokens in the WebView or URL,
/// nonce-scoped `pf-panel-rpc/v1` `WKScriptMessageHandler`, mount/connection identity binding,
/// live dark/light theme sync, and a prominent fallback view button.
public struct ExtensionPanelScreen: View {
    public let extId: String
    public let panelId: String
    public let initialTitle: String
    public let fallbackViewId: String?

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @Environment(\.openURL) private var openURL

    @State private var rawHTML: String?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var mountToken = UUID()
    @State private var pendingExternalURL: URL?

    public init(extId: String, panelId: String, initialTitle: String, fallbackViewId: String? = nil) {
        self.extId = extId
        self.panelId = panelId
        self.initialTitle = initialTitle
        self.fallbackViewId = fallbackViewId
    }

    private var trailingPad: CGFloat {
        foldedTrailingInset > 0 ? foldedTrailingInset : (posture == .folded ? 12 : 16)
    }

    private var manifest: ExtensionManifest? {
        store.extensionsList.first(where: { $0.id == extId })
    }

    private var resolvedFallbackViewId: String? {
        fallbackViewId ?? manifest?.preferredFallbackViewId
    }

    private var orbitThemeVars: [String: String] {
        if palette.isDark {
            return [
                "--orbit-bg": "#111214",
                "--orbit-surface": "#1e1f23",
                "--orbit-text": "#eff1f6",
                "--orbit-muted": "#b0b4bc",
                "--orbit-border": "#2c2f36",
                "--orbit-accent": "#7da8f0",
            ]
        }
        return [
            "--orbit-bg": "#fafafa",
            "--orbit-surface": "#f2f3f5",
            "--orbit-text": "#17191d",
            "--orbit-muted": "#5d6470",
            "--orbit-border": "#dfe3ea",
            "--orbit-accent": "#2f6fe4",
        ]
    }

    public var body: some View {
        VStack(spacing: 0) {
            panelHeader

            if let pendingExternalURL {
                externalConfirmBar(pendingExternalURL)
            }

            if loading && rawHTML == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading sandboxed panel…")
                        .font(.subheadline)
                        .foregroundStyle(palette.inkMuted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let errorMessage, rawHTML == nil {
                fallbackErrorView(message: errorMessage)
            } else if let rawHTML {
                #if canImport(UIKit) && canImport(WebKit)
                ExtensionPanelWebView(
                    extId: extId,
                    rawHTML: rawHTML,
                    mountToken: mountToken,
                    themeModeName: palette.isDark ? "dark" : "light",
                    themeVars: orbitThemeVars,
                    updateSeq: store.extensionUpdateSeq,
                    lastUpdatedExtId: store.lastExtensionUpdatedId,
                    store: store,
                    capabilities: manifest?.capabilities,
                    onOpenFallback: {
                        openFallbackView()
                    },
                    onRequestExternalURL: { url in
                        pendingExternalURL = url
                    }
                )
                .id(mountToken)
                #else
                fallbackErrorView(message: "Sandboxed web panels require WebKit on iOS.")
                #endif
            }
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle(ExtensionTextSanitizer.sanitize(initialTitle))
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .task(id: "\(extId)/\(panelId)") {
            await loadPanel()
        }
    }

    private var panelHeader: some View {
        HStack(spacing: 8) {
            Label("Sandboxed", systemImage: "lock.shield")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(palette.inkSecondary)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(palette.surface, in: Capsule())
                .overlay(
                    Capsule().strokeBorder(palette.line, lineWidth: 0.75)
                )

            Spacer(minLength: 6)

            if resolvedFallbackViewId != nil {
                Button {
                    openFallbackView()
                } label: {
                    Text("Fallback view")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .background(palette.accentSoft, in: Capsule())
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }

            Button {
                Task { await loadPanel() }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.inkSecondary)
                    .frame(width: 44, height: 44)
                    .background(palette.surface, in: Circle())
                    .overlay(Circle().strokeBorder(palette.line, lineWidth: 0.75))
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(loading)
            .accessibilityLabel("Refresh panel")
        }
        .padding(.leading, 14)
        .padding(.trailing, trailingPad)
        .padding(.vertical, 4)
        .background(palette.bgElevated)
        .overlay(alignment: .bottom) {
            Divider().overlay(palette.line)
        }
    }

    private func externalConfirmBar(_ url: URL) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Open external link?")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.ink)
            Text(url.absoluteString)
                .font(.caption2.monospaced())
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(2)
            HStack(spacing: 10) {
                Button("Open") {
                    openURL(url)
                    pendingExternalURL = nil
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.accent)
                .frame(minHeight: 36)
                Button("Cancel") {
                    pendingExternalURL = nil
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.inkMuted)
                .frame(minHeight: 36)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.surface)
        .overlay(alignment: .bottom) { Divider().overlay(palette.lineStrong) }
    }

    private func fallbackErrorView(message: String) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "shield.slash")
                .font(.title)
                .foregroundStyle(palette.warning)
            Text(ExtensionTextSanitizer.sanitize(message))
                .font(.subheadline)
                .foregroundStyle(palette.inkSecondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
            if resolvedFallbackViewId != nil {
                Button("Open Fallback View") {
                    openFallbackView()
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.isDark ? Color.black : Color.white)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .background(palette.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func openFallbackView() {
        guard let viewId = resolvedFallbackViewId else { return }
        duoNav.pushLibrary(.extensionView(extId: extId, viewId: viewId, title: "\(initialTitle) (View)"), on: store.selectedTab)
    }

    private func loadPanel() async {
        loading = true
        defer { loading = false }
        do {
            let html = try await store.loadExtensionPanelHtml(extId: extId, panelId: panelId)
            rawHTML = html
            mountToken = UUID()
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

#if canImport(UIKit) && canImport(WebKit)
struct ExtensionPanelWebView: UIViewRepresentable {
    let extId: String
    let rawHTML: String
    let mountToken: UUID
    let themeModeName: String
    let themeVars: [String: String]
    let updateSeq: Int
    let lastUpdatedExtId: String
    let store: PitchforkStore
    let capabilities: [String]?
    let onOpenFallback: () -> Void
    let onRequestExternalURL: (URL) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let contentController = WKUserContentController()
        let weakHandler = WeakScriptMessageHandler(context.coordinator)
        contentController.add(weakHandler, name: PanelRpcBridge.handlerName)
        config.userContentController = contentController

        let view = WKWebView(frame: .zero, configuration: config)
        view.isOpaque = true
        view.navigationDelegate = context.coordinator
        context.coordinator.webView = view
        context.coordinator.connectionGen = store.connectionGeneration
        let wrapped = PanelRpcBridge.wrapPanelHTML(
            rawHTML,
            nonce: context.coordinator.channelNonce,
            themeVars: themeVars
        )
        view.loadHTMLString(wrapped, baseURL: nil)
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.parent = self
        if context.coordinator.lastThemeMode != themeModeName {
            context.coordinator.lastThemeMode = themeModeName
            context.coordinator.pushEvent(name: "theme", data: [
                "mode": themeModeName,
                "vars": themeVars,
            ])
        }
        if context.coordinator.lastUpdateSeq != updateSeq {
            context.coordinator.lastUpdateSeq = updateSeq
            if lastUpdatedExtId == "*" || lastUpdatedExtId == extId {
                context.coordinator.pushEvent(name: "update", data: [
                    "extensionId": lastUpdatedExtId,
                    "seq": updateSeq,
                ])
            }
        }
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.disposed = true
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: PanelRpcBridge.handlerName)
        coordinator.webView = nil
    }

    @MainActor
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var parent: ExtensionPanelWebView
        let channelNonce: String = PanelRpcBridge.generateNonce()
        var connectionGen: UInt64 = 0
        var lastThemeMode: String
        var lastUpdateSeq: Int
        var disposed = false
        weak var webView: WKWebView?

        init(parent: ExtensionPanelWebView) {
            self.parent = parent
            self.lastThemeMode = parent.themeModeName
            self.lastUpdateSeq = parent.updateSeq
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard !disposed, message.name == PanelRpcBridge.handlerName else { return }
            // Verify frame is main frame and connection identity has not switched.
            guard message.frameInfo.isMainFrame,
                  parent.store.connectionGeneration == connectionGen
            else { return }

            let checked = PanelRpcBridge.validateRequest(message.body, expectedNonce: channelNonce)
            switch checked {
            case .error(let code, let msg, let id):
                // Never echo the secret channelNonce back to unauthenticated envelopes.
                if code == "bad_envelope" || code == "bad_protocol" || code == "bad_nonce" {
                    return
                }
                if let id { sendError(id: id, code: code, message: msg) }
                return
            case .ok(let req):
                let expectedMount = parent.mountToken
                let expectedConn = connectionGen
                let expectedExtId = parent.extId
                let expectedCaps = parent.capabilities
                Task { [weak self] in
                    guard let self else { return }
                    // Guard at queued Task entry BEFORE dispatching any client/network/action call.
                    await PanelRpcBridge.runIfMountActive(
                        isActive: { self.isMountValid(mount: expectedMount, conn: expectedConn) },
                        operation: {
                            await self.handleRequest(
                                req,
                                expectedMount: expectedMount,
                                expectedConn: expectedConn,
                                expectedExtId: expectedExtId,
                                expectedCaps: expectedCaps
                            )
                        }
                    )
                }
            }
        }

        private func isMountValid(mount: UUID, conn: UInt64) -> Bool {
            PanelRpcBridge.isMountActive(
                disposed: disposed,
                hasWebView: webView != nil,
                currentMount: parent.mountToken,
                expectedMount: mount,
                currentConnection: parent.store.connectionGeneration,
                expectedConnection: conn
            )
        }

        private func handleRequest(
            _ req: PanelRpcBridge.ValidatedRequest,
            expectedMount: UUID,
            expectedConn: UInt64,
            expectedExtId: String,
            expectedCaps: [String]?
        ) async {
            // Guard at queued Task entry BEFORE dispatching any client/network/action call.
            guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
            let params = req.paramsObject
            switch req.method {
            case "theme.get":
                sendResult(id: req.id, result: [
                    "mode": parent.themeModeName,
                    "vars": parent.themeVars,
                ])
            case "toast":
                let msg = ExtensionTextSanitizer.sanitize(params["message"] as? String ?? "")
                if !msg.isEmpty { parent.store.showToast(msg) }
                sendResult(id: req.id, result: ["ok": true])
            case "nav.openFallbackView":
                parent.onOpenFallback()
                sendResult(id: req.id, result: ["opened": true])
            case "nav.openExternalUrl":
                guard let raw = params["url"] as? String,
                      let safeURL = PanelRpcBridge.validateExternalHTTPSURL(raw)
                else {
                    sendError(id: req.id, code: "forbidden", message: "Only https:// URLs may be opened")
                    return
                }
                parent.onRequestExternalURL(safeURL)
                sendResult(id: req.id, result: ["pendingConfirmation": true, "url": safeURL.absoluteString])
            case "view.get":
                guard PanelRpcBridge.canInvoke(method: "view.get", capabilities: expectedCaps) else {
                    sendError(id: req.id, code: "forbidden", message: "Extension lacks ui:slots or ui:web-panel capability")
                    return
                }
                guard let viewId = (params["viewId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      PanelRpcBridge.isValidIdentifier(viewId)
                else {
                    sendError(id: req.id, code: "bad_params", message: "Invalid viewId")
                    return
                }
                do {
                    let payload = try await parent.store.loadExtensionView(extId: expectedExtId, viewId: viewId)
                    guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
                    let encoded = try JSONEncoder().encode(payload)
                    let jsonObj = (try? JSONSerialization.jsonObject(with: encoded)) ?? [:]
                    sendResult(id: req.id, result: jsonObj)
                } catch {
                    guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
                    sendError(id: req.id, code: "host_error", message: error.localizedDescription)
                }
            case "action.invoke", "action.run":
                guard PanelRpcBridge.canInvoke(method: req.method, capabilities: expectedCaps) else {
                    sendError(id: req.id, code: "forbidden", message: "Extension lacks ui:slots or ui:web-panel capability")
                    return
                }
                guard let actionId = (params["actionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      PanelRpcBridge.isValidIdentifier(actionId)
                else {
                    sendError(id: req.id, code: "bad_params", message: "Invalid actionId")
                    return
                }
                let actionPayload = (params["payload"] as? [String: Any]) ?? [:]
                let actionData = (try? JSONSerialization.data(withJSONObject: actionPayload)) ?? Data("{}".utf8)
                do {
                    let res = try await parent.store.invokeExtensionAction(extId: expectedExtId, actionId: actionId, payloadData: actionData)
                    guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
                    let encoded = try JSONEncoder().encode(res)
                    let jsonObj = (try? JSONSerialization.jsonObject(with: encoded)) ?? ["ok": res.ok]
                    sendResult(id: req.id, result: jsonObj)
                } catch {
                    guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
                    sendError(id: req.id, code: "host_error", message: error.localizedDescription)
                }
            case "route.fetch":
                guard PanelRpcBridge.canInvoke(method: "route.fetch", capabilities: expectedCaps) else {
                    sendError(id: req.id, code: "forbidden", message: "Extension lacks routes:private capability")
                    return
                }
                let method = (params["method"] as? String) ?? "GET"
                let subPath = (params["subPath"] as? String) ?? ""
                guard PanelRpcBridge.validateRouteSubPath(subPath, extId: expectedExtId) != nil else {
                    sendError(id: req.id, code: "forbidden", message: "Route path must stay inside /ext/\(expectedExtId)/")
                    return
                }
                let bodyData: Data?
                if let rawBody = params["body"], JSONSerialization.isValidJSONObject(rawBody) {
                    bodyData = try? JSONSerialization.data(withJSONObject: rawBody)
                } else {
                    bodyData = nil
                }
                do {
                    let res = try await parent.store.extensionRouteFetch(extId: expectedExtId, method: method, subPath: subPath, bodyData: bodyData)
                    guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
                    let parsedBody: Any
                    if res.bodyData.isEmpty {
                        parsedBody = NSNull()
                    } else if let obj = try? JSONSerialization.jsonObject(with: res.bodyData) {
                        parsedBody = obj
                    } else {
                        parsedBody = String(data: res.bodyData, encoding: .utf8) ?? ""
                    }
                    sendResult(id: req.id, result: [
                        "ok": res.ok,
                        "status": res.status,
                        "body": parsedBody,
                    ])
                } catch {
                    guard isMountValid(mount: expectedMount, conn: expectedConn) else { return }
                    sendError(id: req.id, code: "host_error", message: error.localizedDescription)
                }
            default:
                sendError(id: req.id, code: "method_not_allowed", message: "Method is not allowlisted")
            }
        }

        private func dispatchJSON(_ payload: [String: Any]) {
            guard !disposed,
                  let webView,
                  JSONSerialization.isValidJSONObject(payload),
                  let data = try? JSONSerialization.data(withJSONObject: payload),
                  let json = String(data: data, encoding: .utf8)
            else { return }
            webView.evaluateJavaScript("window.__pfPanelReceive && window.__pfPanelReceive(\(json));", completionHandler: nil)
        }

        private func sendResult(id: String, result: Any) {
            dispatchJSON([
                "protocol": PanelRpcBridge.protocolName,
                "nonce": channelNonce,
                "id": id,
                "ok": true,
                "result": result,
            ])
        }

        private func sendError(id: String, code: String, message: String) {
            dispatchJSON([
                "protocol": PanelRpcBridge.protocolName,
                "nonce": channelNonce,
                "id": id,
                "ok": false,
                "error": ["code": code, "message": message],
            ])
        }

        func pushEvent(name: String, data: [String: Any]) {
            dispatchJSON([
                "protocol": PanelRpcBridge.protocolName,
                "nonce": channelNonce,
                "event": name,
                "data": data,
            ])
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
            if url.absoluteString.lowercased() == "about:blank" || url.scheme?.lowercased() == "about" {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }
    }
}
#endif
