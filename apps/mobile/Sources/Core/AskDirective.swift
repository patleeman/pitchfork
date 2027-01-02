import Foundation

/// A single interactive option parsed from `::ask{options="A|B"}`.
public struct AskDirectiveOption: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

/// Parsed fail-closed `::ask{title="..." options="A|B" topic="..." urgent="true|false"}`
/// directive matching `@pitchfork/core/src/ask-directive.ts`.
public struct AskDirective: Equatable, Hashable, Sendable {
    public static let maxTitleChars = 120
    public static let maxOptionLabelChars = 64
    public static let maxOptionIdChars = 48
    public static let maxOptions = 4
    public static let maxRawAttrChars = 4_096
    public static let maxTopicChars = 120

    public let title: String
    public let options: [AskDirectiveOption]
    public let topic: String?
    public let urgent: Bool

    public init(
        title: String,
        options: [AskDirectiveOption] = [],
        topic: String? = nil,
        urgent: Bool = false
    ) {
        self.title = title
        self.options = options
        self.topic = topic
        self.urgent = urgent
    }

    public struct ParsedDocument: Equatable, Sendable {
        public let cleanMarkdown: String
        public let asks: [AskDirective]
        public var ask: AskDirective? { asks.last }

        public init(cleanMarkdown: String, asks: [AskDirective]) {
            self.cleanMarkdown = cleanMarkdown
            self.asks = asks
        }
    }

    private static let directivePrefix = "::ask{"

    /// Matches `slugifyOptionId` in `@pitchfork/core/src/attention.ts`.
    public static func slugifyOptionId(_ label: String, fallbackIndex: Int) -> String {
        let lower = label.lowercased()
        var slug = ""
        var prevUnderscore = false
        for scalar in lower.unicodeScalars {
            let isAsciiAlnum = (scalar.value >= 0x61 && scalar.value <= 0x7A)
                || (scalar.value >= 0x30 && scalar.value <= 0x39)
            if isAsciiAlnum {
                slug.unicodeScalars.append(scalar)
                prevUnderscore = false
            } else if !prevUnderscore && !slug.isEmpty {
                slug.append("_")
                prevUnderscore = true
            }
        }
        while slug.hasSuffix("_") { slug.removeLast() }
        if slug.count > maxOptionIdChars {
            slug = String(slug.prefix(maxOptionIdChars))
        }
        while slug.hasSuffix("_") { slug.removeLast() }
        return slug.isEmpty ? "opt_\(fallbackIndex + 1)" : slug
    }

    /// Parses valid `::ask{...}` directives from Markdown while strictly ignoring
    /// top-level, list-nested, and blockquote-nested fenced code blocks as well as
    /// inline backtick code spans (including multiline inline code spans).
    public static func extract(from markdown: String) -> ParsedDocument {
        guard markdown.contains(directivePrefix) else {
            return ParsedDocument(cleanMarkdown: markdown, asks: [])
        }

        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")

        var keptLines: [String] = []
        keptLines.reserveCapacity(lines.count)
        var asks: [AskDirective] = []
        var fenceState: ContainerFenceState?
        var openTickLen = 0

        for line in lines {
            if let active = fenceState {
                let outcome = evaluateContainerFenceLine(line, state: active)
                switch outcome {
                case .closed:
                    fenceState = nil
                    keptLines.append(line)
                    continue
                case .inside:
                    keptLines.append(line)
                    continue
                case .brokenContainer:
                    fenceState = nil
                }
            }

            if openTickLen == 0, let opened = parseContainerFenceOpen(line) {
                fenceState = opened
                keptLines.append(line)
                continue
            }

            if line.contains(directivePrefix) || openTickLen > 0 {
                let scan = scanInlineDirectives(in: line, openTickLen: openTickLen)
                openTickLen = scan.nextOpenTickLen
                if !scan.matches.isEmpty {
                    asks.append(contentsOf: scan.matches.map(\.directive))
                    let stripped = removeRanges(from: line, ranges: scan.matches.map(\.range))
                    if !stripped.trimmingCharacters(in: .whitespaces).isEmpty {
                        keptLines.append(stripped)
                    }
                    continue
                }
            } else {
                openTickLen = advanceInlineCodeSpan(in: line, openTickLen: openTickLen)
            }

            keptLines.append(line)
        }

        guard !asks.isEmpty else {
            return ParsedDocument(cleanMarkdown: markdown, asks: [])
        }

        let joined = keptLines.joined(separator: "\n")
        let collapsed = collapseTripleNewlines(joined).trimmingCharacters(in: .whitespacesAndNewlines)
        return ParsedDocument(cleanMarkdown: collapsed, asks: asks)
    }

    /// Strips valid `::ask{...}` directives from prose without altering code blocks or spans.
    public static func strip(from markdown: String) -> String {
        extract(from: markdown).cleanMarkdown
    }

    /// Parses a single trimmed `::ask{...}` directive line. Fails closed (`nil`) on any syntax error.
    public static func parseLine(_ rawLine: String) -> AskDirective? {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix(directivePrefix),
              let braceIdx = trimmed.firstIndex(of: "{"),
              let endIdx = findBalancedBraceEnd(in: trimmed, openBraceIndex: braceIdx),
              endIdx == trimmed.endIndex else {
            return nil
        }
        let innerStart = trimmed.index(after: braceIdx)
        let innerEnd = trimmed.index(before: endIdx)
        guard innerStart <= innerEnd else { return nil }
        return parseInner(String(trimmed[innerStart..<innerEnd]))
    }

    /// Determines whether an inline `::ask` fallback card should be suppressed because
    /// an open Attention Dock decision already owns the question.
    /// Never suppresses an unrelated message just because its title happens to match an
    /// attention item anchored to a DIFFERENT entry.
    public static func shouldSuppressForAttention(
        ask: AskDirective,
        entryId: String?,
        attentionItems: [AttentionItem]
    ) -> Bool {
        let lowerTitle = ask.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return attentionItems.contains { att in
            guard att.status == .open, att.kind == .decision else { return false }
            if let anchorId = att.anchorEntryId, !anchorId.isEmpty {
                return entryId != nil && anchorId == entryId
            }
            return att.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == lowerTitle
        }
    }

    /// Strips an incomplete trailing `::ask{...` or partial `::a`/`::as`/`::ask` prefix during live streaming.
    public static func stripIncompleteInlineTrailing(from line: String, openTickLen: Int = 0) -> String {
        guard openTickLen > 0 || line.contains("::a") || line.contains("::ask") else { return line }
        var tick = openTickLen
        var idx = line.startIndex
        let scanState = InlineDirectives.LinearDirectiveScanState(text: line, allowSingleQuotes: false)
        var lastCloseBrace: Int?
        for pos in stride(from: scanState.bytes.count - 1, through: 0, by: -1) {
            if scanState.bytes[pos] == 0x7D { lastCloseBrace = pos; break }
        }
        var failedBraces = Set<Int>()
        var utf8Offset = 0

        while idx < line.endIndex {
            if line[idx] == "`" {
                var run = 0
                var cursor = idx
                while cursor < line.endIndex, line[cursor] == "`" {
                    run += 1
                    cursor = line.index(after: cursor)
                    utf8Offset += 1
                }
                if tick == 0 {
                    tick = run
                } else if run == tick {
                    tick = 0
                }
                idx = cursor
                continue
            }
            if tick == 0 {
                let remaining = line[idx...]
                if remaining.hasPrefix(directivePrefix), isValidDirectiveStart(in: line, at: idx) {
                    let braceByteOffset = utf8Offset + directivePrefix.utf8.count - 1
                    if let lastCloseBrace, braceByteOffset < lastCloseBrace,
                       let endByteOffset = scanState.findBalancedEndByteOffset(fromOpenBrace: braceByteOffset, failedBraces: &failedBraces) {
                        let endIdx = line.utf8.index(line.startIndex, offsetBy: endByteOffset)
                        utf8Offset = endByteOffset
                        idx = endIdx
                        continue
                    }
                    var head = String(line[..<idx])
                    while let last = head.last, last == " " || last == "\t" { head.removeLast() }
                    return head
                }
                if remaining.hasPrefix("::a"), isValidDirectiveStart(in: line, at: idx) {
                    let candidate = String(remaining)
                    if candidate.count <= directivePrefix.count && directivePrefix.hasPrefix(candidate) {
                        var head = String(line[..<idx])
                        while let last = head.last, last == " " || last == "\t" { head.removeLast() }
                        return head
                    }
                }
            }
            let nextIdx = line.index(after: idx)
            utf8Offset += line.utf8.distance(from: idx, to: nextIdx)
            idx = nextIdx
        }
        return line
    }

    // MARK: - Strict Attribute & Directive Parsing

    private static func parseInner(_ inner: String) -> AskDirective? {
        guard let attrs = parseStrictAttributes(inner) else { return nil }
        guard let rawTitle = attrs["title"], !rawTitle.isEmpty else { return nil }
        let title = truncateAtWord(normalizeInlineText(rawTitle), maxChars: maxTitleChars)
        guard !title.isEmpty else { return nil }

        let rawUrgent = attrs["urgent"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let rawUrgent, !rawUrgent.isEmpty, rawUrgent != "true", rawUrgent != "false" {
            return nil
        }
        let urgent = rawUrgent == "true"

        let rawTopic = attrs["topic"]
        let topicNormalized = rawTopic.map { String(normalizeInlineText($0).prefix(maxTopicChars)) }
        let topic = (topicNormalized?.isEmpty == false) ? topicNormalized : nil
        let options = parseOptions(attrs["options"])

        return AskDirective(title: title, options: options, topic: topic, urgent: urgent)
    }

    private static func parseStrictAttributes(_ inner: String) -> [String: String]? {
        guard inner.count <= maxRawAttrChars else { return nil }
        var attrs: [String: String] = [:]
        var idx = inner.startIndex

        while idx < inner.endIndex {
            while idx < inner.endIndex, inner[idx].isWhitespace {
                idx = inner.index(after: idx)
            }
            if idx >= inner.endIndex { break }

            let keyStart = idx
            while idx < inner.endIndex,
                  inner[idx].isASCII && (inner[idx].isLetter || inner[idx].isNumber || inner[idx] == "_" || inner[idx] == "-") {
                idx = inner.index(after: idx)
            }
            let key = String(inner[keyStart..<idx]).lowercased()
            guard !key.isEmpty else { return nil }

            while idx < inner.endIndex, inner[idx].isWhitespace {
                idx = inner.index(after: idx)
            }
            guard idx < inner.endIndex, inner[idx] == "=" else { return nil }
            idx = inner.index(after: idx)
            while idx < inner.endIndex, inner[idx].isWhitespace {
                idx = inner.index(after: idx)
            }
            guard idx < inner.endIndex, inner[idx] == "\"" else { return nil }
            idx = inner.index(after: idx)

            var value = ""
            var closed = false
            while idx < inner.endIndex {
                let ch = inner[idx]
                if ch == "\\" {
                    let next = inner.index(after: idx)
                    guard next < inner.endIndex else { return nil }
                    let esc = inner[next]
                    switch esc {
                    case "\"", "\\", "{", "}": value.append(esc)
                    case "n", "t": value.append(" ")
                    default: value.append(esc)
                    }
                    idx = inner.index(after: next)
                    continue
                }
                if ch == "\"" {
                    closed = true
                    idx = inner.index(after: idx)
                    break
                }
                value.append(ch)
                idx = inner.index(after: idx)
            }
            guard closed else { return nil }
            attrs[key] = value
        }

        return attrs
    }

    private static func parseOptions(_ raw: String?) -> [AskDirectiveOption] {
        guard let raw, !raw.isEmpty else { return [] }
        var seenLabels = Set<String>()
        var seenIds = Set<String>()
        var options: [AskDirectiveOption] = []
        let bounded = String(raw.prefix(maxRawAttrChars))
        for part in bounded.components(separatedBy: "|") {
            let label = truncateAtWord(normalizeInlineText(part), maxChars: maxOptionLabelChars)
            guard !label.isEmpty else { continue }
            let key = label.lowercased()
            guard seenLabels.insert(key).inserted else { continue }
            var id = slugifyOptionId(label, fallbackIndex: options.count)
            if seenIds.contains(id) {
                id = "\(String(id.prefix(44)))_\(options.count + 1)"
            }
            seenIds.insert(id)
            options.append(AskDirectiveOption(id: id, label: label))
            if options.count >= maxOptions { break }
        }
        return options
    }

    private static func normalizeInlineText(_ input: String) -> String {
        var out = ""
        out.reserveCapacity(input.count)
        var prevSpace = true
        for scalar in input.unicodeScalars {
            let isCtrl = scalar.value < 0x20 || scalar.value == 0x7F
            let isSpace = isCtrl || scalar.value == 0x20 || scalar.value == 0x09 || scalar.value == 0xA0
            if isSpace {
                if !prevSpace {
                    out.append(" ")
                    prevSpace = true
                }
            } else {
                out.unicodeScalars.append(scalar)
                prevSpace = false
            }
        }
        while out.hasSuffix(" ") { out.removeLast() }
        return out
    }

    private static func truncateAtWord(_ text: String, maxChars: Int) -> String {
        guard text.count > maxChars, maxChars > 1 else { return text }
        let sliced = String(text.prefix(maxChars - 1))
        if let spaceIdx = sliced.lastIndex(of: " "),
           sliced.distance(from: sliced.startIndex, to: spaceIdx) > maxChars / 2 {
            return "\(String(sliced[..<spaceIdx]).trimmingCharacters(in: .whitespaces))…"
        }
        return "\(sliced.trimmingCharacters(in: .whitespaces))…"
    }

    private static func findBalancedBraceEnd(in line: String, openBraceIndex: String.Index) -> String.Index? {
        var depth = 0
        var inQuotes = false
        var escaped = false
        var idx = openBraceIndex
        while idx < line.endIndex {
            let ch = line[idx]
            if inQuotes {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inQuotes = false
                }
                idx = line.index(after: idx)
                continue
            }
            if ch == "\"" {
                inQuotes = true
            } else if ch == "{" {
                depth += 1
            } else if ch == "}" {
                depth -= 1
                if depth == 0 {
                    return line.index(after: idx)
                }
            }
            idx = line.index(after: idx)
        }
        return nil
    }

    // MARK: - Inline Code Span & Container Fence Exemptions

    /// Matches `isValidDirectiveStart` in `@pitchfork/core/src/directive-scan.ts`.
    static func isValidDirectiveStart(in line: String, at index: String.Index) -> Bool {
        guard index > line.startIndex else { return true }
        let prev = line[line.index(before: index)]
        guard let scalar = prev.unicodeScalars.first, prev.unicodeScalars.count == 1 else {
            return true
        }
        let v = scalar.value
        let isAlnum = (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) || (v >= 0x30 && v <= 0x39)
        if isAlnum || v == 0x5F || v == 0x3A || v == 0x2F { // '_', ':', '/'
            return false
        }
        return true
    }

    static func scanInlineDirectives(
        in line: String,
        openTickLen: Int
    ) -> (matches: [DirectiveMatch], nextOpenTickLen: Int) {
        var matches: [DirectiveMatch] = []
        var tickLen = openTickLen
        var idx = line.startIndex
        let hasPrefix = line.contains(directivePrefix)
        let scanState: InlineDirectives.LinearDirectiveScanState? = hasPrefix
            ? InlineDirectives.LinearDirectiveScanState(text: line, allowSingleQuotes: false)
            : nil
        var lastCloseBrace: Int?
        if let scanState {
            for pos in stride(from: scanState.bytes.count - 1, through: 0, by: -1) {
                if scanState.bytes[pos] == 0x7D { lastCloseBrace = pos; break }
            }
        }
        var failedBraces = Set<Int>()
        var utf8Offset = 0

        while idx < line.endIndex {
            if line[idx] == "`" {
                var run = 0
                var cursor = idx
                while cursor < line.endIndex, line[cursor] == "`" {
                    run += 1
                    cursor = line.index(after: cursor)
                    utf8Offset += 1
                }
                if tickLen == 0 {
                    tickLen = run
                } else if run == tickLen {
                    tickLen = 0
                }
                idx = cursor
                continue
            }

            if tickLen == 0,
               let scanState,
               line[idx...].hasPrefix(directivePrefix),
               isValidDirectiveStart(in: line, at: idx) {
                let braceByteOffset = utf8Offset + directivePrefix.utf8.count - 1
                if let lastCloseBrace, braceByteOffset < lastCloseBrace,
                   let endByteOffset = scanState.findBalancedEndByteOffset(fromOpenBrace: braceByteOffset, failedBraces: &failedBraces) {
                    let endIdx = line.utf8.index(line.startIndex, offsetBy: endByteOffset)
                    let braceIdx = line.index(idx, offsetBy: directivePrefix.count - 1)
                    let innerStart = line.index(after: braceIdx)
                    let innerEnd = line.index(before: endIdx)
                    if innerStart <= innerEnd,
                       let parsed = parseInner(String(line[innerStart..<innerEnd])) {
                        matches.append(DirectiveMatch(range: idx..<endIdx, directive: parsed))
                    }
                    utf8Offset = endByteOffset
                    idx = endIdx
                    continue
                }
                let nextIdx = line.index(idx, offsetBy: directivePrefix.count)
                utf8Offset += directivePrefix.utf8.count
                idx = nextIdx
                continue
            }

            let nextIdx = line.index(after: idx)
            utf8Offset += line.utf8.distance(from: idx, to: nextIdx)
            idx = nextIdx
        }

        return (matches, tickLen)
    }

    struct DirectiveMatch {
        let range: Range<String.Index>
        let directive: AskDirective
    }

    static func removeRanges(from line: String, ranges: [Range<String.Index>]) -> String {
        guard !ranges.isEmpty else { return line }
        var out = ""
        var cursor = line.startIndex
        for range in ranges {
            if range.lowerBound > cursor {
                out.append(contentsOf: line[cursor..<range.lowerBound])
            }
            cursor = range.upperBound
        }
        if cursor < line.endIndex {
            out.append(contentsOf: line[cursor...])
        }
        return out
    }

    static func advanceInlineCodeSpan(in line: String, openTickLen: Int) -> Int {
        guard line.contains("`") else { return openTickLen }
        var tickLen = openTickLen
        var idx = line.startIndex
        while idx < line.endIndex {
            if line[idx] == "`" {
                var run = 0
                while idx < line.endIndex, line[idx] == "`" {
                    run += 1
                    idx = line.index(after: idx)
                }
                if tickLen == 0 {
                    tickLen = run
                } else if run == tickLen {
                    tickLen = 0
                }
            } else {
                idx = line.index(after: idx)
            }
        }
        return tickLen
    }

    private static func collapseTripleNewlines(_ input: String) -> String {
        var result = input
        while result.contains("\n\n\n") {
            result = result.replacingOccurrences(of: "\n\n\n", with: "\n\n")
        }
        return result
    }

    struct ContainerFenceState {
        let char: Character
        let count: Int
        let blockquoteDepth: Int
    }

    enum FenceOutcome {
        case inside
        case closed
        case brokenContainer
    }

    private static func stripBlockquotePrefixes(_ line: String) -> (depth: Int, rest: Substring) {
        var depth = 0
        var rest = line[...]
        while true {
            var spaces = 0
            var idx = rest.startIndex
            while idx < rest.endIndex, (rest[idx] == " " || rest[idx] == "\t"), spaces < 3 {
                spaces += 1
                idx = rest.index(after: idx)
            }
            guard idx < rest.endIndex, rest[idx] == ">" else { break }
            depth += 1
            idx = rest.index(after: idx)
            if idx < rest.endIndex, rest[idx] == " " {
                idx = rest.index(after: idx)
            }
            rest = rest[idx...]
        }
        return (depth, rest)
    }

    private static func stripListMarkerPrefix(_ sub: Substring) -> Substring {
        var rest = sub
        while !rest.isEmpty {
            var idx = rest.startIndex
            while idx < rest.endIndex, rest[idx] == " " || rest[idx] == "\t" {
                idx = rest.index(after: idx)
            }
            guard idx < rest.endIndex else { return rest[idx...] }
            let ch = rest[idx]
            if ch == "-" || ch == "*" || ch == "+" {
                let next = rest.index(after: idx)
                if next < rest.endIndex, rest[next] == " " || rest[next] == "\t" {
                    var after = rest.index(after: next)
                    while after < rest.endIndex, rest[after] == " " || rest[after] == "\t" {
                        after = rest.index(after: after)
                    }
                    rest = rest[after...]
                    continue
                }
            }
            var digitIdx = idx
            var digitCount = 0
            while digitIdx < rest.endIndex, rest[digitIdx].isASCII && rest[digitIdx].isNumber, digitCount < 9 {
                digitCount += 1
                digitIdx = rest.index(after: digitIdx)
            }
            if digitCount > 0, digitIdx < rest.endIndex, rest[digitIdx] == "." || rest[digitIdx] == ")" {
                let next = rest.index(after: digitIdx)
                if next < rest.endIndex, rest[next] == " " || rest[next] == "\t" {
                    var after = rest.index(after: next)
                    while after < rest.endIndex, rest[after] == " " || rest[after] == "\t" {
                        after = rest.index(after: after)
                    }
                    rest = rest[after...]
                    continue
                }
            }
            return rest[idx...]
        }
        return rest
    }

    static func parseContainerFenceOpen(_ line: String) -> ContainerFenceState? {
        let strippedBQ = stripBlockquotePrefixes(line)
        let candidate = stripListMarkerPrefix(strippedBQ.rest)
        guard let first = candidate.first, first == "`" || first == "~" else {
            return nil
        }
        var idx = candidate.startIndex
        var count = 0
        while idx < candidate.endIndex, candidate[idx] == first {
            count += 1
            idx = candidate.index(after: idx)
        }
        guard count >= 3 else { return nil }
        let info = candidate[idx...].trimmingCharacters(in: .whitespaces)
        if first == "`" && info.contains("`") {
            return nil
        }
        return ContainerFenceState(char: first, count: count, blockquoteDepth: strippedBQ.depth)
    }

    static func evaluateContainerFenceLine(_ line: String, state: ContainerFenceState) -> FenceOutcome {
        let strippedBQ = stripBlockquotePrefixes(line)
        if strippedBQ.depth < state.blockquoteDepth {
            return .brokenContainer
        }
        if strippedBQ.depth > state.blockquoteDepth {
            return .inside
        }
        var idx = strippedBQ.rest.startIndex
        while idx < strippedBQ.rest.endIndex, strippedBQ.rest[idx] == " " || strippedBQ.rest[idx] == "\t" {
            idx = strippedBQ.rest.index(after: idx)
        }
        var count = 0
        while idx < strippedBQ.rest.endIndex, strippedBQ.rest[idx] == state.char {
            count += 1
            idx = strippedBQ.rest.index(after: idx)
        }
        if count >= state.count && strippedBQ.rest[idx...].trimmingCharacters(in: .whitespaces).isEmpty {
            return .closed
        }
        return .inside
    }
}
