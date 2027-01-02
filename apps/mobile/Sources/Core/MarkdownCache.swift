import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Plain-Text Markdown Stripper

/// Pure helper that strips Markdown syntax, directive blocks (`::next{...}`, `::page{...}`, `::design{...}`),
/// fenced `html-embed` / `html-preview` blocks, and `<details>` / `<summary>` HTML tags into a single clean readable line for previews.
public enum PitchforkMarkdownPlainText {
    /// Strips directives, interactive HTML fences, HTML disclosure tags, and Markdown formatting, returning a single line.
    public static func strip(_ input: String) -> String {
        guard !input.isEmpty else { return "" }

        var text = input
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")

        // Replace fenced ```html-embed / ```html-preview / ```mermaid blocks with clean labels.
        text = replaceHTMLEmbedFences(text)

        // Remove ::next{...} / ::page{...} and replace ::design{...} with its title or remove cleanly.
        text = stripDirectives(text)

        // Remove <details>, </details>, <summary>, </summary> tags.
        text = replacing(
            #"</?(?:details|summary)(?:\s[^>]*)?>"#,
            options: [.caseInsensitive],
            in: text,
            with: " "
        )

        // Process line-level syntax cleanly.
        let cleanedLines = text.components(separatedBy: "\n").compactMap { rawLine -> String? in
            if matches(#"^\s{0,3}(?:`{3,}|~{3,})[^\n]*$"#, in: rawLine)
                || matches(#"^\s*(?:[-*_]\s*){3,}$"#, in: rawLine) {
                return nil
            }
            var line = rawLine

            // Strip leading blockquote '>' markers (including nested '> >').
            while let range = line.range(of: #"^\s*>[ \t]?"#, options: .regularExpression) {
                line.removeSubrange(range)
            }

            // Strip GitHub callout markers like [!ACTION], [!NOTE], etc.
            line = replacing(
                #"^\s*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION|ACTION)\]\s*"#,
                options: [.caseInsensitive],
                in: line,
                with: ""
            )

            // Strip ATX heading markers (# through ######) and optional closing hashes.
            line = replacing(#"^\s{0,3}#{1,6}[ \t]+"#, in: line, with: "")
            line = replacing(#"[ \t]+#+\s*$"#, in: line, with: "")

            // Strip unordered list bullet prefixes.
            line = replacing(#"^\s*[-*+][ \t]+"#, in: line, with: "")

            // Strip images and links to their readable label text.
            line = replacing(#"!\[([^\]]*)\]\([^)]+\)"#, in: line, with: "$1")
            line = replacing(#"\[([^\]]+)\]\([^)]+\)"#, in: line, with: "$1")

            // Strip inline code backticks while preserving code text.
            line = replacing(#"`([^`]*)`"#, in: line, with: "$1")

            // Strip emphasis and strikethrough markers (leaving snake_case intact).
            line = replacing(#"\*\*([^\n]+?)\*\*"#, in: line, with: "$1")
            line = replacing(#"__([^\n]+?)__"#, in: line, with: "$1")
            line = replacing(#"~~([^\n]+?)~~"#, in: line, with: "$1")
            line = replacing(#"(?<!\*)\*(?!\s)([^\n*]+?)(?<!\s)\*(?!\*)"#, in: line, with: "$1")
            line = replacing(#"(?<![A-Za-z0-9_])_(?!\s)([^\n_]+?)(?<!\s)_(?![A-Za-z0-9_])"#, in: line, with: "$1")
            line = replacing(#"(?<=\s|^)(\*\*|__|\*|_|~~)(?=(?:…|\.\.\.)\s*$|\S[^\n]*(?:…|\.\.\.)\s*$)"#, in: line, with: "")

            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }

        // Collapse newlines and runs of whitespace into a single crisp line.
        return cleanedLines
            .joined(separator: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }

    /// Returns a clean single-line plain-text preview truncated to `maxLength` characters.
    public static func preview(for text: String?, maxLength: Int = 120) -> String {
        guard let text else { return "" }
        let stripped = strip(text)
        guard maxLength > 1, stripped.count > maxLength else { return stripped }
        let head = String(stripped.prefix(maxLength - 1))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(head)…"
    }

    private static func replaceHTMLEmbedFences(_ source: String) -> String {
        let lower = source.lowercased()
        guard lower.contains("html-embed") || lower.contains("html-preview") || lower.contains("mermaid") else {
            return source
        }
        let lines = source.components(separatedBy: "\n")
        var output: [String] = []
        output.reserveCapacity(lines.count)
        var idx = 0

        while idx < lines.count {
            let line = lines[idx]
            if let open = parseFenceOpener(line) {
                if MarkdownRenderCache.isHTMLEmbedLanguage(open.language) {
                    output.append("[Interactive preview]")
                    idx += 1
                    while idx < lines.count {
                        if isFenceCloser(lines[idx], char: open.char, minCount: open.count) {
                            idx += 1
                            break
                        }
                        idx += 1
                    }
                    continue
                }
                if MarkdownRenderCache.isMermaidLanguage(open.language) {
                    output.append("[Diagram]")
                    idx += 1
                    while idx < lines.count {
                        if isFenceCloser(lines[idx], char: open.char, minCount: open.count) {
                            idx += 1
                            break
                        }
                        idx += 1
                    }
                    continue
                }
                // Preserve non-embed fenced blocks verbatim for downstream stripping.
                output.append(line)
                idx += 1
                while idx < lines.count {
                    output.append(lines[idx])
                    if isFenceCloser(lines[idx], char: open.char, minCount: open.count) {
                        idx += 1
                        break
                    }
                    idx += 1
                }
                continue
            }
            output.append(line)
            idx += 1
        }
        return output.joined(separator: "\n")
    }

    private static func parseFenceOpener(_ line: String) -> (char: Character, count: Int, language: String)? {
        var spaces = 0
        var i = line.startIndex
        while i < line.endIndex, line[i] == " " {
            spaces += 1
            if spaces > 3 { return nil }
            i = line.index(after: i)
        }
        guard i < line.endIndex, line[i] == "`" || line[i] == "~" else { return nil }
        let fenceChar = line[i]
        var count = 0
        while i < line.endIndex, line[i] == fenceChar {
            count += 1
            i = line.index(after: i)
        }
        guard count >= 3 else { return nil }
        let info = line[i...].trimmingCharacters(in: .whitespaces)
        if fenceChar == "`", info.contains("`") { return nil }
        return (char: fenceChar, count: count, language: info)
    }

    private static func isFenceCloser(_ line: String, char: Character, minCount: Int) -> Bool {
        var spaces = 0
        var i = line.startIndex
        while i < line.endIndex, line[i] == " " {
            spaces += 1
            if spaces > 3 { return false }
            i = line.index(after: i)
        }
        var count = 0
        while i < line.endIndex, line[i] == char {
            count += 1
            i = line.index(after: i)
        }
        guard count >= minCount else { return false }
        return line[i...].trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func stripDirectives(_ source: String) -> String {
        InlineDirectives.stripForPlainText(AskDirective.strip(from: source))
    }

    private static func matches(
        _ pattern: String,
        options: NSRegularExpression.Options = [],
        in text: String
    ) -> Bool {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else {
            return false
        }
        let range = NSRange(text.startIndex..., in: text)
        return regex.firstMatch(in: text, options: [], range: range) != nil
    }

    private static func replacing(
        _ pattern: String,
        options: NSRegularExpression.Options = [],
        in text: String,
        with template: String
    ) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else {
            return text
        }
        let range = NSRange(text.startIndex..., in: text)
        return regex.stringByReplacingMatches(in: text, options: [], range: range, withTemplate: template)
    }
}

// MARK: - Inline Entity Pill Resolution

public enum MarkdownEntityKind: String, CaseIterable, Sendable, Equatable {
    case thread
    case page
    case design
    case topic

    public static let urlScheme = "pitchfork-entity"

    public var idPrefix: String {
        switch self {
        case .thread: return "thr_"
        case .page: return "pg_"
        case .design: return "dsn_"
        case .topic: return "top_"
        }
    }

    public var fallbackDisplayName: String {
        switch self {
        case .thread: return "Thread"
        case .page: return "Page"
        case .design: return "Design"
        case .topic: return "Topic"
        }
    }

    public var pillGlyph: String {
        switch self {
        case .thread: return "↗ "
        case .page: return "◫ "
        case .design: return "▦ "
        case .topic: return "# "
        }
    }

    public static func from(entityId: String) -> MarkdownEntityKind? {
        if entityId.hasPrefix("thr_") { return .thread }
        if entityId.hasPrefix("pg_") { return .page }
        if entityId.hasPrefix("dsn_") { return .design }
        if entityId.hasPrefix("top_") { return .topic }
        return nil
    }

    public func url(for id: String) -> URL? {
        var components = URLComponents()
        components.scheme = Self.urlScheme
        components.host = rawValue
        components.path = "/\(id)"
        return components.url
    }

    /// Parses a `pitchfork-entity://<kind>/<id>` URL into its entity kind and ID.
    public static func parse(url: URL) -> (kind: MarkdownEntityKind, id: String)? {
        guard url.scheme?.lowercased() == urlScheme,
              let host = url.host?.lowercased(),
              let kind = MarkdownEntityKind(rawValue: host) else {
            return nil
        }
        let rawPath = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let decoded = rawPath.removingPercentEncoding ?? rawPath
        let trimmed = decoded.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("/") else { return nil }
        return (kind: kind, id: trimmed)
    }
}

/// Lightweight, Sendable snapshot of entity titles used to replace raw inline
/// Pitchfork IDs (`thr_`, `pg_`, `dsn_`, `top_`) with clickable Markdown pills.
public struct MarkdownEntityLookup: Sendable, Equatable {
    public static let empty = MarkdownEntityLookup()
    public static let maxTitleLength = 36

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

    public init(entityIndex: ToolEntityIndex) {
        self.threads = entityIndex.threads
        self.pages = entityIndex.pages
        self.designs = entityIndex.designs
        self.topics = entityIndex.topics
    }

    /// Regex matching Pitchfork ULID-style entity IDs (`thr_`, `pg_`, `dsn_`, `top_`).
    /// Requires 16–32 alphanumeric characters after the prefix and rejects identifiers embedded
    /// inside paths, URLs, or snake_case names.
    static let entityIDPattern = #"(?<![A-Za-z0-9_/:.-])((?:thr|pg|dsn|top)_[0-9A-Za-z]{16,32})(?![A-Za-z0-9_])"#
    private static let entityIDRegex = try? NSRegularExpression(pattern: entityIDPattern)

    private static let bareURLRegex = try? NSRegularExpression(
        pattern: #"(?:https?|mailto|pitchfork|pitchfork-entity)://\S+"#,
        options: [.caseInsensitive]
    )

    static func mayContainEntityID(_ text: String) -> Bool {
        text.contains("thr_")
            || text.contains("pg_")
            || text.contains("dsn_")
            || text.contains("top_")
    }

    public func resolvedTitle(kind: MarkdownEntityKind, id: String) -> String? {
        let raw: String?
        switch kind {
        case .thread: raw = threads[id]
        case .page: raw = pages[id]
        case .design: raw = designs[id]
        case .topic: raw = topics[id]
        }
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    public func pillLabel(kind: MarkdownEntityKind, id: String) -> (text: String, isResolved: Bool) {
        if let title = resolvedTitle(kind: kind, id: id) {
            let truncated = Self.truncateTitle(title, maxLength: Self.maxTitleLength)
            return ("\(kind.pillGlyph)\(truncated)", true)
        }
        return (Self.fallbackLabel(kind: kind, id: id), false)
    }

    public static func truncateTitle(_ title: String, maxLength: Int = maxTitleLength) -> String {
        title.pitchforkTruncated(to: maxLength, wordBoundary: false, collapseWhitespace: true)
    }

    public static func fallbackLabel(kind: MarkdownEntityKind, id: String) -> String {
        let body: String
        if id.hasPrefix(kind.idPrefix) {
            body = String(id.dropFirst(kind.idPrefix.count))
        } else {
            body = id
        }
        let shortId: String
        if body.count > 9 {
            shortId = "\(body.prefix(4))…\(body.suffix(4))"
        } else {
            shortId = body
        }
        return "\(kind.fallbackDisplayName) · \(shortId)"
    }

    /// Computes a deterministic, minimal cache-key fingerprint containing ONLY the
    /// entity IDs referenced inside `markdown` and their resolved titles.
    /// Returns `""` when `markdown` contains no entity IDs so unrelated store updates
    /// never invalidate cached Markdown blocks.
    func fingerprint(for markdown: String) -> String {
        let extra = InlineDirectives.extraFingerprint(in: markdown, entities: self)
        guard Self.mayContainEntityID(markdown),
              let regex = Self.entityIDRegex else {
            return extra
        }
        let nsRange = NSRange(markdown.startIndex..., in: markdown)
        var seen = Set<String>()
        var ids: [String] = []
        regex.enumerateMatches(in: markdown, options: [], range: nsRange) { match, _, _ in
            guard let match,
                  match.numberOfRanges >= 2,
                  let range = Range(match.range(at: 1), in: markdown) else { return }
            let id = String(markdown[range])
            if seen.insert(id).inserted {
                ids.append(id)
            }
        }
        guard !ids.isEmpty else { return extra }
        ids.sort()
        let entityPart = ids.map { id in
            guard let kind = MarkdownEntityKind.from(entityId: id),
                  let title = resolvedTitle(kind: kind, id: id) else {
                return "\(id)="
            }
            return "\(id)=\(title)"
        }.joined(separator: "\u{1F}")
        return extra.isEmpty ? entityPart : "\(entityPart)\u{1E}\(extra)"
    }

    /// Returns the entity kind and ID when the trimmed text is an exact Pitchfork entity ID.
    static func exactEntityID(in text: String) -> (kind: MarkdownEntityKind, id: String)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let regex = entityIDRegex else {
            return nil
        }
        let nsRange = NSRange(trimmed.startIndex..., in: trimmed)
        guard let match = regex.firstMatch(in: trimmed, options: [], range: nsRange),
              match.range.location == 0,
              match.range.length == nsRange.length,
              let idRange = Range(match.range(at: 1), in: trimmed) else {
            return nil
        }
        let id = String(trimmed[idRange])
        guard let kind = MarkdownEntityKind.from(entityId: id) else { return nil }
        return (kind: kind, id: id)
    }

    static func bareURLRanges(in text: String) -> [Range<String.Index>] {
        guard let regex = bareURLRegex else { return [] }
        let nsRange = NSRange(text.startIndex..., in: text)
        return regex.matches(in: text, options: [], range: nsRange).compactMap { match in
            Range(match.range, in: text)
        }
    }

    static func matches(in text: String) -> [(range: Range<String.Index>, kind: MarkdownEntityKind, id: String)] {
        guard mayContainEntityID(text),
              let regex = entityIDRegex else {
            return []
        }
        let excludedURLRanges = bareURLRanges(in: text)
        let nsRange = NSRange(text.startIndex..., in: text)
        var results: [(range: Range<String.Index>, kind: MarkdownEntityKind, id: String)] = []
        regex.enumerateMatches(in: text, options: [], range: nsRange) { match, _, _ in
            guard let match,
                  match.numberOfRanges >= 2,
                  let range = Range(match.range(at: 1), in: text) else { return }
            if excludedURLRanges.contains(where: { $0.overlaps(range) }) {
                return
            }
            let id = String(text[range])
            guard let kind = MarkdownEntityKind.from(entityId: id) else { return }
            results.append((range: range, kind: kind, id: id))
        }
        return results
    }
}

// MARK: - Block-Level Markdown Model

/// Column alignment parsed from a GFM table delimiter row.
public enum MarkdownTableAlignment: String, Equatable, Sendable {
    case left
    case center
    case right

    public var textAlignment: TextAlignment {
        switch self {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }

    public var frameAlignment: Alignment {
        switch self {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }

    public var horizontalAlignment: HorizontalAlignment {
        switch self {
        case .left: return .leading
        case .center: return .center
        case .right: return .trailing
        }
    }
}

/// Semantic status tone conservatively assigned to pure/leading status table cells.
public enum MarkdownTableStatusTone: String, Equatable, Sendable {
    case positive
    case warning
    case danger
}

/// GitHub-flavored callout block kind parsed from `> [!KIND]` blockquote markers.
public enum MarkdownCalloutKind: String, CaseIterable, Equatable, Sendable {
    case note
    case tip
    case important
    case warning
    case caution
    case action

    public var title: String {
        switch self {
        case .note: return "Note"
        case .tip: return "Tip"
        case .important: return "Important"
        case .warning: return "Warning"
        case .caution: return "Caution"
        case .action: return "ACTION"
        }
    }

    public var symbolName: String {
        switch self {
        case .note: return "info.circle.fill"
        case .tip: return "lightbulb.fill"
        case .important: return "exclamationmark.bubble.fill"
        case .warning: return "exclamationmark.triangle.fill"
        case .caution: return "octagon.fill"
        case .action: return "arrow.right.circle.fill"
        }
    }
}

/// Semantic line classification for fenced `diff` / `patch` code blocks.
public enum MarkdownDiffLineKind: String, Equatable, Sendable {
    case addition
    case deletion
    case hunk
    case fileHeader
    case context

    public static func classify(_ line: String) -> MarkdownDiffLineKind {
        if line.hasPrefix("+++") || line.hasPrefix("---") {
            return .fileHeader
        }
        if line.hasPrefix("@@") {
            return .hunk
        }
        if line.hasPrefix("+") {
            return .addition
        }
        if line.hasPrefix("-") {
            return .deletion
        }
        return .context
    }
}

/// Pre-classified line inside a fenced `diff` / `patch` code block.
public struct MarkdownDiffLine: Identifiable, Equatable, Sendable {
    public let id: Int
    public let text: String
    public let kind: MarkdownDiffLineKind

    public init(id: Int, text: String, kind: MarkdownDiffLineKind) {
        self.id = id
        self.text = text
        self.kind = kind
    }

    public static func parseAll(_ text: String) -> [MarkdownDiffLine] {
        let rawLines = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
        return rawLines.enumerated().map { offset, slice in
            let line = String(slice)
            return MarkdownDiffLine(id: offset, text: line, kind: MarkdownDiffLineKind.classify(line))
        }
    }
}

/// Parsed standalone `::page{id="..." title="..." subtitle="..."}` inline page reference.
public struct MarkdownPageRef: Equatable, Sendable {
    public let id: String
    public let title: String?
    public let subtitle: String?

    public init(id: String, title: String? = nil, subtitle: String? = nil) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
    }

    /// Parses a standalone trimmed `::page{...}` line (code-fence and inline-backtick immune,
    /// escaped-quote safe). Returns `nil` when malformed, incomplete, or missing a non-empty `id`.
    public static func parseLine(_ trimmedLine: String) -> MarkdownPageRef? {
        let prefix = "::page{"
        guard trimmedLine.hasPrefix(prefix), trimmedLine.hasSuffix("}") else {
            return nil
        }

        let bodyStart = trimmedLine.index(trimmedLine.startIndex, offsetBy: prefix.count)
        let bodyEnd = trimmedLine.index(before: trimmedLine.endIndex)
        guard bodyStart <= bodyEnd else { return nil }

        let inner = trimmedLine[bodyStart..<bodyEnd]
        guard let attributes = NextDirective.parseAttributes(inner) else {
            return nil
        }

        guard let rawId = attributes["id"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawId.isEmpty else {
            return nil
        }
        let cleanedTitle = attributes["title"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedSubtitle = attributes["subtitle"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        return MarkdownPageRef(
            id: rawId,
            title: (cleanedTitle?.isEmpty == false) ? cleanedTitle : nil,
            subtitle: (cleanedSubtitle?.isEmpty == false) ? cleanedSubtitle : nil
        )
    }
}

/// Parsed standalone `::design{id="dsn_..." screen="..." title="..." subtitle="..." height="..."}`
/// inline live Design embed directive.
public struct DesignDirective: Equatable, Sendable {
    public static let minHeight: CGFloat = 160
    public static let maxHeight: CGFloat = 640
    public static let defaultFoldedHeight: CGFloat = 280
    public static let defaultWideHeight: CGFloat = 340

    public let id: String
    public let screen: String?
    public let title: String?
    public let subtitle: String?
    public let height: CGFloat?

    public init(
        id: String,
        screen: String? = nil,
        title: String? = nil,
        subtitle: String? = nil,
        height: CGFloat? = nil
    ) {
        self.id = id
        self.screen = screen
        self.title = title
        self.subtitle = subtitle
        self.height = height.map(Self.clampHeight)
    }

    public static func clampHeight(_ raw: CGFloat) -> CGFloat {
        min(maxHeight, max(minHeight, raw))
    }

    public func resolvedHeight(isCompact: Bool) -> CGFloat {
        height ?? (isCompact ? Self.defaultFoldedHeight : Self.defaultWideHeight)
    }

    /// Parses a standalone trimmed `::design{...}` line (quote-aware, escaped-quote safe,
    /// code-fence and inline-backtick immune). Returns `nil` when malformed or missing `id`.
    public static func parseLine(_ trimmedLine: String) -> DesignDirective? {
        let prefix = "::design{"
        guard trimmedLine.hasPrefix(prefix), trimmedLine.hasSuffix("}") else {
            return nil
        }

        let bodyStart = trimmedLine.index(trimmedLine.startIndex, offsetBy: prefix.count)
        let bodyEnd = trimmedLine.index(before: trimmedLine.endIndex)
        guard bodyStart <= bodyEnd else { return nil }

        let inner = trimmedLine[bodyStart..<bodyEnd]
        guard let attributes = NextDirective.parseAttributes(inner) else {
            return nil
        }

        guard let rawId = attributes["id"]?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawId.isEmpty else {
            return nil
        }

        let cleanedScreen = attributes["screen"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedTitle = attributes["title"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedSubtitle = attributes["subtitle"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        var parsedHeight: CGFloat?
        if let rawHeight = attributes["height"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !rawHeight.isEmpty {
            let numericText: String
            if rawHeight.hasSuffix("px") || rawHeight.hasSuffix("pt") {
                numericText = String(rawHeight.dropLast(2)).trimmingCharacters(in: .whitespaces)
            } else {
                numericText = rawHeight
            }
            if let value = Double(numericText), value.isFinite, value > 0 {
                parsedHeight = Self.clampHeight(CGFloat(value))
            }
        }

        return DesignDirective(
            id: rawId,
            screen: (cleanedScreen?.isEmpty == false) ? cleanedScreen : nil,
            title: (cleanedTitle?.isEmpty == false) ? cleanedTitle : nil,
            subtitle: (cleanedSubtitle?.isEmpty == false) ? cleanedSubtitle : nil,
            height: parsedHeight
        )
    }
}

/// Single pre-parsed cell in a GFM table.
public struct MarkdownTableCell: Equatable, Sendable {
    public let raw: String
    public let attributed: AttributedString?
    public let statusTone: MarkdownTableStatusTone?

    public init(
        raw: String,
        attributed: AttributedString?,
        statusTone: MarkdownTableStatusTone? = nil
    ) {
        self.raw = raw
        self.attributed = attributed
        self.statusTone = statusTone
    }
}

/// Pre-parsed GFM table with header row, column alignments, and normalized body rows.
public struct MarkdownTable: Equatable, Sendable {
    public let headers: [MarkdownTableCell]
    public let alignments: [MarkdownTableAlignment]
    public let rows: [[MarkdownTableCell]]

    public init(
        headers: [MarkdownTableCell],
        alignments: [MarkdownTableAlignment],
        rows: [[MarkdownTableCell]]
    ) {
        self.headers = headers
        self.alignments = alignments
        self.rows = rows
    }

    public func alignment(at column: Int) -> MarkdownTableAlignment {
        guard alignments.indices.contains(column) else { return .left }
        return alignments[column]
    }
}

/// Pre-parsed ordered or unordered list item.
public struct MarkdownListItem: Identifiable, Equatable, Sendable {
    public let id: Int
    public let marker: String
    public let isOrdered: Bool
    public let indentLevel: Int
    public let text: String
    public let attributed: AttributedString?

    public init(
        id: Int,
        marker: String,
        isOrdered: Bool,
        indentLevel: Int,
        text: String,
        attributed: AttributedString?
    ) {
        self.id = id
        self.marker = marker
        self.isOrdered = isOrdered
        self.indentLevel = indentLevel
        self.text = text
        self.attributed = attributed
    }
}

/// Unified block kinds emitted by `MarkdownRenderCache.blocks(for:)`.
public enum MarkdownBlockKind: Equatable, Sendable {
    case paragraph(text: String, attributed: AttributedString?)
    case heading(level: Int, text: String, attributed: AttributedString?)
    case code(language: String, text: String, highlighted: AttributedString?)
    case table(MarkdownTable)
    case blockquote(text: String, attributed: AttributedString?)
    case callout(kind: MarkdownCalloutKind, text: String, attributed: AttributedString?)
    case details(summary: String, body: String)
    case pageRef(id: String, title: String?, subtitle: String?)
    case designEmbed(DesignDirective)
    case visualEmbed(VisualDirective)
    case audioEmbed(AudioDirective)
    case htmlEmbed(String)
    case htmlEmbedPending
    case mermaid(String)
    case list(items: [MarkdownListItem])
    case horizontalRule
}

/// A single pre-parsed block produced from a Markdown string.
public struct MarkdownBlock: Identifiable, Equatable, Sendable {
    public let id: Int
    public let kind: MarkdownBlockKind

    public var isCode: Bool {
        if case .code = kind { return true }
        return false
    }

    public var language: String {
        if case .code(let language, _, _) = kind { return language }
        return ""
    }

    public var text: String {
        switch kind {
        case .paragraph(let text, _): return text
        case .heading(_, let text, _): return text
        case .code(_, let text, _): return text
        case .table(let table):
            let header = table.headers.map(\.raw).joined(separator: " | ")
            let body = table.rows.map { $0.map(\.raw).joined(separator: " | ") }.joined(separator: "\n")
            return body.isEmpty ? header : "\(header)\n\(body)"
        case .blockquote(let text, _): return text
        case .callout(_, let text, _): return text
        case .details(let summary, let body):
            if summary.isEmpty { return body }
            if body.isEmpty { return summary }
            return "\(summary)\n\(body)"
        case .pageRef(let id, let title, _):
            return title ?? id
        case .designEmbed(let directive):
            return directive.title ?? directive.id
        case .visualEmbed(let directive):
            if let caption = directive.caption, !caption.isEmpty {
                return "\(directive.displayText)\n\(caption)"
            }
            return directive.displayText
        case .audioEmbed(let directive):
            var parts = [directive.displayText]
            if let caption = directive.caption, !caption.isEmpty { parts.append(caption) }
            if let transcript = directive.transcript, !transcript.isEmpty { parts.append(transcript) }
            return parts.joined(separator: "\n")
        case .htmlEmbed(let html):
            return html
        case .htmlEmbedPending:
            return "Building interactive preview…"
        case .mermaid(let source):
            return source
        case .list(let items): return items.map { "\($0.marker) \($0.text)" }.joined(separator: "\n")
        case .horizontalRule: return "---"
        }
    }

    public var attributed: AttributedString? {
        switch kind {
        case .paragraph(_, let attributed),
             .heading(_, _, let attributed),
             .blockquote(_, let attributed),
             .callout(_, _, let attributed):
            return attributed
        case .code, .table, .details, .pageRef, .designEmbed, .visualEmbed, .audioEmbed, .htmlEmbed, .htmlEmbedPending, .mermaid, .list, .horizontalRule:
            return nil
        }
    }

    public init(id: Int, kind: MarkdownBlockKind) {
        self.id = id
        self.kind = kind
    }

    public init(id: Int, isCode: Bool, language: String, text: String, attributed: AttributedString?) {
        self.id = id
        if isCode {
            self.kind = .code(language: language, text: text, highlighted: nil)
        } else {
            self.kind = .paragraph(text: text, attributed: attributed)
        }
    }
}

/// Pre-parsed chunk for document-level Markdown callers that consume headings, text, and tables.
public enum MarkdownTableChunk: Identifiable, Sendable {
    case text(Int, String)
    case heading(Int, String)
    case table(Int, [String], [[String]])

    public var id: Int {
        switch self {
        case .text(let id, _), .heading(let id, _), .table(let id, _, _): return id
        }
    }
}

private final class CachedMarkdownEntry: NSObject {
    let blocks: [MarkdownBlock]

    init(blocks: [MarkdownBlock]) {
        self.blocks = blocks
    }
}

private final class CachedTableChunksEntry: NSObject {
    let chunks: [MarkdownTableChunk]

    init(chunks: [MarkdownTableChunk]) {
        self.chunks = chunks
    }
}

private final class CachedAttributedEntry: NSObject {
    let value: AttributedString

    init(value: AttributedString) {
        self.value = value
    }
}

private final class CachedNextDocumentEntry: NSObject {
    let document: NextDirective.ParsedDocument

    init(document: NextDirective.ParsedDocument) {
        self.document = document
    }
}

private final class CachedDiffLinesEntry: NSObject {
    let lines: [MarkdownDiffLine]

    init(lines: [MarkdownDiffLine]) {
        self.lines = lines
    }
}

// MARK: - Cached Markdown Parser

/// `@MainActor` `NSCache`-backed cache for parsed Markdown blocks and `AttributedString` values.
///
/// Static transcript messages, threads, pages, and wiki docs parse once instead of re-running
/// block scanning or `cmark` on every scroll or view redraw.
@MainActor
public final class MarkdownRenderCache {
    public static let shared = MarkdownRenderCache()

    private let blockCache = NSCache<NSString, CachedMarkdownEntry>()
    private let tableChunkCache = NSCache<NSString, CachedTableChunksEntry>()
    private let inlineCache = NSCache<NSString, CachedAttributedEntry>()
    private let nextDocumentCache = NSCache<NSString, CachedNextDocumentEntry>()
    private let diffLinesCache = NSCache<NSString, CachedDiffLinesEntry>()

    /// Number of times Markdown source strings were actually parsed (used by tests to verify cache hits).
    public private(set) var parseCount: Int = 0
    /// Number of cache hits served without re-parsing.
    public private(set) var hitCount: Int = 0

    public init(countLimit: Int = 400) {
        blockCache.countLimit = max(1, countLimit)
        tableChunkCache.countLimit = max(1, countLimit / 2)
        inlineCache.countLimit = max(1, countLimit * 4)
        nextDocumentCache.countLimit = max(1, countLimit)
        diffLinesCache.countLimit = max(1, countLimit / 2)
    }

    /// Returns cached pre-classified lines for a fenced `diff` / `patch` code block.
    public func diffLines(for text: String) -> [MarkdownDiffLine] {
        let key = text as NSString
        if let cached = diffLinesCache.object(forKey: key) {
            hitCount += 1
            return cached.lines
        }
        parseCount += 1
        let parsed = MarkdownDiffLine.parseAll(text)
        diffLinesCache.setObject(CachedDiffLinesEntry(lines: parsed), forKey: key)
        return parsed
    }

    /// Returns `true` when the fenced code block language requests diff/patch highlighting.
    nonisolated public static func isDiffLanguage(_ language: String) -> Bool {
        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lang == "diff" || lang == "patch"
    }

    /// Returns `true` when the fenced code block language requests an inline HTML embed.
    nonisolated public static func isHTMLEmbedLanguage(_ language: String) -> Bool {
        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lang == "html-embed" || lang == "html-preview"
    }

    /// Returns `true` when the fenced code block language requests an offline Mermaid diagram.
    nonisolated public static func isMermaidLanguage(_ language: String) -> Bool {
        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lang == "mermaid"
    }

    /// Classifies a single line inside a `diff` / `patch` code fence.
    nonisolated public static func classifyDiffLine(_ line: String) -> MarkdownDiffLineKind {
        MarkdownDiffLineKind.classify(line)
    }

    /// Returns cached `::next{...}` extraction (clean Markdown + parsed `NextDirective`).
    public func parsedNextDocument(for markdown: String) -> NextDirective.ParsedDocument {
        guard markdown.contains("::next") else {
            return NextDirective.ParsedDocument(cleanMarkdown: markdown, nextDirective: nil)
        }
        let key = markdown as NSString
        if let cached = nextDocumentCache.object(forKey: key) {
            hitCount += 1
            return cached.document
        }
        parseCount += 1
        let parsed = NextDirective.extract(from: markdown)
        nextDocumentCache.setObject(CachedNextDocumentEntry(document: parsed), forKey: key)
        return parsed
    }

    /// Returns the cached `NextDirective` attached to a Markdown message, if any.
    public func nextDirective(for markdown: String) -> NextDirective? {
        parsedNextDocument(for: markdown).nextDirective
    }

    /// Returns cached parsed blocks and pre-built inline `AttributedString`s for a Markdown string.
    public func blocks(
        for markdown: String,
        fontSize: CGFloat = 15,
        paletteSignature: String = "default",
        entities: MarkdownEntityLookup = .empty
    ) -> [MarkdownBlock] {
        let entityFingerprint = entities.fingerprint(for: markdown)
        let key = Self.cacheKey(
            markdown: markdown,
            fontSize: fontSize,
            paletteSignature: paletteSignature,
            entityFingerprint: entityFingerprint
        )
        if let cached = blockCache.object(forKey: key) {
            hitCount += 1
            return cached.blocks
        }
        parseCount += 1
        let parsed = Self.parseBlocks(
            markdown,
            fontSize: fontSize,
            paletteSignature: paletteSignature,
            entities: entities
        )
        blockCache.setObject(CachedMarkdownEntry(blocks: parsed), forKey: key)
        return parsed
    }

    /// Returns a cached inline-formatted `AttributedString` for a Markdown fragment (e.g., table cell or heading).
    public func attributedInline(
        for text: String,
        fontSize: CGFloat = 15,
        paletteSignature: String = "default",
        entities: MarkdownEntityLookup = .empty
    ) -> AttributedString {
        let entityFingerprint = entities.fingerprint(for: text)
        let key = Self.cacheKey(
            markdown: text,
            fontSize: fontSize,
            paletteSignature: paletteSignature,
            entityFingerprint: entityFingerprint
        )
        if let cached = inlineCache.object(forKey: key) {
            hitCount += 1
            return cached.value
        }
        parseCount += 1
        let parsed = Self.parseInlineMarkdown(
            text,
            fontSize: fontSize,
            paletteSignature: paletteSignature,
            entities: entities
        ) ?? AttributedString(text)
        inlineCache.setObject(CachedAttributedEntry(value: parsed), forKey: key)
        return parsed
    }

    /// Returns cached document chunks (headings, text blocks, and pipe tables).
    public func tableChunks(for markdown: String) -> [MarkdownTableChunk] {
        let key = markdown as NSString
        if let cached = tableChunkCache.object(forKey: key) {
            hitCount += 1
            return cached.chunks
        }
        parseCount += 1
        let parsed = Self.parseTableChunks(markdown)
        tableChunkCache.setObject(CachedTableChunksEntry(chunks: parsed), forKey: key)
        return parsed
    }

    /// Clears all cached Markdown entries and resets counters.
    public func removeAll() {
        blockCache.removeAllObjects()
        tableChunkCache.removeAllObjects()
        inlineCache.removeAllObjects()
        nextDocumentCache.removeAllObjects()
        diffLinesCache.removeAllObjects()
        parseCount = 0
        hitCount = 0
    }

    private static func cacheKey(
        markdown: String,
        fontSize: CGFloat,
        paletteSignature: String,
        entityFingerprint: String = ""
    ) -> NSString {
        let roundedFont = Int((fontSize * 10).rounded())
        return "\(roundedFont)|\(paletteSignature)|\(entityFingerprint)|\(markdown)" as NSString
    }

    private static func resolvedPalette(for signature: String) -> PitchforkPalette {
        signature == "light" ? .light : .dark
    }

    private static func parseInlineMarkdown(
        _ text: String,
        fontSize: CGFloat = 15,
        paletteSignature: String = "default",
        entities: MarkdownEntityLookup = .empty
    ) -> AttributedString? {
        guard !text.isEmpty else { return AttributedString("") }
        let extracted = InlineDirectives.extract(from: text)
        guard var attr = try? AttributedString(
            markdown: extracted.rewrittenText,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) else {
            return nil
        }
        applyInlineSemanticStyling(&attr, fontSize: fontSize, paletteSignature: paletteSignature)
        let palette = resolvedPalette(for: paletteSignature)
        if extracted.hasDirectives {
            InlineDirectives.replaceTokens(
                in: &attr,
                extracted: extracted,
                entities: entities,
                fontSize: fontSize,
                palette: palette
            )
        }
        if MarkdownEntityLookup.mayContainEntityID(extracted.rewrittenText) {
            applyInlineEntityPills(&attr, entities: entities, fontSize: fontSize, palette: palette)
        }
        return attr
    }

    /// Replaces raw inline Pitchfork entity IDs (`thr_`, `pg_`, `dsn_`, `top_`) in prose and
    /// standalone backticked code spans with clickable `pitchfork-entity://` pills.
    /// Leaves existing Markdown links, bare URLs, and multi-token code spans untouched.
    static func applyInlineEntityPills(
        _ attr: inout AttributedString,
        entities: MarkdownEntityLookup,
        fontSize: CGFloat,
        palette: PitchforkPalette
    ) {
        let pillFontSize = max(11, fontSize - 1)
        let pillFont: Font = .system(size: pillFontSize, weight: .medium)
        let runs = Array(attr.runs)
        var rebuilt = AttributedString()
        var didChange = false

        for run in runs {
            if run.link != nil {
                rebuilt.append(AttributedString(attr[run.range]))
                continue
            }

            let runSlice = attr[run.range]
            let text = String(runSlice.characters)
            let isInlineCode = run.inlinePresentationIntent?.contains(.code) == true

            if isInlineCode {
                if let exact = MarkdownEntityLookup.exactEntityID(in: text),
                   let url = exact.kind.url(for: exact.id) {
                    rebuilt.append(makeEntityPill(
                        kind: exact.kind,
                        id: exact.id,
                        url: url,
                        entities: entities,
                        font: pillFont,
                        palette: palette
                    ))
                    didChange = true
                } else {
                    rebuilt.append(AttributedString(runSlice))
                }
                continue
            }

            let matches = MarkdownEntityLookup.matches(in: text)
            guard !matches.isEmpty else {
                rebuilt.append(AttributedString(runSlice))
                continue
            }

            didChange = true
            let baseAttributes = run.attributes
            var cursor = text.startIndex
            for match in matches {
                if cursor < match.range.lowerBound {
                    let prefix = String(text[cursor..<match.range.lowerBound])
                    rebuilt.append(AttributedString(prefix, attributes: baseAttributes))
                }
                if let url = match.kind.url(for: match.id) {
                    rebuilt.append(makeEntityPill(
                        kind: match.kind,
                        id: match.id,
                        url: url,
                        entities: entities,
                        font: pillFont,
                        palette: palette
                    ))
                } else {
                    let raw = String(text[match.range])
                    rebuilt.append(AttributedString(raw, attributes: baseAttributes))
                }
                cursor = match.range.upperBound
            }
            if cursor < text.endIndex {
                let suffix = String(text[cursor..<text.endIndex])
                rebuilt.append(AttributedString(suffix, attributes: baseAttributes))
            }
        }

        if didChange {
            attr = rebuilt
        }
    }

    private static func makeEntityPill(
        kind: MarkdownEntityKind,
        id: String,
        url: URL,
        entities: MarkdownEntityLookup,
        font: Font,
        palette: PitchforkPalette
    ) -> AttributedString {
        let label = entities.pillLabel(kind: kind, id: id)
        return InlineDirectives.makePill(label: label.text, url: url, font: font, palette: palette)
    }

    /// Applies restrained, theme-aware semantic styling to inline links and inline code runs.
    static func applyInlineSemanticStyling(
        _ attr: inout AttributedString,
        fontSize: CGFloat,
        paletteSignature: String
    ) {
        let palette = resolvedPalette(for: paletteSignature)
        let codeSize = max(11, fontSize - 2)
        var linkRanges: [Range<AttributedString.Index>] = []
        var codeRanges: [Range<AttributedString.Index>] = []

        for run in attr.runs {
            if run.link != nil {
                linkRanges.append(run.range)
            }
            if let intent = run.inlinePresentationIntent, intent.contains(.code) {
                codeRanges.append(run.range)
            }
        }

        for range in linkRanges {
            attr[range].foregroundColor = palette.link
            attr[range].underlineStyle = .single
        }
        for range in codeRanges {
            attr[range].backgroundColor = palette.codeBg
            attr[range].font = .system(size: codeSize, design: .monospaced)
            if attr[range].link == nil {
                attr[range].foregroundColor = palette.codeInk
            }
        }
    }

    private static func normalizeLineEndings(_ markdown: String) -> [String] {
        markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
    }

    private static func parseBlocks(
        _ markdown: String,
        fontSize: CGFloat = 15,
        paletteSignature: String = "default",
        entities: MarkdownEntityLookup = .empty
    ) -> [MarkdownBlock] {
        let lines = normalizeLineEndings(markdown)
        let palette = resolvedPalette(for: paletteSignature)
        var result: [MarkdownBlock] = []
        var paragraphBuffer: [String] = []
        var idx = 0
        var nextId = 0

        func flushParagraph() {
            guard !paragraphBuffer.isEmpty else { return }
            let joined = paragraphBuffer.joined(separator: "\n")
            paragraphBuffer.removeAll(keepingCapacity: true)
            result.append(
                MarkdownBlock(
                    id: nextId,
                    kind: .paragraph(
                        text: joined,
                        attributed: parseInlineMarkdown(
                            joined,
                            fontSize: fontSize,
                            paletteSignature: paletteSignature,
                            entities: entities
                        )
                    )
                )
            )
            nextId += 1
        }

        while idx < lines.count {
            let line = lines[idx]

            // 1. Blank line closes paragraph accumulation.
            if line.trimmingCharacters(in: .whitespaces).isEmpty {
                flushParagraph()
                idx += 1
                continue
            }

            // 2. Fenced code block (``` or ~~~).
            if let fence = parseCodeFenceOpen(line) {
                flushParagraph()
                idx += 1
                var codeLines: [String] = []
                var closed = false
                while idx < lines.count {
                    if isCodeFenceClose(lines[idx], char: fence.char, minCount: fence.count) {
                        closed = true
                        idx += 1
                        break
                    }
                    codeLines.append(lines[idx])
                    idx += 1
                }
                let codeText = codeLines.joined(separator: "\n")
                if Self.isHTMLEmbedLanguage(fence.language) {
                    result.append(
                        MarkdownBlock(
                            id: nextId,
                            kind: closed ? .htmlEmbed(codeText) : .htmlEmbedPending
                        )
                    )
                } else if Self.isMermaidLanguage(fence.language) {
                    result.append(
                        MarkdownBlock(
                            id: nextId,
                            kind: closed
                                ? .mermaid(codeText)
                                : .code(language: fence.language, text: codeText, highlighted: nil)
                        )
                    )
                } else {
                    let highlighted = Self.highlightCode(codeText, language: fence.language, palette: palette)
                    result.append(
                        MarkdownBlock(
                            id: nextId,
                            kind: .code(language: fence.language, text: codeText, highlighted: highlighted)
                        )
                    )
                }
                nextId += 1
                continue
            }

            // 3. Collapsible HTML disclosure (<details><summary>...</summary>...</details>).
            if let details = parseDetailsBlock(lines: lines, startIndex: &idx) {
                flushParagraph()
                result.append(
                    MarkdownBlock(
                        id: nextId,
                        kind: .details(summary: details.summary, body: details.body)
                    )
                )
                nextId += 1
                continue
            }

            // 4. Standalone inline page reference card (::page{id="..." title="..." subtitle="..."}).
            let trimmedLine = line.trimmingCharacters(in: .whitespaces)
            if let pageRef = MarkdownPageRef.parseLine(trimmedLine) {
                flushParagraph()
                result.append(
                    MarkdownBlock(
                        id: nextId,
                        kind: .pageRef(id: pageRef.id, title: pageRef.title, subtitle: pageRef.subtitle)
                    )
                )
                nextId += 1
                idx += 1
                continue
            }

            // 4b. Standalone inline live Design embed (::design{id="dsn_..." screen="..." title="..." subtitle="..." height="..."}).
            if let designDirective = DesignDirective.parseLine(trimmedLine) {
                flushParagraph()
                result.append(
                    MarkdownBlock(
                        id: nextId,
                        kind: .designEmbed(designDirective)
                    )
                )
                nextId += 1
                idx += 1
                continue
            }

            // 4c. Standalone visual proof directive (::visual{...}): render native visual proof card.
            if let visualDirective = VisualDirective.parseLine(trimmedLine) {
                flushParagraph()
                result.append(
                    MarkdownBlock(
                        id: nextId,
                        kind: .visualEmbed(visualDirective)
                    )
                )
                nextId += 1
                idx += 1
                continue
            }

            // 4d. Standalone audio directive (::audio{...}): render native inline audio player card.
            if let audioDirective = AudioDirective.parseLine(trimmedLine) {
                flushParagraph()
                result.append(
                    MarkdownBlock(
                        id: nextId,
                        kind: .audioEmbed(audioDirective)
                    )
                )
                nextId += 1
                idx += 1
                continue
            }

            // 5. GFM table (header line + valid delimiter row).
            if idx + 1 < lines.count,
               let table = parseTable(
                lines: lines,
                startIndex: &idx,
                fontSize: fontSize,
                paletteSignature: paletteSignature,
                entities: entities
               ) {
                flushParagraph()
                result.append(MarkdownBlock(id: nextId, kind: .table(table)))
                nextId += 1
                continue
            }

            // 4. ATX heading (# through ######).
            if let heading = parseATXHeading(line) {
                flushParagraph()
                let headingSize = Self.headingPointSize(for: heading.level, baseSize: fontSize)
                result.append(
                    MarkdownBlock(
                        id: nextId,
                        kind: .heading(
                            level: heading.level,
                            text: heading.text,
                            attributed: parseInlineMarkdown(
                                heading.text,
                                fontSize: headingSize,
                                paletteSignature: paletteSignature,
                                entities: entities
                            )
                        )
                    )
                )
                nextId += 1
                idx += 1
                continue
            }

            // 5. Horizontal rule (---, ***, ___).
            if isHorizontalRule(line) {
                flushParagraph()
                result.append(MarkdownBlock(id: nextId, kind: .horizontalRule))
                nextId += 1
                idx += 1
                continue
            }

            // 6. Blockquote (> ...) or GitHub callout (> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]).
            if let firstQuote = parseBlockquoteLine(line) {
                flushParagraph()
                var quoteLines: [String] = [firstQuote]
                idx += 1
                while idx < lines.count, let nextQuote = parseBlockquoteLine(lines[idx]) {
                    quoteLines.append(nextQuote)
                    idx += 1
                }
                if let callout = parseCalloutMarker(quoteLines[0]) {
                    var bodyLines: [String] = []
                    if !callout.remainder.isEmpty {
                        bodyLines.append(callout.remainder)
                    }
                    if quoteLines.count > 1 {
                        bodyLines.append(contentsOf: quoteLines.dropFirst())
                    }
                    let body = bodyLines.joined(separator: "\n")
                    result.append(
                        MarkdownBlock(
                            id: nextId,
                            kind: .callout(
                                kind: callout.kind,
                                text: body,
                                attributed: body.isEmpty
                                    ? nil
                                    : parseInlineMarkdown(
                                        body,
                                        fontSize: fontSize,
                                        paletteSignature: paletteSignature,
                                        entities: entities
                                    )
                            )
                        )
                    )
                } else {
                    let joined = quoteLines.joined(separator: "\n")
                    result.append(
                        MarkdownBlock(
                            id: nextId,
                            kind: .blockquote(
                                text: joined,
                                attributed: parseInlineMarkdown(
                                    joined,
                                    fontSize: fontSize,
                                    paletteSignature: paletteSignature,
                                    entities: entities
                                )
                            )
                        )
                    )
                }
                nextId += 1
                continue
            }

            // 7. Ordered or unordered list block.
            if parseListItem(line) != nil {
                flushParagraph()
                var rawItems: [(marker: String, isOrdered: Bool, indentLevel: Int, text: String)] = []
                while idx < lines.count {
                    let current = lines[idx]
                    if current.trimmingCharacters(in: .whitespaces).isEmpty {
                        break
                    }
                    if let parsed = parseListItem(current) {
                        rawItems.append(parsed)
                        idx += 1
                    } else if !rawItems.isEmpty,
                              leadingSpaceCount(current) >= 2,
                              !isBlockOpener(current, lines: lines, index: idx) {
                        let continuation = current.trimmingCharacters(in: .whitespaces)
                        rawItems[rawItems.count - 1].text += "\n\(continuation)"
                        idx += 1
                    } else {
                        break
                    }
                }
                let items = rawItems.enumerated().map { offset, item in
                    MarkdownListItem(
                        id: offset,
                        marker: item.marker,
                        isOrdered: item.isOrdered,
                        indentLevel: item.indentLevel,
                        text: item.text,
                        attributed: parseInlineMarkdown(
                            item.text,
                            fontSize: fontSize,
                            paletteSignature: paletteSignature,
                            entities: entities
                        )
                    )
                }
                result.append(MarkdownBlock(id: nextId, kind: .list(items: items)))
                nextId += 1
                continue
            }

            // 8. Plain / inline paragraph line.
            paragraphBuffer.append(line)
            idx += 1
        }

        flushParagraph()
        return result
    }

    private static func headingPointSize(for level: Int, baseSize: CGFloat) -> CGFloat {
        switch level {
        case 1: return baseSize + 5
        case 2: return baseSize + 3
        case 3: return baseSize + 1
        default: return baseSize
        }
    }

    private static func parseTableChunks(_ markdown: String) -> [MarkdownTableChunk] {
        var out: [MarkdownTableChunk] = []
        let lines = normalizeLineEndings(markdown)
        var idx = 0
        var nextId = 0
        var textBuffer: [String] = []

        func flushText() {
            let joined = textBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                out.append(.text(nextId, joined))
                nextId += 1
            }
            textBuffer.removeAll(keepingCapacity: true)
        }

        while idx < lines.count {
            let line = lines[idx]
            if let heading = parseATXHeading(line) {
                flushText()
                out.append(.heading(nextId, heading.text))
                nextId += 1
                idx += 1
            } else if idx + 1 < lines.count,
                      let table = parseTable(lines: lines, startIndex: &idx) {
                flushText()
                out.append(.table(nextId, table.headers.map(\.raw), table.rows.map { $0.map(\.raw) }))
                nextId += 1
            } else {
                textBuffer.append(line)
                idx += 1
            }
        }
        flushText()
        return out
    }

    // MARK: - Block Openers

    private static func isBlockOpener(_ line: String, lines: [String], index: Int) -> Bool {
        if parseCodeFenceOpen(line) != nil { return true }
        if isDetailsOpenLine(line) { return true }
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if MarkdownPageRef.parseLine(trimmed) != nil { return true }
        if DesignDirective.parseLine(trimmed) != nil { return true }
        if parseATXHeading(line) != nil { return true }
        if isHorizontalRule(line) { return true }
        if parseBlockquoteLine(line) != nil { return true }
        if parseListItem(line) != nil { return true }
        if index + 1 < lines.count,
           containsUnescapedPipe(line),
           parseTableDelimiterRow(lines[index + 1]) != nil {
            return true
        }
        return false
    }

    // MARK: - Collapsible <details> Parser

    nonisolated private static func isDetailsOpenLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("<details") else { return false }
        let afterIdx = lower.index(lower.startIndex, offsetBy: 8)
        guard afterIdx < lower.endIndex else { return false }
        let next = lower[afterIdx]
        return next == ">" || next.isWhitespace
    }

    nonisolated private static func rangeOfTag(
        _ tag: String,
        in source: String,
        from start: String.Index
    ) -> Range<String.Index>? {
        source.range(of: tag, options: [.caseInsensitive], range: start..<source.endIndex)
    }

    nonisolated private static func extractDetailsOpenTagEnd(from line: String) -> String.Index? {
        guard let openRange = line.range(of: "<details", options: [.caseInsensitive]) else { return nil }
        guard let closeBracket = line[openRange.upperBound...].firstIndex(of: ">") else { return nil }
        return line.index(after: closeBracket)
    }

    private enum DetailsTagKind {
        case open
        case close
    }

    /// Returns index ranges in `line` that lie outside inline backtick code spans
    /// (handling single- and multi-backtick spans per CommonMark).
    nonisolated private static func rangesOutsideInlineCodeSpans(in line: String) -> [Range<String.Index>] {
        var ranges: [Range<String.Index>] = []
        var segmentStart = line.startIndex
        var i = line.startIndex

        while i < line.endIndex {
            let ch = line[i]
            if ch == "\\" {
                let next = line.index(after: i)
                if next < line.endIndex && line[next] == "`" {
                    i = line.index(after: next)
                    continue
                }
            }
            if ch == "`" {
                let runStart = i
                var tickCount = 0
                while i < line.endIndex && line[i] == "`" {
                    tickCount += 1
                    i = line.index(after: i)
                }
                var j = i
                var matchedEnd: String.Index?
                while j < line.endIndex {
                    if line[j] == "`" {
                        var closeCount = 0
                        while j < line.endIndex && line[j] == "`" {
                            closeCount += 1
                            j = line.index(after: j)
                        }
                        if closeCount == tickCount {
                            matchedEnd = j
                            break
                        }
                    } else {
                        j = line.index(after: j)
                    }
                }
                if let end = matchedEnd {
                    if segmentStart < runStart {
                        ranges.append(segmentStart..<runStart)
                    }
                    segmentStart = end
                    i = end
                }
                // Unmatched backtick run stays literal; `i` is already past the full run.
                continue
            }
            i = line.index(after: i)
        }

        if segmentStart < line.endIndex {
            ranges.append(segmentStart..<line.endIndex)
        }
        return ranges
    }

    nonisolated private static func detailsTagsOutsideCodeSpans(
        in line: String
    ) -> [(kind: DetailsTagKind, range: Range<String.Index>)] {
        var tags: [(kind: DetailsTagKind, range: Range<String.Index>)] = []
        for segment in rangesOutsideInlineCodeSpans(in: line) {
            var idx = segment.lowerBound
            while idx < segment.upperBound {
                let openHit = line.range(
                    of: "<details",
                    options: [.caseInsensitive],
                    range: idx..<segment.upperBound
                )
                let closeHit = line.range(
                    of: "</details>",
                    options: [.caseInsensitive],
                    range: idx..<segment.upperBound
                )

                switch (openHit, closeHit) {
                case (let o?, let c?) where o.lowerBound <= c.lowerBound:
                    let nextIdx = o.upperBound
                    let isValidTag = nextIdx < segment.upperBound
                        && (line[nextIdx] == ">" || line[nextIdx].isWhitespace)
                    if isValidTag, let gt = line[nextIdx..<segment.upperBound].firstIndex(of: ">") {
                        let end = line.index(after: gt)
                        tags.append((.open, o.lowerBound..<end))
                        idx = end
                    } else {
                        idx = nextIdx
                    }
                case (let o?, nil):
                    let nextIdx = o.upperBound
                    let isValidTag = nextIdx < segment.upperBound
                        && (line[nextIdx] == ">" || line[nextIdx].isWhitespace)
                    if isValidTag, let gt = line[nextIdx..<segment.upperBound].firstIndex(of: ">") {
                        let end = line.index(after: gt)
                        tags.append((.open, o.lowerBound..<end))
                        idx = end
                    } else {
                        idx = nextIdx
                    }
                case (_, let c?):
                    tags.append((.close, c))
                    idx = c.upperBound
                case (nil, nil):
                    idx = segment.upperBound
                }
            }
        }
        return tags
    }

    private static func countStandaloneDetailsTagDelta(_ line: String) -> Int {
        var delta = 0
        for tag in detailsTagsOutsideCodeSpans(in: line) {
            delta += (tag.kind == .open) ? 1 : -1
        }
        return delta
    }

    /// Parses a `<details><summary>...</summary>...</details>` block starting at `idx`.
    /// Tracks nested `<details>` tags and ignores tags inside fenced code blocks or inline code spans.
    /// Returns `nil` when no matching `</details>` closing tag exists so bare prose mentions stay paragraphs.
    nonisolated static func parseDetailsBlock(
        lines: [String],
        startIndex idx: inout Int
    ) -> (summary: String, body: String)? {
        let firstLine = lines[idx]
        guard isDetailsOpenLine(firstLine),
              let contentStart = extractDetailsOpenTagEnd(from: firstLine) else {
            return nil
        }

        let remainderOnFirstLine = String(firstLine[contentStart...])

        // Fast path: single-line `<details><summary>...</summary>...</details>`
        let firstLineTags = detailsTagsOutsideCodeSpans(in: remainderOnFirstLine)
        if let closeTag = firstLineTags.first(where: { $0.kind == .close }),
           !firstLineTags.contains(where: { $0.kind == .open && $0.range.lowerBound < closeTag.range.lowerBound }) {
            let inner = String(remainderOnFirstLine[..<closeTag.range.lowerBound])
            let extracted = extractSummaryAndBody(from: inner)
            idx += 1
            return extracted
        }

        var innerLines: [String] = []
        if !remainderOnFirstLine.isEmpty {
            innerLines.append(remainderOnFirstLine)
        }

        var cursor = idx + 1
        var depth = 1
        var activeFence: (char: Character, count: Int)?
        var foundClose = false

        while cursor < lines.count {
            let current = lines[cursor]
            if let fence = activeFence {
                innerLines.append(current)
                if isCodeFenceClose(current, char: fence.char, minCount: fence.count) {
                    activeFence = nil
                }
                cursor += 1
                continue
            }

            if let opening = parseCodeFenceOpen(current) {
                activeFence = (char: opening.char, count: opening.count)
                innerLines.append(current)
                cursor += 1
                continue
            }

            let trimmed = current.trimmingCharacters(in: .whitespaces)
            let lineTags = detailsTagsOutsideCodeSpans(in: current)
            let tagDelta = lineTags.reduce(0) { $0 + ($1.kind == .open ? 1 : -1) }
            let nextDepth = depth + tagDelta

            if nextDepth <= 0 {
                // Keep any content before the closing `</details>` tag.
                if let lastClose = lineTags.last(where: { $0.kind == .close })?.range {
                    let prefix = String(current[..<lastClose.lowerBound])
                    if !prefix.trimmingCharacters(in: .whitespaces).isEmpty {
                        innerLines.append(prefix)
                    }
                } else if !trimmed.isEmpty {
                    innerLines.append(current)
                }
                cursor += 1
                foundClose = true
                break
            }

            depth = nextDepth
            innerLines.append(current)
            cursor += 1
        }

        guard foundClose else { return nil }

        idx = cursor
        let inner = innerLines.joined(separator: "\n")
        return extractSummaryAndBody(from: inner)
    }

    nonisolated private static func extractSummaryAndBody(from inner: String) -> (summary: String, body: String) {
        let trimmedInner = inner.trimmingCharacters(in: .newlines)
        var summary = "Details"
        var body = trimmedInner

        if let openRange = rangeOfTag("<summary", in: trimmedInner, from: trimmedInner.startIndex) {
            let afterOpen = openRange.upperBound
            // Ensure `<summary>` or `<summary ...>` appears before any opening fence.
            let prefixBeforeSummary = String(trimmedInner[..<openRange.lowerBound])
            let startsCleanly = prefixBeforeSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if startsCleanly,
               afterOpen < trimmedInner.endIndex,
               (trimmedInner[afterOpen] == ">" || trimmedInner[afterOpen].isWhitespace),
               let openBracketEnd = trimmedInner[afterOpen...].firstIndex(of: ">"),
               let closeRange = rangeOfTag("</summary>", in: trimmedInner, from: trimmedInner.index(after: openBracketEnd)) {
                let summaryStart = trimmedInner.index(after: openBracketEnd)
                let rawSummary = trimmedInner[summaryStart..<closeRange.lowerBound]
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                if !rawSummary.isEmpty {
                    summary = rawSummary
                }
                body = String(trimmedInner[closeRange.upperBound...])
            }
        }

        // Trim leading and trailing blank lines while preserving interior indentation (e.g. code blocks).
        var bodyLines = body.components(separatedBy: "\n")
        while let first = bodyLines.first, first.trimmingCharacters(in: .whitespaces).isEmpty {
            bodyLines.removeFirst()
        }
        while let last = bodyLines.last, last.trimmingCharacters(in: .whitespaces).isEmpty {
            bodyLines.removeLast()
        }
        return (summary: summary, body: bodyLines.joined(separator: "\n"))
    }

    private static func leadingSpaceCount(_ line: String) -> Int {
        var count = 0
        for ch in line {
            if ch == " " {
                count += 1
            } else if ch == "\t" {
                count += 2
            } else {
                break
            }
        }
        return count
    }

    nonisolated private static func stripUpToThreeLeadingSpaces(_ line: String) -> (content: Substring, spaces: Int)? {
        var spaces = 0
        var index = line.startIndex
        while index < line.endIndex, line[index] == " " {
            spaces += 1
            if spaces > 3 { return nil }
            index = line.index(after: index)
        }
        return (line[index...], spaces)
    }

    nonisolated private static func parseCodeFenceOpen(_ line: String) -> (char: Character, count: Int, language: String)? {
        guard let (rest, _) = stripUpToThreeLeadingSpaces(line),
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

    nonisolated private static func isCodeFenceClose(_ line: String, char: Character, minCount: Int) -> Bool {
        guard let (rest, _) = stripUpToThreeLeadingSpaces(line) else { return false }
        var count = 0
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx] == char {
            count += 1
            idx = rest.index(after: idx)
        }
        guard count >= minCount else { return false }
        return rest[idx...].trimmingCharacters(in: .whitespaces).isEmpty
    }

    nonisolated static func parseATXHeading(_ line: String) -> (level: Int, text: String)? {
        guard let (rest, _) = stripUpToThreeLeadingSpaces(line),
              rest.first == "#" else {
            return nil
        }
        var level = 0
        var idx = rest.startIndex
        while idx < rest.endIndex, rest[idx] == "#" {
            level += 1
            idx = rest.index(after: idx)
        }
        guard (1...6).contains(level) else { return nil }
        if idx < rest.endIndex {
            let next = rest[idx]
            guard next == " " || next == "\t" else { return nil }
        }
        var content = rest[idx...].trimmingCharacters(in: .whitespaces)
        // Strip optional closing ATX hashes preceded by whitespace.
        if content.hasSuffix("#") {
            var end = content.endIndex
            while end > content.startIndex, content[content.index(before: end)] == "#" {
                end = content.index(before: end)
            }
            if end == content.startIndex {
                content = ""
            } else if content[content.index(before: end)] == " " || content[content.index(before: end)] == "\t" {
                content = content[..<end].trimmingCharacters(in: .whitespaces)
            }
        }
        guard !content.isEmpty else { return nil }
        return (level: level, text: content)
    }

    private static func isHorizontalRule(_ line: String) -> Bool {
        guard let (rest, _) = stripUpToThreeLeadingSpaces(line),
              let marker = rest.first,
              marker == "-" || marker == "*" || marker == "_" else {
            return false
        }
        var count = 0
        for ch in rest {
            if ch == marker {
                count += 1
            } else if ch != " " && ch != "\t" {
                return false
            }
        }
        return count >= 3
    }

    private static func parseBlockquoteLine(_ line: String) -> String? {
        guard let (rest, _) = stripUpToThreeLeadingSpaces(line),
              rest.first == ">" else {
            return nil
        }
        let after = rest.dropFirst()
        if after.first == " " {
            return String(after.dropFirst())
        }
        return String(after)
    }

    /// Parses a leading GitHub callout marker (`[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`,
    /// `[!WARNING]`, `[!CAUTION]`) on the first line of a blockquote.
    nonisolated public static func parseCalloutMarker(_ line: String) -> (kind: MarkdownCalloutKind, remainder: String)? {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.hasPrefix("[!"),
              let closeIndex = trimmed.firstIndex(of: "]") else {
            return nil
        }
        let markerStart = trimmed.index(trimmed.startIndex, offsetBy: 2)
        guard markerStart < closeIndex else { return nil }
        let token = trimmed[markerStart..<closeIndex].lowercased()
        guard let kind = MarkdownCalloutKind(rawValue: token) else { return nil }

        let afterIndex = trimmed.index(after: closeIndex)
        if afterIndex < trimmed.endIndex {
            let nextChar = trimmed[afterIndex]
            guard nextChar == " " || nextChar == "\t" else { return nil }
        }
        let remainder = trimmed[afterIndex...].trimmingCharacters(in: .whitespaces)
        return (kind: kind, remainder: remainder)
    }

    // MARK: - Table Cell Status Classifier

    private static let positiveExactStatuses: Set<String> = [
        "PASS", "PASSED", "UP", "OK", "LIVE", "MIGRATED", "ONLINE", "HEALTHY", "SYNCED", "VERIFIED"
    ]
    private static let dangerExactStatuses: Set<String> = [
        "FAIL", "FAILED", "DOWN", "ERROR", "OFF", "OFFLINE", "BROKEN", "CRASHED"
    ]
    private static let warningExactStatuses: Set<String> = [
        "WARN", "WARNING", "PENDING", "RATE-LIMITED", "RATELIMITED", "SNOOZED", "DEGRADED", "STALE", "PAUSED"
    ]

    private static let statusLeadingDelimiters: Set<Character> = [" ", "\t", ":", "—", "–", "-", "(", "/", "·"]

    /// Conservatively classifies pure or leading table status cells so normal prose is never tinted.
    public static func classifyTableCellStatus(_ raw: String) -> MarkdownTableStatusTone? {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, cleaned.count <= 48 else { return nil }

        // Strip enclosing markdown emphasis / backtick wrappers once or twice.
        while cleaned.count >= 2,
              let first = cleaned.first,
              let last = cleaned.last,
              (first == "`" && last == "`")
              || (first == "*" && last == "*")
              || (first == "_" && last == "_") {
            cleaned.removeFirst()
            cleaned.removeLast()
            cleaned = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !cleaned.isEmpty else { return nil }

        // Strip optional leading status glyph followed by whitespace.
        let glyphs: Set<Character> = ["✓", "✔", "✅", "✗", "✘", "❌", "⚠", "●", "•", "🟢", "🟡", "🔴"]
        if let first = cleaned.first, glyphs.contains(first) {
            let rest = cleaned.dropFirst().trimmingCharacters(in: .whitespaces)
            if rest.isEmpty { return nil }
            cleaned = rest
        }
        // Handle variation selector U+FE0F left after warning triangle.
        cleaned = cleaned.replacingOccurrences(of: "\u{FE0F}", with: "").trimmingCharacters(in: .whitespaces)
        guard !cleaned.isEmpty else { return nil }

        let upperFull = cleaned.uppercased()
        if positiveExactStatuses.contains(upperFull) { return .positive }
        if dangerExactStatuses.contains(upperFull) { return .danger }
        if warningExactStatuses.contains(upperFull) { return .warning }

        // Check leading token ONLY when formatted like a status label:
        // e.g. "PASS (14/14)", "FAIL: exit 1", "WARN · 2 retries", "RATE-LIMITED 429", "Migrated: 3 rows".
        // Plain multi-word lowercase prose (e.g., "Pass the token...", "Error handling...") stays neutral.
        var tokenEnd = cleaned.startIndex
        while tokenEnd < cleaned.endIndex {
            let ch = cleaned[tokenEnd]
            if ch == "-" {
                // Keep hyphenated status tokens like "RATE-LIMITED" intact when surrounded by letters.
                let nextIdx = cleaned.index(after: tokenEnd)
                if nextIdx < cleaned.endIndex, cleaned[nextIdx].isLetter, tokenEnd > cleaned.startIndex {
                    tokenEnd = nextIdx
                    continue
                }
                break
            }
            if statusLeadingDelimiters.contains(ch) { break }
            tokenEnd = cleaned.index(after: tokenEnd)
        }
        guard tokenEnd < cleaned.endIndex else { return nil }

        let firstToken = String(cleaned[..<tokenEnd])
        let delimiter = cleaned[tokenEnd]
        let upperToken = firstToken.uppercased()

        let isAllCapsStatusToken = firstToken == upperToken && firstToken.contains(where: \.isLetter)
        let hasExplicitSeparator = delimiter == ":" || delimiter == "·" || delimiter == "—" || delimiter == "–" || delimiter == "("
        guard isAllCapsStatusToken || hasExplicitSeparator else { return nil }

        if positiveExactStatuses.contains(upperToken) { return .positive }
        if dangerExactStatuses.contains(upperToken) { return .danger }
        if warningExactStatuses.contains(upperToken) { return .warning }
        return nil
    }

    // MARK: - Lightweight Cached Code Syntax Highlighter

    private static let sharedKeywords: Set<String> = [
        "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
        "return", "try", "catch", "finally", "throw", "throws", "rethrows", "defer",
        "let", "var", "const", "func", "function", "fn", "def", "class", "struct", "enum",
        "protocol", "extension", "interface", "type", "typealias", "impl", "trait", "mod",
        "import", "export", "from", "as", "in", "is", "use", "package", "module",
        "public", "private", "internal", "fileprivate", "open", "static", "final", "mut",
        "pub", "async", "await", "guard", "where", "match", "self", "Self", "super", "this",
        "true", "false", "nil", "null", "undefined", "None", "True", "False", "some", "any",
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "UPDATE", "SET", "DELETE", "JOIN",
        "LEFT", "RIGHT", "INNER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "CREATE", "TABLE",
        "ALTER", "DROP", "AND", "OR", "NOT", "AS", "VALUES", "then", "fi", "done", "esac", "echo", "export"
    ]

    /// Single-pass O(N) lexer producing semantic foreground colors for code fences.
    /// Runs once when cached in `MarkdownRenderCache` (zero CPU cost during scroll).
    public static func highlightCode(
        _ code: String,
        language: String,
        palette: PitchforkPalette
    ) -> AttributedString {
        var attr = AttributedString(code)
        guard !code.isEmpty, code.count <= 20_000 else { return attr }

        if isDiffLanguage(language) {
            var lineStart = attr.characters.startIndex
            let lines = code
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
                .split(separator: "\n", omittingEmptySubsequences: false)
            for (index, rawSlice) in lines.enumerated() {
                let lineText = String(rawSlice)
                let lineLen = rawSlice.count
                guard let lineEnd = attr.characters.index(lineStart, offsetBy: lineLen, limitedBy: attr.characters.endIndex) else {
                    break
                }
                let kind = MarkdownDiffLineKind.classify(lineText)
                if lineLen > 0 {
                    switch kind {
                    case .addition:
                        attr[lineStart..<lineEnd].foregroundColor = palette.positive
                    case .deletion:
                        attr[lineStart..<lineEnd].foregroundColor = palette.danger
                    case .hunk:
                        attr[lineStart..<lineEnd].foregroundColor = palette.accent
                    case .fileHeader, .context:
                        attr[lineStart..<lineEnd].foregroundColor = palette.inkSecondary
                    }
                }
                if index < lines.count - 1, lineEnd < attr.characters.endIndex {
                    lineStart = attr.characters.index(after: lineEnd)
                }
            }
            return attr
        }

        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let usesHashComment = ["sh", "bash", "zsh", "shell", "py", "python", "yml", "yaml", "toml", "rb", "ruby", "r", "dockerfile", "makefile", "conf"].contains(lang)
        let usesSlashComment = !["py", "python", "yml", "yaml", "toml", "sql", "rb", "ruby"].contains(lang)
        let usesDashComment = ["sql", "lua", "hs", "haskell"].contains(lang)

        let chars = Array(code)
        let count = chars.count
        var spans: [(start: Int, end: Int, color: Color)] = []
        var i = 0

        while i < count {
            let ch = chars[i]

            // Line comments: //
            if usesSlashComment, ch == "/", i + 1 < count, chars[i + 1] == "/" {
                let start = i
                i += 2
                while i < count && chars[i] != "\n" { i += 1 }
                spans.append((start, i, palette.syntaxComment))
                continue
            }

            // Block comments: /* ... */
            if usesSlashComment, ch == "/", i + 1 < count, chars[i + 1] == "*" {
                let start = i
                i += 2
                while i + 1 < count && !(chars[i] == "*" && chars[i + 1] == "/") { i += 1 }
                i = min(count, i + 2)
                spans.append((start, i, palette.syntaxComment))
                continue
            }

            // Hash comments: # ...
            if usesHashComment, ch == "#" {
                let start = i
                i += 1
                while i < count && chars[i] != "\n" { i += 1 }
                spans.append((start, i, palette.syntaxComment))
                continue
            }

            // SQL/Lua comments: -- ...
            if usesDashComment, ch == "-", i + 1 < count, chars[i + 1] == "-" {
                let start = i
                i += 2
                while i < count && chars[i] != "\n" { i += 1 }
                spans.append((start, i, palette.syntaxComment))
                continue
            }

            // String literals: "...", '...', `...`
            if ch == "\"" || ch == "'" || (ch == "`" && ["js", "ts", "tsx", "jsx", "javascript", "typescript", "go", "sh", "bash"].contains(lang)) {
                let quote = ch
                let start = i
                i += 1
                while i < count {
                    if chars[i] == "\\" && i + 1 < count {
                        i += 2
                        continue
                    }
                    if chars[i] == quote {
                        i += 1
                        break
                    }
                    if chars[i] == "\n" && quote != "`" {
                        break
                    }
                    i += 1
                }
                spans.append((start, i, palette.syntaxString))
                continue
            }

            // Numeric literals
            if ch.isASCII && ch.isNumber && (i == 0 || !(chars[i - 1].isASCII && (chars[i - 1].isLetter || chars[i - 1] == "_"))) {
                let start = i
                i += 1
                if ch == "0", i < count, chars[i] == "x" || chars[i] == "X" {
                    i += 1
                    while i < count, chars[i].isASCII && chars[i].isHexDigit { i += 1 }
                } else {
                    while i < count, chars[i].isASCII && (chars[i].isNumber || chars[i] == "." || chars[i] == "_") {
                        i += 1
                    }
                }
                spans.append((start, i, palette.syntaxNumber))
                continue
            }

            // Identifiers, keywords, and capitalized type names
            if ch.isASCII && (ch.isLetter || ch == "_") {
                let start = i
                i += 1
                while i < count, chars[i].isASCII && (chars[i].isLetter || chars[i].isNumber || chars[i] == "_") {
                    i += 1
                }
                let word = String(chars[start..<i])
                if sharedKeywords.contains(word) {
                    spans.append((start, i, palette.syntaxKeyword))
                } else if let first = word.first, first.isUppercase, word.count >= 2,
                          word.dropFirst().contains(where: \.isLowercase) {
                    spans.append((start, i, palette.syntaxType))
                }
                continue
            }

            i += 1
        }

        guard !spans.isEmpty else { return attr }

        // Convert character offsets to AttributedString indices in a single forward pass.
        var cursorIdx = attr.characters.startIndex
        var cursorOffset = 0
        for span in spans {
            let startStep = span.start - cursorOffset
            guard startStep >= 0,
                  let rangeStart = attr.characters.index(cursorIdx, offsetBy: startStep, limitedBy: attr.characters.endIndex) else {
                continue
            }
            let len = span.end - span.start
            guard len > 0,
                  let rangeEnd = attr.characters.index(rangeStart, offsetBy: len, limitedBy: attr.characters.endIndex) else {
                continue
            }
            attr[rangeStart..<rangeEnd].foregroundColor = span.color
            cursorIdx = rangeEnd
            cursorOffset = span.end
        }

        return attr
    }

    private static func parseListItem(_ line: String) -> (marker: String, isOrdered: Bool, indentLevel: Int, text: String)? {
        let indent = leadingSpaceCount(line)
        let trimmed = line.drop(while: { $0 == " " || $0 == "\t" })
        guard let first = trimmed.first else { return nil }

        // Unordered list: -, *, + followed by space or tab.
        if first == "-" || first == "*" || first == "+" {
            let after = trimmed.dropFirst()
            guard let sep = after.first, sep == " " || sep == "\t" else { return nil }
            let text = after.drop(while: { $0 == " " || $0 == "\t" })
            return (
                marker: "•",
                isOrdered: false,
                indentLevel: min(3, indent / 2),
                text: String(text)
            )
        }

        // Ordered list: 1..9 ASCII digits followed by '.' or ')' and space or tab.
        var idx = trimmed.startIndex
        var digits = ""
        while idx < trimmed.endIndex, trimmed[idx].isASCII, trimmed[idx].isNumber, digits.count < 9 {
            digits.append(trimmed[idx])
            idx = trimmed.index(after: idx)
        }
        guard !digits.isEmpty, idx < trimmed.endIndex else { return nil }
        let punct = trimmed[idx]
        guard punct == "." || punct == ")" else { return nil }
        let afterPunct = trimmed.index(after: idx)
        guard afterPunct < trimmed.endIndex else { return nil }
        let sep = trimmed[afterPunct]
        guard sep == " " || sep == "\t" else { return nil }
        let text = trimmed[trimmed.index(after: afterPunct)...].drop(while: { $0 == " " || $0 == "\t" })
        return (
            marker: "\(digits)\(punct)",
            isOrdered: true,
            indentLevel: min(3, indent / 2),
            text: String(text)
        )
    }

    // MARK: - GFM Table Parser

    nonisolated private static func containsUnescapedPipe(_ line: String) -> Bool {
        var escaped = false
        for ch in line {
            if escaped {
                escaped = false
                continue
            }
            if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                return true
            }
        }
        return false
    }

    /// Splits a GFM pipe-table row, honoring optional leading/trailing pipes, preserving empty
    /// interior cells, and unescaping `\|` while keeping `\\|` as an escaped backslash + delimiter.
    nonisolated static func splitTableRow(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") {
            trimmed.removeFirst()
        }
        if hasUnescapedTrailingPipe(trimmed) {
            trimmed.removeLast()
        }

        var cells: [String] = []
        var current = ""
        var idx = trimmed.startIndex

        while idx < trimmed.endIndex {
            let ch = trimmed[idx]
            if ch == "\\" {
                let nextIdx = trimmed.index(after: idx)
                if nextIdx < trimmed.endIndex {
                    let next = trimmed[nextIdx]
                    if next == "|" {
                        current.append("|")
                        idx = trimmed.index(after: nextIdx)
                        continue
                    } else if next == "\\" {
                        current.append("\\")
                        current.append("\\")
                        idx = trimmed.index(after: nextIdx)
                        continue
                    }
                }
                current.append(ch)
                idx = nextIdx
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current.removeAll(keepingCapacity: true)
                idx = trimmed.index(after: idx)
            } else {
                current.append(ch)
                idx = trimmed.index(after: idx)
            }
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    nonisolated private static func hasUnescapedTrailingPipe(_ str: String) -> Bool {
        guard str.hasSuffix("|") else { return false }
        var backslashes = 0
        var idx = str.index(before: str.endIndex)
        while idx > str.startIndex {
            let prev = str.index(before: idx)
            if str[prev] == "\\" {
                backslashes += 1
                idx = prev
            } else {
                break
            }
        }
        return backslashes % 2 == 0
    }

    nonisolated static func parseTableDelimiterRow(_ line: String) -> [MarkdownTableAlignment]? {
        guard containsUnescapedPipe(line) else { return nil }
        let rawCells = splitTableRow(line)
        guard !rawCells.isEmpty else { return nil }

        var alignments: [MarkdownTableAlignment] = []
        alignments.reserveCapacity(rawCells.count)

        for raw in rawCells {
            guard !raw.isEmpty else { return nil }
            let hasLeftColon = raw.hasPrefix(":")
            let hasRightColon = raw.hasSuffix(":")
            var inner = raw[...]
            if hasLeftColon { inner = inner.dropFirst() }
            if hasRightColon { inner = inner.dropLast() }
            guard !inner.isEmpty, inner.allSatisfy({ $0 == "-" }) else {
                return nil
            }
            if hasLeftColon && hasRightColon {
                alignments.append(.center)
            } else if hasRightColon {
                alignments.append(.right)
            } else {
                alignments.append(.left)
            }
        }
        return alignments
    }

    private static func parseTable(
        lines: [String],
        startIndex idx: inout Int,
        fontSize: CGFloat = 15,
        paletteSignature: String = "default",
        entities: MarkdownEntityLookup = .empty
    ) -> MarkdownTable? {
        guard idx + 1 < lines.count else { return nil }
        let headerLine = lines[idx]
        let delimiterLine = lines[idx + 1]

        guard containsUnescapedPipe(headerLine),
              let alignments = parseTableDelimiterRow(delimiterLine) else {
            return nil
        }

        let headerTexts = splitTableRow(headerLine)
        guard headerTexts.count == alignments.count else {
            return nil
        }

        let cellFontSize = max(11, fontSize - 2)
        let headers = headerTexts.map {
            MarkdownTableCell(
                raw: $0,
                attributed: parseInlineMarkdown(
                    $0,
                    fontSize: cellFontSize,
                    paletteSignature: paletteSignature,
                    entities: entities
                ),
                statusTone: nil
            )
        }

        var cursor = idx + 2
        var rows: [[MarkdownTableCell]] = []
        let columnCount = headers.count

        while cursor < lines.count {
            let line = lines[cursor]
            if line.trimmingCharacters(in: .whitespaces).isEmpty { break }
            if parseCodeFenceOpen(line) != nil { break }
            if parseATXHeading(line) != nil { break }
            if isHorizontalRule(line) { break }
            if !containsUnescapedPipe(line) { break }

            var rawRow = splitTableRow(line)
            if rawRow.count < columnCount {
                rawRow.append(contentsOf: Array(repeating: "", count: columnCount - rawRow.count))
            } else if rawRow.count > columnCount {
                rawRow = Array(rawRow.prefix(columnCount))
            }
            rows.append(rawRow.map {
                MarkdownTableCell(
                    raw: $0,
                    attributed: parseInlineMarkdown(
                        $0,
                        fontSize: cellFontSize,
                        paletteSignature: paletteSignature,
                        entities: entities
                    ),
                    statusTone: Self.classifyTableCellStatus($0)
                )
            })
            cursor += 1
        }

        idx = cursor
        return MarkdownTable(headers: headers, alignments: alignments, rows: rows)
    }
}
