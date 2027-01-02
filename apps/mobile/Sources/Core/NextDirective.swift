import Foundation

/// A single inline action button attached to a **By the way** note inside `::next{...}`.
public struct NextBtwAction: Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let draftText: String

    public init(label: String, draftText: String) {
        self.id = label
        self.label = label
        self.draftText = draftText
    }
}

/// A calm observation row inside the **By the way** section of a `::next{...}` card.
public struct NextBtwNote: Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let text: String
    public let isBug: Bool
    public let actions: [NextBtwAction]

    /// Fallback draft text when tapping a non-bug note that has no explicit inline `->` actions.
    public var defaultDraftText: String {
        "Follow up on: \(text)"
    }

    public init(text: String, actions: [NextBtwAction] = []) {
        self.id = text
        self.text = text
        self.isBug = text.hasPrefix("🐛")
        if !actions.isEmpty {
            self.actions = actions
        } else if self.isBug {
            self.actions = [
                NextBtwAction(label: "Fix this", draftText: "Fix this: \(text)")
            ]
        } else {
            self.actions = []
        }
    }
}

/// Parsed BB Studio-compatible `::next{...}` directive attached to an assistant message.
public struct NextDirective: Equatable, Sendable {
    public static let maxReplyItems = 6
    public static let maxDoItems = 6
    public static let maxBtwItems = 3
    public static let maxBtwActions = 4
    public static let maxSummaryLength = 200
    public static let maxResultLength = 280
    public static let maxItemLength = 120
    public static let maxNoteLength = 320
    public static let maxActionLabelLength = 60

    public let summary: String?
    public let result: String?
    public let reply: [String]
    public let ask: [String]
    public let notes: [NextBtwNote]

    public var isEmpty: Bool {
        summary == nil && result == nil && reply.isEmpty && ask.isEmpty && notes.isEmpty
    }

    public init(
        summary: String? = nil,
        result: String? = nil,
        reply: [String] = [],
        ask: [String] = [],
        notes: [NextBtwNote] = []
    ) {
        self.summary = summary
        self.result = result
        self.reply = reply
        self.ask = ask
        self.notes = notes
    }

    // MARK: - Parsing & Stripping

    /// Result of separating `::next{...}` directives from rendered Markdown content.
    public struct ParsedDocument: Equatable, Sendable {
        public let cleanMarkdown: String
        public let nextDirective: NextDirective?

        public init(cleanMarkdown: String, nextDirective: NextDirective?) {
            self.cleanMarkdown = cleanMarkdown
            self.nextDirective = nextDirective
        }
    }

    /// Parses the last valid `::next{...}` directive outside fenced code blocks and inline backticks.
    public static func parse(in markdown: String) -> NextDirective? {
        extract(from: markdown).nextDirective
    }

    /// Extracts the last valid `::next{...}` directive and returns Markdown with all standalone
    /// `::next{...}` directive lines removed (preserving fenced code blocks and inline backticks).
    public static func extract(from markdown: String) -> ParsedDocument {
        guard markdown.contains("::next") else {
            return ParsedDocument(cleanMarkdown: markdown, nextDirective: nil)
        }

        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")

        var keptLines: [String] = []
        keptLines.reserveCapacity(lines.count)
        var lastDirective: NextDirective?
        var activeFence: (char: Character, count: Int)?
        var strippedAny = false

        for line in lines {
            if let fence = activeFence {
                keptLines.append(line)
                if isCodeFenceClose(line, char: fence.char, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }

            if let opening = parseCodeFenceOpen(line) {
                activeFence = opening
                keptLines.append(line)
                continue
            }

            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let parsed = parseDirectiveLine(trimmed) {
                strippedAny = true
                if !parsed.isEmpty {
                    lastDirective = parsed
                }
                continue
            }

            keptLines.append(line)
        }

        guard strippedAny else {
            return ParsedDocument(cleanMarkdown: markdown, nextDirective: nil)
        }

        // Trim trailing blank lines introduced by removing a trailing directive line.
        while let last = keptLines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            keptLines.removeLast()
        }
        return ParsedDocument(
            cleanMarkdown: keptLines.joined(separator: "\n"),
            nextDirective: lastDirective
        )
    }

    /// Strips completed `::next{...}` / `::page{...}` / `::design{...}` lines and any incomplete trailing
    /// `::next{...`, `::page{...`, or `::design{...` prefix during live streaming so raw directive syntax never flashes on screen.
    public static func stripStreamingTrailingDirective(from text: String) -> String {
        guard text.contains("::") else { return text }

        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")

        var keptLines: [String] = []
        keptLines.reserveCapacity(lines.count)
        var activeFence: (char: Character, count: Int)?
        var strippedAny = false

        for (index, line) in lines.enumerated() {
            if let fence = activeFence {
                keptLines.append(line)
                if isCodeFenceClose(line, char: fence.char, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }

            if let opening = parseCodeFenceOpen(line) {
                activeFence = opening
                keptLines.append(line)
                continue
            }

            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if parseDirectiveLine(trimmed) != nil
                || AskDirective.parseLine(trimmed) != nil
                || MarkdownPageRef.parseLine(trimmed) != nil
                || DesignDirective.parseLine(trimmed) != nil
                || VisualDirectiveSummary.parseLine(trimmed) != nil
                || AudioDirective.parseLine(trimmed) != nil {
                strippedAny = true
                continue
            }

            // Hide incomplete trailing `::next{...`, `::ask{...`, `::page{...`, or `::design{...`
            // (including inline directives mid-sentence on the last line).
            let isLastLine = index == lines.count - 1
            if isLastLine {
                if isIncompleteTrailingDirectivePrefix(trimmed) {
                    strippedAny = true
                    continue
                }
                let cleanedInline = AskDirective.stripIncompleteInlineTrailing(
                    from: InlineDirectives.stripIncompleteTrailing(from: line)
                )
                if cleanedInline != line {
                    strippedAny = true
                    if !cleanedInline.trimmingCharacters(in: .whitespaces).isEmpty {
                        keptLines.append(cleanedInline)
                    }
                    continue
                }
            }

            keptLines.append(line)
        }

        guard strippedAny else { return text }

        while let last = keptLines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            keptLines.removeLast()
        }
        return keptLines.joined(separator: "\n")
    }

    /// Detects and strips a trailing unclosed ```` ```html-embed ```` or ```` ```html-preview ````
    /// fence during live streaming so raw HTML never dumps onto the screen mid-stream.
    public static func stripUnclosedHTMLEmbedFence(from text: String) -> (visibleText: String, isPendingHTMLEmbed: Bool) {
        let lower = text.lowercased()
        guard lower.contains("html-embed") || lower.contains("html-preview") else {
            return (text, false)
        }

        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")

        var activeFence: (char: Character, count: Int, language: String, startLine: Int)?
        for (index, line) in lines.enumerated() {
            if let fence = activeFence {
                if isCodeFenceClose(line, char: fence.char, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }
            if let opening = parseCodeFenceOpenWithLanguage(line) {
                activeFence = (char: opening.char, count: opening.count, language: opening.language, startLine: index)
            }
        }

        guard let open = activeFence, MarkdownRenderCache.isHTMLEmbedLanguage(open.language) else {
            return (text, false)
        }

        var kept = Array(lines.prefix(open.startLine))
        while let last = kept.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            kept.removeLast()
        }
        return (kept.joined(separator: "\n"), true)
    }

    /// Appends a tapped chip's draft text cleanly into an existing composer draft without auto-sending.
    public static func appendDraft(_ addition: String, to existing: String) -> String {
        let cleaned = addition.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return existing }
        if existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return cleaned
        }
        if existing.hasSuffix("\n") || existing.hasSuffix(" ") || existing.hasSuffix("\t") {
            return "\(existing)\(cleaned)"
        }
        return "\(existing)\n\(cleaned)"
    }

    // MARK: - Single-line Directive & Attribute Scanner

    /// Parses a standalone trimmed `::next{...}` line, supporting escaped quotes `\"` and braces
    /// `{...}` inside quoted values. Returns `nil` when malformed or incomplete.
    public static func parseDirectiveLine(_ trimmedLine: String) -> NextDirective? {
        let prefix = "::next{"
        guard trimmedLine.hasPrefix(prefix), trimmedLine.hasSuffix("}") else {
            return nil
        }

        let bodyStart = trimmedLine.index(trimmedLine.startIndex, offsetBy: prefix.count)
        let bodyEnd = trimmedLine.index(before: trimmedLine.endIndex)
        guard bodyStart <= bodyEnd else { return nil }

        let inner = trimmedLine[bodyStart..<bodyEnd]
        guard let attributes = parseAttributes(inner) else {
            return nil
        }

        let summary = parseBriefingText(attributes["summary"], max: maxSummaryLength)
        let result = parseBriefingText(attributes["result"], max: maxResultLength)
        let reply = parseItems(attributes["reply"], max: maxReplyItems)
        let ask = parseItems(attributes["do"], max: maxDoItems)
        let btwNotes = parseNotes(attributes["btw"], max: maxBtwItems)
        let notes = btwNotes.isEmpty ? parseNotes(attributes["explore"], max: maxBtwItems) : btwNotes

        return NextDirective(
            summary: summary,
            result: result,
            reply: reply,
            ask: ask,
            notes: notes
        )
    }

    /// Scans `key="value"` pairs while honoring `\"`, `\\`, `\n`, `\r`, `\t`, and literal `{...}`
    /// inside quotes. Returns `nil` if a quoted value is unclosed or a closing `}` occurred outside quotes.
    static func parseAttributes(_ source: Substring) -> [String: String]? {
        var attributes: [String: String] = [:]
        var idx = source.startIndex

        while idx < source.endIndex {
            // Skip whitespace between attributes.
            while idx < source.endIndex, source[idx].isWhitespace {
                idx = source.index(after: idx)
            }
            if idx >= source.endIndex { break }

            // Read attribute key ([A-Za-z][\w-]*).
            let keyStart = idx
            guard let first = source[idx].asciiValue,
                  (first >= 65 && first <= 90) || (first >= 97 && first <= 122) else {
                return nil
            }
            idx = source.index(after: idx)
            while idx < source.endIndex {
                let ch = source[idx]
                if ch.isASCII && (ch.isLetter || ch.isNumber || ch == "_" || ch == "-") {
                    idx = source.index(after: idx)
                } else {
                    break
                }
            }
            let key = String(source[keyStart..<idx]).lowercased()

            // Skip optional spaces before '='.
            while idx < source.endIndex, source[idx].isWhitespace {
                idx = source.index(after: idx)
            }
            guard idx < source.endIndex, source[idx] == "=" else {
                return nil
            }
            idx = source.index(after: idx)

            // Skip optional spaces after '='.
            while idx < source.endIndex, source[idx].isWhitespace {
                idx = source.index(after: idx)
            }
            guard idx < source.endIndex, source[idx] == "\"" else {
                return nil
            }
            idx = source.index(after: idx)

            // Read quoted value with escape handling; braces inside quotes are literal text.
            var value = ""
            var closed = false
            while idx < source.endIndex {
                let ch = source[idx]
                if ch == "\\" {
                    let nextIdx = source.index(after: idx)
                    guard nextIdx < source.endIndex else { return nil }
                    let escaped = source[nextIdx]
                    switch escaped {
                    case "\"": value.append("\"")
                    case "\\": value.append("\\")
                    case "n": value.append("\n")
                    case "r": value.append("\r")
                    case "t": value.append("\t")
                    default: value.append(escaped)
                    }
                    idx = source.index(after: nextIdx)
                    continue
                }
                if ch == "\"" {
                    closed = true
                    idx = source.index(after: idx)
                    break
                }
                value.append(ch)
                idx = source.index(after: idx)
            }

            guard closed else { return nil }
            attributes[key] = value
        }

        return attributes
    }

    // MARK: - Field Helpers

    public static func parseItems(_ raw: String?, max: Int) -> [String] {
        guard let raw, max > 0 else { return [] }
        var seen = Set<String>()
        var items: [String] = []
        for part in String(raw.prefix(8_000)).components(separatedBy: "|") {
            let cleaned = truncateAtWord(collapseWhitespace(part), max: maxItemLength)
            guard !cleaned.isEmpty, seen.insert(cleaned.lowercased()).inserted else { continue }
            items.append(cleaned)
            if items.count >= max { break }
        }
        return items
    }

    public static func parseNotes(_ raw: String?, max: Int) -> [NextBtwNote] {
        guard let raw, max > 0 else { return [] }
        var seen = Set<String>()
        var notes: [NextBtwNote] = []
        for part in String(raw.prefix(8_000)).components(separatedBy: "|") {
            let split = splitBtwNoteAndActions(part)
            let noteText = truncateAtWord(collapseWhitespace(split.note), max: maxNoteLength)
            guard !noteText.isEmpty, seen.insert(noteText.lowercased()).inserted else { continue }
            let actions = split.actionLabels.map { label in
                NextBtwAction(label: label, draftText: "\(label): \(noteText)")
            }
            notes.append(NextBtwNote(text: noteText, actions: actions))
            if notes.count >= max { break }
        }
        return notes
    }

    /// Splits a `btw` item on the **last** `->` so notes containing arrows such as
    /// `"Update a -> b mapping -> Update mapping ; Ignore"` preserve the note sentence cleanly.
    private static func splitBtwNoteAndActions(_ raw: String) -> (note: String, actionLabels: [String]) {
        guard let sep = raw.range(of: "->", options: .backwards) else {
            return (raw, [])
        }
        let notePart = String(raw[..<sep.lowerBound])
        let actionsPart = String(raw[sep.upperBound...])
        var seen = Set<String>()
        var labels: [String] = []
        for rawLabel in actionsPart.components(separatedBy: ";") {
            let label = truncateAtWord(collapseWhitespace(rawLabel), max: maxActionLabelLength)
            guard !label.isEmpty, seen.insert(label.lowercased()).inserted else { continue }
            labels.append(label)
            if labels.count >= maxBtwActions { break }
        }
        return (notePart, labels)
    }

    private static func parseBriefingText(_ raw: String?, max: Int) -> String? {
        guard let raw else { return nil }
        let cleaned = collapseWhitespace(String(raw.prefix(2_000)))
        guard !cleaned.isEmpty else { return nil }
        return truncateAtWord(cleaned, max: max)
    }

    /// Replaces ASCII control characters (< 0x20) with spaces and collapses whitespace runs,
    /// while preserving quotes `"` and braces `{...}` inside parsed values.
    private static func collapseWhitespace(_ raw: String) -> String {
        let sanitized = String(String.UnicodeScalarView(raw.unicodeScalars.map { scalar in
            scalar.value < 0x20 ? " " : scalar
        }))
        return sanitized.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    private static func truncateAtWord(_ text: String, max: Int) -> String {
        text.pitchforkTruncated(to: max, wordBoundary: true, collapseWhitespace: false)
    }

    private static func isIncompleteTrailingDirectivePrefix(_ trimmed: String) -> Bool {
        for target in ["::next{", "::ask{", "::page{", "::design{", "::visual{", "::audio{"] {
            if trimmed.hasPrefix(target) {
                return true
            }
            if trimmed.hasPrefix("::") && trimmed.count < target.count && target.hasPrefix(trimmed) {
                return true
            }
        }
        return false
    }

    private static func stripUpToThreeLeadingSpaces(_ line: String) -> Substring? {
        var spaces = 0
        var index = line.startIndex
        while index < line.endIndex, line[index] == " " {
            spaces += 1
            if spaces > 3 { return nil }
            index = line.index(after: index)
        }
        return line[index...]
    }

    private static func parseCodeFenceOpen(_ line: String) -> (char: Character, count: Int)? {
        guard let parsed = parseCodeFenceOpenWithLanguage(line) else { return nil }
        return (char: parsed.char, count: parsed.count)
    }

    private static func parseCodeFenceOpenWithLanguage(_ line: String) -> (char: Character, count: Int, language: String)? {
        guard let rest = stripUpToThreeLeadingSpaces(line),
              let first = rest.first,
              first == "`" || first == "~" else {
            return nil
        }
        var count = 0
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx] == first {
            count += 1
            idx = rest.index(after: idx)
        }
        guard count >= 3 else { return nil }
        let info = rest[idx...].trimmingCharacters(in: .whitespaces)
        if first == "`", info.contains("`") {
            return nil
        }
        return (char: first, count: count, language: info)
    }

    private static func isCodeFenceClose(_ line: String, char: Character, minCount: Int) -> Bool {
        guard let rest = stripUpToThreeLeadingSpaces(line) else { return false }
        var count = 0
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx] == char {
            count += 1
            idx = rest.index(after: idx)
        }
        guard count >= minCount else { return false }
        return rest[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }
}
