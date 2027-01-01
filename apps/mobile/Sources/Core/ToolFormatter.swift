import Foundation

public enum ToolCategory: String, Sendable {
    case read, edit, shell, worker, wiki, page, design, search, topic, tool

    public var sfSymbol: String {
        switch self {
        case .read: return "doc.text"
        case .edit: return "pencil"
        case .shell: return "terminal"
        case .worker: return "arrow.branch"
        case .wiki: return "books.vertical"
        case .page: return "doc.richtext"
        case .design: return "rectangle.3.group"
        case .search: return "magnifyingglass"
        case .topic: return "tag"
        case .tool: return "wrench.and.screwdriver"
        }
    }

    var verb: String {
        switch self {
        case .read: return "Read"
        case .edit: return "Edited"
        case .shell: return "Ran"
        case .worker: return "Checked"
        case .wiki: return "Updated"
        case .page: return "Edited"
        case .design: return "Updated"
        case .search: return "Searched"
        case .topic: return "Updated"
        case .tool: return "Ran"
        }
    }

    var nouns: (singular: String, plural: String) {
        switch self {
        case .read: return ("file", "files")
        case .edit: return ("file", "files")
        case .shell: return ("command", "commands")
        case .worker: return ("worker", "workers")
        case .wiki: return ("wiki page", "wiki pages")
        case .page: return ("page", "pages")
        case .design: return ("design", "designs")
        case .search: return ("search", "searches")
        case .topic: return ("topic", "topics")
        case .tool: return ("tool", "tools")
        }
    }
}

public struct ToolDescriptor: Sendable, Equatable {
    public let label: String
    public let category: ToolCategory
    public var sfSymbol: String { category.sfSymbol }
}

public enum ToolEntityTarget: Sendable, Equatable {
    case thread(id: String, title: String)
    case page(id: String, title: String)
    case design(id: String, title: String)
    case topic(id: String, title: String)

    public var id: String {
        switch self {
        case .thread(let id, _), .page(let id, _), .design(let id, _), .topic(let id, _):
            return id
        }
    }

    public var title: String {
        switch self {
        case .thread(_, let title), .page(_, let title), .design(_, let title), .topic(_, let title):
            return title
        }
    }
}

public struct ToolEntityIndex: Sendable {
    public let threads: [String: String]
    public let pages: [String: String]
    public let designs: [String: String]
    public let topics: [String: String]

    public init(
        threads: [String: String] = [:],
        pages: [String: String] = [:],
        designs: [String: String] = [:],
        topics: [String: String] = [:]
    ) {
        self.threads = threads
        self.pages = pages
        self.designs = designs
        self.topics = topics
    }

    public func resolve(id rawId: String) -> ToolEntityTarget? {
        let trimmed = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.hasSuffix("…") || trimmed.hasSuffix("...") {
            let prefix = trimmed.hasSuffix("…")
                ? String(trimmed.dropLast())
                : String(trimmed.dropLast(3))
            guard prefix.count >= 10 else { return nil }
            return resolveUniquePrefix(prefix)
        }

        if let kind = MarkdownEntityKind.from(entityId: trimmed),
           let target = resolve(kind: kind, id: trimmed) {
            return target
        }

        for kind in MarkdownEntityKind.allCases {
            if let target = resolve(kind: kind, id: trimmed) {
                return target
            }
        }
        return nil
    }

    private func resolve(kind: MarkdownEntityKind, id: String) -> ToolEntityTarget? {
        switch kind {
        case .thread:
            return cleanTitle(threads[id]).map { .thread(id: id, title: $0) }
        case .page:
            return cleanTitle(pages[id]).map { .page(id: id, title: $0) }
        case .design:
            return cleanTitle(designs[id]).map { .design(id: id, title: $0) }
        case .topic:
            return cleanTitle(topics[id]).map { .topic(id: id, title: $0) }
        }
    }

    private func resolveUniquePrefix(_ prefix: String) -> ToolEntityTarget? {
        func uniqueMatch(in map: [String: String]) -> (String, String)? {
            let matches = map.filter { $0.key.hasPrefix(prefix) && cleanTitle($0.value) != nil }
            guard matches.count == 1, let match = matches.first, let title = cleanTitle(match.value) else {
                return nil
            }
            return (match.key, title)
        }

        guard let kind = MarkdownEntityKind.from(entityId: prefix) else { return nil }
        switch kind {
        case .thread:
            return uniqueMatch(in: threads).map { .thread(id: $0.0, title: $0.1) }
        case .page:
            return uniqueMatch(in: pages).map { .page(id: $0.0, title: $0.1) }
        case .design:
            return uniqueMatch(in: designs).map { .design(id: $0.0, title: $0.1) }
        case .topic:
            return uniqueMatch(in: topics).map { .topic(id: $0.0, title: $0.1) }
        }
    }

    private func cleanTitle(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

public struct ResolvedToolRow: Sendable, Equatable {
    public let descriptor: ToolDescriptor
    public let subject: String?
    public let detail: String?
    public let target: ToolEntityTarget?
    public let durationText: String?

    public init(
        descriptor: ToolDescriptor,
        subject: String?,
        detail: String?,
        target: ToolEntityTarget?,
        durationText: String?
    ) {
        self.descriptor = descriptor
        self.subject = subject
        self.detail = detail
        self.target = target
        self.durationText = durationText
    }
}

/// Swift port of Desktop's `tool-format.ts`: strips MCP/provider prefixes,
/// maps tool names to clean verbs + SF Symbols, resolves entity IDs to titles,
/// strips raw/truncated JSON payloads, and summarizes tool runs.
public enum ToolFormatter: Sendable {
    private static let exactLabels: [String: ToolDescriptor] = [
        "thread_fork": ToolDescriptor(label: "Started worker", category: .worker),
        "thread_read": ToolDescriptor(label: "Inspected worker", category: .worker),
        "thread_list": ToolDescriptor(label: "Checked workers", category: .worker),
        "thread_land": ToolDescriptor(label: "Landed worker", category: .worker),
        "thread_discard": ToolDescriptor(label: "Discarded worker", category: .worker),
        "thread_send": ToolDescriptor(label: "Messaged worker", category: .worker),
        "thread_steer": ToolDescriptor(label: "Steered worker", category: .worker),
        "thread_wait": ToolDescriptor(label: "Watched worker", category: .worker),
        "thread_peers": ToolDescriptor(label: "Checked workers", category: .worker),
        "topics_upsert": ToolDescriptor(label: "Updated topic", category: .topic),
        "topics_close": ToolDescriptor(label: "Closed topic", category: .topic),
        "topics_list": ToolDescriptor(label: "Checked topics", category: .topic),
        "pages_create": ToolDescriptor(label: "Created page", category: .page),
        "pages_edit": ToolDescriptor(label: "Edited page", category: .page),
        "pages_read": ToolDescriptor(label: "Read page", category: .page),
        "designs_create": ToolDescriptor(label: "Created design", category: .design),
        "designs_write_screen": ToolDescriptor(label: "Updated design", category: .design),
        "designs_read": ToolDescriptor(label: "Read design", category: .design),
        "workbench_open": ToolDescriptor(label: "Opened in Workbench", category: .tool),
        "workbench_state": ToolDescriptor(label: "Checked Workbench", category: .tool),
        "ledger_read": ToolDescriptor(label: "Read ledger", category: .read),
        "inbox_list": ToolDescriptor(label: "Checked inbox", category: .read),
        "inbox_resolve": ToolDescriptor(label: "Resolved inbox", category: .edit),
        "host_exec": ToolDescriptor(label: "Ran on host", category: .shell),
        "wiki_propose": ToolDescriptor(label: "Updated wiki", category: .wiki),
        "wiki_read": ToolDescriptor(label: "Read wiki", category: .wiki),
        "wiki_node": ToolDescriptor(label: "Read wiki", category: .wiki),
        "wiki_lint": ToolDescriptor(label: "Linted wiki", category: .wiki),
        "read_file": ToolDescriptor(label: "Read", category: .read),
        "read": ToolDescriptor(label: "Read", category: .read),
        "view_file": ToolDescriptor(label: "Read", category: .read),
        "edit_file": ToolDescriptor(label: "Edited", category: .edit),
        "edit": ToolDescriptor(label: "Edited", category: .edit),
        "write_file": ToolDescriptor(label: "Wrote", category: .edit),
        "apply_patch": ToolDescriptor(label: "Patched", category: .edit),
        "run_command": ToolDescriptor(label: "Ran", category: .shell),
        "bash": ToolDescriptor(label: "Ran", category: .shell),
        "shell": ToolDescriptor(label: "Ran", category: .shell),
        "exec": ToolDescriptor(label: "Ran", category: .shell),
        "search": ToolDescriptor(label: "Searched", category: .search),
        "web_search": ToolDescriptor(label: "Searched", category: .search),
        "search_timeline": ToolDescriptor(label: "Searched", category: .search),
        "call_mcp_tool": ToolDescriptor(label: "Used tool", category: .tool),
    ]

    private struct SummaryBucket: Hashable {
        let verb: String
        let singular: String
        let plural: String
        let uncounted: Bool
    }

    private static let exactSummaryBuckets: [String: SummaryBucket] = [
        "thread_fork": SummaryBucket(verb: "Started", singular: "worker", plural: "workers", uncounted: false),
        "thread_read": SummaryBucket(verb: "Checked", singular: "worker", plural: "workers", uncounted: false),
        "thread_list": SummaryBucket(verb: "Checked", singular: "worker", plural: "workers", uncounted: false),
        "thread_peers": SummaryBucket(verb: "Checked", singular: "worker", plural: "workers", uncounted: false),
        "thread_land": SummaryBucket(verb: "Landed", singular: "worker", plural: "workers", uncounted: false),
        "thread_discard": SummaryBucket(verb: "Discarded", singular: "worker", plural: "workers", uncounted: false),
        "thread_send": SummaryBucket(verb: "Messaged", singular: "worker", plural: "workers", uncounted: false),
        "thread_steer": SummaryBucket(verb: "Steered", singular: "worker", plural: "workers", uncounted: false),
        "thread_wait": SummaryBucket(verb: "Watched", singular: "worker", plural: "workers", uncounted: false),
        "topics_upsert": SummaryBucket(verb: "Updated", singular: "topic", plural: "topics", uncounted: false),
        "topics_close": SummaryBucket(verb: "Closed", singular: "topic", plural: "topics", uncounted: false),
        "topics_list": SummaryBucket(verb: "Checked", singular: "topic", plural: "topics", uncounted: false),
        "pages_create": SummaryBucket(verb: "Created", singular: "page", plural: "pages", uncounted: false),
        "pages_edit": SummaryBucket(verb: "Edited", singular: "page", plural: "pages", uncounted: false),
        "pages_read": SummaryBucket(verb: "Read", singular: "page", plural: "pages", uncounted: false),
        "designs_create": SummaryBucket(verb: "Created", singular: "design", plural: "designs", uncounted: false),
        "designs_write_screen": SummaryBucket(verb: "Updated", singular: "design", plural: "designs", uncounted: false),
        "designs_read": SummaryBucket(verb: "Read", singular: "design", plural: "designs", uncounted: false),
        "wiki_read": SummaryBucket(verb: "Read", singular: "wiki page", plural: "wiki pages", uncounted: false),
        "wiki_node": SummaryBucket(verb: "Read", singular: "wiki page", plural: "wiki pages", uncounted: false),
        "wiki_propose": SummaryBucket(verb: "Updated", singular: "wiki page", plural: "wiki pages", uncounted: false),
        "wiki_lint": SummaryBucket(verb: "Linted", singular: "wiki page", plural: "wiki pages", uncounted: false),
        "workbench_open": SummaryBucket(verb: "Opened", singular: "Workbench", plural: "Workbench", uncounted: true),
        "workbench_state": SummaryBucket(verb: "Checked", singular: "Workbench", plural: "Workbench", uncounted: true),
        "ledger_read": SummaryBucket(verb: "Read", singular: "ledger", plural: "ledger", uncounted: true),
        "inbox_list": SummaryBucket(verb: "Checked", singular: "inbox", plural: "inbox", uncounted: true),
        "inbox_resolve": SummaryBucket(verb: "Resolved", singular: "inbox item", plural: "inbox items", uncounted: false),
        "host_exec": SummaryBucket(verb: "Ran", singular: "host command", plural: "host commands", uncounted: false),
        "call_mcp_tool": SummaryBucket(verb: "Used", singular: "tool", plural: "tools", uncounted: false),
    ]

    private static let mcpInnerToolKeys = [
        "ToolName", "toolName", "tool_name", "tool",
    ]

    private static let humanDetailKeys = [
        "title", "landSummary", "summary", "status", "path", "error", "message",
    ]

    private static let entityIDKeys = [
        "threadId", "thread_id", "pageId", "page_id",
        "designId", "design_id", "topicId", "topic_id", "id",
    ]

    public static func stripPrefixes(_ rawName: String) -> String {
        var name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.hasPrefix("default_api:") {
            name = String(name.dropFirst("default_api:".count))
        }
        // mcp__<server>__<tool>
        if let range = name.range(of: #"^mcp__[^_]+__"#, options: .regularExpression) {
            name.removeSubrange(range)
        }
        // mcp_<seg>_<seg>_<tool> (e.g. mcp_pitchfork_pitchfork_)
        if let range = name.range(of: #"^mcp_([A-Za-z0-9-]+)_\1_"#, options: .regularExpression) {
            name.removeSubrange(range)
        }
        // mcp_<server>_<tool>
        if let range = name.range(of: #"^mcp_[A-Za-z0-9-]+_"#, options: .regularExpression) {
            name.removeSubrange(range)
        }
        return name
    }

    public static func humanize(_ rawName: String) -> ToolDescriptor {
        let bare = stripPrefixes(rawName)
        if let exact = exactLabels[bare] {
            return exact
        }
        let category = categoryFor(bare)
        let label = bare
            .split { $0 == "_" || $0 == " " }
            .filter { !$0.isEmpty }
            .map { part in
                let first = part.prefix(1).uppercased()
                return first + part.dropFirst()
            }
            .joined(separator: " ")
        return ToolDescriptor(label: label.isEmpty ? "Tool" : label, category: category)
    }

    public static func isRawEntityID(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.range(of: #"^(?:thr|pg|dsn|top)_[A-Za-z0-9_-]+(?:…|\.\.\.)?$"#, options: .regularExpression) != nil
    }

    public static func sanitizeSubject(_ raw: String, maxLength: Int = 88) -> String {
        extractHumanDetail(from: raw, excludingTitle: nil, maxLength: maxLength) ?? ""
    }

    /// Extracts a concise human-readable detail from a raw or truncated tool summary.
    /// Never returns raw JSON blobs or bare entity ULIDs.
    public static func extractHumanDetail(
        from rawSummary: String,
        excludingTitle: String? = nil,
        maxLength: Int = 88
    ) -> String? {
        let trimmed = rawSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let normalizedExcluded = excludingTitle.flatMap { normalizeForComparison($0) }

        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") {
            if let data = trimmed.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data, options: []) {
                if let candidate = pickHumanField(from: json, excludingNormalized: normalizedExcluded, maxLength: maxLength) {
                    return candidate
                }
                return nil
            }
            // Resilient regex scan for truncated / malformed JSON payloads.
            return scanTruncatedJSON(trimmed, excludingNormalized: normalizedExcluded, maxLength: maxLength)
        }

        if isRawEntityID(trimmed) {
            return nil
        }

        let cleaned = cleanText(trimmed, maxLength: maxLength)
        guard !cleaned.isEmpty,
              !cleaned.hasPrefix("{"),
              !cleaned.hasPrefix("["),
              !isRedundant(cleaned, withNormalized: normalizedExcluded)
        else { return nil }
        return cleaned
    }

    public static func resolveRow(
        name: String,
        label: String? = nil,
        summary: String? = nil,
        durationMs: Double? = nil,
        entities: ToolEntityIndex? = nil
    ) -> ResolvedToolRow {
        let bareName = stripPrefixes(name)
        var effectiveLabel = label
        let descriptor: ToolDescriptor = {
            if bareName == "call_mcp_tool",
               let inner = extractInnerMCPToolName(from: label, summary: summary) {
                if let rawLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines),
                   stripPrefixes(rawLabel) == stripPrefixes(inner) {
                    effectiveLabel = nil
                }
                return humanize(inner)
            }
            return humanize(name)
        }()
        let target = resolveEntityTarget(label: effectiveLabel, summary: summary, entities: entities)

        var subject: String?
        if let target {
            subject = cleanText(target.title, maxLength: 88)
        } else if let rawLabel = effectiveLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !rawLabel.isEmpty {
            if !isRawEntityID(rawLabel), !rawLabel.hasPrefix("{"), !rawLabel.hasPrefix("[") {
                subject = extractHumanDetail(from: rawLabel)
            }
        }

        var detail: String?
        if let rawSummary = summary {
            if subject == nil {
                // Promote extracted human text (e.g. JSON "title") into the primary subject when no label resolved.
                subject = extractHumanDetail(from: rawSummary)
            } else {
                detail = extractHumanDetail(from: rawSummary, excludingTitle: subject)
            }
        }

        let durationText: String? = {
            guard let ms = durationMs, ms >= 500 else { return nil }
            let formatted = formatDuration(ms: ms)
            return formatted == "0s" ? nil : formatted
        }()

        return ResolvedToolRow(
            descriptor: descriptor,
            subject: subject,
            detail: detail,
            target: target,
            durationText: durationText
        )
    }

    public static func formatDuration(ms: Double) -> String {
        if ms < 60_000 {
            let seconds = ms / 1000.0
            if seconds >= 10 {
                return "\(Int(round(seconds)))s"
            }
            let tenths = round(seconds * 10) / 10
            return tenths.truncatingRemainder(dividingBy: 1) == 0 ? "\(Int(tenths))s" : String(format: "%.1fs", tenths)
        }
        let minutes = Int(ms / 60_000)
        let rest = Int(round((ms.truncatingRemainder(dividingBy: 60_000)) / 1000.0))
        return rest > 0 ? "\(minutes)m \(rest)s" : "\(minutes)m"
    }

    public static func summarize(_ tools: [CompactToolCall], durationMs: Double? = nil) -> String {
        var order: [SummaryBucket] = []
        var counts: [SummaryBucket: Int] = [:]
        for tool in tools {
            var bare = stripPrefixes(tool.name)
            if bare == "call_mcp_tool",
               let inner = extractInnerMCPToolName(from: tool.label, summary: tool.summary) {
                bare = stripPrefixes(inner)
            }
            let bucket: SummaryBucket
            if let exact = exactSummaryBuckets[bare] {
                bucket = exact
            } else {
                let cat = humanize(bare).category
                bucket = SummaryBucket(verb: cat.verb, singular: cat.nouns.singular, plural: cat.nouns.plural, uncounted: false)
            }
            if counts[bucket] == nil { order.append(bucket) }
            counts[bucket, default: 0] += 1
        }
        var parts: [String] = []
        for (idx, bucket) in order.enumerated() {
            let count = counts[bucket] ?? 0
            let verb = idx == 0 ? bucket.verb : bucket.verb.prefix(1).lowercased() + bucket.verb.dropFirst()
            if bucket.uncounted {
                parts.append("\(verb) \(bucket.singular)")
            } else {
                let noun = count == 1 ? bucket.singular : bucket.plural
                parts.append("\(verb) \(count) \(noun)")
            }
        }
        var out = parts.prefix(3).joined(separator: ", ")
        if parts.count > 3 {
            out += " +\(parts.count - 3) more"
        }
        if out.isEmpty {
            out = "Ran 0 tools"
        }
        let total = durationMs ?? tools.reduce(0) { $0 + ($1.durationMs ?? 0) }
        if total >= 500 {
            out += " · \(formatDuration(ms: total))"
        }
        return out
    }

    // MARK: - Private Helpers

    private static func isValidMCPToolIdentifier(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 96, !isRawEntityID(trimmed) else { return false }
        let bare = stripPrefixes(trimmed)
        guard !bare.isEmpty, bare != "call_mcp_tool" else { return false }
        return trimmed.range(of: #"^[A-Za-z][A-Za-z0-9_.:/-]*$"#, options: .regularExpression) != nil
    }

    private static func extractInnerMCPToolName(from label: String?, summary: String?) -> String? {
        if let rawSummary = summary?.trimmingCharacters(in: .whitespacesAndNewlines),
           rawSummary.hasPrefix("{") || rawSummary.hasPrefix("[") {
            if let data = rawSummary.data(using: .utf8),
               let json = try? JSONSerialization.jsonObject(with: data, options: []),
               let found = pickInnerMCPToolName(from: json) {
                return found
            }
            for key in mcpInnerToolKeys + ["name"] {
                let pattern = #""\#(key)"\s*:\s*"([A-Za-z][A-Za-z0-9_.:/-]{1,95})""#
                if let match = firstRegexCapture(pattern: pattern, in: rawSummary),
                   isValidMCPToolIdentifier(match) {
                    return match
                }
            }
        }
        if let rawLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines),
           isValidMCPToolIdentifier(rawLabel) {
            let bare = stripPrefixes(rawLabel)
            if exactLabels[bare] != nil || rawLabel.contains("_") || rawLabel.contains(":") {
                return rawLabel
            }
        }
        return nil
    }

    private static func pickInnerMCPToolName(from value: Any, depth: Int = 0) -> String? {
        guard depth <= 2 else { return nil }
        if let dict = value as? [String: Any] {
            for key in mcpInnerToolKeys {
                if let raw = dict[key] as? String, isValidMCPToolIdentifier(raw) {
                    return raw.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            }
            if let raw = dict["name"] as? String, isValidMCPToolIdentifier(raw) {
                return raw.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            for child in dict.values where child is [String: Any] || child is [Any] {
                if let nested = pickInnerMCPToolName(from: child, depth: depth + 1) {
                    return nested
                }
            }
        } else if let array = value as? [Any], let first = array.first {
            return pickInnerMCPToolName(from: first, depth: depth + 1)
        }
        return nil
    }

    private static func resolveEntityTarget(
        label: String?,
        summary: String?,
        entities: ToolEntityIndex?
    ) -> ToolEntityTarget? {
        guard let entities else { return nil }

        if let rawLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines),
           isRawEntityID(rawLabel),
           let resolved = entities.resolve(id: rawLabel) {
            return resolved
        }

        if let rawSummary = summary?.trimmingCharacters(in: .whitespacesAndNewlines), !rawSummary.isEmpty {
            if isRawEntityID(rawSummary), let resolved = entities.resolve(id: rawSummary) {
                return resolved
            }
            if rawSummary.hasPrefix("{") || rawSummary.hasPrefix("[") {
                if let extractedId = extractEntityID(fromJSONText: rawSummary),
                   let resolved = entities.resolve(id: extractedId) {
                    return resolved
                }
            }
        }

        return nil
    }

    private static func extractEntityID(fromJSONText text: String) -> String? {
        if let data = text.data(using: .utf8),
           let json = try? JSONSerialization.jsonObject(with: data, options: []),
           let id = pickEntityID(from: json) {
            return id
        }
        let keysPattern = entityIDKeys.joined(separator: "|")
        let pattern = #""(?:\#(keysPattern))"\s*:\s*"((?:thr|pg|dsn|top)_[A-Za-z0-9_-]+(?:…|\.\.\.)?)""#
        if let value = firstRegexCapture(pattern: pattern, in: text) {
            return value
        }
        // Handle truncated entity ID value right at the end of a clipped JSON string.
        let truncatedPattern = #""(?:\#(keysPattern))"\s*:\s*"((?:thr|pg|dsn|top)_[A-Za-z0-9_-]{8,})(?:…|\.\.\.)?$"#
        if let value = firstRegexCapture(pattern: truncatedPattern, in: text) {
            return value + "…"
        }
        return nil
    }

    private static func pickEntityID(from value: Any, depth: Int = 0) -> String? {
        guard depth <= 2 else { return nil }
        if let dict = value as? [String: Any] {
            for key in entityIDKeys {
                if let raw = dict[key] as? String, isRawEntityID(raw) {
                    return raw
                }
            }
            for child in dict.values {
                if let nested = pickEntityID(from: child, depth: depth + 1) {
                    return nested
                }
            }
        } else if let array = value as? [Any], let first = array.first {
            return pickEntityID(from: first, depth: depth + 1)
        }
        return nil
    }

    private static func pickHumanField(
        from value: Any,
        excludingNormalized: String?,
        maxLength: Int,
        depth: Int = 0
    ) -> String? {
        guard depth <= 2 else { return nil }
        if let dict = value as? [String: Any] {
            for key in humanDetailKeys {
                guard let raw = dict[key] as? String else { continue }
                if let accepted = acceptCandidate(raw, excludingNormalized: excludingNormalized, maxLength: maxLength) {
                    return accepted
                }
            }
            for child in dict.values where child is [String: Any] || child is [Any] {
                if let nested = pickHumanField(
                    from: child,
                    excludingNormalized: excludingNormalized,
                    maxLength: maxLength,
                    depth: depth + 1
                ) {
                    return nested
                }
            }
        } else if let array = value as? [Any], let first = array.first {
            return pickHumanField(from: first, excludingNormalized: excludingNormalized, maxLength: maxLength, depth: depth + 1)
        }
        return nil
    }

    private static func scanTruncatedJSON(
        _ text: String,
        excludingNormalized: String?,
        maxLength: Int
    ) -> String? {
        // First pass: look for complete quoted string values for allowed human fields.
        for key in humanDetailKeys {
            let pattern = #""\#(key)"\s*:\s*"((?:[^"\\]|\\.)*)""#
            for rawMatch in allRegexCaptures(pattern: pattern, in: text) {
                let unescaped = unescapeJSONString(rawMatch)
                if let accepted = acceptCandidate(unescaped, excludingNormalized: excludingNormalized, maxLength: maxLength) {
                    return accepted
                }
            }
        }
        // Second pass: if a human field's quoted value was clipped at the end of the buffer, extract it cleanly.
        for key in humanDetailKeys {
            let pattern = #""\#(key)"\s*:\s*"([^"{}\[\]]+)$"#
            if let rawMatch = firstRegexCapture(pattern: pattern, in: text) {
                let stripped = rawMatch
                    .replacingOccurrences(of: #"(?:…|\.\.\.)+$"#, with: "", options: .regularExpression)
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                guard stripped.count >= 3, !stripped.contains("\":") else { continue }
                let unescaped = unescapeJSONString(stripped)
                let withEllipsis = unescaped.hasSuffix("…") ? unescaped : "\(unescaped)…"
                if let accepted = acceptCandidate(withEllipsis, excludingNormalized: excludingNormalized, maxLength: maxLength) {
                    return accepted
                }
            }
        }
        return nil
    }

    private static func acceptCandidate(
        _ raw: String,
        excludingNormalized: String?,
        maxLength: Int
    ) -> String? {
        let cleaned = cleanText(raw, maxLength: maxLength)
        guard !cleaned.isEmpty,
              !cleaned.hasPrefix("{"),
              !cleaned.hasPrefix("["),
              !isRawEntityID(cleaned),
              !isRedundant(cleaned, withNormalized: excludingNormalized)
        else { return nil }
        return cleaned
    }

    private static func cleanText(_ raw: String, maxLength: Int) -> String {
        var out = raw.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        out = out.replacingOccurrences(of: #"\berror\b(\s+error\b)+"#, with: "error", options: [.regularExpression, .caseInsensitive])
        if out.count > maxLength {
            let cut = out.prefix(max(1, maxLength - 1)).trimmingCharacters(in: .whitespaces)
            out = "\(cut)…"
        }
        return out
    }

    private static func normalizeForComparison(_ text: String) -> String? {
        let normalized = text
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "…"))
            .lowercased()
        return normalized.isEmpty ? nil : normalized
    }

    private static func isRedundant(_ candidate: String, withNormalized excluded: String?) -> Bool {
        guard let excluded, let norm = normalizeForComparison(candidate) else { return false }
        return norm == excluded
    }

    private static func unescapeJSONString(_ raw: String) -> String {
        var out = raw
        out = out.replacingOccurrences(of: "\\\"", with: "\"")
        out = out.replacingOccurrences(of: "\\n", with: " ")
        out = out.replacingOccurrences(of: "\\r", with: " ")
        out = out.replacingOccurrences(of: "\\t", with: " ")
        out = out.replacingOccurrences(of: "\\/", with: "/")
        out = out.replacingOccurrences(of: "\\\\", with: "\\")
        return out
    }

    private static func firstRegexCapture(pattern: String, in text: String) -> String? {
        allRegexCaptures(pattern: pattern, in: text).first
    }

    private static func allRegexCaptures(pattern: String, in text: String) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return [] }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.matches(in: text, options: [], range: range).compactMap { match in
            guard match.numberOfRanges >= 2,
                  let captureRange = Range(match.range(at: 1), in: text)
            else { return nil }
            return String(text[captureRange])
        }
    }

    private static func categoryFor(_ name: String) -> ToolCategory {
        if let kind = MarkdownEntityKind.from(entityId: name) {
            switch kind {
            case .thread: return .worker
            case .page: return .page
            case .design: return .design
            case .topic: return .topic
            }
        }
        if name.hasPrefix("thread_") || name.hasPrefix("worker") { return .worker }
        if name.hasPrefix("wiki") { return .wiki }
        if name.hasPrefix("design") { return .design }
        if name.hasPrefix("page") { return .page }
        if name.hasPrefix("topic") { return .topic }
        if name.range(of: #"(read|view|list|get|inspect|cat)"#, options: .regularExpression) != nil { return .read }
        if name.range(of: #"(edit|write|patch|create|update|delete|remove)"#, options: .regularExpression) != nil { return .edit }
        if name.range(of: #"(run|exec|bash|shell|command)"#, options: .regularExpression) != nil { return .shell }
        if name.contains("search") { return .search }
        return .tool
    }
}

extension PitchforkStore {
    @MainActor
    var toolEntityIndex: ToolEntityIndex {
        var threadTitles = threadsById.mapValues(\.title)
        var topicTitles = Dictionary(topics.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
        for cached in topicHubCache.values {
            if topicTitles[cached.topic.id] == nil {
                topicTitles[cached.topic.id] = cached.topic.title
            }
            for thread in cached.threads where threadTitles[thread.id] == nil {
                threadTitles[thread.id] = thread.title
            }
        }
        for item in statusBoard.recentlyDone {
            if item.kind == "thread",
               (item.children?.isEmpty ?? true),
               let tid = item.threadId, !tid.isEmpty,
               threadTitles[tid] == nil {
                threadTitles[tid] = item.title
            }
            if let topId = item.topicId, !topId.isEmpty,
               let topTitle = item.topicTitle, !topTitle.isEmpty,
               topicTitles[topId] == nil {
                topicTitles[topId] = topTitle
            }
        }
        for item in statusBoard.needsYou + statusBoard.running + statusBoard.queued {
            if let topId = item.topicId, !topId.isEmpty,
               let topTitle = item.topicTitle, !topTitle.isEmpty,
               topicTitles[topId] == nil {
                topicTitles[topId] = topTitle
            }
        }
        let pageTitles = Dictionary(pages.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
        let designTitles = Dictionary(designs.map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
        return ToolEntityIndex(
            threads: threadTitles,
            pages: pageTitles,
            designs: designTitles,
            topics: topicTitles
        )
    }

    @MainActor
    var markdownEntityLookup: MarkdownEntityLookup {
        MarkdownEntityLookup(entityIndex: toolEntityIndex)
    }
}
