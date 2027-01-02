import Foundation

/// An immutable, finalized block chunk emitted ahead of the active streaming tail.
public struct StreamingMarkdownChunk: Identifiable, Equatable, Sendable {
    public let id: Int
    public let raw: String

    public init(id: Int, raw: String) {
        self.id = id
        self.raw = raw
    }
}

/// Result of splitting a live streaming Markdown turn into finalized prefix chunks
/// and a healed trailing fragment.
public struct StreamingMarkdownSplit: Equatable, Sendable {
    public let settled: [StreamingMarkdownChunk]
    public let liveTail: String
    public let healedLiveTail: String
    public let isPendingHTMLEmbed: Bool

    public init(
        settled: [StreamingMarkdownChunk],
        liveTail: String,
        healedLiveTail: String,
        isPendingHTMLEmbed: Bool
    ) {
        self.settled = settled
        self.liveTail = liveTail
        self.healedLiveTail = healedLiveTail
        self.isPendingHTMLEmbed = isPendingHTMLEmbed
    }
}

/// Incremental streaming Markdown splitter and tail completion healer.
///
/// Settled prefix blocks only advance past unambiguous CommonMark / Pitchfork block
/// boundaries so once a chunk settles, no future token can change its parsed AST.
/// The single trailing fragment receives lightweight completion healing (in
/// `StreamingMarkdownHealer.swift`) so unclosed fences, tables, disclosures, inline
/// emphasis, code spans, links, and partial directives never flash raw markup mid-stream.
public enum StreamingMarkdown {
    /// Splits and heals a streaming Markdown buffer for incremental rendering.
    public static func prepare(_ markdown: String) -> StreamingMarkdownSplit {
        let stripped = stripStreamingDirectives(from: markdown)
        let embedState = NextDirective.stripUnclosedHTMLEmbedFence(from: stripped)
        let split = splitVisible(embedState.visibleText)
        let healed = healTail(split.liveTail)
        return StreamingMarkdownSplit(
            settled: split.settled,
            liveTail: split.liveTail,
            healedLiveTail: healed,
            isPendingHTMLEmbed: embedState.isPendingHTMLEmbed
        )
    }

    /// Splits already-stripped visible Markdown into immutable settled blocks and the live tail.
    public static func split(_ markdown: String) -> (settled: [StreamingMarkdownChunk], liveTail: String) {
        let normalized = normalizeLineEndings(markdown)
        return splitVisible(normalized)
    }

    /// Strips completed `::next{...}` lines and any incomplete trailing `::next{...`,
    /// `::page{...`, `::design{...` (or partial `::` prefix) while preserving completed
    /// `::page{...}` and `::design{...}` cards and inline pills so they never pop in late.
    public static func stripStreamingDirectives(from text: String) -> String {
        guard text.contains("::") else { return text }

        let normalized = normalizeLineEndings(text)
        let lines = normalized.components(separatedBy: "\n")

        var keptLines: [String] = []
        keptLines.reserveCapacity(lines.count)
        var fenceState: AskDirective.ContainerFenceState?
        var openTickLen = 0
        var strippedAny = false

        for (index, line) in lines.enumerated() {
            if let active = fenceState {
                let outcome = AskDirective.evaluateContainerFenceLine(line, state: active)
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

            if openTickLen == 0, let opened = AskDirective.parseContainerFenceOpen(line) {
                fenceState = opened
                keptLines.append(line)
                continue
            }

            let isLastLine = index == lines.count - 1
            let incomingTick = openTickLen

            // Single-pass inline-code-span-aware ::ask stripping.
            var workingLine = line
            if incomingTick > 0 || line.contains("::ask{") {
                let scan = AskDirective.scanInlineDirectives(in: line, openTickLen: incomingTick)
                openTickLen = scan.nextOpenTickLen
                if !scan.matches.isEmpty {
                    strippedAny = true
                    workingLine = AskDirective.removeRanges(from: line, ranges: scan.matches.map(\.range))
                    if workingLine.trimmingCharacters(in: .whitespaces).isEmpty {
                        continue
                    }
                }
            } else {
                openTickLen = AskDirective.advanceInlineCodeSpan(in: line, openTickLen: incomingTick)
            }

            // Always strip completed standalone ::next{...} lines outside code spans.
            let trimmed = workingLine.trimmingCharacters(in: .whitespaces)
            if incomingTick == 0 && openTickLen == 0 && NextDirective.parseDirectiveLine(trimmed) != nil {
                strippedAny = true
                continue
            }

            if isLastLine && openTickLen == 0 {
                if incomingTick == 0 && isIncompleteTrailingDirectivePrefix(trimmed) {
                    strippedAny = true
                    continue
                }
                var cleanedInline = workingLine
                if incomingTick == 0 {
                    cleanedInline = InlineDirectives.stripIncompleteTrailing(from: cleanedInline)
                    cleanedInline = stripIncompleteInlineNextTrailing(from: cleanedInline)
                }
                cleanedInline = AskDirective.stripIncompleteInlineTrailing(from: cleanedInline, openTickLen: incomingTick)
                if cleanedInline != workingLine {
                    strippedAny = true
                    if !cleanedInline.trimmingCharacters(in: .whitespaces).isEmpty {
                        keptLines.append(cleanedInline)
                    }
                    continue
                }
            }

            if workingLine != line {
                var trimmedRight = workingLine
                while let last = trimmedRight.last, last == " " || last == "\t" {
                    trimmedRight.removeLast()
                }
                keptLines.append(trimmedRight)
                continue
            }

            keptLines.append(workingLine)
        }

        guard strippedAny else { return text }

        while let last = keptLines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            keptLines.removeLast()
        }
        return keptLines.joined(separator: "\n")
    }

    // MARK: - Block Splitting

    private static func splitVisible(_ visibleText: String) -> (settled: [StreamingMarkdownChunk], liveTail: String) {
        guard !visibleText.isEmpty else { return ([], "") }
        let normalized = normalizeLineEndings(visibleText)
        let lines = normalized.components(separatedBy: "\n")
        let count = lines.count

        var settled: [StreamingMarkdownChunk] = []
        var idx = 0
        var nextId = 0

        func emit(_ range: Range<Int>) {
            let chunk = lines[range].joined(separator: "\n")
            guard !chunk.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            settled.append(StreamingMarkdownChunk(id: nextId, raw: chunk))
            nextId += 1
        }

        while idx < count {
            let line = lines[idx]

            // Skip blank lines between blocks.
            if isBlank(line) {
                idx += 1
                continue
            }

            // 1. Fenced code block (``` or ~~~).
            // Only settle after a newline follows the closing fence so ``` cannot become ```info.
            if let fence = parseCodeFenceOpen(line) {
                var cursor = idx + 1
                var closeIdx: Int?
                while cursor < count {
                    if isCodeFenceClose(lines[cursor], char: fence.char, minCount: fence.count) {
                        closeIdx = cursor
                        break
                    }
                    cursor += 1
                }
                if let closeIdx, closeIdx + 1 < count {
                    emit(idx..<(closeIdx + 1))
                    idx = closeIdx + 1
                    continue
                }
                break
            }

            // 2. Collapsible <details>...</details> disclosure block.
            if isDetailsOpenLine(line) {
                var scanIdx = idx
                if MarkdownRenderCache.parseDetailsBlock(lines: lines, startIndex: &scanIdx) != nil,
                   scanIdx < count {
                    emit(idx..<scanIdx)
                    idx = scanIdx
                    continue
                }
                break
            }

            // 3. Standalone ::page{...}, ::design{...}, ::visual{...}, or ::audio{...} card line.
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if MarkdownPageRef.parseLine(trimmed) != nil
                || DesignDirective.parseLine(trimmed) != nil
                || VisualDirectiveSummary.parseLine(trimmed) != nil
                || AudioDirective.parseLine(trimmed) != nil {
                if idx + 1 < count {
                    emit(idx..<(idx + 1))
                    idx += 1
                    continue
                }
                break
            }

            // 4. GFM table (header + valid delimiter row).
            // Only settle once a blank line or another completed line breaks the table.
            if idx + 1 < count,
               containsUnescapedPipe(line),
               let alignments = MarkdownRenderCache.parseTableDelimiterRow(lines[idx + 1]),
               MarkdownRenderCache.splitTableRow(line).count == alignments.count {
                var end = idx + 2
                while end < count {
                    let rowLine = lines[end]
                    if isBlank(rowLine)
                        || parseCodeFenceOpen(rowLine) != nil
                        || MarkdownRenderCache.parseATXHeading(rowLine) != nil
                        || isHorizontalRule(rowLine)
                        || !containsUnescapedPipe(rowLine) {
                        break
                    }
                    end += 1
                }
                if end + 1 < count {
                    emit(idx..<end)
                    idx = end
                    continue
                }
                break
            }

            // 5. ATX heading (# through ######).
            // Safe to settle as soon as a newline terminates the line.
            if MarkdownRenderCache.parseATXHeading(line) != nil {
                if idx + 1 < count {
                    emit(idx..<(idx + 1))
                    idx += 1
                    continue
                }
                break
            }

            // 6. Horizontal rule (---, ***, ___).
            if isHorizontalRule(line) {
                if idx + 1 < count {
                    emit(idx..<(idx + 1))
                    idx += 1
                    continue
                }
                break
            }

            // 7. Blockquote or GitHub callout.
            if isBlockquoteLine(line) {
                var end = idx + 1
                while end < count, isBlockquoteLine(lines[end]) {
                    end += 1
                }
                if end + 1 < count {
                    emit(idx..<end)
                    idx = end
                    continue
                }
                break
            }

            // 8. Ordered or unordered list block.
            if isListItemLine(line) {
                var end = idx + 1
                while end < count {
                    let current = lines[end]
                    if isBlank(current) { break }
                    if isListItemLine(current) {
                        end += 1
                    } else if leadingSpaceCount(current) >= 2, !isDefiniteBlockOpener(current, lines: lines, index: end) {
                        end += 1
                    } else {
                        break
                    }
                }
                if end + 1 < count {
                    emit(idx..<end)
                    idx = end
                    continue
                }
                break
            }

            // 9. Paragraph block.
            var end = idx + 1
            while end < count {
                let current = lines[end]
                if isBlank(current) || isDefiniteBlockOpener(current, lines: lines, index: end) {
                    break
                }
                end += 1
            }
            if end + 1 < count {
                emit(idx..<end)
                idx = end
                continue
            }
            break
        }

        let liveTail = idx < count ? lines[idx..<count].joined(separator: "\n") : ""
        return (settled, liveTail)
    }

    // MARK: - Shared Block & Directive Helpers

    static func normalizeLineEndings(_ text: String) -> String {
        text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
    }

    static func isBlank(_ line: String) -> Bool {
        line.trimmingCharacters(in: .whitespaces).isEmpty
    }

    static func leadingSpaceCount(_ line: String) -> Int {
        var count = 0
        for ch in line {
            if ch == " " { count += 1 }
            else if ch == "\t" { count += 2 }
            else { break }
        }
        return count
    }

    static func stripUpToThreeLeadingSpaces(_ line: String) -> Substring? {
        var spaces = 0
        var index = line.startIndex
        while index < line.endIndex, line[index] == " " {
            spaces += 1
            if spaces > 3 { return nil }
            index = line.index(after: index)
        }
        return line[index...]
    }

    static func parseCodeFenceOpen(_ line: String) -> (char: Character, count: Int, language: String)? {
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
        if first == "`", info.contains("`") { return nil }
        return (char: first, count: count, language: info)
    }

    static func isCodeFenceClose(_ line: String, char: Character, minCount: Int) -> Bool {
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

    static func isDetailsOpenLine(_ line: String) -> Bool {
        let lower = line.trimmingCharacters(in: .whitespaces).lowercased()
        guard lower.hasPrefix("<details") else { return false }
        let afterIdx = lower.index(lower.startIndex, offsetBy: 8)
        guard afterIdx < lower.endIndex else { return false }
        let next = lower[afterIdx]
        return next == ">" || next.isWhitespace
    }

    static func isHorizontalRule(_ line: String) -> Bool {
        guard let rest = stripUpToThreeLeadingSpaces(line),
              let marker = rest.first,
              marker == "-" || marker == "*" || marker == "_" else {
            return false
        }
        var count = 0
        for ch in rest {
            if ch == marker { count += 1 }
            else if ch != " " && ch != "\t" { return false }
        }
        return count >= 3
    }

    static func isBlockquoteLine(_ line: String) -> Bool {
        guard let rest = stripUpToThreeLeadingSpaces(line) else { return false }
        return rest.first == ">"
    }

    static func isListItemLine(_ line: String) -> Bool {
        listItemPrefixEnd(line) != nil
    }

    static func listItemPrefixEnd(_ line: String) -> String.Index? {
        var idx = line.startIndex
        while idx < line.endIndex, line[idx] == " " || line[idx] == "\t" {
            idx = line.index(after: idx)
        }
        guard idx < line.endIndex else { return nil }
        let first = line[idx]
        if first == "-" || first == "*" || first == "+" {
            let after = line.index(after: idx)
            guard after < line.endIndex, line[after] == " " || line[after] == "\t" else { return nil }
            var end = after
            while end < line.endIndex, line[end] == " " || line[end] == "\t" {
                end = line.index(after: end)
            }
            return end
        }
        var digitCount = 0
        var cursor = idx
        while cursor < line.endIndex, line[cursor].isASCII, line[cursor].isNumber, digitCount < 9 {
            digitCount += 1
            cursor = line.index(after: cursor)
        }
        guard digitCount > 0, cursor < line.endIndex else { return nil }
        let punct = line[cursor]
        guard punct == "." || punct == ")" else { return nil }
        let afterPunct = line.index(after: cursor)
        guard afterPunct < line.endIndex, line[afterPunct] == " " || line[afterPunct] == "\t" else { return nil }
        var end = afterPunct
        while end < line.endIndex, line[end] == " " || line[end] == "\t" {
            end = line.index(after: end)
        }
        return end
    }

    static func isDefiniteBlockOpener(_ line: String, lines: [String], index: Int) -> Bool {
        if parseCodeFenceOpen(line) != nil { return true }
        if isDetailsOpenLine(line) { return true }
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if MarkdownPageRef.parseLine(trimmed) != nil { return true }
        if DesignDirective.parseLine(trimmed) != nil { return true }
        if MarkdownRenderCache.parseATXHeading(line) != nil { return true }
        if isHorizontalRule(line) { return true }
        if isBlockquoteLine(line) { return true }
        if isListItemLine(line) { return true }
        if index + 1 < lines.count,
           containsUnescapedPipe(line),
           MarkdownRenderCache.parseTableDelimiterRow(lines[index + 1]) != nil {
            return true
        }
        return false
    }

    static func containsUnescapedPipe(_ line: String) -> Bool {
        var escaped = false
        for ch in line {
            if escaped { escaped = false; continue }
            if ch == "\\" { escaped = true }
            else if ch == "|" { return true }
        }
        return false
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

    private static func stripIncompleteInlineNextTrailing(from line: String) -> String {
        guard line.contains("::next") || line.contains("::n") else { return line }
        var idx = line.startIndex
        while idx < line.endIndex {
            if line[idx] == "`" {
                idx = advancePastBacktickSpan(in: line, from: idx) ?? line.endIndex
                continue
            }
            let remaining = line[idx...]
            if remaining.hasPrefix("::next{") {
                if NextDirective.parseDirectiveLine(String(remaining)) != nil {
                    return line
                }
                var head = String(line[..<idx])
                while let last = head.last, last == " " || last == "\t" { head.removeLast() }
                return head
            }
            if remaining.hasPrefix("::n") {
                let candidate = String(remaining)
                if candidate.count <= "::next{".count && "::next{".hasPrefix(candidate) {
                    let prevIsBoundary = idx == line.startIndex || line[line.index(before: idx)].isWhitespace
                    if prevIsBoundary {
                        var head = String(line[..<idx])
                        while let last = head.last, last == " " || last == "\t" { head.removeLast() }
                        return head
                    }
                }
            }
            idx = line.index(after: idx)
        }
        return line
    }
}
