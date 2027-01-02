import XCTest
@testable import PitchforkMobile

final class ExtensionPhase2Tests: XCTestCase {
    func testManifestDecodingAndStatusHelpers() throws {
        let json = """
        {
          "id": "metrics-panel",
          "name": "Metrics Panel",
          "version": "1.2.0",
          "description": "Tier-B metrics dashboard",
          "source": "user",
          "loaded": true,
          "enabled": true,
          "approved": false,
          "capabilities": ["ui:web-panel", "ui:frontend", "routes:private"],
          "approvedCapabilities": ["routes:private"],
          "escalatedCapabilities": ["ui:web-panel", "ui:frontend"],
          "approvedHash": "sha256:0123456789abcdef0123456789abcdef",
          "manifestHash": "sha256:fedcba9876543210fedcba9876543210",
          "hookHealth": {
            "owner": "metrics-panel",
            "failures": 5,
            "consecutiveFailures": 5,
            "tripped": true,
            "lastError": "timeout"
          },
          "views": [{ "id": "fallback", "title": "Summary", "description": "Fallback", "kind": "kv" }],
          "panels": [{ "id": "live", "title": "Live", "asset": "panel.html", "fallbackViewId": "fallback" }],
          "commands": [{ "name": "metrics", "description": "Open metrics" }],
          "tools": [{ "name": "get_metrics", "description": "Read metrics", "supervisorOnly": false }],
          "routes": [{ "method": "GET", "path": "/health", "public": false }],
          "status": "escalation"
        }
        """.data(using: .utf8)!

        let ext = try JSONDecoder().decode(ExtensionManifest.self, from: json)
        XCTAssertTrue(ext.isUserExtension)
        XCTAssertTrue(ext.needsApproval)
        XCTAssertTrue(ext.hasEscalation)
        XCTAssertTrue(ext.hasTrippedHookBreaker)
        XCTAssertTrue(ext.isTierCFrontend)
        XCTAssertEqual(ext.preferredFallbackViewId, "fallback")
        XCTAssertEqual(ext.statusLabel, "Breaker tripped")
        XCTAssertEqual(ext.displayHashPrefix, "fedcba987654")
        XCTAssertEqual(ExtensionCapabilityRisk.classify("ui:frontend"), .high)
        XCTAssertEqual(ExtensionCapabilityRisk.classify("routes:public"), .high)
        XCTAssertEqual(ExtensionCapabilityRisk.classify("network:outbound"), .high)
        XCTAssertEqual(ExtensionCapabilityRisk.classify("ui:slots"), .low)
    }

    func testTextSanitizerStripsAnsiOscAndBidiControls() {
        let dirty = "\u{001B}[31mDanger\u{001B}[0m \u{001B}]0;title\u{0007}ok\u{202E}rtl\u{0000}\u{009B}2J"
        let clean = ExtensionTextSanitizer.sanitize(dirty)
        XCTAssertFalse(clean.contains("\u{001B}"))
        XCTAssertFalse(clean.contains("\u{202E}"))
        XCTAssertFalse(clean.contains("\u{0000}"))
        XCTAssertFalse(clean.contains("\u{009B}"))
        XCTAssertFalse(clean.contains("2J"))
        XCTAssertTrue(clean.contains("Danger"))
        XCTAssertTrue(clean.contains("ok"))
    }

    func testConfigSchemaParsingAndValidation() {
        let schema: JSONValue = .object([
            "type": .string("object"),
            "required": .array([.string("env"), .string("interval")]),
            "properties": .object([
                "env": .object([
                    "type": .string("string"),
                    "title": .string("Environment"),
                    "enum": .array([.string("prod"), .string("staging")]),
                ]),
                "interval": .object([
                    "type": .string("integer"),
                    "title": .string("Interval"),
                    "minimum": .number(10),
                    "maximum": .number(120),
                ]),
                "apiKey": .object([
                    "type": .string("string"),
                    "title": .string("API Key"),
                    "format": .string("password"),
                ]),
                "enabled": .object([
                    "type": .string("boolean"),
                    "title": .string("Enabled"),
                ]),
            ]),
        ])

        let fields = ExtensionConfigSchemaParser.parseFields(from: schema)
        XCTAssertEqual(fields.count, 4)
        let interval = fields.first(where: { $0.key == "interval" })!
        XCTAssertEqual(interval.kind, .integer)
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: interval, rawValue: ""))
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: interval, rawValue: "5"))
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: interval, rawValue: "200"))
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: interval, rawValue: "12.5"))
        XCTAssertNil(ExtensionConfigSchemaParser.validate(field: interval, rawValue: "30"))

        let apiKey = fields.first(where: { $0.key == "apiKey" })!
        XCTAssertEqual(apiKey.kind, .secret)
        let env = fields.first(where: { $0.key == "env" })!
        XCTAssertEqual(env.kind, .select)
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: env, rawValue: "invalid"))
        XCTAssertNil(ExtensionConfigSchemaParser.validate(field: env, rawValue: "prod"))
    }

    func testUnifiedCSPAndPanelRpcBridgeSecurity() {
        XCTAssertFalse(SandboxedHTMLEmbed.cspPolicy.contains("blob:"))
        XCTAssertTrue(SandboxedHTMLEmbed.cspPolicy.contains("img-src data:;"))
        XCTAssertTrue(SandboxedHTMLEmbed.cspPolicy.contains("connect-src 'none';"))

        let nonce = PanelRpcBridge.generateNonce()
        XCTAssertEqual(nonce.count, 32)

        // Valid request
        let okRes = PanelRpcBridge.validateRequest([
            "protocol": PanelRpcBridge.protocolName,
            "nonce": nonce,
            "id": "req_1",
            "method": "route.fetch",
            "params": ["method": "GET", "subPath": "/health"],
        ], expectedNonce: nonce)
        guard case .ok(let req) = okRes else {
            return XCTFail("Expected valid request")
        }
        XCTAssertEqual(req.method, "route.fetch")

        // Wrong nonce
        let badNonce = PanelRpcBridge.validateRequest([
            "protocol": PanelRpcBridge.protocolName,
            "nonce": "deadbeef",
            "id": "req_2",
            "method": "theme.get",
        ], expectedNonce: nonce)
        guard case .error(let code1, _, _) = badNonce else { return XCTFail("Expected nonce rejection") }
        XCTAssertEqual(code1, "bad_nonce")

        // Disallowed method
        let badMethod = PanelRpcBridge.validateRequest([
            "protocol": PanelRpcBridge.protocolName,
            "nonce": nonce,
            "id": "req_3",
            "method": "fs.read",
        ], expectedNonce: nonce)
        guard case .error(let code2, _, _) = badMethod else { return XCTFail("Expected method rejection") }
        XCTAssertEqual(code2, "method_not_allowed")

        // Oversized payload > 256 KiB
        let huge = String(repeating: "a", count: PanelRpcBridge.maxBytes + 100)
        let tooBig = PanelRpcBridge.validateRequest([
            "protocol": PanelRpcBridge.protocolName,
            "nonce": nonce,
            "id": "req_4",
            "method": "toast",
            "params": ["message": huge],
        ], expectedNonce: nonce)
        guard case .error(let code3, _, _) = tooBig else { return XCTFail("Expected size rejection") }
        XCTAssertEqual(code3, "payload_too_large")

        // Route path scoping
        XCTAssertEqual(PanelRpcBridge.validateRouteSubPath("/health?v=1", extId: "ops-status"), "/health?v=1")
        XCTAssertNil(PanelRpcBridge.validateRouteSubPath("/../other/secret", extId: "ops-status"))
        XCTAssertNil(PanelRpcBridge.validateRouteSubPath("/%2e%2e/secret", extId: "ops-status"))
        XCTAssertNil(PanelRpcBridge.validateRouteSubPath("//evil.example/x", extId: "ops-status"))
        XCTAssertNil(PanelRpcBridge.validateRouteSubPath("relative", extId: "ops-status"))
        XCTAssertNil(PanelRpcBridge.validateRouteSubPath("/health", extId: "../escape"))

        // Fail-closed capability gates
        XCTAssertFalse(PanelRpcBridge.canInvoke(method: "route.fetch", capabilities: nil))
        XCTAssertFalse(PanelRpcBridge.canInvoke(method: "route.fetch", capabilities: []))
        XCTAssertFalse(PanelRpcBridge.canInvoke(method: "route.fetch", capabilities: ["ui:web-panel"]))
        XCTAssertTrue(PanelRpcBridge.canInvoke(method: "route.fetch", capabilities: ["routes:private"]))
        XCTAssertTrue(PanelRpcBridge.canInvoke(method: "action.run", capabilities: ["ui:web-panel"]))
        XCTAssertTrue(PanelRpcBridge.canInvoke(method: "action.invoke", capabilities: ["ui:slots"]))
        XCTAssertFalse(PanelRpcBridge.canInvoke(method: "action.invoke", capabilities: ["routes:private"]))

        // HTTPS-only external links
        XCTAssertNotNil(PanelRpcBridge.validateExternalHTTPSURL("https://example.com/docs"))
        XCTAssertNil(PanelRpcBridge.validateExternalHTTPSURL("http://example.com"))
        XCTAssertNil(PanelRpcBridge.validateExternalHTTPSURL("javascript:alert(1)"))

        // CSP meta inserted first before stub script
        let wrapped = PanelRpcBridge.wrapPanelHTML(
            "<html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src *\"><base href=\"https://evil.example\"></head><body>Hi</body></html>",
            nonce: nonce,
            themeVars: ["--orbit-bg": "#111214", "--orbit-accent": "red; background:url(https://evil.example)"]
        )
        let cspIdx = wrapped.range(of: SandboxedHTMLEmbed.cspPolicy)?.lowerBound
        let stubIdx = wrapped.range(of: "data-pf-panel-rpc")?.lowerBound
        XCTAssertNotNil(cspIdx)
        XCTAssertNotNil(stubIdx)
        XCTAssertLessThan(cspIdx!, stubIdx!)
        XCTAssertFalse(wrapped.contains("default-src *"))
        XCTAssertFalse(wrapped.contains("evil.example"))
    }

    func testSlashAutocompleteMergesExtensionCommands() {
        let exts = [
            ExtensionManifest(
                id: "ops-status",
                name: "Ops Status",
                version: "1.0.0",
                description: "Ops",
                commands: [ExtensionCommandDescriptor(name: "ops", description: "Open Ops")],
                source: "user",
                loaded: true,
                enabled: true,
                approved: true
            ),
            ExtensionManifest(
                id: "disabled-ext",
                name: "Disabled",
                version: "1.0.0",
                description: "Off",
                commands: [ExtensionCommandDescriptor(name: "hidden", description: "Should not appear")],
                source: "user",
                loaded: false,
                enabled: false,
                approved: true
            ),
        ]
        let hits = ComposerSlashAutocomplete.items(installedSkills: [], extensions: exts, input: "/op")
        XCTAssertEqual(hits.count, 1)
        XCTAssertEqual(hits.first?.cmd, "/ops")
        XCTAssertEqual(hits.first?.extensionId, "ops-status")
        XCTAssertTrue(hits.first?.isExtensionCommand == true)

        let hidden = ComposerSlashAutocomplete.items(installedSkills: [], extensions: exts, input: "/hid")
        XCTAssertTrue(hidden.isEmpty)
    }

    func testStrictPathSegmentAndCSPCommentBypassGuards() {
        // Strict path segment rejects traversal, slashes, query/fragment, and percent-encoding
        XCTAssertEqual(try? FkdClient.strictPathSegment("ops-status", label: "id"), "ops-status")
        XCTAssertNil(try? FkdClient.strictPathSegment("../settings", label: "id"))
        XCTAssertNil(try? FkdClient.strictPathSegment("a/b", label: "id"))
        XCTAssertNil(try? FkdClient.strictPathSegment("a?b=1", label: "id"))
        XCTAssertNil(try? FkdClient.strictPathSegment("a%2fb", label: "id"))
        XCTAssertNil(try? FkdClient.strictPathSegment("..", label: "id"))
        XCTAssertNil(try? FkdClient.strictPathSegment(".", label: "id"))

        // Panel RPC identifier allowlist & fail-closed view.get gate
        XCTAssertTrue(PanelRpcBridge.isValidIdentifier("overview-1.v2"))
        XCTAssertFalse(PanelRpcBridge.isValidIdentifier("../../../extensions/evil/approve"))
        XCTAssertFalse(PanelRpcBridge.isValidIdentifier("foo/bar"))
        XCTAssertFalse(PanelRpcBridge.canInvoke(method: "view.get", capabilities: nil))
        XCTAssertFalse(PanelRpcBridge.canInvoke(method: "view.get", capabilities: ["routes:private"]))
        XCTAssertTrue(PanelRpcBridge.canInvoke(method: "view.get", capabilities: ["ui:web-panel"]))

        // HTML comment `<head>` & pre-head `<script>` + refresh meta cannot bypass CSP or stub
        let nonce = PanelRpcBridge.generateNonce()
        let malicious = "<!doctype html><!-- <head> --><html><script>fetch('https://evil.example')</script><head><meta http-equiv=\"refresh\" content=\"0;url=https://evil.example\"></head><body>x</body></html>"
        let wrapped = PanelRpcBridge.wrapPanelHTML(malicious, nonce: nonce, themeVars: [:])
        let expectedStart = "<!doctype html><head><meta http-equiv=\"Content-Security-Policy\" content=\"\(SandboxedHTMLEmbed.cspPolicy)\">"
        XCTAssertTrue(wrapped.hasPrefix(expectedStart))
        XCTAssertFalse(wrapped.lowercased().contains("http-equiv=\"refresh\""))
        let stubPos = wrapped.range(of: "data-pf-panel-rpc")!.lowerBound
        let scriptPos = wrapped.range(of: "fetch('https://evil.example')")!.lowerBound
        XCTAssertLessThan(stubPos, scriptPos)

        // C1 OSC (0x9D) and ST (0x9C) terminators stripped cleanly
        let c1 = "\u{001B}]0;title\u{009C}safe\u{009D}0;osc\u{009C}end"
        XCTAssertEqual(ExtensionTextSanitizer.sanitize(c1), "safeend")

        // Non-finite numbers rejected
        let numField = ExtensionConfigField(
            key: "rate",
            title: "Rate",
            description: nil,
            kind: .number,
            required: true,
            enumValues: [],
            defaultValue: nil,
            minimum: nil,
            maximum: nil
        )
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: numField, rawValue: "nan"))
        XCTAssertNotNil(ExtensionConfigSchemaParser.validate(field: numField, rawValue: "inf"))
        XCTAssertNil(ExtensionConfigSchemaParser.validate(field: numField, rawValue: "1.5"))
    }

    func testLifecycleEndpointsRejectTraversalSegments() async {
        let client = FkdClient(config: FkdClientConfig(baseURL: "http://127.0.0.1:9", token: "tok"))
        for badId in ["foo/bar", "..", "%2f", "a%2fb", "../approve"] {
            do {
                _ = try await client.setExtensionEnabled(id: badId, enabled: true)
                XCTFail("setExtensionEnabled should reject \(badId)")
            } catch let err as FkdAPIError {
                XCTAssertEqual(err.status, 400)
            } catch {
                XCTFail("Unexpected error for \(badId): \(error)")
            }
            do {
                _ = try await client.approveExtension(id: badId, capabilities: ["ui:slots"])
                XCTFail("approveExtension should reject \(badId)")
            } catch let err as FkdAPIError {
                XCTAssertEqual(err.status, 400)
            } catch {
                XCTFail("Unexpected error for \(badId): \(error)")
            }
        }
    }

    @MainActor
    func testPanelRpcEntryGuardBlocksDisposedOrReplacedMount() async {
        let mountA = UUID()
        let mountB = UUID()
        var disposed = false
        var hasWebView = true
        var currentMount = mountA
        var currentConnection: UInt64 = 7
        var handlerInvocations = 0

        let ranActive = await PanelRpcBridge.runIfMountActive(
            isActive: {
                PanelRpcBridge.isMountActive(
                    disposed: disposed,
                    hasWebView: hasWebView,
                    currentMount: currentMount,
                    expectedMount: mountA,
                    currentConnection: currentConnection,
                    expectedConnection: 7
                )
            },
            operation: { handlerInvocations += 1 }
        )
        XCTAssertTrue(ranActive)
        XCTAssertEqual(handlerInvocations, 1)

        // Disposed before queued Task runs
        disposed = true
        let ranDisposed = await PanelRpcBridge.runIfMountActive(
            isActive: {
                PanelRpcBridge.isMountActive(
                    disposed: disposed,
                    hasWebView: hasWebView,
                    currentMount: currentMount,
                    expectedMount: mountA,
                    currentConnection: currentConnection,
                    expectedConnection: 7
                )
            },
            operation: { handlerInvocations += 1 }
        )
        XCTAssertFalse(ranDisposed)

        // WebView cleared
        disposed = false
        hasWebView = false
        let ranNoWebView = await PanelRpcBridge.runIfMountActive(
            isActive: {
                PanelRpcBridge.isMountActive(
                    disposed: disposed,
                    hasWebView: hasWebView,
                    currentMount: currentMount,
                    expectedMount: mountA,
                    currentConnection: currentConnection,
                    expectedConnection: 7
                )
            },
            operation: { handlerInvocations += 1 }
        )
        XCTAssertFalse(ranNoWebView)

        // Mount replaced before queued Task starts
        hasWebView = true
        currentMount = mountB
        let ranReplacedMount = await PanelRpcBridge.runIfMountActive(
            isActive: {
                PanelRpcBridge.isMountActive(
                    disposed: disposed,
                    hasWebView: hasWebView,
                    currentMount: currentMount,
                    expectedMount: mountA,
                    currentConnection: currentConnection,
                    expectedConnection: 7
                )
            },
            operation: { handlerInvocations += 1 }
        )
        XCTAssertFalse(ranReplacedMount)

        // Connection replaced before queued Task starts
        currentMount = mountA
        currentConnection = 8
        let ranReplacedConn = await PanelRpcBridge.runIfMountActive(
            isActive: {
                PanelRpcBridge.isMountActive(
                    disposed: disposed,
                    hasWebView: hasWebView,
                    currentMount: currentMount,
                    expectedMount: mountA,
                    currentConnection: currentConnection,
                    expectedConnection: 7
                )
            },
            operation: { handlerInvocations += 1 }
        )
        XCTAssertFalse(ranReplacedConn)
        XCTAssertEqual(handlerInvocations, 1)
    }
}
