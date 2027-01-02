import Foundation
import SwiftUI

// MARK: - Inline ::page{...} & ::design{...} Directives

public enum InlineDirectiveKind: String, Sendable, Equatable {
    case page
    case design
    case visual
    case audio

    public var entityKind: MarkdownEntityKind? {
        switch self {
        case .page: return .page
        case .design: return .design
        case .visual, .audio: return nil
        }
    }

    var prefix: String {
        switch self {
        case .page: return "::page{"
        case .design: return "::design{"
        case .visual: return "::visual{"
        case .audio: return "::audio{"
        }
    }
}

public enum VisualDirectiveMode: String, Sendable, Equatable {
    case single
    case compare
    case gallery
}

public struct VisualGalleryItem: Identifiable, Sendable, Equatable {
    public var id: String { "\(index):\(blob)" }
    public let index: Int
    public let blob: String
    public let label: String?

    public init(index: Int, blob: String, label: String? = nil) {
        self.index = index
        self.blob = blob
        self.label = label
    }

    public var displayLabel: String {
        if let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return label
        }
        return "View \(index + 1)"
    }
}

/// Full parsed `::visual{...}` directive matching Desktop's `@pitchfork/core` spec:
/// supports `single` (`blob`), `compare` (`before`/`after`), and `gallery` (`blobs`/`labels`),
/// plus optional `poster` frame hash and `loop` hint for motion clips.
public struct VisualDirective: Sendable, Equatable {
    public static let maxGalleryItems = 8

    public let mode: VisualDirectiveMode
    public let title: String?
    public let caption: String?
    public let alt: String?
    /// Optional poster frame image hash for motion clips (`video/mp4`, `video/webm`).
    public let poster: String?
    /// Optional looping hint for motion clips (`loop="false"` disables auto-loop).
    public let loop: Bool?
    /// Single image or motion clip mode (`mode == .single`).
    public let blob: String?
    public let label: String?
    /// Side-by-side before/after comparison mode (`mode == .compare`).
    public let before: String?
    public let after: String?
    public let beforeLabel: String?
    public let afterLabel: String?
    /// Multi-image or mixed media gallery mode (`mode == .gallery`).
    public let items: [VisualGalleryItem]

    public init(
        mode: VisualDirectiveMode,
        title: String? = nil,
        caption: String? = nil,
        alt: String? = nil,
        poster: String? = nil,
        loop: Bool? = nil,
        blob: String? = nil,
        label: String? = nil,
        before: String? = nil,
        after: String? = nil,
        beforeLabel: String? = nil,
        afterLabel: String? = nil,
        items: [VisualGalleryItem] = []
    ) {
        self.mode = mode
        self.title = title
        self.caption = caption
        self.alt = alt
        self.poster = poster
        self.loop = loop
        self.blob = blob
        self.label = label
        self.before = before
        self.after = after
        self.beforeLabel = beforeLabel
        self.afterLabel = afterLabel
        self.items = items
    }

    public var shouldLoop: Bool {
        loop != false
    }

    public var displayTitle: String {
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return title
        }
        if let alt, !alt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return alt
        }
        switch mode {
        case .compare: return "Before / After"
        case .gallery: return "Visual gallery"
        case .single: return "Visual proof"
        }
    }

    public var resolvedBeforeLabel: String {
        if let beforeLabel, !beforeLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return beforeLabel
        }
        return "Before"
    }

    public var resolvedAfterLabel: String {
        if let afterLabel, !afterLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return afterLabel
        }
        return "After"
    }

    public var modeBadgeText: String? {
        switch mode {
        case .compare:
            return nil
        case .gallery:
            return items.count >= 3 ? "\(items.count) views" : nil
        case .single:
            return label
        }
    }

    /// Unified ordered view items for `.gallery` and `.compare` (Before on left, After on right).
    public var displayItems: [VisualGalleryItem] {
        if mode == .compare, let before, let after {
            return [
                VisualGalleryItem(index: 0, blob: before, label: resolvedBeforeLabel),
                VisualGalleryItem(index: 1, blob: after, label: resolvedAfterLabel),
            ]
        }
        return items
    }

    public var mediaBlobHashes: [String] {
        var seen = Set<String>()
        var out: [String] = []
        func push(_ raw: String?) {
            guard let raw, !raw.isEmpty, seen.insert(raw).inserted else { return }
            out.append(raw)
        }
        switch mode {
        case .single:
            push(blob)
        case .compare:
            push(before)
            push(after)
        case .gallery:
            for item in items { push(item.blob) }
        }
        return out
    }

    public var allBlobHashes: [String] {
        var out = mediaBlobHashes
        if let poster, !poster.isEmpty, !out.contains(poster) {
            out.append(poster)
        }
        return out
    }

    public var cacheSignature: String {
        let loopTag = loop.map { $0 ? "1" : "0" } ?? ""
        return "\(mode.rawValue)|\(allBlobHashes.joined(separator: ","))|\(title ?? "")|\(poster ?? "")|\(loopTag)"
    }

    public var displayText: String {
        let baseTitle = (title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? title!
            : ((alt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) ? alt! : "Visual proof")
        switch mode {
        case .compare:
            return "Visual: \(baseTitle) (\(resolvedBeforeLabel) / \(resolvedAfterLabel))"
        case .gallery:
            return "Visual: \(baseTitle) (\(items.count) views)"
        case .single:
            return "Visual: \(baseTitle)"
        }
    }

    /// Parses a standalone `::visual{...}` line (quote-aware for `"` and `'`, escaped-quote safe,
    /// balanced braces, and strict lowercase `sha256:` 64-hex hash validation).
    public static func parseLine(_ rawLine: String) -> VisualDirective? {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        let prefix = "::visual{"
        guard trimmed.hasPrefix(prefix) else { return nil }
        let braceIdx = trimmed.index(trimmed.startIndex, offsetBy: prefix.count - 1)
        guard let endIdx = findBalancedEnd(in: trimmed, openBraceIndex: braceIdx),
              trimmed[endIdx...].trimmingCharacters(in: .whitespaces).isEmpty else {
            return nil
        }
        let bodyStart = trimmed.index(after: braceIdx)
        let bodyEnd = trimmed.index(before: endIdx)
        guard bodyStart <= bodyEnd else { return nil }
        let attrs = parseAttributes(String(trimmed[bodyStart..<bodyEnd]))
        let title = cleanField(attrs["title"], maxChars: 160)
        let caption = cleanField(attrs["caption"], maxChars: 360)
        let alt = cleanField(attrs["alt"], maxChars: 240)
        let poster = normalizeBlobHash(attrs["poster"])
        let loop = parseBooleanAttr(attrs["loop"])

        // Mode 1: Side-by-side before/after comparison pair
        if attrs["before"] != nil || attrs["after"] != nil {
            guard let before = normalizeBlobHash(attrs["before"]),
                  let after = normalizeBlobHash(attrs["after"]) else {
                return nil
            }
            let beforeLabel = cleanField(attrs["beforelabel"] ?? attrs["before_label"], maxChars: 48)
            let afterLabel = cleanField(attrs["afterlabel"] ?? attrs["after_label"], maxChars: 48)
            return VisualDirective(
                mode: .compare,
                title: title,
                caption: caption,
                alt: alt,
                poster: poster,
                loop: loop,
                before: before,
                after: after,
                beforeLabel: beforeLabel,
                afterLabel: afterLabel
            )
        }

        // Mode 2: Multi-image gallery (promotes 1-item list to `.single`)
        if let rawBlobs = attrs["blobs"] {
            let blobParts = splitPipeList(rawBlobs)
            let labelParts = splitPipeList(attrs["labels"])
            var items: [VisualGalleryItem] = []
            for (idx, part) in blobParts.enumerated() {
                if items.count >= maxGalleryItems { break }
                guard let blob = normalizeBlobHash(part) else { return nil }
                let label = idx < labelParts.count ? cleanField(labelParts[idx], maxChars: 48) : nil
                items.append(VisualGalleryItem(index: idx, blob: blob, label: label))
            }
            guard !items.isEmpty else { return nil }
            if items.count == 1, let only = items.first {
                return VisualDirective(
                    mode: .single,
                    title: title,
                    caption: caption,
                    alt: alt,
                    poster: poster,
                    loop: loop,
                    blob: only.blob,
                    label: only.label
                )
            }
            return VisualDirective(
                mode: .gallery,
                title: title,
                caption: caption,
                alt: alt,
                poster: poster,
                loop: loop,
                items: items
            )
        }

        // Mode 3: Single image proof or motion clip
        guard let blob = normalizeBlobHash(attrs["blob"]) else { return nil }
        let label = cleanField(attrs["label"], maxChars: 48)
        return VisualDirective(
            mode: .single,
            title: title,
            caption: caption,
            alt: alt,
            poster: poster,
            loop: loop,
            blob: blob,
            label: label
        )
    }

    public static func isValidBlobHash(_ raw: String?) -> Bool {
        normalizeBlobHash(raw) != nil
    }

    private static func normalizeBlobHash(_ raw: String?) -> String? {
        AudioDirective.isValidBlobHash(raw) ? raw?.trimmingCharacters(in: .whitespaces) : nil
    }

    private static func splitPipeList(_ raw: String?) -> [String] {
        guard let raw, !raw.isEmpty else { return [] }
        return raw
            .split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func parseBooleanAttr(_ raw: String?) -> Bool? {
        guard let raw else { return nil }
        let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch norm {
        case "true", "1", "yes": return true
        case "false", "0", "no": return false
        default: return nil
        }
    }

    static func cleanField(_ raw: String?, maxChars: Int, maxRawChars: Int = 1600) -> String? {
        guard let raw else { return nil }
        let collapsed = raw
            .prefix(maxRawChars)
            .map { ch -> Character in
                let scalars = ch.unicodeScalars
                if let first = scalars.first, scalars.count == 1, (first.value < 0x20 || first.value == 0x7F) {
                    return " "
                }
                return ch
            }
        let normalized = String(collapsed)
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }
        guard normalized.count > maxChars, maxChars > 1 else { return normalized }
        let slice = String(normalized.prefix(maxChars - 1))
        if let spaceIdx = slice.lastIndex(of: " "),
           slice.distance(from: slice.startIndex, to: spaceIdx) > maxChars / 2 {
            return "\(String(slice[..<spaceIdx]).trimmingCharacters(in: .whitespaces))…"
        }
        return "\(slice.trimmingCharacters(in: .whitespaces))…"
    }

    static func findBalancedEnd(in text: String, openBraceIndex: String.Index) -> String.Index? {
        var depth = 0
        var quoteChar: Character?
        var escaped = false
        var idx = openBraceIndex

        while idx < text.endIndex {
            let ch = text[idx]
            if let q = quoteChar {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == q {
                    quoteChar = nil
                }
            } else {
                if ch == "\"" || ch == "'" {
                    quoteChar = ch
                } else if ch == "{" {
                    depth += 1
                } else if ch == "}" {
                    depth -= 1
                    if depth == 0 {
                        return text.index(after: idx)
                    }
                }
            }
            idx = text.index(after: idx)
        }
        return nil
    }

    static func parseAttributes(_ body: String, preserveNewlineKeys: Set<String> = []) -> [String: String] {
        var result: [String: String] = [:]
        var idx = body.startIndex
        while idx < body.endIndex {
            while idx < body.endIndex, body[idx].isWhitespace {
                idx = body.index(after: idx)
            }
            let keyStart = idx
            while idx < body.endIndex, body[idx].isLetter || body[idx].isNumber || body[idx] == "_" || body[idx] == "-" {
                idx = body.index(after: idx)
            }
            let key = String(body[keyStart..<idx]).lowercased()
            guard !key.isEmpty else { break }
            while idx < body.endIndex, body[idx].isWhitespace {
                idx = body.index(after: idx)
            }
            guard idx < body.endIndex, body[idx] == "=" else { break }
            idx = body.index(after: idx)
            while idx < body.endIndex, body[idx].isWhitespace {
                idx = body.index(after: idx)
            }
            guard idx < body.endIndex, body[idx] == "\"" || body[idx] == "'" else { break }
            let quote = body[idx]
            let preserveNl = preserveNewlineKeys.contains(key)
            idx = body.index(after: idx)
            var value = ""
            var closed = false
            while idx < body.endIndex {
                let ch = body[idx]
                if ch == "\\" {
                    let nextIdx = body.index(after: idx)
                    if nextIdx < body.endIndex {
                        let next = body[nextIdx]
                        if next == "n" {
                            value.append(preserveNl ? "\n" : " ")
                        } else if next == "t" {
                            value.append(" ")
                        } else {
                            value.append(next)
                        }
                        idx = body.index(after: nextIdx)
                        continue
                    }
                    value.append("\\")
                    idx = body.endIndex
                    break
                }
                if ch == quote {
                    closed = true
                    idx = body.index(after: idx)
                    break
                }
                value.append(ch)
                idx = body.index(after: idx)
            }
            guard closed else { break }
            result[key] = value
        }
        return result
    }
}

/// Full parsed `::audio{...}` directive matching `@pitchfork/core` `audio-directive.ts`:
/// strict lowercase `sha256:` 64-hex ASCII validation, quote-aware linear `O(N)` scanning,
/// and newline-preserving transcripts.
public struct AudioDirective: Sendable, Equatable {
    private static let maxTitleChars = 160
    private static let maxCaptionChars = 360
    private static let maxDurationChars = 24
    private static let maxTranscriptChars = 4_000
    private static let maxRawFieldChars = 1_600
    private static let maxRawTranscriptChars = 8_000
    private static let transcriptNewlineKeys: Set<String> = ["transcript"]

    public let blob: String
    public let title: String?
    public let caption: String?
    public let duration: String?
    public let transcript: String?

    public init(
        blob: String,
        title: String? = nil,
        caption: String? = nil,
        duration: String? = nil,
        transcript: String? = nil
    ) {
        self.blob = blob
        self.title = title
        self.caption = caption
        self.duration = duration
        self.transcript = transcript
    }

    public var displayTitle: String {
        if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return title
        }
        return "Audio clip"
    }

    public var displayText: String {
        "Audio: \(displayTitle)"
    }

    public var cacheSignature: String {
        "\(blob)|\(title ?? "")|\(transcript ?? "")"
    }

    /// Strict lowercase ASCII 64-hex `sha256:` check matching `packages/core/src/ids.ts`.
    public static func isValidBlobHash(_ raw: String?) -> Bool {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespaces),
              trimmed.hasPrefix("sha256:") else {
            return false
        }
        let hex = trimmed.dropFirst(7)
        let bytes = hex.utf8
        guard bytes.count == 64 else { return false }
        return bytes.allSatisfy { b in
            (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66)
        }
    }

    public static let maxDurationSeconds: Double = 86_400

    /// Parses a hinted duration attribute such as `"0:42"`, `"1:05.5"`, `"12s"`, or `"12.5"`.
    /// Rejects non-finite, negative, zero, or absurdly large values (`> 86_400s`) before any integer cast.
    public static func parseHintedDuration(_ raw: String?) -> Double {
        guard let raw else { return 0 }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty, trimmed.count <= 24 else { return 0 }
        if let colon = trimmed.firstIndex(of: ":") {
            let minStr = trimmed[..<colon]
            let secPart = trimmed[trimmed.index(after: colon)...]
            guard !minStr.isEmpty, minStr.count <= 4,
                  minStr.allSatisfy({ $0.isASCII && $0.isNumber }),
                  let mins = Int(minStr), mins >= 0, mins <= 1_440 else {
                return 0
            }
            let secParts = secPart.split(separator: ".", omittingEmptySubsequences: false)
            guard secParts.count == 1 || secParts.count == 2 else { return 0 }
            let intSecStr = secParts[0]
            guard intSecStr.count >= 1, intSecStr.count <= 2,
                  intSecStr.allSatisfy({ $0.isASCII && $0.isNumber }),
                  let secs = Int(intSecStr), secs >= 0, secs < 60 else {
                return 0
            }
            var frac = 0.0
            if secParts.count == 2 {
                let fracStr = secParts[1]
                guard !fracStr.isEmpty, fracStr.count <= 6,
                      fracStr.allSatisfy({ $0.isASCII && $0.isNumber }),
                      let parsedFrac = Double("0.\(fracStr)") else {
                    return 0
                }
                frac = parsedFrac
            }
            let total = Double(mins * 60 + secs) + frac
            return total.isFinite && total > 0 && total <= maxDurationSeconds ? total : 0
        }
        let cleaned = trimmed.hasSuffix("s")
            ? String(trimmed.dropLast()).trimmingCharacters(in: .whitespaces)
            : trimmed
        guard !cleaned.isEmpty,
              let val = Double(cleaned),
              val.isFinite, val > 0, val <= maxDurationSeconds else {
            return 0
        }
        return val
    }

    /// Parses a standalone `::audio{...}` line with strict lowercase `sha256:` validation.
    public static func parseLine(_ rawLine: String) -> AudioDirective? {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        let prefix = "::audio{"
        guard trimmed.hasPrefix(prefix) else { return nil }
        let braceIdx = trimmed.index(trimmed.startIndex, offsetBy: prefix.count - 1)
        guard let endIdx = VisualDirective.findBalancedEnd(in: trimmed, openBraceIndex: braceIdx),
              trimmed[endIdx...].trimmingCharacters(in: .whitespaces).isEmpty else {
            return nil
        }
        let bodyStart = trimmed.index(after: braceIdx)
        let bodyEnd = trimmed.index(before: endIdx)
        guard bodyStart <= bodyEnd else { return nil }
        let attrs = VisualDirective.parseAttributes(
            String(trimmed[bodyStart..<bodyEnd]),
            preserveNewlineKeys: transcriptNewlineKeys
        )
        guard let rawBlob = attrs["blob"]?.trimmingCharacters(in: .whitespaces),
              isValidBlobHash(rawBlob) else {
            return nil
        }
        let title = VisualDirective.cleanField(attrs["title"], maxChars: maxTitleChars, maxRawChars: maxRawFieldChars)
        let caption = VisualDirective.cleanField(attrs["caption"], maxChars: maxCaptionChars, maxRawChars: maxRawFieldChars)
        let duration = VisualDirective.cleanField(attrs["duration"], maxChars: maxDurationChars, maxRawChars: maxRawFieldChars)
        let transcript = cleanTranscript(attrs["transcript"])
        return AudioDirective(
            blob: rawBlob,
            title: title,
            caption: caption,
            duration: duration,
            transcript: transcript
        )
    }

    private static func cleanTranscript(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let normalizedNewlines = String(raw.prefix(maxRawTranscriptChars))
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalizedNewlines.components(separatedBy: "\n").map { line -> String in
            let cleaned = line.map { ch -> Character in
                let scalars = ch.unicodeScalars
                if let first = scalars.first, scalars.count == 1, (first.value < 0x20 || first.value == 0x7F) {
                    return " "
                }
                return ch
            }
            return String(cleaned)
                .split(whereSeparator: \.isWhitespace)
                .joined(separator: " ")
                .trimmingCharacters(in: .whitespaces)
        }
        var compactLines: [String] = []
        var blankRun = 0
        for line in lines {
            if line.isEmpty {
                blankRun += 1
                if blankRun <= 1 {
                    compactLines.append("")
                }
            } else {
                blankRun = 0
                compactLines.append(line)
            }
        }
        let compact = compactLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !compact.isEmpty else { return nil }
        guard compact.count > maxTranscriptChars else { return compact }
        let slice = String(compact.prefix(maxTranscriptChars - 1))
        if let spaceIdx = slice.lastIndex(of: " "),
           slice.distance(from: slice.startIndex, to: spaceIdx) > maxTranscriptChars / 2 {
            return "\(String(slice[..<spaceIdx]).trimmingCharacters(in: .whitespaces))…"
        }
        return "\(slice.trimmingCharacters(in: .whitespaces))…"
    }
}

/// Backward-compatible summary wrapper delegating directly to `VisualDirective`.
public struct VisualDirectiveSummary: Sendable, Equatable {
    public let mode: String
    public let title: String?
    public let caption: String?
    public let blobCount: Int
    public let displayText: String

    public static func parseLine(_ rawLine: String) -> VisualDirectiveSummary? {
        guard let parsed = VisualDirective.parseLine(rawLine) else { return nil }
        return VisualDirectiveSummary(
            mode: parsed.mode.rawValue,
            title: parsed.title,
            caption: parsed.caption,
            blobCount: parsed.mode == .gallery ? parsed.items.count : parsed.allBlobHashes.count,
            displayText: parsed.displayText
        )
    }
}

public struct InlineDirective: Sendable, Equatable {
    public let kind: InlineDirectiveKind
    public let id: String
    public let title: String?
    public let subtitle: String?
    public let screen: String?

    public init(
        kind: InlineDirectiveKind,
        id: String,
        title: String? = nil,
        subtitle: String? = nil,
        screen: String? = nil
    ) {
        self.kind = kind
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.screen = screen
    }

    public func resolvedPillLabel(entities: MarkdownEntityLookup) -> String {
        guard let entityKind = kind.entityKind else {
            let explicitTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let labelPrefix = kind == .audio ? "Audio" : "Visual"
            if !explicitTitle.isEmpty {
                let truncated = MarkdownEntityLookup.truncateTitle(
                    explicitTitle,
                    maxLength: MarkdownEntityLookup.maxTitleLength
                )
                return "\(labelPrefix): \(truncated)"
            }
            return kind == .audio ? "Audio clip" : "Visual proof"
        }
        if let explicitTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !explicitTitle.isEmpty {
            let truncated = MarkdownEntityLookup.truncateTitle(
                explicitTitle,
                maxLength: MarkdownEntityLookup.maxTitleLength
            )
            return "\(entityKind.pillGlyph)\(truncated)"
        }
        return entities.pillLabel(kind: entityKind, id: id).text
    }
}

/// Pure helper for parsing, protecting, replacing, and streaming-stripping inline
/// `::page{...}` and `::design{...}` directives while strictly ignoring fenced code
/// blocks and inline backtick spans.
public enum InlineDirectives {
    public struct ExtractionResult: Sendable, Equatable {
        public let rewrittenText: String
        public let directivesByToken: [String: InlineDirective]
        public let tokenMarker: String

        public var hasDirectives: Bool {
            !directivesByToken.isEmpty
        }
    }

    public static func mayContainInlineDirective(_ text: String) -> Bool {
        text.contains("::page{") || text.contains("::design{") || text.contains("::visual{") || text.contains("::audio{")
    }

    /// Scans `text` outside inline backtick spans (exact CommonMark backtick-run matching)
    /// and replaces valid inline `::page{...}` and `::design{...}` directives with collision-free
    /// placeholder tokens so CommonMark emphasis/link parsing never corrupts attribute values.
    public static func extract(from text: String) -> ExtractionResult {
        guard mayContainInlineDirective(text) else {
            return ExtractionResult(rewrittenText: text, directivesByToken: [:], tokenMarker: "")
        }

        let marker = makeSafeMarker(avoiding: text)
        var output = ""
        output.reserveCapacity(text.count)
        var directives: [String: InlineDirective] = [:]
        var nextTokenIndex = 0
        var idx = text.startIndex

        // Memoized linear O(N) scan state across quotes (including repeated escaped quotes `\"`)
        // and unclosed braces so adversarial prefixes never degrade to quadratic rescanning.
        let lineState = LinearDirectiveScanState(text: text)
        var lastCloseBrace: Int?
        for pos in stride(from: lineState.bytes.count - 1, through: 0, by: -1) {
            if lineState.bytes[pos] == 0x7D { // '}'
                lastCloseBrace = pos
                break
            }
        }
        var failedBraces = Set<Int>()
        let byteIndices = text.utf8.indices
        let utf8Offsets: [String.Index: Int] = {
            var map: [String.Index: Int] = [:]
            map.reserveCapacity(byteIndices.count)
            for (offset, strIdx) in byteIndices.enumerated() {
                map[strIdx] = offset
            }
            return map
        }()

        while idx < text.endIndex {
            // Skip inline backtick code spans using exact matching run lengths.
            if text[idx] == "`" {
                let endOfSpan = advancePastBacktickSpan(in: text, from: idx, treatUnclosedAsCode: false)
                output.append(contentsOf: text[idx..<endOfSpan])
                idx = endOfSpan
                continue
            }

            if let prefix = matchingDirectivePrefix(in: text, at: idx), isValidDirectiveStart(in: text, at: idx) {
                let braceStrIdx = text.index(idx, offsetBy: prefix.count - 1)
                let braceByteOffset = utf8Offsets[braceStrIdx] ?? text.utf8.distance(from: text.startIndex, to: braceStrIdx)
                guard let lastCloseBrace, braceByteOffset < lastCloseBrace, !failedBraces.contains(braceByteOffset) else {
                    output.append(contentsOf: prefix)
                    idx = text.index(idx, offsetBy: prefix.count)
                    continue
                }
                if let endByteOffset = lineState.findBalancedEndByteOffset(fromOpenBrace: braceByteOffset, failedBraces: &failedBraces) {
                    let endStrIdx = text.utf8.index(text.startIndex, offsetBy: endByteOffset)
                    let slice = String(text[idx..<endStrIdx])
                    if let directive = parseDirectiveSlice(slice, prefix: prefix) {
                        let token = "\(marker)\(nextTokenIndex)\u{E001}"
                        nextTokenIndex += 1
                        directives[token] = directive
                        output.append(token)
                        idx = endStrIdx
                        continue
                    }
                    idx = endStrIdx
                    continue
                }
                output.append(contentsOf: prefix)
                idx = text.index(idx, offsetBy: prefix.count)
                continue
            }

            output.append(text[idx])
            idx = text.index(after: idx)
        }

        guard !directives.isEmpty else {
            return ExtractionResult(rewrittenText: text, directivesByToken: [:], tokenMarker: "")
        }
        return ExtractionResult(
            rewrittenText: output,
            directivesByToken: directives,
            tokenMarker: marker
        )
    }

    /// Replaces placeholder tokens produced by `extract(from:)` with clickable
    /// `pitchfork-entity://page/<id>` and `pitchfork-entity://design/<id>` pills styled
    /// identically to inline entity ID pills.
    public static func replaceTokens(
        in attr: inout AttributedString,
        extracted: ExtractionResult,
        entities: MarkdownEntityLookup,
        fontSize: CGFloat,
        palette: PitchforkPalette
    ) {
        guard extracted.hasDirectives, !extracted.tokenMarker.isEmpty else { return }

        let pillFontSize = max(11, fontSize - 1)
        let pillFont: Font = .system(size: pillFontSize, weight: .medium)
        let marker = extracted.tokenMarker
        let runs = Array(attr.runs)
        var rebuilt = AttributedString()
        var didChange = false

        for run in runs {
            let slice = attr[run.range]
            if run.link != nil || run.inlinePresentationIntent?.contains(.code) == true {
                rebuilt.append(AttributedString(slice))
                continue
            }

            let text = String(slice.characters)
            guard text.contains(marker) else {
                rebuilt.append(AttributedString(slice))
                continue
            }

            let baseAttributes = run.attributes
            var cursor = text.startIndex
            var runChanged = false

            while cursor < text.endIndex,
                  let markerRange = text.range(of: marker, range: cursor..<text.endIndex),
                  let terminatorIdx = text[markerRange.upperBound...].firstIndex(of: "\u{E001}") {
                let tokenEnd = text.index(after: terminatorIdx)
                let token = String(text[markerRange.lowerBound..<tokenEnd])
                guard let directive = extracted.directivesByToken[token] else {
                    if cursor < tokenEnd {
                        rebuilt.append(AttributedString(String(text[cursor..<tokenEnd]), attributes: baseAttributes))
                    }
                    cursor = tokenEnd
                    continue
                }

                runChanged = true
                didChange = true
                if cursor < markerRange.lowerBound {
                    let prefix = String(text[cursor..<markerRange.lowerBound])
                    rebuilt.append(AttributedString(prefix, attributes: baseAttributes))
                }
                let label = directive.resolvedPillLabel(entities: entities)
                if let entityKind = directive.kind.entityKind,
                   let url = entityKind.url(for: directive.id) {
                    rebuilt.append(makePill(label: label, url: url, font: pillFont, palette: palette))
                } else {
                    var badge = AttributedString("\u{00A0}\(label)\u{00A0}")
                    badge.foregroundColor = palette.accent
                    badge.backgroundColor = palette.accentSoft
                    badge.font = pillFont
                    rebuilt.append(badge)
                }
                cursor = tokenEnd
            }

            if !runChanged {
                rebuilt.append(AttributedString(slice))
            } else if cursor < text.endIndex {
                rebuilt.append(AttributedString(String(text[cursor..<text.endIndex]), attributes: baseAttributes))
            }
        }

        if didChange {
            attr = rebuilt
        }
    }

    /// Creates a clickable entity pill styled identically across bare IDs and inline directives.
    public static func makePill(
        label: String,
        url: URL,
        font: Font,
        palette: PitchforkPalette
    ) -> AttributedString {
        var pill = AttributedString("\u{00A0}\(label)\u{00A0}")
        pill.link = url
        pill.foregroundColor = palette.accent
        pill.backgroundColor = palette.accentSoft
        pill.font = font
        pill.underlineStyle = nil
        return pill
    }

    /// Returns any extra cache-key fingerprint entries for inline directive IDs that do not
    /// already match the ULID-style `entityIDPattern` (e.g., short test IDs).
    static func extraFingerprint(in markdown: String, entities: MarkdownEntityLookup) -> String {
        guard mayContainInlineDirective(markdown) else { return "" }
        let extracted = extract(from: markdown)
        guard extracted.hasDirectives else { return "" }
        var seen = Set<String>()
        var parts: [String] = []
        for directive in extracted.directivesByToken.values {
            guard directive.title == nil, let entityKind = directive.kind.entityKind else { continue }
            let key = "\(directive.kind.rawValue):\(directive.id)"
            guard seen.insert(key).inserted else { continue }
            let title = entities.resolvedTitle(kind: entityKind, id: directive.id) ?? ""
            parts.append("\(key)=\(title)")
        }
        guard !parts.isEmpty else { return "" }
        parts.sort()
        return parts.joined(separator: "\u{1F}")
    }

    /// Strips a trailing unclosed inline `::page{...` or `::design{...` (or partial directive
    /// prefix at end-of-line preceded by start-of-line or whitespace) while strictly ignoring
    /// inline backtick spans.
    public static func stripIncompleteTrailing(from line: String) -> String {
        guard line.contains("::") else { return line }

        var idx = line.startIndex
        while idx < line.endIndex {
            if line[idx] == "`" {
                idx = advancePastBacktickSpan(in: line, from: idx, treatUnclosedAsCode: true)
                continue
            }

            let remaining = line[idx...]
            if remaining.hasPrefix("::page{") || remaining.hasPrefix("::design{") || remaining.hasPrefix("::visual{") || remaining.hasPrefix("::audio{") {
                if let parsed = parseDirective(in: line, from: idx) {
                    idx = parsed.endIndex
                    continue
                }
                // Unclosed inline directive runs to the end of the streaming line.
                var head = String(line[..<idx])
                while let last = head.last, last == " " || last == "\t" {
                    head.removeLast()
                }
                return head
            }

            if remaining.hasPrefix("::"), isPrecededByBoundary(line, at: idx) {
                let candidate = String(remaining)
                if isPartialDirectivePrefix(candidate) {
                    var head = String(line[..<idx])
                    while let last = head.last, last == " " || last == "\t" {
                        head.removeLast()
                    }
                    return head
                }
            }

            idx = line.index(after: idx)
        }

        return line
    }

    /// Strips `::next{...}`, `::page{...}`, `::design{...}`, `::visual{...}`, and `::audio{...}`
    /// for single-line plain-text previews. Inline directives expand to their readable label when
    /// valid; standalone `::page{...}` lines and `::next{...}` are removed.
    public static func stripForPlainText(_ source: String) -> String {
        guard source.contains("::next{") || source.contains("::page{") || source.contains("::design{") || source.contains("::visual{") || source.contains("::audio{") else {
            return source
        }

        let lines = source.components(separatedBy: "\n")
        var outputLines: [String] = []
        outputLines.reserveCapacity(lines.count)

        for line in lines {
            outputLines.append(stripLineForPlainText(line))
        }
        return outputLines.joined(separator: "\n")
    }

    // MARK: - Helpers

    private static func stripLineForPlainText(_ line: String) -> String {
        guard line.contains("::next{") || line.contains("::page{") || line.contains("::design{") || line.contains("::visual{") || line.contains("::audio{") else {
            return line
        }

        let trimmed = line.trimmingCharacters(in: .whitespaces)
        var output = ""
        output.reserveCapacity(line.count)
        var idx = line.startIndex

        while idx < line.endIndex {
            let remaining = line[idx...]
            let matchedPrefix: String?
            if remaining.hasPrefix("::next{") {
                matchedPrefix = "::next{"
            } else if remaining.hasPrefix("::page{") {
                matchedPrefix = "::page{"
            } else if remaining.hasPrefix("::design{") {
                matchedPrefix = "::design{"
            } else if remaining.hasPrefix("::visual{") {
                matchedPrefix = "::visual{"
            } else if remaining.hasPrefix("::audio{") {
                matchedPrefix = "::audio{"
            } else {
                matchedPrefix = nil
            }

            if let prefix = matchedPrefix {
                let rawEnd = scanDirectiveEnd(in: line, from: idx, prefixLength: prefix.count)
                let slice = String(line[idx..<rawEnd.endIndex])
                let isStandaloneLine = (slice == trimmed)

                if rawEnd.closed {
                    if prefix == "::design{",
                       let parsed = DesignDirective.parseLine(slice),
                       let title = parsed.title, !title.isEmpty {
                        output.append(" \(title) ")
                    } else if prefix == "::visual{" {
                        if let parsed = VisualDirectiveSummary.parseLine(slice) {
                            output.append(" [\(parsed.displayText)] ")
                        } else {
                            output.append(" [Visual] ")
                        }
                    } else if prefix == "::audio{" {
                        if let parsed = AudioDirective.parseLine(slice) {
                            output.append(" [\(parsed.displayText)] ")
                        } else {
                            output.append(" [Audio] ")
                        }
                    } else if prefix == "::page{",
                              !isStandaloneLine,
                              let parsed = MarkdownPageRef.parseLine(slice),
                              let title = parsed.title, !title.isEmpty {
                        output.append(" \(title) ")
                    } else {
                        output.append(" ")
                    }
                }
                idx = rawEnd.endIndex
                continue
            }

            output.append(line[idx])
            idx = line.index(after: idx)
        }
        return output
    }

    private static func matchingDirectivePrefix(in source: String, at index: String.Index) -> String? {
        let remaining = source[index...]
        if remaining.hasPrefix("::page{") { return "::page{" }
        if remaining.hasPrefix("::design{") { return "::design{" }
        if remaining.hasPrefix("::visual{") { return "::visual{" }
        if remaining.hasPrefix("::audio{") { return "::audio{" }
        return nil
    }

    private static func isValidDirectiveStart(in source: String, at index: String.Index) -> Bool {
        guard index > source.startIndex else { return true }
        let prev = source[source.index(before: index)]
        guard let ascii = prev.asciiValue else { return true }
        let isAlnum = (ascii >= 0x30 && ascii <= 0x39)
            || (ascii >= 0x41 && ascii <= 0x5A)
            || (ascii >= 0x61 && ascii <= 0x7A)
        return !isAlnum && ascii != 0x5F && ascii != 0x3A && ascii != 0x2F
    }

    /// Mathematically provable `O(N)` iterative UTF-8 brace/quote matcher.
    ///
    /// Combines right-to-left closing-quote jump tables, a `nextToken` index table for
    /// `{`, `}`, `"`, `'`, and an explicit-stack memoized `nextUnmatchedClose` continuation
    /// table so every byte position is visited and cached at most once (zero recursion,
    /// zero quadratic counterexamples across all inputs).
    final class LinearDirectiveScanState {
        let bytes: [UInt8]
        private let nextToken: [Int]
        private var doubleQuoteClose: [Int]?
        private var singleQuoteClose: [Int]?
        /// `-2` = unknown, `-1` = EOF / unmatched, `>= 0` = index of first unquoted `}` at relative depth `-1`.
        private var nextUnmatchedClose: [Int]

        private enum WaitKind {
            case chain(token: Int)
            case innerClose(open: Int)
        }

        init(text: String, allowSingleQuotes: Bool = true) {
            let utf8 = Array(text.utf8)
            self.bytes = utf8
            let n = utf8.count
            var next = [Int](repeating: n, count: n + 1)
            if n > 0 {
                var nearest = n
                for idx in stride(from: n - 1, through: 0, by: -1) {
                    let b = utf8[idx]
                    if b == 0x7B || b == 0x7D || b == 0x22 || (allowSingleQuotes && b == 0x27) || b == 0x0A || b == 0x0D {
                        nearest = idx
                    }
                    next[idx] = nearest
                }
            }
            self.nextToken = next
            self.nextUnmatchedClose = [Int](repeating: -2, count: n + 1)
        }

        private func buildCloseTable(for quote: UInt8) -> [Int] {
            let n = bytes.count
            var notEsc = [Int](repeating: -1, count: n + 1)
            var isEsc = [Int](repeating: -1, count: n + 1)
            if n == 0 { return notEsc }
            for idx in stride(from: n - 1, through: 0, by: -1) {
                isEsc[idx] = notEsc[idx + 1]
                let b = bytes[idx]
                if b == 0x5C { // '\\'
                    notEsc[idx] = isEsc[idx + 1]
                } else if b == quote {
                    notEsc[idx] = idx
                } else {
                    notEsc[idx] = notEsc[idx + 1]
                }
            }
            return notEsc
        }

        private func nextClosingQuote(after openIdx: Int, quote: UInt8) -> Int {
            let start = openIdx + 1
            guard start < bytes.count else { return -1 }
            if quote == 0x22 {
                if doubleQuoteClose == nil { doubleQuoteClose = buildCloseTable(for: 0x22) }
                return doubleQuoteClose![start]
            } else {
                if singleQuoteClose == nil { singleQuoteClose = buildCloseTable(for: 0x27) }
                return singleQuoteClose![start]
            }
        }

        private func findUnmatchedClose(from start: Int) -> Int {
            let n = bytes.count
            var cur = start
            var waitStack: [WaitKind] = []

            while true {
                var res: Int = -1
                while true {
                    if cur >= n {
                        res = -1
                        break
                    }
                    let t = nextToken[cur]
                    if t >= n {
                        res = -1
                        break
                    }
                    let cached = nextUnmatchedClose[t]
                    if cached != -2 {
                        res = cached
                        break
                    }
                    let b = bytes[t]
                    if b == 0x7D { // '}'
                        nextUnmatchedClose[t] = t
                        res = t
                        break
                    } else if b == 0x0A || b == 0x0D { // '\n' or '\r' (never cross line boundaries)
                        nextUnmatchedClose[t] = -1
                        res = -1
                        break
                    } else if b == 0x22 || b == 0x27 {
                        let q = nextClosingQuote(after: t, quote: b)
                        if q < 0 {
                            nextUnmatchedClose[t] = -1
                            res = -1
                            break
                        }
                        waitStack.append(.chain(token: t))
                        cur = q + 1
                    } else { // '{' (0x7B)
                        waitStack.append(.innerClose(open: t))
                        cur = t + 1
                    }
                }

                var resume = false
                while let top = waitStack.popLast() {
                    switch top {
                    case .chain(let token):
                        nextUnmatchedClose[token] = res
                    case .innerClose(let open):
                        if res < 0 {
                            nextUnmatchedClose[open] = -1
                        } else {
                            waitStack.append(.chain(token: open))
                            cur = res + 1
                            resume = true
                        }
                    }
                    if resume { break }
                }

                if !resume {
                    return res
                }
            }
        }

        func findBalancedEndByteOffset(fromOpenBrace start: Int, failedBraces: inout Set<Int>) -> Int? {
            guard start < bytes.count, bytes[start] == 0x7B else { return nil } // '{'
            if failedBraces.contains(start) { return nil }
            let closeIdx = findUnmatchedClose(from: start + 1)
            if closeIdx < 0 {
                failedBraces.insert(start)
                return nil
            }
            return closeIdx + 1
        }
    }

    private static func parseDirectiveSlice(_ slice: String, prefix: String) -> InlineDirective? {
        switch prefix {
        case "::page{":
            guard let ref = MarkdownPageRef.parseLine(slice) else { return nil }
            return InlineDirective(kind: .page, id: ref.id, title: ref.title, subtitle: ref.subtitle)
        case "::design{":
            guard let design = DesignDirective.parseLine(slice) else { return nil }
            return InlineDirective(
                kind: .design,
                id: design.id,
                title: design.title,
                subtitle: design.subtitle,
                screen: design.screen
            )
        case "::visual{":
            guard let visual = VisualDirectiveSummary.parseLine(slice) else { return nil }
            return InlineDirective(
                kind: .visual,
                id: "visual",
                title: visual.title,
                subtitle: visual.caption
            )
        case "::audio{":
            guard let audio = AudioDirective.parseLine(slice) else { return nil }
            return InlineDirective(
                kind: .audio,
                id: "audio",
                title: audio.title,
                subtitle: audio.caption
            )
        default:
            return nil
        }
    }

    private static func parseDirective(
        in source: String,
        from start: String.Index
    ) -> (directive: InlineDirective, endIndex: String.Index)? {
        guard let prefix = matchingDirectivePrefix(in: source, at: start) else { return nil }
        let scan = scanDirectiveEnd(in: source, from: start, prefixLength: prefix.count)
        guard scan.closed else { return nil }
        let slice = String(source[start..<scan.endIndex])
        guard let directive = parseDirectiveSlice(slice, prefix: prefix) else { return nil }
        return (directive, scan.endIndex)
    }

    private static func scanDirectiveEnd(
        in source: String,
        from start: String.Index,
        prefixLength: Int
    ) -> (endIndex: String.Index, closed: Bool) {
        var cursor = source.index(start, offsetBy: prefixLength)
        var depth = 1
        var quoteChar: Character?
        var escaped = false

        while cursor < source.endIndex && depth > 0 {
            let ch = source[cursor]
            if escaped {
                escaped = false
            } else if let q = quoteChar {
                if ch == "\\" {
                    escaped = true
                } else if ch == q {
                    quoteChar = nil
                }
            } else {
                if ch == "\"" || ch == "'" {
                    quoteChar = ch
                } else if ch == "{" {
                    depth += 1
                } else if ch == "}" {
                    depth -= 1
                } else if ch == "\n" && depth == 1 {
                    return (endIndex: cursor, closed: false)
                }
            }
            cursor = source.index(after: cursor)
        }
        return (endIndex: cursor, closed: depth == 0)
    }

    private static func advancePastBacktickSpan(
        in text: String,
        from start: String.Index,
        treatUnclosedAsCode: Bool
    ) -> String.Index {
        var tickCount = 0
        var cursor = start
        while cursor < text.endIndex, text[cursor] == "`" {
            tickCount += 1
            cursor = text.index(after: cursor)
        }
        let afterOpening = cursor

        while cursor < text.endIndex {
            if text[cursor] == "`" {
                var closeCount = 0
                var closeCursor = cursor
                while closeCursor < text.endIndex, text[closeCursor] == "`" {
                    closeCount += 1
                    closeCursor = text.index(after: closeCursor)
                }
                if closeCount == tickCount {
                    return closeCursor
                }
                cursor = closeCursor
                continue
            }
            cursor = text.index(after: cursor)
        }
        return treatUnclosedAsCode ? text.endIndex : afterOpening
    }

    private static func isPrecededByBoundary(_ text: String, at index: String.Index) -> Bool {
        guard index > text.startIndex else { return true }
        let prev = text[text.index(before: index)]
        return prev.isWhitespace || prev == "(" || prev == "["
    }

    private static func isPartialDirectivePrefix(_ candidate: String) -> Bool {
        guard candidate.hasPrefix("::"), !candidate.contains(where: \.isWhitespace) else {
            return false
        }
        for target in ["::page{", "::design{", "::visual{", "::audio{"] {
            if candidate.count >= 4 && candidate.count < target.count && target.hasPrefix(candidate) {
                return true
            }
        }
        return false
    }

    private static func makeSafeMarker(avoiding text: String) -> String {
        var candidate = "\u{E000}PFD"
        var salt = 0
        while text.contains(candidate) {
            salt += 1
            candidate = "\u{E000}PFD\(salt)_"
        }
        return candidate
    }
}
