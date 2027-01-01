import Foundation

// MARK: - Streaming Markdown Tail Completion Healing

extension StreamingMarkdown {
    /// Heals incomplete Markdown constructs inside the trailing live block so streaming
    /// renders cleanly without raw markers flashing.
    public static func healTail(_ raw: String) -> String {
        guard !raw.isEmpty else { return "" }
        let normalized = normalizeLineEndings(raw)
        let lines = normalized.components(separatedBy: "\n")

        // Never mutate contents inside an unclosed fenced code block.
        var activeFence: (char: Character, count: Int, startLine: Int)?
        for (i, line) in lines.enumerated() {
            if let fence = activeFence {
                if isCodeFenceClose(line, char: fence.char, minCount: fence.count) {
                    activeFence = nil
                }
                continue
            }
            if let opening = parseCodeFenceOpen(line) {
                activeFence = (char: opening.char, count: opening.count, startLine: i)
            }
        }
        if let open = activeFence {
            if open.startLine == 0 {
                return normalized
            }
            let prefix = lines[0..<open.startLine].joined(separator: "\n")
            let fenceText = lines[open.startLine..<lines.count].joined(separator: "\n")
            let healedPrefix = healTail(prefix)
            return healedPrefix.isEmpty ? fenceText : "\(healedPrefix)\n\(fenceText)"
        }

        // Handle unclosed <details> disclosure blocks without flashing raw HTML tags.
        if let first = lines.first, isDetailsOpenLine(first) {
            var scan = 0
            if MarkdownRenderCache.parseDetailsBlock(lines: lines, startIndex: &scan) == nil {
                if normalized.range(of: "</summary>", options: .caseInsensitive) != nil {
                    return "\(normalized)\n</details>"
                }
                return ""
            }
        }

        // Handle a table header followed by a partially streamed delimiter row (e.g., "| --- | :").
        if lines.count == 2,
           containsUnescapedPipe(lines[0]),
           let healedDelim = healPartialTableDelimiter(header: lines[0], partialDelimiter: lines[1]) {
            return "\(lines[0])\n\(healedDelim)"
        }

        // Drop a lone incomplete heading marker line at the end (e.g. "##" or "### ").
        var workingLines = lines
        if let last = workingLines.last, isLoneHeadingHashes(last) {
            workingLines.removeLast()
            if workingLines.isEmpty { return "" }
        }

        // If the tail is a completed table or standalone directive card, leave it verbatim.
        if workingLines.count >= 2,
           containsUnescapedPipe(workingLines[0]),
           MarkdownRenderCache.parseTableDelimiterRow(workingLines[1]) != nil {
            return workingLines.joined(separator: "\n")
        }

        // If the tail is a multi-line plain paragraph (no structured block prefixes),
        // heal inline syntax across the paragraph so emphasis spanning lines closes cleanly.
        let isPlainParagraph = workingLines.allSatisfy { line in
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { return false }
            return atxHeadingPrefixEnd(line) == nil
                && blockquoteOrCalloutPrefixEnd(line) == nil
                && listItemPrefixEnd(line) == nil
                && !isHorizontalRule(line)
                && MarkdownPageRef.parseLine(trimmed) == nil
                && DesignDirective.parseLine(trimmed) == nil
        }
        if isPlainParagraph {
            return healInline(workingLines.joined(separator: "\n"))
        }

        var outputLines: [String] = []
        outputLines.reserveCapacity(workingLines.count)

        for (i, line) in workingLines.enumerated() {
            let isLast = i == workingLines.count - 1
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                outputLines.append(line)
                continue
            }
            if MarkdownPageRef.parseLine(trimmed) != nil || DesignDirective.parseLine(trimmed) != nil {
                outputLines.append(line)
                continue
            }
            if isLast {
                outputLines.append(healStructuredLine(line))
            } else {
                outputLines.append(line)
            }
        }

        return outputLines.joined(separator: "\n")
    }

    private static func healStructuredLine(_ line: String) -> String {
        if let prefixEnd = atxHeadingPrefixEnd(line) {
            let prefix = String(line[..<prefixEnd])
            let body = String(line[prefixEnd...])
            return prefix + healInline(body)
        }
        if let prefixEnd = blockquoteOrCalloutPrefixEnd(line) {
            let prefix = String(line[..<prefixEnd])
            let body = String(line[prefixEnd...])
            return prefix + healInline(body)
        }
        if let prefixEnd = listItemPrefixEnd(line) {
            let prefix = String(line[..<prefixEnd])
            let body = String(line[prefixEnd...])
            return prefix + healInline(body)
        }
        if isHorizontalRule(line) {
            return line
        }
        return healInline(line)
    }

    /// Single-pass inline Markdown healer for one trailing line.
    /// Closes unclosed inline backticks, `**`/`__`/`~~`/`*`/`_`, and strips incomplete
    /// `[label](partial-url` tails while respecting escapes, backtick code spans,
    /// snake_case identifiers, and completed inline `::page{...}` / `::design{...}` directives.
    public static func healInline(_ text: String) -> String {
        guard !text.isEmpty else { return text }

        // Step 1: Strip any incomplete trailing link/image URL like `[docs](https://ex` or `![alt](ht`.
        var working = healIncompleteLinkOrImage(text)

        // Step 2: Check for an unclosed inline backtick code span outside escapes and directives.
        if let unclosedCode = healUnclosedBacktickSpan(working) {
            return unclosedCode
        }

        // Step 3: Balance unclosed emphasis and strikethrough delimiters (** __ ~~ * _).
        working = healEmphasisDelimiters(working)
        return working
    }

    private static func healIncompleteLinkOrImage(_ text: String) -> String {
        guard text.contains("](") else { return text }

        var idx = text.startIndex
        while idx < text.endIndex {
            let ch = text[idx]
            if ch == "\\" {
                let next = text.index(after: idx)
                idx = next < text.endIndex ? text.index(after: next) : next
                continue
            }
            if ch == "`" {
                idx = advancePastBacktickSpan(in: text, from: idx) ?? text.endIndex
                continue
            }
            if let dirEnd = skipCompletedInlineDirective(in: text, from: idx) {
                idx = dirEnd
                continue
            }
            if ch == "[" {
                let isImage = idx > text.startIndex && text[text.index(before: idx)] == "!"
                let labelStart = text.index(after: idx)
                if let labelEnd = findMatchingCloseBracket(in: text, from: labelStart) {
                    let afterBracket = text.index(after: labelEnd)
                    if afterBracket < text.endIndex, text[afterBracket] == "(" {
                        let urlStart = text.index(after: afterBracket)
                        if findMatchingCloseParen(in: text, from: urlStart) == nil {
                            let headEnd = isImage ? text.index(before: idx) : idx
                            var head = String(text[..<headEnd])
                            if isImage {
                                while let last = head.last, last == " " || last == "\t" {
                                    head.removeLast()
                                }
                                return head
                            }
                            let label = String(text[labelStart..<labelEnd])
                            return head + label
                        }
                    }
                }
            }
            idx = text.index(after: idx)
        }
        return text
    }

    private static func healUnclosedBacktickSpan(_ text: String) -> String? {
        guard text.contains("`") else { return nil }
        var idx = text.startIndex
        while idx < text.endIndex {
            let ch = text[idx]
            if ch == "\\" {
                let next = text.index(after: idx)
                idx = next < text.endIndex ? text.index(after: next) : next
                continue
            }
            if let dirEnd = skipCompletedInlineDirective(in: text, from: idx) {
                idx = dirEnd
                continue
            }
            if ch == "`" {
                var tickCount = 0
                let runStart = idx
                while idx < text.endIndex, text[idx] == "`" {
                    tickCount += 1
                    idx = text.index(after: idx)
                }
                if let closedEnd = findMatchingBacktickClose(in: text, from: idx, count: tickCount) {
                    idx = closedEnd
                    continue
                }
                let content = text[idx...]
                if content.trimmingCharacters(in: .whitespaces).isEmpty {
                    var head = String(text[..<runStart])
                    while let last = head.last, last == " " || last == "\t" {
                        head.removeLast()
                    }
                    return head
                }
                return text + String(repeating: "`", count: tickCount)
            }
            idx = text.index(after: idx)
        }
        return nil
    }

    private struct EmphasisToken {
        let marker: String
        let start: String.Index
        let end: String.Index
    }

    private static func healEmphasisDelimiters(_ text: String) -> String {
        guard text.contains("*") || text.contains("_") || text.contains("~") else { return text }

        var stack: [EmphasisToken] = []
        var dropRanges: [Range<String.Index>] = []
        var idx = text.startIndex

        while idx < text.endIndex {
            let ch = text[idx]
            if ch == "\\" {
                let next = text.index(after: idx)
                idx = next < text.endIndex ? text.index(after: next) : next
                continue
            }
            if ch == "`" {
                idx = advancePastBacktickSpan(in: text, from: idx) ?? text.endIndex
                continue
            }
            if let dirEnd = skipCompletedInlineDirective(in: text, from: idx) {
                idx = dirEnd
                continue
            }

            if ch == "*" || ch == "_" || ch == "~" {
                let runStart = idx
                var runCount = 0
                while idx < text.endIndex, text[idx] == ch {
                    runCount += 1
                    idx = text.index(after: idx)
                }
                let runEnd = idx

                // Only recognize ~ as ~~ strikethrough.
                if ch == "~" && runCount < 2 {
                    continue
                }

                let prevChar: Character? = runStart > text.startIndex ? text[text.index(before: runStart)] : nil
                let nextChar: Character? = runEnd < text.endIndex ? text[runEnd] : nil
                let prevIsWord = prevChar.map { $0.isLetter || $0.isNumber || $0 == "_" } ?? false
                let nextIsWord = nextChar.map { $0.isLetter || $0.isNumber || $0 == "_" } ?? false
                let prevIsSpace = prevChar.map(\.isWhitespace) ?? true
                let nextIsSpace = nextChar.map(\.isWhitespace) ?? true

                // Underscore inside identifiers (snake_case, thr_01...) is literal.
                if ch == "_" && prevIsWord && nextIsWord {
                    continue
                }

                var remaining = runCount
                var cursor = runStart
                while remaining > 0 {
                    let step = remaining >= 2 ? 2 : 1
                    if ch == "~" && step == 1 { break }
                    let marker = String(repeating: ch, count: step)
                    let tokenEnd = text.index(cursor, offsetBy: step)

                    let isCloser: Bool = {
                        guard !prevIsSpace else { return false }
                        if ch == "_" && nextIsWord { return false }
                        return stack.contains(where: { $0.marker == marker })
                    }()

                    if isCloser, let matchIdx = stack.lastIndex(where: { $0.marker == marker }) {
                        stack.removeSubrange(matchIdx..<stack.count)
                        cursor = tokenEnd
                        remaining -= step
                        continue
                    }

                    let canOpen: Bool = {
                        guard !nextIsSpace else { return false }
                        if ch == "_" && prevIsWord { return false }
                        return true
                    }()

                    if canOpen {
                        stack.append(EmphasisToken(marker: marker, start: cursor, end: tokenEnd))
                    } else if nextChar == nil && (prevIsSpace || step == 2 || ch != "~") {
                        dropRanges.append(cursor..<tokenEnd)
                    }
                    cursor = tokenEnd
                    remaining -= step
                }
                continue
            }

            idx = text.index(after: idx)
        }

        if stack.isEmpty && dropRanges.isEmpty {
            return text
        }

        var result = text
        if !dropRanges.isEmpty {
            for range in dropRanges.reversed() {
                result.removeSubrange(range)
            }
            while let last = result.last, last == " " || last == "\t" {
                result.removeLast()
            }
        }

        if !stack.isEmpty {
            var closing = ""
            for token in stack.reversed() {
                closing.append(token.marker)
            }
            result.append(closing)
        }
        return result
    }

    // MARK: - Inline & Structured Scanning Helpers

    private static func atxHeadingPrefixEnd(_ line: String) -> String.Index? {
        guard let rest = stripUpToThreeLeadingSpaces(line), rest.first == "#" else { return nil }
        var level = 0
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx] == "#" {
            level += 1
            idx = rest.index(after: idx)
        }
        guard (1...6).contains(level), idx < rest.endIndex, rest[idx] == " " || rest[idx] == "\t" else {
            return nil
        }
        while idx < rest.endIndex, rest[idx] == " " || rest[idx] == "\t" {
            idx = rest.index(after: idx)
        }
        return idx
    }

    private static func blockquoteOrCalloutPrefixEnd(_ line: String) -> String.Index? {
        guard let rest = stripUpToThreeLeadingSpaces(line), rest.first == ">" else { return nil }
        var idx = rest.index(after: rest.startIndex)
        if idx < line.endIndex, line[idx] == " " {
            idx = line.index(after: idx)
        }
        let remainder = line[idx...]
        if MarkdownRenderCache.parseCalloutMarker(String(remainder)) != nil,
           let closeBracket = remainder.firstIndex(of: "]") {
            var after = line.index(after: closeBracket)
            while after < line.endIndex, line[after] == " " || line[after] == "\t" {
                after = line.index(after: after)
            }
            return after
        }
        return idx
    }

    private static func isLoneHeadingHashes(_ line: String) -> Bool {
        guard let rest = stripUpToThreeLeadingSpaces(line), rest.first == "#" else { return false }
        var count = 0
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx] == "#" {
            count += 1
            idx = rest.index(after: idx)
        }
        guard (1...6).contains(count) else { return false }
        return rest[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func healPartialTableDelimiter(header: String, partialDelimiter: String) -> String? {
        guard partialDelimiter.contains("|"), partialDelimiter.contains("-") else { return nil }
        let allowed: Set<Character> = ["|", "-", ":", " ", "\t"]
        guard partialDelimiter.allSatisfy({ allowed.contains($0) }) else { return nil }

        let headerCount = MarkdownRenderCache.splitTableRow(header).count
        guard headerCount >= 1 else { return nil }

        let rawCells = MarkdownRenderCache.splitTableRow(partialDelimiter)
        var healed: [String] = []
        healed.reserveCapacity(headerCount)
        for col in 0..<headerCount {
            if col < rawCells.count {
                let cell = rawCells[col]
                let hasLeft = cell.hasPrefix(":")
                let hasRight = cell.hasSuffix(":") && cell.count > 1
                if hasLeft && hasRight {
                    healed.append(":---:")
                } else if hasLeft {
                    healed.append(":---")
                } else if hasRight {
                    healed.append("---:")
                } else {
                    healed.append("---")
                }
            } else {
                healed.append("---")
            }
        }
        return "| " + healed.joined(separator: " | ") + " |"
    }

    static func advancePastBacktickSpan(in text: String, from start: String.Index) -> String.Index? {
        var tickCount = 0
        var cursor = start
        while cursor < text.endIndex, text[cursor] == "`" {
            tickCount += 1
            cursor = text.index(after: cursor)
        }
        return findMatchingBacktickClose(in: text, from: cursor, count: tickCount)
    }

    private static func findMatchingBacktickClose(in text: String, from start: String.Index, count: Int) -> String.Index? {
        var cursor = start
        while cursor < text.endIndex {
            if text[cursor] == "`" {
                var closeCount = 0
                var closeCursor = cursor
                while closeCursor < text.endIndex, text[closeCursor] == "`" {
                    closeCount += 1
                    closeCursor = text.index(after: closeCursor)
                }
                if closeCount == count {
                    return closeCursor
                }
                cursor = closeCursor
                continue
            }
            cursor = text.index(after: cursor)
        }
        return nil
    }

    private static func findMatchingCloseBracket(in text: String, from start: String.Index) -> String.Index? {
        var cursor = start
        var depth = 1
        while cursor < text.endIndex {
            let ch = text[cursor]
            if ch == "\\" {
                let next = text.index(after: cursor)
                cursor = next < text.endIndex ? text.index(after: next) : next
                continue
            }
            if ch == "[" { depth += 1 }
            else if ch == "]" {
                depth -= 1
                if depth == 0 { return cursor }
            }
            cursor = text.index(after: cursor)
        }
        return nil
    }

    private static func findMatchingCloseParen(in text: String, from start: String.Index) -> String.Index? {
        var cursor = start
        var depth = 1
        while cursor < text.endIndex {
            let ch = text[cursor]
            if ch == "\\" {
                let next = text.index(after: cursor)
                cursor = next < text.endIndex ? text.index(after: next) : next
                continue
            }
            if ch == "(" { depth += 1 }
            else if ch == ")" {
                depth -= 1
                if depth == 0 { return cursor }
            }
            cursor = text.index(after: cursor)
        }
        return nil
    }

    private static func skipCompletedInlineDirective(in text: String, from start: String.Index) -> String.Index? {
        let remaining = text[start...]
        let prefixLen: Int
        if remaining.hasPrefix("::page{") {
            prefixLen = 7
        } else if remaining.hasPrefix("::design{") || remaining.hasPrefix("::visual{") {
            prefixLen = 9
        } else if remaining.hasPrefix("::audio{") {
            prefixLen = 8
        } else {
            return nil
        }
        var cursor = text.index(start, offsetBy: prefixLen)
        var depth = 1
        var inQuotes = false
        var escaped = false
        while cursor < text.endIndex && depth > 0 {
            let ch = text[cursor]
            if escaped {
                escaped = false
            } else if inQuotes {
                if ch == "\\" { escaped = true }
                else if ch == "\"" { inQuotes = false }
            } else {
                if ch == "\"" { inQuotes = true }
                else if ch == "{" { depth += 1 }
                else if ch == "}" { depth -= 1 }
            }
            cursor = text.index(after: cursor)
        }
        return depth == 0 ? cursor : nil
    }
}
