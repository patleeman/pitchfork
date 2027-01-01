import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Selectable Text Layout & Conversion Helpers

/// Pure sizing decisions shared between `SelectableTextView` and unit tests.
public enum SelectableTextSizing {
    /// Computes the final view size for a text view from its measured bounds.
    ///
    /// - Parameters:
    ///   - measuredSize: Natural TextKit size returned by `sizeThatFits` / `boundingRect`.
    ///   - proposedWidth: Width proposed by SwiftUI (`nil` or non-finite when unconstrained).
    ///   - verticalInset: Combined top and bottom `textContainerInset`.
    ///   - wrapsLines: `false` for horizontally scrolling code/diff blocks.
    ///   - fillsProposedWidth: `true` for left-aligned prose blocks, `false` for shrink-wrapped bubbles/cells.
    public static func resolvedSize(
        measuredSize: CGSize,
        proposedWidth: CGFloat?,
        verticalInset: CGFloat,
        wrapsLines: Bool,
        fillsProposedWidth: Bool
    ) -> CGSize {
        let minHeight = max(1, ceil(verticalInset + 1))
        let height = max(minHeight, ceil(measuredSize.height))
        let measuredWidth = max(1, ceil(measuredSize.width))

        if !wrapsLines {
            return CGSize(width: measuredWidth, height: height)
        }

        if let proposedWidth, proposedWidth.isFinite, proposedWidth > 0 {
            let width = fillsProposedWidth ? proposedWidth : min(proposedWidth, measuredWidth)
            return CGSize(width: max(1, width), height: height)
        }

        return CGSize(width: measuredWidth, height: height)
    }

    /// Computes the layout constraint width passed into TextKit.
    public static func textContainerWidth(
        proposedWidth: CGFloat?,
        horizontalInset: CGFloat,
        wrapsLines: Bool
    ) -> CGFloat {
        guard wrapsLines, let proposedWidth, proposedWidth.isFinite, proposedWidth > 0 else {
            return .greatestFiniteMagnitude
        }
        return max(1, proposedWidth - horizontalInset)
    }

    /// Quantizes a proposed width to 0.5pt steps for stable `sizeThatFits` cache keys.
    /// `nil` encodes as `-1` and non-finite / non-positive values encode as `-2`.
    public static func quantizeWidth(_ proposedWidth: CGFloat?) -> Int {
        guard let proposedWidth else { return -1 }
        guard proposedWidth.isFinite, proposedWidth > 0 else { return -2 }
        return Int((proposedWidth * 2).rounded())
    }
}

/// Hashable key for memoizing `SelectableTextView.sizeThatFits` results per coordinator.
public struct SelectableTextSizeCacheKey: Hashable, Sendable {
    public let contentKey: String
    public let quantizedProposedWidth: Int
    public let wrapsLines: Bool
    public let fillsProposedWidth: Bool
    public let insetTop: Int
    public let insetLeft: Int
    public let insetBottom: Int
    public let insetRight: Int

    public init(
        contentKey: String,
        proposedWidth: CGFloat?,
        wrapsLines: Bool,
        fillsProposedWidth: Bool,
        insetTop: CGFloat,
        insetLeft: CGFloat,
        insetBottom: CGFloat,
        insetRight: CGFloat
    ) {
        self.contentKey = contentKey
        self.quantizedProposedWidth = SelectableTextSizing.quantizeWidth(proposedWidth)
        self.wrapsLines = wrapsLines
        self.fillsProposedWidth = fillsProposedWidth
        self.insetTop = Int((insetTop * 2).rounded())
        self.insetLeft = Int((insetLeft * 2).rounded())
        self.insetBottom = Int((insetBottom * 2).rounded())
        self.insetRight = Int((insetRight * 2).rounded())
    }
}

#if canImport(UIKit)
/// Theme and typography parameters used when converting Markdown or `AttributedString`
/// values into UIKit `NSAttributedString` instances for `SelectableTextView`.
@MainActor
public struct SelectableTextStyle {
    public let basePointSize: CGFloat
    public let codePointSize: CGFloat
    public let textColor: UIColor
    public let secondaryTextColor: UIColor
    public let mutedTextColor: UIColor
    public let linkColor: UIColor
    public let codeTextColor: UIColor
    public let codeBackgroundColor: UIColor
    public let pillTextColor: UIColor
    public let pillBackgroundColor: UIColor
    public let lineSpacing: CGFloat
    public let paragraphSpacing: CGFloat
    public let textAlignment: NSTextAlignment

    public init(
        basePointSize: CGFloat,
        codePointSize: CGFloat? = nil,
        textColor: UIColor,
        secondaryTextColor: UIColor? = nil,
        mutedTextColor: UIColor? = nil,
        linkColor: UIColor,
        codeTextColor: UIColor,
        codeBackgroundColor: UIColor,
        pillTextColor: UIColor,
        pillBackgroundColor: UIColor,
        lineSpacing: CGFloat = 2,
        paragraphSpacing: CGFloat = 8,
        textAlignment: NSTextAlignment = .left
    ) {
        self.basePointSize = basePointSize
        self.codePointSize = codePointSize ?? max(11, basePointSize - 2)
        self.textColor = textColor
        self.secondaryTextColor = secondaryTextColor ?? textColor
        self.mutedTextColor = mutedTextColor ?? textColor.withAlphaComponent(0.65)
        self.linkColor = linkColor
        self.codeTextColor = codeTextColor
        self.codeBackgroundColor = codeBackgroundColor
        self.pillTextColor = pillTextColor
        self.pillBackgroundColor = pillBackgroundColor
        self.lineSpacing = lineSpacing
        self.paragraphSpacing = paragraphSpacing
        self.textAlignment = textAlignment
    }

    public static func from(
        palette: PitchforkPalette,
        basePointSize: CGFloat,
        codePointSize: CGFloat? = nil,
        textColorOverride: Color? = nil,
        lineSpacing: CGFloat = 2,
        paragraphSpacing: CGFloat = 8,
        textAlignment: NSTextAlignment = .left
    ) -> SelectableTextStyle {
        SelectableTextStyle(
            basePointSize: basePointSize,
            codePointSize: codePointSize,
            textColor: UIColor(textColorOverride ?? palette.ink),
            secondaryTextColor: UIColor(palette.inkSecondary),
            mutedTextColor: UIColor(palette.inkMuted),
            linkColor: UIColor(palette.link),
            codeTextColor: UIColor(palette.codeInk),
            codeBackgroundColor: UIColor(palette.codeBg),
            pillTextColor: UIColor(palette.accent),
            pillBackgroundColor: UIColor(palette.accentSoft),
            lineSpacing: lineSpacing,
            paragraphSpacing: paragraphSpacing,
            textAlignment: textAlignment
        )
    }

    public var paletteSignature: String {
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        var a: CGFloat = 0
        if textColor.getRed(&r, green: &g, blue: &b, alpha: &a) {
            return String(format: "%.2f:%.2f:%.2f:%.2f", r, g, b, a)
        }
        return "custom"
    }
}

/// Converts Pitchfork Markdown blocks, inline `AttributedString`s, syntax-highlighted code,
/// and diffs into UIKit-native `NSAttributedString` objects preserving bold, italic,
/// strikethrough, inline code chips, links, entity pills, headings, and hanging-indent lists.
@MainActor
public enum SelectableAttributedTextBuilder {
    private final class CachedDiffBox: NSObject {
        let attributed: NSAttributedString
        let lineBackgrounds: [UIColor?]

        init(attributed: NSAttributedString, lineBackgrounds: [UIColor?]) {
            self.attributed = attributed
            self.lineBackgrounds = lineBackgrounds
        }
    }

    private static let attributedCache: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.countLimit = 256
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    private static let diffCache: NSCache<NSString, CachedDiffBox> = {
        let cache = NSCache<NSString, CachedDiffBox>()
        cache.countLimit = 64
        cache.totalCostLimit = 1 * 1024 * 1024
        return cache
    }()

    /// Hit/miss counters inspected by regression tests to verify memoization.
    public private(set) static var cacheHitCount: Int = 0
    public private(set) static var cacheMissCount: Int = 0

    public static func clearCache() {
        attributedCache.removeAllObjects()
        diffCache.removeAllObjects()
    }

    public static func resetCacheStats() {
        cacheHitCount = 0
        cacheMissCount = 0
    }

    /// Returns a memoized `NSAttributedString` for `cacheKey`, building and storing it on miss.
    public static func cachedAttributedString(
        cacheKey: String,
        build: () -> NSAttributedString
    ) -> NSAttributedString {
        let nsKey = cacheKey as NSString
        if let hit = attributedCache.object(forKey: nsKey) {
            cacheHitCount += 1
            return hit
        }
        cacheMissCount += 1
        let built = build()
        let estimatedCost = max(1, built.length * 2)
        attributedCache.setObject(built, forKey: nsKey, cost: estimatedCost)
        return built
    }

    public static func cachedFlowAttributedString(
        cacheKey: String,
        blocks: [MarkdownBlock],
        style: SelectableTextStyle
    ) -> NSAttributedString {
        cachedAttributedString(cacheKey: cacheKey) {
            buildFlowAttributedString(blocks: blocks, style: style)
        }
    }

    public static func cachedCodeAttributedString(
        cacheKey: String,
        raw: String,
        highlighted: AttributedString?,
        pointSize: CGFloat,
        palette: PitchforkPalette,
        lineSpacing: CGFloat = 1.5
    ) -> NSAttributedString {
        cachedAttributedString(cacheKey: cacheKey) {
            buildCode(
                raw: raw,
                highlighted: highlighted,
                pointSize: pointSize,
                palette: palette,
                lineSpacing: lineSpacing
            )
        }
    }

    public static func cachedInlineAttributedString(
        cacheKey: String,
        attributed: AttributedString?,
        rawFallback: String,
        baseFont: UIFont,
        style: SelectableTextStyle,
        defaultTextColor: UIColor? = nil
    ) -> NSAttributedString {
        cachedAttributedString(cacheKey: cacheKey) {
            convertInline(
                attributed: attributed,
                rawFallback: rawFallback,
                baseFont: baseFont,
                style: style,
                defaultTextColor: defaultTextColor
            )
        }
    }

    public static func cachedPlainText(
        cacheKey: String,
        text: String,
        font: UIFont,
        textColor: UIColor,
        lineSpacing: CGFloat = 2,
        alignment: NSTextAlignment = .left,
        wrapsLines: Bool = true
    ) -> NSAttributedString {
        cachedAttributedString(cacheKey: cacheKey) {
            let paraStyle = makeParagraphStyle(
                lineSpacing: lineSpacing,
                alignment: alignment,
                lineBreakMode: wrapsLines ? .byWordWrapping : .byClipping
            )
            return NSAttributedString(
                string: text,
                attributes: [
                    .font: font,
                    .foregroundColor: textColor,
                    .paragraphStyle: paraStyle,
                ]
            )
        }
    }

    public static func cachedDiff(
        cacheKey: String,
        lines: [MarkdownDiffLine],
        pointSize: CGFloat,
        palette: PitchforkPalette
    ) -> (attributed: NSAttributedString, lineBackgrounds: [UIColor?]) {
        let nsKey = cacheKey as NSString
        if let hit = diffCache.object(forKey: nsKey) {
            cacheHitCount += 1
            return (hit.attributed, hit.lineBackgrounds)
        }
        cacheMissCount += 1
        let built = buildDiff(lines: lines, pointSize: pointSize, palette: palette)
        let box = CachedDiffBox(attributed: built.attributed, lineBackgrounds: built.lineBackgrounds)
        let estimatedCost = max(1, built.attributed.length * 2)
        diffCache.setObject(box, forKey: nsKey, cost: estimatedCost)
        return built
    }

    /// Converts a Foundation `AttributedString` (including SwiftUI colors/fonts and
    /// `inlinePresentationIntent`) into a UIKit `NSAttributedString`.
    public static func convertInline(
        attributed: AttributedString?,
        rawFallback: String,
        baseFont: UIFont,
        style: SelectableTextStyle,
        paragraphStyle: NSParagraphStyle? = nil,
        defaultTextColor: UIColor? = nil,
        isMonospaceBlock: Bool = false
    ) -> NSAttributedString {
        let resolvedColor = defaultTextColor ?? style.textColor
        let resolvedParagraph: NSParagraphStyle = paragraphStyle ?? makeParagraphStyle(
            lineSpacing: style.lineSpacing,
            alignment: style.textAlignment,
            lineBreakMode: isMonospaceBlock ? .byClipping : .byWordWrapping
        )

        guard let attributed else {
            return NSAttributedString(
                string: rawFallback,
                attributes: [
                    .font: baseFont,
                    .foregroundColor: resolvedColor,
                    .paragraphStyle: resolvedParagraph,
                ]
            )
        }

        let result = NSMutableAttributedString()
        for run in attributed.runs {
            let chunk = String(attributed[run.range].characters)
            guard !chunk.isEmpty else { continue }

            var attrs: [NSAttributedString.Key: Any] = [
                .paragraphStyle: resolvedParagraph,
            ]

            if isMonospaceBlock {
                attrs[.font] = baseFont
                attrs[.foregroundColor] = run.foregroundColor.map { UIColor($0) } ?? resolvedColor
                if let bg = run.backgroundColor {
                    attrs[.backgroundColor] = UIColor(bg)
                }
                result.append(NSAttributedString(string: chunk, attributes: attrs))
                continue
            }

            let intent = run.inlinePresentationIntent
            let isCode = intent?.contains(.code) == true
            let isBold = intent?.contains(.stronglyEmphasized) == true
            let isItalic = intent?.contains(.emphasized) == true
            let isStrike = intent?.contains(.strikethrough) == true
            let linkURL = run.link
            let isEntityPill = linkURL.flatMap(MarkdownEntityKind.parse(url:)) != nil

            let resolvedFont: UIFont
            if isEntityPill {
                resolvedFont = UIFont.systemFont(ofSize: max(11, baseFont.pointSize - 1), weight: .medium)
            } else if isCode {
                resolvedFont = fontWithTraits(
                    base: UIFont.monospacedSystemFont(ofSize: style.codePointSize, weight: isBold ? .semibold : .regular),
                    bold: isBold,
                    italic: isItalic
                )
            } else {
                resolvedFont = fontWithTraits(base: baseFont, bold: isBold, italic: isItalic)
            }
            attrs[.font] = resolvedFont

            let fgColor: UIColor
            if isEntityPill {
                fgColor = style.pillTextColor
                attrs[.backgroundColor] = style.pillBackgroundColor
            } else if linkURL != nil {
                fgColor = style.linkColor
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                if isCode {
                    attrs[.backgroundColor] = style.codeBackgroundColor
                }
            } else if isCode {
                fgColor = style.codeTextColor
                attrs[.backgroundColor] = style.codeBackgroundColor
            } else {
                fgColor = run.foregroundColor.map { UIColor($0) } ?? resolvedColor
                if let bg = run.backgroundColor {
                    attrs[.backgroundColor] = UIColor(bg)
                }
                if run.underlineStyle == .single {
                    attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
                }
            }
            attrs[.foregroundColor] = fgColor

            if let linkURL {
                attrs[.link] = linkURL
            }
            if isStrike {
                attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                attrs[.strikethroughColor] = fgColor
            }

            result.append(NSAttributedString(string: chunk, attributes: attrs))
        }

        return result
    }

    /// Combines consecutive text-flow blocks (paragraphs, headings, and lists) into a single
    /// rich `NSAttributedString` so users can drag iOS selection handles seamlessly across
    /// headings, paragraphs, and multiple list items in one continuous selection.
    public static func buildFlowAttributedString(
        blocks: [MarkdownBlock],
        style: SelectableTextStyle
    ) -> NSAttributedString {
        let output = NSMutableAttributedString()
        let bodyFont = UIFont.systemFont(ofSize: style.basePointSize, weight: .regular)

        for (index, block) in blocks.enumerated() {
            let isFirst = index == 0
            let isLast = index == blocks.count - 1

            switch block.kind {
            case .paragraph(let text, let attributed):
                let paraStyle = makeParagraphStyle(
                    lineSpacing: style.lineSpacing,
                    paragraphSpacing: isLast ? 0 : style.paragraphSpacing,
                    paragraphSpacingBefore: 0,
                    alignment: style.textAlignment
                )
                output.append(
                    convertInline(
                        attributed: attributed,
                        rawFallback: text,
                        baseFont: bodyFont,
                        style: style,
                        paragraphStyle: paraStyle
                    )
                )
                if !isLast {
                    output.append(newline(font: bodyFont, paragraphStyle: paraStyle))
                }

            case .heading(let level, let text, let attributed):
                let headingFont = headingUIFont(for: level, basePointSize: style.basePointSize)
                let topSpacing = isFirst ? 0 : headingTopSpacing(for: level)
                let paraStyle = makeParagraphStyle(
                    lineSpacing: max(1, style.lineSpacing - 0.5),
                    paragraphSpacing: isLast ? 0 : 6,
                    paragraphSpacingBefore: topSpacing,
                    alignment: style.textAlignment
                )
                output.append(
                    convertInline(
                        attributed: attributed,
                        rawFallback: text,
                        baseFont: headingFont,
                        style: style,
                        paragraphStyle: paraStyle
                    )
                )
                if !isLast {
                    output.append(newline(font: headingFont, paragraphStyle: paraStyle))
                }

            case .list(let items):
                for (itemIndex, item) in items.enumerated() {
                    let isLastItem = itemIndex == items.count - 1
                    let indent = CGFloat(item.indentLevel) * 14
                    let markerWidth: CGFloat = item.isOrdered ? 22 : 14
                    let tabLocation = indent + markerWidth
                    let paraStyle = makeParagraphStyle(
                        lineSpacing: style.lineSpacing,
                        paragraphSpacing: isLastItem ? (isLast ? 0 : style.paragraphSpacing) : 4,
                        alignment: style.textAlignment,
                        firstLineHeadIndent: indent,
                        headIndent: tabLocation,
                        tabLocation: tabLocation
                    )
                    let markerFont: UIFont = item.isOrdered
                        ? UIFont.monospacedDigitSystemFont(ofSize: style.basePointSize, weight: .regular)
                        : UIFont.systemFont(ofSize: style.basePointSize, weight: .medium)
                    let markerString = NSAttributedString(
                        string: "\(item.marker)\t",
                        attributes: [
                            .font: markerFont,
                            .foregroundColor: style.mutedTextColor,
                            .paragraphStyle: paraStyle,
                        ]
                    )
                    output.append(markerString)
                    output.append(
                        convertInline(
                            attributed: item.attributed,
                            rawFallback: item.text,
                            baseFont: bodyFont,
                            style: style,
                            paragraphStyle: paraStyle
                        )
                    )
                    if !(isLast && isLastItem) {
                        output.append(newline(font: bodyFont, paragraphStyle: paraStyle))
                    }
                }

            case .code(let language, let text, let highlighted):
                let codeFont = UIFont.monospacedSystemFont(ofSize: max(11, style.codePointSize - 1), weight: .regular)
                let paraStyle = makeParagraphStyle(
                    lineSpacing: 1.5,
                    paragraphSpacing: isLast ? 0 : style.paragraphSpacing,
                    alignment: .left,
                    lineBreakMode: .byClipping
                )
                let codeAttr = highlighted ?? (
                    language.isEmpty
                        ? nil
                        : MarkdownRenderCache.highlightCode(text, language: language, palette: style.isDarkGuess ? .dark : .light)
                )
                output.append(
                    convertInline(
                        attributed: codeAttr,
                        rawFallback: text,
                        baseFont: codeFont,
                        style: style,
                        paragraphStyle: paraStyle,
                        isMonospaceBlock: true
                    )
                )
                if !isLast {
                    output.append(newline(font: codeFont, paragraphStyle: paraStyle))
                }

            case .blockquote(let text, let attributed):
                let paraStyle = makeParagraphStyle(
                    lineSpacing: style.lineSpacing,
                    paragraphSpacing: isLast ? 0 : style.paragraphSpacing,
                    alignment: style.textAlignment,
                    firstLineHeadIndent: 10,
                    headIndent: 10
                )
                output.append(
                    convertInline(
                        attributed: attributed,
                        rawFallback: text,
                        baseFont: bodyFont,
                        style: style,
                        paragraphStyle: paraStyle,
                        defaultTextColor: style.secondaryTextColor
                    )
                )
                if !isLast {
                    output.append(newline(font: bodyFont, paragraphStyle: paraStyle))
                }

            case .callout(_, let text, let attributed):
                let paraStyle = makeParagraphStyle(
                    lineSpacing: style.lineSpacing,
                    paragraphSpacing: isLast ? 0 : style.paragraphSpacing,
                    alignment: style.textAlignment
                )
                output.append(
                    convertInline(
                        attributed: attributed,
                        rawFallback: text,
                        baseFont: bodyFont,
                        style: style,
                        paragraphStyle: paraStyle
                    )
                )
                if !isLast {
                    output.append(newline(font: bodyFont, paragraphStyle: paraStyle))
                }

            case .table, .details, .pageRef, .designEmbed, .visualEmbed, .audioEmbed, .htmlEmbed, .htmlEmbedPending, .mermaid, .horizontalRule:
                let raw = block.text
                guard !raw.isEmpty else { continue }
                let paraStyle = makeParagraphStyle(
                    lineSpacing: style.lineSpacing,
                    paragraphSpacing: isLast ? 0 : style.paragraphSpacing,
                    alignment: style.textAlignment
                )
                output.append(
                    NSAttributedString(
                        string: raw,
                        attributes: [
                            .font: bodyFont,
                            .foregroundColor: style.textColor,
                            .paragraphStyle: paraStyle,
                        ]
                    )
                )
                if !isLast {
                    output.append(newline(font: bodyFont, paragraphStyle: paraStyle))
                }
            }
        }

        return output
    }

    /// Parses and renders a full Markdown string directly into a styled `NSAttributedString`
    /// covering headings, paragraphs, bold, italic, strikethrough, inline code, links,
    /// bullet/numbered lists, and monospace code blocks.
    public static func buildMarkdown(
        _ markdown: String,
        palette: PitchforkPalette,
        basePointSize: CGFloat = 15,
        cache: MarkdownRenderCache = .shared,
        entities: MarkdownEntityLookup = .empty
    ) -> NSAttributedString {
        let paletteSig = palette.isDark ? "dark" : "light"
        let blocks = cache.blocks(
            for: markdown,
            fontSize: basePointSize,
            paletteSignature: paletteSig,
            entities: entities
        )
        let style = SelectableTextStyle.from(palette: palette, basePointSize: basePointSize)
        return buildFlowAttributedString(blocks: blocks, style: style)
    }

    /// Builds a monospace syntax-highlighted `NSAttributedString` for a fenced code block.
    public static func buildCode(
        raw: String,
        highlighted: AttributedString?,
        pointSize: CGFloat,
        palette: PitchforkPalette,
        lineSpacing: CGFloat = 1.5
    ) -> NSAttributedString {
        let font = UIFont.monospacedSystemFont(ofSize: pointSize, weight: .regular)
        let style = SelectableTextStyle.from(
            palette: palette,
            basePointSize: pointSize,
            codePointSize: pointSize,
            lineSpacing: lineSpacing,
            paragraphSpacing: 0
        )
        let paraStyle = makeParagraphStyle(
            lineSpacing: lineSpacing,
            alignment: .left,
            lineBreakMode: .byClipping
        )
        return convertInline(
            attributed: highlighted,
            rawFallback: raw,
            baseFont: font,
            style: style,
            paragraphStyle: paraStyle,
            isMonospaceBlock: true
        )
    }

    /// Builds a monospace diff `NSAttributedString` plus per-line background washes for
    /// edge-to-edge rendering inside `PitchforkSelectableUITextView`.
    public static func buildDiff(
        lines: [MarkdownDiffLine],
        pointSize: CGFloat,
        palette: PitchforkPalette
    ) -> (attributed: NSAttributedString, lineBackgrounds: [UIColor?]) {
        let font = UIFont.monospacedSystemFont(ofSize: pointSize, weight: .regular)
        let paraStyle = makeParagraphStyle(
            lineSpacing: 3,
            alignment: .left,
            lineBreakMode: .byClipping
        )
        let output = NSMutableAttributedString()
        var backgrounds: [UIColor?] = []
        backgrounds.reserveCapacity(lines.count)

        for (index, line) in lines.enumerated() {
            let fg: UIColor
            let bg: UIColor?
            switch line.kind {
            case .fileHeader:
                fg = UIColor(palette.inkSecondary)
                bg = UIColor(palette.surface.opacity(0.7))
            case .hunk:
                fg = UIColor(palette.accent)
                bg = UIColor(palette.accentSoft)
            case .addition:
                fg = UIColor(palette.positive)
                bg = UIColor(palette.positive.opacity(0.12))
            case .deletion:
                fg = UIColor(palette.danger)
                bg = UIColor(palette.danger.opacity(0.12))
            case .context:
                fg = UIColor(palette.inkSecondary)
                bg = nil
            }
            backgrounds.append(bg)
            let isLast = index == lines.count - 1
            let rawLine = line.text.isEmpty ? " " : line.text
            let text = rawLine + (isLast ? "" : "\n")
            output.append(
                NSAttributedString(
                    string: text,
                    attributes: [
                        .font: font,
                        .foregroundColor: fg,
                        .paragraphStyle: paraStyle,
                    ]
                )
            )
        }

        return (output, backgrounds)
    }

    public static func headingUIFont(for level: Int, basePointSize: CGFloat) -> UIFont {
        switch level {
        case 1: return UIFont.systemFont(ofSize: basePointSize + 5, weight: .bold)
        case 2: return UIFont.systemFont(ofSize: basePointSize + 3, weight: .bold)
        case 3: return UIFont.systemFont(ofSize: basePointSize + 1, weight: .semibold)
        default: return UIFont.systemFont(ofSize: basePointSize, weight: .semibold)
        }
    }

    private static func headingTopSpacing(for level: Int) -> CGFloat {
        switch level {
        case 1: return 10
        case 2: return 8
        case 3: return 6
        default: return 4
        }
    }

    public static func makeParagraphStyle(
        lineSpacing: CGFloat = 2,
        paragraphSpacing: CGFloat = 0,
        paragraphSpacingBefore: CGFloat = 0,
        alignment: NSTextAlignment = .left,
        lineBreakMode: NSLineBreakMode = .byWordWrapping,
        firstLineHeadIndent: CGFloat = 0,
        headIndent: CGFloat = 0,
        tabLocation: CGFloat? = nil
    ) -> NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.lineSpacing = lineSpacing
        style.paragraphSpacing = paragraphSpacing
        style.paragraphSpacingBefore = paragraphSpacingBefore
        style.alignment = alignment
        style.lineBreakMode = lineBreakMode
        style.firstLineHeadIndent = firstLineHeadIndent
        style.headIndent = headIndent
        if let tabLocation {
            style.tabStops = [NSTextTab(textAlignment: .left, location: tabLocation)]
            style.defaultTabInterval = tabLocation
        }
        return style
    }

    private static func fontWithTraits(base: UIFont, bold: Bool, italic: Bool) -> UIFont {
        var traits = base.fontDescriptor.symbolicTraits
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        guard traits != base.fontDescriptor.symbolicTraits,
              let descriptor = base.fontDescriptor.withSymbolicTraits(traits) else {
            return base
        }
        return UIFont(descriptor: descriptor, size: base.pointSize)
    }

    private static func newline(font: UIFont, paragraphStyle: NSParagraphStyle) -> NSAttributedString {
        NSAttributedString(
            string: "\n",
            attributes: [
                .font: font,
                .paragraphStyle: paragraphStyle,
            ]
        )
    }
}

private extension SelectableTextStyle {
    var isDarkGuess: Bool {
        var white: CGFloat = 0
        var alpha: CGFloat = 0
        if textColor.getWhite(&white, alpha: &alpha) {
            return white > 0.5
        }
        var r: CGFloat = 0
        var g: CGFloat = 0
        var b: CGFloat = 0
        if textColor.getRed(&r, green: &g, blue: &b, alpha: &alpha) {
            return (0.299 * r + 0.587 * g + 0.114 * b) > 0.5
        }
        return true
    }
}

// MARK: - Native UIKit UITextView Subclass

/// Read-only `UITextView` configured for native iOS word and line range text selection
/// with zero scroll interference, optional edge-to-edge diff line background washes,
/// and non-clobbering attributed text updates.
@MainActor
public final class PitchforkSelectableUITextView: UITextView {
    /// Optional per-line background washes drawn behind TextKit 2 layout fragments (used by diffs).
    public var lineBackgroundColors: [UIColor?] = [] {
        didSet {
            if oldValue != lineBackgroundColors {
                setNeedsDisplay()
            }
        }
    }

    /// Counts explicit content reassignments performed by `SelectableTextView` (used by tests).
    var attributedTextAssignmentCount: Int = 0

    public override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        configureDefaults()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    private func configureDefaults() {
        isEditable = false
        isSelectable = true
        isScrollEnabled = false
        backgroundColor = .clear
        textContainerInset = .zero
        textContainer.lineFragmentPadding = 0
        textContainer.widthTracksTextView = true
        contentInsetAdjustmentBehavior = .never
        // Empty dict lets per-run NSAttributedString attributes govern both links and entity pills.
        linkTextAttributes = [:]
        clipsToBounds = false
        setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        setContentHuggingPriority(.defaultHigh, for: .vertical)
    }

    public override func draw(_ rect: CGRect) {
        if !lineBackgroundColors.isEmpty, let textLayoutManager {
            let insetTop = textContainerInset.top
            let fillWidth = max(bounds.width, rect.maxX)
            var lineIndex = 0
            textLayoutManager.enumerateTextLayoutFragments(
                from: textLayoutManager.documentRange.location,
                options: [.ensuresLayout]
            ) { fragment in
                if lineIndex < self.lineBackgroundColors.count,
                   let bg = self.lineBackgroundColors[lineIndex] {
                    let frame = fragment.layoutFragmentFrame
                    let band = CGRect(
                        x: 0,
                        y: frame.minY + insetTop,
                        width: fillWidth,
                        height: frame.height
                    )
                    if band.intersects(rect) {
                        bg.setFill()
                        UIRectFillUsingBlendMode(band, .normal)
                    }
                }
                lineIndex += 1
                return true
            }
        }
        super.draw(rect)
    }
}

// MARK: - SwiftUI UIViewRepresentable Wrapper

/// Zero-dependency Swift 6 `UIViewRepresentable` over `UITextView` enabling native iOS
/// word and line range text selection across chat messages, code blocks, Pages, and
/// Inbox / Worker details.
///
/// Stability guarantees:
/// - Never mutates `@State` or `@Binding` inside `updateUIView` or `sizeThatFits`.
/// - Only reassigns `attributedText` when the content or style actually changes, preserving
///   active iOS selection handles (`selectedRange`) across streaming ticks and parent re-renders.
/// - Disables internal scrolling so outer `ScrollView` / `LazyVStack` scrolling and swipe-back
///   gestures stay completely unblocked.
@MainActor
public struct SelectableTextView: UIViewRepresentable {
    public let attributedText: NSAttributedString
    public let wrapsLines: Bool
    public let fillsProposedWidth: Bool
    public let textContainerInset: UIEdgeInsets
    public let lineBackgroundColors: [UIColor?]
    public let dataDetectorTypes: UIDataDetectorTypes
    public let tintColor: UIColor?
    public let contentKey: String?
    public let canHandleURL: ((URL) -> Bool)?
    public let onOpenURL: ((URL) -> Bool)?
    public let onReply: (() -> Void)?
    public let onCopyAll: (() -> Void)?
    public let onQuoteSelection: ((String) -> Void)?
    public let onReactSelection: ((EmojiReactionItem, String) -> Void)?
    public let quickReactions: [EmojiReactionItem]

    public init(
        attributedText: NSAttributedString,
        wrapsLines: Bool = true,
        fillsProposedWidth: Bool = true,
        textContainerInset: UIEdgeInsets = .zero,
        lineBackgroundColors: [UIColor?] = [],
        dataDetectorTypes: UIDataDetectorTypes = [],
        tintColor: UIColor? = nil,
        contentKey: String? = nil,
        canHandleURL: ((URL) -> Bool)? = nil,
        onOpenURL: ((URL) -> Bool)? = nil,
        onReply: (() -> Void)? = nil,
        onCopyAll: (() -> Void)? = nil,
        onQuoteSelection: ((String) -> Void)? = nil,
        onReactSelection: ((EmojiReactionItem, String) -> Void)? = nil,
        quickReactions: [EmojiReactionItem] = []
    ) {
        self.attributedText = attributedText
        self.wrapsLines = wrapsLines
        self.fillsProposedWidth = fillsProposedWidth
        self.textContainerInset = textContainerInset
        self.lineBackgroundColors = lineBackgroundColors
        self.dataDetectorTypes = dataDetectorTypes
        self.tintColor = tintColor
        self.contentKey = contentKey
        self.canHandleURL = canHandleURL
        self.onOpenURL = onOpenURL
        self.onReply = onReply
        self.onCopyAll = onCopyAll
        self.onQuoteSelection = onQuoteSelection
        self.onReactSelection = onReactSelection
        self.quickReactions = quickReactions
    }

    /// Convenience initializer for plain selectable text (user bubbles, paths, comments, raw code).
    public init(
        text: String,
        font: UIFont,
        textColor: UIColor,
        lineSpacing: CGFloat = 2,
        alignment: NSTextAlignment = .left,
        wrapsLines: Bool = true,
        fillsProposedWidth: Bool = true,
        textContainerInset: UIEdgeInsets = .zero,
        dataDetectorTypes: UIDataDetectorTypes = [],
        tintColor: UIColor? = nil,
        contentKey: String? = nil,
        onOpenURL: ((URL) -> Bool)? = nil,
        onReply: (() -> Void)? = nil,
        onCopyAll: (() -> Void)? = nil,
        onQuoteSelection: ((String) -> Void)? = nil,
        onReactSelection: ((EmojiReactionItem, String) -> Void)? = nil,
        quickReactions: [EmojiReactionItem] = []
    ) {
        let attr: NSAttributedString
        if let contentKey {
            attr = SelectableAttributedTextBuilder.cachedPlainText(
                cacheKey: contentKey,
                text: text,
                font: font,
                textColor: textColor,
                lineSpacing: lineSpacing,
                alignment: alignment,
                wrapsLines: wrapsLines
            )
        } else {
            let paraStyle = SelectableAttributedTextBuilder.makeParagraphStyle(
                lineSpacing: lineSpacing,
                alignment: alignment,
                lineBreakMode: wrapsLines ? .byWordWrapping : .byClipping
            )
            attr = NSAttributedString(
                string: text,
                attributes: [
                    .font: font,
                    .foregroundColor: textColor,
                    .paragraphStyle: paraStyle,
                ]
            )
        }
        self.init(
            attributedText: attr,
            wrapsLines: wrapsLines,
            fillsProposedWidth: fillsProposedWidth,
            textContainerInset: textContainerInset,
            dataDetectorTypes: dataDetectorTypes,
            tintColor: tintColor,
            contentKey: contentKey,
            onOpenURL: onOpenURL,
            onReply: onReply,
            onCopyAll: onCopyAll,
            onQuoteSelection: onQuoteSelection,
            onReactSelection: onReactSelection,
            quickReactions: quickReactions
        )
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    public func makeUIView(context: Context) -> PitchforkSelectableUITextView {
        let view = PitchforkSelectableUITextView()
        view.delegate = context.coordinator
        applyConfiguration(to: view, coordinator: context.coordinator)
        return view
    }

    public func updateUIView(_ uiView: PitchforkSelectableUITextView, context: Context) {
        context.coordinator.parent = self
        applyConfiguration(to: uiView, coordinator: context.coordinator)
    }

    public func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: PitchforkSelectableUITextView,
        context: Context
    ) -> CGSize? {
        measureSize(for: uiView, proposedWidth: proposal.width, coordinator: context.coordinator)
    }

    func measureSize(
        for uiView: PitchforkSelectableUITextView,
        proposedWidth: CGFloat?,
        coordinator: Coordinator? = nil
    ) -> CGSize {
        let inset = uiView.textContainerInset
        let cacheKey = coordinator.map { coord in
            SelectableTextSizeCacheKey(
                contentKey: contentKey ?? "#gen:\(coord.contentGeneration)",
                proposedWidth: proposedWidth,
                wrapsLines: wrapsLines,
                fillsProposedWidth: fillsProposedWidth,
                insetTop: inset.top,
                insetLeft: inset.left,
                insetBottom: inset.bottom,
                insetRight: inset.right
            )
        }
        if let coordinator, let cacheKey, let cached = coordinator.cachedSize(for: cacheKey) {
            return cached
        }

        coordinator?.measurementCallCount += 1
        let horizontalInset = inset.left + inset.right
        let verticalInset = inset.top + inset.bottom
        let containerWidth = SelectableTextSizing.textContainerWidth(
            proposedWidth: proposedWidth,
            horizontalInset: horizontalInset,
            wrapsLines: wrapsLines
        )

        if abs(uiView.textContainer.size.width - containerWidth) > 0.5
            || uiView.textContainer.size.height < 1_000_000 {
            uiView.textContainer.size = CGSize(width: containerWidth, height: .greatestFiniteMagnitude)
        }
        if let textLayoutManager = uiView.textLayoutManager {
            textLayoutManager.ensureLayout(for: textLayoutManager.documentRange)
        }

        let measured: CGSize
        if wrapsLines && fillsProposedWidth, let proposedWidth, proposedWidth.isFinite, proposedWidth > 0 {
            measured = uiView.sizeThatFits(CGSize(width: proposedWidth, height: .greatestFiniteMagnitude))
        } else {
            // Compute tight glyph bounds so shrink-wrapped user bubbles, table cells,
            // and horizontally scrolling code blocks never reserve excessive trailing space.
            let textSize = uiView.attributedText?.boundingRect(
                with: CGSize(width: containerWidth, height: .greatestFiniteMagnitude),
                options: [.usesLineFragmentOrigin, .usesFontLeading],
                context: nil
            ).size ?? .zero
            let fitSize = uiView.sizeThatFits(CGSize(width: containerWidth + horizontalInset, height: .greatestFiniteMagnitude))
            let widthBuffer: CGFloat = wrapsLines ? 2 : 4
            measured = CGSize(
                width: textSize.width + horizontalInset + widthBuffer,
                height: max(textSize.height + verticalInset, fitSize.height)
            )
        }

        let resolved = SelectableTextSizing.resolvedSize(
            measuredSize: measured,
            proposedWidth: proposedWidth,
            verticalInset: verticalInset,
            wrapsLines: wrapsLines,
            fillsProposedWidth: fillsProposedWidth
        )
        if let coordinator, let cacheKey {
            coordinator.storeSize(resolved, for: cacheKey)
        }
        return resolved
    }

    func applyConfiguration(
        to uiView: PitchforkSelectableUITextView,
        coordinator: Coordinator
    ) {
        if uiView.isEditable {
            uiView.isEditable = false
        }
        if !uiView.isSelectable {
            uiView.isSelectable = true
        }
        if uiView.isScrollEnabled {
            uiView.isScrollEnabled = false
        }
        if uiView.textContainer.widthTracksTextView != wrapsLines {
            uiView.textContainer.widthTracksTextView = wrapsLines
        }
        let targetBreakMode: NSLineBreakMode = wrapsLines ? .byWordWrapping : .byClipping
        if uiView.textContainer.lineBreakMode != targetBreakMode {
            uiView.textContainer.lineBreakMode = targetBreakMode
        }
        if uiView.textContainerInset != textContainerInset {
            uiView.textContainerInset = textContainerInset
        }
        if uiView.dataDetectorTypes != dataDetectorTypes {
            uiView.dataDetectorTypes = dataDetectorTypes
        }
        if let tintColor, uiView.tintColor != tintColor {
            uiView.tintColor = tintColor
        }
        if uiView.lineBackgroundColors != lineBackgroundColors {
            uiView.lineBackgroundColors = lineBackgroundColors
        }

        let signatureMatches: Bool
        if let contentKey, let lastKey = coordinator.lastContentKey {
            signatureMatches = (lastKey == contentKey)
        } else if let lastAttributed = coordinator.lastAttributedText {
            signatureMatches = lastAttributed.isEqual(to: attributedText)
        } else {
            signatureMatches = false
        }

        guard !signatureMatches else {
            // Content and style are unchanged — keep active selectedRange and handles intact.
            return
        }

        let previousRange = uiView.selectedRange
        let previousText = uiView.attributedText?.string ?? ""
        let nextText = attributedText.string

        uiView.attributedText = attributedText
        uiView.attributedTextAssignmentCount += 1
        coordinator.lastAttributedText = attributedText
        coordinator.lastContentKey = contentKey
        coordinator.contentGeneration &+= 1
        coordinator.resetSizeCache()

        // If streaming appended new text while the user had a range selected in the prefix,
        // keep that exact selection range alive.
        if previousRange.length > 0,
           previousRange.location + previousRange.length <= nextText.utf16.count,
           nextText.hasPrefix(previousText) {
            uiView.selectedRange = previousRange
        }
        uiView.invalidateIntrinsicContentSize()
    }

    @MainActor
    public final class Coordinator: NSObject, UITextViewDelegate {
        private static let maxSizeCacheEntries = 8

        var parent: SelectableTextView
        var lastAttributedText: NSAttributedString?
        var lastContentKey: String?
        var contentGeneration: Int = 0
        var measurementCallCount: Int = 0
        var sizeCacheHitCount: Int = 0

        private var sizeCache: [SelectableTextSizeCacheKey: CGSize] = [:]
        private var sizeCacheOrder: [SelectableTextSizeCacheKey] = []

        init(parent: SelectableTextView) {
            self.parent = parent
        }

        func cachedSize(for key: SelectableTextSizeCacheKey) -> CGSize? {
            guard let hit = sizeCache[key] else { return nil }
            sizeCacheHitCount += 1
            if let idx = sizeCacheOrder.firstIndex(of: key), idx != sizeCacheOrder.count - 1 {
                sizeCacheOrder.remove(at: idx)
                sizeCacheOrder.append(key)
            }
            return hit
        }

        func storeSize(_ size: CGSize, for key: SelectableTextSizeCacheKey) {
            sizeCache[key] = size
            if let idx = sizeCacheOrder.firstIndex(of: key) {
                sizeCacheOrder.remove(at: idx)
            }
            sizeCacheOrder.append(key)
            while sizeCacheOrder.count > Self.maxSizeCacheEntries {
                let oldest = sizeCacheOrder.removeFirst()
                sizeCache.removeValue(forKey: oldest)
            }
        }

        func resetSizeCache() {
            sizeCache.removeAll(keepingCapacity: true)
            sizeCacheOrder.removeAll(keepingCapacity: true)
        }

        public func textView(
            _ textView: UITextView,
            primaryActionFor textItem: UITextItem,
            defaultAction: UIAction
        ) -> UIAction? {
            if case .link(let url) = textItem.content,
               let onOpenURL = parent.onOpenURL {
                let claimsURL = parent.canHandleURL?(url) ?? (MarkdownEntityKind.parse(url: url) != nil)
                if claimsURL {
                    return UIAction { _ in
                        _ = onOpenURL(url)
                    }
                }
            }
            return defaultAction
        }

        public func textView(
            _ textView: UITextView,
            editMenuForTextIn range: NSRange,
            suggestedActions: [UIMenuElement]
        ) -> UIMenu? {
            var extras: [UIMenuElement] = []
            let selectedSnippet: String = {
                guard range.length > 0,
                      let fullText = textView.text as NSString?,
                      range.location + range.length <= fullText.length else {
                    return ""
                }
                return fullText.substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
            }()

            if !selectedSnippet.isEmpty, let onQuoteSelection = parent.onQuoteSelection {
                extras.append(
                    UIAction(
                        title: "Quote Selection",
                        image: UIImage(systemName: "text.quote")
                    ) { _ in
                        onQuoteSelection(selectedSnippet)
                    }
                )
            }
            if !selectedSnippet.isEmpty,
               let onReactSelection = parent.onReactSelection,
               !parent.quickReactions.isEmpty {
                let reactionActions = parent.quickReactions.map { item in
                    UIAction(title: item.text) { _ in
                        onReactSelection(item, selectedSnippet)
                    }
                }
                extras.append(
                    UIMenu(
                        title: "React",
                        image: UIImage(systemName: "face.smiling"),
                        children: reactionActions
                    )
                )
            }
            if let onReply = parent.onReply {
                extras.append(
                    UIAction(
                        title: "Reply",
                        image: UIImage(systemName: "arrowshape.turn.up.left")
                    ) { _ in
                        onReply()
                    }
                )
            }
            if let onCopyAll = parent.onCopyAll {
                extras.append(
                    UIAction(
                        title: "Copy Message",
                        image: UIImage(systemName: "doc.on.doc")
                    ) { _ in
                        onCopyAll()
                    }
                )
            }
            guard !extras.isEmpty else {
                return UIMenu(children: suggestedActions)
            }
            let inlineMenu = UIMenu(options: .displayInline, children: extras)
            return UIMenu(children: suggestedActions + [inlineMenu])
        }
    }
}
#endif
