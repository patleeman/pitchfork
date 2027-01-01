import Foundation

/// Pure Swift parser and formatter for continuous-learning reflection JSON outputs.
///
/// Mirrors `packages/core/src/reflection.ts` so iOS Inbox cards, inline peeks, and
/// `ThreadDetailView` never display a raw minified JSON blob or dangling summary
/// teaser (such as `"see note 7"`).
public enum ReflectionFormatter: Sendable {
    public struct Recommendation: Sendable, Equatable {
        public let target: String?
        public let action: String?
        public let note: String?
        public let why: String?
        public let sources: [String]
        public let draftRules: [String]
        public let draftSummary: String?
    }

    public struct ParsedOutput: Sendable, Equatable {
        public let outcome: String
        public let summary: String?
        public let recommendations: [Recommendation]
        public let skipped: [String]
        public let truncated: Bool
    }

    private static let danglingNoteRefPattern =
        #"(?:\s*[;—–-]\s*|\s*\(\s*|\s+)see\s+(?:note|item|rec(?:ommendation)?)\s*#?\d+\s*\)?\.?$"#

    public static func parse(_ raw: String) -> ParsedOutput? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("{") else { return nil }

        guard let data = trimmed.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any]
        else {
            return parseTruncated(trimmed)
        }

        let outcomeRaw = object["outcome"] as? String
        let recsRaw = object["recommendations"] as? [[String: Any]]
        let isReflectionOutcome = outcomeRaw == "noop" || outcomeRaw == "recommendations" || outcomeRaw == "failed"
        let hasRecs = (recsRaw?.isEmpty == false)
        guard isReflectionOutcome || hasRecs else { return nil }

        let summary = cleanNonEmpty(object["summary"] as? String)
        let recommendations = (recsRaw ?? []).compactMap(parseRecommendation)
        let skipped = cleanStringArray(object["skipped"])

        return ParsedOutput(
            outcome: outcomeRaw ?? "unknown",
            summary: summary,
            recommendations: recommendations,
            skipped: skipped,
            truncated: false
        )
    }

    public static func formatSummary(_ raw: String, maxLength: Int = 240) -> String? {
        guard let parsed = parse(raw) else { return nil }
        if parsed.outcome == "noop" {
            return "No wiki updates needed."
        }

        var text: String
        if let summary = parsed.summary {
            text = stripDanglingRef(summary)
        } else if !parsed.recommendations.isEmpty {
            let counts = summarizeTargets(parsed.recommendations)
            var parts: [String] = []
            if counts.updates > 0 {
                parts.append("\(counts.updates) wiki proposal\(counts.updates == 1 ? "" : "s")")
            }
            if let note = counts.autonomyNote {
                parts.append(note)
            }
            text = parts.isEmpty ? "Reflection recommendations ready." : "\(parts.joined(separator: ". "))."
        } else if parsed.outcome == "failed" {
            text = "Reflection failed without details."
        } else {
            text = "Reflection output ready for review."
        }

        if !parsed.recommendations.isEmpty {
            let counts = summarizeTargets(parsed.recommendations)
            let targets = parsed.recommendations
                .filter { !isAutonomyOrNoop($0) }
                .compactMap(\.target)
            let hasAutonomyMention = text.range(of: "autonomy", options: .caseInsensitive) != nil
            let hasPathMention = text.range(of: #"/(?:domains|projects|roles|skills|root\.md)"#, options: .regularExpression) != nil
            var extras: [String] = []
            if let note = counts.autonomyNote, !hasAutonomyMention {
                extras.append(note)
            } else if counts.updates > 0, !targets.isEmpty, !hasPathMention {
                let shown = Array(targets.prefix(3))
                let more = counts.updates > shown.count ? " +\(counts.updates - shown.count) more" : ""
                extras.append("Targets: \(shown.joined(separator: ", "))\(more)")
            }
            if !extras.isEmpty {
                let base = hasTerminalPunctuation(text) ? text : "\(text)."
                let candidate = "\(base) \(extras.joined(separator: " · "))"
                if candidate.count <= maxLength {
                    text = candidate
                }
            }
        }

        return truncateCleanly(text, maxLength: maxLength)
    }

    public static func formatMarkdown(_ raw: String, maxLength: Int = 16_000) -> String? {
        guard let parsed = parse(raw) else { return nil }
        if parsed.outcome == "noop" {
            return "No wiki updates needed."
        }

        let tiers: [(rules: Bool, why: Bool, sources: Bool, skipped: Bool)] = [
            (true, true, true, true),
            (true, true, false, true),
            (true, false, false, false),
            (false, true, false, false),
            (false, false, false, false),
        ]

        for tier in tiers {
            let rendered = assembleMarkdown(
                parsed,
                includeRules: tier.rules,
                includeWhy: tier.why,
                includeSources: tier.sources,
                includeSkipped: tier.skipped
            )
            if rendered.count <= maxLength {
                return rendered
            }
        }

        let minimal = assembleMarkdown(
            parsed,
            includeRules: false,
            includeWhy: false,
            includeSources: false,
            includeSkipped: false
        )
        return truncateAtLine(minimal, maxLength: maxLength)
    }

    public static func prettyPrintedJSON(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let data = trimmed.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data, options: []),
              let pretty = try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys]),
              let text = String(data: pretty, encoding: .utf8)
        else {
            return trimmed
        }
        return text
    }

    // MARK: - Private Helpers

    private static func parseRecommendation(_ raw: [String: Any]) -> Recommendation? {
        let target = cleanNonEmpty(raw["target"] as? String) ?? cleanNonEmpty(raw["path"] as? String)
        let action = cleanNonEmpty(raw["action"] as? String)
        let note = cleanNonEmpty(raw["note"] as? String)
        let why = cleanNonEmpty(raw["why"] as? String)
            ?? cleanNonEmpty(raw["reason"] as? String)
            ?? cleanNonEmpty(raw["rationale"] as? String)
        let sources = cleanStringArray(raw["sources"])

        var draftRules = cleanStringArray(raw["draft_rules"] ?? raw["draftRules"] ?? raw["rules"])
        if draftRules.isEmpty, let body = (raw["draft_body"] ?? raw["draftBody"]) as? [String: Any] {
            draftRules = cleanStringArray(body["Rules"] ?? body["rules"])
        }
        let fm = (raw["draft_frontmatter"] ?? raw["draftFrontmatter"]) as? [String: Any]
        let draftSummary = cleanNonEmpty(fm?["summary"] as? String)

        guard target != nil || action != nil || note != nil || why != nil || !draftRules.isEmpty else {
            return nil
        }

        return Recommendation(
            target: target,
            action: action,
            note: note,
            why: why,
            sources: sources,
            draftRules: draftRules,
            draftSummary: draftSummary
        )
    }

    private static func parseTruncated(_ trimmed: String) -> ParsedOutput? {
        guard let outcomeMatch = firstCapture(
            pattern: #""outcome"\s*:\s*"(noop|recommendations|failed)""#,
            in: trimmed
        ) else {
            return nil
        }
        let summary = firstCapture(
            pattern: #""summary"\s*:\s*"((?:\\.|[^"\\])*)""#,
            in: trimmed
        ).flatMap { cleanNonEmpty(unescapeJSONString($0)) }

        var recs: [Recommendation] = []
        if let regex = try? NSRegularExpression(pattern: #""target"\s*:\s*"((?:\\.|[^"\\])*)""#) {
            let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
            for match in regex.matches(in: trimmed, range: range) {
                guard match.numberOfRanges > 1,
                      let r = Range(match.range(at: 1), in: trimmed),
                      let target = cleanNonEmpty(unescapeJSONString(String(trimmed[r])))
                else { continue }
                recs.append(
                    Recommendation(
                        target: target,
                        action: nil,
                        note: nil,
                        why: nil,
                        sources: [],
                        draftRules: [],
                        draftSummary: nil
                    )
                )
            }
        }

        return ParsedOutput(
            outcome: outcomeMatch,
            summary: summary,
            recommendations: recs,
            skipped: [],
            truncated: true
        )
    }

    private static func assembleMarkdown(
        _ parsed: ParsedOutput,
        includeRules: Bool,
        includeWhy: Bool,
        includeSources: Bool,
        includeSkipped: Bool
    ) -> String {
        var sections: [String] = []

        if let summary = parsed.summary {
            let displaySummary = (!parsed.recommendations.isEmpty && !parsed.truncated)
                ? summary
                : stripDanglingRef(summary)
            sections.append(displaySummary)
        } else if parsed.outcome == "failed" {
            sections.append("Reflection failed without details.")
        }

        if !parsed.recommendations.isEmpty {
            var lines: [String] = []
            for (idx, rec) in parsed.recommendations.enumerated() {
                let num = idx + 1
                if isAutonomyOrNoop(rec) {
                    let heading = rec.note ?? (rec.action != "noop" ? rec.action : nil) ?? "Note"
                    if includeWhy, let why = rec.why {
                        lines.append("\(num). **\(heading)** — \(why)")
                    } else {
                        lines.append("\(num). **\(heading)**")
                    }
                    continue
                }

                let target = rec.target.map { "`\($0)`" } ?? "Proposal"
                let action = rec.action.map { " — \($0)" } ?? ""
                lines.append("\(num). **\(target)**\(action)")

                if includeRules {
                    if let ds = rec.draftSummary {
                        lines.append("   - Summary: \(ds)")
                    }
                    for rule in rec.draftRules {
                        lines.append("   - \(stripLeadingBullet(rule))")
                    }
                }
                if includeWhy, let why = rec.why {
                    lines.append("   - *Why:* \(why)")
                }
                if includeSources, let src = formatSourceCount(rec.sources) {
                    lines.append("   - *Sources:* \(src)")
                }
            }
            sections.append(lines.joined(separator: "\n"))
        }

        if parsed.truncated {
            sections.append("*Output was truncated. Open the worker tab for details.*")
        }

        if includeSkipped && !parsed.skipped.isEmpty {
            let skipLines = ["**Skipped**"] + parsed.skipped.map { "- \(stripLeadingBullet($0))" }
            sections.append(skipLines.joined(separator: "\n"))
        }

        return sections.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func isAutonomyOrNoop(_ rec: Recommendation) -> Bool {
        let target = (rec.target ?? "").lowercased()
        let action = (rec.action ?? "").lowercased()
        return target == "none" || action == "noop" || (rec.note != nil && rec.target == nil)
    }

    private static func summarizeTargets(_ recs: [Recommendation]) -> (updates: Int, autonomyNote: String?) {
        var updates = 0
        var autonomyNote: String?
        for rec in recs {
            if isAutonomyOrNoop(rec) {
                if autonomyNote == nil, let note = rec.note {
                    autonomyNote = note
                }
            } else if rec.target != nil {
                updates += 1
            }
        }
        return (updates, autonomyNote)
    }

    private static func formatSourceCount(_ sources: [String]) -> String? {
        guard !sources.isEmpty else { return nil }
        var ledger = 0
        var threads = 0
        var other = 0
        for s in sources {
            if s.hasPrefix("ledger:") { ledger += 1 }
            else if s.hasPrefix("thread:") { threads += 1 }
            else { other += 1 }
        }
        var parts: [String] = []
        if ledger > 0 { parts.append("\(ledger) ledger \(ledger == 1 ? "entry" : "entries")") }
        if threads > 0 { parts.append("\(threads) \(threads == 1 ? "thread" : "threads")") }
        if other > 0 { parts.append("\(other) \(other == 1 ? "ref" : "refs")") }
        return parts.joined(separator: ", ")
    }

    private static func stripDanglingRef(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let regex = try? NSRegularExpression(pattern: danglingNoteRefPattern, options: [.caseInsensitive]) else {
            return trimmed
        }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        let cleaned = regex.stringByReplacingMatches(in: trimmed, range: range, withTemplate: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return trimmed }
        return hasTerminalPunctuation(cleaned) ? cleaned : "\(cleaned)."
    }

    private static func hasTerminalPunctuation(_ text: String) -> Bool {
        guard let last = text.last else { return false }
        return last == "." || last == "!" || last == "?"
    }

    private static func stripLeadingBullet(_ text: String) -> String {
        text.replacingOccurrences(of: #"^\s*[-*•]\s+"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func cleanNonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func cleanStringArray(_ raw: Any?) -> [String] {
        guard let list = raw as? [Any] else { return [] }
        return list.compactMap { cleanNonEmpty($0 as? String) }
    }

    private static func firstCapture(pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..<text.endIndex, in: text)),
              match.numberOfRanges > 1,
              let range = Range(match.range(at: 1), in: text)
        else { return nil }
        return String(text[range])
    }

    private static func unescapeJSONString(_ raw: String) -> String {
        let wrapped = "\"\(raw)\""
        if let data = wrapped.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(String.self, from: data) {
            return decoded
        }
        return raw
            .replacingOccurrences(of: "\\\"", with: "\"")
            .replacingOccurrences(of: "\\n", with: "\n")
            .replacingOccurrences(of: "\\t", with: "\t")
            .replacingOccurrences(of: "\\\\", with: "\\")
    }

    private static func truncateCleanly(_ text: String, maxLength: Int) -> String {
        guard text.count > maxLength else { return text }
        let slice = String(text.prefix(max(1, maxLength - 1)))
        if let idx = slice.lastIndex(of: " "),
           slice.distance(from: slice.startIndex, to: idx) > Int(Double(maxLength) * 0.6) {
            return "\(String(slice[..<idx]).trimmingCharacters(in: .whitespacesAndNewlines))…"
        }
        return "\(slice.trimmingCharacters(in: .whitespacesAndNewlines))…"
    }

    private static func truncateAtLine(_ text: String, maxLength: Int) -> String {
        guard text.count > maxLength else { return text }
        let slice = String(text.prefix(max(1, maxLength - 1)))
        if let idx = slice.lastIndex(of: "\n"),
           slice.distance(from: slice.startIndex, to: idx) > Int(Double(maxLength) * 0.5) {
            return "\(String(slice[..<idx]).trimmingCharacters(in: .whitespacesAndNewlines))…"
        }
        return "\(slice.trimmingCharacters(in: .whitespacesAndNewlines))…"
    }
}
