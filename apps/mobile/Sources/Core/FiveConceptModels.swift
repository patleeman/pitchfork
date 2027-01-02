import Foundation

// MARK: - Main View Mode & Projects

public enum MainViewMode: String, CaseIterable, Identifiable, Sendable {
    case chat
    case ledger

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .chat: return "Chat"
        case .ledger: return "Ledger"
        }
    }
}

public enum ProjectSortMode: String, CaseIterable, Identifiable, Sendable {
    case priority
    case recent

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .priority: return "Priority"
        case .recent: return "Recent"
        }
    }
}

public struct PartitionedProjects: Equatable, Sendable {
    public let active: [Topic]
    public let parked: [Topic]
    public let older: [Topic]
}

public enum ProjectPresentation {
    public static func formatCadenceShort(minutes: Int?) -> String {
        guard let minutes, minutes > 0 else { return "" }
        if minutes % 1440 == 0 {
            let days = minutes / 1440
            return days == 1 ? "1d" : "\(days)d"
        }
        if minutes % 60 == 0 {
            return "\(minutes / 60)h"
        }
        return "\(minutes)m"
    }

    public static func latestActivityISO(for topic: Topic, threads: [String: ThreadSummary]) -> String? {
        var bestISO: String?
        var bestDate = Date.distantPast
        func consider(_ iso: String?) {
            guard let iso, !iso.isEmpty, let date = PitchforkTime.parse(iso) else { return }
            if date > bestDate {
                bestDate = date
                bestISO = iso
            }
        }
        consider(topic.lastTouchedAt)
        consider(topic.updatedAt)
        for tid in topic.threadIds {
            guard let thr = threads[tid] else { continue }
            consider(thr.updatedAt)
            consider(thr.sealedAt)
            consider(thr.createdAt)
        }
        return bestISO
    }

    public enum BlurbTone: Equatable, Sendable {
        case normal
        case warning
        case muted
    }

    public static func statusBlurb(
        for topic: Topic,
        threads: [String: ThreadSummary],
        monologueEnabled: Bool? = nil
    ) -> (text: String, tone: BlurbTone) {
        let status = topic.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if status == "parked" {
            let summary = topic.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            return (summary.isEmpty ? "Put aside" : summary, .muted)
        }
        if status == "done" || status == "dropped" || status == "archived" {
            let summary = topic.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            return (summary.isEmpty ? (status == "done" ? "Done" : "Archived") : summary, .muted)
        }

        let ds = topic.effectiveDelegationState
        let runningCount = topic.threadIds.reduce(0) { acc, tid in
            guard let thr = threads[tid], thr.interactive != true, thr.sealedAt == nil else { return acc }
            return thr.typedStatus == .active || thr.typedStatus == .waitingChildren ? acc + 1 : acc
        }

        let nextAction = topic.nextAction?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let summary = topic.summary.trimmingCharacters(in: .whitespacesAndNewlines)

        if ds == .waitingOnYou {
            return (nextAction.isEmpty ? "Waiting on you" : nextAction, .warning)
        }
        if ds == .stalled {
            return (nextAction.isEmpty ? "Stalled" : nextAction, .warning)
        }
        if topic.isDelegated {
            if monologueEnabled == false { return ("Monologue paused", .warning) }
            if !nextAction.isEmpty { return (nextAction, .normal) }
            let cadence = formatCadenceShort(minutes: topic.checkIntervalMinutes)
            if !cadence.isEmpty { return ("Running, next update in \(cadence)", .normal) }
            return (summary.isEmpty ? "Delegated" : summary, .normal)
        }
        if runningCount > 0 && nextAction.isEmpty {
            return (runningCount == 1 ? "1 worker running" : "\(runningCount) workers running", .normal)
        }
        if !nextAction.isEmpty { return (nextAction, .normal) }
        if !summary.isEmpty { return (summary, .normal) }
        return ("Active", .normal)
    }

    public static func partitionAndSort(
        topics: [Topic],
        threads: [String: ThreadSummary],
        sortMode: ProjectSortMode
    ) -> PartitionedProjects {
        var active: [Topic] = []
        var parked: [Topic] = []
        var older: [Topic] = []

        for topic in topics {
            let status = topic.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if status == "done" || status == "dropped" || status == "archived" {
                older.append(topic)
            } else if status == "parked" {
                parked.append(topic)
            } else {
                active.append(topic)
            }
        }

        let compare: (Topic, Topic) -> Bool = { a, b in
            if sortMode == .priority {
                let pa = a.priority ?? 0
                let pb = b.priority ?? 0
                if pb != pa { return pa > pb }
                let wa = a.effectiveDelegationState == .waitingOnYou ? 1 : 0
                let wb = b.effectiveDelegationState == .waitingOnYou ? 1 : 0
                if wb != wa { return wa > wb }
            }
            let da = latestActivityISO(for: a, threads: threads).flatMap { PitchforkTime.parse($0) } ?? .distantPast
            let db = latestActivityISO(for: b, threads: threads).flatMap { PitchforkTime.parse($0) } ?? .distantPast
            if da != db { return da > db }
            return a.title.localizedCaseInsensitiveCompare(b.title) == .orderedAscending
        }

        active.sort(by: compare)
        parked.sort(by: compare)
        older.sort(by: compare)
        return PartitionedProjects(active: active, parked: parked, older: older)
    }
}

// MARK: - Installed Skills & Dynamic Slash Autocomplete

public struct InstalledSkill: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { slug }
    public let slug: String
    public let title: String
    public let summary: String
    public let source: String
    public let path: String?

    public init(slug: String, title: String, summary: String = "", source: String = "installed", path: String? = nil) {
        self.slug = slug
        self.title = title
        self.summary = summary
        self.source = source
        self.path = path
    }
}

public struct SlashCommandEntry: Identifiable, Sendable, Equatable {
    public var id: String { cmd }
    public let cmd: String
    public let desc: String
    public let isSkill: Bool
    public let source: String?
    public let extensionId: String?
    public let commandName: String?

    public var isExtensionCommand: Bool {
        extensionId != nil && commandName != nil
    }

    public init(
        cmd: String,
        desc: String,
        isSkill: Bool = false,
        source: String? = nil,
        extensionId: String? = nil,
        commandName: String? = nil
    ) {
        self.cmd = cmd
        self.desc = desc
        self.isSkill = isSkill
        self.source = source
        self.extensionId = extensionId
        self.commandName = commandName
    }
}

public enum ComposerSlashAutocomplete {
    public static let builtInCommands: [SlashCommandEntry] = [
        SlashCommandEntry(cmd: "/fork", desc: "Fork an interactive Branch from Main"),
        SlashCommandEntry(cmd: "/new", desc: "Seal current session and start fresh"),
        SlashCommandEntry(cmd: "/compact", desc: "Compact and start a fresh session segment"),
        SlashCommandEntry(cmd: "/thinking", desc: "Cycle reasoning level (low / medium / high / xhigh)"),
        SlashCommandEntry(cmd: "/model", desc: "Open model & reasoning picker"),
        SlashCommandEntry(cmd: "/library", desc: "Open unified Library (Pages & Designs)"),
        SlashCommandEntry(cmd: "/wiki", desc: "Open Wiki view"),
        SlashCommandEntry(cmd: "/ledger", desc: "Toggle Main Ledger view"),
        SlashCommandEntry(cmd: "/settings", desc: "Open Settings"),
        SlashCommandEntry(cmd: "/help", desc: "Show available slash commands"),
    ]

    /// Merges built-in commands, installed skills, and enabled extension commands without duplicates.
    public static func items(
        installedSkills: [InstalledSkill],
        extensions: [ExtensionManifest] = [],
        input: String
    ) -> [SlashCommandEntry] {
        guard input.hasPrefix("/"),
              !input.contains("\n"),
              !input.contains(" ")
        else { return [] }

        let prefix = input.trimmingCharacters(in: .whitespaces).lowercased()
        let builtInSet = Set(builtInCommands.map { $0.cmd.lowercased() })
        var seenDynamic = Set<String>()

        let skillEntries: [SlashCommandEntry] = installedSkills.compactMap { skill in
            let slug = skill.slug.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !slug.isEmpty else { return nil }
            let cmd = "/\(slug)"
            let lower = cmd.lowercased()
            guard !builtInSet.contains(lower), !seenDynamic.contains(lower) else { return nil }
            seenDynamic.insert(lower)
            let desc = !skill.summary.isEmpty ? skill.summary : (!skill.title.isEmpty ? skill.title : "Installed skill")
            return SlashCommandEntry(cmd: cmd, desc: desc, isSkill: true, source: skill.source)
        }

        var extEntries: [SlashCommandEntry] = []
        for ext in extensions where ext.isEnabled && (ext.loaded == true || !ext.isUserExtension) {
            for c in (ext.commands ?? []) {
                let rawName = c.name.trimmingCharacters(in: .whitespacesAndNewlines)
                    .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                guard !rawName.isEmpty else { continue }
                let cmd = "/\(rawName)"
                let lower = cmd.lowercased()
                guard !builtInSet.contains(lower), !seenDynamic.contains(lower) else { continue }
                seenDynamic.insert(lower)
                let desc = c.description.isEmpty ? ext.name : c.description
                extEntries.append(SlashCommandEntry(
                    cmd: cmd,
                    desc: desc,
                    isSkill: false,
                    source: ext.id,
                    extensionId: ext.id,
                    commandName: rawName
                ))
            }
        }

        return (builtInCommands + extEntries + skillEntries).filter {
            $0.cmd.lowercased().hasPrefix(prefix)
        }
    }
}

// MARK: - Collapsed Model + Reasoning Grouping

public struct CollapsedModelGroup: Identifiable, Sendable, Equatable {
    public var id: String { groupKey }
    public let groupKey: String
    public let baseLabel: String
    public let route: String?
    public let contextWindow: Int?
    public let reasoningLevels: [String]
    public let variantsByLevel: [String: ModelInfo]
    public let defaultModel: ModelInfo
    public let hasBakedVariants: Bool
}

public enum ModelEffortCollapser {
    private static let effortOrder = ["off", "none", "low", "medium", "high", "xhigh", "max"]
    private static let effortLabels: [String: String] = [
        "off": "Off",
        "none": "Off",
        "low": "Low",
        "medium": "Medium",
        "high": "High",
        "xhigh": "XHigh",
        "max": "Max",
    ]
    private static let brandPrefixes: [String: [String]] = [
        "claude": ["anthropic ", "claude "],
        "anthropic": ["anthropic ", "claude "],
        "codex": ["openai "],
        "openai": ["openai "],
        "antigravity": ["google "],
        "gemini": ["google "],
    ]

    public static func formatEffortLabel(_ level: String?) -> String {
        guard let level else { return "" }
        let normalized = level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return "" }
        if let known = effortLabels[normalized] { return known }
        return normalized.prefix(1).uppercased() + normalized.dropFirst()
    }

    public static func formatDisplayName(
        id rawIdInput: String,
        label rawLabelInput: String,
        providerId: String? = nil
    ) -> (label: String, route: String?) {
        let rawId = rawIdInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLabel = rawLabelInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let providerKey = providerId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

        var route: String?
        var bareId = rawId
        if let slashIdx = rawId.firstIndex(of: "/"), slashIdx > rawId.startIndex {
            let afterSlash = rawId.index(after: slashIdx)
            if afterSlash < rawId.endIndex {
                let prefix = String(rawId[..<slashIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
                bareId = String(rawId[afterSlash...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if prefix.lowercased() != providerKey {
                    route = prefix
                }
            }
        }

        var label = !rawLabel.isEmpty ? rawLabel : ModelDisplayName.format(bareId, catalogLabel: nil)

        if let slashIdx = rawId.firstIndex(of: "/") {
            let fullPrefix = String(rawId[...slashIdx])
            if label.lowercased().hasPrefix(fullPrefix.lowercased()) {
                let rest = String(label.dropFirst(fullPrefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty { label = rest }
            }
        }

        if let prefixes = brandPrefixes[providerKey] {
            let lower = label.lowercased()
            for prefix in prefixes where lower.hasPrefix(prefix) {
                let rest = String(label.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty {
                    label = rest
                    break
                }
            }
        }

        return (label, route)
    }

    /// Extracts baked reasoning effort suffix from a model label `(High)` or ID `-high`.
    public static func parseBakedEffortVariant(
        _ model: ModelInfo,
        providerId: String? = nil
    ) -> (baseLabel: String, route: String?, effort: String?) {
        let display = formatDisplayName(id: model.id, label: model.label, providerId: providerId)
        if let regex = try? NSRegularExpression(pattern: "\\s*\\((off|none|low|medium|high|xhigh|max)\\)\\s*$", options: .caseInsensitive),
           let match = regex.firstMatch(in: display.label, range: NSRange(display.label.startIndex..., in: display.label)),
           let effortRange = Range(match.range(at: 1), in: display.label),
           let fullRange = Range(match.range, in: display.label) {
            let effort = display.label[effortRange].lowercased()
            let stripped = display.label[..<fullRange.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
            return (stripped.isEmpty ? display.label : stripped, display.route, effort)
        }

        let trimmedId = model.id.trimmingCharacters(in: .whitespacesAndNewlines)
        if model.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let regex = try? NSRegularExpression(pattern: "-(off|none|low|medium|high|xhigh|max)$", options: .caseInsensitive),
           let match = regex.firstMatch(in: trimmedId, range: NSRange(trimmedId.startIndex..., in: trimmedId)),
           let effortRange = Range(match.range(at: 1), in: trimmedId),
           let fullRange = Range(match.range, in: trimmedId) {
            let effort = trimmedId[effortRange].lowercased()
            let strippedId = String(trimmedId[..<fullRange.lowerBound])
            let base = formatDisplayName(id: strippedId, label: "", providerId: providerId).label
            return (base, display.route, effort)
        }

        return (display.label, display.route, nil)
    }

    /// Collapses provider-baked effort variants (e.g. `Gemini Neon (Low / Medium / High / XHigh)`)
    /// into ONE model row driven by the single Reasoning selector.
    public static func collapse(_ models: [ModelInfo], providerId: String? = nil) -> [CollapsedModelGroup] {
        struct Builder {
            var groupKey: String
            var baseLabel: String
            var route: String?
            var contextWindow: Int?
            var reasoningLevels: [String] = []
            var variantsByLevel: [String: ModelInfo] = [:]
            var defaultModel: ModelInfo
            var hasBakedVariants: Bool
        }

        var order: [String] = []
        var builders: [String: Builder] = [:]

        let providerKey = (providerId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        func canonicalBaseId(for id: String) -> String {
            let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let regex = try? NSRegularExpression(pattern: "-(off|none|low|medium|high|xhigh|max)$", options: .caseInsensitive),
                  let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
                  let range = Range(match.range, in: trimmed)
            else {
                return trimmed.lowercased()
            }
            let stem = String(trimmed[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            return stem.isEmpty ? trimmed.lowercased() : stem.lowercased()
        }

        for model in models {
            let parsed = parseBakedEffortVariant(model, providerId: providerId)
            let exactId = model.id.trimmingCharacters(in: .whitespacesAndNewlines)
            let routeKey = parsed.route?.lowercased() ?? ""
            let baseId = canonicalBaseId(for: exactId)
            let preferredKey: String = parsed.effort != nil
                ? "\(providerKey)::\(routeKey)::effort::\(baseId)::\(parsed.baseLabel.lowercased())"
                : "\(providerKey)::\(routeKey)::id::\(exactId)"

            // Preserve case-exact IDs and loop until finding a group where the effort slot is unoccupied
            // (so 3-way case variants like `model-a-high`, `Model-A-high`, `MODEL-A-high` never overwrite).
            var groupKey = preferredKey
            if let effort = parsed.effort {
                var attempt = 0
                while let existing = builders[groupKey],
                      let occupied = existing.variantsByLevel[effort],
                      occupied.id != model.id {
                    attempt += 1
                    groupKey = attempt == 1
                        ? "\(preferredKey)::alt::\(exactId)"
                        : "\(preferredKey)::alt::\(exactId)::\(attempt)"
                }
            }

            if builders[groupKey] == nil {
                order.append(groupKey)
                builders[groupKey] = Builder(
                    groupKey: groupKey,
                    baseLabel: parsed.baseLabel,
                    route: parsed.route,
                    contextWindow: model.contextWindow,
                    defaultModel: model,
                    hasBakedVariants: parsed.effort != nil
                )
            }

            guard var b = builders[groupKey] else { continue }
            if let ctx = model.contextWindow, (b.contextWindow == nil || ctx > (b.contextWindow ?? 0)) {
                b.contextWindow = ctx
            }
            if let effort = parsed.effort {
                b.hasBakedVariants = true
                b.variantsByLevel[effort] = model
                if !b.reasoningLevels.contains(effort) {
                    b.reasoningLevels.append(effort)
                }
                if model.isDefault == true || effort == "high" || effort == "medium" {
                    if model.isDefault == true || b.defaultModel.isDefault != true {
                        b.defaultModel = model
                    }
                }
            } else if let levels = model.reasoningLevels {
                for raw in levels {
                    let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if !norm.isEmpty && !b.reasoningLevels.contains(norm) {
                        b.reasoningLevels.append(norm)
                    }
                }
                if model.isDefault == true { b.defaultModel = model }
            }
            builders[groupKey] = b
        }

        func sortRank(_ level: String) -> Int {
            effortOrder.firstIndex(of: level) ?? effortOrder.count
        }

        return order.compactMap { key in
            guard var b = builders[key] else { return nil }
            b.reasoningLevels.sort { lhs, rhs in
                let rl = sortRank(lhs)
                let rr = sortRank(rhs)
                return rl == rr ? lhs < rhs : rl < rr
            }
            return CollapsedModelGroup(
                groupKey: b.groupKey,
                baseLabel: b.baseLabel,
                route: b.route,
                contextWindow: b.contextWindow,
                reasoningLevels: b.reasoningLevels,
                variantsByLevel: b.variantsByLevel,
                defaultModel: b.defaultModel,
                hasBakedVariants: b.hasBakedVariants
            )
        }
    }

    public static func filter(_ groups: [CollapsedModelGroup], query: String) -> [CollapsedModelGroup] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return groups }
        let tokens = trimmed.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        return groups.filter { group in
            let variantIds = group.variantsByLevel.values.map(\.id)
            let parts = [group.baseLabel, group.route ?? "", group.defaultModel.id] + variantIds
            let haystack = parts.joined(separator: " ").lowercased()
            return tokens.allSatisfy { haystack.contains($0) }
        }
    }
}

// MARK: - Wiki Telemetry & Cull Batches

public struct WikiUsageStats: Codable, Sendable, Equatable, Hashable {
    public let path: String
    public let reads: Int
    public let mounts: Int
    public let hints: Int
    public let totalHits: Int
    public let lastUsedAt: String?
    public let lastKind: String?

    public init(
        path: String,
        reads: Int = 0,
        mounts: Int = 0,
        hints: Int = 0,
        totalHits: Int? = nil,
        lastUsedAt: String? = nil,
        lastKind: String? = nil
    ) {
        self.path = path
        self.reads = reads
        self.mounts = mounts
        self.hints = hints
        self.totalHits = totalHits ?? (reads + mounts + hints)
        self.lastUsedAt = lastUsedAt
        self.lastKind = lastKind
    }
}

public enum WikiCullBatchStatus: String, Codable, Sendable, Equatable {
    case running
    case pendingReview = "pending_review"
    case approved
    case rejected
    case failed

    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self))?.lowercased() ?? "pending_review"
        self = WikiCullBatchStatus(rawValue: raw) ?? .pendingReview
    }
}

public struct WikiCullProposal: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(path):\(action):\(targetPath ?? "")" }
    public let path: String
    public let action: String // "delete" | "merge" | "trim" | "promote"
    public let reason: String
    public let targetPath: String?

    public init(path: String, action: String, reason: String, targetPath: String? = nil) {
        self.path = path
        self.action = action
        self.reason = reason
        self.targetPath = targetPath
    }
}

public struct WikiCullBatch: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let status: WikiCullBatchStatus
    public let summary: String
    public let proposals: [WikiCullProposal]
    public let threadId: String?
    public let createdAt: String
    public let resolvedAt: String?

    public init(
        id: String,
        status: WikiCullBatchStatus,
        summary: String,
        proposals: [WikiCullProposal] = [],
        threadId: String? = nil,
        createdAt: String = "",
        resolvedAt: String? = nil
    ) {
        self.id = id
        self.status = status
        self.summary = summary
        self.proposals = proposals
        self.threadId = threadId
        self.createdAt = createdAt
        self.resolvedAt = resolvedAt
    }

    public static let terminalThreadStatuses: Set<String> = [
        "ready_to_land", "landed", "completed", "failed", "interrupted", "discarded"
    ]

    public static func shouldRefreshForThreadStatus(_ status: String?) -> Bool {
        guard let status = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() else {
            return false
        }
        return terminalThreadStatuses.contains(status)
    }
}

public struct WikiCullTriggerResult: Codable, Sendable, Equatable {
    public let batchId: String
    public let threadId: String
    public let status: String
    public let message: String
}

public struct WikiCullApplyResult: Codable, Sendable, Equatable {
    public let batch: WikiCullBatch
    public let deletedPaths: [String]
    public let skippedPaths: [String]
}

public struct WikiCullActionCopy: Equatable, Sendable {
    public let deleteCount: Int
    public let followUpCount: Int
    public let primaryLabel: String
    public let confirmLabel: String
    public let helperNote: String
    public let isDestructive: Bool

    private static func formatFollowUpKindLabel(for proposals: [WikiCullProposal]) -> String {
        var hasTrimOrMerge = false
        var hasPromote = false
        for prop in proposals {
            let action = prop.action.lowercased()
            if action == "promote" {
                hasPromote = true
            } else if action == "trim" || action == "merge" {
                hasTrimOrMerge = true
            }
        }
        if hasTrimOrMerge && hasPromote { return "trim/merge/promote" }
        if hasPromote { return "promote" }
        if hasTrimOrMerge { return "trim/merge" }
        return "follow-up"
    }

    public static func make(for proposals: [WikiCullProposal]) -> WikiCullActionCopy {
        let deleteCount = proposals.filter { $0.action.lowercased() == "delete" }.count
        let followUpCount = proposals.count - deleteCount
        let delWord = deleteCount == 1 ? "page" : "pages"
        let fuWord = followUpCount == 1 ? "suggestion" : "suggestions"
        let kindLabel = formatFollowUpKindLabel(for: proposals)

        if deleteCount > 0 && followUpCount > 0 {
            let stayVerb = followUpCount == 1 ? "stays" : "stay"
            return WikiCullActionCopy(
                deleteCount: deleteCount,
                followUpCount: followUpCount,
                primaryLabel: "Apply deletions (\(deleteCount))",
                confirmLabel: "Confirm delete (\(deleteCount))",
                helperNote: "Deletes \(deleteCount) \(delWord); \(followUpCount) \(kindLabel) \(fuWord) \(stayVerb) listed for follow-up.",
                isDestructive: true
            )
        }
        if deleteCount > 0 {
            return WikiCullActionCopy(
                deleteCount: deleteCount,
                followUpCount: followUpCount,
                primaryLabel: "Apply deletions (\(deleteCount))",
                confirmLabel: "Confirm delete (\(deleteCount))",
                helperNote: "Deletes \(deleteCount) \(delWord) after confirmation.",
                isDestructive: true
            )
        }
        return WikiCullActionCopy(
            deleteCount: deleteCount,
            followUpCount: followUpCount,
            primaryLabel: "Mark reviewed",
            confirmLabel: "Mark reviewed",
            helperNote: followUpCount > 0
                ? "No automatic deletions — \(followUpCount) \(kindLabel) \(fuWord) \(followUpCount == 1 ? "needs" : "need") manual follow-up."
                : "No automatic deletions in this batch.",
            isDestructive: false
        )
    }
}

public struct WikiCullApprovalInfo: Equatable, Sendable {
    public let batchId: String
    public let summary: String
    public let proposals: [WikiCullProposal]
    public let status: WikiCullBatchStatus
    public let hasLiveBatch: Bool
    public let actionCopy: WikiCullActionCopy
}

public enum WikiCullApprovalMatcher {
    private static let exactBatchIdRegex = try? NSRegularExpression(pattern: "^cull_[A-Za-z0-9]{10,}$")
    private static let legacyPrefixRegex = try? NSRegularExpression(
        pattern: "^Wiki cull audit ready for review \\((cull_[A-Za-z0-9]{10,})\\):"
    )
    private static let batchIdRegex = try? NSRegularExpression(pattern: "\\b(cull_[A-Za-z0-9]{10,})\\b")

    public static func isExactBatchId(_ text: String) -> Bool {
        guard let regex = exactBatchIdRegex else { return false }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        return regex.firstMatch(in: trimmed, range: range) != nil
    }

    public static func extractLegacyPrefixBatchId(from text: String) -> String? {
        guard let regex = legacyPrefixRegex else { return nil }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let range = NSRange(trimmed.startIndex..., in: trimmed)
        guard let match = regex.firstMatch(in: trimmed, range: range),
              let capture = Range(match.range(at: 1), in: trimmed)
        else { return nil }
        return String(trimmed[capture])
    }

    public static func extractBatchId(from text: String) -> String? {
        extractLegacyPrefixBatchId(from: text)
    }

    public static func stripBatchIds(from text: String) -> String {
        var result = text
        if let parenRegex = try? NSRegularExpression(pattern: "\\s*\\(\\s*cull_[A-Za-z0-9]{10,}\\s*\\)\\s*") {
            let range = NSRange(result.startIndex..., in: result)
            result = parenRegex.stringByReplacingMatches(in: result, range: range, withTemplate: " ")
        }
        if let bareRegex = batchIdRegex {
            let range = NSRange(result.startIndex..., in: result)
            result = bareRegex.stringByReplacingMatches(in: result, range: range, withTemplate: "")
        }
        result = result.replacingOccurrences(of: " :", with: ":")
        while result.contains("  ") {
            result = result.replacingOccurrences(of: "  ", with: " ")
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func cleanLegacySummary(from text: String) -> String {
        var cleaned = stripBatchIds(from: text)
        if let prefixRange = cleaned.range(of: "Wiki cull audit ready for review:", options: [.caseInsensitive, .anchored]) {
            cleaned.removeSubrange(prefixRange)
        }
        if let tailRegex = try? NSRegularExpression(
            pattern: "\\s*\\(\\d+\\s*proposal\\(s\\)\\)\\.\\s*Review and apply or dismiss before any file is deleted\\.?\\s*$",
            options: [.caseInsensitive]
        ) {
            let range = NSRange(cleaned.startIndex..., in: cleaned)
            cleaned = tailRegex.stringByReplacingMatches(in: cleaned, range: range, withTemplate: "")
        }
        cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? "Review suggested wiki cleanups before making changes." : cleaned
    }

    public static func resolve(
        approval: ApprovalItem,
        batches: [WikiCullBatch]
    ) -> WikiCullApprovalInfo? {
        guard approval.isQuestion, approval.isWikiCullReview else { return nil }
        let batchId = approval.rawCullBatchId ?? ""
        let liveBatch = !batchId.isEmpty ? batches.first(where: { $0.id == batchId }) : nil
        let embedded = approval.embeddedWikiCullProposals
        let sourceProposals: [WikiCullProposal] = {
            if let live = liveBatch, !live.proposals.isEmpty { return live.proposals }
            return embedded
        }()
        let proposals = sourceProposals.map { prop in
            WikiCullProposal(
                path: prop.path,
                action: prop.action,
                reason: stripBatchIds(from: prop.reason),
                targetPath: prop.targetPath
            )
        }
        let rawSummary: String = {
            if let live = liveBatch, !live.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return live.summary
            }
            if let metaSummary = approval.metadata?["summary"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !metaSummary.isEmpty {
                return metaSummary
            }
            return cleanLegacySummary(from: approval.displayTitle)
        }()
        return WikiCullApprovalInfo(
            batchId: batchId,
            summary: stripBatchIds(from: rawSummary),
            proposals: proposals,
            status: liveBatch?.status ?? .pendingReview,
            hasLiveBatch: liveBatch?.status == .pendingReview,
            actionCopy: WikiCullActionCopy.make(for: proposals)
        )
    }

    /// Pure helper controlling whether Send is enabled on a question reply input.
    public static func canSendReply(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

public enum WikiDisplayHelpers {
    /// Builds a minimal fallback `WikiTreeEntry` so deep-links work before the tree finishes loading.
    public static func fallbackEntry(for wikiPath: String) -> WikiTreeEntry {
        let normalized = wikiPath.hasPrefix("/") ? wikiPath : "/\(wikiPath)"
        return WikiTreeEntry(
            path: normalized,
            title: displayName(for: normalized),
            summary: ""
        )
    }

    /// Strips YAML frontmatter (`sources:` IDs, etc.) before rendering Markdown.
    public static func stripFrontmatter(_ raw: String) -> String {
        guard raw.hasPrefix("---") else { return raw }
        if let regex = try? NSRegularExpression(pattern: "^---[\\s\\S]*?---\\r?\\n?", options: []),
           let match = regex.firstMatch(in: raw, range: NSRange(raw.startIndex..., in: raw)),
           let range = Range(match.range, in: raw) {
            return String(raw[range.upperBound...])
        }
        return raw
    }

    /// Strips a leading `# H1` when it duplicates the metadata header title.
    public static func stripDuplicateLeadingH1(_ markdown: String, title: String) -> String {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleanTitle.isEmpty else { return markdown }
        let trimmed = markdown.drop { $0.isWhitespace || $0.isNewline }
        let str = String(trimmed)
        if let regex = try? NSRegularExpression(pattern: "^#\\s+([^\\n]+)\\n+", options: []),
           let match = regex.firstMatch(in: str, range: NSRange(str.startIndex..., in: str)),
           let headingRange = Range(match.range(at: 1), in: str),
           let fullRange = Range(match.range, in: str) {
            let heading = str[headingRange].trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if heading == cleanTitle
                || heading.hasPrefix("\(cleanTitle) (")
                || cleanTitle.hasPrefix(heading)
                || (heading.hasSuffix(" \(cleanTitle)") && heading.count <= cleanTitle.count + 24) {
                return String(str[fullRange.upperBound...])
            }
        }
        return markdown
    }

    /// Humanizes a single wiki path segment: `design-ref` -> `Design Ref`, `node_a` -> `Node A`.
    public static func humanizeSegment(_ segment: String) -> String {
        segment
            .replacingOccurrences(of: "-", with: " ")
            .replacingOccurrences(of: "_", with: " ")
            .split(separator: " ")
            .filter { !$0.isEmpty }
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
    }

    /// Human-readable display label with zero `.md` extensions or leading slashes.
    public static func displayName(for wikiPath: String, entriesByPath: [String: WikiTreeEntry] = [:]) -> String {
        if let title = entriesByPath[wikiPath]?.title.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        var clean = wikiPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if clean.lowercased().hasSuffix(".md") {
            clean = String(clean.dropLast(3))
        }
        if clean.isEmpty || clean.lowercased() == "root" {
            return "Operating Root"
        }
        let parts = clean.split(separator: "/").map(String.init)
        let last = parts.last ?? clean
        let base = (last.lowercased() == "index" && parts.count > 1) ? parts[parts.count - 2] : last
        return humanizeSegment(base)
    }

    /// Clean breadcrumb (`Projects / Pitchfork Desktop`) with zero `.md` paths.
    public static func breadcrumb(for wikiPath: String, entriesByPath: [String: WikiTreeEntry] = [:]) -> String {
        var clean = wikiPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if clean.lowercased().hasSuffix(".md") {
            clean = String(clean.dropLast(3))
        }
        if clean.isEmpty || clean.lowercased() == "root" {
            return "Operating Root"
        }
        let parts = clean.split(separator: "/").map(String.init)
        let folders = parts.dropLast().map { humanizeSegment($0) }
        let title = displayName(for: wikiPath, entriesByPath: entriesByPath)
        return folders.isEmpty ? title : (folders + [title]).joined(separator: " / ")
    }

    public static func usageSummary(_ usage: WikiUsageStats?) -> String {
        let reads = usage?.reads ?? 0
        let mounts = usage?.mounts ?? 0
        let hints = usage?.hints ?? 0
        var parts = [
            "\(reads) \(reads == 1 ? "read" : "reads")",
            "\(mounts) \(mounts == 1 ? "mount" : "mounts")",
            "\(hints) \(hints == 1 ? "hint" : "hints")",
        ]
        if let lastUsed = usage?.lastUsedAt, !lastUsed.isEmpty {
            parts.append("last read \(PitchforkTime.compactAge(since: lastUsed))")
        }
        return parts.joined(separator: " · ")
    }

    public static func visibleInvolvementBadge(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              trimmed.lowercased() != "hands-off"
        else { return nil }
        return trimmed
    }
}

// MARK: - Unified Library

public enum LibraryKindFilter: String, CaseIterable, Identifiable, Sendable {
    case all
    case page
    case design
    case ext

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .all: return "All"
        case .page: return "Pages"
        case .design: return "Designs"
        case .ext: return "Ext"
        }
    }
}

public enum LibraryViewMode: String, CaseIterable, Identifiable, Sendable {
    case list
    case grid

    public var id: String { rawValue }
}

public struct UnifiedLibraryItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(artifactKind.rawValue):\(itemId)" }
    public let itemId: String
    public let artifactKind: LibraryKindFilter // .page or .design
    public let title: String
    public let excerpt: String
    public let updatedAt: String
    public let projectIds: [String]
    public let projectLabel: String
    public let pinned: Bool
    public let screenCount: Int?

    public static func merge(
        pages: [PageSummary],
        designs: [DesignSummary],
        topics: [Topic]
    ) -> [UnifiedLibraryItem] {
        var pageProjects: [String: (ids: [String], label: String)] = [:]
        var designProjects: [String: (ids: [String], label: String)] = [:]
        for t in topics {
            for pid in t.pageIds {
                let cur = pageProjects[pid]
                pageProjects[pid] = ((cur?.ids ?? []) + [t.id], cur?.label ?? t.title)
            }
            for did in t.designIds {
                let cur = designProjects[did]
                designProjects[did] = ((cur?.ids ?? []) + [t.id], cur?.label ?? t.title)
            }
        }

        var items: [UnifiedLibraryItem] = []
        for p in pages {
            let updated = !p.updatedAt.isEmpty ? p.updatedAt : p.createdAt
            let proj = pageProjects[p.id]
            let preview = PitchforkMarkdownPlainText.preview(for: p.bodyPreview, maxLength: 140)
            items.append(UnifiedLibraryItem(
                itemId: p.id,
                artifactKind: .page,
                title: p.title.isEmpty ? "Untitled page" : p.title,
                excerpt: preview,
                updatedAt: updated,
                projectIds: proj?.ids ?? [],
                projectLabel: proj?.label ?? "",
                pinned: p.pinned,
                screenCount: nil
            ))
        }
        for d in designs {
            let proj = designProjects[d.id]
            let count = d.screens.count
            let fallback = count > 0
                ? "\(count) \(count == 1 ? "screen" : "screens")"
                : "Whiteboard canvas"
            let caption = d.screens.first?.caption ?? ""
            items.append(UnifiedLibraryItem(
                itemId: d.id,
                artifactKind: .design,
                title: d.title.isEmpty ? "Untitled design" : d.title,
                excerpt: caption.isEmpty ? fallback : PitchforkMarkdownPlainText.preview(for: caption, maxLength: 140),
                updatedAt: d.updatedAt,
                projectIds: proj?.ids ?? [],
                projectLabel: proj?.label ?? "",
                pinned: false,
                screenCount: count
            ))
        }

        items.sort { lhs, rhs in
            let dl = PitchforkTime.parse(lhs.updatedAt) ?? .distantPast
            let dr = PitchforkTime.parse(rhs.updatedAt) ?? .distantPast
            return dl > dr
        }
        return items
    }
}

// MARK: - Async Review Batch Submission

public struct ReviewNote: Identifiable, Sendable, Equatable {
    public let id: String
    public var commentId: String?
    public let artifactKind: String // "page" | "design"
    public let artifactId: String
    public let artifactTitle: String
    public var body: String
    public let quote: String?
    public let screenId: String?

    public init(
        id: String = UUID().uuidString,
        commentId: String? = nil,
        artifactKind: String,
        artifactId: String,
        artifactTitle: String,
        body: String,
        quote: String? = nil,
        screenId: String? = nil
    ) {
        self.id = id
        self.commentId = commentId
        self.artifactKind = artifactKind
        self.artifactId = artifactId
        self.artifactTitle = artifactTitle
        self.body = body
        self.quote = quote
        self.screenId = screenId
    }
}

public struct ReviewSendItemPayload: Encodable, Sendable, Equatable {
    public let artifactKind: String
    public let artifactId: String
    public let commentIds: [String]

    public init(artifactKind: String, artifactId: String, commentIds: [String]) {
        self.artifactKind = artifactKind
        self.artifactId = artifactId
        self.commentIds = commentIds
    }
}

public struct ReviewSendResult: Decodable, Sendable, Equatable {
    public let ok: Bool?
    public let reviewBatchId: String?
    public let targetThreadId: String?
    public let sentCount: Int?
    public let sentCommentIds: [String]?
    public let fallbackToMain: Bool?
}
