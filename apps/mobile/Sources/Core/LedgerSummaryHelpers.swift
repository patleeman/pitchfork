import Foundation

// MARK: - Pure Foundation Ledger Summary, Bullet Extraction & Work-Tree Helpers

public enum LedgerSummaryHelpers: Sendable {
    public static let formatVersion = 2
    public static let headlineMaxChars = 72
    public static let summaryMaxChars = 110
    public static let bulletMaxChars = 160
    public static let bulletsMaxCount = 5
    public static let recapMaxChars = 320
    public static let wikiCommitCoalesceWindowSeconds: TimeInterval = 5 * 60

    public struct SourceInput: Sendable, Equatable {
        public let key: String
        public let kind: String // "thread" | "approval" | "quiet" | "wiki_group"
        public let title: String?
        public let goal: String?
        public let outcome: String?
        public let status: String?
        public let role: String?
        public let body: String?
        public let paths: [String]?
        public let count: Int?

        public init(
            key: String,
            kind: String,
            title: String? = nil,
            goal: String? = nil,
            outcome: String? = nil,
            status: String? = nil,
            role: String? = nil,
            body: String? = nil,
            paths: [String]? = nil,
            count: Int? = nil
        ) {
            self.key = key
            self.kind = kind
            self.title = title
            self.goal = goal
            self.outcome = outcome
            self.status = status
            self.role = role
            self.body = body
            self.paths = paths
            self.count = count
        }
    }

    public struct WikiCommitCandidate: Sendable, Equatable {
        public let id: String
        public let seq: Int
        public let createdAt: String
        public let paths: [String]
        public let gitCommit: String?
        public let sourceEntries: [String]?

        public init(
            id: String,
            seq: Int,
            createdAt: String,
            paths: [String],
            gitCommit: String? = nil,
            sourceEntries: [String]? = nil
        ) {
            self.id = id
            self.seq = seq
            self.createdAt = createdAt
            self.paths = paths
            self.gitCommit = gitCommit
            self.sourceEntries = sourceEntries
        }
    }

    public struct CoalescedWikiCommitGroup: Sendable, Equatable {
        public let key: String
        public let entries: [WikiCommitCandidate]
        public let paths: [String]
        public let labels: [String]
        public let latestAt: String
        public let latestSeq: Int
        public let earliestAt: String
        public let headline: String
        public let summary: String
    }

    public struct WorkTreeWikiPage: Sendable, Equatable, Identifiable {
        public var id: String { path }
        public let path: String
        public let label: String

        public init(path: String, label: String) {
            self.path = path
            self.label = label
        }
    }

    public struct WorkTreeChildItem: Sendable, Equatable, Identifiable {
        public let id: String
        public let title: String
        public let summary: String
        public let bullets: [String]
        public let recap: String?
        public let tone: String // "success" | "warning" | "info" | "muted"
        public let timestamp: String
        public let threadId: String?
        public let role: String
        public let status: String
        public let discarded: Bool
        public let isReview: Bool
        public let isMonologue: Bool
    }

    public struct WorkTreeItem: Sendable, Equatable, Identifiable {
        public let id: String
        public let section: String // "active" | "today" | "earlier"
        public let title: String
        public let summary: String
        public let bullets: [String]
        public let recap: String?
        public let rawDetail: String?
        public let statusLabel: String?
        public let rollupLabel: String?
        public let tone: String // "success" | "warning" | "info" | "muted"
        public let isMonologue: Bool
        public let isReviewer: Bool
        public let projectLabel: String?
        public let timestamp: String
        public let timestampMs: Double
        public let kind: String // "thread" | "approval" | "quiet" | "wiki"
        public let ledgerSeq: Int?
        public let threadId: String?
        public let haystack: String
        public let children: [WorkTreeChildItem]
        public let discardedChildren: [WorkTreeChildItem]
        public let wikiPages: [WorkTreeWikiPage]
        public let pageIds: [String]
        public let designIds: [String]
    }

    // MARK: - Canonical FNV-1a Dual-32-bit Hash (matches packages/core/src/ledger-summary.ts)

    private static func jsonQuoted(_ value: String) -> String {
        var out = "\""
        out.reserveCapacity(value.count + 2)
        for scalar in value.unicodeScalars {
            switch scalar.value {
            case 0x22: out.append("\\\"")
            case 0x5C: out.append("\\\\")
            case 0x08: out.append("\\b")
            case 0x0C: out.append("\\f")
            case 0x0A: out.append("\\n")
            case 0x0D: out.append("\\r")
            case 0x09: out.append("\\t")
            case 0x00..<0x20:
                out.append(String(format: "\\u%04x", scalar.value))
            default:
                out.unicodeScalars.append(scalar)
            }
        }
        out.append("\"")
        return out
    }

    public static func computeSourceHash(_ input: SourceInput) -> String {
        var payload = "{\"v\":\(formatVersion)"
        payload += ",\"k\":\(jsonQuoted(input.kind))"
        payload += ",\"t\":\(jsonQuoted((input.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)))"
        payload += ",\"g\":\(jsonQuoted((input.goal ?? "").trimmingCharacters(in: .whitespacesAndNewlines)))"
        payload += ",\"o\":\(jsonQuoted((input.outcome ?? "").trimmingCharacters(in: .whitespacesAndNewlines)))"
        payload += ",\"s\":\(jsonQuoted((input.status ?? "").trimmingCharacters(in: .whitespacesAndNewlines)))"
        payload += ",\"r\":\(jsonQuoted((input.role ?? "").trimmingCharacters(in: .whitespacesAndNewlines)))"
        payload += ",\"b\":\(jsonQuoted((input.body ?? "").trimmingCharacters(in: .whitespacesAndNewlines)))"
        if let paths = input.paths {
            let sorted = paths.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
                .map(jsonQuoted)
                .joined(separator: ",")
            payload += ",\"p\":[\(sorted)]"
        }
        if let count = input.count {
            payload += ",\"c\":\(count)"
        }
        payload += "}"

        var h1: UInt32 = 0x811c9dc5
        var h2: UInt32 = 0x01000193
        var idx: UInt32 = 0
        for codeUnit in payload.utf16 {
            let ch = UInt32(codeUnit)
            h1 ^= ch
            h1 = h1 &* 0x01000193
            h2 ^= ch ^ (idx & 0xff)
            h2 = h2 &* 0x85ebca6b
            idx &+= 1
        }
        return String(format: "%08x%08x", h1, h2)
    }

    // MARK: - Regexes

    private static let hexOnlyEnglishWords: Set<String> = [
        "acceded", "baggage", "beaded", "beefed", "cabbed", "cabbage",
        "decaffeinated", "deeded", "defaced", "effaced", "fabbed",
        "facade", "facaded", "feedback",
    ]

    private static let stopWords: Set<String> = [
        "a", "an", "and", "are", "at", "audit", "check", "code", "discarded",
        "for", "in", "is", "of", "on", "or", "pass", "passed", "perf",
        "review", "the", "to", "v1", "v2", "v3", "v4", "v5", "with",
    ]

    private static let entityIdPattern = #"\b(?:thr|ent|apr|cull|top|pg|dsn|seg|tsk|prop|item|bat)_[0-9A-Za-z]{8,}\b"#
    private static let parenEntityIdPattern = #"\s*\(\s*(?:(?:id|batch|thread|approval)\s*[:=]\s*)?(?:thr|ent|apr|cull|top|pg|dsn|seg|tsk|prop|item|bat)_[0-9A-Za-z]{8,}\s*\)"#
    private static let commitClausePattern = #"\s*(?:\(\s*)?(?:on\s+|at\s+)?commit\s+[0-9a-f]{7,40}(?:\s+of\s+(?:thr_[0-9A-Za-z]{8,}))?(?:\s*\))?"#
    private static let ofThreadIdPattern = #"\s+of\s+thr_[0-9A-Za-z]{8,}\b"#
    private static let standaloneShaPattern = #"\b[0-9a-f]{7,40}\b"#
    private static let fileLineTracePattern = #"\b(?:[\w./-]+\/)?[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|swift|py|go|css|scss|json|jsonc|toml|ya?ml|sql|md):\d+(?:[-:]\d+)?\b"#
    private static let fileBasenameExtPattern = #"\b(?:[\w.-]+\/)+([\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|swift|py|go|css|json|toml|md))\b"#
    private static let appPathPattern = #"/Applications/([A-Za-z0-9._ -]+\.app)\b"#
    private static let worktreePathPattern = #"/(?:[\w.-]+/)*worktrees/thr_[0-9A-Za-z]+(?:/[^\s,);]*)?"#
    private static let quotedAbsUnixPathPattern = #"(["'])/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+\1"#
    private static let absUnixPathPattern = #"(^|[\s(\["'])(/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+)"#
    private static let apiRouteParenPattern = #"\s*\(\s*(?:(?:GET|POST|PUT|DELETE|PATCH)\s+)?/(?:api/)?v\d+/[^)\s]+\s*\)"#
    private static let apiRoutePattern = #"(^|[\s(])(?:(?:GET|POST|PUT|DELETE|PATCH)\s+)?/(?:api/)?v\d+/[A-Za-z0-9_./:-]+"#
    private static let pidPattern = #"\bpid\s*[:=#]?\s*\d+\b"#
    private static let urlPattern = #"\bhttps?://[^\s)]+"#
    private static let isoTimestampPattern = #"\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b"#
    private static let codeFencePattern = #"```[\s\S]*?```"#
    private static let inlineCodePattern = #"`([^`]+)`"#
    private static let mdLinkPattern = #"\[([^\]]+)\]\([^)]+\)"#
    private static let mdHeadingPattern = #"(?m)^\s{0,3}#{1,6}\s+"#
    private static let mdBoldPattern = #"\*\*([^*]+)\*\*"#
    private static let mdUnderPattern = #"__([^_]+)__"#
    private static let bulletPrefixPattern = #"^\s*(?:[-*•–—]\s+|\d{1,2}[.)]\s+)"#
    private static let mdBulletLinePattern = #"(?m)^\s*[-*•]\s+"#
    private static let pageIdRefPattern = #"\b(pg_[A-Za-z0-9_-]{4,})\b"#
    private static let designIdRefPattern = #"\b(dsn_[A-Za-z0-9_-]{4,})\b"#
    private static let worktreeThreadIdPattern = #"/worktrees/(thr_[0-9A-Za-z]{8,})\b"#
    private static let reviewedIdInTextPattern = #"\b(?:of|for|on|review(?:ed|ing)?|audit(?:ed|ing)?)\s+(thr_[0-9A-Za-z]{8,})\b"#
    private static let anyThreadIdPattern = #"\b(thr_[0-9A-Za-z]{8,})\b"#

    private static let fastPlainCheck = try! NSRegularExpression(pattern: #"[\\/:_`*\[\]()#\n-]|[0-9a-f]{7}"#, options: [.caseInsensitive])
    private static let pageIdRefRegex = try! NSRegularExpression(pattern: pageIdRefPattern)
    private static let designIdRefRegex = try! NSRegularExpression(pattern: designIdRefPattern)
    private static let standaloneShaRegex = try! NSRegularExpression(pattern: standaloneShaPattern, options: [.caseInsensitive])
    private static let bulletPrefixRegex = try! NSRegularExpression(pattern: bulletPrefixPattern)

    private static func replacing(_ text: String, pattern: String, with template: String, options: NSRegularExpression.Options = []) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return text }
        let range = NSRange(text.startIndex..., in: text)
        return regex.stringByReplacingMatches(in: text, range: range, withTemplate: template)
    }

    private static func firstCapture(_ text: String, pattern: String, options: NSRegularExpression.Options = [.caseInsensitive]) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return nil }
        let range = NSRange(text.startIndex..., in: text)
        guard let match = regex.firstMatch(in: text, range: range),
              match.numberOfRanges > 1,
              let r = Range(match.range(at: 1), in: text)
        else { return nil }
        return String(text[r])
    }

    private static func allCaptures(_ text: String, regex: NSRegularExpression) -> [String] {
        let range = NSRange(text.startIndex..., in: text)
        return regex.matches(in: text, range: range).compactMap { match in
            guard match.numberOfRanges > 1, let r = Range(match.range(at: 1), in: text) else { return nil }
            return String(text[r])
        }
    }

    // MARK: - Plain English Helpers

    public static func humanWikiLabel(_ wikiPath: String) -> String {
        var clean = wikiPath.trimmingCharacters(in: .whitespacesAndNewlines)
        while clean.hasPrefix("/") { clean.removeFirst() }
        if clean.lowercased().hasSuffix(".md") {
            clean = String(clean.dropLast(3))
        }
        if clean.isEmpty || clean == "root" { return "Operating Root" }
        let parts = clean.split(separator: "/").map(String.init).filter { !$0.isEmpty }
        let last = parts.last ?? clean
        let base = (last == "index" && parts.count > 1) ? parts[parts.count - 2] : last
        let words = base
            .split(whereSeparator: { $0 == "-" || $0 == "_" })
            .map { word -> String in
                let s = String(word)
                guard let first = s.first else { return "" }
                return first.uppercased() + s.dropFirst()
            }
            .filter { !$0.isEmpty }
        return words.isEmpty ? base : words.joined(separator: " ")
    }

    public static func humanizeLedgerJargon(_ text: String) -> String {
        guard !text.isEmpty else { return "" }
        var s = text
        s = replacing(s, pattern: #"\ban\s+atomic\s+cutover\b"#, with: "a clean swap", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\bstrictly\s+ad-hoc\s+signed\b"#, with: "locally signed", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\bad-hoc\s+signed\b"#, with: "locally signed", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\batomic\s+cutover\b"#, with: "clean swap", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\bfor\s+cutover\b"#, with: "for swap", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\bundone\s+tags\b"#, with: "reverted tags", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\bLastProject\b"#, with: "recent project")
        return s
    }

    private static let pluralParenWords: [(token: String, singular: String, plural: String)] = [
        ("proposal(s)", "proposal", "proposals"),
        ("entry(ies)", "entry", "entries"),
        ("file(s)", "file", "files"),
        ("page(s)", "page", "pages"),
        ("item(s)", "item", "items"),
        ("node(s)", "node", "nodes"),
        ("path(s)", "path", "paths"),
        ("change(s)", "change", "changes"),
        ("worker(s)", "worker", "workers"),
        ("check(s)", "check", "checks"),
        ("error(s)", "error", "errors"),
        ("warning(s)", "warning", "warnings"),
        ("issue(s)", "issue", "issues"),
        ("round(s)", "round", "rounds"),
    ]

    private static func normalizePluralParens(_ text: String) -> String {
        var out = text
        for entry in pluralParenWords {
            let escaped = NSRegularExpression.escapedPattern(for: entry.token)
            if let numRegex = try? NSRegularExpression(pattern: #"(\b\d+)\s+"# + escaped, options: [.caseInsensitive]) {
                let ns = out as NSString
                let matches = numRegex.matches(in: out, range: NSRange(location: 0, length: ns.length)).reversed()
                var mutable = out
                for match in matches {
                    guard match.numberOfRanges > 1,
                          let fullRange = Range(match.range, in: mutable),
                          let numRange = Range(match.range(at: 1), in: mutable)
                    else { continue }
                    let numStr = String(mutable[numRange])
                    let word = Int(numStr) == 1 ? entry.singular : entry.plural
                    mutable.replaceSubrange(fullRange, with: "\(numStr) \(word)")
                }
                out = mutable
            }
            out = replacing(out, pattern: escaped, with: entry.plural, options: [.caseInsensitive])
        }
        return out
    }

    public static func stripMachineryText(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        let fullRange = NSRange(raw.startIndex..., in: raw)
        if fastPlainCheck.firstMatch(in: raw, range: fullRange) == nil {
            return collapseWhitespace(raw)
        }
        var s = raw.replacingOccurrences(of: "\r\n", with: "\n")
        s = replacing(s, pattern: codeFencePattern, with: " ")
        s = replacing(s, pattern: inlineCodePattern, with: "$1")
        s = replacing(s, pattern: mdHeadingPattern, with: "")
        s = replacing(s, pattern: mdBoldPattern, with: "$1")
        s = replacing(s, pattern: mdUnderPattern, with: "$1")
        s = replacing(s, pattern: mdLinkPattern, with: "$1")
        s = replacing(s, pattern: mdBulletLinePattern, with: "")

        s = replacing(s, pattern: parenEntityIdPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: commitClausePattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: ofThreadIdPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: worktreePathPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: appPathPattern, with: "$1")
        s = replacing(s, pattern: apiRouteParenPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: apiRoutePattern, with: "$1", options: [.caseInsensitive])
        s = replacing(s, pattern: urlPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: isoTimestampPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: pidPattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: quotedAbsUnixPathPattern, with: "")
        s = replacing(s, pattern: absUnixPathPattern, with: "$1")
        s = replacing(s, pattern: fileLineTracePattern, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: fileBasenameExtPattern, with: "$1", options: [.caseInsensitive])
        s = replacing(s, pattern: entityIdPattern, with: "")

        // Remove standalone hex SHAs while preserving genuine English hex words like "feedback".
        let shaMatches = standaloneShaRegex.matches(in: s, range: NSRange(s.startIndex..., in: s)).reversed()
        for match in shaMatches {
            guard let r = Range(match.range, in: s) else { continue }
            let token = String(s[r])
            if !hexOnlyEnglishWords.contains(token.lowercased()) {
                s.removeSubrange(r)
            }
        }

        s = normalizePluralParens(s)

        s = replacing(s, pattern: #"\(\s*[,:;+/&-]*\s*\)"#, with: "")
        s = replacing(s, pattern: #"\(\s*[,:;]\s*"#, with: "(")
        s = replacing(s, pattern: #"\s*[,:;]\s*\)"#, with: ")")
        s = replacing(s, pattern: #"\s+\+\s+(?=[,.)]|$)"#, with: "")
        s = replacing(s, pattern: #"\b(?:and|or)\s*(?=[,.;:)]|$)"#, with: "", options: [.caseInsensitive])
        s = replacing(s, pattern: #"\(\s+"#, with: "(")
        s = replacing(s, pattern: #"\s+\)"#, with: ")")
        s = replacing(s, pattern: #"\s*->\s*"#, with: " to ")
        s = replacing(s, pattern: #"\s*=>\s*"#, with: " to ")
        s = replacing(s, pattern: #"\s+([,.;:!?])"#, with: "$1")
        s = replacing(s, pattern: #"([,;:])\s*([,;:])+"#, with: "$1")
        s = replacing(s, pattern: #":\s*\."#, with: ".")
        s = replacing(s, pattern: #",\s*,+"#, with: ",")
        s = replacing(s, pattern: #"\(\s*\)"#, with: "")
        s = replacing(s, pattern: #"\s+(?:of|on|at)\s+(?=[.,;:)]|$)"#, with: "", options: [.caseInsensitive])
        s = collapseWhitespace(s)
        s = replacing(s, pattern: #"^[,;:.\s—–]+"#, with: "")
        s = replacing(s, pattern: #"^-(?!\d)\s*"#, with: "")
        s = replacing(s, pattern: #"\s+(?:and|or|with|of|on|at|in|by)$"#, with: "", options: [.caseInsensitive])
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func collapseWhitespace(_ text: String) -> String {
        text.components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    public static func clipAtWord(_ text: String, maxLen: Int) -> String {
        let clean = collapseWhitespace(text)
        guard clean.count > maxLen else { return clean }
        guard maxLen > 1 else { return String(clean.prefix(maxLen)) }
        let sliced = String(clean.prefix(maxLen - 1))
        let threshold = (maxLen * 55) / 100
        var cut = sliced
        if let spaceIdx = sliced.lastIndex(of: " "),
           sliced.distance(from: sliced.startIndex, to: spaceIdx) >= threshold {
            cut = String(sliced[..<spaceIdx])
        }
        let trimmed = cut.trimmingCharacters(in: CharacterSet(charactersIn: ",;:.- ").union(.whitespacesAndNewlines))
        return "\(trimmed)…"
    }

    private static func splitSentences(_ text: String) -> [String] {
        let clean = collapseWhitespace(text)
        guard !clean.isEmpty else { return [] }
        guard let regex = try? NSRegularExpression(pattern: #"(?<=[.!?])\s+(?=[A-Z0-9])"#) else {
            return [clean]
        }
        let ns = clean as NSString
        let matches = regex.matches(in: clean, range: NSRange(location: 0, length: ns.length))
        var raw: [String] = []
        var last = 0
        for match in matches {
            let chunk = ns.substring(with: NSRange(location: last, length: match.range.location - last))
            raw.append(chunk)
            last = match.range.location + match.range.length
        }
        raw.append(ns.substring(from: last))

        var out: [String] = []
        for part in raw {
            let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if let prev = out.last, prev.range(of: #"^\d{4}\.$"#, options: .regularExpression) != nil {
                out[out.count - 1] = "\(prev) \(trimmed)"
            } else {
                out.append(trimmed)
            }
        }
        return out
    }

    private static func significantTitleTokens(_ text: String) -> Set<String> {
        let lower = text.lowercased()
        let cleaned = lower.replacingOccurrences(of: #"[^a-z0-9]+"#, with: " ", options: .regularExpression)
        var out = Set<String>()
        for tok in cleaned.split(separator: " ") {
            let s = String(tok)
            if s.count >= 2 && !stopWords.contains(s) {
                out.insert(s)
            }
        }
        return out
    }

    private static func isNearDuplicate(_ candidate: String, reference: String) -> Bool {
        let refTokens = significantTitleTokens(reference)
        let candTokens = significantTitleTokens(candidate)
        if candTokens.isEmpty || refTokens.isEmpty {
            let c = candidate.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".!?"))
            let r = reference.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".!?"))
            return c == r
        }
        let overlap = candTokens.intersection(refTokens).count
        return Double(overlap) / Double(candTokens.count) >= 0.8 && (candTokens.count - overlap) <= 1
    }

    private static func cleanBulletCandidate(_ raw: String, stripDiscardedPrefix: Bool = false) -> String {
        var s = replacing(raw, pattern: bulletPrefixPattern, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        s = stripMachineryText(s)
        s = humanizeLedgerJargon(s)
        if stripDiscardedPrefix {
            s = replacing(s, pattern: #"^discarded:\s*"#, with: "", options: [.caseInsensitive])
        }
        s = replacing(s, pattern: #"^[.,;:\s]+"#, with: "")
        s = replacing(s, pattern: #"[;,\s]+$"#, with: "")
        s = s.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return "" }
        if let first = s.first {
            s = first.uppercased() + s.dropFirst()
        }
        return clipAtWord(s, maxLen: bulletMaxChars)
    }

    private static func splitProseIntoBulletCandidates(_ raw: String) -> [String] {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let hasExplicitList = lines.count > 1 || lines.contains {
            bulletPrefixRegex.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) != nil
        }

        var out: [String] = []
        for line in lines {
            let stripped = replacing(line, pattern: bulletPrefixPattern, with: "")
            let cleanedLine = humanizeLedgerJargon(stripMachineryText(stripped))
            guard !cleanedLine.isEmpty else { continue }
            if hasExplicitList && cleanedLine.count <= bulletMaxChars {
                out.append(cleanedLine)
                continue
            }
            for sentence in splitSentences(cleanedLine) {
                if sentence.count > 88 && sentence.contains("; ") {
                    let clauses = sentence
                        .components(separatedBy: "; ")
                        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .filter { $0.count >= 18 }
                    if clauses.count >= 2 {
                        out.append(contentsOf: clauses)
                        continue
                    }
                }
                out.append(sentence)
            }
        }
        return out
    }

    public static func buildBulletsFromText(
        _ raw: String,
        headline: String = "",
        stripDiscardedPrefix: Bool = false,
        maxBullets: Int = bulletsMaxCount
    ) -> [String] {
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        let candidates = splitProseIntoBulletCandidates(raw)
        var out: [String] = []
        let head = headline.trimmingCharacters(in: .whitespacesAndNewlines)
        for cand in candidates {
            if out.count >= maxBullets { break }
            let cleaned = cleanBulletCandidate(cand, stripDiscardedPrefix: stripDiscardedPrefix)
            guard cleaned.count >= 4 else { continue }
            if !head.isEmpty && isNearDuplicate(cleaned, reference: head) { continue }
            if out.contains(where: { isNearDuplicate(cleaned, reference: $0) }) { continue }
            out.append(cleaned)
        }
        return out
    }

    private static func buildRecapFromBullets(_ bullets: [String], maxLen: Int = recapMaxChars) -> String? {
        guard !bullets.isEmpty else { return nil }
        let joined = bullets.map { b in
            if let last = b.last, ".!?…".contains(last) { return b }
            return "\(b)."
        }.joined(separator: " ")
        let clipped = clipAtWord(joined, maxLen: maxLen)
        return clipped.isEmpty ? nil : clipped
    }

    private static func buildOneLinerFromText(_ raw: String, maxLen: Int = summaryMaxChars) -> String {
        let cleaned = stripMachineryText(raw)
        guard !cleaned.isEmpty else { return "" }
        let sentences = splitSentences(cleaned)
        guard var first = sentences.first else { return "" }
        if first.count < 32 && sentences.count > 1 {
            let combined = "\(first) \(sentences[1])"
            if combined.count <= maxLen { first = combined }
        }
        if first.count > maxLen {
            let clause = String(first.prefix(maxLen))
            if let semiRange = clause.range(of: "; ", options: .backwards),
               clause.distance(from: clause.startIndex, to: semiRange.lowerBound) >= maxLen / 2 {
                let candidate = String(clause[..<semiRange.lowerBound])
                    .trimmingCharacters(in: CharacterSet(charactersIn: ",;:.- "))
                return "\(candidate)."
            }
            if let colonRange = clause.range(of: ": ") {
                let colonPos = clause.distance(from: clause.startIndex, to: colonRange.lowerBound)
                if colonPos > 0 && colonPos <= 28 {
                    let after = String(first[first.index(first.startIndex, offsetBy: colonPos + 2)...])
                    if after.count <= maxLen {
                        return clipAtWord(after, maxLen: maxLen)
                    }
                }
            }
        }
        return clipAtWord(first, maxLen: maxLen)
    }

    /// Returns crisp bullet points for any `LedgerItemSummary`, gracefully splitting legacy
    /// cached paragraph `recap`/`summary` strings when `bullets` is absent or empty.
    public static func extractSummaryBullets(
        headline: String? = nil,
        summary: String? = nil,
        recap: String? = nil,
        bullets: [String]? = nil
    ) -> [String] {
        let head = (headline ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var rejectedAsHeadlineDuplicate = false

        if let bullets, !bullets.isEmpty {
            var cleaned: [String] = []
            var seen = Set<String>()
            for raw in bullets {
                if cleaned.count >= bulletsMaxCount { break }
                let b = cleanBulletCandidate(raw)
                guard b.count >= 3 else { continue }
                if !head.isEmpty && isNearDuplicate(b, reference: head) {
                    rejectedAsHeadlineDuplicate = true
                    continue
                }
                let norm = b.lowercased()
                if seen.contains(norm) { continue }
                seen.insert(norm)
                cleaned.append(b)
            }
            if !cleaned.isEmpty { return cleaned }
        }

        let fallbackText = [recap, summary]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty } ?? ""
        guard !fallbackText.isEmpty else { return [] }

        let derived = buildBulletsFromText(fallbackText, headline: head)
        if !derived.isEmpty { return derived }
        if rejectedAsHeadlineDuplicate { return [] }
        let single = cleanBulletCandidate(fallbackText)
        guard !single.isEmpty else { return [] }
        if !head.isEmpty && isNearDuplicate(single, reference: head) { return [] }
        return [single]
    }

    public static func extractSummaryBullets(from item: LedgerItemSummary) -> [String] {
        extractSummaryBullets(
            headline: item.headline,
            summary: item.summary,
            recap: item.recap,
            bullets: item.bullets
        )
    }

    // MARK: - Deterministic Summary Builders

    private static func humanizeThreadStatus(_ status: String?) -> String {
        switch status {
        case "active": return "Running"
        case "waiting_approval": return "Waiting for approval"
        case "waiting_human": return "Waiting for your input"
        case "waiting_children": return "Waiting on child workers"
        case "ready_to_land": return "Ready to land"
        case "landed": return "Completed"
        case "discarded": return "Discarded"
        case "interrupted": return "Interrupted"
        case "failed": return "Failed"
        case "suspended": return "Paused"
        default:
            if let status, !status.isEmpty {
                return status.replacingOccurrences(of: "_", with: " ")
            }
            return "Working"
        }
    }

    private static func trimTrailingPeriod(_ text: String) -> String {
        text.hasSuffix(".") ? String(text.dropLast()) : text
    }

    public static func summarizeDeterministic(_ input: SourceInput, nowIso: String = PitchforkTime.isoString()) -> LedgerItemSummary {
        let sourceHash = computeSourceHash(input)
        let headline: String
        let summary: String
        var bullets: [String] = []
        var recap: String?

        switch input.kind {
        case "approval":
            let raw = [input.title, input.body, input.outcome].compactMap { $0 }.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            let cleaned = humanizeLedgerJargon(stripMachineryText(raw))
            if cleaned.range(of: #"wiki\s+cull"#, options: [.regularExpression, .caseInsensitive]) != nil,
               cleaned.range(of: #"ready\s+for\s+review"#, options: [.regularExpression, .caseInsensitive]) != nil {
                headline = "Wiki cull ready for review"
                let bodyPart = replacing(cleaned, pattern: #"^wiki\s+cull(?:\s+audit)?\s+ready\s+for\s+review[:\s—–-]*"#, with: "", options: [.caseInsensitive])
                if let sampled = firstCapture(bodyPart, pattern: #"sampling\s+(\d+)\s+pages?"#) {
                    bullets.append("Sampled \(sampled) pages across the wiki.")
                }
                if let props = firstCapture(bodyPart, pattern: #"\b(\d+)\s+proposals?\b"#) {
                    let n = Int(props) ?? 0
                    bullets.append("\(n) \(n == 1 ? "proposal is" : "proposals are") ready to apply or dismiss.")
                }
                bullets.append("Nothing is deleted until you approve.")
                summary = buildOneLinerFromText(bullets.joined(separator: " "))
                recap = buildRecapFromBullets(bullets)
            } else if let colonRange = cleaned.range(of: ": "),
                      cleaned.distance(from: cleaned.startIndex, to: colonRange.lowerBound) >= 6,
                      cleaned.distance(from: cleaned.startIndex, to: colonRange.lowerBound) <= 60 {
                headline = clipAtWord(String(cleaned[..<colonRange.lowerBound]), maxLen: headlineMaxChars)
                let rest = String(cleaned[colonRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                let b = buildBulletsFromText(rest, headline: headline)
                bullets = b.isEmpty ? ["Waiting for your decision."] : b
                summary = buildOneLinerFromText(rest).isEmpty ? "Waiting for your decision." : buildOneLinerFromText(rest)
                recap = buildRecapFromBullets(bullets)
            } else {
                let sentences = splitSentences(cleaned)
                if sentences.count > 1 && sentences[0].count <= headlineMaxChars {
                    headline = trimTrailingPeriod(sentences[0])
                    let rest = sentences.dropFirst().joined(separator: " ")
                    let b = buildBulletsFromText(rest, headline: headline)
                    bullets = b.isEmpty ? ["Waiting for your decision."] : b
                    summary = buildOneLinerFromText(rest).isEmpty ? "Waiting for your decision." : buildOneLinerFromText(rest)
                    recap = buildRecapFromBullets(bullets)
                } else {
                    headline = trimTrailingPeriod(clipAtWord(cleaned.isEmpty ? "Approval needed" : cleaned, maxLen: headlineMaxChars))
                    summary = "Waiting for your decision."
                    bullets = cleaned.count > headlineMaxChars
                        ? buildBulletsFromText(cleaned, headline: headline)
                        : ["Waiting for your decision."]
                    recap = buildRecapFromBullets(bullets)
                }
            }

        case "quiet":
            let raw = (input.body ?? input.title ?? "Quiet update").trimmingCharacters(in: .whitespacesAndNewlines)
            let lines = raw.split(separator: "\n", omittingEmptySubsequences: true)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            let firstLine = lines.first ?? "Quiet update"
            let rawHead: String
            let rawBodyParts: [String]
            if let dashRange = firstLine.range(of: " — ") {
                let prefix = String(firstLine[..<dashRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let afterDash = String(firstLine[dashRange.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                // Avoid repeating "Internal monologue" as both the title and the Monologue badge.
                if prefix.lowercased() == "internal monologue",
                   let jobName = firstCapture(afterDash, pattern: #"^\[([^\]]+)\]"#, options: []),
                   let bracketEnd = afterDash.range(of: "]") {
                    let spaced = jobName
                        .split(whereSeparator: { $0 == "-" || $0 == "_" })
                        .joined(separator: " ")
                    if let f = spaced.first {
                        rawHead = f.uppercased() + spaced.dropFirst()
                    } else {
                        rawHead = jobName
                    }
                    let rest = String(afterDash[bracketEnd.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                    rawBodyParts = (rest.isEmpty ? [] : [rest]) + Array(lines.dropFirst())
                } else {
                    rawHead = prefix
                    rawBodyParts = [afterDash] + Array(lines.dropFirst())
                }
            } else {
                rawHead = firstLine
                rawBodyParts = Array(lines.dropFirst())
            }
            let rawBody = rawBodyParts.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n")
            let cleanedHead = humanizeLedgerJargon(stripMachineryText(rawHead))
            headline = trimTrailingPeriod(clipAtWord(cleanedHead.isEmpty ? "Quiet update" : cleanedHead, maxLen: headlineMaxChars))
            bullets = buildBulletsFromText(rawBody, headline: headline)
            summary = bullets.first.map { clipAtWord($0, maxLen: summaryMaxChars) } ?? buildOneLinerFromText(rawBody)
            let builtRecap = buildRecapFromBullets(bullets)
            recap = (builtRecap != summary) ? builtRecap : nil

        case "wiki_group":
            var uniqueLabels: [String] = []
            var seen = Set<String>()
            for p in input.paths ?? [] {
                let label = humanWikiLabel(p)
                if seen.insert(label).inserted {
                    uniqueLabels.append(label)
                }
            }
            let count = max(1, uniqueLabels.isEmpty ? (input.count ?? 1) : uniqueLabels.count)
            headline = count == 1 ? "Updated wiki page" : "Updated \(count) wiki pages"
            let shown = uniqueLabels.prefix(4)
            let overflow = uniqueLabels.count - shown.count
            let listText = overflow > 0 ? "\(shown.joined(separator: ", ")) +\(overflow) more" : shown.joined(separator: ", ")
            summary = clipAtWord(listText.isEmpty ? "Wiki maintenance" : listText, maxLen: summaryMaxChars)

        default: // "thread"
            let cleanTitle = trimTrailingPeriod(humanizeLedgerJargon(stripMachineryText(input.title ?? "")))
            headline = clipAtWord(cleanTitle.isEmpty ? "Work item" : cleanTitle, maxLen: headlineMaxChars)
            let primaryRaw = (input.outcome ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let secondaryRaw = (input.goal ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let stripDiscarded = input.status == "discarded"

            bullets = primaryRaw.isEmpty ? [] : buildBulletsFromText(primaryRaw, headline: headline, stripDiscardedPrefix: stripDiscarded)
            if bullets.isEmpty && !secondaryRaw.isEmpty {
                bullets = buildBulletsFromText(secondaryRaw, headline: headline, maxBullets: 2)
            }
            var sum = bullets.first.map { clipAtWord($0, maxLen: summaryMaxChars) }
                ?? (primaryRaw.isEmpty ? "" : buildOneLinerFromText(humanizeLedgerJargon(primaryRaw)))
            if sum.isEmpty && !secondaryRaw.isEmpty {
                sum = buildOneLinerFromText(humanizeLedgerJargon(secondaryRaw))
            }
            if sum.isEmpty {
                sum = humanizeThreadStatus(input.status)
            }
            if stripDiscarded {
                sum = replacing(sum, pattern: #"^discarded:\s*"#, with: "", options: [.caseInsensitive])
                if let first = sum.first {
                    sum = first.uppercased() + sum.dropFirst()
                }
            }
            if bullets.isEmpty {
                bullets = [humanizeThreadStatus(input.status)]
            }
            summary = clipAtWord(sum, maxLen: summaryMaxChars)
            let builtRecap = buildRecapFromBullets(bullets)
            recap = (builtRecap != summary) ? builtRecap : nil
        }

        return LedgerItemSummary(
            key: input.key,
            kind: input.kind,
            sourceHash: sourceHash,
            headline: headline,
            summary: summary,
            bullets: bullets.isEmpty ? nil : bullets,
            recap: recap,
            source: "deterministic",
            model: nil,
            updatedAt: nowIso
        )
    }

    public static func resolveSummary(
        for input: SourceInput,
        serverSummaries: [String: LedgerItemSummary]
    ) -> LedgerItemSummary {
        if let cached = serverSummaries[input.key],
           cached.sourceHash == computeSourceHash(input) {
            return cached
        }
        return summarizeDeterministic(input)
    }

    // MARK: - Wiki Commit Coalescing

    public static func coalesceWikiCommits(
        _ commits: [WikiCommitCandidate],
        windowSeconds: TimeInterval = wikiCommitCoalesceWindowSeconds
    ) -> [CoalescedWikiCommitGroup] {
        guard !commits.isEmpty else { return [] }
        let keyed = commits.map { entry -> (entry: WikiCommitCandidate, date: Date?) in
            (entry, PitchforkTime.parse(entry.createdAt))
        }.sorted { lhs, rhs in
            let lt = lhs.date?.timeIntervalSince1970 ?? 0
            let rt = rhs.date?.timeIntervalSince1970 ?? 0
            if lt != rt { return lt > rt }
            return lhs.entry.seq > rhs.entry.seq
        }

        let calendar = Calendar.current
        var groups: [[WikiCommitCandidate]] = []
        var prevDate: Date?
        var prevSrc: String?

        for item in keyed {
            let entrySrc = item.entry.sourceEntries?.first
            if groups.isEmpty {
                groups.append([item.entry])
            } else {
                let sameSource = (entrySrc != nil && prevSrc != nil && entrySrc == prevSrc)
                let withinWindow: Bool = {
                    guard let d = item.date, let p = prevDate,
                          calendar.isDate(d, inSameDayAs: p)
                    else { return false }
                    return abs(p.timeIntervalSince(d)) <= windowSeconds
                }()
                if sameSource || withinWindow {
                    groups[groups.count - 1].append(item.entry)
                } else {
                    groups.append([item.entry])
                }
            }
            prevDate = item.date
            prevSrc = entrySrc
        }

        return groups.map { entries in
            var uniquePaths: [String] = []
            var seenPaths = Set<String>()
            var uniqueLabels: [String] = []
            var seenLabels = Set<String>()
            for e in entries {
                for p in e.paths where seenPaths.insert(p).inserted {
                    uniquePaths.append(p)
                    let label = humanWikiLabel(p)
                    if seenLabels.insert(label).inserted {
                        uniqueLabels.append(label)
                    }
                }
            }
            let latest = entries[0]
            let earliest = entries[entries.count - 1]
            let count = max(1, uniquePaths.isEmpty ? entries.count : uniquePaths.count)
            let headline = count == 1 ? "Updated wiki page" : "Updated \(count) wiki pages"
            let shown = uniqueLabels.prefix(4)
            let overflow = uniqueLabels.count - shown.count
            let listText = overflow > 0 ? "\(shown.joined(separator: ", ")) +\(overflow) more" : shown.joined(separator: ", ")
            return CoalescedWikiCommitGroup(
                key: "wiki:\(latest.id)",
                entries: entries,
                paths: uniquePaths,
                labels: uniqueLabels,
                latestAt: latest.createdAt,
                latestSeq: latest.seq,
                earliestAt: earliest.createdAt,
                headline: headline,
                summary: clipAtWord(listText, maxLen: summaryMaxChars)
            )
        }
    }

    // MARK: - Strictly Thread-Specific Artifact Filtering (never leaks unrelated project docs!)

    public static func indexPageIdsByThread(_ pages: [PageSummary]) -> [String: [String]] {
        var byThread: [String: [String]] = [:]
        func add(_ owner: String?, _ id: String) {
            guard let owner = owner?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !owner.isEmpty, owner != "main"
            else { return }
            var list = byThread[owner] ?? []
            if !list.contains(id) { list.append(id) }
            byThread[owner] = list
        }
        for page in pages {
            add(page.threadId, page.id)
            add(page.rootThreadId, page.id)
        }
        return byThread
    }

    public static func indexDesignIdsByThread(_ designs: [DesignSummary]) -> [String: [String]] {
        var byThread: [String: [String]] = [:]
        func add(_ owner: String?, _ id: String) {
            guard let owner = owner?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !owner.isEmpty, owner != "main"
            else { return }
            var list = byThread[owner] ?? []
            if !list.contains(id) { list.append(id) }
            byThread[owner] = list
        }
        for design in designs {
            add(design.threadId, design.id)
            add(design.rootThreadId, design.id)
        }
        return byThread
    }

    public static func buildPageOwnersById(_ pages: [PageSummary]) -> [String: Set<String>] {
        var ownersById: [String: Set<String>] = [:]
        for page in pages {
            var owners = Set<String>()
            if let tid = page.threadId?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty, tid != "main" {
                owners.insert(tid)
            }
            if let rid = page.rootThreadId?.trimmingCharacters(in: .whitespacesAndNewlines), !rid.isEmpty, rid != "main" {
                owners.insert(rid)
            }
            if !owners.isEmpty { ownersById[page.id] = owners }
        }
        return ownersById
    }

    public static func buildDesignOwnersById(_ designs: [DesignSummary]) -> [String: Set<String>] {
        var ownersById: [String: Set<String>] = [:]
        for design in designs {
            var owners = Set<String>()
            if let tid = design.threadId?.trimmingCharacters(in: .whitespacesAndNewlines), !tid.isEmpty, tid != "main" {
                owners.insert(tid)
            }
            if let rid = design.rootThreadId?.trimmingCharacters(in: .whitespacesAndNewlines), !rid.isEmpty, rid != "main" {
                owners.insert(rid)
            }
            if !owners.isEmpty { ownersById[design.id] = owners }
        }
        return ownersById
    }

    public static func collectExplicitArtifactIds(
        texts: [String?],
        refs: [LedgerRef] = [],
        knownPageIds: Set<String>,
        knownDesignIds: Set<String>,
        pageOwnersById: [String: Set<String>] = [:],
        designOwnersById: [String: Set<String>] = [:],
        allowedOwnerThreadIds: Set<String>? = nil
    ) -> (pageIds: [String], designIds: [String]) {
        guard !knownPageIds.isEmpty || !knownDesignIds.isEmpty else { return ([], []) }
        var pageOut: [String] = []
        var pageSeen = Set<String>()
        var designOut: [String] = []
        var designSeen = Set<String>()

        func isOwnerAllowed(_ owners: Set<String>?) -> Bool {
            guard let owners, !owners.isEmpty else { return true }
            guard let allowedOwnerThreadIds else { return false }
            return !owners.isDisjoint(with: allowedOwnerThreadIds)
        }

        func addPage(_ id: String) {
            if knownPageIds.contains(id),
               isOwnerAllowed(pageOwnersById[id]),
               pageSeen.insert(id).inserted {
                pageOut.append(id)
            }
        }
        func addDesign(_ id: String) {
            if knownDesignIds.contains(id),
               isOwnerAllowed(designOwnersById[id]),
               designSeen.insert(id).inserted {
                designOut.append(id)
            }
        }

        for ref in refs {
            if ref.target.hasPrefix("pg_") { addPage(ref.target) }
            else if ref.target.hasPrefix("dsn_") { addDesign(ref.target) }
        }
        for case let text? in texts where !text.isEmpty {
            if !knownPageIds.isEmpty && text.contains("pg_") {
                for id in allCaptures(text, regex: pageIdRefRegex) { addPage(id) }
            }
            if !knownDesignIds.isEmpty && text.contains("dsn_") {
                for id in allCaptures(text, regex: designIdRefRegex) { addDesign(id) }
            }
        }
        return (pageOut, designOut)
    }

    public static func resolveThreadArtifacts(
        thread: ThreadSummary,
        children: [ThreadSummary] = [],
        pagesByThread: [String: [String]],
        designsByThread: [String: [String]],
        knownPageIds: Set<String>,
        knownDesignIds: Set<String>,
        pageOwnersById: [String: Set<String>] = [:],
        designOwnersById: [String: Set<String>] = [:]
    ) -> (pageIds: [String], designIds: [String]) {
        guard !knownPageIds.isEmpty || !knownDesignIds.isEmpty else { return ([], []) }
        var pageOut: [String] = []
        var pageSeen = Set<String>()
        var designOut: [String] = []
        var designSeen = Set<String>()

        func addForThread(_ tid: String) {
            for pid in pagesByThread[tid] ?? [] where pageSeen.insert(pid).inserted {
                pageOut.append(pid)
            }
            for did in designsByThread[tid] ?? [] where designSeen.insert(did).inserted {
                designOut.append(did)
            }
        }
        addForThread(thread.id)
        for child in children { addForThread(child.id) }

        var texts: [String?] = [thread.goal, thread.landSummary]
        for child in children {
            texts.append(child.goal)
            texts.append(child.landSummary)
        }
        var allowed = Set<String>([thread.id])
        for child in children { allowed.insert(child.id) }
        let explicit = collectExplicitArtifactIds(
            texts: texts,
            knownPageIds: knownPageIds,
            knownDesignIds: knownDesignIds,
            pageOwnersById: pageOwnersById,
            designOwnersById: designOwnersById,
            allowedOwnerThreadIds: allowed
        )
        for pid in explicit.pageIds where pageSeen.insert(pid).inserted { pageOut.append(pid) }
        for did in explicit.designIds where designSeen.insert(did).inserted { designOut.append(did) }
        return (pageOut, designOut)
    }

    // MARK: - Full Main Ledger Work-Tree Builder (shared by UI & unit tests)

    private static func threadDotTone(status: String, sealed: Bool) -> String {
        if !sealed && (status == "active" || status == "waiting_approval" || status == "waiting_human" || status == "waiting_children") {
            return "success"
        }
        if status == "failed" || status == "ready_to_land" { return "warning" }
        if status == "landed" { return "info" }
        return "muted"
    }

    private static func wouldCreateCycle(childId: String, hostId: String, parentByAttachedId: [String: String]) -> Bool {
        var visited: Set<String> = [childId]
        var cur: String? = hostId
        while let id = cur {
            if visited.contains(id) { return true }
            visited.insert(id)
            cur = parentByAttachedId[id]
        }
        return false
    }

    private static func resolveReviewerHostThread(
        _ thr: ThreadSummary,
        reviewerIds: Set<String>,
        topLevelCandidates: [ThreadSummary],
        knownThreadIds: Set<String>,
        topicIdByThread: [String: String],
        existingParents: [String: String],
        threadsById: [String: ThreadSummary]
    ) -> String? {
        guard reviewerIds.contains(thr.id) else { return nil }
        func isSafeTarget(_ targetId: String?) -> String? {
            guard let targetId, targetId != thr.id, knownThreadIds.contains(targetId) else { return nil }
            if reviewerIds.contains(targetId) { return nil }
            if wouldCreateCycle(childId: thr.id, hostId: targetId, parentByAttachedId: existingParents) { return nil }
            return targetId
        }

        // Check worktree path, landSummary, and goal for explicit thr_ IDs.
        if let cwd = thr.cwd, let explicit = isSafeTarget(firstCapture(cwd, pattern: worktreeThreadIdPattern)) {
            return explicit
        }
        if let ls = thr.landSummary {
            let match = firstCapture(ls, pattern: reviewedIdInTextPattern) ?? firstCapture(ls, pattern: anyThreadIdPattern)
            if let explicit = isSafeTarget(match) { return explicit }
        }
        let goalMatch = firstCapture(thr.goal, pattern: reviewedIdInTextPattern) ?? firstCapture(thr.goal, pattern: anyThreadIdPattern)
        if let explicit = isSafeTarget(goalMatch) { return explicit }

        // Conservative title-subject fallback.
        guard let subject = firstCapture(thr.title, pattern: #"\b(?:audit|review|check)\s+(?:of|on|for)\s+(.+)$"#) else {
            return nil
        }
        let subjectTokens = significantTitleTokens(subject)
        guard subjectTokens.count >= 2 else { return nil }
        let reviewerTopic = topicIdByThread[thr.id]
        let reviewerDate = PitchforkTime.parse(thr.createdAt) ?? PitchforkTime.parse(thr.updatedAt)

        var bestId: String?
        var bestScore = 0
        for cand in topLevelCandidates where cand.id != thr.id && !reviewerIds.contains(cand.id) {
            if cand.role != "supervisor",
               cand.title.range(of: #"\b(?:audit|review|pass\s+check)\b"#, options: [.regularExpression, .caseInsensitive]) != nil {
                continue
            }
            if let rt = reviewerTopic, let ct = topicIdByThread[cand.id], rt != ct { continue }
            if let rd = reviewerDate, let cd = PitchforkTime.parse(cand.createdAt) ?? PitchforkTime.parse(cand.updatedAt),
               abs(rd.timeIntervalSince(cd)) > 6 * 3600 { continue }
            let candTokens = significantTitleTokens(cand.title)
            let overlap = subjectTokens.intersection(candTokens).count
            let ratio = Double(overlap) / Double(subjectTokens.count)
            if overlap >= 2 && ratio >= 0.5 && overlap > bestScore, let safe = isSafeTarget(cand.id) {
                bestScore = overlap
                bestId = safe
            }
        }
        return bestId
    }

    private static func buildRollupLabel(active: [WorkTreeChildItem], discarded: [WorkTreeChildItem]) -> String? {
        let reviews = active.filter(\.isReview).count
        let workers = active.count - reviews
        var parts: [String] = []
        if workers > 0 { parts.append("\(workers) \(workers == 1 ? "worker" : "workers")") }
        if reviews > 0 { parts.append("\(reviews) \(reviews == 1 ? "review" : "reviews")") }
        if !discarded.isEmpty { parts.append("\(discarded.count) prior") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    public static func buildMainLedgerTree(
        threads: [ThreadSummary],
        entries: [LedgerEntry],
        topics: [Topic],
        topicFilters: [String],
        serverSummaries: [String: LedgerItemSummary],
        pages: [PageSummary],
        designs: [DesignSummary],
        filterMode: String = "all", // "all" | "active" | "decisions"
        searchQuery: String = "",
        calendar: Calendar = .current
    ) -> [WorkTreeItem] {
        let filterSet = Set(topicFilters)
        let hasFilter = !filterSet.isEmpty
        let topicById = Dictionary(topics.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        var topicByThread: [String: Topic] = [:]
        var topicIdByThread: [String: String] = [:]
        for t in topics {
            for tid in t.threadIds {
                topicByThread[tid] = t
                topicIdByThread[tid] = t.id
            }
        }

        let resolvedApprovalIds = Set(entries.compactMap { entry -> String? in
            guard entry.kind == "approval", entry.status != "requested" else { return nil }
            return entry.approvalId
        })
        var sealedThreadStatus: [String: String] = [:]
        for entry in entries {
            if entry.kind == "thread_land", let tid = entry.threadId {
                sealedThreadStatus[tid] = "landed"
            } else if entry.kind == "thread_discard", let tid = entry.threadId {
                sealedThreadStatus[tid] = "discarded"
            }
        }

        let threadsById = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let reviewerIds = ReviewerProvenance.reviewerThreadIds(threads: threadsById, entries: entries)
        let monologueIds = MonologueProvenance.monologueThreadIds(threads: threadsById, entries: entries)
        let pagesByThread = indexPageIdsByThread(pages)
        let designsByThread = indexDesignIdsByThread(designs)
        let pageOwnersById = buildPageOwnersById(pages)
        let designOwnersById = buildDesignOwnersById(designs)
        let knownPageIds = Set(pages.map(\.id))
        let knownDesignIds = Set(designs.map(\.id))
        let knownThreadIds = Set(threads.map(\.id))

        let topLevelCandidates = threads.filter { $0.parentId == "main" }
        var childrenByHost: [String: [ThreadSummary]] = [:]
        var attachedReviewerIds = Set<String>()
        var parentByAttachedId: [String: String] = [:]

        for thr in threads {
            if thr.parentId != "main" && knownThreadIds.contains(thr.parentId) {
                if !wouldCreateCycle(childId: thr.id, hostId: thr.parentId, parentByAttachedId: parentByAttachedId) {
                    parentByAttachedId[thr.id] = thr.parentId
                    childrenByHost[thr.parentId, default: []].append(thr)
                }
                continue
            }
            if thr.parentId == "main" && reviewerIds.contains(thr.id) {
                if let hostId = resolveReviewerHostThread(
                    thr,
                    reviewerIds: reviewerIds,
                    topLevelCandidates: topLevelCandidates,
                    knownThreadIds: knownThreadIds,
                    topicIdByThread: topicIdByThread,
                    existingParents: parentByAttachedId,
                    threadsById: threadsById
                ) {
                    parentByAttachedId[thr.id] = hostId
                    attachedReviewerIds.insert(thr.id)
                    childrenByHost[hostId, default: []].append(thr)
                }
            }
        }

        func dayBucket(_ iso: String) -> String {
            guard let date = PitchforkTime.parse(iso) else { return "today" }
            return calendar.isDateInToday(date) ? "today" : "earlier"
        }

        func tsMs(_ iso: String) -> Double {
            PitchforkTime.parse(iso)?.timeIntervalSince1970 ?? 0
        }

        var items: [WorkTreeItem] = []

        for thr in topLevelCandidates where !attachedReviewerIds.contains(thr.id) {
            let topic = topicByThread[thr.id]
            if hasFilter && (topic == nil || !filterSet.contains(topic!.id)) { continue }
            let seal = sealedThreadStatus[thr.id]
            let effectiveStatus = seal ?? thr.status
            let isSealed = (thr.sealedAt != nil) || (seal != nil)
            let isRunning = !isSealed && (effectiveStatus == "active" || effectiveStatus == "waiting_approval" || effectiveStatus == "waiting_human" || effectiveStatus == "waiting_children")
            let isReadyToLand = !isSealed && effectiveStatus == "ready_to_land"
            let timestamp = !thr.updatedAt.isEmpty ? thr.updatedAt : thr.createdAt

            let rawChildren = (childrenByHost[thr.id] ?? []).sorted { tsMs($0.updatedAt.isEmpty ? $0.createdAt : $0.updatedAt) > tsMs($1.updatedAt.isEmpty ? $1.createdAt : $1.updatedAt) }
            var activeChildren: [WorkTreeChildItem] = []
            var discardedChildren: [WorkTreeChildItem] = []
            for child in rawChildren {
                let childSeal = sealedThreadStatus[child.id]
                let childStatus = childSeal ?? child.status
                let childInput = SourceInput(
                    key: "thr:\(child.id)",
                    kind: "thread",
                    title: child.title,
                    goal: child.goal,
                    outcome: child.landSummary,
                    status: childStatus,
                    role: child.role
                )
                let childSum = resolveSummary(for: childInput, serverSummaries: serverSummaries)
                let childTs = !child.updatedAt.isEmpty ? child.updatedAt : child.createdAt
                let mapped = WorkTreeChildItem(
                    id: child.id,
                    title: childSum.headline,
                    summary: childSum.summary,
                    bullets: extractSummaryBullets(from: childSum),
                    recap: childSum.recap,
                    tone: threadDotTone(status: childStatus, sealed: child.sealedAt != nil || childSeal != nil),
                    timestamp: PitchforkTime.compactAge(since: childTs),
                    threadId: child.id,
                    role: child.role,
                    status: childStatus,
                    discarded: childStatus == "discarded",
                    isReview: reviewerIds.contains(child.id),
                    isMonologue: monologueIds.contains(child.id)
                )
                if mapped.discarded { discardedChildren.append(mapped) }
                else { activeChildren.append(mapped) }
            }

            let thrInput = SourceInput(
                key: "thr:\(thr.id)",
                kind: "thread",
                title: thr.title,
                goal: thr.goal,
                outcome: thr.landSummary,
                status: effectiveStatus,
                role: thr.role
            )
            let thrSum = resolveSummary(for: thrInput, serverSummaries: serverSummaries)
            let thrBullets = extractSummaryBullets(from: thrSum)
            let artifacts = resolveThreadArtifacts(
                thread: thr,
                children: rawChildren,
                pagesByThread: pagesByThread,
                designsByThread: designsByThread,
                knownPageIds: knownPageIds,
                knownDesignIds: knownDesignIds,
                pageOwnersById: pageOwnersById,
                designOwnersById: designOwnersById
            )
            let rawDetail: String? = (thr.landSummary != nil && thr.landSummary != thrSum.recap) ? thr.landSummary : nil
            let statusLabel: String? = {
                if isReadyToLand { return "Ready to land" }
                switch effectiveStatus {
                case "waiting_approval": return "Needs approval"
                case "waiting_human": return "Needs input"
                case "failed": return "Failed"
                case "discarded": return "Discarded"
                default: return nil
                }
            }()
            let isMono = monologueIds.contains(thr.id)
            let isRev = reviewerIds.contains(thr.id)
            let haystackParts = [thrSum.headline, thrSum.summary, thr.title, topic?.title ?? "", isMono ? "monologue" : "", isRev ? "review" : ""]
                + thrBullets
                + activeChildren.map { "\($0.title) \($0.summary) \($0.isMonologue ? "monologue" : "") \($0.isReview ? "review" : "")" }
                + discardedChildren.map { "\($0.title) \($0.summary) \($0.isMonologue ? "monologue" : "") \($0.isReview ? "review" : "")" }

            items.append(WorkTreeItem(
                id: "thr:\(thr.id)",
                section: (isRunning || isReadyToLand) ? "active" : dayBucket(timestamp),
                title: thrSum.headline,
                summary: thrSum.summary,
                bullets: thrBullets,
                recap: thrSum.recap,
                rawDetail: rawDetail,
                statusLabel: statusLabel,
                rollupLabel: buildRollupLabel(active: activeChildren, discarded: discardedChildren),
                tone: threadDotTone(status: effectiveStatus, sealed: isSealed),
                isMonologue: isMono,
                isReviewer: isRev,
                projectLabel: topic?.title,
                timestamp: timestamp,
                timestampMs: tsMs(timestamp),
                kind: "thread",
                ledgerSeq: thr.forkSeq,
                threadId: thr.id,
                haystack: haystackParts.joined(separator: " ").lowercased(),
                children: activeChildren,
                discardedChildren: discardedChildren,
                wikiPages: [],
                pageIds: artifacts.pageIds,
                designIds: artifacts.designIds
            ))
        }

        var wikiCommits: [WikiCommitCandidate] = []
        var monoWikiCommits: [WikiCommitCandidate] = []

        for entry in entries {
            if entry.kind == "approval" {
                guard entry.status == "requested",
                      let aid = entry.approvalId,
                      !resolvedApprovalIds.contains(aid)
                else { continue }
                let topic = entry.threadId.flatMap { topicByThread[$0] }
                if hasFilter && (topic == nil || !filterSet.contains(topic!.id)) { continue }
                let input = SourceInput(
                    key: "appr:\(aid)",
                    kind: "approval",
                    title: entry.summary,
                    status: entry.status
                )
                let sum = resolveSummary(for: input, serverSummaries: serverSummaries)
                let bullets = extractSummaryBullets(from: sum)
                let allowedApprovalOwners: Set<String>? = (entry.threadId != nil && entry.threadId != "main") ? [entry.threadId!] : nil
                let explicit = collectExplicitArtifactIds(
                    texts: [entry.summary],
                    refs: entry.refs,
                    knownPageIds: knownPageIds,
                    knownDesignIds: knownDesignIds,
                    pageOwnersById: pageOwnersById,
                    designOwnersById: designOwnersById,
                    allowedOwnerThreadIds: allowedApprovalOwners
                )
                let rawDetail: String? = (entry.summary != nil && entry.summary != sum.headline && entry.summary != sum.recap) ? entry.summary : nil
                let haystack = ([sum.headline, sum.summary, sum.recap ?? "", topic?.title ?? ""] + bullets).joined(separator: " ").lowercased()
                items.append(WorkTreeItem(
                    id: "appr:\(aid)",
                    section: "active",
                    title: sum.headline,
                    summary: sum.summary,
                    bullets: bullets,
                    recap: sum.recap,
                    rawDetail: rawDetail,
                    statusLabel: "Needs review",
                    rollupLabel: nil,
                    tone: "warning",
                    isMonologue: false,
                    isReviewer: false,
                    projectLabel: topic?.title,
                    timestamp: entry.createdAt,
                    timestampMs: tsMs(entry.createdAt),
                    kind: "approval",
                    ledgerSeq: entry.seq,
                    threadId: (entry.threadId != nil && entry.threadId != "main") ? entry.threadId : nil,
                    haystack: haystack,
                    children: [],
                    discardedChildren: [],
                    wikiPages: [],
                    pageIds: explicit.pageIds,
                    designIds: explicit.designIds
                ))
            } else if entry.kind == "message" && entry.isQuietUpdate {
                let topic = entry.topicId.flatMap { topicById[$0] }
                if hasFilter && (topic == nil || !filterSet.contains(topic!.id)) { continue }
                let input = SourceInput(
                    key: "quiet:\(entry.id)",
                    kind: "quiet",
                    body: entry.text
                )
                let sum = resolveSummary(for: input, serverSummaries: serverSummaries)
                let bullets = extractSummaryBullets(from: sum)
                let explicit = collectExplicitArtifactIds(
                    texts: [entry.text],
                    refs: entry.refs,
                    knownPageIds: knownPageIds,
                    knownDesignIds: knownDesignIds,
                    pageOwnersById: pageOwnersById,
                    designOwnersById: designOwnersById,
                    allowedOwnerThreadIds: nil
                )
                let isMonoQuiet = entry.text?.lowercased().hasPrefix("internal monologue") == true
                    || (entry.sourceEntries?.contains(where: { $0.contains("monologue") }) == true)
                let rawDetail: String? = {
                    guard let t = entry.text, t.count > sum.summary.count + 24 else { return nil }
                    return t
                }()
                let haystack = ([sum.headline, sum.summary, sum.recap ?? "", topic?.title ?? "", isMonoQuiet ? "monologue" : ""] + bullets)
                    .joined(separator: " ")
                    .lowercased()
                items.append(WorkTreeItem(
                    id: "quiet:\(entry.id)",
                    section: dayBucket(entry.createdAt),
                    title: sum.headline,
                    summary: sum.summary,
                    bullets: bullets,
                    recap: sum.recap,
                    rawDetail: rawDetail,
                    statusLabel: nil,
                    rollupLabel: nil,
                    tone: "info",
                    isMonologue: isMonoQuiet,
                    isReviewer: false,
                    projectLabel: topic?.title,
                    timestamp: entry.createdAt,
                    timestampMs: tsMs(entry.createdAt),
                    kind: "quiet",
                    ledgerSeq: entry.seq,
                    threadId: nil,
                    haystack: haystack,
                    children: [],
                    discardedChildren: [],
                    wikiPages: [],
                    pageIds: explicit.pageIds,
                    designIds: explicit.designIds
                ))
            } else if entry.kind == "wiki_commit" {
                if hasFilter { continue }
                let candidate = WikiCommitCandidate(
                    id: entry.id,
                    seq: entry.seq,
                    createdAt: entry.createdAt,
                    paths: entry.paths ?? [],
                    gitCommit: entry.gitCommit,
                    sourceEntries: entry.sourceEntries
                )
                if MonologueProvenance.isMonologueWikiCommit(entry, monologueThreadIds: monologueIds, strict: false) {
                    monoWikiCommits.append(candidate)
                } else {
                    wikiCommits.append(candidate)
                }
            }
        }

        for (isMonoGroup, bucket) in [(false, wikiCommits), (true, monoWikiCommits)] {
            for grp in coalesceWikiCommits(bucket) {
                let wikiPages = grp.paths.map { WorkTreeWikiPage(path: $0, label: humanWikiLabel($0)) }
                let haystack = ([grp.headline, grp.summary, isMonoGroup ? "monologue" : ""] + grp.labels)
                    .joined(separator: " ")
                    .lowercased()
                items.append(WorkTreeItem(
                    id: "\(isMonoGroup ? "mono:" : "")\(grp.key)",
                    section: dayBucket(grp.latestAt),
                    title: grp.headline,
                    summary: grp.summary,
                    bullets: [],
                    recap: nil,
                    rawDetail: nil,
                    statusLabel: nil,
                    rollupLabel: nil,
                    tone: "muted",
                    isMonologue: isMonoGroup,
                    isReviewer: false,
                    projectLabel: nil,
                    timestamp: grp.latestAt,
                    timestampMs: tsMs(grp.latestAt),
                    kind: "wiki",
                    ledgerSeq: grp.latestSeq,
                    threadId: nil,
                    haystack: haystack,
                    children: [],
                    discardedChildren: [],
                    wikiPages: wikiPages,
                    pageIds: [],
                    designIds: []
                ))
            }
        }

        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = items.filter { item in
            if filterMode == "active" && item.section != "active" { return false }
            if filterMode == "decisions" && item.kind != "approval" { return false }
            guard !q.isEmpty else { return true }
            return item.haystack.contains(q)
        }
        return filtered.sorted { $0.timestampMs > $1.timestampMs }
    }
}
