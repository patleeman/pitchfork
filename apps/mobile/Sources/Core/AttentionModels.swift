import Foundation

// MARK: - Unified Attention Queue Models (Slice 1/3 Contract)

public enum AttentionKind: String, Codable, Sendable, CaseIterable, Equatable {
    case decision
    case notice
    case approval
    case secret

    public var label: String {
        switch self {
        case .decision: return "Decision"
        case .notice: return "Notice"
        case .approval: return "Approval"
        case .secret: return "Secret"
        }
    }

    public var systemImage: String {
        switch self {
        case .decision: return "questionmark.circle"
        case .notice: return "bell"
        case .approval: return "checkmark.shield"
        case .secret: return "key"
        }
    }
}

public enum AttentionStatus: String, Codable, Sendable, Equatable {
    case open
    case answered
    case acknowledged
    case approved
    case denied
    case fulfilled
    case cancelled
    case expired

    public var isOpen: Bool { self == .open }
}

public enum AttentionOptionStyle: String, Codable, Sendable, Equatable {
    case primary
    case `default`
    case danger
}

public struct AttentionOption: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let label: String
    public let detail: String?
    public let style: AttentionOptionStyle?

    public init(
        id: String,
        label: String,
        detail: String? = nil,
        style: AttentionOptionStyle? = nil
    ) {
        self.id = id
        self.label = label
        self.detail = detail
        self.style = style
    }
}

public enum AttentionActionKind: String, Codable, Sendable, Equatable {
    case resumeMonologue = "resume_monologue"
    case retryThread = "retry_thread"
    case openURL = "open_url"
    case customDraft = "custom_draft"
}

public enum AttentionActionEffect: Equatable, Sendable {
    case none
    case openURL(URL)
    case draftText(String)
}

public struct AttentionAction: Codable, Sendable, Equatable {
    public let label: String
    public let kind: AttentionActionKind
    public let target: String?

    public init(label: String, kind: AttentionActionKind, target: String? = nil) {
        self.label = label
        self.kind = kind
        self.target = target
    }

    /// Returns a validated `http`/`https` URL for `.openURL` actions, rejecting unsafe schemes.
    public static func validatedWebURL(_ raw: String?) -> URL? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host,
              !host.isEmpty
        else { return nil }
        return components.url
    }

    /// Computes the client-side side effect executed after the backend acknowledges this action.
    public var clientEffect: AttentionActionEffect {
        switch kind {
        case .openURL:
            if let url = Self.validatedWebURL(target) {
                return .openURL(url)
            }
            return .none
        case .customDraft:
            if let draft = target?.trimmingCharacters(in: .whitespacesAndNewlines), !draft.isEmpty {
                return .draftText(draft)
            }
            return .none
        case .resumeMonologue, .retryThread:
            return .none
        }
    }
}

/// Secret request metadata only. Never contains secret values.
public struct AttentionSecretMeta: Codable, Sendable, Equatable {
    public let name: String
    public let envFile: String?
    public let injectThreads: Bool

    public init(name: String, envFile: String? = nil, injectThreads: Bool = false) {
        self.name = name
        self.envFile = envFile
        self.injectThreads = injectThreads
    }
}

public struct AttentionResolution: Codable, Sendable, Equatable {
    public let optionId: String?
    public let text: String?
    public let decision: String?
    public let reason: String?
    public let actor: String
    public let method: String

    public init(
        optionId: String? = nil,
        text: String? = nil,
        decision: String? = nil,
        reason: String? = nil,
        actor: String = "human",
        method: String = "manual"
    ) {
        self.optionId = optionId
        self.text = text
        self.decision = decision
        self.reason = reason
        self.actor = actor
        self.method = method
    }
}

public struct AttentionCounts: Codable, Sendable, Equatable {
    public let total: Int
    public let perTopic: [String: Int]

    public init(total: Int = 0, perTopic: [String: Int] = [:]) {
        self.total = max(0, total)
        self.perTopic = perTopic
    }
}

public struct AttentionItem: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public let kind: AttentionKind
    public let source: String
    public let threadKey: String
    public let threadId: String?
    public let segmentId: String?
    public let topicId: String?
    public let anchorEntryId: String?
    public let anchorEntrySeq: Int?
    public let title: String
    public let body: String
    public let options: [AttentionOption]?
    public let action: AttentionAction?
    public let secretMeta: AttentionSecretMeta?
    public let blocking: Bool
    public let urgent: Bool
    public let dedupeKey: String?
    public let cooldownUntil: String?
    public let occurrenceCount: Int
    public let status: AttentionStatus
    public let resolution: AttentionResolution?
    public let legacyRef: String?
    public let createdAt: String
    public let updatedAt: String
    public let resolvedAt: String?

    public var isOpen: Bool { status == .open }

    /// Approvals, secrets, and blocking decisions require explicit resolution (never `Got it`).
    public var allowsAck: Bool {
        switch kind {
        case .approval, .secret:
            return false
        case .decision:
            return !blocking
        case .notice:
            return true
        }
    }

    /// Secrets and decisions (blocking or non-blocking) can be cancelled/dismissed via `/cancel`.
    /// Approvals stay fail-closed and require Allow / Allow session / Deny.
    public var allowsCancel: Bool {
        kind == .secret || kind == .decision
    }

    /// Sending a `Discuss` tethered reply resolves `decision`/`notice`, keeping `approval`/`secret` open.
    public var discussResolvesItem: Bool {
        kind == .decision || kind == .notice
    }

    public var resolutionSummary: String? {
        guard status != .open else { return nil }
        switch status {
        case .open:
            return nil
        case .approved:
            return "Approved"
        case .denied:
            if let reason = resolution?.reason, !reason.isEmpty { return "Denied: \(reason)" }
            return "Denied"
        case .acknowledged:
            if let text = resolution?.text, !text.isEmpty { return text }
            return "Acknowledged"
        case .fulfilled:
            if let name = secretMeta?.name, !name.isEmpty { return "Secret saved: \(name)" }
            return "Secret saved"
        case .cancelled:
            if let reason = resolution?.reason, !reason.isEmpty { return "Cancelled: \(reason)" }
            return "Cancelled"
        case .expired:
            return "Expired"
        case .answered:
            if let optId = resolution?.optionId,
               let match = options?.first(where: { $0.id == optId }) {
                return "Answered: \(match.label)"
            }
            if let text = resolution?.text, !text.isEmpty {
                return "Answered: \(text)"
            }
            return "Answered"
        }
    }

    public init(
        id: String,
        kind: AttentionKind,
        source: String = "ask_human",
        threadKey: String = "main",
        threadId: String? = nil,
        segmentId: String? = nil,
        topicId: String? = nil,
        anchorEntryId: String? = nil,
        anchorEntrySeq: Int? = nil,
        title: String,
        body: String = "",
        options: [AttentionOption]? = nil,
        action: AttentionAction? = nil,
        secretMeta: AttentionSecretMeta? = nil,
        blocking: Bool = false,
        urgent: Bool = false,
        dedupeKey: String? = nil,
        cooldownUntil: String? = nil,
        occurrenceCount: Int = 1,
        status: AttentionStatus = .open,
        resolution: AttentionResolution? = nil,
        legacyRef: String? = nil,
        createdAt: String = "",
        updatedAt: String = "",
        resolvedAt: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.source = source
        self.threadKey = threadKey
        self.threadId = threadId
        self.segmentId = segmentId
        self.topicId = topicId
        self.anchorEntryId = anchorEntryId
        self.anchorEntrySeq = anchorEntrySeq
        self.title = title
        self.body = body
        self.options = options
        self.action = action
        self.secretMeta = secretMeta
        self.blocking = blocking
        self.urgent = urgent
        self.dedupeKey = dedupeKey
        self.cooldownUntil = cooldownUntil
        self.occurrenceCount = max(1, occurrenceCount)
        self.status = status
        self.resolution = resolution
        self.legacyRef = legacyRef
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.resolvedAt = resolvedAt
    }

    public func withResolved(
        status: AttentionStatus,
        resolution: AttentionResolution,
        at timestamp: String = PitchforkTime.isoString()
    ) -> AttentionItem {
        AttentionItem(
            id: id,
            kind: kind,
            source: source,
            threadKey: threadKey,
            threadId: threadId,
            segmentId: segmentId,
            topicId: topicId,
            anchorEntryId: anchorEntryId,
            anchorEntrySeq: anchorEntrySeq,
            title: title,
            body: body,
            options: options,
            action: action,
            secretMeta: secretMeta,
            blocking: blocking,
            urgent: urgent,
            dedupeKey: dedupeKey,
            cooldownUntil: cooldownUntil,
            occurrenceCount: occurrenceCount,
            status: status,
            resolution: resolution,
            legacyRef: legacyRef,
            createdAt: createdAt,
            updatedAt: timestamp,
            resolvedAt: timestamp
        )
    }
}

public struct AttentionQueueResponse: Codable, Sendable, Equatable {
    public let items: [AttentionItem]
    public let total: Int
    public let perTopic: [String: Int]

    public var counts: AttentionCounts {
        AttentionCounts(total: total, perTopic: perTopic)
    }

    public init(items: [AttentionItem] = [], total: Int? = nil, perTopic: [String: Int] = [:]) {
        self.items = items
        self.total = total ?? items.filter(\.isOpen).count
        self.perTopic = perTopic
    }
}

public struct AttentionMutationResponse: Codable, Sendable, Equatable {
    public let item: AttentionItem
    public let counts: AttentionCounts?
    public let summary: String?

    public init(item: AttentionItem, counts: AttentionCounts? = nil, summary: String? = nil) {
        self.item = item
        self.counts = counts
        self.summary = summary
    }
}

// MARK: - Ordering & Project Scoping

public enum AttentionQueueOrdering: Sendable {
    /// Orders open attention items with urgent items first, then oldest `createdAt` (stable `id` tiebreaker).
    public static func orderedOpen(_ items: [AttentionItem]) -> [AttentionItem] {
        items
            .filter(\.isOpen)
            .sorted { lhs, rhs in
                if lhs.urgent != rhs.urgent { return lhs.urgent && !rhs.urgent }
                if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
                return lhs.id < rhs.id
            }
    }

    /// Filters ordered open items by active Project scope while reporting how many remain open elsewhere.
    public static func scoped(
        items: [AttentionItem],
        selectedTopicIds: [String]
    ) -> (visible: [AttentionItem], otherProjectsCount: Int) {
        let ordered = orderedOpen(items)
        let activeIds = Set(selectedTopicIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        guard !activeIds.isEmpty else {
            return (visible: ordered, otherProjectsCount: 0)
        }
        let matching = ordered.filter { item in
            guard let tid = item.topicId, !tid.isEmpty else { return false }
            return activeIds.contains(tid)
        }
        return (visible: matching, otherProjectsCount: max(0, ordered.count - matching.count))
    }

    /// Computes per-topic counts for open items locally (used in Demo mode or optimistic updates).
    public static func countByTopic(_ items: [AttentionItem]) -> AttentionCounts {
        let open = items.filter(\.isOpen)
        var perTopic: [String: Int] = [:]
        for item in open {
            if let tid = item.topicId, !tid.isEmpty {
                perTopic[tid, default: 0] += 1
            }
        }
        return AttentionCounts(total: open.count, perTopic: perTopic)
    }
}
