import Foundation
import SwiftUI
import XCTest
@testable import PitchforkMobile

private final class StubParityURLProtocol: URLProtocol {
    struct RecordedRequest: Sendable {
        let method: String
        let path: String
        let bodyData: Data?
    }

    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Int, Data))?
    nonisolated(unsafe) private static var recorded: [RecordedRequest] = []
    private static let lock = NSLock()

    static func reset() {
        lock.lock()
        recorded = []
        handler = nil
        lock.unlock()
    }

    static func requests() -> [RecordedRequest] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = Self.readBody(from: request)
        let entry = RecordedRequest(
            method: request.httpMethod ?? "GET",
            path: request.url?.path ?? "",
            bodyData: body
        )
        Self.lock.lock()
        Self.recorded.append(entry)
        let activeHandler = Self.handler
        Self.lock.unlock()

        do {
            let (status, data) = try activeHandler?(request) ?? (200, Data("{}".utf8))
            let resp = HTTPURLResponse(
                url: request.url!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}

    private static func readBody(from request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let bufferSize = 4096
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: bufferSize)
        defer { buffer.deallocate() }
        while stream.hasBytesAvailable {
            let read = stream.read(buffer, maxLength: bufferSize)
            if read > 0 {
                data.append(buffer, count: read)
            } else {
                break
            }
        }
        return data.isEmpty ? nil : data
    }
}

final class ParityFixesTests: XCTestCase {
    private func makeClient() -> FkdClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubParityURLProtocol.self]
        let session = URLSession(configuration: config)
        return FkdClient(config: FkdClientConfig(baseURL: "http://example.invalid:4790", token: "tok"), session: session)
    }

    override func tearDown() {
        StubParityURLProtocol.reset()
        super.tearDown()
    }

    // MARK: - Design API Mutation Routes & Payloads

    func testCreateDesignUsesCanonicalRouteAndPayload() async throws {
        StubParityURLProtocol.reset()
        let detailJSON = """
        {"id":"dsn_1","title":"Launch Grid","status":"active","rev":"r1","updatedAt":"2027-01-01T00:00:00Z","rounds":[],"screens":[],"comments":[]}
        """
        StubParityURLProtocol.handler = { _ in (200, Data(detailJSON.utf8)) }

        let client = makeClient()
        let created = try await client.createDesign(title: "Launch Grid")
        XCTAssertEqual(created.id, "dsn_1")

        let reqs = StubParityURLProtocol.requests()
        XCTAssertEqual(reqs.count, 1)
        XCTAssertEqual(reqs[0].method, "POST")
        XCTAssertEqual(reqs[0].path, "/api/v1/designs/create")
        let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(reqs[0].bodyData)) as? [String: Any]
        XCTAssertEqual(body?["title"] as? String, "Launch Grid")
    }

    func testAddDesignCommentUsesCanonicalRouteAndPayload() async throws {
        StubParityURLProtocol.reset()
        let commentJSON = """
        {"id":"dc_1","designId":"dsn_1","screenId":"scr_1","body":"Align icon","pin":1,"state":"draft","anchor":{"x":0.4,"y":0.6},"createdAt":"2027-01-01T00:00:00Z"}
        """
        StubParityURLProtocol.handler = { _ in (200, Data(commentJSON.utf8)) }

        let client = makeClient()
        let comment = try await client.addDesignComment(
            designId: "dsn_1",
            screenId: "scr_1",
            body: "Align icon",
            anchor: DesignPoint(x: 0.4, y: 0.6)
        )
        XCTAssertEqual(comment.id, "dc_1")

        let reqs = StubParityURLProtocol.requests()
        XCTAssertEqual(reqs.count, 1)
        XCTAssertEqual(reqs[0].method, "POST")
        XCTAssertEqual(reqs[0].path, "/api/v1/designs/commentAdd")
        let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(reqs[0].bodyData)) as? [String: Any]
        XCTAssertEqual(body?["designId"] as? String, "dsn_1")
        XCTAssertEqual(body?["screenId"] as? String, "scr_1")
        XCTAssertEqual(body?["body"] as? String, "Align icon")
        XCTAssertEqual(body?["state"] as? String, "draft")
        let anchor = body?["anchor"] as? [String: Double]
        XCTAssertEqual(anchor?["x"], 0.4)
        XCTAssertEqual(anchor?["y"], 0.6)
    }

    // MARK: - Wiki Write & Extensions Lifecycle Routes

    func testWriteWikiNodePostsPathContentAndReason() async throws {
        StubParityURLProtocol.reset()
        let respJSON = """
        {"gitCommit":"abc123","node":{"path":"/notes/demo.md","raw":"---\\ntitle: Demo\\n---\\nBody","title":"Demo","summary":"Test"}}
        """
        StubParityURLProtocol.handler = { _ in (200, Data(respJSON.utf8)) }

        let client = makeClient()
        let result = try await client.writeWikiNode(
            path: "/notes/demo.md",
            content: "---\ntitle: Demo\n---\nBody",
            reason: "Tightened wording"
        )
        XCTAssertEqual(result.gitCommit, "abc123")
        XCTAssertEqual(result.node.path, "/notes/demo.md")

        let reqs = StubParityURLProtocol.requests()
        XCTAssertEqual(reqs.count, 1)
        XCTAssertEqual(reqs[0].method, "POST")
        XCTAssertEqual(reqs[0].path, "/api/v1/wiki/node")
        let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(reqs[0].bodyData)) as? [String: Any]
        XCTAssertEqual(body?["path"] as? String, "/notes/demo.md")
        XCTAssertEqual(body?["reason"] as? String, "Tightened wording")
        XCTAssertEqual(body?["content"] as? String, "---\ntitle: Demo\n---\nBody")
    }

    func testExtensionLifecycleRoutesAndFailClosed409() async throws {
        StubParityURLProtocol.reset()
        StubParityURLProtocol.handler = { req in
            switch req.url?.path {
            case "/api/v1/extensions/my-ext/enable":
                return (409, Data(#"{"ok":false,"id":"my-ext","enabled":true,"approved":false,"loaded":false,"reason":"unapproved"}"#.utf8))
            case "/api/v1/extensions/my-ext/disable":
                return (200, Data(#"{"ok":true,"id":"my-ext","enabled":false,"approved":true,"unloaded":true}"#.utf8))
            case "/api/v1/extensions/my-ext/approve":
                return (200, Data(#"{"ok":true,"id":"my-ext","enabled":true,"approved":true,"loaded":true,"approvedCapabilities":["fs"]}"#.utf8))
            case "/api/v1/extensions/reload":
                return (200, Data(#"{"loaded":["my-ext"],"unloaded":[],"skipped":[{"id":"bad-ext","reason":"unapproved"}]}"#.utf8))
            default:
                return (404, Data(#"{"error":"not found"}"#.utf8))
            }
        }

        let client = makeClient()
        let enableRes = try await client.setExtensionEnabled(id: "my-ext", enabled: true)
        XCTAssertFalse(enableRes.ok)
        XCTAssertEqual(enableRes.approved, false)
        XCTAssertEqual(enableRes.reason, "unapproved")

        let disableRes = try await client.setExtensionEnabled(id: "my-ext", enabled: false)
        XCTAssertTrue(disableRes.ok)
        XCTAssertEqual(disableRes.enabled, false)

        let approveRes = try await client.approveExtension(id: "my-ext", capabilities: ["fs"])
        XCTAssertTrue(approveRes.ok)
        XCTAssertEqual(approveRes.approved, true)

        let reloadRes = try await client.reloadExtensions()
        XCTAssertEqual(reloadRes.loaded, ["my-ext"])
        XCTAssertEqual(reloadRes.skipped, [ExtensionSkippedEntry(id: "bad-ext", reason: "unapproved")])

        let reqs = StubParityURLProtocol.requests()
        XCTAssertEqual(reqs.map(\.path), [
            "/api/v1/extensions/my-ext/enable",
            "/api/v1/extensions/my-ext/disable",
            "/api/v1/extensions/my-ext/approve",
            "/api/v1/extensions/reload",
        ])
    }

    @MainActor
    func testLoadModelsSurfacesErrorAndClearsOnRetry() async {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = false
        let client = makeClient()
        store.setClientForTesting(client)

        StubParityURLProtocol.reset()
        StubParityURLProtocol.handler = { _ in (500, Data(#"{"error":"backend offline"}"#.utf8)) }
        await store.loadModels(for: "claude-code")
        XCTAssertEqual(store.modelLoadErrors["claude-code"], "backend offline")
        XCTAssertFalse(store.loadingModelProviders.contains("claude-code"))

        StubParityURLProtocol.handler = { _ in
            (200, Data(#"{"models":[{"id":"opus","label":"Opus"}]}"#.utf8))
        }
        await store.loadModels(for: "claude-code")
        XCTAssertNil(store.modelLoadErrors["claude-code"])
        XCTAssertEqual(store.modelsByProvider["claude-code"]?.map(\.id), ["opus"])
    }

    // MARK: - Provider Labels & App Version Info

    func testProviderDisplayNameFormatting() {
        XCTAssertEqual(ProviderDisplayName.format("claude-code"), "Claude Code")
        XCTAssertEqual(ProviderDisplayName.format("acp-gemini"), "Gemini CLI (ACP)")
        XCTAssertEqual(ProviderDisplayName.format("acp-cursor"), "Cursor Agent (ACP)")
        XCTAssertEqual(ProviderDisplayName.format("acp-copilot"), "GitHub Copilot CLI (ACP)")
        XCTAssertEqual(ProviderDisplayName.format("acp-custom-agent"), "Custom Agent (ACP)")
        XCTAssertEqual(ProviderDisplayName.format("remote-a:claude-code"), "Claude Code (remote-a)")
        XCTAssertEqual(ProviderDisplayName.format("codex"), "Codex")
        XCTAssertEqual(ProviderDisplayName.format("pi"), "Pi")
    }

    func testExtensionManifestStatusLabels() {
        let builtin = ExtensionManifest(id: "pages", name: "Pages", version: "0.1.0", description: "", source: "builtin", loaded: true, enabled: true, approved: true)
        XCTAssertFalse(builtin.isUserExtension)
        XCTAssertEqual(builtin.statusLabel, "Built-in")

        let unapproved = ExtensionManifest(id: "ext", name: "Ext", version: "1.0.0", description: "", source: "user", loaded: false, enabled: true, approved: false, status: "unapproved")
        XCTAssertTrue(unapproved.needsApproval)
        XCTAssertEqual(unapproved.statusLabel, "Needs approval")

        let escalated = ExtensionManifest(id: "ext2", name: "Ext2", version: "1.0.0", description: "", source: "user", loaded: true, enabled: true, approved: true, escalatedCapabilities: ["shell"], status: "escalation")
        XCTAssertTrue(escalated.hasEscalation)
        XCTAssertEqual(escalated.statusLabel, "Escalation")

        // Missing approval metadata on user extension MUST fail closed.
        let missingApproval = ExtensionManifest(id: "ext3", name: "Ext3", version: "1.0.0", description: "", source: "user")
        XCTAssertFalse(missingApproval.isApproved)
        XCTAssertFalse(missingApproval.isEnabled)
        XCTAssertTrue(missingApproval.needsApproval)
        XCTAssertEqual(missingApproval.statusLabel, "Needs approval")
    }

    @MainActor
    func testLoadWikiRawFailsClosedWithoutUsingBodyCache() async {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = false
        let client = makeClient()
        store.setClientForTesting(client)
        store.wikiBodies.setValue("Body only without YAML frontmatter", forKey: "/notes/doc.md")

        StubParityURLProtocol.reset()
        StubParityURLProtocol.handler = { _ in (500, Data(#"{"error":"daemon unavailable"}"#.utf8)) }

        let result = await store.loadWikiRaw(path: "/notes/doc.md")
        guard case .failure(let error) = result else {
            return XCTFail("Expected .failure when raw Wiki fetch fails")
        }
        XCTAssertTrue(error.localizedDescription.contains("daemon unavailable"))
    }

    @MainActor
    func testPatchTriageModeReturnsFailureOnHTTPError() async throws {
        let store = PitchforkStore(settings: AppSettings())
        store.settings.demoMode = false

        var triageMode = "tag_only"
        var committedTriageMode = "tag_only"
        var triageError: String?

        // Disconnected daemon must fail closed and restore previous mode via production transition.
        store.setClientForTesting(nil)
        triageMode = "auto_fork"
        let disconnectedResult = await SettingsView.applyTriageModeChange(
            requested: triageMode,
            committed: committedTriageMode,
            store: store
        )
        let disconnected = try XCTUnwrap(disconnectedResult)
        triageMode = disconnected.triageMode
        committedTriageMode = disconnected.committedTriageMode
        triageError = disconnected.error
        XCTAssertEqual(triageMode, "tag_only")
        XCTAssertEqual(committedTriageMode, "tag_only")
        XCTAssertEqual(triageError, "Couldn't update decision model: Connect a daemon in Settings to change decision model.")

        // HTTP 500 must issue PATCH /api/v1/settings, roll back triageMode, and surface error text.
        let client = makeClient()
        store.setClientForTesting(client)
        StubParityURLProtocol.reset()
        StubParityURLProtocol.handler = { _ in (500, Data(#"{"error":"settings write denied"}"#.utf8)) }

        triageMode = "auto_fork"
        let failedResult = await SettingsView.applyTriageModeChange(
            requested: triageMode,
            committed: committedTriageMode,
            store: store
        )
        let failed = try XCTUnwrap(failedResult)
        let failedReqs = StubParityURLProtocol.requests()
        XCTAssertEqual(failedReqs.count, 1)
        XCTAssertEqual(failedReqs[0].method, "PATCH")
        XCTAssertEqual(failedReqs[0].path, "/api/v1/settings")
        let failedBody = try JSONSerialization.jsonObject(with: try XCTUnwrap(failedReqs[0].bodyData)) as? [String: Any]
        XCTAssertEqual((failedBody?["triage"] as? [String: Any])?["mode"] as? String, "auto_fork")
        triageMode = failed.triageMode
        committedTriageMode = failed.committedTriageMode
        triageError = failed.error
        XCTAssertEqual(triageMode, "tag_only")
        XCTAssertEqual(committedTriageMode, "tag_only")
        XCTAssertEqual(triageError, "Couldn't update decision model: settings write denied")

        // Subsequent HTTP 200 commits the new mode and clears the error banner.
        StubParityURLProtocol.handler = { _ in (200, Data("{}".utf8)) }
        triageMode = "auto_fork"
        let okResult = await SettingsView.applyTriageModeChange(
            requested: triageMode,
            committed: committedTriageMode,
            store: store
        )
        let ok = try XCTUnwrap(okResult)
        triageMode = ok.triageMode
        committedTriageMode = ok.committedTriageMode
        triageError = ok.error
        XCTAssertEqual(triageMode, "auto_fork")
        XCTAssertEqual(committedTriageMode, "auto_fork")
        XCTAssertNil(triageError)
    }

    func testAppVersionDisplayString() {
        XCTAssertEqual(AppVersionInfo.format(shortVersion: "0.1.0", build: "1"), "0.1.0 (1)")
        XCTAssertEqual(AppVersionInfo.format(shortVersion: "0.2.0", build: nil), "0.2.0")
        XCTAssertEqual(AppVersionInfo.format(shortVersion: "", build: "42"), "42")
        XCTAssertEqual(AppVersionInfo.format(shortVersion: " ", build: " "), "—")
        XCTAssertFalse(AppVersionInfo.displayString(bundle: .main).isEmpty)
    }

    // MARK: - ::ask Directive Parsing, Exemptions & Streaming Scrub

    func testAskDirectiveParsesValidAttributesAndDeduplicatesOptions() {
        let md = "Ready to ship?\n\n::ask{title=\"Choose deploy lane\" options=\"Canary|Full rollout|canary|Hold|Fifth\" topic=\"release\" urgent=\"true\"}\n\nLet me know."
        let parsed = AskDirective.extract(from: md)
        XCTAssertEqual(parsed.asks.count, 1)
        let ask = parsed.ask
        XCTAssertEqual(ask?.title, "Choose deploy lane")
        XCTAssertEqual(ask?.topic, "release")
        XCTAssertEqual(ask?.urgent, true)
        XCTAssertEqual(ask?.options.map(\.label), ["Canary", "Full rollout", "Hold", "Fifth"])
        XCTAssertEqual(ask?.options.map(\.id), ["canary", "full_rollout", "hold", "fifth"])
        XCTAssertFalse(parsed.cleanMarkdown.contains("::ask{"))
        XCTAssertTrue(parsed.cleanMarkdown.contains("Ready to ship?"))
        XCTAssertTrue(parsed.cleanMarkdown.contains("Let me know."))
    }

    func testAskDirectiveFailsClosedOnMalformedSyntax() {
        XCTAssertNil(AskDirective.parseLine(#"::ask{options="Yes|No"}"#))
        XCTAssertNil(AskDirective.parseLine(#"::ask{title="Unclosed}"#))
        XCTAssertNil(AskDirective.parseLine(#"::ask{title="Bad urgent" urgent="maybe"}"#))
        XCTAssertNil(AskDirective.parseLine(#"::ask{title=unquoted}"#))
    }

    func testAskDirectiveExemptsCodeFencesAndInlineSpans() {
        let md = """
        Example inline: `::ask{title="Ignore me" options="A|B"}`

        ```markdown
        ::ask{title="Inside fence" options="A|B"}
        ```

        - Item
          ```
          ::ask{title="Nested list fence" options="A|B"}
          ```

        > ```
        > ::ask{title="Blockquote fence" options="A|B"}
        > ```

        ::ask{title="Real question" options="Ship|Wait"}
        """
        let parsed = AskDirective.extract(from: md)
        XCTAssertEqual(parsed.asks.count, 1)
        XCTAssertEqual(parsed.ask?.title, "Real question")
        XCTAssertTrue(parsed.cleanMarkdown.contains("Inside fence"))
        XCTAssertTrue(parsed.cleanMarkdown.contains("Nested list fence"))
        XCTAssertTrue(parsed.cleanMarkdown.contains("Blockquote fence"))
        XCTAssertTrue(parsed.cleanMarkdown.contains("Ignore me"))
        XCTAssertFalse(parsed.cleanMarkdown.contains("Real question"))
    }

    func testAskDirectiveStreamingScrubAndPlainText() {
        XCTAssertEqual(
            StreamingMarkdown.stripStreamingDirectives(from: "Working...\n::ask{title=\"Hold"),
            "Working..."
        )
        XCTAssertEqual(
            StreamingMarkdown.stripStreamingDirectives(from: "Working...\n::as"),
            "Working..."
        )
        XCTAssertEqual(
            StreamingMarkdown.stripStreamingDirectives(from: "Done ::ask{title=\"Pick\" options=\"A|B\"}"),
            "Done"
        )
        // Multiline inline code span MUST preserve literal ::ask{...} untouched.
        let multilineCode = "Example:\n``\n::ask{title=\"Literal\" options=\"A|B\"}\n``\nDone."
        XCTAssertEqual(
            StreamingMarkdown.stripStreamingDirectives(from: multilineCode),
            multilineCode
        )
        let plain = PitchforkMarkdownPlainText.strip("Hello\n\n::ask{title=\"Pick\" options=\"A|B\"}\n\nBye")
        XCTAssertFalse(plain.contains("::ask{"))
        XCTAssertTrue(plain.contains("Hello"))
        XCTAssertTrue(plain.contains("Bye"))
    }

    func testAskDirectiveBoundaryNestedBlockquoteAndLinearUnmatched() {
        // Preceding identifier, colon, or slash must NOT parse as directive.
        let boundaryMd = """
        foo::ask{title="Ignore 1" options="A|B"}
        :::ask{title="Ignore 2" options="A|B"}
        /path::ask{title="Ignore 3" options="A|B"}
        """
        XCTAssertTrue(AskDirective.extract(from: boundaryMd).asks.isEmpty)
        XCTAssertEqual(AskDirective.stripIncompleteInlineTrailing(from: "foo::ask{title=\"open"), "foo::ask{title=\"open")

        // Nested blockquote fence must not close early on deeper line.
        let nestedBQ = """
        > ```
        >> ```
        > ::ask{title="Still fenced" options="A|B"}
        > ```
        """
        XCTAssertTrue(AskDirective.extract(from: nestedBQ).asks.isEmpty)

        // Repeated unmatched ::ask{ prefixes followed by trailing '}' must stay strictly linear O(N).
        let repeated = String(repeating: "::ask{ \\\" ", count: 3_000) + "}"
        let start = CFAbsoluteTimeGetCurrent()
        let parsed = AskDirective.extract(from: repeated)
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        XCTAssertTrue(parsed.asks.isEmpty)
        XCTAssertLessThan(elapsed, 0.5, "Unmatched ::ask{ scan exceeded linear budget: \(elapsed)s")
    }

    func testAskDirectiveAttentionDeduplicationUsesAnchorEntryId() {
        let ask = AskDirective(
            title: "Choose deploy lane",
            options: [AskDirectiveOption(id: "canary", label: "Canary"), AskDirectiveOption(id: "hold", label: "Hold")]
        )
        let otherEntryDock = AttentionItem(
            id: "att_other",
            kind: .decision,
            anchorEntryId: "ent_99",
            title: "Choose deploy lane",
            status: .open
        )
        XCTAssertFalse(
            AskDirective.shouldSuppressForAttention(ask: ask, entryId: "ent_1", attentionItems: [otherEntryDock]),
            "Must NOT suppress unrelated ::ask just because titles match a different anchorEntryId"
        )
        XCTAssertTrue(
            AskDirective.shouldSuppressForAttention(ask: ask, entryId: "ent_99", attentionItems: [otherEntryDock])
        )
        let unanchoredDock = AttentionItem(
            id: "att_none",
            kind: .decision,
            anchorEntryId: nil,
            title: "Choose deploy lane",
            status: .open
        )
        XCTAssertTrue(
            AskDirective.shouldSuppressForAttention(ask: ask, entryId: "ent_1", attentionItems: [unanchoredDock])
        )
    }

    #if DEBUG || targetEnvironment(simulator)
    @MainActor
    func testRenderParityFixesVisualQACaptures() throws {
        guard ProcessInfo.processInfo.environment["PITCHFORK_RENDER_QA"] == "1" else {
            throw XCTSkip("Set PITCHFORK_RENDER_QA=1 to render parity visual QA PNGs")
        }
        let outDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("pitchfork-parity-qa", isDirectory: true)
        try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

        func makeStore() -> PitchforkStore {
            let defaults = UserDefaults(suiteName: "parity-qa-\(UUID().uuidString)")!
            let settings = AppSettings(defaults: defaults)
            settings.demoMode = true
            let store = PitchforkStore(settings: settings)
            store.connectionState = .connected
            store.providers = [
                ProviderInfo(id: "claude-code", enabled: true, defaultModel: "opus", loginCommand: nil, capabilities: ProviderCapabilities(reasoningLevels: ["low", "medium", "high"]), health: ProviderHealth(status: "ok", version: "1.0", message: "Ready", authenticated: true)),
                ProviderInfo(id: "acp-gemini", enabled: true, defaultModel: "gemini", loginCommand: nil, capabilities: ProviderCapabilities(reasoningLevels: ["medium", "high"]), health: ProviderHealth(status: "ok", version: "1.0", message: "Ready", authenticated: true)),
            ]
            store.extensionsList = [
                ExtensionManifest(id: "pages", name: "Pages", version: "0.1.0", description: "Markdown specs and review comments.", source: "builtin", loaded: true, enabled: true, approved: true, status: "loaded"),
                ExtensionManifest(id: "sample-ext", name: "Sample Helper", version: "1.2.0", description: "Optional user extension awaiting approval.", source: "user", loaded: false, enabled: true, approved: false, capabilities: ["fs", "network"], status: "unapproved"),
            ]
            let raw = """
            ---
            title: Release Checklist
            summary: Pre-launch checks for desktop and mobile.
            ---
            Keep all builds reproducible and verify dark and light contrast before shipping.
            """
            store.wikiBodies.setValue(raw, forKey: "/projects/release-checklist.md")
            return store
        }

        func render<V: View>(
            _ view: V,
            size: CGSize,
            palette: PitchforkPalette,
            posture: ShellPosture,
            scrollToBottom: Bool = false,
            scrollOffsetFraction: CGFloat? = nil,
            filename: String
        ) throws {
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(origin: .zero, size: size))
            window.frame = CGRect(origin: .zero, size: size)
            let wrapped = view
                .environment(DuoNavigationCoordinator())
                .environment(\.palette, palette)
                .environment(\.colorScheme, palette.isDark ? .dark : .light)
                .environment(\.shellPosture, posture)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(palette.bg)
            let host = UIHostingController(rootView: wrapped)
            host.overrideUserInterfaceStyle = palette.isDark ? .dark : .light
            host.view.backgroundColor = UIColor(palette.bg)
            host.safeAreaRegions = []
            window.rootViewController = host
            window.makeKeyAndVisible()
            host.view.frame = window.bounds
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.35))
            if scrollToBottom || scrollOffsetFraction != nil {
                func findScrollView(in v: UIView) -> UIScrollView? {
                    if let sv = v as? UIScrollView { return sv }
                    for sub in v.subviews {
                        if let found = findScrollView(in: sub) { return found }
                    }
                    return nil
                }
                if let sv = findScrollView(in: host.view) {
                    sv.layoutIfNeeded()
                    let maxY = max(0, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)
                    let targetY = scrollToBottom ? maxY : maxY * (scrollOffsetFraction ?? 0)
                    sv.setContentOffset(CGPoint(x: 0, y: targetY), animated: false)
                    RunLoop.main.run(until: Date().addingTimeInterval(0.25))
                }
            }
            host.view.layoutIfNeeded()

            let format = UIGraphicsImageRendererFormat()
            format.scale = 2.0
            let renderer = UIGraphicsImageRenderer(size: size, format: format)
            let image = renderer.image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            let data = try XCTUnwrap(image.pngData())
            try data.write(to: outDir.appendingPathComponent(filename), options: .atomic)
            window.isHidden = true
            window.rootViewController = nil
        }

        let entry = WikiTreeEntry(path: "/projects/release-checklist.md", title: "Release Checklist", summary: "Pre-launch checks for desktop and mobile.")
        let sampleAsk = AskDirective(
            title: "Which rollout lane should we use for 0.1.0?",
            options: [
                AskDirectiveOption(id: "canary", label: "Canary"),
                AskDirectiveOption(id: "full_rollout", label: "Full rollout"),
                AskDirectiveOption(id: "hold", label: "Hold"),
            ],
            urgent: false
        )

        for (label, palette) in [("dark", PitchforkPalette.dark), ("light", PitchforkPalette.light)] {
            let store = makeStore()
            try render(
                WikiReaderView(entry: entry).environment(store),
                size: CGSize(width: 466, height: 678),
                palette: palette,
                posture: .folded,
                filename: "wiki-reader-\(label).png"
            )
            try render(
                WikiEditorSheet(
                    title: "Release Checklist",
                    reason: .constant("Tightened mobile release steps"),
                    draft: .constant("---\ntitle: Release Checklist\nsummary: Pre-launch checks.\n---\n\nVerify dark and light renders before tagging."),
                    saving: false,
                    errorText: nil,
                    onCancel: {},
                    onSave: {}
                ),
                size: CGSize(width: 466, height: 678),
                palette: palette,
                posture: .folded,
                filename: "wiki-editor-\(label).png"
            )
            try render(
                VStack(alignment: .leading, spacing: 10) {
                    Text("I finished running the checks on iOS.")
                        .font(.subheadline)
                        .foregroundStyle(palette.ink)
                    AskDirectiveCardView(directive: sampleAsk) { _ in }
                }
                .padding(16),
                size: CGSize(width: 466, height: 220),
                palette: palette,
                posture: .folded,
                filename: "ask-card-\(label).png"
            )
            let settingsDemo = makeStore()
            settingsDemo.settings.demoMode = false
            try render(
                NavigationStack { SettingsView() }.environment(settingsDemo),
                size: CGSize(width: 466, height: 678),
                palette: palette,
                posture: .folded,
                scrollToBottom: true,
                filename: "settings-extensions-folded-\(label).png"
            )
            try render(
                NavigationStack { SettingsView() }.environment(settingsDemo),
                size: CGSize(width: 960, height: 900),
                palette: palette,
                posture: .book,
                scrollToBottom: true,
                filename: "settings-extensions-book-\(label).png"
            )
            try render(
                NavigationStack { SettingsView() }.environment(settingsDemo),
                size: CGSize(width: 466, height: 678),
                palette: palette,
                posture: .folded,
                scrollOffsetFraction: 0.48,
                filename: "settings-providers-folded-\(label).png"
            )
        }
    }
    #endif
}
