import Foundation
import os

public struct FkdAPIError: LocalizedError, Sendable {
    public let status: Int
    public let message: String
    public let route: String

    public var errorDescription: String? { message }
    public var isMissingRoute: Bool { status == 404 }
}

/// Payload for `POST /api/v1/push/devices`.
public struct PushDeviceRegistrationPayload: Encodable, Sendable, Equatable {
    public let deviceToken: String
    public let platform: String
    public let bundleId: String
    public let sandbox: Bool
    public let name: String

    public static var defaultIsSandbox: Bool {
        #if DEBUG
        return true
        #else
        return false
        #endif
    }

    public init(
        deviceToken: String,
        platform: String = "ios",
        bundleId: String,
        sandbox: Bool = Self.defaultIsSandbox,
        name: String = ""
    ) {
        self.deviceToken = deviceToken
        self.platform = platform
        self.bundleId = bundleId
        self.sandbox = sandbox
        self.name = name
    }

    public func jsonObject() -> [String: Any] {
        var obj: [String: Any] = [
            "deviceToken": deviceToken,
            "platform": platform,
            "bundleId": bundleId,
            "sandbox": sandbox,
        ]
        if !name.isEmpty {
            obj["name"] = name
        }
        return obj
    }
}

public enum PushDeviceRegistrationResult: Sendable, Equatable {
    case registered(apnsConfigured: Bool, message: String?)
    case rejected(message: String)
    case missingRoute

    public func statusMessage(hostLabel: String) -> String {
        switch self {
        case .registered(let apnsConfigured, let message):
            if let trimmed = message?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
            return apnsConfigured
                ? "Registered for APNs alerts with \(hostLabel)."
                : "Device saved on \(hostLabel); awaiting APNs key setup."
        case .rejected(let message):
            return message
        case .missingRoute:
            return "Daemon has no /api/v1/push/devices route yet. Use `fk notify apns-add` to enroll this token."
        }
    }
}

public struct PushDeviceResponse: Decodable, Sendable {
    public let ok: Bool?
    public let apnsConfigured: Bool?
    public let message: String?
    public let error: String?

    public static func parse(from data: Data) -> PushDeviceRegistrationResult {
        if let decoded = try? JSONDecoder().decode(PushDeviceResponse.self, from: data) {
            if decoded.ok == false {
                let errText = [decoded.message, decoded.error]
                    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .first { !$0.isEmpty }
                return .rejected(message: errText ?? "Device registration failed.")
            }
            let configured = decoded.apnsConfigured ?? true
            return .registered(apnsConfigured: configured, message: decoded.message)
        }
        return .registered(apnsConfigured: true, message: nil)
    }
}

public struct TestPushResponse: Decodable, Sendable {
    public let ok: Bool?
    public let message: String?
    public let error: String?

    public static func parse(from data: Data) -> (ok: Bool, message: String) {
        if let decoded = try? JSONDecoder().decode(TestPushResponse.self, from: data) {
            let ok = decoded.ok ?? true
            let msg = decoded.message?.trimmingCharacters(in: .whitespacesAndNewlines)
            let err = decoded.error?.trimmingCharacters(in: .whitespacesAndNewlines)
            if let msg, !msg.isEmpty {
                return (ok, msg)
            }
            if !ok, let err, !err.isEmpty {
                return (false, err)
            }
            return (ok, ok ? "Test push sent." : "Test push failed.")
        }
        return (true, "Test push sent.")
    }
}

public struct FkdClientConfig: Sendable, Equatable {
    public let baseURL: String
    public let token: String

    public init(baseURL: String, token: String = "") {
        var cleaned = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasSuffix("/") { cleaned.removeLast() }
        self.baseURL = cleaned
        self.token = token.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Pure Foundation async/await REST + WebSocket client for `fkd`.
public final class FkdClient: Sendable {
    public let config: FkdClientConfig
    private let session: URLSession
    private let decoder: JSONDecoder

    public init(config: FkdClientConfig, session: URLSession = .shared) {
        self.config = config
        self.session = session
        self.decoder = JSONDecoder()
    }

    public var hostLabel: String {
        guard let url = URL(string: config.baseURL), let host = url.host else { return "fkd" }
        return host
    }

    public func webSocketURL() -> URL? {
        guard var components = URLComponents(string: "\(config.baseURL)/api/ws") else { return nil }
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        if !config.token.isEmpty {
            var items = components.queryItems ?? []
            items.append(URLQueryItem(name: "token", value: config.token))
            components.queryItems = items
        }
        return components.url
    }

    // MARK: - Low-level HTTP

    private func makeRequest(method: String, path: String, body: Data? = nil, contentType: String? = "application/json", timeout: TimeInterval = 20) throws -> URLRequest {
        guard let url = URL(string: "\(config.baseURL)\(path)") else {
            throw FkdAPIError(status: 0, message: "Invalid daemon URL: \(config.baseURL)\(path)", route: "\(method) \(path)")
        }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            if let contentType {
                request.setValue(contentType, forHTTPHeaderField: "Content-Type")
            }
        }
        if !config.token.isEmpty {
            request.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func perform(request: URLRequest, route: String) async throws -> Data {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: route)
        }
        guard (200..<300).contains(http.statusCode) else {
            let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw FkdAPIError(status: http.statusCode, message: msg, route: route)
        }
        return data
    }

    public func get<T: Decodable & Sendable>(_ path: String, as type: T.Type = T.self, timeout: TimeInterval = 20) async throws -> T {
        let req = try makeRequest(method: "GET", path: path, body: nil, contentType: nil, timeout: timeout)
        let data = try await perform(request: req, route: "GET \(path)")
        return try decoder.decode(T.self, from: data)
    }

    public func post<T: Decodable & Sendable>(_ path: String, body: [String: JSONValue] = [:], as type: T.Type = T.self, timeout: TimeInterval = 20) async throws -> T {
        let encoded = try JSONEncoder().encode(body)
        let req = try makeRequest(method: "POST", path: path, body: encoded, timeout: timeout)
        let data = try await perform(request: req, route: "POST \(path)")
        return try decoder.decode(T.self, from: data)
    }

    public func postRaw(_ path: String, body: [String: Any] = [:], timeout: TimeInterval = 20) async throws -> Data {
        let encoded = try JSONSerialization.data(withJSONObject: body)
        let req = try makeRequest(method: "POST", path: path, body: encoded, timeout: timeout)
        return try await perform(request: req, route: "POST \(path)")
    }

    public func patchRaw(_ path: String, body: [String: Any], timeout: TimeInterval = 20) async throws -> Data {
        let encoded = try JSONSerialization.data(withJSONObject: body)
        let req = try makeRequest(method: "PATCH", path: path, body: encoded, timeout: timeout)
        return try await perform(request: req, route: "PATCH \(path)")
    }

    public func putRaw(_ path: String, body: [String: Any], timeout: TimeInterval = 20) async throws -> Data {
        let encoded = try JSONSerialization.data(withJSONObject: body)
        let req = try makeRequest(method: "PUT", path: path, body: encoded, timeout: timeout)
        return try await perform(request: req, route: "PUT \(path)")
    }

    public func deleteRaw(_ path: String, timeout: TimeInterval = 20) async throws -> Data {
        let req = try makeRequest(method: "DELETE", path: path, body: nil, contentType: nil, timeout: timeout)
        return try await perform(request: req, route: "DELETE \(path)")
    }

    // MARK: - Core State & Ledger

    public func health() async throws -> HealthResponse {
        try await get("/health", timeout: 5)
    }

    public func snapshot(ledgerLimit: Int = 200) async throws -> SnapshotResponse {
        try await get("/api/v1/snapshot?ledger_limit=\(ledgerLimit)&threads_limit=120&include_settings=1&include_approvals=1&include_proposals=1")
    }

    public func statusBoard() async throws -> StatusBoardResponse {
        try await get("/api/v1/status-board")
    }

    // MARK: - Topics, Quiet Updates & Skills

    public func skills() async throws -> [InstalledSkill] {
        struct Wrap: Decodable { let skills: [InstalledSkill] }
        do {
            return try await get("/api/v1/skills", as: Wrap.self).skills
        } catch let err as FkdAPIError where err.isMissingRoute {
            return []
        }
    }

    public func createTopic(
        title: String,
        summary: String? = nil,
        standingBar: String? = nil,
        status: String = "active",
        priority: Int = 0,
        checkIntervalMinutes: Int? = nil,
        ownershipMode: TopicOwnershipMode = .pairing
    ) async throws -> Topic {
        struct Wrap: Decodable { let topic: Topic }
        var body: [String: JSONValue] = [
            "title": .string(title),
            "status": .string(status),
            "priority": .number(Double(priority)),
            "ownershipMode": .string(ownershipMode.rawValue),
        ]
        if let summary, !summary.isEmpty { body["summary"] = .string(summary) }
        if let standingBar, !standingBar.isEmpty { body["standingBar"] = .string(standingBar) }
        if let checkIntervalMinutes { body["checkIntervalMinutes"] = .number(Double(checkIntervalMinutes)) }
        return try await post("/api/v1/topics", body: body, as: Wrap.self).topic
    }

    public static func patchTopicBody(
        title: String? = nil,
        status: String? = nil,
        priority: Int? = nil,
        ownershipMode: TopicOwnershipMode? = nil,
        standingBar: String?? = nil,
        checkIntervalMinutes: Int?? = nil,
        summary: String? = nil
    ) -> [String: Any] {
        var body: [String: Any] = [:]
        if let title { body["title"] = title }
        if let status { body["status"] = status }
        if let priority { body["priority"] = priority }
        if let ownershipMode { body["ownershipMode"] = ownershipMode.rawValue }
        if let standingBar {
            if let value = standingBar {
                body["standingBar"] = value
            } else {
                body["standingBar"] = NSNull()
            }
        }
        if let checkIntervalMinutes {
            if let value = checkIntervalMinutes {
                body["checkIntervalMinutes"] = value
            } else {
                body["checkIntervalMinutes"] = NSNull()
            }
        }
        if let summary { body["summary"] = summary }
        return body
    }

    @discardableResult
    public func patchTopic(
        id: String,
        title: String? = nil,
        status: String? = nil,
        priority: Int? = nil,
        ownershipMode: TopicOwnershipMode? = nil,
        standingBar: String?? = nil,
        checkIntervalMinutes: Int?? = nil,
        summary: String? = nil
    ) async throws -> Topic? {
        struct Wrap: Decodable { let topic: Topic? }
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let body = Self.patchTopicBody(
            title: title,
            status: status,
            priority: priority,
            ownershipMode: ownershipMode,
            standingBar: standingBar,
            checkIntervalMinutes: checkIntervalMinutes,
            summary: summary
        )
        let data = try await patchRaw("/api/v1/topics/\(enc)", body: body)
        return (try? JSONDecoder().decode(Wrap.self, from: data))?.topic
    }

    @discardableResult
    public func markTopicQuietRead(topicId: String) async throws -> Topic? {
        struct Wrap: Decodable { let topic: Topic? }
        let enc = topicId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? topicId
        let data = try await postRaw("/api/v1/topics/\(enc)/quiet-read", body: [:])
        return (try? JSONDecoder().decode(Wrap.self, from: data))?.topic
    }

    public func mergeTopics(sourceId: String, targetId: String) async throws {
        _ = try await postRaw("/api/v1/topics/merge", body: [
            "targetId": targetId,
            "sourceIds": [sourceId],
        ])
    }

    /// Clears the daemon's `Since you left` away watermark. Tolerates 404 on older daemons.
    public func catchUpMain(seq: Int? = nil, at: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let seq { body["seq"] = seq }
        if let at, !at.isEmpty { body["at"] = at }
        do {
            _ = try await postRaw("/api/v1/attention/catch-up", body: body)
        } catch let err as FkdAPIError where err.isMissingRoute {
            // Older daemons do not mount /api/v1/attention/catch-up yet.
        }
    }

    /// Reports iOS foreground/background activity so `fkd` tracks away watermarks accurately.
    public func reportClientActivity(state: String, surface: String = "composer") async {
        let payload: [String: Any] = [
            "clientId": "pitchfork-ios",
            "state": state,
            "surface": surface,
        ]
        _ = try? await postRaw("/api/v1/client/activity", body: payload)
    }

    public func topicHub(id: String) async throws -> TopicHubResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await get("/api/v1/topics/\(enc)/hub")
    }

    public static func updateTopicOwnershipModeBody(mode: TopicOwnershipMode) -> [String: Any] {
        ["ownershipMode": mode.rawValue]
    }

    public func updateTopicOwnershipMode(id: String, mode: TopicOwnershipMode) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await patchRaw(
            "/api/v1/topics/\(enc)",
            body: Self.updateTopicOwnershipModeBody(mode: mode)
        )
    }

    public func updateTopicAsset(
        topicId: String,
        kind: TopicAssetKind,
        assetId: String,
        action: TopicAssetAction
    ) async throws -> Topic {
        struct Wrap: Decodable { let topic: Topic }
        let enc = topicId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? topicId
        let res: Wrap = try await post(
            "/api/v1/topics/\(enc)/assets",
            body: [
                "kind": .string(kind.rawValue),
                "assetId": .string(assetId),
                "action": .string(action.rawValue),
            ]
        )
        return res.topic
    }

    public func ledger(beforeSeq: Int? = nil, afterSeq: Int? = nil, limit: Int = 80) async throws -> SnapshotLedger {
        var parts = ["limit=\(limit)"]
        if let beforeSeq { parts.append("before_seq=\(beforeSeq)") }
        if let afterSeq { parts.append("after_seq=\(afterSeq)") }
        return try await get("/api/v1/ledger?\(parts.joined(separator: "&"))")
    }

    public func ledgerTrace(seq: Int) async throws -> LedgerTraceResponse {
        try await get("/api/v1/ledger/\(seq)/trace")
    }

    private static let rfc3986Unreserved = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
    )

    public static func encodeRFC3986QueryValue(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: rfc3986Unreserved) ?? value
    }

    public static func chunkLedgerSummaryKeys(
        _ keys: [String],
        maxCount: Int = 40,
        maxEncodedLength: Int = 1400
    ) -> [[String]] {
        var seen = Set<String>()
        var unique: [String] = []
        for raw in keys {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && seen.insert(trimmed).inserted {
                unique.append(trimmed)
            }
        }
        guard !unique.isEmpty else { return [] }
        var chunks: [[String]] = []
        var current: [String] = []
        var currentLen = 0
        for key in unique {
            let encodedLen = encodeRFC3986QueryValue(key).count
            let nextLen = current.isEmpty ? encodedLen : currentLen + 1 + encodedLen
            if !current.isEmpty && (current.count >= maxCount || nextLen > maxEncodedLength) {
                chunks.append(current)
                current = [key]
                currentLen = encodedLen
            } else {
                current.append(key)
                currentLen = nextLen
            }
        }
        if !current.isEmpty { chunks.append(current) }
        return chunks
    }

    public func ledgerSummaries(keys: [String]? = nil) async throws -> [String: LedgerItemSummary] {
        guard let keys else {
            do {
                return try await get("/api/v1/ledger-summaries", as: LedgerSummariesResponse.self).summaries
            } catch let err as FkdAPIError where err.isMissingRoute {
                return [:]
            }
        }
        let chunks = Self.chunkLedgerSummaryKeys(keys)
        guard !chunks.isEmpty else {
            do {
                return try await get("/api/v1/ledger-summaries", as: LedgerSummariesResponse.self).summaries
            } catch let err as FkdAPIError where err.isMissingRoute {
                return [:]
            }
        }
        let requestedKeys = Set(chunks.flatMap { $0 })
        // Server URL-decodes ?keys= before splitting on ",", so fall back to unkeyed fetch if any key contains ",".
        if requestedKeys.contains(where: { $0.contains(",") }) {
            do {
                let all = try await get("/api/v1/ledger-summaries", as: LedgerSummariesResponse.self).summaries
                return all.filter { requestedKeys.contains($0.key) }
            } catch let err as FkdAPIError where err.isMissingRoute {
                return [:]
            }
        }
        var merged: [String: LedgerItemSummary] = [:]
        for chunk in chunks {
            var components = URLComponents()
            components.path = "/api/v1/ledger-summaries"
            let encodedJoined = chunk.map(Self.encodeRFC3986QueryValue).joined(separator: ",")
            components.percentEncodedQuery = "keys=\(encodedJoined)"
            let path = components.string ?? "/api/v1/ledger-summaries"
            do {
                let page = try await get(path, as: LedgerSummariesResponse.self).summaries
                for (k, v) in page { merged[k] = v }
            } catch let err as FkdAPIError where err.isMissingRoute {
                return [:]
            }
        }
        return merged
    }

    // MARK: - Main & Threads

    public static func sendMainMessageBody(
        text: String,
        provider: String? = nil,
        model: String? = nil,
        reasoningLevel: String? = nil,
        attachmentBlobs: [String] = [],
        replyToEntryId: String? = nil,
        replyToAttentionId: String? = nil,
        quotedText: String? = nil,
        topicId: String? = nil,
        mode: String? = nil
    ) -> [String: Any] {
        var body: [String: Any] = ["text": text, "async": true]
        if let provider, !provider.isEmpty { body["provider"] = provider }
        if let model, !model.isEmpty { body["model"] = model }
        if let reasoningLevel, !reasoningLevel.isEmpty { body["reasoningLevel"] = reasoningLevel }
        if !attachmentBlobs.isEmpty { body["attachmentBlobs"] = attachmentBlobs }
        if let replyToEntryId, !replyToEntryId.isEmpty { body["replyToEntryId"] = replyToEntryId }
        if let replyToAttentionId = replyToAttentionId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !replyToAttentionId.isEmpty {
            body["replyToAttentionId"] = replyToAttentionId
        }
        if let quotedText, !quotedText.isEmpty { body["quotedText"] = quotedText }
        if let topicId = topicId?.trimmingCharacters(in: .whitespacesAndNewlines), !topicId.isEmpty {
            body["topicId"] = topicId
        }
        if let mode = mode?.trimmingCharacters(in: .whitespacesAndNewlines), !mode.isEmpty {
            body["mode"] = mode
        }
        return body
    }

    private static let logger = Logger(subsystem: "pitchfork.mobile", category: "client")

    public static func decodeSendMainMessageResponse(from data: Data) -> SendMainMessageResponse? {
        do {
            return try JSONDecoder().decode(SendMainMessageResponse.self, from: data)
        } catch {
            if !data.isEmpty {
                logger.warning("Failed to decode SendMainMessageResponse (\(data.count) bytes): \(String(describing: error), privacy: .public)")
            }
            return nil
        }
    }

    @discardableResult
    public func sendMainMessage(
        text: String,
        provider: String? = nil,
        model: String? = nil,
        reasoningLevel: String? = nil,
        attachmentBlobs: [String] = [],
        replyToEntryId: String? = nil,
        replyToAttentionId: String? = nil,
        quotedText: String? = nil,
        topicId: String? = nil,
        mode: String? = nil
    ) async throws -> Data {
        let body = Self.sendMainMessageBody(
            text: text,
            provider: provider,
            model: model,
            reasoningLevel: reasoningLevel,
            attachmentBlobs: attachmentBlobs,
            replyToEntryId: replyToEntryId,
            replyToAttentionId: replyToAttentionId,
            quotedText: quotedText,
            topicId: topicId,
            mode: mode
        )
        return try await postRaw("/api/v1/main/message", body: body)
    }

    public static func interruptRequestBody(ownerId: String = "main", turnIds: [String]? = nil) -> [String: Any] {
        guard ownerId == "main", let turnIds else { return [:] }
        let cleaned = ActiveTurn.normalizeTopicIds(turnIds) ?? []
        return ["turnIds": cleaned]
    }

    public func interrupt(ownerId: String = "main", turnIds: [String]? = nil) async throws {
        let path = ownerId == "main"
            ? "/api/v1/main/interrupt"
            : "/api/v1/threads/\(ownerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ownerId)/interrupt"
        let body = Self.interruptRequestBody(ownerId: ownerId, turnIds: turnIds)
        _ = try await postRaw(path, body: body)
    }

    public func switchModel(ownerId: String = "main", provider: String, model: String?) async throws {
        let path = ownerId == "main"
            ? "/api/v1/main/switch"
            : "/api/v1/threads/\(ownerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ownerId)/switch"
        var body: [String: Any] = ["provider": provider]
        if let model, !model.isEmpty { body["model"] = model }
        _ = try await postRaw(path, body: body)
    }

    public func threadDetail(id: String) async throws -> ThreadDetailResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await get("/api/v1/threads/\(enc)?detail=full&limit=400")
    }

    /// Lightweight transcript fetch omitting spilled tool outputs for inline peek expansion.
    public func threadPeek(id: String, limit: Int = 200) async throws -> ThreadDetailResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await get("/api/v1/threads/\(enc)?detail=tools&limit=\(max(1, limit))")
    }

    public func steerThread(id: String, message: String, interrupt: Bool = false) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/threads/\(enc)/steer", body: ["message": message, "interrupt": interrupt])
    }

    public func landThread(id: String, summary: String, merge: MergeMode = .ffOnly) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/threads/\(enc)/land", body: ["summary": summary, "merge": merge.rawValue])
    }

    public func discardThread(id: String, reason: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/threads/\(enc)/discard", body: ["reason": reason])
    }

    // MARK: - Smart Queue

    public func sendQueuedNow(id: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/queue/\(enc)/send-now")
    }

    public func forkQueuedNow(id: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/queue/\(enc)/fork-now")
    }

    public func deleteQueued(id: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await deleteRaw("/api/v1/queue/\(enc)")
    }

    public func reorderQueue(orderedIds: [String], ownerId: String = "main") async throws {
        _ = try await postRaw("/api/v1/queue/reorder", body: ["orderedIds": orderedIds, "ownerId": ownerId])
    }

    public func groupQueue(ids: [String]) async throws {
        _ = try await postRaw("/api/v1/queue/group", body: ["ids": ids])
    }

    public func ungroupQueue(id: String? = nil, groupId: String? = nil) async throws {
        var body: [String: Any] = [:]
        if let id { body["id"] = id }
        if let groupId { body["groupId"] = groupId }
        _ = try await postRaw("/api/v1/queue/ungroup", body: body)
    }

    // MARK: - Unified Attention Queue (Slice 1/3 Contract)

    public func listAttention(topicId: String? = nil, status: String = "open") async throws -> AttentionQueueResponse {
        var comps: [String] = []
        let encStatus = status.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? status
        comps.append("status=\(encStatus)")
        if let topicId = topicId?.trimmingCharacters(in: .whitespacesAndNewlines), !topicId.isEmpty {
            let encTopic = topicId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? topicId
            comps.append("topic_id=\(encTopic)")
        }
        return try await get("/api/v1/attention?\(comps.joined(separator: "&"))")
    }

    public func answerAttention(id: String, optionId: String? = nil, text: String? = nil) async throws -> AttentionMutationResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var body: [String: Any] = [:]
        if let optionId = optionId?.trimmingCharacters(in: .whitespacesAndNewlines), !optionId.isEmpty {
            body["optionId"] = optionId
        }
        if let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            body["text"] = text
        }
        let data = try await postRaw("/api/v1/attention/\(enc)/answer", body: body)
        return try decoder.decode(AttentionMutationResponse.self, from: data)
    }

    public func approveAttention(id: String, decision: String, reason: String? = nil) async throws -> AttentionMutationResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var body: [String: Any] = ["decision": decision]
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            body["reason"] = reason
        }
        let data = try await postRaw("/api/v1/attention/\(enc)/approve", body: body)
        return try decoder.decode(AttentionMutationResponse.self, from: data)
    }

    public func ackAttention(id: String) async throws -> AttentionMutationResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let data = try await postRaw("/api/v1/attention/\(enc)/ack", body: [:])
        return try decoder.decode(AttentionMutationResponse.self, from: data)
    }

    /// Cancels/dismisses an open `secret`, `decision`, or `notice` via `/api/v1/attention/:id/cancel`.
    /// Approvals stay fail-closed on the daemon (HTTP 409).
    public func cancelAttention(id: String, reason: String? = nil) async throws -> AttentionMutationResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var body: [String: Any] = [:]
        if let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
            body["reason"] = reason
        }
        let data = try await postRaw("/api/v1/attention/\(enc)/cancel", body: body)
        return try decoder.decode(AttentionMutationResponse.self, from: data)
    }

    public func triggerAttentionAction(id: String) async throws -> AttentionMutationResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let data = try await postRaw("/api/v1/attention/\(enc)/action", body: [:])
        return try decoder.decode(AttentionMutationResponse.self, from: data)
    }

    /// Sends a secret value straight to `/api/v1/attention/:id/secret`. Never logs or persists the value.
    public func fulfillAttentionSecret(id: String, value: String) async throws -> AttentionMutationResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let data = try await postRaw("/api/v1/attention/\(enc)/secret", body: ["value": value])
        return try decoder.decode(AttentionMutationResponse.self, from: data)
    }

    // MARK: - Approvals, Wiki Proposals & Status Dismiss

    public func resolveApproval(id: String, decision: String, reason: String? = nil) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let normalizedDecision = decision == "approve" ? "allow" : decision
        var body: [String: Any] = ["kind": "approval", "decision": normalizedDecision]
        if let reason, !reason.isEmpty { body["reason"] = reason }
        _ = try await postRaw("/api/v1/approvals/\(enc)/resolve", body: body)
    }

    public func decideApproval(id: String, decision: String, reason: String? = nil) async throws {
        try await resolveApproval(id: id, decision: decision, reason: reason)
    }

    public func answerQuestion(id: String, answers: [String], freeText: String? = nil) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var body: [String: Any] = ["kind": "user_question", "answers": answers]
        if let freeText, !freeText.isEmpty { body["freeText"] = freeText }
        _ = try await postRaw("/api/v1/approvals/\(enc)/resolve", body: body)
    }

    /// Builds the JSON payload for `POST /api/v1/status/dismiss`.
    public static func dismissStatusItemBody(
        itemId: String,
        inboxId: String? = nil,
        approvalId: String? = nil,
        proposalId: String? = nil,
        threadId: String? = nil,
        taskId: String? = nil
    ) -> [String: Any] {
        var body: [String: Any] = ["itemId": itemId]
        if let inboxId = inboxId?.trimmingCharacters(in: .whitespacesAndNewlines), !inboxId.isEmpty {
            body["inboxId"] = inboxId
        }
        if let approvalId = approvalId?.trimmingCharacters(in: .whitespacesAndNewlines), !approvalId.isEmpty {
            body["approvalId"] = approvalId
        }
        if let proposalId = proposalId?.trimmingCharacters(in: .whitespacesAndNewlines), !proposalId.isEmpty {
            body["proposalId"] = proposalId
        }
        if let threadId = threadId?.trimmingCharacters(in: .whitespacesAndNewlines), !threadId.isEmpty {
            body["threadId"] = threadId
        }
        if let taskId = taskId?.trimmingCharacters(in: .whitespacesAndNewlines), !taskId.isEmpty {
            body["taskId"] = taskId
        }
        return body
    }

    /// Dismisses any `Needs you` item via `POST /api/v1/status/dismiss`, falling back gracefully on 404
    /// to per-kind approval/proposal routes so older daemons still dismiss seamlessly.
    public func dismissStatusItem(
        itemId: String,
        inboxId: String? = nil,
        approvalId: String? = nil,
        proposalId: String? = nil,
        threadId: String? = nil,
        taskId: String? = nil
    ) async throws {
        let body = Self.dismissStatusItemBody(
            itemId: itemId,
            inboxId: inboxId,
            approvalId: approvalId,
            proposalId: proposalId,
            threadId: threadId,
            taskId: taskId
        )
        do {
            _ = try await postRaw("/api/v1/status/dismiss", body: body)
        } catch let err as FkdAPIError where err.isMissingRoute {
            if let approvalId = approvalId?.trimmingCharacters(in: .whitespacesAndNewlines), !approvalId.isEmpty {
                try await decideApproval(id: approvalId, decision: "deny", reason: "Dismissed by user")
            } else if let proposalId = proposalId?.trimmingCharacters(in: .whitespacesAndNewlines), !proposalId.isEmpty {
                try await rejectWikiProposal(id: proposalId, reason: "Dismissed by user")
            }
        }
    }

    public func wikiProposals(status: String = "pending") async throws -> [WikiProposalRecord] {
        struct Wrap: Decodable { let proposals: [WikiProposalRecord] }
        let enc = status.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? status
        return try await get("/api/v1/wiki/proposals?status=\(enc)", as: Wrap.self).proposals
    }

    public func approveWikiProposal(id: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/wiki/proposals/\(enc)/approve")
    }

    public func rejectWikiProposal(id: String, reason: String = "Rejected by user") async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await postRaw("/api/v1/wiki/proposals/\(enc)/reject", body: ["reason": reason])
    }

    // MARK: - Blobs & Audio Transcription

    public func uploadBlob(data: Data, filename: String, mimeType: String) async throws -> String {
        struct UploadResp: Decodable { let hash: String }
        let resData = try await postRaw(
            "/api/v1/blobs",
            body: [
                "contentBase64": data.base64EncodedString(),
                "filename": filename,
                "mimeType": mimeType,
            ],
            timeout: 60
        )
        return try decoder.decode(UploadResp.self, from: resData).hash
    }

    public func blobURL(for hash: String) -> URL? {
        let enc = hash.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? hash
        return URL(string: "\(config.baseURL)/api/v1/blobs/\(enc)")
    }

    public func fetchBlob(hash: String) async throws -> Data {
        try await fetchBlobWithMetadata(hash: hash).data
    }

    /// Fetches `/api/v1/blobs/:hash` using header-based bearer auth (never tokens in URLs or logs)
    /// and returns both the raw bytes and normalized HTTP `Content-Type` header when present.
    public func fetchBlobWithMetadata(hash: String) async throws -> (data: Data, contentType: String?) {
        let enc = hash.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? hash
        let req = try makeRequest(method: "GET", path: "/api/v1/blobs/\(enc)", body: nil, contentType: nil, timeout: 30)
        let (data, response) = try await session.data(for: req)
        let route = "GET /api/v1/blobs/:hash"
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: route)
        }
        guard (200..<300).contains(http.statusCode) else {
            let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw FkdAPIError(status: http.statusCode, message: msg, route: route)
        }
        let mime = MediaBlobSniffer.normalizedContentType(http.value(forHTTPHeaderField: "Content-Type"))
        return (data, mime)
    }

    public func transcribeAudio(data: Data, mimeType: String = "audio/m4a") async throws -> String {
        struct Resp: Decodable { let text: String? }
        let encodedMime = mimeType.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? mimeType
        let req = try makeRequest(
            method: "POST",
            path: "/api/v1/audio/transcribe?mimeType=\(encodedMime)",
            body: data,
            contentType: mimeType,
            timeout: 60
        )
        do {
            let resData = try await perform(request: req, route: "POST /api/v1/audio/transcribe")
            return try decoder.decode(Resp.self, from: resData).text ?? ""
        } catch let err as FkdAPIError where err.status == 400 || err.status == 415 {
            let resData = try await postRaw(
                "/api/v1/audio/transcribe",
                body: [
                    "audioBase64": data.base64EncodedString(),
                    "mimeType": mimeType,
                    "filename": "dictation.m4a",
                ],
                timeout: 60
            )
            return try decoder.decode(Resp.self, from: resData).text ?? ""
        }
    }

    // MARK: - Pages, Designs, Whiteboards & Wiki

    public func listPages(query: String? = nil) async throws -> [PageSummary] {
        var body: [String: JSONValue] = ["limit": .number(100)]
        if let query, !query.isEmpty { body["query"] = .string(query) }
        return try await post("/api/v1/pages/pagesList", body: body)
    }

    public func readPage(id: String) async throws -> PageDetail {
        try await post("/api/v1/pages/pagesRead", body: ["id": .string(id)])
    }

    public func createPage(title: String, body: String) async throws -> PageDetail {
        try await post("/api/v1/pages/pagesCreate", body: [
            "title": .string(title),
            "body": .string(body),
            "kind": .string("note"),
        ])
    }

    public func editPage(id: String, expectedRev: String, title: String, body: String) async throws -> PageDetail {
        try await post("/api/v1/pages/pagesEdit", body: [
            "id": .string(id),
            "expectedRev": .string(expectedRev),
            "title": .string(title),
            "body": .string(body),
        ])
    }

    public func addPageComment(pageId: String, body: String, quote: String? = nil, state: String = "draft") async throws -> PageComment {
        var payload: [String: JSONValue] = [
            "pageId": .string(pageId),
            "body": .string(body),
            "state": .string(state),
        ]
        if let quote, !quote.isEmpty { payload["quote"] = .string(quote) }
        return try await post("/api/v1/pages/pagesCommentAdd", body: payload)
    }

    public func listDesigns() async throws -> [DesignSummary] {
        struct Wrap: Decodable { let designs: [DesignSummary] }
        let req = try makeRequest(method: "GET", path: "/api/v1/designs", body: nil, contentType: nil)
        let data = try await perform(request: req, route: "GET /api/v1/designs")
        return try decoder.decode(Wrap.self, from: data).designs
    }

    public func readDesign(id: String) async throws -> DesignDetail {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await get("/api/v1/designs/\(enc)")
    }

    public func createDesign(title: String) async throws -> DesignDetail {
        try await post("/api/v1/designs/create", body: ["title": .string(title)])
    }

    public func saveDesignBoard(designId: String, elements: [WhiteboardElement]) async throws {
        let elemData = try JSONEncoder().encode(elements)
        let elemObj = try JSONSerialization.jsonObject(with: elemData)
        _ = try await postRaw("/api/v1/designs/board", body: [
            "designId": designId,
            "elements": elemObj,
        ])
    }

    public func addDesignComment(designId: String, screenId: String, body: String, anchor: DesignPoint?) async throws -> DesignComment {
        var payload: [String: JSONValue] = [
            "designId": .string(designId),
            "screenId": .string(screenId),
            "body": .string(body),
            "state": .string("draft"),
        ]
        if let anchor {
            payload["anchor"] = .object(["x": .number(anchor.x), "y": .number(anchor.y)])
        }
        return try await post("/api/v1/designs/commentAdd", body: payload)
    }

    public func designScreenHTML(designId: String, screenId: String) async throws -> String {
        struct Resp: Decodable {
            let html: String?
            let rawHtml: String?
        }
        let res: Resp = try await post("/api/v1/designs/screenHtml", body: [
            "designId": .string(designId),
            "screenId": .string(screenId),
            "injectBridge": .bool(false),
        ])
        if let raw = res.rawHtml, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return raw
        }
        if let html = res.html, !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return html
        }
        throw FkdAPIError(status: 500, message: "Screen returned empty HTML.", route: "POST /api/v1/designs/screenHtml")
    }

    public func wikiTree() async throws -> [WikiTreeEntry] {
        struct Wrap: Decodable { let entries: [WikiTreeEntry] }
        return try await get("/api/v1/wiki/tree", as: Wrap.self).entries
    }

    public func wikiNode(path: String) async throws -> WikiNode {
        struct Wrap: Decodable { let node: WikiNode }
        let enc = path.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? path
        return try await get("/api/v1/wiki/node?path=\(enc)", as: Wrap.self).node
    }

    public struct WikiWriteResult: Decodable, Sendable {
        public let gitCommit: String
        public let node: WikiNode
    }

    public func writeWikiNode(path: String, content: String, reason: String = "Edited directly on iOS") async throws -> WikiWriteResult {
        try await post(
            "/api/v1/wiki/node",
            body: [
                "path": .string(path),
                "content": .string(content),
                "reason": .string(reason),
            ],
            as: WikiWriteResult.self
        )
    }

    public func wikiUsage(zeroHits: Bool = false) async throws -> [WikiUsageStats] {
        struct Wrap: Decodable { let rows: [WikiUsageStats] }
        let q = zeroHits ? "?zero_hits=1" : ""
        do {
            return try await get("/api/v1/wiki/usage\(q)", as: Wrap.self).rows
        } catch let err as FkdAPIError where err.isMissingRoute {
            return []
        }
    }

    @discardableResult
    public func recordWikiUsage(path: String, kind: String = "read") async throws -> WikiUsageStats? {
        struct Wrap: Decodable { let usage: WikiUsageStats? }
        do {
            return try await post(
                "/api/v1/wiki/usage",
                body: ["path": .string(path), "kind": .string(kind)],
                as: Wrap.self
            ).usage
        } catch let err as FkdAPIError where err.isMissingRoute {
            return nil
        }
    }

    public func wikiCullBatches(limit: Int = 20) async throws -> [WikiCullBatch] {
        struct Wrap: Decodable { let batches: [WikiCullBatch] }
        do {
            return try await get("/api/v1/wiki/cull?limit=\(max(1, limit))", as: Wrap.self).batches
        } catch let err as FkdAPIError where err.isMissingRoute {
            return []
        }
    }

    public func triggerWikiCull(reason: String? = nil) async throws -> WikiCullTriggerResult {
        var body: [String: JSONValue] = [:]
        if let reason, !reason.isEmpty { body["reason"] = .string(reason) }
        return try await post("/api/v1/wiki/cull", body: body, as: WikiCullTriggerResult.self)
    }

    public func applyWikiCullBatch(id: String) async throws -> WikiCullApplyResult {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await post("/api/v1/wiki/cull/\(enc)/apply", as: WikiCullApplyResult.self)
    }

    public func dismissWikiCullBatch(id: String) async throws -> WikiCullBatch {
        struct Wrap: Decodable { let batch: WikiCullBatch }
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await post("/api/v1/wiki/cull/\(enc)/dismiss", as: Wrap.self).batch
    }

    public func library() async throws -> (pages: [PageSummary], designs: [DesignSummary]) {
        struct Wrap: Decodable {
            let pages: [PageSummary]
            let designs: [DesignSummary]
        }
        do {
            let res = try await get("/api/v1/library", as: Wrap.self)
            return (res.pages, res.designs)
        } catch let err as FkdAPIError where err.isMissingRoute {
            async let p = listPages()
            async let d = listDesigns()
            return (try await p, try await d)
        }
    }

    public static func buildReviewSendPayload(
        items: [ReviewSendItemPayload],
        targetThreadId: String = "main",
        async: Bool = true
    ) -> [String: Any] {
        [
            "targetThreadId": targetThreadId,
            "async": async,
            "items": items.map { item in
                [
                    "artifactKind": item.artifactKind,
                    "artifactId": item.artifactId,
                    "commentIds": item.commentIds,
                ]
            },
        ]
    }

    public func sendReview(
        items: [ReviewSendItemPayload],
        targetThreadId: String = "main",
        async: Bool = true
    ) async throws -> ReviewSendResult {
        let body = Self.buildReviewSendPayload(items: items, targetThreadId: targetThreadId, async: async)
        let data = try await postRaw("/api/v1/reviews/send", body: body)
        return try JSONDecoder().decode(ReviewSendResult.self, from: data)
    }

    // MARK: - Providers, Settings, Extensions & Push

    public func providers() async throws -> [ProviderInfo] {
        struct Wrap: Decodable { let providers: [ProviderInfo] }
        return try await get("/api/v1/providers", as: Wrap.self).providers
    }

    public func models(for provider: String) async throws -> [ModelInfo] {
        struct Wrap: Decodable { let models: [ModelInfo] }
        let enc = provider.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? provider
        return try await get("/api/v1/providers/\(enc)/models", as: Wrap.self).models
    }

    public func settingsRaw() async throws -> SettingsPayload {
        try await get("/api/v1/settings/raw")
    }

    public func saveSettingsRaw(_ raw: String) async throws {
        _ = try await putRaw("/api/v1/settings/raw", body: ["raw": raw])
    }

    public func patchSettings(_ patch: [String: Any]) async throws {
        _ = try await patchRaw("/api/v1/settings", body: patch)
    }

    public func extensions() async throws -> [ExtensionManifest] {
        struct Wrap: Decodable { let extensions: [ExtensionManifest] }
        return try await get("/api/v1/extensions", as: Wrap.self).extensions
    }

    public func setExtensionEnabled(id: String, enabled: Bool) async throws -> ExtensionLifecycleResult {
        let enc = try Self.strictPathSegment(id, label: "extension id")
        let action = enabled ? "enable" : "disable"
        let path = "/api/v1/extensions/\(enc)/\(action)"
        let encoded = try JSONSerialization.data(withJSONObject: [:])
        let req = try makeRequest(method: "POST", path: path, body: encoded)
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: "POST \(path)")
        }
        // fkd returns HTTP 409 with structured JSON when an extension requires approval or fails to load.
        if (200..<300).contains(http.statusCode) || http.statusCode == 409 {
            if let decoded = try? decoder.decode(ExtensionLifecycleResult.self, from: data) {
                return decoded
            }
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
        throw FkdAPIError(status: http.statusCode, message: msg, route: "POST \(path)")
    }

    public func approveExtension(id: String, capabilities: [String]? = nil) async throws -> ExtensionLifecycleResult {
        let enc = try Self.strictPathSegment(id, label: "extension id")
        let path = "/api/v1/extensions/\(enc)/approve"
        var body: [String: Any] = [:]
        if let capabilities { body["capabilities"] = capabilities }
        let encoded = try JSONSerialization.data(withJSONObject: body)
        let req = try makeRequest(method: "POST", path: path, body: encoded)
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: "POST \(path)")
        }
        if (200..<300).contains(http.statusCode) || http.statusCode == 409 {
            if let decoded = try? decoder.decode(ExtensionLifecycleResult.self, from: data) {
                return decoded
            }
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
        throw FkdAPIError(status: http.statusCode, message: msg, route: "POST \(path)")
    }

    public func reloadExtensions() async throws -> ExtensionReloadResult {
        try await post("/api/v1/extensions/reload", body: [:], as: ExtensionReloadResult.self)
    }

    private static let strictSegmentAllowed = CharacterSet(
        charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"
    )

    /// Strict single URL path-segment encoder: rejects traversal, slashes, query/fragment delimiters,
    /// percent-encoding bypasses, and control characters so untrusted IDs can never escape a route.
    static func strictPathSegment(_ raw: String, label: String) throws -> String {
        guard !raw.isEmpty,
              raw != ".",
              raw != "..",
              !raw.contains(".."),
              !raw.contains("/"),
              !raw.contains("\\"),
              !raw.contains("?"),
              !raw.contains("#"),
              !raw.contains("%"),
              !raw.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }),
              let enc = raw.addingPercentEncoding(withAllowedCharacters: Self.strictSegmentAllowed)
        else {
            throw FkdAPIError(status: 400, message: "Invalid \(label)", route: label)
        }
        return enc
    }

    public func deleteExtension(id: String) async throws -> ExtensionDeleteResult {
        let enc = try Self.strictPathSegment(id, label: "extension id")
        let path = "/api/v1/extensions/\(enc)"
        let req = try makeRequest(method: "DELETE", path: path, body: nil)
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: "DELETE \(path)")
        }
        guard (200..<300).contains(http.statusCode) else {
            let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw FkdAPIError(status: http.statusCode, message: msg, route: "DELETE \(path)")
        }
        return try decoder.decode(ExtensionDeleteResult.self, from: data)
    }

    public func extensionView(extId: String, viewId: String) async throws -> ExtensionViewPayload {
        let encExt = try Self.strictPathSegment(extId, label: "extension id")
        let encView = try Self.strictPathSegment(viewId, label: "view id")
        return try await get("/api/v1/ext/\(encExt)/views/\(encView)", as: ExtensionViewPayload.self)
    }

    public func extensionActionData(
        extId: String,
        actionId: String,
        payloadData: Data
    ) async throws -> ExtensionActionResult {
        let encExt = try Self.strictPathSegment(extId, label: "extension id")
        let encAction = try Self.strictPathSegment(actionId, label: "action id")
        let path = "/api/v1/ext/\(encExt)/actions/\(encAction)"
        let req = try makeRequest(method: "POST", path: path, body: payloadData)
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: "POST \(path)")
        }
        guard (200..<300).contains(http.statusCode) else {
            let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw FkdAPIError(status: http.statusCode, message: msg, route: "POST \(path)")
        }
        return try decoder.decode(ExtensionActionResult.self, from: data)
    }

    public func extensionCommand(
        extId: String,
        cmdName: String,
        args: [String] = []
    ) async throws -> ExtensionCommandResult {
        let encExt = try Self.strictPathSegment(extId, label: "extension id")
        let encCmd = try Self.strictPathSegment(cmdName, label: "command name")
        return try await post(
            "/api/v1/ext/\(encExt)/commands/\(encCmd)",
            body: ["args": .array(args.map { .string($0) })],
            as: ExtensionCommandResult.self
        )
    }

    /// Fetches Tier-B panel HTML using Bearer auth on the host side so tokens never enter WKWebView URLs or JS.
    public func extensionPanelHtml(extId: String, panelId: String) async throws -> String {
        let encExt = try Self.strictPathSegment(extId, label: "extension id")
        let encPanel = try Self.strictPathSegment(panelId, label: "panel id")
        let path = "/api/v1/extensions/\(encExt)/panels/\(encPanel)"
        var req = try makeRequest(method: "GET", path: path, body: nil)
        req.setValue("text/html, */*", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: "GET \(path)")
        }
        guard (200..<300).contains(http.statusCode) else {
            let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let msg = (parsed?["error"] as? String) ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw FkdAPIError(status: http.statusCode, message: msg, route: "GET \(path)")
        }
        return String(data: data, encoding: .utf8) ?? ""
    }

    /// Host-side authenticated proxy for Tier-B panel `route.fetch`, strictly scoped to `/ext/<extId>/`.
    public func extensionRouteFetchData(
        extId: String,
        method: String,
        subPath: String,
        bodyData: Data? = nil
    ) async throws -> (ok: Bool, status: Int, data: Data) {
        let cleanMethod = method.uppercased()
        guard ["GET", "POST", "PUT", "PATCH", "DELETE"].contains(cleanMethod) else {
            throw FkdAPIError(status: 400, message: "Unsupported route method: \(method)", route: "route.fetch")
        }
        guard let safeSub = PanelRpcBridge.validateRouteSubPath(subPath, extId: extId) else {
            throw FkdAPIError(status: 403, message: "Extension route path escapes /ext/\(extId)/ namespace", route: "route.fetch")
        }
        let path = "/ext/\(extId)\(safeSub)"
        var req = try makeRequest(method: cleanMethod, path: path, body: cleanMethod == "GET" ? nil : bodyData)
        req.setValue("application/json, text/plain, */*", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw FkdAPIError(status: 0, message: "Non-HTTP response from daemon", route: "\(cleanMethod) \(path)")
        }
        return (ok: (200..<300).contains(http.statusCode), status: http.statusCode, data: data)
    }

    /// Calls `POST /api/v1/push/devices` if the daemon mounts it; returns `.missingRoute` on 404 so UI can show CLI fallback.
    public func registerPushDevice(
        token: String,
        bundleId: String,
        sandbox: Bool = PushDeviceRegistrationPayload.defaultIsSandbox,
        name: String = ""
    ) async throws -> PushDeviceRegistrationResult {
        let payload = PushDeviceRegistrationPayload(
            deviceToken: token,
            platform: "ios",
            bundleId: bundleId,
            sandbox: sandbox,
            name: name
        )
        do {
            let data = try await postRaw("/api/v1/push/devices", body: payload.jsonObject())
            return PushDeviceResponse.parse(from: data)
        } catch let err as FkdAPIError where err.isMissingRoute {
            return .missingRoute
        }
    }

    /// Calls `POST /api/v1/push/test` if the daemon mounts it; gracefully handles 404 if daemon isn't updated yet.
    public func sendTestPush(deviceToken: String?) async throws -> (ok: Bool, message: String) {
        var body: [String: Any] = [:]
        if let deviceToken, !deviceToken.isEmpty {
            body["deviceToken"] = deviceToken
        }
        do {
            let data = try await postRaw("/api/v1/push/test", body: body)
            return TestPushResponse.parse(from: data)
        } catch let err as FkdAPIError where err.isMissingRoute {
            return (false, "Daemon has no /api/v1/push/test route yet.")
        }
    }

    public func reportWorkbenchContext(activeKind: String, title: String, artifactId: String? = nil, path: String? = nil) async {
        var tab: [String: Any] = [
            "id": "mobile-\(activeKind)",
            "kind": activeKind,
            "title": title,
        ]
        if let artifactId { tab["artifactId"] = artifactId }
        if let path { tab["path"] = path }
        let state: [String: Any] = [
            "open": true,
            "side": "right",
            "activeTab": tab,
            "tabs": [tab],
            "updatedAt": PitchforkTime.isoString(),
        ]
        _ = try? await postRaw("/api/v1/workbench/context", body: ["clientId": "pitchfork-ios", "state": state])
    }
}

// MARK: - Live WebSocket Streaming

public enum ConnectionState: String, Sendable {
    case disconnected
    case connecting
    case connected
    case demo
}

@MainActor
public final class FkdStreamClient {
    private var client: FkdClient?
    private var task: URLSessionWebSocketTask?
    private var reconnectTask: Task<Void, Never>?
    private var pingTimer: Timer?
    private var connectedAt: Date?
    private var attempt = 0
    private var running = false
    private var paused = false
    private var hasConnectedOnce = false
    /// Monotonic token incremented whenever a connection attempt starts, stops,
    /// is paused without a live socket, or schedules a reconnect. Stale callbacks
    /// and superseded reconnect tasks compare against this token and bail out.
    public private(set) var connectGeneration: UInt64 = 0

    public var onEvent: ((ServerEvent) -> Void)?
    public var onStateChange: ((ConnectionState) -> Void)?
    public var onReconnectSync: (() -> Void)?

    public init() {}

    /// Returns `true` only when the stream is active, unpaused, and `generation`
    /// matches the latest connection generation.
    public func isCurrentGeneration(_ generation: UInt64) -> Bool {
        running && !paused && generation == connectGeneration
    }

    @discardableResult
    private func advanceGeneration() -> UInt64 {
        connectGeneration &+= 1
        return connectGeneration
    }

    public func start(client: FkdClient) {
        stop()
        self.client = client
        running = true
        paused = false
        attempt = 0
        hasConnectedOnce = false
        connect()
    }

    public func stop() {
        running = false
        paused = false
        advanceGeneration()
        reconnectTask?.cancel()
        reconnectTask = nil
        pingTimer?.invalidate()
        pingTimer = nil
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        connectedAt = nil
    }

    /// Pauses background ping/reconnect timers while keeping the logical session configured.
    public func setPaused(_ shouldPause: Bool) {
        guard paused != shouldPause else { return }
        paused = shouldPause
        if shouldPause {
            pingTimer?.invalidate()
            pingTimer = nil
            reconnectTask?.cancel()
            reconnectTask = nil
            if task == nil {
                advanceGeneration()
            }
        } else if running {
            reconnectTask?.cancel()
            reconnectTask = nil
            if task == nil {
                connect()
            } else {
                startPingTimer(generation: connectGeneration)
            }
        }
    }

    public func sendWorkbenchContext(kind: String, title: String, artifactId: String? = nil, path: String? = nil) {
        guard let task else { return }
        var tab: [String: Any] = ["id": "mobile-\(kind)", "kind": kind, "title": title]
        if let artifactId { tab["artifactId"] = artifactId }
        if let path { tab["path"] = path }
        let payload: [String: Any] = [
            "type": "workbench_context",
            "clientId": "pitchfork-ios",
            "state": [
                "open": true,
                "side": "right",
                "activeTab": tab,
                "tabs": [tab],
                "updatedAt": PitchforkTime.isoString(),
            ],
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8)
        else { return }
        task.send(.string(text)) { _ in }
    }

    public func sendClientActivity(state: String, surface: String = "composer") {
        guard let task else { return }
        let payload: [String: Any] = [
            "type": "client_activity",
            "clientId": "pitchfork-ios",
            "state": state,
            "surface": surface,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8)
        else { return }
        task.send(.string(text)) { _ in }
    }

    private func startPingTimer(generation: UInt64) {
        pingTimer?.invalidate()
        guard isCurrentGeneration(generation), task != nil else { return }
        pingTimer = Timer.scheduledTimer(withTimeInterval: 25, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isCurrentGeneration(generation) else { return }
                let activeTask = self.task
                activeTask?.sendPing { [weak self] error in
                    guard error != nil else { return }
                    Task { @MainActor [weak self] in
                        guard let self,
                              self.isCurrentGeneration(generation),
                              self.task === activeTask else { return }
                        self.scheduleReconnect()
                    }
                }
            }
        }
    }

    private func connect() {
        guard running, !paused, task == nil, let url = client?.webSocketURL() else { return }
        reconnectTask?.cancel()
        reconnectTask = nil
        let generation = advanceGeneration()
        onStateChange?(.connecting)
        let wsTask = URLSession.shared.webSocketTask(with: url)
        self.task = wsTask
        connectedAt = Date()
        wsTask.resume()
        receive(on: wsTask, generation: generation)
        startPingTimer(generation: generation)

        wsTask.sendPing { [weak self] error in
            Task { @MainActor in
                guard let self,
                      self.isCurrentGeneration(generation),
                      self.task === wsTask else { return }
                if error != nil {
                    self.scheduleReconnect()
                    return
                }
                self.onStateChange?(.connected)
                let hello = #"{"type":"client_hello","clientId":"pitchfork-ios","capabilities":["mobile"]}"#
                wsTask.send(.string(hello)) { _ in }
                self.sendClientActivity(state: "active", surface: "composer")
                if self.hasConnectedOnce {
                    self.onReconnectSync?()
                }
                self.hasConnectedOnce = true
            }
        }
    }

    private func receive(on wsTask: URLSessionWebSocketTask, generation: UInt64) {
        wsTask.receive { [weak self] result in
            Task { @MainActor in
                guard let self,
                      self.isCurrentGeneration(generation),
                      self.task === wsTask else { return }
                switch result {
                case .success(let message):
                    let data: Data?
                    switch message {
                    case .string(let text): data = text.data(using: .utf8)
                    case .data(let bytes): data = bytes
                    @unknown default: data = nil
                    }
                    if let data {
                        self.onEvent?(ServerEvent.decode(from: data))
                    }
                    self.receive(on: wsTask, generation: generation)
                case .failure:
                    self.scheduleReconnect()
                }
            }
        }
    }

    private func scheduleReconnect() {
        let generation = advanceGeneration()
        task?.cancel(with: .abnormalClosure, reason: nil)
        task = nil
        pingTimer?.invalidate()
        pingTimer = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        guard running, !paused else { return }
        onStateChange?(.disconnected)
        if let connectedAt, Date().timeIntervalSince(connectedAt) >= 30 {
            attempt = 0
        }
        self.connectedAt = nil
        let step = min(30.0, pow(2.0, Double(min(attempt, 10))))
        let jitter = Double.random(in: 0.5...1.0)
        let delay = max(0.5, step * jitter)
        attempt += 1

        reconnectTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled,
                  let self,
                  self.isCurrentGeneration(generation),
                  self.task == nil else { return }
            self.reconnectTask = nil
            self.connect()
        }
    }
}
