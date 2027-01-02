import Foundation

// MARK: - Dynamic JSON helper (Sendable + Codable)

public enum JSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case object([String: JSONValue])
    case array([JSONValue])
    case null

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let bool = try? container.decode(Bool.self) {
            self = .bool(bool)
        } else if let number = try? container.decode(Double.self) {
            self = .number(number)
        } else if let string = try? container.decode(String.self) {
            self = .string(string)
        } else if let array = try? container.decode([JSONValue].self) {
            self = .array(array)
        } else if let object = try? container.decode([String: JSONValue].self) {
            self = .object(object)
        } else {
            self = .null
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .object(let o): try container.encode(o)
        case .array(let a): try container.encode(a)
        case .null: try container.encodeNil()
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var doubleValue: Double? {
        if case .number(let n) = self { return n }
        return nil
    }

    public var objectValue: [String: JSONValue]? {
        if case .object(let o) = self { return o }
        return nil
    }

    public var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    public subscript(key: String) -> JSONValue? {
        objectValue?[key]
    }

    public var prettyString: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(self),
              let text = String(data: data, encoding: .utf8)
        else { return "" }
        return text
    }
}

// MARK: - Core Thread, Segment & Ledger Models

public enum ThreadStatus: String, Codable, Sendable, CaseIterable {
    case active
    case waitingApproval = "waiting_approval"
    case waitingHuman = "waiting_human"
    case waitingChildren = "waiting_children"
    case readyToLand = "ready_to_land"
    case landed
    case discarded
    case interrupted
    case failed

    public var isActive: Bool {
        switch self {
        case .active, .waitingApproval, .waitingHuman, .waitingChildren, .readyToLand:
            return true
        case .landed, .discarded, .interrupted, .failed:
            return false
        }
    }

    public var label: String {
        switch self {
        case .active: return "Running"
        case .waitingApproval: return "Needs approval"
        case .waitingHuman: return "Needs reply"
        case .waitingChildren: return "Waiting on workers"
        case .readyToLand: return "Ready to land"
        case .landed: return "Landed"
        case .discarded: return "Discarded"
        case .interrupted: return "Interrupted"
        case .failed: return "Failed"
        }
    }
}

public enum MergeMode: String, Codable, Sendable, CaseIterable, Identifiable {
    case ffOnly = "ff-only"
    case squash = "squash"
    case none = "none"

    public var id: String { rawValue }
    public var label: String {
        switch self {
        case .ffOnly: return "Fast-forward"
        case .squash: return "Squash"
        case .none: return "Archive only"
        }
    }
}

public struct ThreadSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let parentId: String
    public let rootAncestorId: String
    public let depth: Int
    public let forkRef: String
    public let title: String
    public let goal: String
    public let role: String
    public let status: String
    public let interactive: Bool?
    public let origin: String?
    public let cwd: String?
    public let host: String
    public let wikiCommit: String
    public let wikiPaths: [String]
    public let landSummary: String?
    public let createdAt: String
    public let updatedAt: String
    public let sealedAt: String?

    public var typedStatus: ThreadStatus {
        ThreadStatus(rawValue: status) ?? .active
    }

    /// Returns `true` strictly for human-created interactive Branches
    /// (`interactive == true` or `origin` is `"branch"` / `"interactive"`).
    /// Autonomous Workers, Supervisors, Reviewers, and automations return `false`.
    public var isInteractiveBranch: Bool {
        if interactive == true { return true }
        guard let normalized = origin?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return false
        }
        return normalized == "branch" || normalized == "interactive"
    }

    public var isBranch: Bool { isInteractiveBranch }
    public var forkSeq: Int? { parseForkRefSeq(forkRef) }

    /// Direct children of `parentId`, sorted ascending by creation time (with `id` tiebreaker).
    public static func directChildren(of parentId: String, in threads: [ThreadSummary]) -> [ThreadSummary] {
        threads
            .filter { $0.parentId == parentId }
            .sorted { lhs, rhs in
                if let a = PitchforkTime.parse(lhs.createdAt),
                   let b = PitchforkTime.parse(rhs.createdAt),
                   a != b {
                    return a < b
                }
                if lhs.createdAt != rhs.createdAt {
                    return lhs.createdAt < rhs.createdAt
                }
                return lhs.id < rhs.id
            }
    }

    /// Direct non-reviewer children of `parentId` (for Main Chat parent strips and sub-worker counts).
    public static func directNonReviewerChildren(
        of parentId: String,
        in threads: [ThreadSummary],
        reviewerThreadIds: Set<String> = []
    ) -> [ThreadSummary] {
        directChildren(of: parentId, in: threads).filter {
            !ReviewerProvenance.isReviewerThread($0) && !reviewerThreadIds.contains($0.id)
        }
    }

    public init(
        id: String,
        parentId: String = "main",
        rootAncestorId: String = "main",
        depth: Int = 1,
        forkRef: String = "seq:0",
        title: String,
        goal: String = "",
        role: String = "worker",
        status: String = "active",
        interactive: Bool? = false,
        origin: String? = nil,
        cwd: String? = nil,
        host: String = "local",
        wikiCommit: String = "HEAD",
        wikiPaths: [String] = [],
        landSummary: String? = nil,
        createdAt: String,
        updatedAt: String,
        sealedAt: String? = nil
    ) {
        self.id = id
        self.parentId = parentId
        self.rootAncestorId = rootAncestorId
        self.depth = depth
        self.forkRef = forkRef
        self.title = title
        self.goal = goal
        self.role = role
        self.status = status
        self.interactive = interactive
        self.origin = origin
        self.cwd = cwd
        self.host = host
        self.wikiCommit = wikiCommit
        self.wikiPaths = wikiPaths
        self.landSummary = landSummary
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.sealedAt = sealedAt
    }
}

/// Pure UI control state separating human-created interactive Branches (full chat)
/// from Main-spawned autonomous Workers, Supervisors, and Reviewers (read-only live inspector).
public struct ThreadInspectorControlsState: Equatable, Sendable {
    public let isInteractiveBranch: Bool
    public let showsComposer: Bool
    public let showsStopButton: Bool
    public let showsTellMain: Bool
    public let showsLandControls: Bool

    public static func compute(for thread: ThreadSummary?) -> ThreadInspectorControlsState {
        guard let thread else {
            return ThreadInspectorControlsState(
                isInteractiveBranch: false,
                showsComposer: false,
                showsStopButton: false,
                showsTellMain: false,
                showsLandControls: false
            )
        }
        if thread.isInteractiveBranch {
            return ThreadInspectorControlsState(
                isInteractiveBranch: true,
                showsComposer: true,
                showsStopButton: thread.typedStatus == .active,
                showsTellMain: false,
                showsLandControls: thread.typedStatus == .readyToLand
            )
        }
        return ThreadInspectorControlsState(
            isInteractiveBranch: false,
            showsComposer: false,
            showsStopButton: thread.typedStatus == .active,
            showsTellMain: true,
            showsLandControls: false
        )
    }

    public static func tellMainDraft(for title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = trimmed.isEmpty ? "worker" : trimmed
        return "About worker \"\(label)\": "
    }
}

public func parseForkRefSeq(_ forkRef: String?) -> Int? {
    guard let raw = forkRef?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
    }
    if raw.hasPrefix("seq:") {
        return Int(raw.dropFirst(4))
    }
    if raw.hasPrefix("#") {
        return Int(raw.dropFirst(1))
    }
    return nil
}

public struct SegmentRecord: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let ownerId: String
    public let ordinal: Int
    public let provider: String
    public let model: String?
    public let host: String
    public let cwd: String?
    public let status: String
    public let startedAt: String
    public let endedAt: String?

    public init(
        id: String,
        ownerId: String,
        ordinal: Int = 0,
        provider: String,
        model: String? = nil,
        host: String = "local",
        cwd: String? = nil,
        status: String = "active",
        startedAt: String = "",
        endedAt: String? = nil
    ) {
        self.id = id
        self.ownerId = ownerId
        self.ordinal = ordinal
        self.provider = provider
        self.model = model
        self.host = host
        self.cwd = cwd
        self.status = status
        self.startedAt = startedAt
        self.endedAt = endedAt
    }
}

public struct LedgerRef: Codable, Sendable, Equatable {
    public let target: String
    public let relation: String

    public init(target: String, relation: String) {
        self.target = target
        self.relation = relation
    }
}

public struct CompactToolCall: Codable, Sendable, Equatable {
    public let name: String
    public let label: String?
    public let summary: String?
    public let ok: Bool
    public let durationMs: Double?

    public init(name: String, label: String? = nil, summary: String? = nil, ok: Bool = true, durationMs: Double? = nil) {
        self.name = name
        self.label = label
        self.summary = summary
        self.ok = ok
        self.durationMs = durationMs
    }
}

public struct LedgerEntry: Codable, Sendable, Identifiable, Equatable {
    public let seq: Int
    public let id: String
    public let kind: String
    public let actor: String
    public let createdAt: String
    public let refs: [LedgerRef]

    // message
    public let role: String?
    public let text: String?
    public let quotedText: String?
    public let provider: String?
    public let model: String?
    public let attachmentBlobs: [String]?
    public let toolCalls: [CompactToolCall]?
    public let traceRef: String?
    public let visibility: String?
    public let quiet: Bool?
    public let topicId: String?

    public var isQuietUpdate: Bool {
        visibility == "quiet" || quiet == true
    }

    // thread_fork / land / discard
    public let origin: String?
    public let threadId: String?
    public let title: String?
    public let goal: String?
    public let threadRole: String?
    public let host: String?
    public let cwd: String?
    public let summary: String?
    public let landedBy: String?
    public let reason: String?
    public let discardedBy: String?

    // approval
    public let approvalId: String?
    public let source: String?
    public let status: String?
    public let decision: String?

    // attention (Slice 1/3 unified queue)
    public let attentionId: String?
    public let attentionKind: String?
    public let urgent: Bool?
    public let resolution: String?

    // wiki_commit
    public let gitCommit: String?
    public let paths: [String]?
    public let sourceEntries: [String]?
    public let proposalId: String?

    private enum CodingKeys: String, CodingKey {
        case seq, id, kind, actor, createdAt, refs
        case role, text, quotedText, provider, model, attachmentBlobs, toolCalls, traceRef
        case visibility, quiet, topicId
        case origin, threadId, title, goal, host, cwd, summary, landedBy, reason, discardedBy
        case approvalId, source, status, decision
        case attentionId, attentionKind, urgent, resolution
        case gitCommit, paths, sourceEntries, proposalId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.seq = try c.decode(Int.self, forKey: .seq)
        self.id = try c.decode(String.self, forKey: .id)
        self.kind = try c.decode(String.self, forKey: .kind)
        self.actor = try c.decodeIfPresent(String.self, forKey: .actor) ?? "system"
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        self.refs = try c.decodeIfPresent([LedgerRef].self, forKey: .refs) ?? []
        self.role = try c.decodeIfPresent(String.self, forKey: .role)
        self.text = try c.decodeIfPresent(String.self, forKey: .text)
        self.quotedText = try c.decodeIfPresent(String.self, forKey: .quotedText)
        self.provider = try c.decodeIfPresent(String.self, forKey: .provider)
        self.model = try c.decodeIfPresent(String.self, forKey: .model)
        self.attachmentBlobs = try c.decodeIfPresent([String].self, forKey: .attachmentBlobs)
        self.toolCalls = try c.decodeIfPresent([CompactToolCall].self, forKey: .toolCalls)
        self.traceRef = try c.decodeIfPresent(String.self, forKey: .traceRef)
        self.visibility = try c.decodeIfPresent(String.self, forKey: .visibility)
        self.quiet = try c.decodeIfPresent(Bool.self, forKey: .quiet)
        self.topicId = try c.decodeIfPresent(String.self, forKey: .topicId)
        self.origin = try c.decodeIfPresent(String.self, forKey: .origin)
        self.threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.goal = try c.decodeIfPresent(String.self, forKey: .goal)
        self.threadRole = self.kind == "thread_fork" ? self.role : nil
        self.host = try c.decodeIfPresent(String.self, forKey: .host)
        self.cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary)
        self.landedBy = try c.decodeIfPresent(String.self, forKey: .landedBy)
        self.reason = try c.decodeIfPresent(String.self, forKey: .reason)
        self.discardedBy = try c.decodeIfPresent(String.self, forKey: .discardedBy)
        self.approvalId = try c.decodeIfPresent(String.self, forKey: .approvalId)
        self.source = try c.decodeIfPresent(String.self, forKey: .source)
        self.status = try c.decodeIfPresent(String.self, forKey: .status)
        self.decision = try c.decodeIfPresent(String.self, forKey: .decision)
        self.attentionId = try c.decodeIfPresent(String.self, forKey: .attentionId)
        self.attentionKind = try c.decodeIfPresent(String.self, forKey: .attentionKind)
        self.urgent = try c.decodeIfPresent(Bool.self, forKey: .urgent)
        self.resolution = try c.decodeIfPresent(String.self, forKey: .resolution)
        self.gitCommit = try c.decodeIfPresent(String.self, forKey: .gitCommit)
        self.paths = try c.decodeIfPresent([String].self, forKey: .paths)
        self.sourceEntries = try c.decodeIfPresent([String].self, forKey: .sourceEntries)
        self.proposalId = try c.decodeIfPresent(String.self, forKey: .proposalId)
    }

    public init(
        seq: Int,
        id: String,
        kind: String,
        actor: String = "human",
        createdAt: String,
        refs: [LedgerRef] = [],
        role: String? = nil,
        text: String? = nil,
        quotedText: String? = nil,
        provider: String? = nil,
        model: String? = nil,
        attachmentBlobs: [String]? = nil,
        toolCalls: [CompactToolCall]? = nil,
        traceRef: String? = nil,
        visibility: String? = nil,
        quiet: Bool? = nil,
        topicId: String? = nil,
        origin: String? = nil,
        threadId: String? = nil,
        title: String? = nil,
        goal: String? = nil,
        threadRole: String? = nil,
        host: String? = nil,
        cwd: String? = nil,
        summary: String? = nil,
        landedBy: String? = nil,
        reason: String? = nil,
        discardedBy: String? = nil,
        approvalId: String? = nil,
        source: String? = nil,
        status: String? = nil,
        decision: String? = nil,
        attentionId: String? = nil,
        attentionKind: String? = nil,
        urgent: Bool? = nil,
        resolution: String? = nil,
        gitCommit: String? = nil,
        paths: [String]? = nil,
        sourceEntries: [String]? = nil,
        proposalId: String? = nil
    ) {
        self.seq = seq
        self.id = id
        self.kind = kind
        self.actor = actor
        self.createdAt = createdAt
        self.refs = refs
        self.role = role
        self.text = text
        self.quotedText = quotedText
        self.provider = provider
        self.model = model
        self.attachmentBlobs = attachmentBlobs
        self.toolCalls = toolCalls
        self.traceRef = traceRef
        self.visibility = visibility
        self.quiet = quiet
        self.topicId = topicId
        self.origin = origin
        self.threadId = threadId
        self.title = title
        self.goal = goal
        self.threadRole = threadRole
        self.host = host
        self.cwd = cwd
        self.summary = summary
        self.landedBy = landedBy
        self.reason = reason
        self.discardedBy = discardedBy
        self.approvalId = approvalId
        self.source = source
        self.status = status
        self.decision = decision
        self.attentionId = attentionId
        self.attentionKind = attentionKind
        self.urgent = urgent
        self.resolution = resolution
        self.gitCommit = gitCommit
        self.paths = paths
        self.sourceEntries = sourceEntries
        self.proposalId = proposalId
    }
}

public enum ReviewerProvenance {
    public static func isReviewerRole(_ role: String?) -> Bool {
        role?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "reviewer"
    }

    public static func isReviewerThread(_ thread: ThreadSummary?) -> Bool {
        isReviewerRole(thread?.role)
    }

    public static func isReviewerFork(entry: LedgerEntry, thread: ThreadSummary?) -> Bool {
        guard entry.kind == "thread_fork" else { return false }
        let entryRole = entry.threadRole ?? entry.role
        if let trimmed = entryRole?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            return trimmed.lowercased() == "reviewer"
        }
        return isReviewerThread(thread)
    }

    public static func reviewerThreadIds(threads: [String: ThreadSummary], entries: [LedgerEntry]) -> Set<String> {
        var ids = Set<String>()
        for (id, thread) in threads where isReviewerThread(thread) {
            ids.insert(id)
        }
        for entry in entries where entry.kind == "thread_fork" {
            guard let tid = entry.threadId, !tid.isEmpty else { continue }
            if isReviewerFork(entry: entry, thread: threads[tid]) {
                ids.insert(tid)
            }
        }
        return ids
    }

    public static func isReviewerEntry(_ entry: LedgerEntry, reviewerThreadIds: Set<String>) -> Bool {
        switch entry.kind {
        case "thread_fork", "thread_land", "thread_discard", "thread_steer", "thread_wake", "thread_failed":
            if let tid = entry.threadId, reviewerThreadIds.contains(tid) {
                return true
            }
            if entry.kind == "thread_fork" {
                return isReviewerRole(entry.threadRole ?? entry.role)
            }
            return false
        default:
            return false
        }
    }
}

public enum MonologueProvenance {
    public static func isMonologueOrigin(_ origin: String?) -> Bool {
        origin == "monologue" || origin == "monologue_job"
    }

    public static func isMonologueWikiPath(_ wikiPath: String) -> Bool {
        let trimmed = wikiPath.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
        guard !trimmed.isEmpty else { return false }
        let normalized = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
        return normalized == "/monologue" || normalized.hasPrefix("/monologue/")
    }

    public static func isMonologueTitleFallback(_ title: String?) -> Bool {
        guard let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else { return false }
        return title.range(of: #"^internal\s+monologue$"#, options: [.regularExpression, .caseInsensitive]) != nil
    }

    public static func isMonologueThread(_ thread: ThreadSummary?) -> Bool {
        guard let thread else { return false }
        if let origin = thread.origin?.trimmingCharacters(in: .whitespacesAndNewlines), !origin.isEmpty {
            return isMonologueOrigin(origin)
        }
        return isMonologueTitleFallback(thread.title)
    }

    public static func isMonologueFork(entry: LedgerEntry, thread: ThreadSummary?) -> Bool {
        if let entryOrigin = entry.origin?.trimmingCharacters(in: .whitespacesAndNewlines), !entryOrigin.isEmpty {
            return isMonologueOrigin(entryOrigin)
        }
        if let thrOrigin = thread?.origin?.trimmingCharacters(in: .whitespacesAndNewlines), !thrOrigin.isEmpty {
            return isMonologueOrigin(thrOrigin)
        }
        return isMonologueTitleFallback(entry.title ?? thread?.title)
    }

    public static func monologueThreadIds(threads: [String: ThreadSummary], entries: [LedgerEntry]) -> Set<String> {
        var forkOriginByThreadId: [String: String] = [:]
        for entry in entries where entry.kind == "thread_fork" {
            guard let tid = entry.threadId,
                  let entryOrigin = entry.origin?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !entryOrigin.isEmpty,
                  forkOriginByThreadId[tid] == nil
            else { continue }
            forkOriginByThreadId[tid] = entryOrigin
        }
        var ids = Set<String>()
        for (id, thread) in threads {
            let thrOrigin = thread.origin?.trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveOrigin = (thrOrigin?.isEmpty == false ? thrOrigin : nil) ?? forkOriginByThreadId[id]
            let isMono = effectiveOrigin.map(isMonologueOrigin) ?? isMonologueTitleFallback(thread.title)
            if isMono {
                ids.insert(id)
            }
        }
        for entry in entries where entry.kind == "thread_fork" {
            guard let tid = entry.threadId else { continue }
            if isMonologueFork(entry: entry, thread: threads[tid]) {
                ids.insert(tid)
            }
        }
        return ids
    }

    public static func isMonologueWikiCommit(_ entry: LedgerEntry, monologueThreadIds: Set<String>, strict: Bool) -> Bool {
        let paths = entry.paths ?? []
        if !paths.isEmpty && paths.allSatisfy(isMonologueWikiPath) { return true }
        if strict { return false }
        if paths.contains(where: isMonologueWikiPath) { return true }
        if entry.sourceEntries?.contains(where: { $0.trimmingCharacters(in: .whitespacesAndNewlines) == "extension:monologue" }) == true {
            return true
        }
        return monologueThreadIds.contains(entry.actor)
    }
}

public struct LedgerTag: Codable, Sendable, Equatable {
    public let ledgerSeq: Int
    public let topicId: String?
    public let threadId: String?
    public let routing: String
    public let confidence: Double
    public let reason: String?
    public let source: String
    public let undone: Bool?
    public let shadowRouting: String?
    public let shadowForkTitle: String?
    public let updatedAt: String
}

public typealias TopicSummary = Topic

public enum TopicOwnershipMode: String, Codable, CaseIterable, Sendable, Identifiable {
    case pairing
    case delegated

    public var id: String { rawValue }

    public var shortLabel: String {
        switch self {
        case .pairing: return "Collab"
        case .delegated: return "Delegated"
        }
    }

    public var label: String {
        switch self {
        case .pairing: return "Collaborative"
        case .delegated: return "Delegated"
        }
    }

    /// Migrates legacy 3-way modes safely: `act_and_notify` / `cruise_control` -> `.delegated`.
    public static func fromLegacyRaw(_ raw: String?) -> TopicOwnershipMode {
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty
        else { return .pairing }
        switch normalized {
        case "delegated", "act_and_notify", "cruise_control":
            return .delegated
        default:
            return .pairing
        }
    }

    public init(from decoder: Decoder) throws {
        let raw = try? decoder.singleValueContainer().decode(String.self)
        self = Self.fromLegacyRaw(raw)
    }
}

public enum TopicDelegationState: String, Codable, Sendable, Equatable {
    case moving
    case waitingOnYou = "waiting_on_you"
    case healthy
    case stalled
    case done
}

public struct Topic: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let title: String
    public let status: String
    public let priority: Int?
    public let summary: String
    public let nextAction: String?
    public let ledgerSeq: Int?
    public let threadIds: [String]
    public let pageIds: [String]
    public let designIds: [String]
    public let messageCount: Int?
    public let unreadQuietCount: Int?
    public let lastQuietReadAt: String?
    public let updatedAt: String?
    public let lastTouchedAt: String?
    public let ownershipMode: String?
    public let delegationState: String?
    public let standingBar: String?
    public let checkIntervalMinutes: Int?
    public let lastReconciledAt: String?

    public var effectiveOwnershipMode: TopicOwnershipMode {
        TopicOwnershipMode.fromLegacyRaw(ownershipMode)
    }

    public var isDelegated: Bool {
        let s = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s == "done" || s == "dropped" || s == "parked" || s == "archived" { return false }
        return effectiveOwnershipMode == .delegated
    }

    public var effectiveDelegationState: TopicDelegationState {
        if let raw = delegationState?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           let parsed = TopicDelegationState(rawValue: raw) {
            return parsed
        }
        switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "done", "dropped":
            return .done
        case "parked":
            return .stalled
        default:
            return effectiveOwnershipMode == .delegated ? .healthy : .moving
        }
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, status, priority, summary, nextAction, ledgerSeq
        case threadIds, pageIds, designIds, messageCount, unreadQuietCount, lastQuietReadAt, updatedAt, lastTouchedAt
        case ownershipMode, delegationState, standingBar, checkIntervalMinutes, lastReconciledAt
        case ownership_mode, delegation_state, standing_bar, check_interval_minutes, last_reconciled_at
        case unread_quiet_count, last_quiet_read_at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "active"
        self.priority = try c.decodeIfPresent(Int.self, forKey: .priority)
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        self.nextAction = try c.decodeIfPresent(String.self, forKey: .nextAction)
        self.ledgerSeq = try c.decodeIfPresent(Int.self, forKey: .ledgerSeq)
        self.threadIds = try c.decodeIfPresent([String].self, forKey: .threadIds) ?? []
        self.pageIds = try c.decodeIfPresent([String].self, forKey: .pageIds) ?? []
        self.designIds = try c.decodeIfPresent([String].self, forKey: .designIds) ?? []
        self.messageCount = try c.decodeIfPresent(Int.self, forKey: .messageCount)
        self.unreadQuietCount = try c.decodeIfPresent(Int.self, forKey: .unreadQuietCount)
            ?? c.decodeIfPresent(Int.self, forKey: .unread_quiet_count)
        self.lastQuietReadAt = try c.decodeIfPresent(String.self, forKey: .lastQuietReadAt)
            ?? c.decodeIfPresent(String.self, forKey: .last_quiet_read_at)
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt)
        self.lastTouchedAt = try c.decodeIfPresent(String.self, forKey: .lastTouchedAt)
        self.ownershipMode = try c.decodeIfPresent(String.self, forKey: .ownershipMode)
            ?? c.decodeIfPresent(String.self, forKey: .ownership_mode)
        self.delegationState = try c.decodeIfPresent(String.self, forKey: .delegationState)
            ?? c.decodeIfPresent(String.self, forKey: .delegation_state)
        self.standingBar = try c.decodeIfPresent(String.self, forKey: .standingBar)
            ?? c.decodeIfPresent(String.self, forKey: .standing_bar)
        self.checkIntervalMinutes = try c.decodeIfPresent(Int.self, forKey: .checkIntervalMinutes)
            ?? c.decodeIfPresent(Int.self, forKey: .check_interval_minutes)
        self.lastReconciledAt = try c.decodeIfPresent(String.self, forKey: .lastReconciledAt)
            ?? c.decodeIfPresent(String.self, forKey: .last_reconciled_at)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(priority, forKey: .priority)
        try c.encode(summary, forKey: .summary)
        try c.encodeIfPresent(nextAction, forKey: .nextAction)
        try c.encodeIfPresent(ledgerSeq, forKey: .ledgerSeq)
        try c.encode(threadIds, forKey: .threadIds)
        try c.encode(pageIds, forKey: .pageIds)
        try c.encode(designIds, forKey: .designIds)
        try c.encodeIfPresent(messageCount, forKey: .messageCount)
        try c.encodeIfPresent(unreadQuietCount, forKey: .unreadQuietCount)
        try c.encodeIfPresent(lastQuietReadAt, forKey: .lastQuietReadAt)
        try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(lastTouchedAt, forKey: .lastTouchedAt)
        try c.encodeIfPresent(ownershipMode, forKey: .ownershipMode)
        try c.encodeIfPresent(delegationState, forKey: .delegationState)
        try c.encodeIfPresent(standingBar, forKey: .standingBar)
        try c.encodeIfPresent(checkIntervalMinutes, forKey: .checkIntervalMinutes)
        try c.encodeIfPresent(lastReconciledAt, forKey: .lastReconciledAt)
    }

    public init(
        id: String,
        title: String,
        status: String = "active",
        priority: Int? = nil,
        summary: String = "",
        nextAction: String? = nil,
        ledgerSeq: Int? = nil,
        threadIds: [String] = [],
        pageIds: [String] = [],
        designIds: [String] = [],
        messageCount: Int? = nil,
        unreadQuietCount: Int? = nil,
        lastQuietReadAt: String? = nil,
        updatedAt: String? = nil,
        lastTouchedAt: String? = nil,
        ownershipMode: String? = nil,
        delegationState: String? = nil,
        standingBar: String? = nil,
        checkIntervalMinutes: Int? = nil,
        lastReconciledAt: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.priority = priority
        self.summary = summary
        self.nextAction = nextAction
        self.ledgerSeq = ledgerSeq
        self.threadIds = threadIds
        self.pageIds = pageIds
        self.designIds = designIds
        self.messageCount = messageCount
        self.unreadQuietCount = unreadQuietCount
        self.lastQuietReadAt = lastQuietReadAt
        self.updatedAt = updatedAt
        self.lastTouchedAt = lastTouchedAt
        self.ownershipMode = ownershipMode
        self.delegationState = delegationState
        self.standingBar = standingBar
        self.checkIntervalMinutes = checkIntervalMinutes
        self.lastReconciledAt = lastReconciledAt
    }

    /// Returns a copy with an updated ownership mode without inventing a daemon-confirmed delegation state.
    public func withOwnershipMode(_ mode: TopicOwnershipMode) -> Topic {
        return Topic(
            id: id,
            title: title,
            status: status,
            priority: priority,
            summary: summary,
            nextAction: nextAction,
            ledgerSeq: ledgerSeq,
            threadIds: threadIds,
            pageIds: pageIds,
            designIds: designIds,
            messageCount: messageCount,
            unreadQuietCount: unreadQuietCount,
            lastQuietReadAt: lastQuietReadAt,
            updatedAt: updatedAt,
            lastTouchedAt: lastTouchedAt,
            ownershipMode: mode.rawValue,
            delegationState: delegationState,
            standingBar: standingBar,
            checkIntervalMinutes: checkIntervalMinutes,
            lastReconciledAt: lastReconciledAt
        )
    }

    public static func formatLastCheckedLabel(iso: String?, now: Date = Date()) -> String {
        guard let iso, !iso.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let date = PitchforkTime.parse(iso) else {
            return "Not checked yet"
        }
        let diffMinutes = max(0, Int(floor(now.timeIntervalSince(date) / 60)))
        if diffMinutes < 1 { return "Last checked just now" }
        if diffMinutes < 60 { return "Last checked \(diffMinutes)m ago" }
        let diffHours = diffMinutes / 60
        if diffHours < 24 { return "Last checked \(diffHours)h ago" }
        return "Last checked \(diffHours / 24)d ago"
    }

    public func withUnreadQuietCount(_ count: Int) -> Topic {
        Topic(
            id: id, title: title, status: status, priority: priority, summary: summary,
            nextAction: nextAction, ledgerSeq: ledgerSeq, threadIds: threadIds,
            pageIds: pageIds, designIds: designIds, messageCount: messageCount,
            unreadQuietCount: max(0, count), lastQuietReadAt: count == 0 ? PitchforkTime.isoString() : lastQuietReadAt,
            updatedAt: updatedAt, lastTouchedAt: lastTouchedAt, ownershipMode: ownershipMode,
            delegationState: delegationState, standingBar: standingBar,
            checkIntervalMinutes: checkIntervalMinutes, lastReconciledAt: lastReconciledAt
        )
    }

    public func withPatch(
        status: String? = nil,
        priority: Int? = nil,
        ownershipMode: TopicOwnershipMode? = nil,
        standingBar: String?? = nil,
        checkIntervalMinutes: Int?? = nil
    ) -> Topic {
        let resolvedStanding: String? = {
            if let wrapped = standingBar { return wrapped }
            return self.standingBar
        }()
        let resolvedCadence: Int? = {
            if let wrapped = checkIntervalMinutes { return wrapped }
            return self.checkIntervalMinutes
        }()
        return Topic(
            id: id,
            title: title,
            status: status ?? self.status,
            priority: priority ?? self.priority,
            summary: summary,
            nextAction: nextAction,
            ledgerSeq: ledgerSeq,
            threadIds: threadIds,
            pageIds: pageIds,
            designIds: designIds,
            messageCount: messageCount,
            unreadQuietCount: unreadQuietCount,
            lastQuietReadAt: lastQuietReadAt,
            updatedAt: PitchforkTime.isoString(),
            lastTouchedAt: lastTouchedAt,
            ownershipMode: ownershipMode?.rawValue ?? self.ownershipMode,
            delegationState: delegationState,
            standingBar: resolvedStanding,
            checkIntervalMinutes: resolvedCadence,
            lastReconciledAt: lastReconciledAt
        )
    }

    /// Returns a copy with an asset ID attached or detached locally (used for demo mode & 404 fallback).
    public func updatingAsset(kind: TopicAssetKind, assetId: String, action: TopicAssetAction) -> Topic {
        func apply(_ list: [String]) -> [String] {
            switch action {
            case .attach:
                return list.contains(assetId) ? list : list + [assetId]
            case .detach:
                return list.filter { $0 != assetId }
            }
        }
        return Topic(
            id: id,
            title: title,
            status: status,
            priority: priority,
            summary: summary,
            nextAction: nextAction,
            ledgerSeq: ledgerSeq,
            threadIds: kind == .thread ? apply(threadIds) : threadIds,
            pageIds: kind == .page ? apply(pageIds) : pageIds,
            designIds: kind == .design ? apply(designIds) : designIds,
            messageCount: messageCount,
            unreadQuietCount: unreadQuietCount,
            lastQuietReadAt: lastQuietReadAt,
            updatedAt: PitchforkTime.isoString(),
            lastTouchedAt: PitchforkTime.isoString(),
            ownershipMode: ownershipMode,
            delegationState: delegationState,
            standingBar: standingBar,
            checkIntervalMinutes: checkIntervalMinutes,
            lastReconciledAt: lastReconciledAt
        )
    }
}

public enum TopicAssetKind: String, Codable, Sendable {
    case page
    case design
    case thread
}

public enum TopicAssetAction: String, Codable, Sendable {
    case attach
    case detach
}

public struct TopicHubAttachment: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(blobHash)-\(seq)" }
    public let blobHash: String
    public let seq: Int
    public let ts: String
    public let messagePreview: String

    private enum CodingKeys: String, CodingKey {
        case blobHash, seq, ts, messagePreview
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.blobHash = try c.decode(String.self, forKey: .blobHash)
        self.seq = try c.decodeIfPresent(Int.self, forKey: .seq) ?? 0
        self.ts = try c.decodeIfPresent(String.self, forKey: .ts) ?? ""
        self.messagePreview = try c.decodeIfPresent(String.self, forKey: .messagePreview) ?? ""
    }

    public init(blobHash: String, seq: Int, ts: String, messagePreview: String = "") {
        self.blobHash = blobHash
        self.seq = seq
        self.ts = ts
        self.messagePreview = messagePreview
    }
}

public struct TopicHubResponse: Codable, Sendable, Equatable {
    public let topic: Topic
    public let pages: [PageSummary]
    public let designs: [DesignSummary]
    public let threads: [ThreadSummary]
    public let messages: [LedgerEntry]
    public let attachments: [TopicHubAttachment]
    public let wikiPaths: [String]?

    /// Deduplicated, sorted Wiki paths referenced by this Topic's linked Pages and Threads
    /// (or explicit server `wikiPaths` when provided). Drops bare `"/root.md"` whenever
    /// more specific project/domain paths exist.
    public var relatedWikiPaths: [String] {
        Self.computeRelatedWikiPaths(explicit: wikiPaths, pages: pages, threads: threads)
    }

    private enum CodingKeys: String, CodingKey {
        case topic, pages, designs, threads, messages, attachments, wikiPaths
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.topic = try c.decode(Topic.self, forKey: .topic)
        self.pages = try c.decodeIfPresent([PageSummary].self, forKey: .pages) ?? []
        self.designs = try c.decodeIfPresent([DesignSummary].self, forKey: .designs) ?? []
        self.threads = try c.decodeIfPresent([ThreadSummary].self, forKey: .threads) ?? []
        self.messages = try c.decodeIfPresent([LedgerEntry].self, forKey: .messages) ?? []
        self.attachments = try c.decodeIfPresent([TopicHubAttachment].self, forKey: .attachments) ?? []
        self.wikiPaths = try c.decodeIfPresent([String].self, forKey: .wikiPaths)
    }

    public init(
        topic: Topic,
        pages: [PageSummary] = [],
        designs: [DesignSummary] = [],
        threads: [ThreadSummary] = [],
        messages: [LedgerEntry] = [],
        attachments: [TopicHubAttachment] = [],
        wikiPaths: [String]? = nil
    ) {
        self.topic = topic
        self.pages = pages
        self.designs = designs
        self.threads = threads
        self.messages = messages
        self.attachments = attachments
        self.wikiPaths = wikiPaths
    }

    /// Computes deduplicated, sorted Wiki paths using server-provided paths when present
    /// or falling back to local synthesis from linked Pages and Threads.
    public static func computeRelatedWikiPaths(
        explicit: [String]? = nil,
        pages: [PageSummary],
        threads: [ThreadSummary]
    ) -> [String] {
        let source: [String]
        if let explicit, !explicit.isEmpty {
            source = explicit
        } else {
            source = pages.flatMap(\.wikiPaths) + threads.flatMap(\.wikiPaths)
        }
        return normalizeRelatedWikiPaths(source)
    }

    /// Normalizes, deduplicates, and sorts Wiki paths, omitting bare `"/root.md"` when
    /// more specific project/domain paths exist.
    public static func normalizeRelatedWikiPaths(_ rawPaths: [String]) -> [String] {
        var unique = Set<String>()
        for raw in rawPaths {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let normalized = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
            unique.insert(normalized)
        }
        if unique.count > 1 {
            unique.remove("/root.md")
        }
        return unique.sorted()
    }

    /// Locally constructs a `TopicHubResponse` from store caches when `GET /api/v1/topics/:id/hub`
    /// returns 404 (older daemon) or in demo mode.
    public static func synthesize(
        topic: Topic,
        pages: [PageSummary],
        designs: [DesignSummary],
        threads: [ThreadSummary],
        entries: [LedgerEntry],
        ledgerTags: [Int: LedgerTag]
    ) -> TopicHubResponse {
        let topicThreadIds = Set(topic.threadIds)
        let topicPageIds = Set(topic.pageIds)
        let topicDesignIds = Set(topic.designIds)

        let matchedPages = pages.filter { page in
            topicPageIds.contains(page.id)
                || (page.threadId.map { topicThreadIds.contains($0) } ?? false)
        }
        .sorted { $0.updatedAt > $1.updatedAt }

        let matchedDesigns = designs.filter { design in
            topicDesignIds.contains(design.id)
        }
        .sorted { $0.updatedAt > $1.updatedAt }

        let matchedEntries = entries
            .filter { entry in
                if let tag = ledgerTags[entry.seq], tag.undone != true, tag.topicId == topic.id {
                    return true
                }
                if let tid = entry.threadId, topicThreadIds.contains(tid) {
                    return true
                }
                return false
            }
            .sorted { $0.seq < $1.seq }

        let taggedThreadIds = Set(matchedEntries.compactMap { entry -> String? in
            if let tag = ledgerTags[entry.seq], tag.undone != true, tag.topicId == topic.id, let tid = tag.threadId {
                return tid
            }
            return entry.threadId
        })
        let allThreadIds = topicThreadIds.union(taggedThreadIds)

        let matchedThreads = threads
            .filter { allThreadIds.contains($0.id) }
            .sorted { $0.updatedAt > $1.updatedAt }

        let messages = matchedEntries.filter { $0.kind == "message" }

        var attachments: [TopicHubAttachment] = []
        var seenBlobSeq = Set<String>()
        for entry in matchedEntries {
            guard let blobs = entry.attachmentBlobs, !blobs.isEmpty else { continue }
            let preview = PitchforkMarkdownPlainText.preview(for: entry.text, maxLength: 80)
            for hash in blobs {
                let key = "\(hash)-\(entry.seq)"
                guard !seenBlobSeq.contains(key) else { continue }
                seenBlobSeq.insert(key)
                attachments.append(TopicHubAttachment(
                    blobHash: hash,
                    seq: entry.seq,
                    ts: entry.createdAt,
                    messagePreview: preview
                ))
            }
        }

        let relatedWiki = Self.computeRelatedWikiPaths(pages: matchedPages, threads: matchedThreads)

        return TopicHubResponse(
            topic: topic,
            pages: matchedPages,
            designs: matchedDesigns,
            threads: matchedThreads,
            messages: messages,
            attachments: attachments,
            wikiPaths: relatedWiki
        )
    }
}

public enum TopicsHubFilter: String, CaseIterable, Identifiable, Sendable {
    case active
    case all
    case queued
    case parked
    case done

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .active: return "Active"
        case .all: return "All"
        case .queued: return "Queued"
        case .parked: return "Parked"
        case .done: return "Done"
        }
    }

    public func matches(_ topic: Topic) -> Bool {
        let s = topic.status.lowercased()
        switch self {
        case .active: return s == "active"
        case .all: return true
        case .queued: return s == "queued"
        case .parked: return s == "parked"
        case .done: return s == "done" || s == "dropped"
        }
    }

    public static func filter(_ topics: [Topic], by statusFilter: TopicsHubFilter, query: String = "") -> [Topic] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = topics.filter { topic in
            guard statusFilter.matches(topic) else { return false }
            guard !q.isEmpty else { return true }
            return topic.title.lowercased().contains(q)
                || topic.summary.lowercased().contains(q)
                || (topic.nextAction?.lowercased().contains(q) ?? false)
        }
        return filtered.sorted { lhs, rhs in
            let lRank = statusSortRank(lhs.status)
            let rRank = statusSortRank(rhs.status)
            if lRank != rRank { return lRank < rRank }
            let lTime = lhs.lastTouchedAt ?? lhs.updatedAt ?? ""
            let rTime = rhs.lastTouchedAt ?? rhs.updatedAt ?? ""
            if lTime != rTime { return lTime > rTime }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }
    }

    private static func statusSortRank(_ status: String) -> Int {
        switch status.lowercased() {
        case "active": return 0
        case "queued": return 1
        case "parked": return 2
        case "done": return 3
        case "dropped": return 4
        default: return 5
        }
    }
}

public enum TopicScopeFilter {
    /// Quiet summary line for a Topic row (e.g. `"10 pages · 1 design · 12 workers"`).
    public static func countsLabel(pages: Int, designs: Int, workers: Int) -> String {
        var parts: [String] = []
        if pages > 0 { parts.append(pages == 1 ? "1 page" : "\(pages) pages") }
        if designs > 0 { parts.append(designs == 1 ? "1 design" : "\(designs) designs") }
        if workers > 0 { parts.append(workers == 1 ? "1 worker" : "\(workers) workers") }
        return parts.joined(separator: " · ")
    }

    public static func topic(forPageId pageId: String, pageThreadId: String? = nil, in topics: [Topic]) -> Topic? {
        if let direct = topics.first(where: { $0.pageIds.contains(pageId) }) {
            return direct
        }
        if let tid = pageThreadId, !tid.isEmpty,
           let byThread = topics.first(where: { $0.threadIds.contains(tid) }) {
            return byThread
        }
        return nil
    }

    public static func topic(forDesignId designId: String, in topics: [Topic]) -> Topic? {
        topics.first(where: { $0.designIds.contains(designId) })
    }

    public static func filterPages(
        _ pages: [PageSummary],
        topicId: String?,
        topics: [Topic],
        query: String = ""
    ) -> [PageSummary] {
        let ids: Set<String> = {
            guard let tid = topicId?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty else {
                return []
            }
            return [tid]
        }()
        return filterPages(pages, topicIds: ids, topics: topics, query: query)
    }

    public static func filterPages(
        _ pages: [PageSummary],
        topicIds: Set<String>,
        topics: [Topic],
        query: String = ""
    ) -> [PageSummary] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanedIds = Set(topicIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        let activeTopics = cleanedIds.isEmpty ? [] : topics.filter { cleanedIds.contains($0.id) }
        let isFiltering = !cleanedIds.isEmpty
        let topicPageIds = Set(activeTopics.flatMap(\.pageIds))
        let topicThreadIds = Set(activeTopics.flatMap(\.threadIds))
        return pages.filter { page in
            if isFiltering {
                let linkedByPage = topicPageIds.contains(page.id)
                let linkedByThread = page.threadId.map { topicThreadIds.contains($0) } ?? false
                if !linkedByPage && !linkedByThread {
                    return false
                }
            }
            guard !q.isEmpty else { return true }
            return page.title.lowercased().contains(q) || page.bodyPreview.lowercased().contains(q)
        }
    }

    public static func filterDesigns(
        _ designs: [DesignSummary],
        topicId: String?,
        topics: [Topic],
        query: String = ""
    ) -> [DesignSummary] {
        let ids: Set<String> = {
            guard let tid = topicId?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty else {
                return []
            }
            return [tid]
        }()
        return filterDesigns(designs, topicIds: ids, topics: topics, query: query)
    }

    public static func filterDesigns(
        _ designs: [DesignSummary],
        topicIds: Set<String>,
        topics: [Topic],
        query: String = ""
    ) -> [DesignSummary] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanedIds = Set(topicIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        let activeTopics = cleanedIds.isEmpty ? [] : topics.filter { cleanedIds.contains($0.id) }
        let isFiltering = !cleanedIds.isEmpty
        let topicDesignIds = Set(activeTopics.flatMap(\.designIds))
        return designs.filter { design in
            if isFiltering && !topicDesignIds.contains(design.id) {
                return false
            }
            guard !q.isEmpty else { return true }
            return design.title.lowercased().contains(q)
        }
    }
}

// MARK: - Status Board & Smart Queue

public enum StatusBoardWorkerPhase: String, Codable, Sendable, CaseIterable {
    case researching
    case building
    case testing
    case wrappingUp = "wrapping_up"

    public var stepIndex: Int {
        switch self {
        case .researching: return 0
        case .building: return 1
        case .testing: return 2
        case .wrappingUp: return 3
        }
    }

    public var label: String {
        switch self {
        case .researching: return "Researching"
        case .building: return "Building"
        case .testing: return "Testing"
        case .wrappingUp: return "Wrapping up"
        }
    }
}

public struct StatusBoardItem: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let section: String
    public let kind: String
    public let title: String
    public let subtitle: String?
    public let status: String
    public let phase: StatusBoardWorkerPhase?
    public let currentAction: String?
    public let topicId: String?
    public let topicTitle: String?
    public let threadId: String?
    public let taskId: String?
    public let approvalId: String?
    public let proposalId: String?
    public let proposalIds: [String]?
    public let inboxId: String?
    public let pageId: String?
    public let designId: String?
    public let ledgerSeq: Int?
    public let replyTier: String?
    public let createdAt: String
    public let updatedAt: String
    public let children: [StatusBoardItem]?

    private enum CodingKeys: String, CodingKey {
        case id, section, kind, title, subtitle, status, phase, currentAction
        case topicId, topicTitle, threadId, taskId, approvalId, proposalId, proposalIds
        case inboxId, pageId, designId, ledgerSeq, replyTier, reply_tier
        case createdAt, updatedAt, children
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.section = try c.decode(String.self, forKey: .section)
        self.kind = try c.decode(String.self, forKey: .kind)
        self.title = try c.decode(String.self, forKey: .title)
        self.subtitle = try c.decodeIfPresent(String.self, forKey: .subtitle)
        self.status = try c.decode(String.self, forKey: .status)
        self.phase = try c.decodeIfPresent(StatusBoardWorkerPhase.self, forKey: .phase)
        self.currentAction = try c.decodeIfPresent(String.self, forKey: .currentAction)
        self.topicId = try c.decodeIfPresent(String.self, forKey: .topicId)
        self.topicTitle = try c.decodeIfPresent(String.self, forKey: .topicTitle)
        self.threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        self.taskId = try c.decodeIfPresent(String.self, forKey: .taskId)
        self.approvalId = try c.decodeIfPresent(String.self, forKey: .approvalId)
        self.proposalId = try c.decodeIfPresent(String.self, forKey: .proposalId)
        self.proposalIds = try c.decodeIfPresent([String].self, forKey: .proposalIds)
        self.inboxId = try c.decodeIfPresent(String.self, forKey: .inboxId)
        self.pageId = try c.decodeIfPresent(String.self, forKey: .pageId)
        self.designId = try c.decodeIfPresent(String.self, forKey: .designId)
        self.ledgerSeq = try c.decodeIfPresent(Int.self, forKey: .ledgerSeq)
        self.replyTier = try c.decodeIfPresent(String.self, forKey: .replyTier)
            ?? c.decodeIfPresent(String.self, forKey: .reply_tier)
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        self.children = try c.decodeIfPresent([StatusBoardItem].self, forKey: .children)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(section, forKey: .section)
        try c.encode(kind, forKey: .kind)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(subtitle, forKey: .subtitle)
        try c.encode(status, forKey: .status)
        try c.encodeIfPresent(phase, forKey: .phase)
        try c.encodeIfPresent(currentAction, forKey: .currentAction)
        try c.encodeIfPresent(topicId, forKey: .topicId)
        try c.encodeIfPresent(topicTitle, forKey: .topicTitle)
        try c.encodeIfPresent(threadId, forKey: .threadId)
        try c.encodeIfPresent(taskId, forKey: .taskId)
        try c.encodeIfPresent(approvalId, forKey: .approvalId)
        try c.encodeIfPresent(proposalId, forKey: .proposalId)
        try c.encodeIfPresent(proposalIds, forKey: .proposalIds)
        try c.encodeIfPresent(inboxId, forKey: .inboxId)
        try c.encodeIfPresent(pageId, forKey: .pageId)
        try c.encodeIfPresent(designId, forKey: .designId)
        try c.encodeIfPresent(ledgerSeq, forKey: .ledgerSeq)
        try c.encodeIfPresent(replyTier, forKey: .replyTier)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(children, forKey: .children)
    }

    public var effectiveReplyTier: InboxReplyTier {
        if let raw = replyTier?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           let parsed = InboxReplyTier(rawValue: raw) {
            return parsed
        }
        switch kind.lowercased() {
        case "approval", "proposal", "task", "worker", "branch", "ask_human", "user_question":
            return .needsReply
        default:
            if status.lowercased() == "ready_to_land" || status.lowercased() == "waiting_human" || status.lowercased() == "waiting_approval" || status.lowercased() == "failed" {
                return .needsReply
            }
            return .briefUpdate
        }
    }

    public var canonicalInboxId: String? {
        if let inboxId, !inboxId.isEmpty { return inboxId }
        if id.hasPrefix("alert:") {
            let trimmed = String(id.dropFirst("alert:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        if id.hasPrefix("inb_") {
            let trimmed = String(id.dropFirst("inb_".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        return nil
    }

    public init(
        id: String,
        section: String,
        kind: String,
        title: String,
        subtitle: String? = nil,
        status: String,
        phase: StatusBoardWorkerPhase? = nil,
        currentAction: String? = nil,
        topicId: String? = nil,
        topicTitle: String? = nil,
        threadId: String? = nil,
        taskId: String? = nil,
        approvalId: String? = nil,
        proposalId: String? = nil,
        proposalIds: [String]? = nil,
        inboxId: String? = nil,
        pageId: String? = nil,
        designId: String? = nil,
        ledgerSeq: Int? = nil,
        replyTier: String? = nil,
        createdAt: String,
        updatedAt: String,
        children: [StatusBoardItem]? = nil
    ) {
        self.id = id
        self.section = section
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.status = status
        self.phase = phase
        self.currentAction = currentAction
        self.topicId = topicId
        self.topicTitle = topicTitle
        self.threadId = threadId
        self.taskId = taskId
        self.approvalId = approvalId
        self.proposalId = proposalId
        self.proposalIds = proposalIds
        self.inboxId = inboxId
        self.pageId = pageId
        self.designId = designId
        self.ledgerSeq = ledgerSeq
        self.replyTier = replyTier
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.children = children
    }
}

public struct StatusBoardResponse: Codable, Sendable, Equatable {
    public var needsYou: [StatusBoardItem]
    public var running: [StatusBoardItem]
    public var queued: [StatusBoardItem]
    public var recentlyDone: [StatusBoardItem]
    public var sinceYouLeftAt: String?
    public var sinceYouLeftSeq: Int?
    public var sinceYouLeft: [StatusBoardItem]?
    public var topics: [Topic]
    public var ledgerTags: [String: LedgerTag]
    public var triageMode: String

    private enum CodingKeys: String, CodingKey {
        case needsYou, running, queued, recentlyDone
        case sinceYouLeftAt, sinceYouLeftSeq, sinceYouLeft
        case topics, ledgerTags, triageMode
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.needsYou = try c.decodeIfPresent([StatusBoardItem].self, forKey: .needsYou) ?? []
        self.running = try c.decodeIfPresent([StatusBoardItem].self, forKey: .running) ?? []
        self.queued = try c.decodeIfPresent([StatusBoardItem].self, forKey: .queued) ?? []
        self.recentlyDone = try c.decodeIfPresent([StatusBoardItem].self, forKey: .recentlyDone) ?? []
        self.sinceYouLeftAt = try c.decodeIfPresent(String.self, forKey: .sinceYouLeftAt)
        self.sinceYouLeftSeq = try c.decodeIfPresent(Int.self, forKey: .sinceYouLeftSeq)
        self.sinceYouLeft = try c.decodeIfPresent([StatusBoardItem].self, forKey: .sinceYouLeft)
        self.topics = try c.decodeIfPresent([Topic].self, forKey: .topics) ?? []
        self.ledgerTags = try c.decodeIfPresent([String: LedgerTag].self, forKey: .ledgerTags) ?? [:]
        self.triageMode = try c.decodeIfPresent(String.self, forKey: .triageMode) ?? "tag_only"
    }

    public init(
        needsYou: [StatusBoardItem] = [],
        running: [StatusBoardItem] = [],
        queued: [StatusBoardItem] = [],
        recentlyDone: [StatusBoardItem] = [],
        sinceYouLeftAt: String? = nil,
        sinceYouLeftSeq: Int? = nil,
        sinceYouLeft: [StatusBoardItem]? = nil,
        topics: [Topic] = [],
        ledgerTags: [String: LedgerTag] = [:],
        triageMode: String = "tag_only"
    ) {
        self.needsYou = needsYou
        self.running = running
        self.queued = queued
        self.recentlyDone = recentlyDone
        self.sinceYouLeftAt = sinceYouLeftAt
        self.sinceYouLeftSeq = sinceYouLeftSeq
        self.sinceYouLeft = sinceYouLeft
        self.topics = topics
        self.ledgerTags = ledgerTags
        self.triageMode = triageMode
    }
}

/// Pure helper splitting `recentlyDone` into true `sinceYouLeft` items vs folded `earlier` history.
public struct StatusBoardPartition: Sendable, Equatable {
    public let sinceYouLeft: [StatusBoardItem]
    public let earlier: [StatusBoardItem]

    public static func split(
        recentlyDone: [StatusBoardItem],
        sinceYouLeft explicitSinceYouLeft: [StatusBoardItem]? = nil,
        sinceYouLeftAt: String? = nil
    ) -> StatusBoardPartition {
        let trimmedAt = sinceYouLeftAt?.trimmingCharacters(in: .whitespacesAndNewlines)
        let watermarkAt = (trimmedAt?.isEmpty == false) ? trimmedAt : nil

        let newItems: [StatusBoardItem]
        if let explicitSinceYouLeft {
            newItems = explicitSinceYouLeft
        } else if let watermarkAt {
            let watermarkDate = PitchforkTime.parse(watermarkAt)
            newItems = recentlyDone.filter { item in
                if let wDate = watermarkDate, let itemDate = PitchforkTime.parse(item.updatedAt) {
                    return itemDate > wDate
                }
                return item.updatedAt > watermarkAt
            }
        } else {
            newItems = []
        }

        let newIds = Set(newItems.map(\.id))
        let olderItems = recentlyDone.filter { !newIds.contains($0.id) }
        return StatusBoardPartition(sinceYouLeft: newItems, earlier: olderItems)
    }

    public static func split(_ board: StatusBoardResponse) -> StatusBoardPartition {
        split(
            recentlyDone: board.recentlyDone,
            sinceYouLeft: board.sinceYouLeft,
            sinceYouLeftAt: board.sinceYouLeftAt
        )
    }
}

public protocol LedgerSeqIdentifiable {
    var id: String { get }
    var seq: Int { get }
}

extension LedgerEntry: LedgerSeqIdentifiable {}
extension TimelineItem: LedgerSeqIdentifiable {}

/// Returns the first visible entry ID strictly newer than `sinceYouLeftSeq`, or `nil` when caught up.
public func firstUnreadEntryId<T: LedgerSeqIdentifiable>(entries: [T], sinceYouLeftSeq: Int?) -> String? {
    guard let watermark = sinceYouLeftSeq, watermark >= 0 else { return nil }
    return entries.first(where: { $0.seq > watermark })?.id
}

public struct StatusTopicGroup: Identifiable, Sendable, Equatable {
    public let id: String
    public let topicId: String?
    public let topicTitle: String?
    public let isGrouped: Bool
    public let isUntagged: Bool
    public let items: [StatusBoardItem]

    public init(
        id: String,
        topicId: String?,
        topicTitle: String?,
        items: [StatusBoardItem],
        isGrouped: Bool? = nil,
        isUntagged: Bool = false
    ) {
        self.id = id
        self.topicId = topicId
        self.topicTitle = topicTitle
        self.items = items
        self.isGrouped = isGrouped ?? (topicId != nil && items.count >= 2)
        self.isUntagged = isUntagged
    }

    /// Groups running items by Topic whenever 2+ share the same Topic ID.
    public static func group(_ items: [StatusBoardItem]) -> [StatusTopicGroup] {
        var counts: [String: Int] = [:]
        for item in items {
            if let tid = item.topicId, !tid.isEmpty {
                counts[tid, default: 0] += 1
            }
        }
        var emittedTopics = Set<String>()
        var result: [StatusTopicGroup] = []
        for item in items {
            if let tid = item.topicId, (counts[tid] ?? 0) >= 2 {
                guard !emittedTopics.contains(tid) else { continue }
                emittedTopics.insert(tid)
                let matching = items.filter { $0.topicId == tid }
                result.append(StatusTopicGroup(
                    id: "topic:\(tid)",
                    topicId: tid,
                    topicTitle: item.topicTitle ?? tid,
                    items: matching,
                    isGrouped: true
                ))
            } else {
                result.append(StatusTopicGroup(
                    id: "item:\(item.id)",
                    topicId: item.topicId,
                    topicTitle: item.topicTitle,
                    items: [item],
                    isGrouped: false
                ))
            }
        }
        return result
    }

    /// Mirrors Desktop's `groupStatusItemsByTopic`: when `showHeaders` is true and at least one
    /// item carries a `topicId`, every named topic gets its own heading (even for 1 item) and
    /// untagged items collect into a trailing `General` group.
    public static func groupByTopic(
        _ items: [StatusBoardItem],
        topics: [Topic] = [],
        showHeaders: Bool = true
    ) -> [StatusTopicGroup] {
        let named = items.filter { ($0.topicId?.isEmpty == false) }
        let untagged = items.filter { $0.topicId?.isEmpty != false }

        if !showHeaders || named.isEmpty {
            return items.map { item in
                StatusTopicGroup(
                    id: "item:\(item.id)",
                    topicId: item.topicId,
                    topicTitle: item.topicTitle,
                    items: [item],
                    isGrouped: false,
                    isUntagged: false
                )
            }
        }

        let topicTitles = Dictionary(topics.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
        var groups: [StatusTopicGroup] = []
        var emitted = Set<String>()
        for item in named {
            guard let tid = item.topicId, !tid.isEmpty, !emitted.contains(tid) else { continue }
            emitted.insert(tid)
            let matching = named.filter { $0.topicId == tid }
            let title = item.topicTitle ?? topicTitles[tid] ?? tid
            groups.append(StatusTopicGroup(
                id: "topic:\(tid)",
                topicId: tid,
                topicTitle: title,
                items: matching,
                isGrouped: true,
                isUntagged: false
            ))
        }
        if !untagged.isEmpty {
            groups.append(StatusTopicGroup(
                id: "untagged",
                topicId: nil,
                topicTitle: "General",
                items: untagged,
                isGrouped: false,
                isUntagged: true
            ))
        }
        return groups
    }

    public static func countByTopic(
        needsYou: [StatusBoardItem],
        running: [StatusBoardItem],
        queued: [StatusBoardItem],
        recentlyDone: [StatusBoardItem]
    ) -> [String: Int] {
        var counts: [String: Int] = [:]
        for item in needsYou + running + queued + recentlyDone {
            var ids = Set<String>()
            if let tid = item.topicId, !tid.isEmpty { ids.insert(tid) }
            for child in item.children ?? [] {
                if let ctid = child.topicId, !ctid.isEmpty { ids.insert(ctid) }
            }
            for id in ids {
                counts[id, default: 0] += 1
            }
        }
        return counts
    }
}

public enum StatusBoardDeduplicator {
    private static let wikiBundleTitlePattern = #"^\s*(?:(\d+)\s+)?wiki\s+changes?\b(?:\s*\(([^)]+)\))?"#

    /// Returns true if `item` looks like a bundled wiki summary alert (e.g. "2 wiki changes (domains)").
    public static func isWikiBundleAlert(_ item: StatusBoardItem, canonical: CanonicalInboxItem? = nil) -> Bool {
        if item.kind == "proposal" { return false }
        if let canonical, canonical.sourceKind == "wiki" || canonical.sourceKind == "wiki_proposal" {
            return true
        }
        return item.title.range(of: wikiBundleTitlePattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// Extracts an optional wiki scope like `"domains"` from `"2 wiki changes (domains)"`.
    public static func wikiBundleScope(from title: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: wikiBundleTitlePattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: title, range: NSRange(title.startIndex..., in: title)),
              match.numberOfRanges >= 3,
              let range = Range(match.range(at: 2), in: title)
        else { return nil }
        let scope = title[range].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return scope.isEmpty ? nil : scope
    }

    /// Maps a StatusBoardItem back to its canonical Inbox item ID so Resolve/Snooze/Dismiss persist cleanly.
    public static func resolveCanonicalInboxId(
        for item: StatusBoardItem,
        in canonicalItems: [CanonicalInboxItem]
    ) -> String? {
        if let direct = item.canonicalInboxId {
            return direct
        }
        let refs = Set([item.approvalId, item.proposalId, item.taskId, item.threadId].compactMap { value -> String? in
            guard let value, !value.isEmpty else { return nil }
            return value
        })
        if !refs.isEmpty {
            if let hit = canonicalItems.first(where: { refs.contains($0.sourceId) || refs.contains($0.id) }) {
                return hit.id
            }
            if let hit = canonicalItems.first(where: { !$0.proposalIds.isEmpty && !refs.isDisjoint(with: $0.proposalIds) }) {
                return hit.id
            }
        }
        return nil
    }

    /// Deduplicates `inbox` / `alert` wiki bundle wrappers against individual `proposal` cards
    /// so `Needs you` count and cards are never doubled. Also removes duplicate `proposalId` cards.
    public static func deduplicateNeedsYou(
        _ items: [StatusBoardItem],
        proposals: [WikiProposalRecord] = [],
        canonicalInbox: [CanonicalInboxItem] = []
    ) -> [StatusBoardItem] {
        let proposalItems = items.filter { $0.kind == "proposal" && ($0.proposalId?.isEmpty == false) }
        let individualProposalIds = Set(proposalItems.compactMap(\.proposalId))
        let pendingProposalById = Dictionary(
            proposals.map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        let inboxById = Dictionary(
            canonicalInbox.map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )

        var seenProposalIds = Set<String>()
        var result: [StatusBoardItem] = []

        for item in items {
            // Avoid duplicate individual proposal cards with the same proposalId.
            if item.kind == "proposal", let pid = item.proposalId, !pid.isEmpty {
                guard !seenProposalIds.contains(pid) else { continue }
                seenProposalIds.insert(pid)
                result.append(item)
                continue
            }

            // Look up matching canonical inbox item when available.
            let canonical: CanonicalInboxItem? = {
                if let cid = item.canonicalInboxId, let hit = inboxById[cid] { return hit }
                if let resolved = resolveCanonicalInboxId(for: item, in: canonicalInbox), let hit = inboxById[resolved] {
                    return hit
                }
                return nil
            }()

            if isWikiBundleAlert(item, canonical: canonical) {
                var wrappedIds = Set<String>(item.proposalIds ?? [])
                if let canonical {
                    wrappedIds.formUnion(canonical.proposalIds)
                }
                // Case 1: Explicit proposal IDs are already represented by individual proposal cards.
                if !wrappedIds.isEmpty && wrappedIds.isSubset(of: individualProposalIds) {
                    continue
                }
                // Case 2: No canonical metadata (e.g. offline/cached snapshot), but individual
                // proposal cards matching the bundle title scope are already shown.
                if wrappedIds.isEmpty && !proposalItems.isEmpty {
                    if let scope = wikiBundleScope(from: item.title) {
                        let matchingScope = proposalItems.filter { propItem in
                            let path = (pendingProposalById[propItem.proposalId ?? ""]?.path ?? propItem.title).lowercased()
                            return path.hasPrefix("/\(scope)/") || path.contains("/\(scope)/")
                        }
                        if !matchingScope.isEmpty {
                            continue
                        }
                    } else {
                        continue
                    }
                }
                // Case 3: Bundle references a single proposal that is already shown.
                if !wrappedIds.isEmpty && !wrappedIds.isDisjoint(with: individualProposalIds) && wrappedIds.count == individualProposalIds.count {
                    continue
                }
            }

            result.append(item)
        }
        return result
    }

    /// Returns proposal IDs associated with a wiki bundle item (from item, canonical inbox, or matching scope).
    public static func proposalIds(
        for item: StatusBoardItem,
        proposals: [WikiProposalRecord],
        canonicalInbox: [CanonicalInboxItem]
    ) -> [String] {
        var ids = item.proposalIds ?? []
        if ids.isEmpty {
            let canonical = item.canonicalInboxId.flatMap { cid in canonicalInbox.first { $0.id == cid } }
                ?? resolveCanonicalInboxId(for: item, in: canonicalInbox).flatMap { cid in canonicalInbox.first { $0.id == cid } }
            if let canonical {
                ids = canonical.proposalIds
            }
        }
        if ids.isEmpty, isWikiBundleAlert(item) {
            let pending = proposals.filter { $0.status == "pending" }
            if let scope = wikiBundleScope(from: item.title) {
                ids = pending.filter { $0.path.lowercased().hasPrefix("/\(scope)/") || $0.path.lowercased().contains("/\(scope)/") }.map(\.id)
            } else {
                ids = pending.map(\.id)
            }
        }
        return ids
    }
}

public struct QueuedTriageDecision: Codable, Sendable, Equatable {
    public let action: String // "sequence" | "auto_fork" | "would_fork" | "steer" | "none"
    public let reason: String?
    public let confidence: Double?
    public let topicId: String?
    public let topicTitle: String?
    public let forkedThreadId: String?
    public let decidedAt: String

    public init(
        action: String,
        reason: String? = nil,
        confidence: Double? = nil,
        topicId: String? = nil,
        topicTitle: String? = nil,
        forkedThreadId: String? = nil,
        decidedAt: String = PitchforkTime.isoString()
    ) {
        self.action = action
        self.reason = reason
        self.confidence = confidence
        self.topicId = topicId
        self.topicTitle = topicTitle
        self.forkedThreadId = forkedThreadId
        self.decidedAt = decidedAt
    }

    public var badgeLabel: String? {
        switch action {
        case "would_fork": return "Would fork"
        case "auto_fork": return "Auto-forked"
        case "sequence": return "Sequenced"
        case "steer": return "Steered"
        default: return nil
        }
    }
}

public struct QueuedMessageItem: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public var text: String
    public let createdAt: String
    public let reasoningLevel: String?
    public let attachments: [String]?
    public let replyToEntryId: String?
    public let quotedText: String?
    public let held: Bool?
    public var groupId: String?
    public let topicId: String?
    public let triageDecision: QueuedTriageDecision?

    public init(
        id: String,
        text: String,
        createdAt: String,
        reasoningLevel: String? = nil,
        attachments: [String]? = nil,
        replyToEntryId: String? = nil,
        quotedText: String? = nil,
        held: Bool? = nil,
        groupId: String? = nil,
        topicId: String? = nil,
        triageDecision: QueuedTriageDecision? = nil
    ) {
        self.id = id
        self.text = text
        self.createdAt = createdAt
        self.reasoningLevel = reasoningLevel
        self.attachments = attachments
        self.replyToEntryId = replyToEntryId
        self.quotedText = quotedText
        self.held = held
        self.groupId = groupId
        self.topicId = topicId
        self.triageDecision = triageDecision
    }
}

public struct QueueDisplayGroup: Identifiable, Sendable, Equatable {
    public var id: String { key }
    public let key: String
    public let groupId: String?
    public var items: [QueuedMessageItem]
    public var isBatch: Bool { items.count > 1 }

    public var primaryDecision: QueuedTriageDecision? {
        func rank(_ action: String) -> Int {
            switch action {
            case "would_fork": return 3
            case "auto_fork": return 2
            case "sequence": return 1
            default: return 0
            }
        }
        return items
            .compactMap(\.triageDecision)
            .filter { rank($0.action) > 0 }
            .max { rank($0.action) < rank($1.action) }
    }

    public static func build(from items: [QueuedMessageItem]) -> [QueueDisplayGroup] {
        var groups: [QueueDisplayGroup] = []
        var indexByGroupId: [String: Int] = [:]
        for item in items {
            let gid = item.groupId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if gid.isEmpty {
                groups.append(QueueDisplayGroup(key: item.id, groupId: nil, items: [item]))
            } else if let idx = indexByGroupId[gid] {
                groups[idx].items.append(item)
            } else {
                indexByGroupId[gid] = groups.count
                groups.append(QueueDisplayGroup(key: "group:\(gid)", groupId: gid, items: [item]))
            }
        }
        return groups
    }
}

// MARK: - Approvals, Proposals, Active Turns & Usage

public struct ApprovalItem: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let threadId: String
    public let source: String
    public let status: String
    public let request: [String: JSONValue]
    public let decision: [String: JSONValue]?
    public let createdAt: String
    public let resolvedAt: String?

    public var isQuestion: Bool {
        let kind = request["kind"]?.stringValue
        return kind == "user_question" || (kind == nil && (source == "ask_human" || request["question"] != nil))
    }

    public var isBlocking: Bool {
        request["blocking"]?.boolValue ?? true
    }

    public var metadata: [String: JSONValue]? {
        request["metadata"]?.objectValue
    }

    public var displayTitle: String {
        request["question"]?.stringValue
            ?? request["title"]?.stringValue
            ?? request["tool"]?.stringValue.map { "Approve \($0)" }
            ?? "Approval requested"
    }

    public var detailText: String? {
        request["detail"]?.stringValue ?? request["command"]?.stringValue ?? request["subject"]?.stringValue
    }

    public var questionOptions: [String] {
        guard let arr = request["options"]?.arrayValue else { return [] }
        return arr.compactMap { item in
            if let s = item.stringValue { return s }
            return item["label"]?.stringValue ?? item["title"]?.stringValue ?? item["id"]?.stringValue
        }
    }

    public var rawCullBatchId: String? {
        guard source == "ask_human", request["kind"]?.stringValue == "user_question" else {
            return nil
        }
        if metadata?["kind"]?.stringValue == "wiki_cull_review",
           let metaId = metadata?["cullBatchId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
           WikiCullApprovalMatcher.isExactBatchId(metaId) {
            return metaId
        }
        if let question = request["question"]?.stringValue {
            return WikiCullApprovalMatcher.extractLegacyPrefixBatchId(from: question)
        }
        return nil
    }

    private static func validateCullWikiPath(_ rawPath: String, allowRoot: Bool) -> String? {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains("\\"),
              !trimmed.contains("//")
        else { return nil }
        let normalized = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
        guard normalized.hasSuffix(".md") else { return nil }
        if normalized == "/root.md" && !allowRoot { return nil }
        let parts = normalized.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
        if parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) {
            return nil
        }
        return normalized
    }

    public var embeddedWikiCullProposals: [WikiCullProposal] {
        guard let raw = metadata?["proposals"]?.arrayValue else { return [] }
        return raw.compactMap { item in
            guard let obj = item.objectValue,
                  let rawPath = obj["path"]?.stringValue,
                  let action = obj["action"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  ["delete", "merge", "trim", "promote"].contains(action),
                  let reason = obj["reason"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !reason.isEmpty
            else { return nil }
            let rawTargetValue = obj["targetPath"]
            let rawTarget: String?
            if let rawTargetValue {
                guard let str = rawTargetValue.stringValue else { return nil }
                let trimmedTarget = str.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedTarget.isEmpty else { return nil }
                rawTarget = trimmedTarget
            } else {
                rawTarget = nil
            }
            if action == "promote" && rawTarget == nil { return nil }
            guard let normalizedPath = Self.validateCullWikiPath(rawPath, allowRoot: action == "trim") else {
                return nil
            }
            var normalizedTarget: String? = nil
            if let rawTarget {
                guard let validTarget = Self.validateCullWikiPath(rawTarget, allowRoot: action == "merge" || action == "promote"),
                      validTarget != normalizedPath
                else { return nil }
                normalizedTarget = validTarget
            }
            return WikiCullProposal(
                path: normalizedPath,
                action: action,
                reason: WikiCullApprovalMatcher.stripBatchIds(from: reason),
                targetPath: normalizedTarget
            )
        }
    }

    public var isWikiCullReview: Bool {
        guard source == "ask_human", request["kind"]?.stringValue == "user_question" else {
            return false
        }
        return metadata?["kind"]?.stringValue == "wiki_cull_review" || rawCullBatchId != nil
    }
}

public enum InboxReplyTier: String, Codable, Sendable, Equatable {
    case needsReply = "needs_reply"
    case briefUpdate = "brief_update"
}

public enum InboxReplyAction: String, Codable, Sendable, Equatable {
    case reply
    case approve
    case deny
    case done
}

public struct CanonicalInboxItem: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let sourceKind: String
    public let sourceId: String
    public let ownerId: String
    public let priority: Int
    public let title: String
    public let body: String
    public let payload: [String: JSONValue]
    public let status: String
    public let createdAt: String
    public let updatedAt: String
    public let deferredUntil: String?
    public let replyTier: String?
    public let repliedAt: String?
    public let repliedEntrySeq: Int?
    public let topicId: String?

    private enum CodingKeys: String, CodingKey {
        case id, sourceKind, sourceId, ownerId, priority, title, body, payload, status, createdAt, updatedAt, deferredUntil
        case replyTier, repliedAt, repliedEntrySeq, topicId
        case reply_tier, replied_at, replied_entry_seq, topic_id
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.sourceKind = try c.decodeIfPresent(String.self, forKey: .sourceKind) ?? "alert"
        self.sourceId = try c.decodeIfPresent(String.self, forKey: .sourceId) ?? ""
        self.ownerId = try c.decodeIfPresent(String.self, forKey: .ownerId) ?? "main"
        self.priority = try c.decodeIfPresent(Int.self, forKey: .priority) ?? 40
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        self.body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
        self.payload = try c.decodeIfPresent([String: JSONValue].self, forKey: .payload) ?? [:]
        self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "open"
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        self.deferredUntil = try c.decodeIfPresent(String.self, forKey: .deferredUntil)
        self.replyTier = try c.decodeIfPresent(String.self, forKey: .replyTier)
            ?? c.decodeIfPresent(String.self, forKey: .reply_tier)
        self.repliedAt = try c.decodeIfPresent(String.self, forKey: .repliedAt)
            ?? c.decodeIfPresent(String.self, forKey: .replied_at)
        self.repliedEntrySeq = try c.decodeIfPresent(Int.self, forKey: .repliedEntrySeq)
            ?? c.decodeIfPresent(Int.self, forKey: .replied_entry_seq)
        self.topicId = try c.decodeIfPresent(String.self, forKey: .topicId)
            ?? c.decodeIfPresent(String.self, forKey: .topic_id)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(sourceKind, forKey: .sourceKind)
        try c.encode(sourceId, forKey: .sourceId)
        try c.encode(ownerId, forKey: .ownerId)
        try c.encode(priority, forKey: .priority)
        try c.encode(title, forKey: .title)
        try c.encode(body, forKey: .body)
        try c.encode(payload, forKey: .payload)
        try c.encode(status, forKey: .status)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encode(updatedAt, forKey: .updatedAt)
        try c.encodeIfPresent(deferredUntil, forKey: .deferredUntil)
        try c.encodeIfPresent(replyTier, forKey: .replyTier)
        try c.encodeIfPresent(repliedAt, forKey: .repliedAt)
        try c.encodeIfPresent(repliedEntrySeq, forKey: .repliedEntrySeq)
        try c.encodeIfPresent(topicId, forKey: .topicId)
    }

    public init(
        id: String,
        sourceKind: String,
        sourceId: String,
        ownerId: String = "main",
        priority: Int = 30,
        title: String,
        body: String = "",
        payload: [String: JSONValue] = [:],
        status: String = "open",
        createdAt: String = "",
        updatedAt: String = "",
        deferredUntil: String? = nil,
        replyTier: String? = nil,
        repliedAt: String? = nil,
        repliedEntrySeq: Int? = nil,
        topicId: String? = nil
    ) {
        self.id = id
        self.sourceKind = sourceKind
        self.sourceId = sourceId
        self.ownerId = ownerId
        self.priority = priority
        self.title = title
        self.body = body
        self.payload = payload
        self.status = status
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deferredUntil = deferredUntil
        self.replyTier = replyTier
        self.repliedAt = repliedAt
        self.repliedEntrySeq = repliedEntrySeq
        self.topicId = topicId
    }

    public var isOpen: Bool {
        let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "open" || lower == "claimed" || lower == "pending"
    }

    public var effectiveReplyTier: InboxReplyTier {
        if let raw = replyTier?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           let parsed = InboxReplyTier(rawValue: raw) {
            return parsed
        }
        let kind = sourceKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch kind {
        case "approval", "ask_human", "user_question", "proposal", "wiki_proposal", "ready_to_land", "breaker", "failure", "auth_failure", "stalled", "waiting_on_you":
            return .needsReply
        case "brief_update", "feed", "wiki_auto_commit", "digest", "reflection_auto", "milestone", "note":
            return .briefUpdate
        default:
            return priority <= 20 ? .needsReply : .briefUpdate
        }
    }

    public var isApprovalItem: Bool {
        let kind = sourceKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return kind == "approval" || kind == "proposal" || kind == "wiki_proposal"
    }

    public var resolvedTopicId: String? {
        if let tid = topicId?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty {
            return tid
        }
        if let tid = payload["topicId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty {
            return tid
        }
        if let tid = payload["topic_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty {
            return tid
        }
        return nil
    }

    public var diffText: String? {
        payload["diff"]?.stringValue ?? payload["diffText"]?.stringValue
    }

    public var proposalIds: [String] {
        guard let arr = payload["proposalIds"]?.arrayValue else { return [] }
        return arr.compactMap(\.stringValue)
    }

    public var threadId: String? {
        payload["threadId"]?.stringValue
    }
}

public struct InboxSnapshot: Codable, Sendable, Equatable {
    public let approvals: [ApprovalItem]
    public let proposals: [WikiProposalRecord]
    public let canonicalItems: [CanonicalInboxItem]

    private enum CodingKeys: String, CodingKey {
        case approvals, proposals, canonicalItems
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.approvals = try c.decodeIfPresent([ApprovalItem].self, forKey: .approvals) ?? []
        self.proposals = try c.decodeIfPresent([WikiProposalRecord].self, forKey: .proposals) ?? []
        self.canonicalItems = try c.decodeIfPresent([CanonicalInboxItem].self, forKey: .canonicalItems) ?? []
    }

    public init(
        approvals: [ApprovalItem] = [],
        proposals: [WikiProposalRecord] = [],
        canonicalItems: [CanonicalInboxItem] = []
    ) {
        self.approvals = approvals
        self.proposals = proposals
        self.canonicalItems = canonicalItems
    }
}

public struct WikiProposalRecord: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let threadId: String
    public let path: String
    public let action: String
    public let diffText: String
    public let contentText: String?
    public let reason: String
    public let status: String
    public let createdAt: String

    private enum CodingKeys: String, CodingKey {
        case id, threadId, path, action, diffText, contentText, reason, status, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.threadId = try c.decodeIfPresent(String.self, forKey: .threadId) ?? "main"
        self.path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        self.action = try c.decodeIfPresent(String.self, forKey: .action) ?? "upsert"
        self.diffText = try c.decodeIfPresent(String.self, forKey: .diffText) ?? ""
        self.contentText = try c.decodeIfPresent(String.self, forKey: .contentText)
        self.reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
        self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "pending"
        self.createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
    }

    public init(
        id: String,
        threadId: String = "main",
        path: String,
        action: String = "upsert",
        diffText: String = "",
        contentText: String? = nil,
        reason: String = "",
        status: String = "pending",
        createdAt: String = ""
    ) {
        self.id = id
        self.threadId = threadId
        self.path = path
        self.action = action
        self.diffText = diffText
        self.contentText = contentText
        self.reason = reason
        self.status = status
        self.createdAt = createdAt
    }
}

public struct ActiveTurnTool: Codable, Sendable, Identifiable, Equatable {
    public var id: String { callId }
    public let callId: String
    public let tool: String
    public var status: String // "pending" | "success" | "error"
    public var summary: String?
    public var output: String?
}

public struct ActiveTurn: Codable, Sendable, Equatable, Identifiable {
    public var id: String { turnKey }
    public let ownerId: String
    public let turnId: String?
    public let replyToEntryId: String?
    public let concurrentFork: Bool?
    public let topicIds: [String]?
    public let provider: String
    public let model: String?
    public let startedAt: String
    public var streamingText: String
    public var thinkingText: String
    public var tools: [ActiveTurnTool]

    private enum CodingKeys: String, CodingKey {
        case ownerId
        case turnId
        case replyToEntryId
        case concurrentFork
        case topicIds
        case provider
        case model
        case startedAt
        case streamingText
        case thinkingText
        case tools
    }

    public var turnKey: String {
        Self.makeTurnKey(ownerId: ownerId, turnId: turnId)
    }

    public static func makeTurnKey(ownerId: String, turnId: String?) -> String {
        if let trimmed = turnId?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
            return trimmed
        }
        return ownerId
    }

    public static func normalizeTopicIds(_ raw: [String]?) -> [String]? {
        guard let raw, !raw.isEmpty else { return nil }
        var seen = Set<String>()
        var out: [String] = []
        for candidate in raw {
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            out.append(trimmed)
        }
        return out.isEmpty ? nil : out
    }

    public init(
        ownerId: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil,
        topicIds: [String]? = nil,
        provider: String,
        model: String? = nil,
        startedAt: String,
        streamingText: String = "",
        thinkingText: String = "",
        tools: [ActiveTurnTool] = []
    ) {
        self.ownerId = ownerId
        self.turnId = turnId
        self.replyToEntryId = replyToEntryId
        self.concurrentFork = concurrentFork
        self.topicIds = Self.normalizeTopicIds(topicIds)
        self.provider = provider
        self.model = model
        self.startedAt = startedAt
        self.streamingText = streamingText
        self.thinkingText = thinkingText
        self.tools = tools
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ownerId = try c.decode(String.self, forKey: .ownerId)
        self.turnId = try c.decodeIfPresent(String.self, forKey: .turnId)
        self.replyToEntryId = try c.decodeIfPresent(String.self, forKey: .replyToEntryId)
        self.concurrentFork = try c.decodeIfPresent(Bool.self, forKey: .concurrentFork)
        let rawTopicIds = try c.decodeIfPresent([String].self, forKey: .topicIds)
        self.topicIds = Self.normalizeTopicIds(rawTopicIds)
        self.provider = try c.decode(String.self, forKey: .provider)
        self.model = try c.decodeIfPresent(String.self, forKey: .model)
        self.startedAt = try c.decode(String.self, forKey: .startedAt)
        self.streamingText = try c.decodeIfPresent(String.self, forKey: .streamingText) ?? ""
        self.thinkingText = try c.decodeIfPresent(String.self, forKey: .thinkingText) ?? ""
        self.tools = try c.decodeIfPresent([ActiveTurnTool].self, forKey: .tools) ?? []
    }
}

/// Pure Project-filter attribution helpers for live streaming Main turns.
/// Matches Desktop commit `0f831a94` precedence exactly with zero tool-call inference.
public enum LiveTurnTopicFilter {
    public static func normalizeTopicIds(_ raw: [String]) -> [String] {
        ActiveTurn.normalizeTopicIds(raw) ?? []
    }

    /// Resolves the Project/Topic IDs attributed to an in-flight Main turn.
    /// Precedence:
    /// 1. Explicit `ledgerTags[entry.seq]` for `replyToEntryId` when present:
    ///    - If `undone == true` or `topicId` is nil/empty, returns `[]` immediately
    ///      without falling back to stale `entry.topicId` or `turn.topicIds`.
    ///    - Otherwise returns `[tag.topicId]`.
    /// 2. Direct `entry.topicId` on `replyToEntryId` when `entry.kind == "message"`.
    /// 3. Server-emitted `turn.topicIds`.
    public static func resolveTopicIds(
        for turn: ActiveTurn,
        entries: [LedgerEntry],
        ledgerTags: [Int: LedgerTag]
    ) -> [String] {
        if let replyId = turn.replyToEntryId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !replyId.isEmpty,
           let entry = entries.first(where: { $0.id == replyId }) {
            if let tag = ledgerTags[entry.seq] {
                if tag.undone == true { return [] }
                guard let tagTopicId = tag.topicId?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !tagTopicId.isEmpty
                else { return [] }
                return [tagTopicId]
            }
            if entry.kind == "message",
               let entryTopicId = entry.topicId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !entryTopicId.isEmpty {
                return [entryTopicId]
            }
        }

        return ActiveTurn.normalizeTopicIds(turn.topicIds) ?? []
    }

    /// Filters in-flight Main turns to the active Project/Topic filters.
    /// Unfiltered Main (`topicIds` empty) returns all turns unchanged.
    public static func filter(
        _ turns: [ActiveTurn],
        topicIds: [String],
        entries: [LedgerEntry],
        ledgerTags: [Int: LedgerTag]
    ) -> [ActiveTurn] {
        let normalizedFilters = normalizeTopicIds(topicIds)
        guard !normalizedFilters.isEmpty else { return turns }
        let filterSet = Set(normalizedFilters)
        return turns.filter { turn in
            let resolved = resolveTopicIds(for: turn, entries: entries, ledgerTags: ledgerTags)
            return resolved.contains { filterSet.contains($0) }
        }
    }

    /// Computes the `turnIds` payload for Main Stop/interrupt:
    /// - Returns `nil` when unfiltered (or when a visible turn is legacy and omits `turnId`).
    /// - Returns `[]` when filtered and no visible turn is active (Stop hidden / no-op).
    /// - Returns trimmed, deduplicated `turnId`s when filtered and visible turns are active.
    public static func interruptTurnIds(
        visibleTurns: [ActiveTurn],
        hasTopicFilter: Bool
    ) -> [String]? {
        guard hasTopicFilter else { return nil }
        guard !visibleTurns.isEmpty else { return [] }
        var ids: [String] = []
        var seen = Set<String>()
        for turn in visibleTurns {
            guard let rawId = turn.turnId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawId.isEmpty
            else {
                return nil
            }
            if seen.insert(rawId).inserted {
                ids.append(rawId)
            }
        }
        return ids
    }
}

public enum SendMode: String, Sendable, Equatable, CaseIterable {
    case immediate
    case queue

    public var label: String {
        switch self {
        case .immediate: return "Now"
        case .queue: return "Queue"
        }
    }

    public var toggled: SendMode {
        self == .immediate ? .queue : .immediate
    }
}

public struct SendMainMessageResponse: Codable, Sendable, Equatable {
    public let action: String
    public let turnId: String?
    public let concurrentForked: Bool?
    public let queueItemId: String?
    public let queued: Bool?
    public let forkedThreadId: String?
    public let reason: String?

    public var isConcurrentForked: Bool {
        action == "concurrent_forked" || concurrentForked == true
    }

    public var isQueued: Bool {
        !isConcurrentForked && (action == "queued" || queued == true)
    }

    public init(
        action: String = "dispatched",
        turnId: String? = nil,
        concurrentForked: Bool? = nil,
        queueItemId: String? = nil,
        queued: Bool? = nil,
        forkedThreadId: String? = nil,
        reason: String? = nil
    ) {
        self.action = action
        self.turnId = turnId
        self.concurrentForked = concurrentForked
        self.queueItemId = queueItemId
        self.queued = queued
        self.forkedThreadId = forkedThreadId
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey {
        case action, turnId, concurrentForked, queueItemId, queued, forkedThreadId, reason
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.action = try c.decodeIfPresent(String.self, forKey: .action) ?? "dispatched"
        self.turnId = try c.decodeIfPresent(String.self, forKey: .turnId)
        self.concurrentForked = try c.decodeIfPresent(Bool.self, forKey: .concurrentForked)
        self.queueItemId = try c.decodeIfPresent(String.self, forKey: .queueItemId)
        self.queued = try c.decodeIfPresent(Bool.self, forKey: .queued)
        self.forkedThreadId = try c.decodeIfPresent(String.self, forKey: .forkedThreadId)
        self.reason = try c.decodeIfPresent(String.self, forKey: .reason)
    }
}

public struct OwnerUsageSnapshot: Codable, Sendable, Equatable {
    public let segmentId: String?
    public let contextTokens: Int?
    public let maxTokens: Int?
    public let inputTokens: Int
    public let outputTokens: Int
    public let cachedInputTokens: Int?
    public let reasoningTokens: Int?
    public let updatedAt: String?

    public init(
        segmentId: String? = nil,
        contextTokens: Int? = nil,
        maxTokens: Int? = nil,
        inputTokens: Int = 0,
        outputTokens: Int = 0,
        cachedInputTokens: Int? = nil,
        reasoningTokens: Int? = nil,
        updatedAt: String? = nil
    ) {
        self.segmentId = segmentId
        self.contextTokens = contextTokens
        self.maxTokens = maxTokens
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.cachedInputTokens = cachedInputTokens
        self.reasoningTokens = reasoningTokens
        self.updatedAt = updatedAt
    }

    /// Resolves a guaranteed-positive context window limit.
    /// Priority: server-reported positive `maxTokens` -> catalog `catalogContextWindow` -> model-family default -> `128_000`.
    public static func resolvedLimit(
        serverMaxTokens: Int?,
        modelId: String? = nil,
        catalogContextWindow: Int? = nil
    ) -> Int {
        if let max = serverMaxTokens, max > 0 { return max }
        if let catalog = catalogContextWindow, catalog > 0 { return catalog }
        return defaultContextWindow(forModel: modelId)
    }

    /// Sensible positive fallback context windows by model family.
    public static func defaultContextWindow(forModel modelId: String?) -> Int {
        let lower = (modelId ?? "").lowercased()
        if lower.contains("gemini") { return 1_000_000 }
        if lower.contains("claude") || lower.contains("gpt-5") || lower.contains("codex") {
            return 200_000
        }
        if lower.contains("qwen4") || lower.contains("worker") { return 155_648 }
        return 128_000
    }

    public func effectiveMaxTokens(modelId: String? = nil, catalogContextWindow: Int? = nil) -> Int {
        Self.resolvedLimit(
            serverMaxTokens: maxTokens,
            modelId: modelId,
            catalogContextWindow: catalogContextWindow
        )
    }

    public func resolved(modelId: String? = nil, catalogContextWindow: Int? = nil) -> OwnerUsageSnapshot {
        let limit = effectiveMaxTokens(modelId: modelId, catalogContextWindow: catalogContextWindow)
        if maxTokens == limit { return self }
        return OwnerUsageSnapshot(
            segmentId: segmentId,
            contextTokens: contextTokens,
            maxTokens: limit,
            inputTokens: inputTokens,
            outputTokens: outputTokens,
            cachedInputTokens: cachedInputTokens,
            reasoningTokens: reasoningTokens,
            updatedAt: updatedAt
        )
    }

    public func fillRatio(modelId: String? = nil, catalogContextWindow: Int? = nil) -> Double {
        let limit = effectiveMaxTokens(modelId: modelId, catalogContextWindow: catalogContextWindow)
        guard let used = contextTokens, used > 0, limit > 0 else { return 0 }
        return min(max(Double(used) / Double(limit), 0), 1)
    }

    public var fraction: Double {
        fillRatio()
    }

    public var displayText: String {
        let fmtMax = Self.formatTokens(effectiveMaxTokens())
        guard let used = contextTokens, used > 0 else {
            return "— / \(fmtMax)"
        }
        return "\(Self.formatTokens(used)) / \(fmtMax)"
    }

    public func tooltipText(modelId: String? = nil, catalogContextWindow: Int? = nil) -> String {
        let limit = effectiveMaxTokens(modelId: modelId, catalogContextWindow: catalogContextWindow)
        let fmtMax = Self.formatTokens(limit)
        guard let used = contextTokens, used > 0 else {
            return "Context: — / \(fmtMax)"
        }
        let ratio = min(max(Double(used) / Double(limit), 0), 1)
        let pct = Int(round(ratio * 100))
        return "Context: \(Self.formatTokens(used)) / \(fmtMax) (\(pct)%)"
    }

    public static func formatTokens(_ count: Int) -> String {
        if count >= 1_000_000 {
            let m = Double(count) / 1_000_000.0
            return m.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(m))M" : String(format: "%.1fM", m)
        }
        if count >= 1_000 {
            let k = Double(count) / 1_000.0
            return k >= 100 ? "\(Int(round(k)))k" : String(format: "%.1fk", k).replacingOccurrences(of: ".0k", with: "k")
        }
        return "\(count)"
    }
}

public struct ProviderCapabilities: Codable, Sendable, Equatable {
    public let steerMode: String?
    public let reasoningLevels: [String]
    public let permissionModes: [String]?

    public init(steerMode: String? = nil, reasoningLevels: [String] = [], permissionModes: [String]? = nil) {
        self.steerMode = steerMode
        self.reasoningLevels = reasoningLevels
        self.permissionModes = permissionModes
    }
}

public struct ProviderHealth: Codable, Sendable, Equatable {
    public let status: String
    public let version: String?
    public let message: String?
    public let authenticated: Bool?
}

public struct ProviderInfo: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let enabled: Bool?
    public let defaultModel: String?
    public let loginCommand: String?
    public let capabilities: ProviderCapabilities
    public let health: ProviderHealth?
}

public struct ModelInfo: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let contextWindow: Int?
    public let reasoningLevels: [String]?
    public let isDefault: Bool?
}

/// Pure helper that turns raw model slugs (e.g. `gemini-4-neon-high`, `llmgw/worker`) into
/// crisp, human-readable names matching Desktop's composer pill.
public enum ModelDisplayName {
    private static let knownSlugs: [String: String] = [
        "gemini-4-neon-high": "Gemini Neon (High)",
        "gemini-4-neon-xhigh": "Gemini Neon (XHigh)",
        "gemini-4-neon-medium": "Gemini Neon (Medium)",
        "gemini-4-neon-low": "Gemini Neon (Low)",
        "gemini-4-helium-high": "Gemini Helium (High)",
        "gemini-4-helium-xhigh": "Gemini Helium (XHigh)",
        "gemini-4-helium-medium": "Gemini Helium (Medium)",
        "gemini-4-helium-low": "Gemini Helium (Low)",
        "gemini-helium-high": "Gemini Helium (High)",
        "gemini-helium-xhigh": "Gemini Helium (XHigh)",
        "gemini-helium-medium": "Gemini Helium (Medium)",
        "gemini-helium-low": "Gemini Helium (Low)",
        "gemini-neon-high": "Gemini Neon (High)",
        "gemini-neon-xhigh": "Gemini Neon (XHigh)",
        "gemini-neon-medium": "Gemini Neon (Medium)",
        "gemini-neon-low": "Gemini Neon (Low)",
        "llmgw/worker": "Qwen4 Worker",
        "qwen4-35b-a3b": "Qwen4 35B",
        "studio-preview": "Studio Preview",
    ]

    private static let effortLabels: [String: String] = [
        "low": "Low",
        "medium": "Medium",
        "high": "High",
        "xhigh": "XHigh",
    ]

    private static let tokenDisplayOverrides: [String: String] = [
        "gpt": "GPT",
        "qwen4": "Qwen4",
        "llm": "LLM",
        "xhigh": "XHigh",
        "mini": "Mini",
        "pro": "Pro",
        "flash": "Flash",
    ]

    public static func format(_ rawSlug: String, catalogLabel: String? = nil) -> String {
        let slug = rawSlug.trimmingCharacters(in: .whitespacesAndNewlines)

        // Prefer a genuine human-readable catalog label when provided.
        if let label = catalogLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !label.isEmpty,
           label.caseInsensitiveCompare(slug) != .orderedSame,
           !looksLikeRawSlug(label) {
            return label
        }

        guard !slug.isEmpty else { return "Model" }
        let lower = slug.lowercased()

        if let exact = knownSlugs[lower] {
            return exact
        }

        // Format Gemini family slugs (e.g. gemini-4-carbon-medium -> Gemini Carbon (Medium)).
        let geminiParts = lower.split(separator: "-").map(String.init)
        if geminiParts.first == "gemini", geminiParts.count >= 2 {
            var idx = 1
            if geminiParts[idx] == "4" || geminiParts[idx] == "3" || geminiParts[idx] == "2" {
                idx += 1
            }
            if idx < geminiParts.count {
                let family = geminiParts[idx]
                let knownFamilies: Set<String> = ["neon", "helium", "carbon", "hydrogen", "argon"]
                if knownFamilies.contains(family) {
                    let rest = geminiParts.dropFirst(idx + 1)
                    if let last = rest.last, let effort = effortLabels[last], rest.count == 1 {
                        return "Gemini \(family.capitalized) (\(effort))"
                    }
                    if rest.isEmpty {
                        return "Gemini \(family.capitalized)"
                    }
                }
            }
        }

        // Strip provider prefix (e.g. opencode/gpt-5-nano -> gpt-5-nano) for unknown slugs.
        let tail = slug.split(separator: "/").last.map(String.init) ?? slug
        var parts = tail.split(separator: "-").map(String.init)
        guard !parts.isEmpty else { return slug }

        var effortSuffix: String?
        if parts.count >= 2, let last = parts.last?.lowercased(), let mapped = effortLabels[last] {
            effortSuffix = mapped
            parts.removeLast()
        }

        let title = parts.map { token -> String in
            let lowered = token.lowercased()
            if let override = tokenDisplayOverrides[lowered] {
                return override
            }
            return token.prefix(1).uppercased() + token.dropFirst()
        }.joined(separator: " ")

        if let effortSuffix {
            return "\(title) (\(effortSuffix))"
        }
        return title
    }

    private static func looksLikeRawSlug(_ value: String) -> Bool {
        if value.contains(" ") { return false }
        return value.contains("-") || value.contains("/")
    }
}

public struct SettingsPayload: Codable, Sendable, Equatable {
    public let settings: [String: JSONValue]?
    public let filePath: String?
    public let raw: String?
}

/// Formats raw provider IDs (e.g. `claude-code`, `acp-gemini`) into human-readable labels.
public enum ProviderDisplayName {
    private static let knownNames: [String: String] = [
        "pi": "Pi",
        "codex": "Codex",
        "antigravity": "Antigravity",
        "opencode": "OpenCode",
        "claude": "Claude Code",
        "claude-code": "Claude Code",
        "acp": "ACP",
        "acp-gemini": "Gemini CLI (ACP)",
        "acp-cursor": "Cursor Agent (ACP)",
        "acp-grok": "Grok Build (ACP)",
        "acp-copilot": "GitHub Copilot CLI (ACP)",
        "acp-goose": "Goose (ACP)",
        "acp-qwen": "Qwen Code (ACP)",
        "acp-kimi": "Kimi Code (ACP)",
        "acp-mistral": "Mistral Vibe (ACP)",
        "acp-omp": "omp (ACP)",
        "acp-hermes": "Hermes Agent (ACP)",
        "acp-opencode": "OpenCode (ACP)",
    ]

    public static func format(_ rawId: String) -> String {
        let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "Provider" }
        // Handle remote-host prefixed IDs like "host:claude-code" cleanly.
        if let colon = trimmed.firstIndex(of: ":") {
            let host = String(trimmed[..<colon]).trimmingCharacters(in: .whitespacesAndNewlines)
            let inner = String(trimmed[trimmed.index(after: colon)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !host.isEmpty && !inner.isEmpty {
                return "\(format(inner)) (\(host))"
            }
        }
        let lower = trimmed.lowercased()
        if let known = knownNames[lower] {
            return known
        }
        if lower.hasPrefix("acp-") {
            let tail = String(lower.dropFirst(4))
            let humanized = humanizeSlug(tail)
            return humanized.isEmpty ? "ACP" : "\(humanized) (ACP)"
        }
        return humanizeSlug(trimmed)
    }

    private static func humanizeSlug(_ value: String) -> String {
        value
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: "_", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .map { token -> String in
                let lower = token.lowercased()
                if lower == "acp" { return "ACP" }
                if lower == "cli" { return "CLI" }
                if lower == "api" { return "API" }
                if lower == "llm" { return "LLM" }
                return token.prefix(1).uppercased() + token.dropFirst()
            }
            .joined(separator: " ")
    }
}

/// Formats the app's bundle version and build number (e.g. `0.1.0 (1)`).
public enum AppVersionInfo {
    public static func format(shortVersion: String?, build: String?) -> String {
        let version = shortVersion?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let buildNum = build?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !version.isEmpty && !buildNum.isEmpty {
            return "\(version) (\(buildNum))"
        }
        if !version.isEmpty { return version }
        if !buildNum.isEmpty { return buildNum }
        return "—"
    }

    public static func displayString(bundle: Bundle = .main) -> String {
        format(
            shortVersion: bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            build: bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String
        )
    }
}

// MARK: - Extension Protocol v2 (Phase 2: Tier A / B / C, Review & Declarative Settings)

public enum ExtensionTextSanitizer {
    /// Strips ANSI escape sequences, OSC sequences, C0/C1 control chars, and bidi overrides
    /// from untrusted extension strings before display.
    public static func sanitize(_ raw: String) -> String {
        var result = ""
        result.reserveCapacity(raw.count)
        let scalars = Array(raw.unicodeScalars)
        var i = 0
        while i < scalars.count {
            let s = scalars[i]
            // Strip ANSI CSI / OSC escape sequences starting with ESC (0x1B).
            if s.value == 0x1B {
                if i + 1 < scalars.count {
                    let next = scalars[i + 1].value
                    if next == 0x5B { // CSI '['
                        i += 2
                        while i < scalars.count && !(0x40...0x7E).contains(scalars[i].value) {
                            i += 1
                        }
                        if i < scalars.count { i += 1 }
                        continue
                    } else if next == 0x5D { // OSC ']'
                        i += 2
                        while i < scalars.count {
                            if scalars[i].value == 0x07 || scalars[i].value == 0x9C {
                                i += 1
                                break
                            }
                            if scalars[i].value == 0x1B && i + 1 < scalars.count && scalars[i + 1].value == 0x5C {
                                i += 2
                                break
                            }
                            i += 1
                        }
                        continue
                    }
                }
                i += 1
                continue
            }
            // Strip 8-bit C1 CSI sequences (0x9B ... 0x40..0x7E).
            if s.value == 0x9B {
                i += 1;
                while i < scalars.count && !(0x40...0x7E).contains(scalars[i].value) {
                    i += 1
                }
                if i < scalars.count { i += 1 }
                continue
            }
            // Strip 8-bit C1 OSC sequences (0x9D ... BEL / 0x9C ST / ESC \).
            if s.value == 0x9D {
                i += 1
                while i < scalars.count {
                    if scalars[i].value == 0x07 || scalars[i].value == 0x9C {
                        i += 1
                        break
                    }
                    if scalars[i].value == 0x1B && i + 1 < scalars.count && scalars[i + 1].value == 0x5C {
                        i += 2
                        break
                    }
                    i += 1
                }
                continue
            }
            // Allow standard newline and tab; drop other C0, DEL, C1 controls, and bidi overrides.
            let v = s.value
            if v == 0x0A || v == 0x09 {
                result.unicodeScalars.append(s)
            } else if v < 0x20 || (v >= 0x7F && v <= 0x9F)
                || (v >= 0x202A && v <= 0x202E)
                || (v >= 0x2066 && v <= 0x2069)
                || v == 0x200E || v == 0x200F || v == 0x061C {
                // Skip unsafe control or bidi override scalar.
            } else {
                result.unicodeScalars.append(s)
            }
            i += 1
        }
        return result
    }
}

public enum ExtensionCapabilityRisk: String, Sendable {
    case low
    case medium
    case high

    public var label: String {
        switch self {
        case .low: return "Low"
        case .medium: return "Standard"
        case .high: return "High risk"
        }
    }

    public static func classify(_ capability: String) -> ExtensionCapabilityRisk {
        switch capability {
        case "ui:frontend", "routes:public", "network:outbound", "secrets:request":
            return .high
        case "ui:web-panel", "sqlite:local", "services:background", "hooks:runtime",
             "providers:register", "decision:register", "ai:register", "tools:mcp",
             "attention:write", "rpc:cross-ext", "files:write":
            return .medium
        default:
            return .low
        }
    }

    public static func description(for capability: String) -> String {
        switch capability {
        case "ui:frontend": return "Loads trusted Desktop-only React UI code (same-origin renderer access)."
        case "ui:web-panel": return "Renders sandboxed HTML/JS panels with strict CSP (no direct network)."
        case "ui:slots": return "Contributes native declarative views, actions, and forms."
        case "routes:private": return "Mounts authenticated HTTP routes under /ext/<id>/."
        case "routes:public": return "Mounts unauthenticated public HTTP routes reachable without Bearer token."
        case "network:outbound": return "Makes SSRF-checked outbound HTTP requests via daemon proxy."
        case "secrets:request": return "Requests user-supplied secrets via the Attention queue."
        case "sqlite:local": return "Uses an isolated SQLite database under the extension data directory."
        case "settings:own": return "Reads and writes its own non-secret settings namespace."
        case "services:background": return "Runs background services or scheduled jobs inside fkd."
        case "hooks:runtime": return "Subscribes to daemon lifecycle and dispatch hooks."
        case "tools:mcp": return "Registers MCP agent tools."
        case "attention:write": return "Creates and updates extension-scoped Attention items."
        case "providers:register": return "Registers agent execution providers."
        case "decision:register": return "Registers decision model providers."
        case "ai:register": return "Registers helper completion or transcription services."
        case "themes:register": return "Registers validated color theme token packs."
        case "rpc:cross-ext": return "Calls exported RPC methods on other extensions."
        case "resources:read", "threads:read", "projects:read", "wiki:read", "files:read":
            return "Reads scoped workspace resources."
        case "files:write": return "Writes workspace files."
        default: return "Declared extension capability."
        }
    }
}

public struct ExtensionViewDescriptor: Codable, Sendable, Identifiable, Equatable, Hashable {
    public let id: String
    public let title: String
    public let description: String
    public let kind: String

    public init(id: String, title: String, description: String = "", kind: String = "list_detail") {
        self.id = id
        self.title = title
        self.description = description
        self.kind = kind
    }
}

public struct ExtensionCommandDescriptor: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let usage: String?

    public init(name: String, description: String = "", usage: String? = nil) {
        self.name = name
        self.description = description
        self.usage = usage
    }
}

public struct ExtensionToolDescriptor: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { name }
    public let name: String
    public let description: String
    public let supervisorOnly: Bool?

    public init(name: String, description: String = "", supervisorOnly: Bool? = nil) {
        self.name = name
        self.description = description
        self.supervisorOnly = supervisorOnly
    }
}

public struct ExtensionWebPanelDescriptor: Codable, Sendable, Identifiable, Equatable, Hashable {
    public let id: String
    public let title: String
    public let description: String?
    public let asset: String
    public let fallbackViewId: String?

    public init(
        id: String,
        title: String,
        description: String? = nil,
        asset: String = "panel.html",
        fallbackViewId: String? = nil
    ) {
        self.id = id
        self.title = title
        self.description = description
        self.asset = asset
        self.fallbackViewId = fallbackViewId
    }
}

public struct ExtensionDecisionProviderDescriptor: Codable, Sendable, Identifiable, Equatable, Hashable {
    public let id: String
    public let displayName: String
    public let description: String?

    public init(id: String, displayName: String, description: String? = nil) {
        self.id = id
        self.displayName = displayName
        self.description = description
    }
}

public struct ExtensionRouteDescriptor: Codable, Sendable, Equatable, Hashable {
    public let method: String
    public let path: String
    public let isPublic: Bool?

    enum CodingKeys: String, CodingKey {
        case method
        case path
        case isPublic = "public"
    }

    public init(method: String, path: String, isPublic: Bool? = nil) {
        self.method = method
        self.path = path
        self.isPublic = isPublic
    }
}

public struct ExtensionHookHealth: Codable, Sendable, Equatable, Hashable {
    public let owner: String
    public let failures: Int
    public let consecutiveFailures: Int
    public let tripped: Bool
    public let trippedAt: String?
    public let lastError: String?
    public let lastErrorAt: String?
    public let lastHook: String?

    public init(
        owner: String,
        failures: Int = 0,
        consecutiveFailures: Int = 0,
        tripped: Bool = false,
        trippedAt: String? = nil,
        lastError: String? = nil,
        lastErrorAt: String? = nil,
        lastHook: String? = nil
    ) {
        self.owner = owner
        self.failures = failures
        self.consecutiveFailures = consecutiveFailures
        self.tripped = tripped
        self.trippedAt = trippedAt
        self.lastError = lastError
        self.lastErrorAt = lastErrorAt
        self.lastHook = lastHook
    }
}

public struct ExtensionActionFieldChoice: Codable, Sendable, Equatable, Hashable {
    public let value: String
    public let label: String
    public let description: String?

    public init(value: String, label: String, description: String? = nil) {
        self.value = value
        self.label = label
        self.description = description
    }
}

public struct ExtensionActionFieldDef: Codable, Sendable, Identifiable, Equatable {
    public var id: String { name }
    public let name: String
    public let label: String
    public let kind: String // text, textarea, select, boolean, number, secret
    public let required: Bool?
    public let placeholder: String?
    public let defaultValue: JSONValue?
    public let options: [String]?
    public let choices: [ExtensionActionFieldChoice]?
    public let allowCustom: Bool?

    public init(
        name: String,
        label: String,
        kind: String,
        required: Bool? = nil,
        placeholder: String? = nil,
        defaultValue: JSONValue? = nil,
        options: [String]? = nil,
        choices: [ExtensionActionFieldChoice]? = nil,
        allowCustom: Bool? = nil
    ) {
        self.name = name
        self.label = label
        self.kind = kind
        self.required = required
        self.placeholder = placeholder
        self.defaultValue = defaultValue
        self.options = options
        self.choices = choices
        self.allowCustom = allowCustom
    }

    public var resolvedChoices: [ExtensionActionFieldChoice] {
        if let choices, !choices.isEmpty { return choices }
        return (options ?? []).map { ExtensionActionFieldChoice(value: $0, label: $0) }
    }
}

public struct ExtensionViewActionDef: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let key: String?
    public let style: String? // default, primary, danger
    public let confirm: String?
    public let fields: [ExtensionActionFieldDef]?
    public let payload: [String: JSONValue]?

    public init(
        id: String,
        label: String,
        key: String? = nil,
        style: String? = nil,
        confirm: String? = nil,
        fields: [ExtensionActionFieldDef]? = nil,
        payload: [String: JSONValue]? = nil
    ) {
        self.id = id
        self.label = label
        self.key = key
        self.style = style
        self.confirm = confirm
        self.fields = fields
        self.payload = payload
    }
}

public struct ExtensionViewItem: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let badge: String?
    public let description: String?
    public let detailMarkdown: String?
    public let actions: [ExtensionViewActionDef]?

    public init(
        id: String,
        label: String,
        badge: String? = nil,
        description: String? = nil,
        detailMarkdown: String? = nil,
        actions: [ExtensionViewActionDef]? = nil
    ) {
        self.id = id
        self.label = label
        self.badge = badge
        self.description = description
        self.detailMarkdown = detailMarkdown
        self.actions = actions
    }
}

public struct ExtensionKvEntry: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(key)|\(value)" }
    public let key: String
    public let value: String

    public init(key: String, value: String) {
        self.key = key
        self.value = value
    }
}

public struct ExtensionViewPayload: Codable, Sendable, Equatable {
    public let kind: String // list_detail, table, markdown, kv
    public let title: String
    public let summary: String?
    public let emptyMessage: String?
    public let items: [ExtensionViewItem]?
    public let columns: [String]?
    public let rows: [[String]]?
    public let markdown: String?
    public let entries: [ExtensionKvEntry]?
    public let globalActions: [ExtensionViewActionDef]?

    public init(
        kind: String,
        title: String,
        summary: String? = nil,
        emptyMessage: String? = nil,
        items: [ExtensionViewItem]? = nil,
        columns: [String]? = nil,
        rows: [[String]]? = nil,
        markdown: String? = nil,
        entries: [ExtensionKvEntry]? = nil,
        globalActions: [ExtensionViewActionDef]? = nil
    ) {
        self.kind = kind
        self.title = title
        self.summary = summary
        self.emptyMessage = emptyMessage
        self.items = items
        self.columns = columns
        self.rows = rows
        self.markdown = markdown
        self.entries = entries
        self.globalActions = globalActions
    }
}

public struct ExtensionActionResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let message: String?
    public let data: JSONValue?
    public let refresh: Bool?

    public init(ok: Bool, message: String? = nil, data: JSONValue? = nil, refresh: Bool? = nil) {
        self.ok = ok
        self.message = message
        self.data = data
        self.refresh = refresh
    }
}

public struct ExtensionCommandResult: Codable, Sendable, Equatable {
    public struct OpenViewTarget: Codable, Sendable, Equatable {
        public let extensionId: String
        public let viewId: String

        public init(extensionId: String, viewId: String) {
            self.extensionId = extensionId
            self.viewId = viewId
        }
    }

    public let ok: Bool
    public let output: String?
    public let data: JSONValue?
    public let openView: OpenViewTarget?

    public init(ok: Bool, output: String? = nil, data: JSONValue? = nil, openView: OpenViewTarget? = nil) {
        self.ok = ok
        self.output = output
        self.data = data
        self.openView = openView
    }
}

public struct ExtensionDeleteResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let id: String
    public let unloaded: Bool?
    public let removedDir: Bool?
    public let removedRegistry: Bool?
}

public struct ExtensionConfigField: Identifiable, Sendable, Equatable {
    public enum Kind: String, Sendable {
        case string
        case number
        case integer
        case boolean
        case select
        case secret
    }

    public var id: String { key }
    public let key: String
    public let title: String
    public let description: String?
    public let kind: Kind
    public let required: Bool
    public let enumValues: [String]
    public let defaultValue: JSONValue?
    public let minimum: Double?
    public let maximum: Double?
}

public enum ExtensionConfigSchemaParser {
    public static func parseFields(from schema: JSONValue?) -> [ExtensionConfigField] {
        guard case .object(let root) = schema,
              case .object(let properties) = root["properties"]
        else { return [] }

        let requiredSet: Set<String>
        if case .array(let reqArr) = root["required"] {
            requiredSet = Set(reqArr.compactMap(\.stringValue))
        } else {
            requiredSet = []
        }

        return properties.keys.sorted().compactMap { key in
            guard case .object(let prop) = properties[key] else { return nil }
            let rawType = prop["type"]?.stringValue ?? "string"
            let format = prop["format"]?.stringValue?.lowercased()
            let isSecret = prop["secret"]?.boolValue == true
                || prop["x-secret"]?.boolValue == true
                || format == "password"
            let enumValues: [String]
            if case .array(let vals) = prop["enum"] {
                enumValues = vals.compactMap { v in
                    if let s = v.stringValue { return s }
                    if let n = v.doubleValue { return String(n) }
                    if let b = v.boolValue { return String(b) }
                    return nil
                }
            } else {
                enumValues = []
            }

            let kind: ExtensionConfigField.Kind
            if isSecret {
                kind = .secret
            } else if !enumValues.isEmpty {
                kind = .select
            } else if rawType == "boolean" {
                kind = .boolean
            } else if rawType == "integer" {
                kind = .integer
            } else if rawType == "number" {
                kind = .number
            } else {
                kind = .string
            }

            return ExtensionConfigField(
                key: key,
                title: prop["title"]?.stringValue ?? key,
                description: prop["description"]?.stringValue,
                kind: kind,
                required: requiredSet.contains(key),
                enumValues: enumValues,
                defaultValue: prop["default"],
                minimum: prop["minimum"]?.doubleValue,
                maximum: prop["maximum"]?.doubleValue
            )
        }
    }

    public static func validate(field: ExtensionConfigField, rawValue: String) -> String? {
        let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if field.required && trimmed.isEmpty && field.kind != .boolean {
            return "\(field.title) is required."
        }
        guard !trimmed.isEmpty else { return nil }
        switch field.kind {
        case .integer:
            guard let num = Int(trimmed) else {
                return "\(field.title) must be a whole number."
            }
            if let min = field.minimum, Double(num) < min {
                return "\(field.title) must be at least \(Int(min))."
            }
            if let max = field.maximum, Double(num) > max {
                return "\(field.title) must be at most \(Int(max))."
            }
        case .number:
            guard let num = Double(trimmed), num.isFinite else {
                return "\(field.title) must be a finite number."
            }
            if let min = field.minimum, num < min {
                return "\(field.title) must be at least \(min)."
            }
            if let max = field.maximum, num > max {
                return "\(field.title) must be at most \(max)."
            }
        case .select:
            if !field.enumValues.isEmpty && !field.enumValues.contains(rawValue) {
                return "Choose a valid option for \(field.title)."
            }
        case .string, .secret, .boolean:
            break
        }
        return nil
    }
}

public struct ExtensionManifest: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let version: String
    public let description: String
    public let views: [ExtensionViewDescriptor]?
    public let commands: [ExtensionCommandDescriptor]?
    public let tools: [ExtensionToolDescriptor]?
    public let panels: [ExtensionWebPanelDescriptor]?
    public let decisionProviders: [ExtensionDecisionProviderDescriptor]?
    public let routes: [ExtensionRouteDescriptor]?
    public let approvedHash: String?
    public let manifestHash: String?
    public let hookHealth: ExtensionHookHealth?
    public let configSchema: JSONValue?
    public let source: String?
    public let loaded: Bool?
    public let enabled: Bool?
    public let approved: Bool?
    public let capabilities: [String]?
    public let approvedCapabilities: [String]?
    public let escalatedCapabilities: [String]?
    public let status: String?
    public let loadError: String?

    public init(
        id: String,
        name: String,
        version: String,
        description: String,
        views: [ExtensionViewDescriptor]? = nil,
        commands: [ExtensionCommandDescriptor]? = nil,
        tools: [ExtensionToolDescriptor]? = nil,
        panels: [ExtensionWebPanelDescriptor]? = nil,
        decisionProviders: [ExtensionDecisionProviderDescriptor]? = nil,
        routes: [ExtensionRouteDescriptor]? = nil,
        approvedHash: String? = nil,
        manifestHash: String? = nil,
        hookHealth: ExtensionHookHealth? = nil,
        configSchema: JSONValue? = nil,
        source: String? = nil,
        loaded: Bool? = nil,
        enabled: Bool? = nil,
        approved: Bool? = nil,
        capabilities: [String]? = nil,
        approvedCapabilities: [String]? = nil,
        escalatedCapabilities: [String]? = nil,
        status: String? = nil,
        loadError: String? = nil
    ) {
        self.id = id
        self.name = name
        self.version = version
        self.description = description
        self.views = views
        self.commands = commands
        self.tools = tools
        self.panels = panels
        self.decisionProviders = decisionProviders
        self.routes = routes
        self.approvedHash = approvedHash
        self.manifestHash = manifestHash
        self.hookHealth = hookHealth
        self.configSchema = configSchema
        self.source = source
        self.loaded = loaded
        self.enabled = enabled
        self.approved = approved
        self.capabilities = capabilities
        self.approvedCapabilities = approvedCapabilities
        self.escalatedCapabilities = escalatedCapabilities
        self.status = status
        self.loadError = loadError
    }

    public var isUserExtension: Bool {
        source == "user"
    }

    public var isEnabled: Bool {
        enabled ?? !isUserExtension
    }

    /// Fails closed for user extensions when `approved` metadata is omitted.
    public var isApproved: Bool {
        approved ?? !isUserExtension
    }

    public var hasEscalation: Bool {
        !(escalatedCapabilities ?? []).isEmpty || status == "escalation"
    }

    public var needsApproval: Bool {
        isUserExtension && (!isApproved || hasEscalation || status == "unapproved")
    }

    public var hasTrippedHookBreaker: Bool {
        hookHealth?.tripped == true
    }

    public var isTierCFrontend: Bool {
        (capabilities ?? []).contains("ui:frontend")
    }

    public var preferredFallbackViewId: String? {
        if let panelFallback = panels?.first(where: { !($0.fallbackViewId ?? "").isEmpty })?.fallbackViewId {
            return panelFallback
        }
        return views?.first?.id
    }

    public var displayHashPrefix: String? {
        let candidate = (manifestHash?.isEmpty == false ? manifestHash : approvedHash)
        guard let candidate, !candidate.isEmpty else { return nil }
        let stripped = candidate.hasPrefix("sha256:")
            ? String(candidate.dropFirst("sha256:".count))
            : candidate
        return String(stripped.prefix(12))
    }

    public var settingsFields: [ExtensionConfigField] {
        ExtensionConfigSchemaParser.parseFields(from: configSchema)
    }

    public var statusLabel: String {
        if hasTrippedHookBreaker { return "Breaker tripped" }
        if !isUserExtension { return "Built-in" }
        if let loadError, !loadError.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Error"
        }
        if hasEscalation { return "Escalation" }
        if !isApproved || status == "unapproved" { return "Needs approval" }
        if !isEnabled { return "Disabled" }
        return "Enabled"
    }
}

public struct ExtensionLifecycleResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let id: String
    public let enabled: Bool?
    public let approved: Bool?
    public let loaded: Bool?
    public let unloaded: Bool?
    public let reason: String?
    public let error: String?
    public let approvedCapabilities: [String]?
    public let escalatedCapabilities: [String]?
}

public struct ExtensionSkippedEntry: Codable, Sendable, Equatable {
    public let id: String
    public let reason: String

    public init(id: String, reason: String) {
        self.id = id
        self.reason = reason
    }
}

public struct ExtensionReloadResult: Codable, Sendable, Equatable {
    public let loaded: [String]?
    public let unloaded: [String]?
    public let skipped: [ExtensionSkippedEntry]?
}

// MARK: - Snapshot & Thread Detail

public struct StatusSnapshot: Codable, Sendable, Equatable {
    public let latestSeq: Int
    public let wikiCommit: String
    public let defaultProvider: String
    public let activeMainSegment: SegmentRecord?
    public let activeThreads: [ThreadSummary]
    public let activeTurns: [ActiveTurn]?
    public let usage: [String: OwnerUsageSnapshot]?
    public let pendingApprovalsCount: Int
    public let pendingWikiProposalsCount: Int
}

public struct SnapshotLedger: Codable, Sendable, Equatable {
    public let entries: [LedgerEntry]
    public let latestSeq: Int
}

public struct SnapshotWiki: Codable, Sendable, Equatable {
    public let wikiCommit: String
    public let entries: [WikiTreeEntry]
}

public struct LedgerItemSummary: Codable, Sendable, Equatable, Identifiable {
    public var id: String { key }
    public let key: String
    public let kind: String
    public let sourceHash: String
    public let headline: String
    public let summary: String
    public let bullets: [String]?
    public let recap: String?
    public let source: String
    public let model: String?
    public let updatedAt: String

    private enum CodingKeys: String, CodingKey {
        case key, kind, sourceHash, headline, summary, bullets, recap, source, model, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = try c.decode(String.self, forKey: .key)
        self.kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "thread"
        self.sourceHash = try c.decodeIfPresent(String.self, forKey: .sourceHash) ?? ""
        self.headline = try c.decodeIfPresent(String.self, forKey: .headline) ?? ""
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        if let rawBullets = try c.decodeIfPresent([String].self, forKey: .bullets) {
            let cleaned = rawBullets.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            self.bullets = cleaned.isEmpty ? nil : cleaned
        } else {
            self.bullets = nil
        }
        self.recap = try c.decodeIfPresent(String.self, forKey: .recap)
        self.source = try c.decodeIfPresent(String.self, forKey: .source) ?? "deterministic"
        self.model = try c.decodeIfPresent(String.self, forKey: .model)
        self.updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    public init(
        key: String,
        kind: String,
        sourceHash: String,
        headline: String,
        summary: String,
        bullets: [String]? = nil,
        recap: String? = nil,
        source: String = "deterministic",
        model: String? = nil,
        updatedAt: String = ""
    ) {
        self.key = key
        self.kind = kind
        self.sourceHash = sourceHash
        self.headline = headline
        self.summary = summary
        self.bullets = bullets
        self.recap = recap
        self.source = source
        self.model = model
        self.updatedAt = updatedAt
    }
}

public struct LedgerSummariesResponse: Codable, Sendable, Equatable {
    public let summaries: [String: LedgerItemSummary]

    public init(summaries: [String: LedgerItemSummary]) {
        self.summaries = summaries
    }
}

public struct SnapshotResponse: Codable, Sendable, Equatable {
    public let status: StatusSnapshot
    public let settings: [String: JSONValue]?
    public let ledger: SnapshotLedger
    public let threads: [ThreadSummary]
    public let approvals: [ApprovalItem]?
    public let proposals: [WikiProposalRecord]?
    public let wiki: SnapshotWiki?
    public let queuedMessages: [String: [QueuedMessageItem]]?
    public let statusBoard: StatusBoardResponse?
    public let ledgerTags: [String: LedgerTag]?
    public let ledgerSummaries: [String: LedgerItemSummary]?
    public let usage: [String: OwnerUsageSnapshot]?

    public init(
        status: StatusSnapshot,
        settings: [String: JSONValue]? = nil,
        ledger: SnapshotLedger,
        threads: [ThreadSummary],
        approvals: [ApprovalItem]? = nil,
        proposals: [WikiProposalRecord]? = nil,
        wiki: SnapshotWiki? = nil,
        queuedMessages: [String: [QueuedMessageItem]]? = nil,
        statusBoard: StatusBoardResponse? = nil,
        ledgerTags: [String: LedgerTag]? = nil,
        ledgerSummaries: [String: LedgerItemSummary]? = nil,
        usage: [String: OwnerUsageSnapshot]? = nil
    ) {
        self.status = status
        self.settings = settings
        self.ledger = ledger
        self.threads = threads
        self.approvals = approvals
        self.proposals = proposals
        self.wiki = wiki
        self.queuedMessages = queuedMessages
        self.statusBoard = statusBoard
        self.ledgerTags = ledgerTags
        self.ledgerSummaries = ledgerSummaries
        self.usage = usage
    }
}

public struct HealthResponse: Codable, Sendable, Equatable {
    public let ok: Bool
    public let latestSeq: Int
    public let wikiCommit: String
    public let activeThreads: Int
    public let activeTurns: Int
    public let providers: [String]
}

public struct ThreadEvent: Codable, Sendable, Identifiable, Equatable {
    public var id: String { "\(seq)-\(kind)-\(callId ?? "")" }
    public let seq: Int
    public let ts: String
    public let kind: String
    public let actor: String?
    public let text: String?
    public let callId: String?
    public let tool: String?
    public let ok: Bool?
    public let summary: String?
    public let output: String?
    public let message: String?
    public let inputTokens: Int?
    public let outputTokens: Int?
    public let totalTokens: Int?
    public let attachmentBlobs: [String]?

    public init(
        seq: Int,
        ts: String,
        kind: String,
        actor: String?,
        text: String?,
        callId: String?,
        tool: String?,
        ok: Bool?,
        summary: String?,
        output: String?,
        message: String?,
        inputTokens: Int? = nil,
        outputTokens: Int? = nil,
        totalTokens: Int? = nil,
        attachmentBlobs: [String]? = nil
    ) {
        self.seq = seq
        self.ts = ts
        self.kind = kind
        self.actor = actor
        self.text = text
        self.callId = callId
        self.tool = tool
        self.ok = ok
        self.summary = summary
        self.output = output
        self.message = message
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.totalTokens = totalTokens
        self.attachmentBlobs = attachmentBlobs
    }
}

public struct ThreadWorktreeInfo: Codable, Sendable, Equatable {
    public let path: String
    public let headSha: String?
    public let dirty: Bool
    public let aheadOfBase: Int
    public let diffStat: String
    public let changedFiles: [String]
}

public struct ThreadDetailResponse: Codable, Sendable, Equatable {
    public let threadId: String
    public let thread: ThreadSummary?
    public let events: [ThreadEvent]
    public let totalEvents: Int?
    public let finalMessage: FinalMessage?
    public let worktree: ThreadWorktreeInfo?
    public let subtree: [ThreadSummary]
    public let segments: [SegmentRecord]

    public struct FinalMessage: Codable, Sendable, Equatable {
        public let text: String
        public let truncated: Bool
    }

    private enum CodingKeys: String, CodingKey {
        case threadId, thread, events, totalEvents, finalMessage, worktree, subtree, segments
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.threadId = try c.decode(String.self, forKey: .threadId)
        self.thread = try c.decodeIfPresent(ThreadSummary.self, forKey: .thread)
        self.events = try c.decodeIfPresent([ThreadEvent].self, forKey: .events) ?? []
        self.totalEvents = try c.decodeIfPresent(Int.self, forKey: .totalEvents)
        self.finalMessage = try c.decodeIfPresent(FinalMessage.self, forKey: .finalMessage)
        self.worktree = try c.decodeIfPresent(ThreadWorktreeInfo.self, forKey: .worktree)
        self.subtree = try c.decodeIfPresent([ThreadSummary].self, forKey: .subtree) ?? []
        self.segments = try c.decodeIfPresent([SegmentRecord].self, forKey: .segments) ?? []
    }

    public init(
        threadId: String,
        thread: ThreadSummary?,
        events: [ThreadEvent],
        totalEvents: Int?,
        finalMessage: FinalMessage?,
        worktree: ThreadWorktreeInfo?,
        subtree: [ThreadSummary],
        segments: [SegmentRecord] = []
    ) {
        self.threadId = threadId
        self.thread = thread
        self.events = events
        self.totalEvents = totalEvents
        self.finalMessage = finalMessage
        self.worktree = worktree
        self.subtree = subtree
        self.segments = segments
    }
}

/// Pure, testable execution stats formatter for inline Worker peek and ThreadDetailSheet.
public struct WorkerStatsSummary: Equatable, Sendable {
    public let role: String?
    public let model: String?
    public let provider: String?
    public let duration: String?
    public let durationSeconds: Int?
    public let toolCount: Int
    public let toolCountText: String?
    public let totalTokens: Int?
    public let tokenText: String?
    public let host: String?
    public let line: String

    public static func build(
        thread: ThreadSummary,
        segments: [SegmentRecord] = [],
        events: [ThreadEvent] = [],
        catalogModels: [String: [ModelInfo]] = [:],
        usage: OwnerUsageSnapshot? = nil,
        now: Date = Date()
    ) -> WorkerStatsSummary {
        let roleText: String? = {
            guard !thread.isInteractiveBranch else { return nil }
            let trimmed = thread.role.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            return trimmed.capitalized
        }()

        let activeSegment = selectSegment(from: segments)
        let providerText: String? = {
            guard let raw = activeSegment?.provider.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty
            else { return nil }
            return raw
        }()

        let modelText: String? = {
            guard let rawModel = activeSegment?.model?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawModel.isEmpty
            else { return nil }
            var catalogLabel: String?
            if let providerText,
               let match = catalogModels[providerText]?.first(where: { $0.id == rawModel }) {
                catalogLabel = match.label
            } else {
                for list in catalogModels.values {
                    if let match = list.first(where: { $0.id == rawModel }) {
                        catalogLabel = match.label
                        break
                    }
                }
            }
            let formatted = ModelDisplayName.format(rawModel, catalogLabel: catalogLabel)
            return formatted.isEmpty ? nil : formatted
        }()

        let durationSeconds = wallDurationSeconds(for: thread, now: now)
        let durationText: String? = {
            guard let seconds = durationSeconds else { return nil }
            if !thread.typedStatus.isActive && seconds < 1 {
                return nil
            }
            return formatDuration(seconds: seconds)
        }()

        let toolCount = events.reduce(into: 0) { count, event in
            if event.kind == "tool_call" { count += 1 }
        }
        let toolCountText: String? = {
            guard toolCount > 0 else { return nil }
            return toolCount == 1 ? "1 tool" : "\(toolCount) tools"
        }()

        let eventTokenSum = events.reduce(into: 0) { sum, event in
            if let total = event.totalTokens, total > 0 {
                sum += total
            } else {
                sum += max(0, event.inputTokens ?? 0) + max(0, event.outputTokens ?? 0)
            }
        }
        let fallbackUsageSum: Int = {
            guard eventTokenSum == 0, let usage else { return 0 }
            return max(0, usage.inputTokens) + max(0, usage.outputTokens)
        }()
        let resolvedTokens = eventTokenSum > 0 ? eventTokenSum : fallbackUsageSum
        let totalTokens: Int? = resolvedTokens > 0 ? resolvedTokens : nil
        let tokenText = totalTokens.map { "\(OwnerUsageSnapshot.formatTokens($0)) tok" }

        let hostText: String? = {
            let trimmed = thread.host.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.lowercased() != "local" else { return nil }
            return trimmed
        }()

        let parts: [String?] = [
            roleText,
            modelText,
            providerText,
            durationText,
            toolCountText,
            tokenText,
            hostText,
        ]
        let line = parts.compactMap { $0 }.joined(separator: " · ")

        return WorkerStatsSummary(
            role: roleText,
            model: modelText,
            provider: providerText,
            duration: durationText,
            durationSeconds: durationSeconds,
            toolCount: toolCount,
            toolCountText: toolCountText,
            totalTokens: totalTokens,
            tokenText: tokenText,
            host: hostText,
            line: line
        )
    }

    public static func finishedDurationLabel(for thread: ThreadSummary) -> String? {
        guard !thread.typedStatus.isActive,
              let seconds = wallDurationSeconds(for: thread),
              seconds >= 1
        else { return nil }
        return formatDuration(seconds: seconds)
    }

    public static func wallDurationSeconds(for thread: ThreadSummary, now: Date = Date()) -> Int? {
        guard let start = PitchforkTime.parse(thread.createdAt) else { return nil }
        let end: Date
        if thread.typedStatus.isActive {
            end = now
        } else if let sealed = PitchforkTime.parse(thread.sealedAt) {
            end = sealed
        } else if let updated = PitchforkTime.parse(thread.updatedAt) {
            end = updated
        } else {
            return nil
        }
        return max(0, Int(end.timeIntervalSince(start)))
    }

    public static func formatDuration(seconds: Int) -> String {
        let clamped = max(0, seconds)
        if clamped < 60 { return "\(clamped)s" }
        let minutes = clamped / 60
        let rest = clamped % 60
        if minutes < 60 { return rest > 0 ? "\(minutes)m \(rest)s" : "\(minutes)m" }
        let hours = minutes / 60
        let remMinutes = minutes % 60
        return remMinutes > 0 ? "\(hours)h \(remMinutes)m" : "\(hours)h"
    }

    private static func selectSegment(from segments: [SegmentRecord]) -> SegmentRecord? {
        guard !segments.isEmpty else { return nil }
        if let active = segments.last(where: { $0.status == "active" }) {
            return active
        }
        return segments.max(by: { $0.ordinal < $1.ordinal })
    }
}

public struct LedgerTraceResponse: Codable, Sendable, Equatable {
    public let seq: Int
    public let traceRef: String?
    public let visibility: String?
    public let quiet: Bool?
    public let topicId: String?

    public var isQuietUpdate: Bool {
        visibility == "quiet" || quiet == true
    }
    public let tools: [CompactToolCall]
}

// MARK: - Pages, Designs, Whiteboards & Wiki

public struct PageSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let relPath: String
    public let title: String
    public let kind: String
    public let status: String
    public let pinned: Bool
    public let rev: String
    public let createdAt: String
    public let updatedAt: String
    public let bodyPreview: String
    public let openCommentCount: Int
    public let threadId: String?
    public let rootThreadId: String?
    public let wikiPaths: [String]

    private enum CodingKeys: String, CodingKey {
        case id, relPath, title, kind, status, pinned, rev
        case createdAt, updatedAt, bodyPreview, openCommentCount, threadId, rootThreadId, wikiPaths
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.relPath = try c.decode(String.self, forKey: .relPath)
        self.title = try c.decode(String.self, forKey: .title)
        self.kind = try c.decode(String.self, forKey: .kind)
        self.status = try c.decode(String.self, forKey: .status)
        self.pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        self.rev = try c.decode(String.self, forKey: .rev)
        self.createdAt = try c.decode(String.self, forKey: .createdAt)
        self.updatedAt = try c.decode(String.self, forKey: .updatedAt)
        self.bodyPreview = try c.decodeIfPresent(String.self, forKey: .bodyPreview) ?? ""
        self.openCommentCount = try c.decodeIfPresent(Int.self, forKey: .openCommentCount) ?? 0
        self.threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        self.rootThreadId = try c.decodeIfPresent(String.self, forKey: .rootThreadId)
        self.wikiPaths = try c.decodeIfPresent([String].self, forKey: .wikiPaths) ?? []
    }

    public init(
        id: String,
        relPath: String,
        title: String,
        kind: String,
        status: String,
        pinned: Bool,
        rev: String,
        createdAt: String,
        updatedAt: String,
        bodyPreview: String,
        openCommentCount: Int,
        threadId: String?,
        rootThreadId: String? = nil,
        wikiPaths: [String] = []
    ) {
        self.id = id
        self.relPath = relPath
        self.title = title
        self.kind = kind
        self.status = status
        self.pinned = pinned
        self.rev = rev
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.bodyPreview = bodyPreview
        self.openCommentCount = openCommentCount
        self.threadId = threadId
        self.rootThreadId = rootThreadId
        self.wikiPaths = wikiPaths
    }
}

public struct PageComment: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let pageId: String
    public let body: String
    public let quote: String?
    public let sectionHeading: String?
    public let author: String?
    public let state: String?
    public let status: String?
    public let createdAt: String

    public var effectiveState: String { state ?? status ?? "open" }
}

public struct PageDetail: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let relPath: String
    public let title: String
    public let kind: String
    public let status: String
    public let pinned: Bool
    public let rev: String
    public let createdAt: String
    public let updatedAt: String
    public let body: String
    public let comments: [PageComment]
    public let threadId: String?
    public let rootThreadId: String?

    public init(
        id: String,
        relPath: String,
        title: String,
        kind: String,
        status: String,
        pinned: Bool,
        rev: String,
        createdAt: String,
        updatedAt: String,
        body: String,
        comments: [PageComment],
        threadId: String?,
        rootThreadId: String? = nil
    ) {
        self.id = id
        self.relPath = relPath
        self.title = title
        self.kind = kind
        self.status = status
        self.pinned = pinned
        self.rev = rev
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.body = body
        self.comments = comments
        self.threadId = threadId
        self.rootThreadId = rootThreadId
    }
}

public struct DesignViewport: Codable, Sendable, Equatable {
    public let width: Double
    public let height: Double
    public let preset: String?

    public init(width: Double, height: Double, preset: String? = nil) {
        self.width = width
        self.height = height
        self.preset = preset
    }
}

public struct DesignRound: Codable, Sendable, Identifiable, Equatable {
    public var id: Int { round }
    public let round: Int
    public let title: String
    public let createdAt: String?

    public init(round: Int, title: String, createdAt: String? = nil) {
        self.round = round
        self.title = title
        self.createdAt = createdAt
    }
}

public enum DesignDetailMode: String, CaseIterable, Identifiable, Sendable {
    case board = "Whiteboard"
    case screen = "Screen"
    public var id: String { rawValue }
}

public struct DesignPoint: Codable, Sendable, Equatable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }
}

public struct DesignScreen: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let round: Int
    public let title: String
    public let caption: String?
    public let viewport: DesignViewport
    public let version: Int
    public let htmlRev: String?
    public let position: DesignPoint?
    public let updatedAt: String

    /// Compact pill label for the horizontal Round/Screen switcher (e.g. "R1 · Opus 5.6 Desktop").
    public var compactChipLabel: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "R\(round) · \(id)" }
        let shortTitle: String
        let parts = trimmed.components(separatedBy: " — ")
        if parts.count == 2 {
            let left = parts[0].trimmingCharacters(in: .whitespacesAndNewlines)
            var right = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
            if right.lowercased().hasPrefix("pitchfork ") {
                right = String(right.dropFirst("pitchfork ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            shortTitle = right.isEmpty ? left : "\(left) \(right)"
        } else {
            shortTitle = trimmed
        }
        return "R\(round) · \(shortTitle)"
    }
}

public struct DesignComment: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let designId: String
    public let screenId: String
    public let body: String
    public let pin: Int
    public let state: String
    public let anchor: DesignPoint?
    public let createdAt: String
}

public struct WhiteboardElement: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: String // "shape" | "text" | "arrow" | "draw" | "image"
    public let shape: String? // "rect" | "round" | "ellipse" | "diamond" | "sticky"
    public let x: Double?
    public let y: Double?
    public let w: Double?
    public let h: Double?
    public let x1: Double?
    public let y1: Double?
    public let x2: Double?
    public let y2: Double?
    public let label: String?
    public let text: String?
    public let caption: String?
    public let color: String?
    public let fill: String?
    public let bg: String?
    public let fontSize: Double?
    public let width: Double?
    public let points: [[Double]]?
    public let blobHash: String?

    public init(
        id: String,
        kind: String,
        shape: String? = nil,
        x: Double? = nil,
        y: Double? = nil,
        w: Double? = nil,
        h: Double? = nil,
        x1: Double? = nil,
        y1: Double? = nil,
        x2: Double? = nil,
        y2: Double? = nil,
        label: String? = nil,
        text: String? = nil,
        caption: String? = nil,
        color: String? = nil,
        fill: String? = nil,
        bg: String? = nil,
        fontSize: Double? = nil,
        width: Double? = nil,
        points: [[Double]]? = nil,
        blobHash: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.shape = shape
        self.x = x
        self.y = y
        self.w = w
        self.h = h
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
        self.label = label
        self.text = text
        self.caption = caption
        self.color = color
        self.fill = fill
        self.bg = bg
        self.fontSize = fontSize
        self.width = width
        self.points = points
        self.blobHash = blobHash
    }
}

public struct DesignBoard: Codable, Sendable, Equatable {
    public let version: Int
    public let updatedAt: String
    public let updatedBy: String?
    public var elements: [WhiteboardElement]

    public init(version: Int = 1, updatedAt: String = PitchforkTime.isoString(), updatedBy: String? = nil, elements: [WhiteboardElement]) {
        self.version = version
        self.updatedAt = updatedAt
        self.updatedBy = updatedBy
        self.elements = elements
    }
}

public struct DesignSummary: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let title: String
    public let status: String
    public let rev: String
    public let updatedAt: String
    public let rounds: [DesignRound]?
    public let screens: [DesignScreen]
    public let openCommentCount: Int
    public let draftCommentCount: Int
    public let elementCount: Int?
    public let board: DesignBoard?
    public let threadId: String?
    public let rootThreadId: String?

    public init(
        id: String,
        title: String,
        status: String,
        rev: String,
        updatedAt: String,
        rounds: [DesignRound]? = nil,
        screens: [DesignScreen],
        openCommentCount: Int,
        draftCommentCount: Int,
        elementCount: Int?,
        board: DesignBoard?,
        threadId: String? = nil,
        rootThreadId: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.rev = rev
        self.updatedAt = updatedAt
        self.rounds = rounds
        self.screens = screens
        self.openCommentCount = openCommentCount
        self.draftCommentCount = draftCommentCount
        self.elementCount = elementCount
        self.board = board
        self.threadId = threadId
        self.rootThreadId = rootThreadId
    }
}

public struct DesignDetail: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let title: String
    public let status: String
    public let rev: String
    public let updatedAt: String
    public let rounds: [DesignRound]?
    public let screens: [DesignScreen]
    public var comments: [DesignComment]
    public var board: DesignBoard?
    public let threadId: String?
    public let rootThreadId: String?

    public init(
        id: String,
        title: String,
        status: String,
        rev: String,
        updatedAt: String,
        rounds: [DesignRound]? = nil,
        screens: [DesignScreen],
        comments: [DesignComment],
        board: DesignBoard?,
        threadId: String? = nil,
        rootThreadId: String? = nil
    ) {
        self.id = id
        self.title = title
        self.status = status
        self.rev = rev
        self.updatedAt = updatedAt
        self.rounds = rounds
        self.screens = screens
        self.comments = comments
        self.board = board
        self.threadId = threadId
        self.rootThreadId = rootThreadId
    }

    /// Screens sorted ascending by `round`, preserving original order within each round.
    public var sortedScreens: [DesignScreen] {
        screens.enumerated()
            .sorted { lhs, rhs in
                if lhs.element.round != rhs.element.round {
                    return lhs.element.round < rhs.element.round
                }
                return lhs.offset < rhs.offset
            }
            .map(\.element)
    }

    /// Resolves the round title for a given round number, if provided by the daemon.
    public func roundTitle(for round: Int) -> String? {
        rounds?.first(where: { $0.round == round })?.title
    }

    /// Chooses `.screen` whenever an explicit screen was requested OR screens exist and the whiteboard is empty.
    public func defaultMode(initialScreenId: String?) -> DesignDetailMode {
        if let initialScreenId, !initialScreenId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return .screen
        }
        let hasElements = !(board?.elements.isEmpty ?? true)
        if !screens.isEmpty && !hasElements {
            return .screen
        }
        return .board
    }

    /// Picks the requested screen when present, or falls back to the first round-sorted screen.
    public func defaultScreenId(initialScreenId: String?) -> String? {
        if let requested = initialScreenId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !requested.isEmpty,
           screens.contains(where: { $0.id == requested }) {
            return requested
        }
        return sortedScreens.first?.id
    }
}

public struct WikiTreeEntry: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { path }
    public let path: String
    public let title: String
    public let summary: String
    public let approvalPolicy: String
    public let involvement: String
    public let hasVerification: Bool
    public let usage: WikiUsageStats?

    private enum CodingKeys: String, CodingKey {
        case path, title, summary, approvalPolicy, involvement, hasVerification, usage
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = try c.decode(String.self, forKey: .path)
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? ""
        self.approvalPolicy = try c.decodeIfPresent(String.self, forKey: .approvalPolicy) ?? ""
        self.involvement = try c.decodeIfPresent(String.self, forKey: .involvement) ?? "hands-off"
        self.hasVerification = try c.decodeIfPresent(Bool.self, forKey: .hasVerification) ?? false
        self.usage = try c.decodeIfPresent(WikiUsageStats.self, forKey: .usage)
    }

    public init(
        path: String,
        title: String,
        summary: String,
        approvalPolicy: String = "",
        involvement: String = "hands-off",
        hasVerification: Bool = false,
        usage: WikiUsageStats? = nil
    ) {
        self.path = path
        self.title = title
        self.summary = summary
        self.approvalPolicy = approvalPolicy
        self.involvement = involvement
        self.hasVerification = hasVerification
        self.usage = usage
    }

    /// Returns a matching entry from the cached Wiki tree, or synthesizes a minimal entry
    /// so tapping a referenced path always opens `WikiReaderView` cleanly.
    public static func resolve(path: String, in entries: [WikiTreeEntry]) -> WikiTreeEntry {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = trimmed.hasPrefix("/") ? trimmed : "/\(trimmed)"
        if let existing = entries.first(where: { $0.path == normalized }) {
            return existing
        }
        let title = WikiDisplayHelpers.displayName(for: normalized)
        return WikiTreeEntry(
            path: normalized,
            title: title.isEmpty ? normalized : title,
            summary: "",
            involvement: "hands-off"
        )
    }
}

public struct WikiNode: Codable, Sendable, Equatable {
    public let path: String
    public let raw: String
    public let body: String?
    public let title: String?
    public let summary: String?
    public let involvement: String?

    private enum CodingKeys: String, CodingKey {
        case path, raw, body, title, summary, involvement, frontmatter
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.path = try c.decode(String.self, forKey: .path)
        self.raw = try c.decodeIfPresent(String.self, forKey: .raw) ?? ""
        self.body = try c.decodeIfPresent(String.self, forKey: .body)
        let fm = try c.decodeIfPresent([String: JSONValue].self, forKey: .frontmatter)
        self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? fm?["title"]?.stringValue
        self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? fm?["summary"]?.stringValue
        self.involvement = try c.decodeIfPresent(String.self, forKey: .involvement) ?? fm?["involvement"]?.stringValue
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encode(raw, forKey: .raw)
        try c.encodeIfPresent(body, forKey: .body)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(involvement, forKey: .involvement)
    }

    public init(path: String, raw: String, body: String? = nil, title: String? = nil, summary: String? = nil, involvement: String? = nil) {
        self.path = path
        self.raw = raw
        self.body = body
        self.title = title
        self.summary = summary
        self.involvement = involvement
    }
}

// MARK: - Timeline Items, Activity Drawer & Topic Zoom Pairing

public struct ActivityGroupEntry: Identifiable, Sendable, Equatable {
    public enum Kind: String, Sendable, Equatable {
        case worker
        case wikiCommit = "wiki"
        case monologueWake = "wake"
        case monologueJob = "job"
        case monologueWiki = "monologue_wiki"
    }

    public var id: String { key }
    public let key: String
    public let seq: Int
    public let kind: Kind
    public let title: String
    public var detail: String
    public var at: String
    public var timeLabel: String
    public let threadId: String?
    public let threadGoal: String?
    public let wikiPath: String?
    public let wikiPaths: [String]
    public let topicId: String?
    public let topicTitle: String?
    public var workerEventKind: TimelineItem.Kind?
    public var active: Bool
    /// All ledger `seq` values folded into this entry (e.g., fork + land/discard).
    public var memberSeqs: [Int]

    public var isMonologue: Bool {
        switch kind {
        case .monologueWake, .monologueJob, .monologueWiki:
            return true
        case .worker, .wikiCommit:
            return false
        }
    }

    public var isWiki: Bool {
        kind == .wikiCommit
    }

    public init(
        key: String,
        seq: Int = 0,
        kind: Kind,
        title: String,
        detail: String = "",
        at: String = "",
        timeLabel: String = "",
        threadId: String? = nil,
        threadGoal: String? = nil,
        wikiPath: String? = nil,
        wikiPaths: [String] = [],
        topicId: String? = nil,
        topicTitle: String? = nil,
        workerEventKind: TimelineItem.Kind? = nil,
        active: Bool = false,
        memberSeqs: [Int] = []
    ) {
        self.key = key
        self.seq = seq
        self.kind = kind
        self.title = title
        self.detail = detail
        self.at = at
        self.timeLabel = timeLabel
        self.threadId = threadId
        self.threadGoal = threadGoal
        self.wikiPath = wikiPath
        self.wikiPaths = wikiPaths
        self.topicId = topicId
        self.topicTitle = topicTitle
        self.workerEventKind = workerEventKind
        self.active = active
        self.memberSeqs = memberSeqs.isEmpty ? (seq > 0 ? [seq] : []) : memberSeqs
    }

    /// Projects a `.worker` entry back into a `TimelineItem` so peek & strip state share one code path.
    public func asWorkerTimelineItem() -> TimelineItem {
        TimelineItem(
            key: key,
            seq: seq,
            entryId: key,
            kind: workerEventKind ?? .threadFork,
            text: detail,
            at: at,
            timeLabel: timeLabel,
            provider: nil,
            model: nil,
            toolCalls: [],
            traceRef: nil,
            attachmentBlobs: [],
            threadId: threadId,
            threadTitle: title,
            threadGoal: threadGoal,
            approvalId: nil,
            approvalStatus: nil,
            wikiPaths: [],
            replyToEntryId: nil,
            replyToSeq: nil,
            replyPreview: nil,
            topicId: topicId,
            topicTitle: topicTitle,
            showTopicPill: false,
            tag: nil
        )
    }
}

public struct ActivityGroupSummary: Sendable, Equatable {
    public enum Tone: Sendable, Equatable {
        case neutral
        case running
        case attention
        case critical
    }

    public let label: String
    public let tone: Tone
    public let hasLiveRunning: Bool
    public let workerCount: Int
    public let wikiCount: Int
    public let monologueRunCount: Int
    public let monologueUpdateCount: Int
    public let activeCount: Int
    public let readyCount: Int
    public let needsYouCount: Int
    public let failedCount: Int
    public let singleWorkerVerb: String?
    public let singleWorkerTitle: String?

    public static func liveWorkerStatus(
        for entry: ActivityGroupEntry,
        threadsById: [String: ThreadSummary]
    ) -> ThreadStatus? {
        // Settled ledger events always win over a potentially stale threadsById snapshot.
        switch entry.workerEventKind {
        case .threadLand: return .landed
        case .threadDiscard: return .discarded
        default: break
        }
        if let tid = entry.threadId, let thr = threadsById[tid] {
            return thr.typedStatus
        }
        switch entry.workerEventKind {
        case .threadFork: return entry.active ? .active : nil
        default: return nil
        }
    }

    public static func isEntryLiveRunning(
        _ entry: ActivityGroupEntry,
        threadsById: [String: ThreadSummary]
    ) -> Bool {
        if entry.workerEventKind == .threadLand || entry.workerEventKind == .threadDiscard {
            return false
        }
        if let tid = entry.threadId, let thr = threadsById[tid] {
            if thr.sealedAt != nil { return false }
            return thr.status == "active" || thr.status == "waiting_children"
        }
        return entry.active
    }

    public static func build(
        entries: [ActivityGroupEntry],
        threadsById: [String: ThreadSummary]
    ) -> ActivityGroupSummary {
        var workerCount = 0
        var wikiCount = 0
        var monoRunCount = 0
        var monoUpdateCount = 0
        var activeCount = 0
        var readyCount = 0
        var needsYouCount = 0
        var failedCount = 0
        var monoRunning = false

        var firstWorker: ActivityGroupEntry?
        var firstWiki: ActivityGroupEntry?

        for entry in entries {
            switch entry.kind {
            case .worker:
                workerCount += 1
                if firstWorker == nil { firstWorker = entry }
                let status = liveWorkerStatus(for: entry, threadsById: threadsById)
                let running = isEntryLiveRunning(entry, threadsById: threadsById)
                if running { activeCount += 1 }
                switch status {
                case .waitingApproval, .waitingHuman: needsYouCount += 1
                case .readyToLand: readyCount += 1
                case .failed, .interrupted: failedCount += 1
                default: break
                }
            case .wikiCommit:
                wikiCount += 1
                if firstWiki == nil { firstWiki = entry }
            case .monologueWake:
                monoRunCount += 1
                if isEntryLiveRunning(entry, threadsById: threadsById) { monoRunning = true }
            case .monologueJob:
                monoUpdateCount += 1
                if isEntryLiveRunning(entry, threadsById: threadsById) { monoRunning = true }
            case .monologueWiki:
                monoUpdateCount += 1
            }
        }

        let hasLiveRunning = activeCount > 0 || monoRunning
        let tone: Tone = {
            if needsYouCount > 0 || failedCount > 0 { return .critical }
            if readyCount > 0 { return .attention }
            if hasLiveRunning { return .running }
            return .neutral
        }()

        // Crisp single-worker shortcut (e.g. "Landed · Contrast sweep" rather than "1 worker").
        if entries.count == 1, let worker = firstWorker {
            let status = liveWorkerStatus(for: worker, threadsById: threadsById)
            let verb: String = {
                switch worker.workerEventKind {
                case .threadLand: return "Landed"
                case .threadDiscard: return "Discarded"
                default:
                    switch status {
                    case .waitingApproval, .waitingHuman: return "Needs you"
                    case .readyToLand: return "Ready"
                    case .failed, .interrupted: return "Failed"
                    case .landed: return "Landed"
                    case .discarded: return "Discarded"
                    case .waitingChildren: return "Waiting"
                    case .active: return "Running"
                    case nil: return "Started"
                    }
                }
            }()
            let cleanedTitle = worker.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = cleanedTitle.isEmpty ? "Worker" : cleanedTitle
            return ActivityGroupSummary(
                label: "\(verb) \(title)",
                tone: tone,
                hasLiveRunning: hasLiveRunning,
                workerCount: 1,
                wikiCount: 0,
                monologueRunCount: 0,
                monologueUpdateCount: 0,
                activeCount: activeCount,
                readyCount: readyCount,
                needsYouCount: needsYouCount,
                failedCount: failedCount,
                singleWorkerVerb: verb,
                singleWorkerTitle: title
            )
        }

        // Crisp single-wiki shortcut (never raw .md paths).
        if entries.count == 1, let wiki = firstWiki {
            let label = wiki.title.trimmingCharacters(in: .whitespacesAndNewlines)
            return ActivityGroupSummary(
                label: label.isEmpty ? "Wiki updated" : label,
                tone: .neutral,
                hasLiveRunning: false,
                workerCount: 0,
                wikiCount: 1,
                monologueRunCount: 0,
                monologueUpdateCount: 0,
                activeCount: 0,
                readyCount: 0,
                needsYouCount: 0,
                failedCount: 0,
                singleWorkerVerb: nil,
                singleWorkerTitle: nil
            )
        }

        let hasMono = monoRunCount > 0 || monoUpdateCount > 0
        var parts: [String] = []
        if workerCount > 0 {
            if workerCount == 1 && needsYouCount == 1 {
                parts.append("1 needs you")
            } else if workerCount == 1 && failedCount == 1 {
                parts.append("1 failed")
            } else if workerCount == 1 && activeCount == 1 {
                parts.append("1 worker running")
            } else if workerCount == 1 && readyCount == 1 {
                parts.append("1 worker ready")
            } else {
                parts.append("\(workerCount) \(workerCount == 1 ? "worker" : "workers")")
                if needsYouCount > 0 {
                    parts.append("\(needsYouCount) \(needsYouCount == 1 ? "needs you" : "need you")")
                } else if failedCount > 0 {
                    parts.append("\(failedCount) failed")
                } else if activeCount > 0 {
                    parts.append("\(activeCount) running")
                } else if readyCount > 0 {
                    parts.append("\(readyCount) ready")
                }
            }
        }
        if wikiCount > 0 {
            parts.append("\(wikiCount) \(wikiCount == 1 ? "wiki update" : "wiki updates")")
        }
        if hasMono {
            if workerCount > 0 || wikiCount > 0 {
                parts.append(monoRunning ? "Monologue running" : "Monologue")
            } else if monoRunning {
                parts.append("Monologue running")
            } else {
                var monoParts: [String] = ["Monologue"]
                if monoRunCount > 1 || (monoRunCount == 1 && monoUpdateCount > 0) {
                    monoParts.append("\(monoRunCount) \(monoRunCount == 1 ? "run" : "runs")")
                }
                if monoUpdateCount > 0 {
                    monoParts.append("\(monoUpdateCount) \(monoUpdateCount == 1 ? "update" : "updates")")
                }
                parts.append(monoParts.joined(separator: " · "))
            }
        }

        let label = parts.isEmpty ? "Activity" : parts.joined(separator: " · ")
        return ActivityGroupSummary(
            label: label,
            tone: tone,
            hasLiveRunning: hasLiveRunning,
            workerCount: workerCount,
            wikiCount: wikiCount,
            monologueRunCount: monoRunCount,
            monologueUpdateCount: monoUpdateCount,
            activeCount: activeCount,
            readyCount: readyCount,
            needsYouCount: needsYouCount,
            failedCount: failedCount,
            singleWorkerVerb: nil,
            singleWorkerTitle: nil
        )
    }
}

public enum ActivityDrawerVisibility {
    /// Grace window after a streamed operational event arrives or finishes before auto-collapsing.
    public static let defaultGraceDuration: TimeInterval = 8.0
    /// Maximum rows shown in an auto-expanded live preview before offering "Show N earlier".
    public static let defaultLivePreviewLimit = 4

    public static func shouldShowExpanded(
        isTrailingGroup: Bool,
        hasLiveRunningItem: Bool,
        lastStreamEventDate: Date?,
        now: Date,
        graceDuration: TimeInterval = defaultGraceDuration,
        userOverride: Bool?,
        transientJumpExpanded: Bool = false
    ) -> Bool {
        if let userOverride {
            return userOverride
        }
        if transientJumpExpanded {
            return true
        }
        guard isTrailingGroup else {
            return false
        }
        if hasLiveRunningItem {
            return true
        }
        if let lastStreamEventDate {
            let elapsed = now.timeIntervalSince(lastStreamEventDate)
            if elapsed >= 0 && elapsed < graceDuration {
                return true
            }
        }
        return false
    }

    public static func manualToggleState(
        currentlyExpanded: Bool
    ) -> (userOverride: Bool, transientJumpExpanded: Bool) {
        (userOverride: !currentlyExpanded, transientJumpExpanded: false)
    }

    public static func externalJumpState() -> (userOverride: Bool?, transientJumpExpanded: Bool) {
        (userOverride: nil, transientJumpExpanded: true)
    }

    public static func applyGraceExpiry(
        transientJumpExpanded: inout Bool,
        graceReferenceNow: inout Date,
        at now: Date
    ) {
        transientJumpExpanded = false
        graceReferenceNow = now
    }

    public static func remainingGraceSeconds(
        lastStreamEventDate: Date?,
        now: Date,
        graceDuration: TimeInterval = defaultGraceDuration
    ) -> TimeInterval {
        guard let lastStreamEventDate else { return 0 }
        let elapsed = now.timeIntervalSince(lastStreamEventDate)
        guard elapsed >= 0 else { return 0 }
        return max(0, graceDuration - elapsed)
    }

    public static func sliceForDisplay(
        entries: [ActivityGroupEntry],
        userExpanded: Bool,
        showAllPreview: Bool,
        previewLimit: Int = defaultLivePreviewLimit
    ) -> (visible: [ActivityGroupEntry], hiddenCount: Int) {
        if userExpanded || showAllPreview || entries.count <= previewLimit {
            return (entries, 0)
        }
        let hidden = entries.count - previewLimit
        return (Array(entries.suffix(previewLimit)), hidden)
    }

    public enum ReappearAction: Sendable, Equatable {
        case none
        case collapseNow(referenceNow: Date)
        case resumeGrace(remaining: TimeInterval, referenceNow: Date)
        case startGrace(eventDate: Date, remaining: TimeInterval, referenceNow: Date)
    }

    /// Reconciles grace-window state when an `ActivityGroupRowView` reappears after
    /// disappearing mid-grace or first appears for a recently finished trailing event.
    public static func reappearAction(
        isTrailingGroup: Bool,
        hasLiveRunningItem: Bool,
        userOverride: Bool?,
        lastStreamEventDate: Date?,
        itemEventDate: Date?,
        now: Date,
        graceDuration: TimeInterval = defaultGraceDuration
    ) -> ReappearAction {
        guard isTrailingGroup, userOverride == nil, !hasLiveRunningItem else {
            return .none
        }
        if let lastStreamEventDate {
            let remaining = remainingGraceSeconds(
                lastStreamEventDate: lastStreamEventDate,
                now: now,
                graceDuration: graceDuration
            )
            if remaining > 0 {
                return .resumeGrace(remaining: remaining, referenceNow: now)
            }
            return .collapseNow(referenceNow: now)
        }
        if let itemEventDate {
            let elapsed = now.timeIntervalSince(itemEventDate)
            if elapsed >= 0 && elapsed < graceDuration {
                return .startGrace(
                    eventDate: itemEventDate,
                    remaining: graceDuration - elapsed,
                    referenceNow: now
                )
            }
        }
        return .none
    }
}

public enum SilentOutputFilter {
    public static let maxLength = 512
    private static let directiveToken: [UInt8] = Array("::silent".utf8)
    private static let openTag: [UInt8] = Array("<silent".utf8)
    private static let closeTag: [UInt8] = Array("</silent>".utf8)
    private static let openTagFull: [UInt8] = Array("<silent>".utf8)

    // Exact ECMAScript \s (WhiteSpace + LineTerminator). Notably excludes U+0085 (NEL).
    @inline(__always)
    private static func isJsWhitespaceScalar(_ s: Unicode.Scalar) -> Bool {
        switch s.value {
        case 0x0009, 0x000A, 0x000B, 0x000C, 0x000D, 0x0020,
             0x00A0, 0x1680, 0x2000...0x200A,
             0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
            return true
        default:
            return false
        }
    }

    @inline(__always)
    private static func asciiLower(_ b: UInt8) -> UInt8 {
        (b >= 0x41 && b <= 0x5A) ? (b + 0x20) : b
    }

    @inline(__always)
    private static func isAsciiWordSlashColon(_ b: UInt8) -> Bool {
        (b >= 0x41 && b <= 0x5A)
            || (b >= 0x61 && b <= 0x7A)
            || (b >= 0x30 && b <= 0x39)
            || b == 0x5F // _
            || b == 0x3A // :
            || b == 0x2F // /
    }

    @inline(__always)
    private static func startsWithAsciiCI(_ bytes: [UInt8], at start: Int, pattern: [UInt8]) -> Bool {
        guard start + pattern.count <= bytes.count else { return false }
        for i in 0..<pattern.count {
            if asciiLower(bytes[start + i]) != pattern[i] { return false }
        }
        return true
    }

    private static func containsAsciiCI(_ bytes: [UInt8], from start: Int, to end: Int, pattern: [UInt8]) -> Bool {
        let pLen = pattern.count
        guard pLen > 0, end - start >= pLen else { return false }
        let limit = end - pLen
        var i = start
        while i <= limit {
            if asciiLower(bytes[i]) == pattern[0] {
                var ok = true
                var j = 1
                while j < pLen {
                    if asciiLower(bytes[i + j]) != pattern[j] {
                        ok = false
                        break
                    }
                    j += 1
                }
                if ok { return true }
            }
            i += 1
        }
        return false
    }

    private static func indexOfAsciiCI(_ bytes: [UInt8], from start: Int, to end: Int, pattern: [UInt8]) -> Int? {
        let pLen = pattern.count
        guard pLen > 0, end - start >= pLen else { return nil }
        let limit = end - pLen
        var i = start
        while i <= limit {
            if asciiLower(bytes[i]) == pattern[0] {
                var ok = true
                var j = 1
                while j < pLen {
                    if asciiLower(bytes[i + j]) != pattern[j] {
                        ok = false
                        break
                    }
                    j += 1
                }
                if ok { return i }
            }
            i += 1
        }
        return nil
    }

    /// Decodes the Unicode scalar at `index` in `bytes`, returning `(scalar, nextIndex)`.
    /// Falls back to a single-byte replacement scalar on invalid UTF-8.
    @inline(__always)
    private static func decodeScalar(_ bytes: [UInt8], at index: Int) -> (Unicode.Scalar, Int) {
        let b0 = bytes[index]
        if b0 < 0x80 {
            return (Unicode.Scalar(b0), index + 1)
        }
        if b0 & 0xE0 == 0xC0, index + 1 < bytes.count {
            let b1 = bytes[index + 1]
            if b1 & 0xC0 == 0x80 {
                let code = ((UInt32(b0 & 0x1F)) << 6) | UInt32(b1 & 0x3F)
                if code >= 0x80, let s = Unicode.Scalar(code) { return (s, index + 2) }
            }
        } else if b0 & 0xF0 == 0xE0, index + 2 < bytes.count {
            let b1 = bytes[index + 1]
            let b2 = bytes[index + 2]
            if b1 & 0xC0 == 0x80, b2 & 0xC0 == 0x80 {
                let code = ((UInt32(b0 & 0x0F)) << 12) | (UInt32(b1 & 0x3F) << 6) | UInt32(b2 & 0x3F)
                if code >= 0x800, let s = Unicode.Scalar(code) { return (s, index + 3) }
            }
        } else if b0 & 0xF8 == 0xF0, index + 3 < bytes.count {
            let b1 = bytes[index + 1]
            let b2 = bytes[index + 2]
            let b3 = bytes[index + 3]
            if b1 & 0xC0 == 0x80, b2 & 0xC0 == 0x80, b3 & 0xC0 == 0x80 {
                let code = ((UInt32(b0 & 0x07)) << 18) | (UInt32(b1 & 0x3F) << 12) | (UInt32(b2 & 0x3F) << 6) | UInt32(b3 & 0x3F)
                if code >= 0x10000, let s = Unicode.Scalar(code) { return (s, index + 4) }
            }
        }
        return (Unicode.Scalar(0xFFFD)!, index + 1)
    }

    @inline(__always)
    private static func jsWhitespaceLength(_ bytes: [UInt8], at index: Int) -> Int {
        guard index < bytes.count else { return 0 }
        let (scalar, next) = decodeScalar(bytes, at: index)
        return isJsWhitespaceScalar(scalar) ? (next - index) : 0
    }

    private static func trimJsWhitespaceBounds(_ bytes: [UInt8], from start: Int, to end: Int) -> (Int, Int) {
        var s = start
        while s < end {
            let (scalar, next) = decodeScalar(bytes, at: s)
            if next <= end, isJsWhitespaceScalar(scalar) {
                s = next
            } else {
                break
            }
        }
        var e = end
        while e > s {
            var charStart = e - 1
            while charStart > s && (bytes[charStart] & 0xC0) == 0x80 {
                charStart -= 1
            }
            let (scalar, next) = decodeScalar(bytes, at: charStart)
            if next == e, isJsWhitespaceScalar(scalar) {
                e = charStart
            } else {
                break
            }
        }
        return (s, e)
    }

    private static func isAllJsWhitespace(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
        var i = start
        while i < end {
            let (scalar, next) = decodeScalar(bytes, at: i)
            if next > end || !isJsWhitespaceScalar(scalar) { return false }
            i = next
        }
        return true
    }

    /// Matches JS `/^reason\s*=\s*"((?:\\.|[^"\\])*)"$/i` on the trimmed slice `[start, end)`.
    private static func parseSilentDirectiveReasonOk(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
        let (s, e) = trimJsWhitespaceBounds(bytes, from: start, to: end)
        if s == e { return true }
        let reasonPat: [UInt8] = Array("reason".utf8)
        guard s + reasonPat.count <= e, startsWithAsciiCI(bytes, at: s, pattern: reasonPat) else {
            return false
        }
        var i = s + reasonPat.count
        while i < e {
            let (scalar, next) = decodeScalar(bytes, at: i)
            if next <= e, isJsWhitespaceScalar(scalar) {
                i = next
            } else {
                break
            }
        }
        guard i < e, bytes[i] == 0x3D /* = */ else { return false }
        i += 1
        while i < e {
            let (scalar, next) = decodeScalar(bytes, at: i)
            if next <= e, isJsWhitespaceScalar(scalar) {
                i = next
            } else {
                break
            }
        }
        guard i < e, bytes[i] == 0x22 /* " */ else { return false }
        i += 1
        while i < e {
            let b = bytes[i]
            if b == 0x5C /* \ */ {
                i += 1
                guard i < e else { return false }
                let (esc, next) = decodeScalar(bytes, at: i)
                // Match JS regex `.` which excludes LF, CR, LS, PS.
                if esc.value == 0x0A || esc.value == 0x0D || esc.value == 0x2028 || esc.value == 0x2029 {
                    return false
                }
                i = next
            } else if b == 0x22 /* " */ {
                return i + 1 == e
            } else {
                let (_, next) = decodeScalar(bytes, at: i)
                i = next
            }
        }
        return false
    }

    private static func utf16Length(_ bytes: [UInt8], from start: Int, to end: Int) -> Int {
        var count = 0
        var i = start
        while i < end {
            let (scalar, next) = decodeScalar(bytes, at: i)
            count += scalar.utf16.count
            i = next
        }
        return count
    }

    /// Returns true when an assistant message is strictly `::silent`, `::silent{reason="..."}`,
    /// or legacy `<silent/>`, `<silent />`, `<silent>...</silent>` (case-insensitive, bounded by
    /// `maxLength` on raw UTF-16 length, trimming JS whitespace including `\u{FEFF}` BOM,
    /// allowing escaped quotes inside `reason`, and rejecting nested `<silent`/`</silent`).
    public static func isStrictlySilent(_ text: String) -> Bool {
        guard text.utf16.count <= maxLength else { return false }
        let bytes = Array(text.utf8)
        let (s, e) = trimJsWhitespaceBounds(bytes, from: 0, to: bytes.count)
        guard s < e else { return false }
        let first = bytes[s]
        if first == 0x3A /* : */ {
            if e - s == directiveToken.count, startsWithAsciiCI(bytes, at: s, pattern: directiveToken) {
                return true
            }
            if e - s >= directiveToken.count + 2,
               startsWithAsciiCI(bytes, at: s, pattern: directiveToken),
               bytes[s + directiveToken.count] == 0x7B /* { */,
               bytes[e - 1] == 0x7D /* } */ {
                return parseSilentDirectiveReasonOk(bytes, from: s + directiveToken.count + 1, to: e - 1)
            }
            return false
        }
        if first == 0x3C /* < */ {
            if e - s >= openTag.count + 2,
               startsWithAsciiCI(bytes, at: s, pattern: openTag),
               bytes[e - 2] == 0x2F /* / */,
               bytes[e - 1] == 0x3E /* > */ {
                if isAllJsWhitespace(bytes, from: s + openTag.count, to: e - 2) {
                    return true
                }
            }
            guard e - s >= openTagFull.count + closeTag.count,
                  startsWithAsciiCI(bytes, at: s, pattern: openTagFull),
                  startsWithAsciiCI(bytes, at: e - closeTag.count, pattern: closeTag)
            else {
                return false
            }
            let bodyStart = s + openTagFull.count
            let bodyEnd = e - closeTag.count
            return !containsAsciiCI(bytes, from: bodyStart, to: bodyEnd, pattern: openTag)
                && !containsAsciiCI(bytes, from: bodyStart, to: bodyEnd, pattern: Array("</silent".utf8))
        }
        return false
    }

    private static func mayContainSilentDirective(_ bytes: [UInt8]) -> Bool {
        let len = bytes.count
        var hasColonPair = false
        var hasLt = false
        var i = 0
        while i < len {
            let b = bytes[i]
            if b == 0x3C /* < */ {
                hasLt = true
                if hasColonPair { break }
            } else if b == 0x3A /* : */, i + 1 < len, bytes[i + 1] == 0x3A {
                hasColonPair = true
                if hasLt { break }
            }
            i += 1
        }
        if !hasColonPair && !hasLt { return false }
        return (hasColonPair && containsAsciiCI(bytes, from: 0, to: len, pattern: directiveToken))
            || (hasLt && containsAsciiCI(bytes, from: 0, to: len, pattern: openTag))
    }

    private static func hasIndentedCodePrefix(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
        var cols = 0
        var i = start
        while i < end {
            let b = bytes[i]
            if b == 0x20 /* space */ {
                cols += 1
            } else if b == 0x09 /* tab */ {
                cols = (cols / 4) * 4 + 4
            } else {
                break
            }
            if cols >= 4 { return true }
            i += 1
        }
        return false
    }

    private static func hasIndentedFirstNonBlankLine(_ bytes: [UInt8]) -> Bool {
        var lineStart = 0
        let len = bytes.count
        while lineStart < len {
            var pos = lineStart
            while pos < len && (bytes[pos] == 0x20 || bytes[pos] == 0x09 || bytes[pos] == 0x0D) {
                pos += 1
            }
            if pos >= len { return false }
            if bytes[pos] == 0x0A {
                lineStart = pos + 1
                continue
            }
            return hasIndentedCodePrefix(bytes, from: lineStart, to: pos)
        }
        return false
    }

    private static func parseFenceOpen(_ bytes: [UInt8], from start: Int, to end: Int) -> (UInt8, Int)? {
        var i = start
        var indent = 0
        while i < end && indent < 3 && (bytes[i] == 0x20 || bytes[i] == 0x09) {
            indent += 1
            i += 1
        }
        guard i < end else { return nil }
        let ch = bytes[i]
        guard ch == 0x60 /* ` */ || ch == 0x7E /* ~ */ else { return nil }
        var count = 0
        while i < end && bytes[i] == ch {
            count += 1
            i += 1
        }
        guard count >= 3 else { return nil }
        if ch == 0x60 {
            var j = i
            while j < end {
                if bytes[j] == 0x60 { return nil }
                j += 1
            }
        }
        return (ch, count)
    }

    private static func isFenceCloser(_ bytes: [UInt8], from start: Int, to end: Int, fenceChar: UInt8, fenceLen: Int) -> Bool {
        var i = start
        var indent = 0
        while i < end && indent < 3 && (bytes[i] == 0x20 || bytes[i] == 0x09) {
            indent += 1
            i += 1
        }
        var count = 0
        while i < end && bytes[i] == fenceChar {
            count += 1
            i += 1
        }
        guard count >= fenceLen else { return false }
        while i < end {
            if bytes[i] != 0x20 && bytes[i] != 0x09 { return false }
            i += 1
        }
        return true
    }

    private static func advanceBacktickSpanOnLine(_ bytes: [UInt8], from start: Int, to end: Int, openTickLen: Int) -> Int {
        var active = openTickLen
        var i = start
        while i < end {
            if bytes[i] != 0x60 {
                i += 1
                continue
            }
            var count = 0
            while i + count < end && bytes[i + count] == 0x60 {
                count += 1
            }
            if active == 0 {
                active = count
            } else if count == active {
                active = 0
            }
            i += count
        }
        return active
    }

    /// Matches one complete, bounded silent marker (`::silent`, `::silent{reason="..."}`,
    /// `<silent/>`, `<silent />`, or `<silent>note</silent>`) starting at `start` within `bytes[..<end]`.
    private static func matchSilentMarkerAt(_ bytes: [UInt8], at start: Int, limit end: Int) -> Int? {
        if start > 0, isAsciiWordSlashColon(bytes[start - 1]) { return nil }
        guard start < end else { return nil }

        if startsWithAsciiCI(bytes, at: start, pattern: directiveToken), start + directiveToken.count <= end {
            let after = start + directiveToken.count
            if after == end {
                return after
            }
            if bytes[after] == 0x7B /* { */ {
                var depth = 0
                var inQuotes = false
                var escaped = false
                var i = after
                var utf16Count = directiveToken.count
                while i < end {
                    if utf16Count >= maxLength { return nil }
                    let (scalar, next) = decodeScalar(bytes, at: i)
                    let b = bytes[i]
                    if inQuotes {
                        if escaped {
                            escaped = false
                        } else if b == 0x5C /* \ */ {
                            escaped = true
                        } else if b == 0x22 /* " */ {
                            inQuotes = false
                        }
                    } else if b == 0x22 /* " */ {
                        inQuotes = true
                    } else if b == 0x7B /* { */ {
                        depth += 1
                    } else if b == 0x7D /* } */ {
                        depth -= 1
                        if depth == 0 {
                            return parseSilentDirectiveReasonOk(bytes, from: after + 1, to: i) ? (i + 1) : nil
                        }
                    }
                    utf16Count += scalar.utf16.count
                    i = next
                }
                return nil
            }
            return jsWhitespaceLength(bytes, at: after) > 0 ? after : nil
        }

        if startsWithAsciiCI(bytes, at: start, pattern: openTag), start + openTag.count <= end {
            let after = start + openTag.count
            var scan = after
            var utf16Count = openTag.count
            while scan < end {
                if utf16Count > maxLength { return nil }
                let (scalar, next) = decodeScalar(bytes, at: scan)
                if next <= end, isJsWhitespaceScalar(scalar) {
                    utf16Count += scalar.utf16.count
                    scan = next
                } else {
                    break
                }
            }
            if scan + 1 < end, bytes[scan] == 0x2F /* / */, bytes[scan + 1] == 0x3E /* > */ {
                return utf16Count + 2 <= maxLength ? (scan + 2) : nil
            }
            if after < end, bytes[after] == 0x3E /* > */ {
                let bodyStart = after + 1
                // Bound search window in UTF-16 units so pathological unclosed `<silent>` stays O(1).
                var maxByteEnd = bodyStart
                var scanUnits = openTag.count + 1
                while maxByteEnd < end && scanUnits <= maxLength {
                    let (scalar, next) = decodeScalar(bytes, at: maxByteEnd)
                    scanUnits += scalar.utf16.count
                    maxByteEnd = next
                }
                guard let closeStart = indexOfAsciiCI(bytes, from: bodyStart, to: maxByteEnd, pattern: closeTag) else {
                    return nil
                }
                if containsAsciiCI(bytes, from: bodyStart, to: closeStart, pattern: openTag)
                    || containsAsciiCI(bytes, from: bodyStart, to: closeStart, pattern: Array("</silent".utf8)) {
                    return nil
                }
                let markerEnd = closeStart + closeTag.count
                return utf16Length(bytes, from: start, to: markerEnd) <= maxLength ? markerEnd : nil
            }
        }
        return nil
    }

    private static func isStrictlySilentLine(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
        let (s, e) = trimJsWhitespaceBounds(bytes, from: start, to: end)
        guard s < e else { return false }
        var pos = s
        while pos < e {
            while pos < e {
                let (scalar, next) = decodeScalar(bytes, at: pos)
                if next <= e, isJsWhitespaceScalar(scalar) {
                    pos = next
                } else {
                    break
                }
            }
            if pos >= e { return true }
            guard let markerEnd = matchSilentMarkerAt(bytes, at: pos, limit: e) else {
                return false
            }
            pos = markerEnd
        }
        return true
    }

    /// Finds the exclusive end byte offset of a malformed nested `<silent>...</silent>` block
    /// starting at `startPos` so inner lines are preserved verbatim.
    private static func findMalformedSilentBlockEnd(_ bytes: [UInt8], at startPos: Int) -> Int? {
        let len = bytes.count
        guard startsWithAsciiCI(bytes, at: startPos, pattern: openTagFull) else { return nil }
        var i = startPos + openTagFull.count
        var depth = 1
        while i < len {
            if bytes[i] != 0x3C /* < */ {
                i += 1
                continue
            }
            if startsWithAsciiCI(bytes, at: i, pattern: closeTag) {
                depth -= 1
                let after = i + closeTag.count
                if depth == 0 { return after }
                i = after
                continue
            }
            if startsWithAsciiCI(bytes, at: i, pattern: openTagFull) {
                depth += 1
                i += openTagFull.count
                continue
            }
            i += 1
        }
        return nil
    }

    private static func sliceString(_ bytes: [UInt8], from start: Int, to end: Int) -> String {
        String(decoding: bytes[start..<end], as: UTF8.self)
    }

    private static func isBlankJsLine(_ bytes: [UInt8], from start: Int, to end: Int) -> Bool {
        isAllJsWhitespace(bytes, from: start, to: end)
    }

    /// Strips stray leading or standalone-line silent directives (`::silent`, `::silent{reason="..."}`,
    /// `<silent/>`, `<silent>...</silent>`) when mixed with real prose, preserving fenced code blocks,
    /// indented code blocks (including after leading blank lines), inline/multiline backtick spans,
    /// and malformed nested/unclosed `<silent>` blocks verbatim in O(n) linear time.
    public static func stripSilentDirectives(_ text: String) -> String {
        let fullBytes = Array(text.utf8)
        guard mayContainSilentDirective(fullBytes) else { return text }

        var cursor = 0
        var strippedLeading = false
        let fullLen = fullBytes.count
        while cursor < fullLen {
            var lineStart = cursor
            var pos = cursor
            while pos < fullLen {
                let b = fullBytes[pos]
                if b == 0x20 || b == 0x09 || b == 0x0D {
                    pos += 1
                } else if b == 0x0A {
                    pos += 1
                    lineStart = pos
                } else {
                    break
                }
            }
            if pos >= fullLen { break }
            let atLineStart = lineStart == 0 || fullBytes[lineStart - 1] == 0x0A
            if atLineStart && hasIndentedCodePrefix(fullBytes, from: lineStart, to: pos) { break }
            guard let end = matchSilentMarkerAt(fullBytes, at: pos, limit: fullLen) else { break }
            cursor = end
            strippedLeading = true
        }

        var workingStart = 0
        if strippedLeading {
            var afterLineStart = cursor
            var scan = cursor
            while scan < fullLen {
                let b = fullBytes[scan]
                if b == 0x20 || b == 0x09 || b == 0x0D {
                    scan += 1
                } else if b == 0x0A {
                    scan += 1
                    afterLineStart = scan
                } else {
                    break
                }
            }
            let atNewLineStart = afterLineStart > cursor || afterLineStart == 0 || fullBytes[afterLineStart - 1] == 0x0A
            if atNewLineStart && hasIndentedCodePrefix(fullBytes, from: afterLineStart, to: scan) {
                workingStart = afterLineStart
            } else {
                workingStart = scan
            }
            if workingStart >= fullLen { return "" }
        }

        let working: [UInt8] = workingStart == 0 ? fullBytes : Array(fullBytes[workingStart..<fullLen])
        let workingString = workingStart == 0 ? text : sliceString(working, from: 0, to: working.count)
        guard mayContainSilentDirective(working) else { return workingString }

        let wLen = working.count
        var outLines: [(Int, Int)] = []
        var fenceChar: UInt8? = nil
        var fenceLen = 0
        var backtickSpanLen = 0
        var removedLine = false
        var justRemoved = false
        var lineStart = 0

        let findNewline: (Int) -> Int? = { from in
            var p = from
            while p < wLen {
                if working[p] == 0x0A { return p }
                p += 1
            }
            return nil
        }

        while lineStart < wLen {
            let nlIdx = findNewline(lineStart)
            let rawLineEnd = nlIdx ?? wLen
            let lineEnd = (rawLineEnd > lineStart && working[rawLineEnd - 1] == 0x0D) ? (rawLineEnd - 1) : rawLineEnd
            let nextLineStart = nlIdx.map { $0 + 1 } ?? wLen

            if let activeFence = fenceChar {
                outLines.append((lineStart, lineEnd))
                justRemoved = false
                if isFenceCloser(working, from: lineStart, to: lineEnd, fenceChar: activeFence, fenceLen: fenceLen) {
                    fenceChar = nil
                    fenceLen = 0
                }
                lineStart = nextLineStart
                continue
            }

            if backtickSpanLen > 0 {
                outLines.append((lineStart, lineEnd))
                justRemoved = false
                backtickSpanLen = advanceBacktickSpanOnLine(working, from: lineStart, to: lineEnd, openTickLen: backtickSpanLen)
                lineStart = nextLineStart
                continue
            }

            if let (ch, count) = parseFenceOpen(working, from: lineStart, to: lineEnd) {
                fenceChar = ch
                fenceLen = count
                outLines.append((lineStart, lineEnd))
                justRemoved = false
                lineStart = nextLineStart
                continue
            }

            if !hasIndentedCodePrefix(working, from: lineStart, to: lineEnd) {
                if isStrictlySilentLine(working, from: lineStart, to: lineEnd) {
                    removedLine = true
                    justRemoved = true
                    lineStart = nextLineStart
                    continue
                }
                let (trimStart, _) = trimJsWhitespaceBounds(working, from: lineStart, to: lineEnd)
                let startsDirectiveBrace = startsWithAsciiCI(working, at: trimStart, pattern: Array("::silent{".utf8))
                let startsOpenSilent = startsWithAsciiCI(working, at: trimStart, pattern: openTagFull)
                if startsDirectiveBrace || startsOpenSilent {
                    if let endPos = matchSilentMarkerAt(working, at: trimStart, limit: wLen) {
                        let nlAfter = findNewline(endPos)
                        let endLineEnd = nlAfter ?? wLen
                        if isAllJsWhitespace(working, from: endPos, to: endLineEnd) {
                            lineStart = nlAfter.map { $0 + 1 } ?? wLen
                            removedLine = true
                            justRemoved = true
                            continue
                        }
                    } else if startsOpenSilent {
                        if let nestedEnd = findMalformedSilentBlockEnd(working, at: trimStart) {
                            let nlAfter = findNewline(nestedEnd)
                            let blockEnd = nlAfter ?? wLen
                            var cur = lineStart
                            while cur <= blockEnd {
                                let nl = findNewline(cur)
                                let rawEnd = nl.map { min($0, blockEnd) } ?? blockEnd
                                let segEnd = (rawEnd > cur && working[rawEnd - 1] == 0x0D) ? (rawEnd - 1) : rawEnd
                                outLines.append((cur, segEnd))
                                guard let found = nl, found < blockEnd else { break }
                                cur = found + 1
                            }
                            justRemoved = false
                            lineStart = nlAfter.map { $0 + 1 } ?? wLen
                            continue
                        }
                        // Unclosed `<silent>` reaches EOF: preserve the remainder verbatim in O(n).
                        if !removedLine { return workingString }
                        var cur = lineStart
                        while cur < wLen {
                            let nl = findNewline(cur)
                            let rawEnd = nl ?? wLen
                            let segEnd = (rawEnd > cur && working[rawEnd - 1] == 0x0D) ? (rawEnd - 1) : rawEnd
                            outLines.append((cur, segEnd))
                            guard let found = nl else { break }
                            cur = found + 1
                        }
                        break
                    }
                }
            }

            if justRemoved,
               isBlankJsLine(working, from: lineStart, to: lineEnd),
               outLines.isEmpty || isBlankJsLine(working, from: outLines.last!.0, to: outLines.last!.1) {
                lineStart = nextLineStart
                continue
            }
            justRemoved = false
            if !hasIndentedCodePrefix(working, from: lineStart, to: lineEnd) {
                backtickSpanLen = advanceBacktickSpanOnLine(working, from: lineStart, to: lineEnd, openTickLen: 0)
            }
            outLines.append((lineStart, lineEnd))
            lineStart = nextLineStart
        }

        if !removedLine { return workingString }
        var outEnd = outLines.count
        while outEnd > 0 && isBlankJsLine(working, from: outLines[outEnd - 1].0, to: outLines[outEnd - 1].1) {
            outEnd -= 1
        }
        var outStart = 0
        if !hasIndentedFirstNonBlankLine(working) {
            while outStart < outEnd && isBlankJsLine(working, from: outLines[outStart].0, to: outLines[outStart].1) {
                outStart += 1
            }
        }
        guard outStart < outEnd else { return "" }
        var result = ""
        for idx in outStart..<outEnd {
            if idx > outStart { result.append("\n") }
            result.append(sliceString(working, from: outLines[idx].0, to: outLines[idx].1))
        }
        return result
    }

    private static func trimStartJsWhitespace(_ bytes: [UInt8], from start: Int, to end: Int) -> Int {
        var s = start
        while s < end {
            let (scalar, next) = decodeScalar(bytes, at: s)
            if next <= end, isJsWhitespaceScalar(scalar) {
                s = next
            } else {
                break
            }
        }
        return s
    }

    /// Returns true while streaming output could still complete as strictly `::silent`,
    /// `::silent{reason="..."}`, or legacy `<silent/>` / `<silent>note</silent>`, bounded by
    /// `maxLength` UTF-16 code units so real replies never stall.
    public static func isPotentialSilentPrefix(_ accumulatedText: String) -> Bool {
        let totalUnits = accumulatedText.utf16.count
        guard totalUnits <= maxLength else { return false }
        let bytes = Array(accumulatedText.utf8)
        if hasIndentedFirstNonBlankLine(bytes) { return false }
        let len = bytes.count
        let trimStart = trimStartJsWhitespace(bytes, from: 0, to: len)
        if trimStart >= len {
            return totalUnits + directiveToken.count <= maxLength
        }
        let first = bytes[trimStart]
        if first == 0x3A /* : */ {
            let trimmedUnits = utf16Length(bytes, from: trimStart, to: len)
            if trimmedUnits < directiveToken.count {
                for idx in 0..<(len - trimStart) {
                    if idx >= directiveToken.count || asciiLower(bytes[trimStart + idx]) != directiveToken[idx] {
                        return false
                    }
                }
                return totalUnits + (directiveToken.count - trimmedUnits) <= maxLength
            }
            guard startsWithAsciiCI(bytes, at: trimStart, pattern: directiveToken) else {
                return false
            }
            let restStart = trimStart + directiveToken.count
            if restStart >= len || isAllJsWhitespace(bytes, from: restStart, to: len) {
                return true
            }
            guard bytes[restStart] == 0x7B /* { */ else { return false }
            let innerStart = restStart + 1
            var inQuotes = false
            var escaped = false
            var closeIdx: Int? = nil
            var i = innerStart
            while i < len {
                let b = bytes[i]
                if inQuotes {
                    if escaped {
                        escaped = false
                    } else if b == 0x5C /* \ */ {
                        escaped = true
                    } else if b == 0x22 /* " */ {
                        inQuotes = false
                    }
                } else if b == 0x22 /* " */ {
                    inQuotes = true
                } else if b == 0x7D /* } */ {
                    closeIdx = i
                    break
                }
                i += 1
            }
            if let close = closeIdx {
                return isAllJsWhitespace(bytes, from: close + 1, to: len)
                    && parseSilentDirectiveReasonOk(bytes, from: innerStart, to: close)
            }
            let prefixStart = trimStartJsWhitespace(bytes, from: innerStart, to: len)
            if prefixStart >= len {
                return totalUnits + 1 <= maxLength
            }
            let reasonPat: [UInt8] = Array("reason".utf8)
            let prefixLen = len - prefixStart
            if prefixLen < reasonPat.count {
                for j in 0..<prefixLen {
                    if asciiLower(bytes[prefixStart + j]) != reasonPat[j] { return false }
                }
                return totalUnits + max(1, 7 - prefixLen) <= maxLength
            }
            guard startsWithAsciiCI(bytes, at: prefixStart, pattern: reasonPat) else {
                return false
            }
            var p = trimStartJsWhitespace(bytes, from: prefixStart + reasonPat.count, to: len)
            if p >= len {
                return totalUnits + 1 <= maxLength
            }
            guard bytes[p] == 0x3D /* = */ else { return false }
            p = trimStartJsWhitespace(bytes, from: p + 1, to: len)
            if p >= len {
                return totalUnits + (inQuotes ? 2 : 1) <= maxLength
            }
            guard bytes[p] == 0x22 /* " */ else { return false }
            p += 1
            while p < len {
                let b = bytes[p]
                if b == 0x5C /* \ */ {
                    p += 1
                    if p >= len {
                        // Trailing backslash inside open quotes is still a valid partial escape.
                        return totalUnits + (inQuotes ? 2 : 1) <= maxLength
                    }
                    let (esc, next) = decodeScalar(bytes, at: p)
                    if esc.value == 0x0A || esc.value == 0x0D || esc.value == 0x2028 || esc.value == 0x2029 {
                        return false
                    }
                    p = next
                } else if b == 0x22 /* " */ {
                    return isAllJsWhitespace(bytes, from: p + 1, to: len)
                        && totalUnits + (inQuotes ? 2 : 1) <= maxLength
                } else {
                    let (_, next) = decodeScalar(bytes, at: p)
                    p = next
                }
            }
            return totalUnits + (inQuotes ? 2 : 1) <= maxLength
        }
        if first == 0x3C /* < */ {
            let trimmedUnits = utf16Length(bytes, from: trimStart, to: len)
            if trimmedUnits < openTag.count {
                for idx in 0..<(len - trimStart) {
                    if idx >= openTag.count || asciiLower(bytes[trimStart + idx]) != openTag[idx] {
                        return false
                    }
                }
                return totalUnits + 9 - trimmedUnits <= maxLength
            }
            guard startsWithAsciiCI(bytes, at: trimStart, pattern: openTag) else {
                return false
            }
            let restStart = trimStart + openTag.count
            if restStart >= len || isAllJsWhitespace(bytes, from: restStart, to: len) {
                return totalUnits + 2 <= maxLength
            }
            let afterWs = trimStartJsWhitespace(bytes, from: restStart, to: len)
            if afterWs < len, bytes[afterWs] == 0x2F /* / */ {
                if afterWs + 1 == len {
                    return totalUnits + 1 <= maxLength
                }
                if bytes[afterWs + 1] == 0x3E /* > */ {
                    return isAllJsWhitespace(bytes, from: afterWs + 2, to: len)
                }
                return false
            }
            guard bytes[restStart] == 0x3E /* > */ else { return false }
            let innerStart = restStart + 1
            if let closePos = indexOfAsciiCI(bytes, from: innerStart, to: len, pattern: closeTag) {
                return !containsAsciiCI(bytes, from: innerStart, to: closePos, pattern: openTag)
                    && !containsAsciiCI(bytes, from: innerStart, to: closePos, pattern: Array("</silent".utf8))
                    && isAllJsWhitespace(bytes, from: closePos + closeTag.count, to: len)
            }
            if containsAsciiCI(bytes, from: innerStart, to: len, pattern: openTag) {
                return false
            }
            var remaining = closeTag.count
            if let partialPos = indexOfAsciiCI(bytes, from: innerStart, to: len, pattern: Array("</silent".utf8)) {
                let tailLen = len - partialPos
                guard tailLen <= closeTag.count else { return false }
                for j in 0..<tailLen {
                    if asciiLower(bytes[partialPos + j]) != closeTag[j] { return false }
                }
                remaining = closeTag.count - tailLen
            } else {
                let maxSuffix = min(len - innerStart, closeTag.count - 1)
                if maxSuffix >= 1 {
                    for suffixLen in stride(from: maxSuffix, through: 1, by: -1) {
                        let start = len - suffixLen
                        var ok = true
                        for j in 0..<suffixLen {
                            if asciiLower(bytes[start + j]) != closeTag[j] {
                                ok = false
                                break
                            }
                        }
                        if ok {
                            remaining = closeTag.count - suffixLen
                            break
                        }
                    }
                }
            }
            return totalUnits + remaining <= maxLength
        }
        return false
    }

    /// Strips a trailing incomplete standalone silent candidate (e.g. `Hello\n::sil` or
    /// `Hello\n::silent{reason="working"`) when outside fenced code blocks, indented code
    /// blocks, multiline backtick spans, and malformed nested `<silent>` tails.
    private static func stripTrailingIncompleteSilentLine(_ text: String) -> String {
        let bytes = Array(text.utf8)
        let len = bytes.count
        guard len > 0, bytes.contains(0x0A) else { return text }
        guard bytes.contains(0x3A /* : */) || bytes.contains(0x3C /* < */) else { return text }

        var fenceChar: UInt8? = nil
        var fenceLen = 0
        var backtickSpanLen = 0
        var lineStart = 0

        while lineStart < len {
            var nlIdx: Int? = nil
            var p = lineStart
            while p < len {
                if bytes[p] == 0x0A {
                    nlIdx = p
                    break
                }
                p += 1
            }
            let rawLineEnd = nlIdx ?? len
            let lineEnd = (rawLineEnd > lineStart && bytes[rawLineEnd - 1] == 0x0D) ? (rawLineEnd - 1) : rawLineEnd
            let nextLineStart = nlIdx.map { $0 + 1 } ?? len

            if let activeFence = fenceChar {
                if isFenceCloser(bytes, from: lineStart, to: lineEnd, fenceChar: activeFence, fenceLen: fenceLen) {
                    fenceChar = nil
                    fenceLen = 0
                }
                lineStart = nextLineStart
                continue
            }

            if backtickSpanLen > 0 {
                backtickSpanLen = advanceBacktickSpanOnLine(bytes, from: lineStart, to: lineEnd, openTickLen: backtickSpanLen)
                lineStart = nextLineStart
                continue
            }

            if let (ch, count) = parseFenceOpen(bytes, from: lineStart, to: lineEnd) {
                fenceChar = ch
                fenceLen = count
                lineStart = nextLineStart
                continue
            }

            if !hasIndentedCodePrefix(bytes, from: lineStart, to: lineEnd) {
                if lineStart > 0 {
                    let trimStart = trimStartJsWhitespace(bytes, from: lineStart, to: lineEnd)
                    if trimStart < lineEnd, bytes[trimStart] == 0x3A /* : */ || bytes[trimStart] == 0x3C /* < */ {
                        let tailLen = len - lineStart
                        if tailLen <= maxLength * 4 {
                            let tail = sliceString(bytes, from: lineStart, to: len)
                            if isPotentialSilentPrefix(tail) {
                                var cut = lineStart
                                while cut > 0 {
                                    var prevEnd = cut
                                    if bytes[prevEnd - 1] == 0x0A { prevEnd -= 1 }
                                    if prevEnd > 0, bytes[prevEnd - 1] == 0x0D { prevEnd -= 1 }
                                    var prevLineStart = prevEnd
                                    while prevLineStart > 0, bytes[prevLineStart - 1] != 0x0A {
                                        prevLineStart -= 1
                                    }
                                    if isBlankJsLine(bytes, from: prevLineStart, to: prevEnd) {
                                        cut = prevLineStart
                                    } else {
                                        cut = prevEnd
                                        break
                                    }
                                }
                                return cut == 0 ? "" : sliceString(bytes, from: 0, to: cut)
                            }
                        }
                        if startsWithAsciiCI(bytes, at: trimStart, pattern: openTagFull),
                           containsAsciiCI(bytes, from: trimStart + openTagFull.count, to: len, pattern: openTag) {
                            return text
                        }
                    }
                }
                backtickSpanLen = advanceBacktickSpanOnLine(bytes, from: lineStart, to: lineEnd, openTickLen: 0)
            }
            lineStart = nextLineStart
        }
        return text
    }

    /// Cleans live streaming assistant text by buffering potential silent prefixes,
    /// stripping completed leading/standalone silent directives, and hiding trailing
    /// incomplete silent candidate lines while preserving Markdown code.
    public static func cleanAssistantStreamingText(_ text: String) -> String {
        if isPotentialSilentPrefix(text) { return "" }
        let stripped = stripSilentDirectives(text)
        if isPotentialSilentPrefix(stripped) { return "" }
        return stripTrailingIncompleteSilentLine(stripped)
    }

    /// Cleans stray silent directives from assistant display text, falling back to the
    /// original text if stripping would leave an empty string.
    public static func cleanAssistantDisplayText(_ text: String) -> String {
        let stripped = stripSilentDirectives(text)
        return stripped.isEmpty ? text : stripped
    }
}

public struct TimelineItem: Identifiable, Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case user
        case assistant
        case quietUpdate
        case activityGroup
        case threadFork
        case threadLand
        case threadDiscard
        case approval
        case attention
        case wikiCommit
    }

    public var id: String { key }
    public let key: String
    public let seq: Int
    public let entryId: String
    public let kind: Kind
    public let text: String
    public let at: String
    public let timeLabel: String
    public let provider: String?
    public let model: String?
    public let toolCalls: [CompactToolCall]
    public let traceRef: String?
    public let attachmentBlobs: [String]
    public let threadId: String?
    public let threadTitle: String?
    public let threadGoal: String?
    public let approvalId: String?
    public let approvalStatus: String?
    public let wikiPaths: [String]
    public let replyToEntryId: String?
    public let replyToSeq: Int?
    public let replyPreview: String?
    public let topicId: String?
    public let topicTitle: String?
    public let showTopicPill: Bool
    public let tag: LedgerTag?
    public var activityEntries: [ActivityGroupEntry] = []
    public var activityActive: Bool = false
    public var activityTimeRange: String? = nil
    /// All ledger `seq` values represented by this timeline row (including merged land/discard seqs).
    public var memberSeqs: [Int] = []
    /// Unified attention anchor metadata when `kind == .attention`.
    public var attentionId: String? = nil
    public var attentionKind: String? = nil
    public var attentionUrgent: Bool = false
    public var attentionStatus: String? = nil
    public var attentionResolution: String? = nil

    /// Returns `true` when this row represents `targetSeq` directly or as a folded member entry.
    public func containsSeq(_ targetSeq: Int) -> Bool {
        if seq == targetSeq { return true }
        if memberSeqs.contains(targetSeq) { return true }
        if kind == .activityGroup {
            return activityEntries.contains { $0.seq == targetSeq || $0.memberSeqs.contains(targetSeq) }
        }
        return false
    }

    /// Resolves any Ledger event `seq` to its containing timeline row's scroll anchor `seq`
    /// and optional `.activityGroup` key to auto-expand when jumping to a drawer member.
    public static func resolveScrollTarget(
        for seq: Int,
        in items: [TimelineItem]
    ) -> (anchorSeq: Int, expandActivityGroupKey: String?) {
        guard let match = items.first(where: { $0.containsSeq(seq) }) else {
            return (anchorSeq: seq, expandActivityGroupKey: nil)
        }
        if match.kind == .activityGroup {
            return (anchorSeq: match.seq, expandActivityGroupKey: match.key)
        }
        return (anchorSeq: match.seq, expandActivityGroupKey: nil)
    }

    public static func build(
        from entries: [LedgerEntry],
        threads: [String: ThreadSummary],
        topics: [Topic],
        ledgerTags: [Int: LedgerTag]
    ) -> [TimelineItem] {
        let entryById = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let topicById = Dictionary(topics.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let reviewerIds = ReviewerProvenance.reviewerThreadIds(threads: threads, entries: entries)
        let monologueIds = MonologueProvenance.monologueThreadIds(threads: threads, entries: entries)
        let wakeIds: Set<String> = {
            var forkOriginByThreadId: [String: String] = [:]
            for entry in entries where entry.kind == "thread_fork" {
                guard let tid = entry.threadId,
                      let entryOrigin = entry.origin?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !entryOrigin.isEmpty,
                      forkOriginByThreadId[tid] == nil
                else { continue }
                forkOriginByThreadId[tid] = entryOrigin
            }
            var set = Set<String>()
            for (id, thr) in threads {
                let thrOrigin = thr.origin?.trimmingCharacters(in: .whitespacesAndNewlines)
                let effectiveOrigin = (thrOrigin?.isEmpty == false ? thrOrigin : nil) ?? forkOriginByThreadId[id]
                if effectiveOrigin == "monologue" || (effectiveOrigin == nil && MonologueProvenance.isMonologueTitleFallback(thr.title)) {
                    set.insert(id)
                }
            }
            for entry in entries where entry.kind == "thread_fork" {
                guard let tid = entry.threadId else { continue }
                let entryOrigin = entry.origin?.trimmingCharacters(in: .whitespacesAndNewlines)
                let thrOrigin = threads[tid]?.origin?.trimmingCharacters(in: .whitespacesAndNewlines)
                let effectiveOrigin = (entryOrigin?.isEmpty == false ? entryOrigin : nil) ?? (thrOrigin?.isEmpty == false ? thrOrigin : nil)
                if effectiveOrigin == "monologue" || (effectiveOrigin == nil && MonologueProvenance.isMonologueTitleFallback(entry.title)) {
                    set.insert(tid)
                }
            }
            return set
        }()
        var sealedMonoIds = Set<String>()
        for (id, thr) in threads where monologueIds.contains(id) {
            if thr.sealedAt != nil || thr.status == "landed" || thr.status == "discarded" || thr.status == "failed" || thr.status == "interrupted" {
                sealedMonoIds.insert(id)
            }
        }
        for entry in entries where (entry.kind == "thread_land" || entry.kind == "thread_discard") {
            if let tid = entry.threadId, monologueIds.contains(tid) {
                sealedMonoIds.insert(tid)
            }
        }

        // First pass: emit canonical timeline items with reviewers excluded and monologue
        // provenance encoded directly as single-entry `.activityGroup` placeholders so
        // `mergeWorkerItems` can pair every worker fork+land/discard across the whole feed.
        var rawItems: [TimelineItem] = []
        var forkedMonoIds = Set<String>()
        var monoItemIndexByThread: [String: Int] = [:]
        var lastMessageId: String?
        var nonMessageSinceLast = false
        var lastTopicId: String?

        func resolveTopic(for entry: LedgerEntry) -> Topic? {
            if let tag = ledgerTags[entry.seq] {
                if tag.undone == true { return nil }
                guard let tid = tag.topicId, !tid.isEmpty else { return nil }
                return topicById[tid]
            }
            if entry.kind == "message", let directTopicId = entry.topicId, !directTopicId.isEmpty {
                return topicById[directTopicId]
            }
            if let thId = entry.threadId {
                return topics.first { $0.threadIds.contains(thId) }
            }
            return nil
        }

        func preview(for entry: LedgerEntry?) -> String? {
            let isQuiet = entry.map { $0.isQuietUpdate || ledgerTags[$0.seq]?.reason == "quiet_update" } ?? false
            let raw: String? = (!isQuiet && entry?.role == "assistant")
                ? SilentOutputFilter.cleanAssistantDisplayText(entry?.text ?? "")
                : entry?.text
            let cleaned = PitchforkMarkdownPlainText.preview(for: raw, maxLength: 96)
            return cleaned.isEmpty ? nil : cleaned
        }

        func makeMonoCarrier(_ mono: ActivityGroupEntry) -> TimelineItem {
            var row = TimelineItem(
                key: mono.key,
                seq: mono.seq,
                entryId: mono.key,
                kind: .activityGroup,
                text: "",
                at: mono.at,
                timeLabel: mono.timeLabel,
                provider: nil,
                model: nil,
                toolCalls: [],
                traceRef: nil,
                attachmentBlobs: [],
                threadId: nil,
                threadTitle: nil,
                threadGoal: nil,
                approvalId: nil,
                approvalStatus: nil,
                wikiPaths: [],
                replyToEntryId: nil,
                replyToSeq: nil,
                replyPreview: nil,
                topicId: mono.topicId,
                topicTitle: mono.topicTitle,
                showTopicPill: false,
                tag: nil
            )
            row.activityEntries = [mono]
            row.activityActive = mono.active
            row.activityTimeRange = mono.timeLabel
            return row
        }

        for entry in entries.sorted(by: { $0.seq < $1.seq }) {
            let tag = ledgerTags[entry.seq]
            let topic = resolveTopic(for: entry)
            let timeLabel = PitchforkTime.clockLabel(entry.createdAt)

            switch entry.kind {
            case "message":
                let isQuiet = entry.isQuietUpdate || tag?.reason == "quiet_update"
                if !isQuiet, entry.role == "assistant", SilentOutputFilter.isStrictlySilent(entry.text ?? "") {
                    break
                }
                if isQuiet {
                    rawItems.append(TimelineItem(
                        key: "e-\(entry.seq)",
                        seq: entry.seq,
                        entryId: entry.id,
                        kind: .quietUpdate,
                        text: entry.text ?? "",
                        at: entry.createdAt,
                        timeLabel: timeLabel,
                        provider: entry.provider,
                        model: entry.model,
                        toolCalls: [],
                        traceRef: nil,
                        attachmentBlobs: [],
                        threadId: nil,
                        threadTitle: nil,
                        threadGoal: nil,
                        approvalId: nil,
                        approvalStatus: nil,
                        wikiPaths: [],
                        replyToEntryId: nil,
                        replyToSeq: nil,
                        replyPreview: nil,
                        topicId: tag != nil ? topic?.id : (topic?.id ?? entry.topicId),
                        topicTitle: topic?.title,
                        showTopicPill: false,
                        tag: tag
                    ))
                    nonMessageSinceLast = true
                    break
                }
                let isHuman = entry.role == "human"
                let replyRef = entry.refs.first { $0.relation == "replies_to" }
                let replyTarget = replyRef.flatMap { entryById[$0.target] }
                let adjacent = replyRef != nil && replyRef?.target == lastMessageId && !nonMessageSinceLast
                let hasQuoted = !(entry.quotedText?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                let showTether = hasQuoted || (isHuman ? replyRef != nil : (replyRef != nil && !adjacent))
                let replyPreview: String? = {
                    guard showTether else { return nil }
                    let cleanedQuoted = PitchforkMarkdownPlainText.preview(for: entry.quotedText, maxLength: 96)
                    if !cleanedQuoted.isEmpty { return cleanedQuoted }
                    return preview(for: replyTarget)
                }()

                let isClusterStart = topic != nil && topic?.id != lastTopicId
                let isExplicitTag = tag != nil && tag?.undone != true && tag?.topicId != nil
                if let topic { lastTopicId = topic.id }

                rawItems.append(TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: isHuman ? .user : .assistant,
                    text: entry.role == "assistant"
                        ? SilentOutputFilter.cleanAssistantDisplayText(entry.text ?? "")
                        : (entry.text ?? ""),
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: entry.provider,
                    model: entry.model,
                    toolCalls: entry.toolCalls ?? [],
                    traceRef: entry.traceRef,
                    attachmentBlobs: entry.attachmentBlobs ?? [],
                    threadId: nil,
                    threadTitle: nil,
                    threadGoal: nil,
                    approvalId: nil,
                    approvalStatus: nil,
                    wikiPaths: [],
                    replyToEntryId: showTether ? replyRef?.target : nil,
                    replyToSeq: showTether ? replyTarget?.seq : nil,
                    replyPreview: replyPreview,
                    topicId: topic?.id,
                    topicTitle: topic?.title,
                    showTopicPill: topic != nil && (isClusterStart || isExplicitTag),
                    tag: tag
                ))
                lastMessageId = entry.id
                nonMessageSinceLast = false

            case "thread_fork":
                if ReviewerProvenance.isReviewerEntry(entry, reviewerThreadIds: reviewerIds) {
                    break
                }
                let resolvedForkThread = entry.threadId.flatMap { threads[$0] }
                let isMonoFork = (entry.threadId.map { monologueIds.contains($0) } ?? false)
                    || MonologueProvenance.isMonologueFork(entry: entry, thread: resolvedForkThread)
                if isMonoFork {
                    let tid = entry.threadId
                    if let tid { forkedMonoIds.insert(tid) }
                    let th = resolvedForkThread
                    let entryOrigin = entry.origin?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let thrOrigin = th?.origin?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let resolvedOrigin = (entryOrigin?.isEmpty == false ? entryOrigin : nil) ?? (thrOrigin?.isEmpty == false ? thrOrigin : nil)
                    let isWake = tid.map { wakeIds.contains($0) } ?? (resolvedOrigin == "monologue" || (resolvedOrigin == nil && MonologueProvenance.isMonologueTitleFallback(entry.title ?? th?.title)))
                    let isActive = tid.map { id in
                        !sealedMonoIds.contains(id) && (th?.status == "active" || th?.status == "waiting_children" || th?.status == "waiting_approval" || th?.status == "waiting_human")
                    } ?? false
                    let mono = ActivityGroupEntry(
                        key: "mono-e-\(entry.seq)",
                        seq: entry.seq,
                        kind: isWake ? .monologueWake : .monologueJob,
                        title: entry.title ?? th?.title ?? "Monologue task",
                        detail: entry.goal ?? th?.goal ?? "",
                        at: entry.createdAt,
                        timeLabel: timeLabel,
                        threadId: tid,
                        threadGoal: entry.goal ?? th?.goal,
                        wikiPath: nil,
                        wikiPaths: [],
                        topicId: topic?.id,
                        topicTitle: topic?.title,
                        workerEventKind: nil,
                        active: isActive
                    )
                    if let tid { monoItemIndexByThread[tid] = rawItems.count }
                    rawItems.append(makeMonoCarrier(mono))
                    nonMessageSinceLast = true
                    break
                }
                let th = entry.threadId.flatMap { threads[$0] }
                rawItems.append(TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: .threadFork,
                    text: entry.goal ?? th?.goal ?? "",
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: entry.provider,
                    model: entry.model,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: entry.threadId,
                    threadTitle: entry.title ?? th?.title ?? "Worker",
                    threadGoal: entry.goal ?? th?.goal,
                    approvalId: nil,
                    approvalStatus: nil,
                    wikiPaths: [],
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: topic?.id,
                    topicTitle: topic?.title,
                    showTopicPill: false,
                    tag: tag
                ))
                nonMessageSinceLast = true

            case "thread_land":
                if ReviewerProvenance.isReviewerEntry(entry, reviewerThreadIds: reviewerIds) {
                    break
                }
                if let tid = entry.threadId, monologueIds.contains(tid) {
                    if let idx = monoItemIndexByThread[tid], !rawItems[idx].activityEntries.isEmpty {
                        rawItems[idx].activityEntries[0].active = false
                        rawItems[idx].activityEntries[0].workerEventKind = .threadLand
                        rawItems[idx].activityEntries[0].at = entry.createdAt
                        rawItems[idx].activityEntries[0].timeLabel = timeLabel
                        if !rawItems[idx].activityEntries[0].memberSeqs.contains(entry.seq) {
                            rawItems[idx].activityEntries[0].memberSeqs.append(entry.seq)
                        }
                        if let summary = entry.summary, !summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            rawItems[idx].activityEntries[0].detail = summary
                        }
                        rawItems[idx].activityActive = false
                        rawItems[idx].activityTimeRange = timeLabel
                        if !rawItems[idx].memberSeqs.contains(entry.seq) {
                            rawItems[idx].memberSeqs.append(entry.seq)
                        }
                    } else if !forkedMonoIds.contains(tid) {
                        let mono = ActivityGroupEntry(
                            key: "mono-e-\(entry.seq)",
                            seq: entry.seq,
                            kind: wakeIds.contains(tid) ? .monologueWake : .monologueJob,
                            title: threads[tid]?.title ?? "Monologue task",
                            detail: entry.summary ?? "",
                            at: entry.createdAt,
                            timeLabel: timeLabel,
                            threadId: tid,
                            topicId: topic?.id,
                            topicTitle: topic?.title,
                            workerEventKind: .threadLand,
                            active: false
                        )
                        rawItems.append(makeMonoCarrier(mono))
                        nonMessageSinceLast = true
                    }
                    break
                }
                let th = entry.threadId.flatMap { threads[$0] }
                rawItems.append(TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: .threadLand,
                    text: entry.summary ?? "Landed",
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: nil,
                    model: nil,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: entry.threadId,
                    threadTitle: th?.title ?? "Worker",
                    threadGoal: nil,
                    approvalId: nil,
                    approvalStatus: nil,
                    wikiPaths: [],
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: topic?.id,
                    topicTitle: topic?.title,
                    showTopicPill: false,
                    tag: tag
                ))
                nonMessageSinceLast = true

            case "thread_discard":
                if ReviewerProvenance.isReviewerEntry(entry, reviewerThreadIds: reviewerIds) {
                    break
                }
                if let tid = entry.threadId, monologueIds.contains(tid) {
                    if let idx = monoItemIndexByThread[tid], !rawItems[idx].activityEntries.isEmpty {
                        rawItems[idx].activityEntries[0].active = false
                        rawItems[idx].activityEntries[0].workerEventKind = .threadDiscard
                        rawItems[idx].activityEntries[0].at = entry.createdAt
                        rawItems[idx].activityEntries[0].timeLabel = timeLabel
                        if !rawItems[idx].activityEntries[0].memberSeqs.contains(entry.seq) {
                            rawItems[idx].activityEntries[0].memberSeqs.append(entry.seq)
                        }
                        if let reason = entry.reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            rawItems[idx].activityEntries[0].detail = reason
                        }
                        rawItems[idx].activityActive = false
                        rawItems[idx].activityTimeRange = timeLabel
                        if !rawItems[idx].memberSeqs.contains(entry.seq) {
                            rawItems[idx].memberSeqs.append(entry.seq)
                        }
                    } else if !forkedMonoIds.contains(tid) {
                        let mono = ActivityGroupEntry(
                            key: "mono-e-\(entry.seq)",
                            seq: entry.seq,
                            kind: wakeIds.contains(tid) ? .monologueWake : .monologueJob,
                            title: threads[tid]?.title ?? "Monologue task",
                            detail: entry.reason ?? "",
                            at: entry.createdAt,
                            timeLabel: timeLabel,
                            threadId: tid,
                            topicId: topic?.id,
                            topicTitle: topic?.title,
                            workerEventKind: .threadDiscard,
                            active: false
                        )
                        rawItems.append(makeMonoCarrier(mono))
                        nonMessageSinceLast = true
                    }
                    break
                }
                let th = entry.threadId.flatMap { threads[$0] }
                rawItems.append(TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: .threadDiscard,
                    text: entry.reason ?? "Discarded",
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: nil,
                    model: nil,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: entry.threadId,
                    threadTitle: th?.title ?? "Worker",
                    threadGoal: nil,
                    approvalId: nil,
                    approvalStatus: nil,
                    wikiPaths: [],
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: topic?.id,
                    topicTitle: topic?.title,
                    showTopicPill: false,
                    tag: tag
                ))
                nonMessageSinceLast = true

            case "attention":
                var row = TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: .attention,
                    text: entry.summary ?? "Waiting on you",
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: nil,
                    model: nil,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: entry.threadId,
                    threadTitle: nil,
                    threadGoal: nil,
                    approvalId: nil,
                    approvalStatus: entry.status,
                    wikiPaths: [],
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: topic?.id ?? entry.topicId,
                    topicTitle: topic?.title,
                    showTopicPill: false,
                    tag: tag
                )
                row.attentionId = entry.attentionId
                row.attentionKind = entry.attentionKind
                row.attentionUrgent = entry.urgent == true
                row.attentionStatus = entry.status
                row.attentionResolution = entry.resolution
                rawItems.append(row)
                nonMessageSinceLast = true

            case "approval":
                rawItems.append(TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: .approval,
                    text: entry.summary ?? "Approval requested",
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: nil,
                    model: nil,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: entry.threadId,
                    threadTitle: nil,
                    threadGoal: nil,
                    approvalId: entry.approvalId,
                    approvalStatus: entry.status,
                    wikiPaths: [],
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: topic?.id,
                    topicTitle: topic?.title,
                    showTopicPill: false,
                    tag: tag
                ))
                nonMessageSinceLast = true

            case "wiki_commit":
                if MonologueProvenance.isMonologueWikiCommit(entry, monologueThreadIds: monologueIds, strict: true) {
                    let names = (entry.paths ?? []).map { WikiDisplayHelpers.displayName(for: $0) }.joined(separator: ", ")
                    let mono = ActivityGroupEntry(
                        key: "mono-e-\(entry.seq)",
                        seq: entry.seq,
                        kind: .monologueWiki,
                        title: names.isEmpty ? "Updated monologue notes" : "Updated \(names)",
                        at: entry.createdAt,
                        timeLabel: timeLabel,
                        threadId: nil,
                        wikiPath: entry.paths?.first,
                        wikiPaths: entry.paths ?? [],
                        topicId: topic?.id,
                        topicTitle: topic?.title,
                        active: false
                    )
                    rawItems.append(makeMonoCarrier(mono))
                    nonMessageSinceLast = true
                    break
                }
                rawItems.append(TimelineItem(
                    key: "e-\(entry.seq)",
                    seq: entry.seq,
                    entryId: entry.id,
                    kind: .wikiCommit,
                    text: (entry.paths ?? []).joined(separator: ", "),
                    at: entry.createdAt,
                    timeLabel: timeLabel,
                    provider: nil,
                    model: nil,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: nil,
                    threadTitle: nil,
                    threadGoal: nil,
                    approvalId: nil,
                    approvalStatus: nil,
                    wikiPaths: entry.paths ?? [],
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: topic?.id,
                    topicTitle: topic?.title,
                    showTopicPill: false,
                    tag: tag
                ))
                nonMessageSinceLast = true

            case "thread_steer", "thread_wake", "thread_failed":
                break

            default:
                break
            }
        }

        // Second pass: merge fork + land/discard per worker threadId so each worker renders once.
        let merged = ChatTimelineDeclutter.mergeWorkerItems(rawItems)

        // Third pass: collapse all consecutive operational items (workers, wiki commits, monologue)
        // between conversation turns into ONE `.activityGroup` drawer.
        var grouped: [TimelineItem] = []
        var buffer: [ActivityGroupEntry] = []

        func flushActivityBuffer() {
            guard !buffer.isEmpty, let first = buffer.first else { return }
            let latestEntry = buffer.max { lhs, rhs in
                if let a = PitchforkTime.parse(lhs.at), let b = PitchforkTime.parse(rhs.at), a != b {
                    return a < b
                }
                if lhs.at != rhs.at { return lhs.at < rhs.at }
                return lhs.seq < rhs.seq
            } ?? first
            let endAt = latestEntry.at.isEmpty ? first.at : latestEntry.at
            let endLabel = latestEntry.timeLabel.isEmpty ? first.timeLabel : latestEntry.timeLabel
            let anyActive = buffer.contains { $0.active }
            let uniqueTopicIds = Set(buffer.compactMap { $0.topicId }.filter { !$0.isEmpty })
            let sharedTopicId = uniqueTopicIds.count == 1 ? uniqueTopicIds.first : nil
            let sharedTopicTitle = sharedTopicId.flatMap { id in topicById[id]?.title }
            var row = TimelineItem(
                key: "act-\(first.seq)",
                seq: first.seq,
                entryId: "act-\(first.seq)",
                kind: .activityGroup,
                text: "",
                at: endAt,
                timeLabel: endLabel,
                provider: nil,
                model: nil,
                toolCalls: [],
                traceRef: nil,
                attachmentBlobs: [],
                threadId: buffer.count == 1 ? first.threadId : nil,
                threadTitle: buffer.count == 1 ? first.title : nil,
                threadGoal: buffer.count == 1 ? first.threadGoal : nil,
                approvalId: nil,
                approvalStatus: nil,
                wikiPaths: buffer.flatMap(\.wikiPaths),
                replyToEntryId: nil,
                replyToSeq: nil,
                replyPreview: nil,
                topicId: sharedTopicId,
                topicTitle: sharedTopicTitle,
                showTopicPill: false,
                tag: nil
            )
            row.activityEntries = buffer
            row.activityActive = anyActive
            row.activityTimeRange = endLabel
            row.memberSeqs = buffer.flatMap { $0.memberSeqs.isEmpty ? [$0.seq] : $0.memberSeqs }
            grouped.append(row)
            buffer.removeAll(keepingCapacity: true)
        }

        for item in merged {
            switch item.kind {
            case .activityGroup:
                buffer.append(contentsOf: item.activityEntries)

            case .threadFork, .threadLand, .threadDiscard:
                let tid = item.threadId
                let liveStatus = tid.flatMap { threads[$0]?.typedStatus }
                let isActive: Bool = {
                    if item.kind == .threadLand || item.kind == .threadDiscard { return false }
                    if let thr = tid.flatMap({ threads[$0] }) {
                        if thr.sealedAt != nil { return false }
                        return thr.status == "active" || thr.status == "waiting_children"
                    }
                    return liveStatus?.isActive ?? false
                }()
                buffer.append(ActivityGroupEntry(
                    key: item.key,
                    seq: item.seq,
                    kind: .worker,
                    title: item.threadTitle ?? "Worker",
                    detail: item.text,
                    at: item.at,
                    timeLabel: item.timeLabel,
                    threadId: tid,
                    threadGoal: item.threadGoal,
                    wikiPath: nil,
                    wikiPaths: [],
                    topicId: item.topicId,
                    topicTitle: item.topicTitle,
                    workerEventKind: item.kind,
                    active: isActive,
                    memberSeqs: item.memberSeqs.isEmpty ? [item.seq] : item.memberSeqs
                ))

            case .wikiCommit:
                let names = item.wikiPaths.map { WikiDisplayHelpers.displayName(for: $0) }.joined(separator: ", ")
                let title = names.isEmpty ? "Wiki updated" : "Updated \(names)"
                buffer.append(ActivityGroupEntry(
                    key: item.key,
                    seq: item.seq,
                    kind: .wikiCommit,
                    title: title,
                    detail: item.text,
                    at: item.at,
                    timeLabel: item.timeLabel,
                    threadId: nil,
                    threadGoal: nil,
                    wikiPath: item.wikiPaths.first,
                    wikiPaths: item.wikiPaths,
                    topicId: item.topicId,
                    topicTitle: item.topicTitle,
                    workerEventKind: nil,
                    active: false
                ))

            case .user, .assistant, .quietUpdate, .approval, .attention:
                flushActivityBuffer()
                grouped.append(item)
            }
        }
        flushActivityBuffer()
        return grouped
    }

    /// Topic Zoom filter that keeps matching messages plus their paired user/assistant Q&A turns.
    public static func filterByTopic(_ items: [TimelineItem], topicId: String, topicThreadIds: Set<String> = []) -> [TimelineItem] {
        filterByTopics(items, topicIds: [topicId], topicThreadIds: topicThreadIds)
    }

    /// Multi-Topic union filter keeping items matching any watched Topic plus paired Q&A turns.
    public static func filterByTopics(_ items: [TimelineItem], topicIds: Set<String>, topicThreadIds: Set<String> = []) -> [TimelineItem] {
        guard !topicIds.isEmpty else { return items }
        var keepIds = Set<String>()
        var filteredActivityByEntryId: [String: [ActivityGroupEntry]] = [:]
        let byEntryId = Dictionary(items.map { ($0.entryId, $0) }, uniquingKeysWith: { _, latest in latest })

        func belongsToOtherTopic(_ candidate: TimelineItem) -> Bool {
            if let tag = candidate.tag {
                if tag.undone == true { return true }
                guard let tid = tag.topicId, !tid.isEmpty else { return true }
                return !topicIds.contains(tid)
            }
            guard let tid = candidate.topicId, !tid.isEmpty else { return false }
            return !topicIds.contains(tid)
        }

        for (index, item) in items.enumerated() {
            if item.kind == .activityGroup {
                // Keep only operational entries explicitly tied to the filtered Topic(s);
                // never leak untagged monologue or wiki commits into a Project view.
                let matchingEntries = item.activityEntries.filter { entry in
                    if let tid = entry.topicId, !tid.isEmpty {
                        return topicIds.contains(tid)
                    }
                    if let thId = entry.threadId, !thId.isEmpty {
                        return topicThreadIds.contains(thId)
                    }
                    return false
                }
                guard !matchingEntries.isEmpty else { continue }
                filteredActivityByEntryId[item.entryId] = matchingEntries
                keepIds.insert(item.entryId)
                continue
            }

            // Never leak untagged quiet updates, approvals, wiki commits, or undone/cleared tags when filtering by Project.
            let matchesTopic: Bool = {
                if let tag = item.tag {
                    if tag.undone == true { return false }
                    guard let tid = tag.topicId, !tid.isEmpty else { return false }
                    return topicIds.contains(tid)
                }
                if let itemTopicId = item.topicId, !itemTopicId.isEmpty {
                    return topicIds.contains(itemTopicId)
                }
                if item.kind == .quietUpdate || item.kind == .approval || item.kind == .attention || item.kind == .wikiCommit {
                    return false
                }
                return item.threadId.map { topicThreadIds.contains($0) } ?? false
            }()
            guard matchesTopic else { continue }
            keepIds.insert(item.entryId)
            // Keep reply parent only when it does not belong directly to a different Project.
            if let replyId = item.replyToEntryId,
               let parent = byEntryId[replyId],
               !belongsToOtherTopic(parent) {
                keepIds.insert(replyId)
            }
            // Pair adjacent user prompt for matching assistant turn unless tagged to another Project.
            if item.kind == .assistant && index > 0 {
                let prev = items[index - 1]
                if prev.kind == .user && !belongsToOtherTopic(prev) {
                    keepIds.insert(prev.entryId)
                }
            }
            // Pair adjacent assistant answer for matching user prompt unless tagged to another Project.
            if item.kind == .user && index + 1 < items.count {
                let next = items[index + 1]
                if next.kind == .assistant && !belongsToOtherTopic(next) {
                    keepIds.insert(next.entryId)
                }
            }
        }

        return items.compactMap { item in
            guard keepIds.contains(item.entryId) else { return nil }
            if item.kind == .activityGroup, let subset = filteredActivityByEntryId[item.entryId], let first = subset.first {
                let latest = subset.max { lhs, rhs in
                    if let a = PitchforkTime.parse(lhs.at), let b = PitchforkTime.parse(rhs.at), a != b {
                        return a < b
                    }
                    if lhs.at != rhs.at { return lhs.at < rhs.at }
                    return lhs.seq < rhs.seq
                } ?? first
                let endAt = latest.at.isEmpty ? first.at : latest.at
                let endLabel = latest.timeLabel.isEmpty ? first.timeLabel : latest.timeLabel
                let uniqueTopicIds = Set(subset.compactMap { $0.topicId }.filter { !$0.isEmpty })
                let sharedTopicId = uniqueTopicIds.count == 1 ? uniqueTopicIds.first : nil
                let sharedTopicTitle = sharedTopicId.flatMap { id in subset.first { $0.topicId == id }?.topicTitle }
                var copy = TimelineItem(
                    key: item.key,
                    seq: item.seq,
                    entryId: item.entryId,
                    kind: .activityGroup,
                    text: "",
                    at: endAt,
                    timeLabel: endLabel,
                    provider: nil,
                    model: nil,
                    toolCalls: [],
                    traceRef: nil,
                    attachmentBlobs: [],
                    threadId: subset.count == 1 ? first.threadId : nil,
                    threadTitle: subset.count == 1 ? first.title : nil,
                    threadGoal: subset.count == 1 ? first.threadGoal : nil,
                    approvalId: nil,
                    approvalStatus: nil,
                    wikiPaths: subset.flatMap(\.wikiPaths),
                    replyToEntryId: nil,
                    replyToSeq: nil,
                    replyPreview: nil,
                    topicId: sharedTopicId,
                    topicTitle: sharedTopicTitle,
                    showTopicPill: false,
                    tag: nil
                )
                copy.activityEntries = subset
                copy.activityActive = subset.contains { $0.active }
                copy.activityTimeRange = endLabel
                copy.memberSeqs = subset.flatMap { $0.memberSeqs.isEmpty ? [$0.seq] : $0.memberSeqs }
                return copy
            }
            return item
        }
    }
}

// MARK: - Concurrent / Interleaved Reply Separation Helpers

public struct ReplyAnchor: Equatable, Sendable {
    public let entryId: String
    public let seq: Int
    public let snippet: String

    public init(entryId: String, seq: Int, snippet: String) {
        self.entryId = entryId
        self.seq = seq
        self.snippet = snippet
    }

    public var label: String {
        "re: \"\(snippet)\""
    }
}

/// Returns `true` when an assistant `TimelineItem` replies to an earlier human message
/// with at least one other entry sitting in between (interleaved / concurrent reply).
public func isInterleavedReply(
    item: TimelineItem,
    at index: Int,
    in items: [TimelineItem]
) -> Bool {
    guard item.kind == .assistant,
          let targetId = item.replyToEntryId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !targetId.isEmpty,
          index >= 0,
          index < items.count
    else { return false }
    guard let targetIndex = items[..<index].lastIndex(where: { $0.entryId == targetId && $0.kind == .user }) else {
        return false
    }
    return targetIndex < index - 1
}

/// Returns `true` when a live streaming `ActiveTurn` is a concurrent fork or targets
/// a human message that is not the immediately preceding ledger entry.
public func isInterleavedReply(
    turn: ActiveTurn,
    in entries: [LedgerEntry]
) -> Bool {
    if turn.concurrentFork == true { return true }
    guard let targetId = turn.replyToEntryId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !targetId.isEmpty
    else { return false }
    let sorted = entries.sorted { $0.seq < $1.seq }
    guard let targetIndex = sorted.lastIndex(where: { $0.id == targetId && $0.role == "human" }) else {
        return false
    }
    return targetIndex < sorted.count - 1
}

/// Builds a compact 1-line quoted anchor pointing back to the target human entry for a `TimelineItem`.
public func quotedReplyAnchor(
    for item: TimelineItem,
    entries: [LedgerEntry],
    maxLength: Int = 64
) -> ReplyAnchor? {
    guard let targetId = item.replyToEntryId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !targetId.isEmpty
    else { return nil }
    if let target = entries.first(where: { $0.id == targetId }) {
        let preview = PitchforkMarkdownPlainText.preview(for: target.text, maxLength: maxLength)
        let cleaned = preview.isEmpty ? (item.replyPreview ?? "") : preview
        guard !cleaned.isEmpty else { return nil }
        return ReplyAnchor(entryId: target.id, seq: target.seq, snippet: cleaned)
    }
    guard let seq = item.replyToSeq,
          let fallback = item.replyPreview?.trimmingCharacters(in: .whitespacesAndNewlines),
          !fallback.isEmpty
    else { return nil }
    let truncated = fallback.count > maxLength
        ? String(fallback.prefix(max(1, maxLength - 1))).trimmingCharacters(in: .whitespaces) + "…"
        : fallback
    return ReplyAnchor(entryId: targetId, seq: seq, snippet: truncated)
}

/// Builds a compact 1-line quoted anchor pointing back to the target human entry for a live `ActiveTurn`.
public func quotedReplyAnchor(
    for turn: ActiveTurn,
    entries: [LedgerEntry],
    maxLength: Int = 64
) -> ReplyAnchor? {
    guard let targetId = turn.replyToEntryId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !targetId.isEmpty,
          let target = entries.first(where: { $0.id == targetId })
    else { return nil }
    let snippet = PitchforkMarkdownPlainText.preview(for: target.text, maxLength: maxLength)
    guard !snippet.isEmpty else { return nil }
    return ReplyAnchor(entryId: target.id, seq: target.seq, snippet: snippet)
}
