#if canImport(UIKit)
import SwiftUI
import UIKit
import UserNotifications
import XCTest
@testable import PitchforkMobile

private struct UncheckedSendableBox<T>: @unchecked Sendable {
    let value: T
}

private final class MultiServerURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (Int, Data)?)?
    nonisolated(unsafe) static var asyncHandler: ((URLRequest, @escaping @Sendable (Int, Data) -> Void) -> Void)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        if let asyncHandler = Self.asyncHandler {
            let box = UncheckedSendableBox(value: self)
            asyncHandler(request) { status, data in
                let proto = box.value
                guard let url = proto.request.url,
                      let http = HTTPURLResponse(
                          url: url,
                          statusCode: status,
                          httpVersion: "HTTP/1.1",
                          headerFields: ["Content-Type": "application/json"]
                      ) else {
                    proto.client?.urlProtocol(proto, didFailWithError: URLError(.badServerResponse))
                    return
                }
                proto.client?.urlProtocol(proto, didReceive: http, cacheStoragePolicy: .notAllowed)
                proto.client?.urlProtocol(proto, didLoad: data)
                proto.client?.urlProtocolDidFinishLoading(proto)
            }
            return
        }
        guard let response = Self.handler?(request) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        guard let url = request.url,
              let http = HTTPURLResponse(
                  url: url,
                  statusCode: response.0,
                  httpVersion: "HTTP/1.1",
                  headerFields: ["Content-Type": "application/json"]
              ) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: http, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: response.1)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

private final class RequestGate: @unchecked Sendable {
    private let lock = NSLock()
    private var entered = false
    private var enteredWaiters: [CheckedContinuation<Bool, Never>] = []
    private var parked: [@Sendable (Int, Data) -> Void] = []

    func park(_ finish: @escaping @Sendable (Int, Data) -> Void) {
        let waitersToResume: [CheckedContinuation<Bool, Never>]
        lock.lock()
        entered = true
        parked.append(finish)
        waitersToResume = enteredWaiters
        enteredWaiters.removeAll()
        lock.unlock()
        for waiter in waitersToResume {
            waiter.resume(returning: true)
        }
    }

    func waitUntilEntered(timeout: TimeInterval = 3) async -> Bool {
        let alreadyEntered: Bool = {
            lock.lock()
            defer { lock.unlock() }
            return entered
        }()
        if alreadyEntered { return true }
        return await withCheckedContinuation { continuation in
            lock.lock()
            if entered {
                lock.unlock()
                continuation.resume(returning: true)
                return
            }
            enteredWaiters.append(continuation)
            lock.unlock()
            DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                guard let self else { return }
                let timedOut: [CheckedContinuation<Bool, Never>]
                self.lock.lock()
                if self.entered || self.enteredWaiters.isEmpty {
                    self.lock.unlock()
                    return
                }
                timedOut = self.enteredWaiters
                self.enteredWaiters.removeAll()
                self.lock.unlock()
                for waiter in timedOut {
                    waiter.resume(returning: false)
                }
            }
        }
    }

    func release(status: Int = 200, data: Data) {
        lock.lock()
        let pending = parked
        parked.removeAll()
        lock.unlock()
        for finish in pending {
            finish(status, data)
        }
    }
}

private final class RecordedRequests: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [(url: String, authorization: String?)] = []

    func record(_ request: URLRequest) {
        lock.lock()
        items.append((
            url: request.url?.absoluteString ?? "",
            authorization: request.value(forHTTPHeaderField: "Authorization")
        ))
        lock.unlock()
    }

    var all: [(url: String, authorization: String?)] {
        lock.lock()
        defer { lock.unlock() }
        return items
    }
}

final class MultiServerTests: XCTestCase {
    private static let snapshotJSON = Data("""
    {
      "status": {
        "latestSeq": 100,
        "wikiCommit": "abc123",
        "defaultProvider": "",
        "activeMainSegment": null,
        "activeThreads": [],
        "pendingApprovalsCount": 0,
        "pendingWikiProposalsCount": 0
      },
      "ledger": { "entries": [], "latestSeq": 100 },
      "threads": [],
      "usage": {}
    }
    """.utf8)

    private func makeDefaults(_ label: String) -> UserDefaults {
        let suite = "pitchfork.tests.servers.\(label).\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return defaults
    }

    private func makeStubSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MultiServerURLProtocol.self]
        return URLSession(configuration: config)
    }

    override func setUp() async throws {
        KeychainStore.testBackend = KeychainStore.InMemoryTestBackend()
        MultiServerURLProtocol.handler = { request in
            if request.url?.path == "/api/v1/snapshot" {
                return (200, Self.snapshotJSON)
            }
            return (200, Data("{}".utf8))
        }
        try await super.setUp()
    }

    override func tearDown() async throws {
        MultiServerURLProtocol.handler = nil
        MultiServerURLProtocol.asyncHandler = nil
        KeychainStore.testBackend = nil
        try await super.tearDown()
    }

    @MainActor
    func testLegacyURLAndKeychainTokenMigrateWithoutRepearing() {
        let defaults = makeDefaults("legacy")
        defaults.set("http://legacy.example:4790/", forKey: "pitchfork.daemonURL")
        defaults.set(37, forKey: "pitchfork.lastSeenSeq")
        _ = KeychainStore.saveToken("legacy-token")

        let settings = AppSettings(defaults: defaults)
        XCTAssertEqual(settings.savedServers.count, 1)
        XCTAssertEqual(settings.daemonURL, "http://legacy.example:4790")
        XCTAssertEqual(settings.lastSeenSeq, 37)
        XCTAssertEqual(settings.bearerToken, "legacy-token")
        XCTAssertEqual(KeychainStore.readToken(serverURL: settings.daemonURL), "legacy-token")
        XCTAssertNil(KeychainStore.readToken())

        let reloaded = AppSettings(defaults: defaults)
        XCTAssertEqual(reloaded.activeServerId, settings.activeServerId)
        XCTAssertEqual(reloaded.bearerToken, "legacy-token")
        XCTAssertEqual(reloaded.lastSeenSeq, 37)

        _ = KeychainStore.deleteToken(serverURL: settings.daemonURL)
    }

    @MainActor
    func testAddingMultipleServersKeepsURLCursorAndTokenIsolated() {
        let settings = AppSettings(defaults: makeDefaults("multiple"))
        let first = settings.addServer(name: "First", url: "http://first.example:4790/", token: "first-token")
        let second = settings.addServer(name: "Second", url: "http://second.example:4790", token: "second-token")
        XCTAssertNotNil(first)
        XCTAssertNotNil(second)
        XCTAssertEqual(settings.savedServers.count, 2)
        XCTAssertEqual(settings.activeServerId, first?.id)
        XCTAssertEqual(settings.bearerToken, "first-token")

        settings.lastSeenSeq = 24
        XCTAssertTrue(settings.selectServer(id: second?.id ?? ""))
        XCTAssertEqual(settings.daemonURL, "http://second.example:4790")
        XCTAssertEqual(settings.lastSeenSeq, 0)
        XCTAssertEqual(settings.bearerToken, "second-token")
        XCTAssertEqual(settings.token(serverID: first?.id), "first-token")
        XCTAssertEqual(settings.server(id: first?.id)?.lastSeenSeq, 24)

        _ = settings.upsertServer(name: "First renamed", url: first?.url ?? "", token: "first-token-v2")
        XCTAssertEqual(settings.bearerToken, "second-token")
        XCTAssertEqual(settings.token(serverID: first?.id), "first-token-v2")
        XCTAssertEqual(settings.server(id: first?.id)?.name, "First renamed")
        XCTAssertEqual(settings.server(id: first?.id)?.lastSeenSeq, 24)

        XCTAssertTrue(settings.deleteServer(id: first?.id ?? ""))
        XCTAssertEqual(settings.savedServers.count, 1)
        XCTAssertEqual(settings.activeServerId, second?.id)
        XCTAssertEqual(settings.bearerToken, "second-token")
        XCTAssertNil(KeychainStore.readToken(serverURL: first?.url ?? ""))

        let third = settings.addServer(name: "Third", url: "http://third.example:4790", token: "third-token")
        XCTAssertNotNil(third)
        let merged = settings.updateServer(id: third?.id ?? "", name: "Third", url: second?.url ?? "", token: "source-token")
        XCTAssertEqual(merged?.id, second?.id)
        XCTAssertEqual(settings.savedServers.count, 1)
        XCTAssertEqual(settings.activeServerId, second?.id)
        XCTAssertEqual(settings.bearerToken, "second-token")
        XCTAssertNil(KeychainStore.readToken(serverURL: third?.url ?? ""))
        XCTAssertEqual(settings.lastSeenSeq, 0)
        _ = settings.deleteServer(id: merged?.id ?? "")
        XCTAssertFalse(settings.hasConfiguredServer)
    }

    @MainActor
    func testStoreSwitchRestoresTargetTokenAndCursorWithoutLeakingState() async {
        let settings = AppSettings(defaults: makeDefaults("store-switch"))
        let first = settings.addServer(name: "First", url: "http://first.example:4790", token: "first-token")
        let second = settings.addServer(name: "Second", url: "http://second.example:4790", token: "second-token")
        settings.lastSeenSeq = 41
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }

        await store.switchServer(id: second?.id ?? "")
        XCTAssertEqual(store.client?.config.baseURL, "http://second.example:4790")
        XCTAssertEqual(store.client?.config.token, "second-token")
        XCTAssertEqual(settings.lastSeenSeq, 0)
        XCTAssertNotEqual(settings.lastSeenSeq, 41)
        XCTAssertTrue(store.entries.isEmpty)

        await store.switchServer(id: first?.id ?? "")
        XCTAssertEqual(store.client?.config.baseURL, "http://first.example:4790")
        XCTAssertEqual(store.client?.config.token, "first-token")
        XCTAssertEqual(settings.lastSeenSeq, 41)
        XCTAssertNotEqual(settings.bearerToken, "second-token")
        XCTAssertNotEqual(store.connectionGeneration, 0)

        store.disconnect()
        _ = settings.deleteServer(id: first?.id ?? "")
        _ = settings.deleteServer(id: second?.id ?? "")
    }

    @MainActor
    func testRemovingInactiveAndActiveServersCleansTokensAndSelectsFallback() async {
        let settings = AppSettings(defaults: makeDefaults("remove-servers"))
        let first = settings.addServer(name: "First", url: "http://remove-first.example", token: "first-token")
        let second = settings.addServer(name: "Second", url: "http://remove-second.example", token: "second-token")
        let third = settings.addServer(name: "Third", url: "http://remove-third.example", token: "third-token")
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }
        await store.switchServer(id: first?.id ?? "")
        let initialGeneration = store.connectionGeneration

        await store.removeServer(id: second?.id ?? "")
        XCTAssertEqual(store.connectionGeneration, initialGeneration)
        XCTAssertEqual(store.client?.config.token, "first-token")
        XCTAssertEqual(settings.savedServers.count, 2)
        XCTAssertNil(KeychainStore.readToken(serverURL: second?.url ?? ""))

        settings.lastSeenSeq = 63
        await store.removeServer(id: first?.id ?? "")
        XCTAssertEqual(settings.activeServerId, third?.id)
        XCTAssertEqual(store.client?.config.baseURL, "http://remove-third.example")
        XCTAssertEqual(store.client?.config.token, "third-token")
        XCTAssertEqual(settings.lastSeenSeq, 0)
        XCTAssertGreaterThan(store.connectionGeneration, initialGeneration)
        XCTAssertTrue(store.entries.isEmpty)
        XCTAssertNil(KeychainStore.readToken(serverURL: first?.url ?? ""))

        await store.removeServer(id: third?.id ?? "")
        XCTAssertFalse(settings.hasConfiguredServer)
        XCTAssertNil(store.client)
        XCTAssertEqual(store.connectionState, .disconnected)
        XCTAssertNil(KeychainStore.readToken(serverURL: third?.url ?? ""))
    }

    @MainActor
    func testConfigureAndQRPairingUpsertWithoutOverwritingOtherServers() async {
        let settings = AppSettings(defaults: makeDefaults("pair-upsert"))
        let first = settings.addServer(name: "Original", url: "http://pair-first.example:4790", token: "first-old")
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }

        await store.configureServer(url: "http://pair-first.example:4790/", token: "first-new")
        store.markMainSeen()
        XCTAssertEqual(settings.savedServers.count, 1)
        XCTAssertEqual(settings.activeServerId, first?.id)
        XCTAssertEqual(settings.server(id: first?.id)?.name, "Original")
        XCTAssertEqual(settings.bearerToken, "first-new")
        XCTAssertEqual(store.client?.config.token, "first-new")
        _ = settings.addServer(name: "Second", url: "https://pair-second.example:4790", token: "second-old")
        await store.configureServer(url: "https://pair-second.example:4790", token: "second-configured")
        XCTAssertEqual(settings.activeServer?.name, "Second")
        XCTAssertEqual(settings.bearerToken, "second-configured")

        let payload = PairingURI.parse(
            "pitchfork://pair?url=https%3A%2F%2Fpair-second.example%3A4790%2F&name=QR%20Server&token=qr-token"
        )
        XCTAssertNotNil(payload)
        await store.pair(with: payload!)
        XCTAssertEqual(settings.savedServers.count, 2)
        XCTAssertEqual(settings.activeServer?.name, "QR Server")
        XCTAssertEqual(settings.bearerToken, "qr-token")
        XCTAssertEqual(settings.server(id: first?.id)?.lastSeenSeq, 100)

        await store.pair(with: PairingPayload(
            url: "https://pair-second.example:4790",
            token: "qr-token-v2",
            hostName: "QR Renamed"
        ))
        XCTAssertEqual(settings.savedServers.count, 2)
        XCTAssertEqual(settings.activeServer?.name, "QR Renamed")
        XCTAssertEqual(settings.bearerToken, "qr-token-v2")
        XCTAssertEqual(settings.server(id: first?.id)?.url, "http://pair-first.example:4790")
        XCTAssertEqual(settings.token(serverID: first?.id), "first-new")

        store.disconnect()
        _ = settings.deleteServer(id: first?.id ?? "")
        _ = settings.deleteServer(id: settings.activeServerId ?? "")
    }

    // MARK: - Round 2 Isolation Tests

    @MainActor
    func testEditingServerURLToDifferentHostNeverLeaksOriginalToken() async {
        let recorded = RecordedRequests()
        MultiServerURLProtocol.handler = { request in
            recorded.record(request)
            if request.url?.path == "/health" {
                return (200, Data(#"{"ok":true,"latestSeq":12,"wikiCommit":"abc","activeThreads":0,"activeTurns":0,"providers":[]}"#.utf8))
            }
            return (200, Self.snapshotJSON)
        }

        let settings = AppSettings(defaults: makeDefaults("edit-token-leak"))
        let serverA = settings.addServer(
            name: "Server A",
            url: "https://server-a.example:4790",
            token: "secret-token-a"
        )!
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }

        // Same normalized URL (ignoring trailing slash) may reuse Server A's stored token.
        let sameURLToken = PitchforkStore.resolvedEditToken(
            originalURL: serverA.url,
            candidateURL: "https://server-a.example:4790/",
            typedToken: "",
            storedOriginalToken: settings.token(serverID: serverA.id)
        )
        XCTAssertEqual(sameURLToken, "secret-token-a")

        // Changing normalized URL without typing a new token MUST drop Server A's token.
        let changedURLToken = PitchforkStore.resolvedEditToken(
            originalURL: serverA.url,
            candidateURL: "https://server-b.example:4790",
            typedToken: "",
            storedOriginalToken: settings.token(serverID: serverA.id)
        )
        XCTAssertNil(changedURLToken)

        // Testing Server B with resolved token sends NO Authorization header.
        let res = await store.testConnection(
            url: "https://server-b.example:4790",
            token: changedURLToken ?? ""
        )
        if case .failure(let err) = res {
            XCTFail("Expected stub /health success, got \(err)")
        }
        let serverBHealth = recorded.all.first { $0.url.contains("server-b.example") && $0.url.contains("/health") }
        XCTAssertNotNil(serverBHealth)
        XCTAssertNil(serverBHealth?.authorization, "Server A's bearer token must NEVER be sent to Server B")

        // Explicitly typing a token for Server B sends only that new token.
        let explicitToken = PitchforkStore.resolvedEditToken(
            originalURL: serverA.url,
            candidateURL: "https://server-b.example:4790",
            typedToken: "explicit-token-b",
            storedOriginalToken: settings.token(serverID: serverA.id)
        )
        XCTAssertEqual(explicitToken, "explicit-token-b")

        // Updating Server A's URL directly with nil token must NOT copy Server A's token to Server B.
        let updated = settings.updateServer(id: serverA.id, name: "Server B", url: "https://server-b.example:4790", token: nil)
        XCTAssertEqual(updated?.url, "https://server-b.example:4790")
        XCTAssertNil(KeychainStore.readToken(serverURL: "https://server-a.example:4790"))
        XCTAssertNil(KeychainStore.readToken(serverURL: "https://server-b.example:4790"))
    }

    @MainActor
    func testDeletingLastMigratedServerDoesNotResurrectAndFailedKeychainCopyPreservesLegacy() {
        let defaults = makeDefaults("legacy-no-resurrect")
        defaults.set("http://legacy-once.example:4790/", forKey: "pitchfork.daemonURL")
        defaults.set(55, forKey: "pitchfork.lastSeenSeq")
        _ = KeychainStore.saveToken("legacy-once-token")

        let firstLaunch = AppSettings(defaults: defaults)
        XCTAssertEqual(firstLaunch.savedServers.count, 1)
        XCTAssertEqual(firstLaunch.bearerToken, "legacy-once-token")
        XCTAssertNil(defaults.string(forKey: "pitchfork.daemonURL"))
        XCTAssertNil(defaults.object(forKey: "pitchfork.lastSeenSeq"))
        XCTAssertTrue(defaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        let migratedID = firstLaunch.savedServers[0].id
        XCTAssertTrue(firstLaunch.deleteServer(id: migratedID))
        XCTAssertTrue(firstLaunch.savedServers.isEmpty)

        // Restarting AppSettings MUST NOT resurrect the deleted legacy server.
        let afterDeleteRestart = AppSettings(defaults: defaults)
        XCTAssertTrue(afterDeleteRestart.savedServers.isEmpty)
        XCTAssertNil(afterDeleteRestart.activeServerId)
        XCTAssertFalse(afterDeleteRestart.hasConfiguredServer)

        // Failed Keychain copy MUST preserve legacy token/defaults and NOT create a tokenless profile.
        let failedDefaults = makeDefaults("legacy-keychain-fail")
        failedDefaults.set("http://legacy-fail.example:4790/", forKey: "pitchfork.daemonURL")
        failedDefaults.set(77, forKey: "pitchfork.lastSeenSeq")
        let backend = KeychainStore.InMemoryTestBackend()
        KeychainStore.testBackend = backend
        _ = KeychainStore.saveToken("legacy-fail-token")
        backend.failSave = true

        let failedLaunch = AppSettings(defaults: failedDefaults)
        XCTAssertTrue(failedLaunch.savedServers.isEmpty, "Must not create a tokenless profile when Keychain copy fails")
        XCTAssertEqual(KeychainStore.readToken(), "legacy-fail-token")
        XCTAssertEqual(failedDefaults.string(forKey: "pitchfork.daemonURL"), "http://legacy-fail.example:4790/")
        XCTAssertFalse(failedDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // Once Keychain writes recover, the next launch completes migration cleanly.
        backend.failSave = false
        let recoveredLaunch = AppSettings(defaults: failedDefaults)
        XCTAssertEqual(recoveredLaunch.savedServers.count, 1)
        XCTAssertEqual(recoveredLaunch.daemonURL, "http://legacy-fail.example:4790")
        XCTAssertEqual(recoveredLaunch.lastSeenSeq, 77)
        XCTAssertEqual(recoveredLaunch.bearerToken, "legacy-fail-token")
        XCTAssertNil(KeychainStore.readToken())
        XCTAssertNil(failedDefaults.string(forKey: "pitchfork.daemonURL"))
        XCTAssertTrue(failedDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))
    }

    @MainActor
    func testDelayedResponsesFromPreviousGenerationDoNotOverwriteStateOrClearLoadingFlags() async {
        let topicsGate = RequestGate()
        let threadGate = RequestGate()
        let snapshotGate = RequestGate()

        MultiServerURLProtocol.asyncHandler = { request, finish in
            let host = request.url?.host ?? ""
            let path = request.url?.path ?? ""
            if host == "old.example" && path == "/api/v1/topics" {
                topicsGate.park(finish)
                return
            }
            if host == "old.example" && path == "/api/v1/threads/thr_shared" {
                threadGate.park(finish)
                return
            }
            if host == "old.example" && path == "/api/v1/snapshot" {
                snapshotGate.park(finish)
                return
            }
            finish(200, Self.snapshotJSON)
        }

        let settings = AppSettings(defaults: makeDefaults("stale-gen"))
        let oldServer = settings.addServer(name: "Old", url: "https://old.example:4790", token: "old-tok")!
        let newServer = settings.addServer(name: "New", url: "https://new.example:4790", token: "new-tok")!
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: oldServer.url, token: "old-tok"), session: makeStubSession()))

        // Start delayed topics, thread detail, and snapshot refresh against old server.
        let oldTopicsTask = Task { await store.loadAllTopics() }
        let oldThreadTask = Task { await store.loadThreadDetail(id: "thr_shared") }
        let oldSnapshotTask = Task { await store.refreshSnapshot() }

        let enteredTopics = await topicsGate.waitUntilEntered()
        let enteredThread = await threadGate.waitUntilEntered()
        let enteredSnapshot = await snapshotGate.waitUntilEntered()
        XCTAssertTrue(enteredTopics)
        XCTAssertTrue(enteredThread)
        XCTAssertTrue(enteredSnapshot)

        // Switch to new server and populate its active state + loading flags.
        settings.selectServer(id: newServer.id)
        store.setClientForTesting(FkdClient(config: FkdClientConfig(baseURL: newServer.url, token: "new-tok"), session: makeStubSession()))
        let newTopic = Topic(id: "top_new", title: "New Server Topic", status: "active")
        store.topics = [newTopic]
        let newThreadDetail = ThreadDetailResponse(
            threadId: "thr_shared",
            thread: ThreadSummary(
                id: "thr_shared",
                forkRef: "seq:1",
                title: "New Server Thread",
                goal: "New goal",
                role: "worker",
                status: "active",
                host: "new.example",
                createdAt: "2027-01-01T00:00:00Z",
                updatedAt: "2027-01-01T00:00:00Z"
            ),
            events: [],
            totalEvents: 0,
            finalMessage: ThreadDetailResponse.FinalMessage(text: "New server message", truncated: false),
            worktree: nil,
            subtree: [],
            segments: []
        )
        store.threadPeekCache.setValue(newThreadDetail, forKey: "thr_shared")
        store.isLoading = true
        store.isRefreshing = true

        // Release stale responses from old server.
        topicsGate.release(data: Data(#"{"topics":[{"id":"top_old","title":"Old Server Topic","status":"active"}]}"#.utf8))
        threadGate.release(data: Data(#"{"threadId":"thr_shared","thread":{"id":"thr_shared","forkRef":"seq:1","title":"Old Server Thread","goal":"Old goal","role":"worker","status":"active","host":"old.example","createdAt":"2027-01-01T00:00:00Z","updatedAt":"2027-01-01T00:00:00Z"},"events":[],"totalEvents":0,"finalMessage":{"text":"Old server message","truncated":false}}"#.utf8))
        snapshotGate.release(data: Self.snapshotJSON)

        await oldTopicsTask.value
        let oldThreadResult = await oldThreadTask.value
        await oldSnapshotTask.value

        XCTAssertNil(oldThreadResult)
        XCTAssertEqual(store.topics.map(\.id), ["top_new"], "Stale topics response must not overwrite new server topics")
        XCTAssertEqual(store.cachedThreadDetail(id: "thr_shared")?.finalMessage?.text, "New server message", "Stale thread detail must not overwrite new server cache")
        XCTAssertTrue(store.isLoading, "Stale snapshot defer must not clear new server isLoading flag")
        XCTAssertTrue(store.isRefreshing, "Stale snapshot defer must not clear new server isRefreshing flag")
    }

    @MainActor
    func testFailedKeychainLoadAbortsMigrationAndAbsentTokenMigratesCleanly() {
        // 1. Keychain read failure (e.g., locked Keychain / OSStatus error) MUST abort migration
        //    without clearing legacy keys or marking migration complete.
        let loadFailDefaults = makeDefaults("legacy-keychain-load-fail")
        loadFailDefaults.set("http://legacy-locked.example:4790/", forKey: "pitchfork.daemonURL")
        loadFailDefaults.set(91, forKey: "pitchfork.lastSeenSeq")
        let backend = KeychainStore.InMemoryTestBackend()
        KeychainStore.testBackend = backend
        _ = KeychainStore.saveToken("legacy-locked-token")
        backend.failLoad = true

        let blockedLaunch = AppSettings(defaults: loadFailDefaults)
        XCTAssertTrue(blockedLaunch.savedServers.isEmpty, "Keychain read error must abort migration")
        XCTAssertNil(blockedLaunch.activeServerId)
        XCTAssertEqual(loadFailDefaults.string(forKey: "pitchfork.daemonURL"), "http://legacy-locked.example:4790/")
        XCTAssertEqual(loadFailDefaults.integer(forKey: "pitchfork.lastSeenSeq"), 91)
        XCTAssertFalse(loadFailDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // Once Keychain becomes readable, legacy token is intact and migration finishes cleanly.
        backend.failLoad = false
        XCTAssertEqual(KeychainStore.readToken(), "legacy-locked-token")

        let recoveredLaunch = AppSettings(defaults: loadFailDefaults)
        XCTAssertEqual(recoveredLaunch.savedServers.count, 1)
        XCTAssertEqual(recoveredLaunch.daemonURL, "http://legacy-locked.example:4790")
        XCTAssertEqual(recoveredLaunch.lastSeenSeq, 91)
        XCTAssertEqual(recoveredLaunch.bearerToken, "legacy-locked-token")
        XCTAssertNil(KeychainStore.readToken())
        XCTAssertNil(loadFailDefaults.string(forKey: "pitchfork.daemonURL"))
        XCTAssertNil(loadFailDefaults.object(forKey: "pitchfork.lastSeenSeq"))
        XCTAssertTrue(loadFailDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // 2. Genuine errSecItemNotFound (no legacy token stored) migrates cleanly without a token.
        let noTokenDefaults = makeDefaults("legacy-no-token")
        noTokenDefaults.set("http://legacy-notoken.example:4790/", forKey: "pitchfork.daemonURL")
        noTokenDefaults.set(22, forKey: "pitchfork.lastSeenSeq")
        XCTAssertEqual(KeychainStore.readTokenResult(), .notFound)

        let noTokenLaunch = AppSettings(defaults: noTokenDefaults)
        XCTAssertEqual(noTokenLaunch.savedServers.count, 1)
        XCTAssertEqual(noTokenLaunch.daemonURL, "http://legacy-notoken.example:4790")
        XCTAssertEqual(noTokenLaunch.lastSeenSeq, 22)
        XCTAssertEqual(noTokenLaunch.bearerToken, "")
        XCTAssertNil(noTokenDefaults.string(forKey: "pitchfork.daemonURL"))
        XCTAssertNil(noTokenDefaults.object(forKey: "pitchfork.lastSeenSeq"))
        XCTAssertTrue(noTokenDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // 3. Simulated crash after persisting savedServers but before setting legacyMigrationComplete:
        //    next launch cleans up legacy defaults + legacy token without dropping the saved server.
        let crashDefaults = makeDefaults("legacy-crash-recovery")
        let persisted = [SavedServer(id: "http://legacy-crash.example:4790", name: "Crash Node", url: "http://legacy-crash.example:4790", lastSeenSeq: 64)]
        crashDefaults.set(try! JSONEncoder().encode(persisted), forKey: "pitchfork.savedServers")
        crashDefaults.set("http://legacy-crash.example:4790", forKey: "pitchfork.activeServerId")
        crashDefaults.set("http://legacy-crash.example:4790/", forKey: "pitchfork.daemonURL")
        crashDefaults.set(64, forKey: "pitchfork.lastSeenSeq")
        _ = KeychainStore.saveToken("stale-legacy-token")
        _ = KeychainStore.saveToken("migrated-token", serverURL: "http://legacy-crash.example:4790")

        let crashRecovered = AppSettings(defaults: crashDefaults)
        XCTAssertEqual(crashRecovered.savedServers.count, 1)
        XCTAssertEqual(crashRecovered.bearerToken, "migrated-token")
        XCTAssertNil(KeychainStore.readToken())
        XCTAssertNil(crashDefaults.string(forKey: "pitchfork.daemonURL"))
        XCTAssertNil(crashDefaults.object(forKey: "pitchfork.lastSeenSeq"))
        XCTAssertTrue(crashDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))
    }

    @MainActor
    func testEditingServerURLResetsCursorWhileNameOnlyEditPreservesCursor() async {
        let settings = AppSettings(defaults: makeDefaults("edit-cursor-reset"))
        let serverA = settings.addServer(
            name: "Server A",
            url: "https://server-a.example:4790",
            token: "tok-a",
            lastSeenSeq: 42
        )!
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }
        await store.switchServer(id: serverA.id)
        settings.lastSeenSeq = 42
        store.latestSeq = 42

        // Name-only edit (same normalized URL with trailing slash) preserves lastSeenSeq and token.
        let renamed = await store.saveServerEdit(
            id: serverA.id,
            name: "Server A Renamed",
            url: "https://server-a.example:4790/",
            token: nil
        )
        XCTAssertEqual(renamed?.id, serverA.id)
        XCTAssertEqual(renamed?.name, "Server A Renamed")
        XCTAssertEqual(renamed?.lastSeenSeq, 42)
        XCTAssertEqual(settings.lastSeenSeq, 42)
        XCTAssertEqual(settings.bearerToken, "tok-a")

        // Changing the URL to a new destination resets lastSeenSeq to 0 and drops Server A's token.
        MultiServerURLProtocol.handler = { request in
            if request.url?.host == "server-b.example", request.url?.path == "/api/v1/snapshot" {
                return (200, Data(#"{"status":{"latestSeq":7,"wikiCommit":"b","defaultProvider":"","activeMainSegment":null,"activeThreads":[],"pendingApprovalsCount":0,"pendingWikiProposalsCount":0},"ledger":{"entries":[],"latestSeq":7},"threads":[],"usage":{}}"#.utf8))
            }
            return (200, Self.snapshotJSON)
        }
        let retargeted = await store.saveServerEdit(
            id: serverA.id,
            name: "Server B",
            url: "https://server-b.example:4790",
            token: nil
        )
        XCTAssertEqual(retargeted?.url, "https://server-b.example:4790")
        XCTAssertEqual(retargeted?.lastSeenSeq, 0)
        XCTAssertEqual(settings.lastSeenSeq, 0)
        XCTAssertEqual(store.latestSeq, 7, "store.latestSeq should reflect Server B's snapshot rather than Server A's cursor")
        XCTAssertNil(KeychainStore.readToken(serverURL: "https://server-a.example:4790"))
        XCTAssertNil(KeychainStore.readToken(serverURL: "https://server-b.example:4790"))

        // Direct updateServer URL change also resets lastSeenSeq to 0 even if a non-zero cursor is passed.
        settings.lastSeenSeq = 88
        let directRetarget = settings.updateServer(
            id: retargeted!.id,
            name: "Server C",
            url: "https://server-c.example:4790",
            token: "tok-c",
            lastSeenSeq: 88
        )
        XCTAssertEqual(directRetarget?.lastSeenSeq, 0)
        XCTAssertEqual(settings.lastSeenSeq, 0)
        store.disconnect()
    }

    @MainActor
    func testStalePushPermissionAndReregisterContinuationsBailOutAfterSwitch() async {
        final class ContinuationGate<T: Sendable>: @unchecked Sendable {
            private let lock = NSLock()
            private var entered = false
            private var enteredWaiters: [CheckedContinuation<Bool, Never>] = []
            private var valueWaiter: CheckedContinuation<T, Never>?

            func waitForValue() async -> T {
                await withCheckedContinuation { continuation in
                    let waitersToResume: [CheckedContinuation<Bool, Never>]
                    lock.lock()
                    entered = true
                    valueWaiter = continuation
                    waitersToResume = enteredWaiters
                    enteredWaiters.removeAll()
                    lock.unlock()
                    for waiter in waitersToResume {
                        waiter.resume(returning: true)
                    }
                }
            }

            func waitUntilEntered(timeout: TimeInterval = 3) async -> Bool {
                let alreadyEntered: Bool = {
                    lock.lock()
                    defer { lock.unlock() }
                    return entered
                }()
                if alreadyEntered { return true }
                return await withCheckedContinuation { continuation in
                    lock.lock()
                    if entered {
                        lock.unlock()
                        continuation.resume(returning: true)
                        return
                    }
                    enteredWaiters.append(continuation)
                    lock.unlock()
                    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                        guard let self else { return }
                        let timedOut: [CheckedContinuation<Bool, Never>]
                        self.lock.lock()
                        if self.entered || self.enteredWaiters.isEmpty {
                            self.lock.unlock()
                            return
                        }
                        timedOut = self.enteredWaiters
                        self.enteredWaiters.removeAll()
                        self.lock.unlock()
                        for waiter in timedOut {
                            waiter.resume(returning: false)
                        }
                    }
                }
            }

            func resume(_ value: T) {
                lock.lock()
                let waiter = valueWaiter
                valueWaiter = nil
                lock.unlock()
                waiter?.resume(returning: value)
            }
        }

        let recorded = RecordedRequests()
        MultiServerURLProtocol.handler = { request in
            recorded.record(request)
            if request.url?.path == "/api/v1/snapshot" {
                return (200, Self.snapshotJSON)
            }
            if request.url?.path == "/api/v1/push/register" {
                return (200, Data(#"{"ok":true,"apnsConfigured":true}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }

        let settings = AppSettings(defaults: makeDefaults("stale-push-cont"))
        let serverA = settings.addServer(name: "Server A", url: "https://push-a.example:4790", token: "tok-a")!
        let serverB = settings.addServer(name: "Server B", url: "https://push-b.example:4790", token: "tok-b")!
        settings.apnsDeviceToken = "device-token-123"
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }
        var remoteRegisterCalls = 0
        store.remoteNotificationsRegistrar = { remoteRegisterCalls += 1 }

        // A. Stale requestPushPermissionAndRegister continuation after switching from A -> B.
        let permissionGate = ContinuationGate<Bool>()
        store.pushAuthorizationStatusProvider = { .notDetermined }
        store.pushPermissionRequester = { await permissionGate.waitForValue() }
        await store.switchServer(id: serverA.id)

        let permissionTask = Task { await store.requestPushPermissionAndRegister() }
        let enteredPermission = await permissionGate.waitUntilEntered()
        XCTAssertTrue(enteredPermission)

        await store.switchServer(id: serverB.id)
        settings.pushEnabled = false
        permissionGate.resume(true)
        await permissionTask.value

        XCTAssertFalse(settings.pushEnabled, "Stale permission continuation must not flip pushEnabled after server switch")
        XCTAssertEqual(remoteRegisterCalls, 0)
        XCTAssertNil(store.toastMessage)
        XCTAssertFalse(recorded.all.contains { $0.url.contains("push-b.example") && $0.url.contains("/push/register") })

        // B. Stale reregisterPushDevice continuation after switching from B -> A.
        let statusGate = ContinuationGate<UNAuthorizationStatus>()
        var didParkReregisterStatus = false
        store.pushAuthorizationStatusProvider = {
            if !didParkReregisterStatus {
                didParkReregisterStatus = true
                return await statusGate.waitForValue()
            }
            return .notDetermined
        }
        store.pushPermissionRequester = { true }

        let reregisterTask = Task { await store.reregisterPushDevice() }
        let enteredStatus = await statusGate.waitUntilEntered()
        XCTAssertTrue(enteredStatus)

        await store.switchServer(id: serverA.id)
        settings.pushEnabled = false
        statusGate.resume(.authorized)
        await reregisterTask.value

        XCTAssertFalse(settings.pushEnabled, "Stale re-register continuation must not flip pushEnabled after server switch")
        XCTAssertEqual(store.pushAuthorizationStatus, .notDetermined, "Stale re-register status must not overwrite new server status")
        XCTAssertEqual(remoteRegisterCalls, 0)
        XCTAssertNil(store.toastMessage)
        XCTAssertFalse(recorded.all.contains { $0.url.contains("push-a.example") && $0.url.contains("/push/register") })

        store.disconnect()
    }

    @MainActor
    func testStalePairConnectionConfirmationDoesNotToastAfterSwitch() async {
        let oldSnapshotGate = RequestGate()
        MultiServerURLProtocol.asyncHandler = { request, finish in
            let host = request.url?.host ?? ""
            let path = request.url?.path ?? ""
            if host == "pair-old.example" && path == "/api/v1/snapshot" {
                oldSnapshotGate.park(finish)
                return
            }
            finish(200, Self.snapshotJSON)
        }

        let settings = AppSettings(defaults: makeDefaults("stale-pair-toast"))
        let serverB = settings.addServer(name: "Server B", url: "https://pair-new.example:4790", token: "tok-b")!
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }

        let pairTask = Task {
            await store.pair(with: PairingPayload(
                url: "https://pair-old.example:4790",
                token: "tok-old",
                hostName: "Old Node"
            ))
        }
        let enteredOld = await oldSnapshotGate.waitUntilEntered()
        XCTAssertTrue(enteredOld)

        // Switch to Server B while Old Node's snapshot is still pending.
        await store.switchServer(id: serverB.id)
        XCTAssertEqual(settings.activeServerId, serverB.id)
        XCTAssertNil(store.toastMessage)

        // Release Old Node's delayed snapshot; stale pair MUST NOT display "Connected to Old Node".
        oldSnapshotGate.release(data: Self.snapshotJSON)
        await pairTask.value

        XCTAssertEqual(settings.activeServerId, serverB.id)
        XCTAssertNil(store.toastMessage, "Stale pair confirmation toast must not appear after switching servers")
        store.disconnect()
    }

    @MainActor
    func testStaleRefreshPushAuthorizationStatusBailsOutWhenDemoModeChanges() async {
        final class StatusGate: @unchecked Sendable {
            private let lock = NSLock()
            private var entered = false
            private var enteredWaiters: [CheckedContinuation<Bool, Never>] = []
            private var statusWaiter: CheckedContinuation<UNAuthorizationStatus, Never>?

            func waitForStatus() async -> UNAuthorizationStatus {
                await withCheckedContinuation { continuation in
                    let waitersToResume: [CheckedContinuation<Bool, Never>]
                    lock.lock()
                    entered = true
                    statusWaiter = continuation
                    waitersToResume = enteredWaiters
                    enteredWaiters.removeAll()
                    lock.unlock()
                    for waiter in waitersToResume {
                        waiter.resume(returning: true)
                    }
                }
            }

            func waitUntilEntered(timeout: TimeInterval = 3) async -> Bool {
                let alreadyEntered: Bool = {
                    lock.lock()
                    defer { lock.unlock() }
                    return entered
                }()
                if alreadyEntered { return true }
                return await withCheckedContinuation { continuation in
                    lock.lock()
                    if entered {
                        lock.unlock()
                        continuation.resume(returning: true)
                        return
                    }
                    enteredWaiters.append(continuation)
                    lock.unlock()
                    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) { [weak self] in
                        guard let self else { return }
                        let timedOut: [CheckedContinuation<Bool, Never>]
                        self.lock.lock()
                        if self.entered || self.enteredWaiters.isEmpty {
                            self.lock.unlock()
                            return
                        }
                        timedOut = self.enteredWaiters
                        self.enteredWaiters.removeAll()
                        self.lock.unlock()
                        for waiter in timedOut {
                            waiter.resume(returning: false)
                        }
                    }
                }
            }

            func resume(_ status: UNAuthorizationStatus) {
                lock.lock()
                let waiter = statusWaiter
                statusWaiter = nil
                lock.unlock()
                waiter?.resume(returning: status)
            }
        }

        let settings = AppSettings(defaults: makeDefaults("stale-push-refresh-demo"))
        let server = settings.addServer(name: "Server A", url: "https://push-demo.example:4790", token: "tok-a")!
        let store = PitchforkStore(settings: settings)
        store.clientFactory = { FkdClient(config: $0, session: self.makeStubSession()) }
        await store.switchServer(id: server.id)
        settings.demoMode = false
        store.pushAuthorizationStatus = .notDetermined

        let gate = StatusGate()
        store.pushAuthorizationStatusProvider = { await gate.waitForStatus() }

        let task = Task { await store.refreshPushAuthorizationStatus() }
        let entered = await gate.waitUntilEntered()
        XCTAssertTrue(entered)

        // Toggle demoMode while refreshPushAuthorizationStatus is awaiting.
        settings.demoMode = true
        gate.resume(.authorized)
        await task.value

        XCTAssertEqual(
            store.pushAuthorizationStatus,
            .notDetermined,
            "Stale refreshPushAuthorizationStatus result must be ignored when demoMode toggles mid-await"
        )

        // Confirm toggling back from true -> false also guards against stale results.
        let gateReverse = StatusGate()
        store.pushAuthorizationStatusProvider = { await gateReverse.waitForStatus() }
        let reverseTask = Task { await store.refreshPushAuthorizationStatus() }
        let enteredReverse = await gateReverse.waitUntilEntered()
        XCTAssertTrue(enteredReverse)
        settings.demoMode = false
        gateReverse.resume(.denied)
        await reverseTask.value
        XCTAssertEqual(
            store.pushAuthorizationStatus,
            .notDetermined,
            "Stale refreshPushAuthorizationStatus result must be ignored when demoMode toggles back to false mid-await"
        )

        // Confirm a matching demoMode context applies the returned status normally.
        store.pushAuthorizationStatusProvider = { .authorized }
        await store.refreshPushAuthorizationStatus()
        XCTAssertEqual(store.pushAuthorizationStatus, .authorized)
        store.disconnect()
    }

    @MainActor
    func testFailedLegacyKeychainDeletionRetriesUntilSuccessOrItemNotFound() {
        let backend = KeychainStore.InMemoryTestBackend()
        KeychainStore.testBackend = backend

        // 1. Primary migration path: delete failure preserves legacy token and keeps migration incomplete.
        let defaults = makeDefaults("legacy-delete-fail")
        defaults.set("http://legacy-del.example:4790/", forKey: "pitchfork.daemonURL")
        defaults.set(19, forKey: "pitchfork.lastSeenSeq")
        _ = KeychainStore.saveToken("legacy-del-token")
        backend.failDelete = true

        let firstLaunch = AppSettings(defaults: defaults)
        XCTAssertEqual(firstLaunch.savedServers.count, 1)
        XCTAssertEqual(firstLaunch.daemonURL, "http://legacy-del.example:4790")
        XCTAssertEqual(firstLaunch.lastSeenSeq, 19)
        XCTAssertEqual(firstLaunch.bearerToken, "legacy-del-token")
        XCTAssertEqual(KeychainStore.readToken(), "legacy-del-token", "Failed delete must leave legacy token for retry")
        XCTAssertNil(defaults.string(forKey: "pitchfork.daemonURL"))
        XCTAssertNil(defaults.object(forKey: "pitchfork.lastSeenSeq"))
        XCTAssertFalse(defaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // 2. Recovery branch (!migrationDone && !migratedServers.isEmpty): still failing keeps flag false.
        let stillFailingLaunch = AppSettings(defaults: defaults)
        XCTAssertEqual(stillFailingLaunch.savedServers.count, 1)
        XCTAssertEqual(stillFailingLaunch.bearerToken, "legacy-del-token")
        XCTAssertEqual(KeychainStore.readToken(), "legacy-del-token")
        XCTAssertFalse(defaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // 3. Recovery branch succeeds once delete succeeds (errSecSuccess).
        backend.failDelete = false
        let recoveredLaunch = AppSettings(defaults: defaults)
        XCTAssertEqual(recoveredLaunch.savedServers.count, 1)
        XCTAssertEqual(recoveredLaunch.bearerToken, "legacy-del-token")
        XCTAssertNil(KeychainStore.readToken())
        XCTAssertTrue(defaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))

        // 4. Recovery branch completes cleanly when legacy item is already absent (errSecItemNotFound).
        let notFoundDefaults = makeDefaults("legacy-delete-not-found")
        let persisted = [SavedServer(id: "http://legacy-absent.example:4790", name: "Absent Node", url: "http://legacy-absent.example:4790", lastSeenSeq: 5)]
        notFoundDefaults.set(try! JSONEncoder().encode(persisted), forKey: "pitchfork.savedServers")
        notFoundDefaults.set("http://legacy-absent.example:4790", forKey: "pitchfork.activeServerId")
        _ = KeychainStore.saveToken("migrated-token", serverURL: "http://legacy-absent.example:4790")
        XCTAssertEqual(KeychainStore.readTokenResult(), .notFound)

        let notFoundLaunch = AppSettings(defaults: notFoundDefaults)
        XCTAssertEqual(notFoundLaunch.savedServers.count, 1)
        XCTAssertEqual(notFoundLaunch.bearerToken, "migrated-token")
        XCTAssertTrue(notFoundDefaults.bool(forKey: "pitchfork.legacyServerMigrationComplete"))
    }

    #if DEBUG || targetEnvironment(simulator)
    @MainActor
    func testRenderMultiServerVisualQACaptures() throws {
        guard ProcessInfo.processInfo.environment["PITCHFORK_RENDER_QA"] == "1" else {
            throw XCTSkip("Set PITCHFORK_RENDER_QA=1 to render visual QA PNGs")
        }
        let outDir = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("pitchfork-r2-qa", isDirectory: true)
        try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

        func makeStore() -> PitchforkStore {
            let defaults = makeDefaults("qa-render-\(UUID().uuidString)")
            let settings = AppSettings(defaults: defaults)
            let s1 = settings.addServer(name: "Studio Node", url: "https://studio-node.example.ts.net:4790", token: "tok-1", lastSeenSeq: 412)
            _ = settings.addServer(name: "Backup Relay", url: "https://backup-relay.example.ts.net:4790", token: "tok-2", lastSeenSeq: 189)
            _ = settings.addServer(name: "Lab Box", url: "http://lab-box.example.ts.net:4790", token: "tok-3", lastSeenSeq: 72)
            settings.activeServerId = s1?.id
            let store = PitchforkStore(settings: settings)
            store.connectionState = .connected
            store.latestSeq = 412
            return store
        }

        func render<V: View>(
            _ view: V,
            size: CGSize,
            palette: PitchforkPalette,
            posture: ShellPosture,
            trailingSafeArea: CGFloat = 0,
            filename: String
        ) throws {
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(origin: .zero, size: size))
            window.frame = CGRect(origin: .zero, size: size)
            let wrapped = view
                .environment(\.palette, palette)
                .environment(\.colorScheme, palette.isDark ? .dark : .light)
                .environment(\.shellPosture, posture)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(palette.bg)

            let host = UIHostingController(rootView: wrapped)
            host.overrideUserInterfaceStyle = palette.isDark ? .dark : .light
            host.view.backgroundColor = UIColor(palette.bg)
            if trailingSafeArea == 0 {
                host.safeAreaRegions = []
            }
            window.rootViewController = host
            window.makeKeyAndVisible()
            let extraRight = trailingSafeArea > 0 ? max(0, trailingSafeArea - window.safeAreaInsets.right) : 0
            host.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: 0, right: extraRight)
            host.view.frame = window.bounds
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.35))
            host.view.layoutIfNeeded()
            print("RENDER \(filename) bounds=\(window.bounds) safe=\(window.safeAreaInsets) hostSafe=\(host.view.safeAreaInsets)")

            let format = UIGraphicsImageRendererFormat()
            format.scale = 2.0
            let renderer = UIGraphicsImageRenderer(size: size, format: format)
            let image = renderer.image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
            }
            guard let data = image.pngData() else {
                XCTFail("Failed to encode PNG for \(filename)")
                return
            }
            try data.write(to: outDir.appendingPathComponent(filename), options: .atomic)
            window.isHidden = true
            window.rootViewController = nil
        }

        let foldedSize = CGSize(width: 466, height: 678)
        let bookSize = CGSize(width: 960, height: 678)

        for (palette, label) in [(PitchforkPalette.dark, "dark"), (PitchforkPalette.light, "light")] {
            let storeFolded = makeStore()
            storeFolded.settings.themeMode = palette.isDark ? .studioDark : .studioLight
            try render(
                NavigationStack { SettingsView() }.environment(storeFolded),
                size: foldedSize,
                palette: palette,
                posture: .folded,
                trailingSafeArea: 84,
                filename: "settings-folded-\(label).png"
            )
            try render(
                HostConnectionSheet().environment(storeFolded),
                size: foldedSize,
                palette: palette,
                posture: .folded,
                trailingSafeArea: 84,
                filename: "connection-folded-\(label).png"
            )

            let storeBook = makeStore()
            storeBook.settings.themeMode = palette.isDark ? .studioDark : .studioLight
            try render(
                HStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Main")
                            .font(.headline)
                            .foregroundStyle(palette.ink)
                        Text("Connected to studio-node.example.ts.net · seq #412")
                            .font(.caption)
                            .foregroundStyle(palette.inkSecondary)
                        Spacer()
                    }
                    .padding(16)
                    .frame(width: 440, alignment: .topLeading)
                    .frame(maxHeight: .infinity, alignment: .topLeading)
                    .background(palette.bg)
                    Divider().overlay(palette.line)
                    NavigationStack { SettingsView() }
                        .environment(storeBook)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                },
                size: bookSize,
                palette: palette,
                posture: .book,
                filename: "settings-book-\(label).png"
            )
            try render(
                HStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Main")
                            .font(.headline)
                            .foregroundStyle(palette.ink)
                        Text("Connected to studio-node.example.ts.net · seq #412")
                            .font(.caption)
                            .foregroundStyle(palette.inkSecondary)
                        Spacer()
                    }
                    .padding(16)
                    .frame(width: 440, alignment: .topLeading)
                    .frame(maxHeight: .infinity, alignment: .topLeading)
                    .background(palette.bg)
                    Divider().overlay(palette.line)
                    HostConnectionSheet()
                        .environment(storeBook)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                },
                size: bookSize,
                palette: palette,
                posture: .book,
                filename: "connection-book-\(label).png"
            )
        }

        // Expanded Add Server form capture (dark + light folded)
        let storeExpanded = makeStore()
        var name = "Staging Node"
        var url = "https://staging-node.example.ts.net:4790"
        var token = ""
        for (palette, label) in [(PitchforkPalette.dark, "dark"), (PitchforkPalette.light, "light")] {
            let expandedView = NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        Text("Add Server")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        ScanQRCodeButton {}
                        ServerManualForm(
                            displayName: Binding(get: { name }, set: { name = $0 }),
                            serverURL: Binding(get: { url }, set: { url = $0 }),
                            token: Binding(get: { token }, set: { token = $0 }),
                            tokenPlaceholder: "Unchanged (stored in Keychain)",
                            busy: false,
                            testStatus: nil,
                            onTestAndSave: {}
                        )
                    }
                    .padding(16)
                }
                .background(palette.bg)
                .navigationTitle("Connection")
                .navigationBarTitleDisplayMode(.inline)
            }
            .environment(storeExpanded)

            try render(
                expandedView,
                size: foldedSize,
                palette: palette,
                posture: .folded,
                trailingSafeArea: 84,
                filename: "add-server-expanded-folded-\(label).png"
            )
        }
    }
    #endif
}
#endif
