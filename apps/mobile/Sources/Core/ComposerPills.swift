import Foundation

// MARK: - Inline Multi-Quote & Quick Emoji Reaction Models

public enum ComposerPillKind: String, Codable, Sendable, Equatable {
    case quote
    case emoji
}

/// Ordered inline pill attached inside the Mobile composer (quote, visual pin, or emoji response).
/// Mirrors Desktop's `ComposerPillData` so outgoing Markdown & `replyToEntryId` match identically.
public struct ComposerPillData: Identifiable, Codable, Sendable, Equatable {
    public let id: String
    public let kind: ComposerPillKind
    public let entryId: String
    public let seq: Int?
    public let snippet: String?
    public let emoji: String?
    public let label: String?

    public init(
        id: String = ComposerPillData.makeId(),
        kind: ComposerPillKind,
        entryId: String,
        seq: Int? = nil,
        snippet: String? = nil,
        emoji: String? = nil,
        label: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.entryId = entryId
        self.seq = seq
        let cleanSnippet = snippet?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.snippet = (cleanSnippet?.isEmpty == false) ? cleanSnippet : nil
        let cleanEmoji = emoji?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.emoji = (cleanEmoji?.isEmpty == false) ? cleanEmoji : nil
        let cleanLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.label = (cleanLabel?.isEmpty == false) ? cleanLabel : nil
    }

    public static func makeId() -> String {
        "cp_\(UUID().uuidString.prefix(12).lowercased())"
    }

    public var isVisualPin: Bool {
        kind == .quote && (snippet?.hasPrefix("Pin #") == true)
    }

    public var previewText: String {
        ComposerPillSerialization.previewText(snippet, maxLen: isVisualPin ? 48 : 38)
    }

    public var accessibleLabel: String {
        let ref = seq.map { " #\($0)" } ?? ""
        if kind == .emoji {
            let react = [emoji, label].compactMap { $0 }.joined(separator: " ").trimmingCharacters(in: .whitespaces)
            if let snippet, !snippet.isEmpty {
                return "\(react) on\(ref): “\(snippet)”"
            }
            return "\(react)\(ref.isEmpty ? "" : " on\(ref)")"
        }
        return "Quote\(ref): “\(snippet ?? "")”"
    }

    public var reactionDisplayText: String {
        [emoji, label].compactMap { $0 }.joined(separator: " ").trimmingCharacters(in: .whitespaces)
    }
}

// MARK: - Configurable Quick Emoji Reactions

public struct EmojiReactionItem: Identifiable, Sendable, Equatable {
    public var id: String { key }
    public let key: String
    public let emoji: String
    public let label: String
    public let text: String

    public init(key: String, emoji: String, label: String, text: String) {
        self.key = key
        self.emoji = emoji
        self.label = label
        self.text = text
    }

    public func tooltip(context: String? = nil) -> String {
        guard let context, !context.isEmpty else { return text }
        return "\(text) — \(context)"
    }
}

public enum EmojiReactionParser: Sendable {
    public static let maxItems = 8
    public static let defaultItems = "👍 Agree, 👎 Disagree, ✅ Do it, ❓ Clarify"
    public static let quickPreset = "👍 Agree, ❤️ Love it, 🔥 Ship it, 👀 Looking, 😂"

    public static func parseSingle(_ raw: String) -> EmojiReactionItem? {
        let cleaned = raw
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        guard let spaceIdx = cleaned.firstIndex(of: " ") else {
            return EmojiReactionItem(key: cleaned, emoji: cleaned, label: "", text: cleaned)
        }
        let emoji = String(cleaned[..<spaceIdx]).trimmingCharacters(in: .whitespaces)
        let label = String(cleaned[cleaned.index(after: spaceIdx)...]).trimmingCharacters(in: .whitespaces)
        guard !emoji.isEmpty else { return nil }
        let text = label.isEmpty ? emoji : "\(emoji) \(label)"
        return EmojiReactionItem(key: text, emoji: emoji, label: label, text: text)
    }

    /// Parses up to 8 comma- or newline-separated emoji reactions.
    /// An empty string disables reaction buttons cleanly.
    public static func parse(_ raw: String) -> [EmojiReactionItem] {
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        let parts = raw.components(separatedBy: CharacterSet(charactersIn: ",\n\r"))
        var items: [EmojiReactionItem] = []
        var seen: [String: Int] = [:]
        for part in parts {
            guard let parsed = parseSingle(part) else { continue }
            let count = (seen[parsed.text] ?? 0) + 1
            seen[parsed.text] = count
            let item = count == 1
                ? parsed
                : EmojiReactionItem(
                    key: "\(parsed.text)#\(count)",
                    emoji: parsed.emoji,
                    label: parsed.label,
                    text: parsed.text
                )
            items.append(item)
            if items.count >= maxItems { break }
        }
        return items
    }
}

// MARK: - Canonical Wire Serialization & User Bubble Parsing

public enum ComposerPillSerialization: Sendable {
    public static func normalizeSnippet(_ raw: String?, maxLen: Int = 180) -> String {
        guard let raw else { return "" }
        let compact = raw
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !compact.isEmpty else { return "" }
        guard compact.count > maxLen, maxLen > 1 else { return compact }
        let head = String(compact.prefix(maxLen - 1)).trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(head)…"
    }

    public static func previewText(_ snippet: String?, maxLen: Int = 44) -> String {
        normalizeSnippet(snippet, maxLen: maxLen)
    }

    /// Returns `entryId` iff every pill targets the exact same message entry.
    /// Cross-message multi-pill replies return `nil` so the ledger never falsely
    /// points `replies_to` at only one of several referenced messages.
    public static func resolveSingleReplyEntryId(pills: [ComposerPillData]) -> String? {
        var uniqueId: String?
        for pill in pills where !pill.entryId.isEmpty {
            if let existing = uniqueId {
                if existing != pill.entryId {
                    return nil
                }
            } else {
                uniqueId = pill.entryId
            }
        }
        return uniqueId
    }

    /// Formats a single pill into Desktop-identical Markdown.
    public static func serialize(pill: ComposerPillData) -> String {
        let refPrefix = pill.seq.map { "[#\($0)] " } ?? ""
        let reactionText = pill.kind == .emoji ? pill.reactionDisplayText : ""

        if let snippet = pill.snippet, !snippet.isEmpty {
            let quotedLines = snippet
                .components(separatedBy: "\n")
                .enumerated()
                .map { idx, line in "> \(idx == 0 ? refPrefix : "")\(line)" }
                .joined(separator: "\n")
            if pill.kind == .emoji && !reactionText.isEmpty {
                return "\(quotedLines)\n\(reactionText)"
            }
            return quotedLines
        }

        if pill.kind == .emoji && !reactionText.isEmpty {
            if let seq = pill.seq {
                return "[Re: #\(seq)] \(reactionText)"
            }
            return reactionText
        }

        if let seq = pill.seq {
            return "[Re: #\(seq)]"
        }
        return ""
    }

    /// Serializes ordered composer pills followed by user prose into outgoing Markdown.
    public static func serialize(pills: [ComposerPillData], text: String) -> String {
        var blocks: [String] = []
        blocks.reserveCapacity(pills.count + 1)
        for pill in pills {
            let serialized = serialize(pill: pill)
            if !serialized.isEmpty {
                blocks.append(serialized)
            }
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            blocks.append(trimmed)
        }
        return blocks.joined(separator: "\n\n")
    }

    // MARK: - User Message Parsing (Fence-Safe)

    public enum ParsedUserMessagePart: Identifiable, Sendable, Equatable {
        case quote(key: String, seq: Int?, snippet: String, emojiReaction: String?)
        case reaction(key: String, seq: Int?, text: String)
        case text(key: String, text: String)

        public var id: String {
            switch self {
            case .quote(let key, _, _, _): return key
            case .reaction(let key, _, _): return key
            case .text(let key, _): return key
            }
        }
    }

    public static func hasInlineSerializedQuotes(_ text: String) -> Bool {
        guard text.contains("> [#") || text.contains("[Re: #") else { return false }
        var fence: FenceState?
        for line in text.components(separatedBy: "\n") {
            let step = stepFence(line: line, active: fence)
            fence = step.next
            if step.inFence { continue }
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if matchQuoteRef(trimmed) != nil || matchReactionRef(trimmed) != nil {
                return true
            }
        }
        return false
    }

    public static func parseUserMessageParts(_ text: String) -> [ParsedUserMessagePart] {
        guard hasInlineSerializedQuotes(text) else {
            return text.isEmpty ? [] : [.text(key: "t-0", text: text)]
        }

        let lines = text.components(separatedBy: "\n")
        var parts: [ParsedUserMessagePart] = []
        var textBuf: [String] = []
        var textStart = 0
        var fence: FenceState?

        func flushText() {
            guard !textBuf.isEmpty else { return }
            let joined = textBuf.joined(separator: "\n").trimmingCharacters(in: CharacterSet(charactersIn: "\n"))
            let start = textStart
            textBuf.removeAll(keepingCapacity: true)
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                parts.append(.text(key: "t-\(start)", text: joined))
            }
        }

        var i = 0
        while i < lines.count {
            let line = lines[i]
            let step = stepFence(line: line, active: fence)
            fence = step.next
            if step.inFence {
                if textBuf.isEmpty { textStart = i }
                textBuf.append(line)
                i += 1
                continue
            }

            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let qm = matchQuoteRef(trimmed) {
                flushText()
                let startLine = i
                var snippetLines = [qm.rest]
                i += 1
                while i < lines.count {
                    let nextTrim = lines[i].trimmingCharacters(in: .whitespaces)
                    if nextTrim.hasPrefix("> ") {
                        snippetLines.append(String(nextTrim.dropFirst(2)))
                        i += 1
                    } else {
                        break
                    }
                }
                var emojiReaction: String?
                if i < lines.count {
                    let nextTrim = lines[i].trimmingCharacters(in: .whitespaces)
                    if !nextTrim.isEmpty && nextTrim.count <= 40 && startsWithEmoji(nextTrim) {
                        emojiReaction = nextTrim
                        i += 1
                    }
                }
                parts.append(
                    .quote(
                        key: "q-\(startLine)",
                        seq: qm.seq,
                        snippet: snippetLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines),
                        emojiReaction: emojiReaction
                    )
                )
                continue
            }

            if let rm = matchReactionRef(trimmed) {
                flushText()
                parts.append(.reaction(key: "r-\(i)", seq: rm.seq, text: rm.rest))
                i += 1
                continue
            }

            if textBuf.isEmpty { textStart = i }
            textBuf.append(line)
            i += 1
        }
        flushText()
        return parts
    }

    // MARK: - Helpers

    private struct FenceState {
        let char: Character
        let len: Int
    }

    private static func stepFence(line: String, active: FenceState?) -> (inFence: Bool, next: FenceState?) {
        let trimmed = line.drop(while: { $0 == " " || $0 == ">" })
        if let active {
            var count = 0
            for ch in trimmed {
                if ch == active.char { count += 1 } else { break }
            }
            if count >= active.len && trimmed.dropFirst(count).allSatisfy({ $0 == " " || $0 == "\t" }) {
                return (true, nil)
            }
            return (true, active)
        }
        guard let first = trimmed.first, first == "`" || first == "~" else {
            return (false, nil)
        }
        var count = 0
        for ch in trimmed {
            if ch == first { count += 1 } else { break }
        }
        guard count >= 3 else { return (false, nil) }
        if first == "`" && trimmed.dropFirst(count).contains("`") {
            return (false, nil)
        }
        return (true, FenceState(char: first, len: count))
    }

    private static func matchQuoteRef(_ trimmed: String) -> (seq: Int?, rest: String)? {
        guard trimmed.hasPrefix("> [#") else { return nil }
        let afterPrefix = trimmed.dropFirst(4)
        guard let closeBracket = afterPrefix.firstIndex(of: "]") else { return nil }
        let seqStr = String(afterPrefix[..<closeBracket])
        guard !seqStr.isEmpty, seqStr.allSatisfy(\.isNumber), let seq = Int(seqStr) else { return nil }
        let restStart = afterPrefix.index(after: closeBracket)
        let rest = String(afterPrefix[restStart...]).trimmingCharacters(in: .whitespaces)
        return (seq: seq, rest: rest)
    }

    private static func matchReactionRef(_ trimmed: String) -> (seq: Int?, rest: String)? {
        guard trimmed.hasPrefix("[Re: #") else { return nil }
        let afterPrefix = trimmed.dropFirst(6)
        guard let closeBracket = afterPrefix.firstIndex(of: "]") else { return nil }
        let seqStr = String(afterPrefix[..<closeBracket])
        guard !seqStr.isEmpty, seqStr.allSatisfy(\.isNumber), let seq = Int(seqStr) else { return nil }
        let restStart = afterPrefix.index(after: closeBracket)
        let rest = String(afterPrefix[restStart...]).trimmingCharacters(in: .whitespaces)
        guard !rest.isEmpty else { return nil }
        return (seq: seq, rest: rest)
    }

    private static func startsWithEmoji(_ text: String) -> Bool {
        guard let first = text.unicodeScalars.first else { return false }
        return first.properties.isEmojiPresentation || (first.properties.isEmoji && first.value > 0x2000)
    }
}
