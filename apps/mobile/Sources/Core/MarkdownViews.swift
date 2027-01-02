import Foundation
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Shared Block-Level Markdown Renderer
/// Renders cached Markdown blocks (headings, GFM tables, code fences, blockquotes, lists,
/// horizontal rules, and inline paragraphs) across Chat, Threads, Pages, Wiki, and Approvals.
struct MarkdownTextView: View, Equatable {
    nonisolated static func == (lhs: MarkdownTextView, rhs: MarkdownTextView) -> Bool {
        lhs.markdown == rhs.markdown
    }

    let markdown: String
    var onOpenPage: ((String, String) -> Void)? = nil
    var onOpenDesign: ((String, String, String?) -> Void)? = nil
    var onOpenTopic: ((String, String) -> Void)? = nil
    var onOpenThread: ((String) -> Void)? = nil
    var onBeforeEntityNavigation: (() -> Void)? = nil
    var onReply: (() -> Void)? = nil
    var onCopyAll: (() -> Void)? = nil
    var onQuoteSelection: ((String) -> Void)? = nil
    var onReactSelection: ((EmojiReactionItem, String) -> Void)? = nil
    var quickReactions: [EmojiReactionItem] = []
    var sourceEntryId: String? = nil
    var sourceSeq: Int? = nil
    var cache: MarkdownRenderCache = .shared
    @Environment(PitchforkStore.self) private var store: PitchforkStore?
    @Environment(DuoNavigationCoordinator.self) private var duoNav: DuoNavigationCoordinator?
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.shellPosture) private var posture

    private var paletteSignature: String {
        palette.isDark ? "dark" : "light"
    }

    private var cacheFontSize: CGFloat {
        ShellPanes.bodyPointSize(dynamicTypeSize)
    }

    private var basePointSize: CGFloat {
        max(13, cacheFontSize - 2)
    }

    private var captionPointSize: CGFloat {
        max(11, cacheFontSize - 5)
    }

    private var entityLookup: MarkdownEntityLookup {
        guard let store, MarkdownEntityLookup.mayContainEntityID(markdown) || InlineDirectives.mayContainInlineDirective(markdown) else {
            return .empty
        }
        return store.markdownEntityLookup
    }

    private enum BlockRenderSegment: Identifiable {
        case flow(id: Int, blocks: [MarkdownBlock])
        case standalone(MarkdownBlock)

        var id: String {
            switch self {
            case .flow(let id, _): return "flow-\(id)"
            case .standalone(let block): return "block-\(block.id)"
            }
        }
    }

    private func groupSegments(from blocks: [MarkdownBlock]) -> [BlockRenderSegment] {
        var segments: [BlockRenderSegment] = []
        var currentFlow: [MarkdownBlock] = []

        func flushFlow() {
            guard !currentFlow.isEmpty else { return }
            segments.append(.flow(id: currentFlow[0].id, blocks: currentFlow))
            currentFlow.removeAll(keepingCapacity: true)
        }

        for block in blocks {
            switch block.kind {
            case .paragraph, .heading, .list:
                currentFlow.append(block)
            case .code, .table, .blockquote, .callout, .details, .pageRef, .designEmbed, .visualEmbed, .audioEmbed, .htmlEmbed, .htmlEmbedPending, .mermaid, .horizontalRule:
                flushFlow()
                segments.append(.standalone(block))
            }
        }
        flushFlow()
        return segments
    }

    var body: some View {
        let cleaned = AskDirective.strip(from: cache.parsedNextDocument(for: markdown).cleanMarkdown)
        let entities = entityLookup
        let blocks = cache.blocks(
            for: cleaned,
            fontSize: basePointSize,
            paletteSignature: paletteSignature,
            entities: entities
        )
        let entityKey = entities.fingerprint(for: cleaned)
        let segments = groupSegments(from: blocks)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(segments) { segment in
                segmentView(segment, entityKey: entityKey)
            }
        }
        .tint(palette.link)
        .environment(\.openURL, OpenURLAction { url in
            handleEntityURL(url)
        })
    }

    @ViewBuilder
    private func segmentView(_ segment: BlockRenderSegment, entityKey: String) -> some View {
        switch segment {
        case .flow(_, let flowBlocks):
            #if canImport(UIKit)
            let flowRawKey = flowBlocks.map { block in
                "\(Self.blockCacheTag(for: block)):\(block.text)"
            }.joined(separator: "\u{1E}")
            let flowKey = "\(paletteSignature)|\(Int((basePointSize * 10).rounded()))|\(entityKey)|flow|\(flowRawKey)"
            let nsAttr = SelectableAttributedTextBuilder.cachedAttributedString(cacheKey: flowKey) {
                let style = SelectableTextStyle.from(
                    palette: palette,
                    basePointSize: basePointSize,
                    lineSpacing: 2.2,
                    paragraphSpacing: 8
                )
                return SelectableAttributedTextBuilder.buildFlowAttributedString(
                    blocks: flowBlocks,
                    style: style
                )
            }
            SelectableTextView(
                attributedText: nsAttr,
                wrapsLines: true,
                fillsProposedWidth: true,
                tintColor: UIColor(palette.accent),
                contentKey: flowKey,
                onOpenURL: { url in
                    isEntityURLHandled(url)
                },
                onReply: onReply,
                onCopyAll: onCopyAll,
                onQuoteSelection: onQuoteSelection,
                onReactSelection: onReactSelection,
                quickReactions: quickReactions
            )
            .frame(maxWidth: .infinity, alignment: .leading)
            #else
            VStack(alignment: .leading, spacing: 8) {
                ForEach(flowBlocks) { block in
                    blockView(block)
                }
            }
            #endif

        case .standalone(let block):
            blockView(block, entityKey: entityKey)
        }
    }

    private func handleEntityURL(_ url: URL) -> OpenURLAction.Result {
        guard MarkdownEntityKind.parse(url: url) != nil else {
            return .systemAction
        }
        return isEntityURLHandled(url) ? .handled : .discarded
    }

    private func isEntityURLHandled(_ url: URL) -> Bool {
        guard let parsed = MarkdownEntityKind.parse(url: url) else {
            return false
        }
        PitchforkHaptics.selection()
        let lookup = store?.markdownEntityLookup ?? .empty
        let resolvedTitle = lookup.resolvedTitle(kind: parsed.kind, id: parsed.id)
            ?? MarkdownEntityLookup.fallbackLabel(kind: parsed.kind, id: parsed.id)

        switch parsed.kind {
        case .thread:
            if let onOpenThread {
                onOpenThread(parsed.id)
            } else if let store {
                store.selectedThreadId = parsed.id
            } else {
                return false
            }
            return true

        case .page:
            onBeforeEntityNavigation?()
            if let onOpenPage {
                onOpenPage(parsed.id, resolvedTitle)
            } else if let store, let duoNav {
                routePitchforkEntity(
                    .page(id: parsed.id, title: resolvedTitle),
                    store: store,
                    duoNav: duoNav,
                    posture: posture
                )
            } else {
                return false
            }
            return true

        case .design:
            onBeforeEntityNavigation?()
            if let onOpenDesign {
                onOpenDesign(parsed.id, resolvedTitle, nil)
            } else if let store, let duoNav {
                routePitchforkEntity(
                    .design(id: parsed.id, title: resolvedTitle),
                    store: store,
                    duoNav: duoNav,
                    posture: posture
                )
            } else {
                return false
            }
            return true

        case .topic:
            onBeforeEntityNavigation?()
            if let onOpenTopic {
                onOpenTopic(parsed.id, resolvedTitle)
            } else if let store, let duoNav {
                routePitchforkEntity(
                    .topic(id: parsed.id, title: resolvedTitle),
                    store: store,
                    duoNav: duoNav,
                    posture: posture
                )
            } else {
                return false
            }
            return true
        }
    }

    @ViewBuilder
    private func blockView(_ block: MarkdownBlock, entityKey: String = "") -> some View {
        switch block.kind {
        case .paragraph(let text, let attributed):
            inlineText(raw: text, attributed: attributed)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)

        case .heading(let level, let text, let attributed):
            inlineText(raw: text, attributed: attributed)
                .font(headingFont(for: level))
                .foregroundStyle(palette.ink)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, headingTopPadding(for: level))

        case .code(let language, let text, let highlighted):
            let shape = RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
            VStack(alignment: .leading, spacing: 0) {
                if !language.isEmpty {
                    HStack {
                        Text(language.lowercased())
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(palette.inkMuted)
                        Spacer()
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(palette.surface.opacity(0.6))
                    .overlay(alignment: .bottom) {
                        Rectangle().fill(palette.line).frame(height: 0.5)
                    }
                }
                if MarkdownRenderCache.isDiffLanguage(language) {
                    MarkdownDiffCodeView(text: text)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        #if canImport(UIKit)
                        let codePointSize = max(11, captionPointSize)
                        let codeKey = "\(paletteSignature)|\(Int((codePointSize * 10).rounded()))|code|\(language)|\(text)"
                        let nsCode = SelectableAttributedTextBuilder.cachedCodeAttributedString(
                            cacheKey: codeKey,
                            raw: text,
                            highlighted: highlighted,
                            pointSize: codePointSize,
                            palette: palette,
                            lineSpacing: 1.5
                        )
                        SelectableTextView(
                            attributedText: nsCode,
                            wrapsLines: false,
                            fillsProposedWidth: false,
                            textContainerInset: UIEdgeInsets(top: 10, left: 10, bottom: 10, right: 10),
                            tintColor: UIColor(palette.accent),
                            contentKey: codeKey,
                            onReply: onReply,
                            onCopyAll: onCopyAll
                        )
                        #else
                        codeText(raw: text, highlighted: highlighted)
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                            .padding(10)
                        #endif
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .background(palette.bgElevated, in: shape)
            .clipShape(shape)
            .overlay(shape.strokeBorder(palette.lineStrong, lineWidth: 0.5))

        case .table(let table):
            MarkdownTableView(table: table)

        case .blockquote(let text, let attributed):
            HStack(alignment: .top, spacing: 10) {
                Rectangle()
                    .fill(palette.lineStrong)
                    .frame(width: 1.5)
                #if canImport(UIKit)
                let quoteKey = "\(paletteSignature)|\(Int((basePointSize * 10).rounded()))|\(entityKey)|quote|\(text)"
                let quoteNS = SelectableAttributedTextBuilder.cachedAttributedString(cacheKey: quoteKey) {
                    let quoteStyle = SelectableTextStyle.from(
                        palette: palette,
                        basePointSize: basePointSize,
                        textColorOverride: palette.inkSecondary,
                        lineSpacing: 2.2,
                        paragraphSpacing: 0
                    )
                    return SelectableAttributedTextBuilder.convertInline(
                        attributed: attributed,
                        rawFallback: text,
                        baseFont: UIFont.systemFont(ofSize: basePointSize, weight: .regular),
                        style: quoteStyle
                    )
                }
                SelectableTextView(
                    attributedText: quoteNS,
                    wrapsLines: true,
                    fillsProposedWidth: true,
                    tintColor: UIColor(palette.accent),
                    contentKey: quoteKey,
                    onOpenURL: { url in isEntityURLHandled(url) },
                    onReply: onReply,
                    onCopyAll: onCopyAll,
                    onQuoteSelection: onQuoteSelection,
                    onReactSelection: onReactSelection,
                    quickReactions: quickReactions
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 1)
                #else
                inlineText(raw: text, attributed: attributed)
                    .font(.subheadline)
                    .foregroundStyle(palette.inkSecondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 1)
                #endif
            }
            .padding(.vertical, 2)
            .fixedSize(horizontal: false, vertical: true)

        case .callout(let kind, let text, let attributed):
            let tint = calloutColor(for: kind)
            let fill = calloutSurfaceFill(for: kind)
            let border = calloutBorderColor(for: kind)
            let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 5) {
                    Image(systemName: kind.symbolName)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(tint)
                    Text(kind.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tint)
                }
                if !text.isEmpty {
                    #if canImport(UIKit)
                    let calloutKey = "\(paletteSignature)|\(Int((basePointSize * 10).rounded()))|\(entityKey)|callout|\(text)"
                    let calloutNS = SelectableAttributedTextBuilder.cachedAttributedString(cacheKey: calloutKey) {
                        let calloutStyle = SelectableTextStyle.from(
                            palette: palette,
                            basePointSize: basePointSize,
                            lineSpacing: 2.2,
                            paragraphSpacing: 0
                        )
                        return SelectableAttributedTextBuilder.convertInline(
                            attributed: attributed,
                            rawFallback: text,
                            baseFont: UIFont.systemFont(ofSize: basePointSize, weight: .regular),
                            style: calloutStyle
                        )
                    }
                    SelectableTextView(
                        attributedText: calloutNS,
                        wrapsLines: true,
                        fillsProposedWidth: true,
                        tintColor: UIColor(palette.accent),
                        contentKey: calloutKey,
                        onOpenURL: { url in isEntityURLHandled(url) },
                        onReply: onReply,
                        onCopyAll: onCopyAll,
                        onQuoteSelection: onQuoteSelection,
                        onReactSelection: onReactSelection,
                        quickReactions: quickReactions
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                    #else
                    inlineText(raw: text, attributed: attributed)
                        .font(.subheadline)
                        .foregroundStyle(palette.ink)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    #endif
                }
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(fill, in: shape)
            .overlay(shape.strokeBorder(border, lineWidth: 0.75))
            .fixedSize(horizontal: false, vertical: true)

        case .details(let summary, let body):
            MarkdownDetailsCardView(
                summary: summary,
                bodyMarkdown: body,
                onOpenPage: onOpenPage,
                onOpenDesign: onOpenDesign,
                onOpenTopic: onOpenTopic,
                onOpenThread: onOpenThread,
                onBeforeEntityNavigation: onBeforeEntityNavigation
            )

        case .pageRef(let id, let title, let subtitle):
            MarkdownPageRefCardView(id: id, explicitTitle: title, subtitle: subtitle, onOpenPage: onOpenPage)

        case .designEmbed(let directive):
            MarkdownDesignEmbedCardView(directive: directive, onOpenDesign: onOpenDesign)

        case .visualEmbed(let directive):
            VisualProofCardView(
                directive: directive,
                sourceEntryId: sourceEntryId,
                sourceSeq: sourceSeq
            )

        case .audioEmbed(let directive):
            AudioClipCardView(directive: directive)

        case .htmlEmbed(let html):
            MarkdownHTMLEmbedCardView(html: html)

        case .htmlEmbedPending:
            MarkdownHTMLEmbedPendingView()

        case .mermaid(let source):
            MermaidDiagramCardView(source: source)

        case .list(let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(items) { item in
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(item.marker)
                            .font(item.isOrdered ? .subheadline.monospacedDigit() : .subheadline.weight(.medium))
                            .foregroundStyle(palette.inkMuted)
                            .frame(minWidth: item.isOrdered ? 20 : 12, alignment: item.isOrdered ? .trailing : .center)
                        inlineText(raw: item.text, attributed: item.attributed)
                            .font(.subheadline)
                            .foregroundStyle(palette.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.leading, CGFloat(item.indentLevel) * 14)
                }
            }

        case .horizontalRule:
            Divider()
                .overlay(palette.line)
                .padding(.vertical, 4)
        }
    }

    private func inlineText(raw: String, attributed: AttributedString?) -> Text {
        if let attributed {
            return Text(attributed)
        }
        return Text(raw)
    }

    private func codeText(raw: String, highlighted: AttributedString?) -> Text {
        if let highlighted {
            return Text(highlighted)
        }
        return Text(raw)
    }

    private func calloutColor(for kind: MarkdownCalloutKind) -> Color {
        switch kind {
        case .note: return palette.inkSecondary
        case .tip: return palette.inkSecondary
        case .important: return palette.accent
        case .warning: return palette.warning
        case .caution: return palette.danger
        case .action: return palette.accent
        }
    }

    private func calloutSurfaceFill(for kind: MarkdownCalloutKind) -> Color {
        switch kind {
        case .action:
            return palette.accent.opacity(0.11)
        case .warning:
            return palette.warning.opacity(0.11)
        case .caution:
            return palette.danger.opacity(0.11)
        case .note, .tip, .important:
            return palette.elevatedCardFill
        }
    }

    private func calloutBorderColor(for kind: MarkdownCalloutKind) -> Color {
        switch kind {
        case .action:
            return palette.accent.opacity(0.24)
        case .warning:
            return palette.warning.opacity(0.24)
        case .caution:
            return palette.danger.opacity(0.24)
        case .note, .tip, .important:
            return palette.elevatedCardBorder
        }
    }

    private func headingFont(for level: Int) -> Font {
        switch level {
        case 1: return .system(size: basePointSize + 5, weight: .bold)
        case 2: return .system(size: basePointSize + 3, weight: .bold)
        case 3: return .system(size: basePointSize + 1, weight: .semibold)
        default: return .system(size: basePointSize, weight: .semibold)
        }
    }

    private func headingTopPadding(for level: Int) -> CGFloat {
        switch level {
        case 1: return 6
        case 2: return 5
        case 3: return 4
        default: return 2
        }
    }

    static func blockCacheTag(for block: MarkdownBlock) -> String {
        switch block.kind {
        case .paragraph: return "p"
        case .heading(let level, _, _): return "h\(level)"
        case .list(let items):
            let markers = items.map { "\($0.indentLevel):\($0.marker)" }.joined(separator: ",")
            return "l[\(markers)]"
        case .code(let language, _, _): return "c:\(language)"
        case .table: return "t"
        case .blockquote: return "bq"
        case .callout(let kind, _, _): return "co:\(kind.rawValue)"
        case .details: return "d"
        case .pageRef(let id, _, _): return "pg:\(id)"
        case .designEmbed(let directive): return "dsn:\(directive.id)"
        case .visualEmbed(let directive): return "vis:\(directive.cacheSignature)"
        case .audioEmbed(let directive): return "aud:\(directive.cacheSignature)"
        case .htmlEmbed: return "html"
        case .htmlEmbedPending: return "htmlp"
        case .mermaid(let source): return "mmd:\(source)"
        case .horizontalRule: return "hr"
        }
    }
}

// MARK: - Collapsible Disclosure, Diff Code, and Inline Page Cards

/// Quiet, borderless collapsible disclosure (`<details><summary>...</summary>...</details>`).
/// Collapsed by default with zero outer card box so it recedes against callouts and page tiles;
/// inner Markdown is parsed and cached lazily on expand behind a neutral hairline guide.
struct MarkdownDetailsCardView: View {
    let summary: String
    let bodyMarkdown: String
    var onOpenPage: ((String, String) -> Void)? = nil
    var onOpenDesign: ((String, String, String?) -> Void)? = nil
    var onOpenTopic: ((String, String) -> Void)? = nil
    var onOpenThread: ((String) -> Void)? = nil
    var onBeforeEntityNavigation: (() -> Void)? = nil

    @State private var isExpanded = false
    @Environment(PitchforkStore.self) private var store: PitchforkStore?
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var paletteSignature: String {
        palette.isDark ? "dark" : "light"
    }

    private var summaryFontSize: CGFloat {
        max(12, ShellPanes.bodyPointSize(dynamicTypeSize) - 4)
    }

    private var summaryEntities: MarkdownEntityLookup {
        guard let store, MarkdownEntityLookup.mayContainEntityID(summary) || InlineDirectives.mayContainInlineDirective(summary) else {
            return .empty
        }
        return store.markdownEntityLookup
    }

    var body: some View {
        let attributedSummary = MarkdownRenderCache.shared.attributedInline(
            for: summary,
            fontSize: summaryFontSize,
            paletteSignature: paletteSignature,
            entities: summaryEntities
        )
        let plainSummary = String(attributedSummary.characters)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                PitchforkHaptics.selection()
                withAnimation(.easeInOut(duration: 0.2)) {
                    isExpanded.toggle()
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                        .rotationEffect(.degrees(isExpanded ? 90 : 0))
                        .frame(width: 10)
                    Text(attributedSummary)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 2)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(plainSummary.isEmpty ? summary : plainSummary)
            .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
            .accessibilityHint(isExpanded ? "Collapses section" : "Expands section")

            if isExpanded && !bodyMarkdown.isEmpty {
                HStack(alignment: .top, spacing: 0) {
                    Rectangle()
                        .fill(palette.lineStrong)
                        .frame(width: 1)
                    MarkdownTextView(
                        markdown: bodyMarkdown,
                        onOpenPage: onOpenPage,
                        onOpenDesign: onOpenDesign,
                        onOpenTopic: onOpenTopic,
                        onOpenThread: onOpenThread,
                        onBeforeEntityNavigation: onBeforeEntityNavigation
                    )
                        .padding(.leading, 14)
                        .padding(.trailing, 4)
                        .padding(.vertical, 4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, 6)
                .padding(.top, 2)
                .padding(.bottom, 6)
                .transition(.opacity)
            }
        }
        .accessibilityElement(children: .contain)
    }
}

/// Horizontally scrollable monospace diff view for fenced `diff` / `patch` blocks.
/// Reads pre-classified lines from `MarkdownRenderCache` and matches `UnifiedDiffView` washes.
struct MarkdownDiffCodeView: View {
    let text: String
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var captionPointSize: CGFloat {
        max(11, ShellPanes.bodyPointSize(dynamicTypeSize) - 5)
    }

    var body: some View {
        let lines = MarkdownRenderCache.shared.diffLines(for: text)
        ScrollView(.horizontal, showsIndicators: true) {
            #if canImport(UIKit)
            let sig = palette.isDark ? "dark" : "light"
            let key = "\(sig)|\(Int((captionPointSize * 10).rounded()))|diff|\(text)"
            let diff = SelectableAttributedTextBuilder.cachedDiff(
                cacheKey: key,
                lines: lines,
                pointSize: captionPointSize,
                palette: palette
            )
            SelectableTextView(
                attributedText: diff.attributed,
                wrapsLines: false,
                fillsProposedWidth: false,
                textContainerInset: UIEdgeInsets(top: 6, left: 10, bottom: 6, right: 10),
                lineBackgroundColors: diff.lineBackgrounds,
                tintColor: UIColor(palette.accent),
                contentKey: key
            )
            #else
            VStack(alignment: .leading, spacing: 0) {
                ForEach(lines) { line in
                    let style = lineStyle(line.kind)
                    Text(line.text.isEmpty ? " " : line.text)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(style.fg)
                        .textSelection(.enabled)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(style.bg)
                }
            }
            .padding(.vertical, 6)
            #endif
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func lineStyle(_ kind: MarkdownDiffLineKind) -> (fg: Color, bg: Color) {
        switch kind {
        case .fileHeader:
            return (palette.inkSecondary, palette.surface.opacity(0.7))
        case .hunk:
            return (palette.accent, palette.accentSoft)
        case .addition:
            return (palette.positive, palette.positive.opacity(0.12))
        case .deletion:
            return (palette.danger, palette.danger.opacity(0.12))
        case .context:
            return (palette.inkSecondary, Color.clear)
        }
    }
}

/// Elevated tactile document attachment tile rendered for standalone
/// `::page{id="..." title="..." subtitle="..."}` lines.
struct MarkdownPageRefCardView: View {
    let id: String
    let explicitTitle: String?
    let subtitle: String?
    var onOpenPage: ((String, String) -> Void)? = nil

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette

    private var resolvedTitle: String {
        if let explicitTitle, !explicitTitle.isEmpty {
            return explicitTitle
        }
        if let match = store.pages.first(where: { $0.id == id }), !match.title.isEmpty {
            return match.title
        }
        return id
    }

    var body: some View {
        let title = resolvedTitle
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let wellShape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        let elevatedFill = palette.elevatedCardFill

        Button {
            PitchforkHaptics.selection()
            onOpenPage?(id, title)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "doc.text.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(palette.accent)
                    .frame(width: 32, height: 32)
                    .background(palette.accent.opacity(0.12), in: wellShape)
                VStack(alignment: .leading, spacing: 1.5) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkMuted)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
            .background(elevatedFill, in: shape)
            .clipShape(shape)
            .overlay(shape.strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(onOpenPage == nil)
        .accessibilityLabel(subtitle.map { "\(title), \($0)" } ?? title)
        .accessibilityHint("Opens page")
        .accessibilityIdentifier("inline-page-card")
    }
}

/// Elevated rounded card rendering a live sandboxed `::design{...}` screen preview.
struct MarkdownDesignEmbedCardView: View {
    let directive: DesignDirective
    var onOpenDesign: ((String, String, String?) -> Void)? = nil

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture

    @State private var resolvedTitle: String?
    @State private var resolvedScreenId: String?
    @State private var resolvedViewport: DesignViewport?
    @State private var screenHTML: String?
    @State private var loadError: String?
    @State private var measuredWidth: CGFloat = 0
    @State private var isLoading = false
    @State private var didAttemptLoad = false
    @State private var showExpandedSheet = false

    private var displayTitle: String {
        if let explicit = directive.title, !explicit.isEmpty {
            return explicit
        }
        if let resolvedTitle, !resolvedTitle.isEmpty {
            return resolvedTitle
        }
        if let summary = store.designs.first(where: { $0.id == directive.id }), !summary.title.isEmpty {
            return summary.title
        }
        return directive.id
    }

    private var activeScreenId: String? {
        directive.screen ?? resolvedScreenId
    }

    private var effectiveViewport: DesignViewport? {
        if let resolvedViewport { return resolvedViewport }
        if let detail = store.designDetails[directive.id] {
            if let screenId = activeScreenId,
               let screen = detail.screens.first(where: { $0.id == screenId }) {
                return screen.viewport
            }
            if let latest = Self.latestScreen(in: detail) {
                return latest.viewport
            }
        }
        if let summary = store.designs.first(where: { $0.id == directive.id }) {
            if let screenId = activeScreenId,
               let screen = summary.screens.first(where: { $0.id == screenId }) {
                return screen.viewport
            }
            if summary.screens.count == 1 {
                return summary.screens[0].viewport
            }
        }
        return nil
    }

    private var embedHeight: CGFloat {
        Self.cardPreviewHeight(
            explicitHeight: directive.height,
            isCompact: posture == .folded || posture == .phone,
            viewport: effectiveViewport,
            containerWidth: measuredWidth
        )
    }

    nonisolated static func cardPreviewHeight(
        explicitHeight: CGFloat?,
        isCompact: Bool,
        viewport: DesignViewport?,
        containerWidth: CGFloat
    ) -> CGFloat {
        if let explicitHeight {
            return DesignDirective.clampHeight(explicitHeight)
        }
        let fallback = isCompact ? DesignDirective.defaultFoldedHeight : DesignDirective.defaultWideHeight
        guard let viewport, viewport.width > 0, viewport.height > 0, containerWidth > 0 else {
            return fallback
        }
        let isWideDesktop = viewport.preset == "desktop" || viewport.width > 500
        if isWideDesktop && viewport.width > Double(containerWidth) {
            let aspectHeight = containerWidth * CGFloat(viewport.height / viewport.width)
            return min(DesignDirective.maxHeight, max(180, aspectHeight.rounded()))
        }
        return fallback
    }

    private var cardSurface: Color {
        palette.isDark ? palette.surfaceHover : palette.bgElevated
    }

    #if canImport(UIKit)
    private var webSurfaceUIColor: UIColor {
        UIColor(palette.bg)
    }
    #endif

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let wellShape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        let title = displayTitle

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "rectangle.3.group")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.accent)
                    .frame(width: 26, height: 26)
                    .background(palette.accent.opacity(0.12), in: wellShape)

                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    if let subtitle = directive.subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.caption2)
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(1)
                    }
                }

                Spacer(minLength: 4)

                if screenHTML != nil {
                    Button {
                        PitchforkHaptics.selection()
                        showExpandedSheet = true
                    } label: {
                        Text("Expand")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.inkSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Expand design preview")
                }

                Button {
                    PitchforkHaptics.selection()
                    onOpenDesign?(directive.id, title, activeScreenId)
                } label: {
                    HStack(spacing: 2) {
                        Text("Open")
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(onOpenDesign == nil)
                .accessibilityLabel("Open design \(title)")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(cardSurface)
            .overlay(alignment: .bottom) {
                Rectangle().fill(palette.line).frame(height: 0.5)
            }

            Group {
                if let html = screenHTML, !html.isEmpty {
                    #if canImport(UIKit) && canImport(WebKit)
                    SandboxedHTMLWebView(
                        html: html,
                        surfaceColor: webSurfaceUIColor,
                        designViewport: effectiveViewport,
                        containerWidth: measuredWidth > 0 ? measuredWidth : nil
                    )
                    .frame(maxWidth: .infinity)
                    .frame(height: embedHeight)
                    #else
                    Text("Preview available on iOS")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .frame(maxWidth: .infinity, minHeight: 80)
                    #endif
                } else if isLoading || !didAttemptLoad {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.mini)
                        Text("Loading preview…")
                            .font(.caption)
                            .foregroundStyle(palette.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: min(embedHeight, 140))
                    .background(palette.bg)
                } else if let error = loadError {
                    VStack(spacing: 6) {
                        Text("Preview failed to load")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.inkSecondary)
                        Text(error)
                            .font(.caption2)
                            .foregroundStyle(palette.inkMuted)
                            .lineLimit(2)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 12)
                        HStack(spacing: 8) {
                            Button {
                                PitchforkHaptics.selection()
                                Task { await loadPreview(forceRefresh: true) }
                            } label: {
                                Text("Retry")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(palette.accent)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            if let onOpenDesign {
                                Button {
                                    PitchforkHaptics.selection()
                                    onOpenDesign(directive.id, title, activeScreenId)
                                } label: {
                                    Text("Open design")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(palette.inkSecondary)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 124)
                    .background(palette.bg)
                } else {
                    VStack(spacing: 8) {
                        Text("No screen preview yet")
                            .font(.caption)
                            .foregroundStyle(palette.inkMuted)
                        if let onOpenDesign {
                            Button {
                                PitchforkHaptics.selection()
                                onOpenDesign(directive.id, title, activeScreenId)
                            } label: {
                                Text("Open design")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(palette.accent)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 112)
                    .background(palette.bg)
                }
            }
        }
        .background(cardSurface, in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75))
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { newWidth in
            if abs(newWidth - measuredWidth) > 1 {
                measuredWidth = newWidth
            }
        }
        .accessibilityIdentifier("inline-design-embed-card")
        .sheet(isPresented: $showExpandedSheet) {
            if let html = screenHTML {
                SandboxedHTMLSheetView(
                    title: title,
                    subtitle: directive.subtitle,
                    html: html,
                    designViewport: effectiveViewport
                )
            }
        }
        .task(id: "\(directive.id)::\(directive.screen ?? "")") {
            await loadPreview(forceRefresh: false)
        }
    }

    private func loadPreview(forceRefresh: Bool) async {
        // Fast synchronous cache hit avoids any flicker when scrolling back into view.
        if !forceRefresh {
            if let cachedDetail = store.designDetails[directive.id] {
                resolvedTitle = cachedDetail.title
                let target = directive.screen.flatMap { id in cachedDetail.screens.first(where: { $0.id == id }) }
                    ?? Self.latestScreen(in: cachedDetail)
                if let target {
                    resolvedScreenId = target.id
                    resolvedViewport = target.viewport
                    if let cachedHTML = store.designScreenHTMLCache["\(directive.id)::\(target.id)"] {
                        screenHTML = cachedHTML
                        loadError = nil
                        didAttemptLoad = true
                        return
                    }
                }
            } else if let directScreen = directive.screen,
                      let cachedHTML = store.designScreenHTMLCache["\(directive.id)::\(directScreen)"] {
                resolvedScreenId = directScreen
                screenHTML = cachedHTML
                loadError = nil
                didAttemptLoad = true
                return
            }
        }

        isLoading = true
        loadError = nil
        if forceRefresh {
            screenHTML = nil
        }
        defer {
            isLoading = false
            didAttemptLoad = true
        }

        var targetScreenId = directive.screen
        if forceRefresh || targetScreenId == nil || store.designDetails[directive.id] == nil {
            if let detail = await store.loadDesignDetail(id: directive.id) {
                resolvedTitle = detail.title
                if let target = (targetScreenId.flatMap { id in detail.screens.first(where: { $0.id == id }) })
                    ?? Self.latestScreen(in: detail) {
                    if targetScreenId == nil {
                        targetScreenId = target.id
                    }
                    resolvedScreenId = target.id
                    resolvedViewport = target.viewport
                }
            }
        }
        guard let screenId = targetScreenId, !screenId.isEmpty else {
            return
        }
        resolvedScreenId = screenId
        switch await store.fetchScreenHTMLResult(designId: directive.id, screenId: screenId, forceRefresh: forceRefresh) {
        case .success(let html):
            screenHTML = html
            loadError = nil
        case .failure(let error):
            screenHTML = nil
            loadError = error.localizedDescription
        }
    }

    private static func latestScreen(in detail: DesignDetail) -> DesignScreen? {
        guard !detail.screens.isEmpty else { return nil }
        if detail.screens.count == 1 {
            return detail.screens[0]
        }
        return detail.screens.max(by: { lhs, rhs in
            if lhs.round != rhs.round { return lhs.round < rhs.round }
            return lhs.updatedAt < rhs.updatedAt
        }) ?? detail.screens.last
    }
}

/// Elevated rounded card rendering a fenced ```` ```html-embed ```` / ```` ```html-preview ```` block
/// with a `Code` toggle and full-screen `Expand` sheet.
struct MarkdownHTMLEmbedCardView: View {
    let html: String

    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var showCode = false
    @State private var showExpandedSheet = false

    private var embedHeight: CGFloat {
        (posture == .folded || posture == .phone)
            ? DesignDirective.defaultFoldedHeight
            : DesignDirective.defaultWideHeight
    }

    private var cardSurface: Color {
        palette.isDark ? palette.surfaceHover : palette.bgElevated
    }

    #if canImport(UIKit)
    private var webSurfaceUIColor: UIColor {
        UIColor(palette.bg)
    }
    #endif

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        let wellShape = RoundedRectangle(cornerRadius: 7, style: .continuous)

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "play.rectangle")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.accent)
                    .frame(width: 26, height: 26)
                    .background(palette.accent.opacity(0.12), in: wellShape)

                Text("Interactive HTML")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Button {
                    PitchforkHaptics.selection()
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showCode.toggle()
                    }
                } label: {
                    Text(showCode ? "Preview" : "Code")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(showCode ? palette.accent : palette.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(showCode ? palette.accent.opacity(0.12) : palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(showCode ? "Show HTML preview" : "Show HTML source")

                Button {
                    PitchforkHaptics.selection()
                    showExpandedSheet = true
                } label: {
                    Text("Expand")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Expand interactive HTML preview")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(cardSurface)
            .overlay(alignment: .bottom) {
                Rectangle().fill(palette.line).frame(height: 0.5)
            }

            if showCode {
                ScrollView([.horizontal, .vertical], showsIndicators: true) {
                    #if canImport(UIKit)
                    let sig = palette.isDark ? "dark" : "light"
                    SelectableTextView(
                        text: html,
                        font: UIFont.monospacedSystemFont(ofSize: 12, weight: .regular),
                        textColor: UIColor(palette.ink),
                        lineSpacing: 1.5,
                        wrapsLines: false,
                        fillsProposedWidth: false,
                        textContainerInset: UIEdgeInsets(top: 10, left: 10, bottom: 10, right: 10),
                        tintColor: UIColor(palette.accent),
                        contentKey: "\(sig)|html-embed|\(html)"
                    )
                    #else
                    Text(html)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .textSelection(.enabled)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    #endif
                }
                .frame(maxWidth: .infinity)
                .frame(height: embedHeight)
                .background(palette.bgElevated)
            } else {
                #if canImport(UIKit) && canImport(WebKit)
                SandboxedHTMLWebView(html: html, surfaceColor: webSurfaceUIColor)
                    .frame(maxWidth: .infinity)
                    .frame(height: embedHeight)
                #else
                ScrollView {
                    Text(html)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(palette.ink)
                        .padding(10)
                }
                .frame(maxWidth: .infinity)
                .frame(height: embedHeight)
                .background(palette.bgElevated)
                #endif
            }
        }
        .background(cardSurface, in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75))
        .accessibilityIdentifier("inline-html-embed-card")
        .sheet(isPresented: $showExpandedSheet) {
            SandboxedHTMLSheetView(title: "Interactive HTML", subtitle: nil, html: html, allowCodeToggle: true)
        }
    }
}

/// Quiet placeholder shown when a message ends with an unclosed ```` ```html-embed ````
/// or ```` ```html-preview ```` fence while streaming.
struct MarkdownHTMLEmbedPendingView: View {
    @Environment(\.palette) private var palette

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        let fill = palette.elevatedCardFill
        HStack(spacing: 8) {
            ProgressView().controlSize(.mini)
            Text("Building interactive preview…")
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(fill, in: shape)
        .clipShape(shape)
        .overlay(shape.strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75))
        .accessibilityIdentifier("inline-html-embed-pending")
    }
}

// MARK: - GFM Table Renderer

/// Horizontally scrollable rounded surface card rendering pre-parsed GFM table cells
/// with exact shared column widths, capped max cell width (`220pt`), alignment, and inline formatting.
struct MarkdownTableView: View {
    let table: MarkdownTable
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var cellPointSize: CGFloat {
        max(11, ShellPanes.bodyPointSize(dynamicTypeSize) - 5)
    }

    private var headerFill: Color {
        palette.isDark
            ? Color.white.opacity(0.04)
            : Color.black.opacity(0.035)
    }

    private func statusColor(for tone: MarkdownTableStatusTone?) -> Color? {
        switch tone {
        case .positive: return palette.positive
        case .warning: return palette.warning
        case .danger: return palette.danger
        case nil: return nil
        }
    }

    var body: some View {
        let columnCount = table.headers.count
        let rowCount = 1 + table.rows.count
        let shape = RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)

        ScrollView(.horizontal, showsIndicators: true) {
            MarkdownTableLayout(
                columnCount: columnCount,
                rowCount: rowCount,
                minColumnWidth: 44,
                maxColumnWidth: 220
            ) {
                ForEach(0..<columnCount, id: \.self) { col in
                    cellView(
                        table.headers[col],
                        alignment: table.alignment(at: col),
                        isHeader: true,
                        showBottomDivider: !table.rows.isEmpty
                    )
                }
                ForEach(0..<table.rows.count, id: \.self) { rowIdx in
                    let row = table.rows[rowIdx]
                    let isLastRow = rowIdx == table.rows.count - 1
                    ForEach(0..<columnCount, id: \.self) { col in
                        cellView(
                            row[col],
                            alignment: table.alignment(at: col),
                            isHeader: false,
                            showBottomDivider: !isLastRow
                        )
                    }
                }
            }
            .background(palette.surface, in: shape)
            .clipShape(shape)
            .overlay(
                shape.strokeBorder(palette.line, lineWidth: 0.75)
            )
            .padding(.vertical, 1)
        }
    }

    private func cellView(
        _ cell: MarkdownTableCell,
        alignment: MarkdownTableAlignment,
        isHeader: Bool,
        showBottomDivider: Bool
    ) -> some View {
        let textView: Text = {
            if let attributed = cell.attributed {
                return Text(attributed)
            }
            return Text(cell.raw)
        }()

        let semanticColor = isHeader ? nil : statusColor(for: cell.statusTone)
        let foreground: Color = {
            if isHeader { return palette.ink }
            if let semanticColor { return semanticColor }
            return palette.inkSecondary
        }()
        let background: Color = isHeader ? headerFill : Color.clear

        let nsAlignment: NSTextAlignment = {
            switch alignment {
            case .left: return .left
            case .center: return .center
            case .right: return .right
            }
        }()
        let sig = palette.isDark ? "dark" : "light"

        return Group {
            #if canImport(UIKit)
            let toneTag = semanticColor == nil ? "n" : (cell.statusTone?.rawValue ?? "s")
            let cellKey = "\(sig)|\(Int((cellPointSize * 10).rounded()))|\(isHeader)|\(nsAlignment.rawValue)|\(toneTag)|\(cell.raw)"
            let cellNS = SelectableAttributedTextBuilder.cachedAttributedString(cacheKey: cellKey) {
                let cellStyle = SelectableTextStyle.from(
                    palette: palette,
                    basePointSize: cellPointSize,
                    codePointSize: max(10, cellPointSize - 1),
                    textColorOverride: foreground,
                    lineSpacing: 1.5,
                    paragraphSpacing: 0,
                    textAlignment: nsAlignment
                )
                let cellWeight: UIFont.Weight = (isHeader || semanticColor != nil) ? .semibold : .regular
                return SelectableAttributedTextBuilder.convertInline(
                    attributed: cell.attributed,
                    rawFallback: cell.raw,
                    baseFont: UIFont.systemFont(ofSize: cellPointSize, weight: cellWeight),
                    style: cellStyle,
                    defaultTextColor: UIColor(foreground)
                )
            }
            SelectableTextView(
                attributedText: cellNS,
                wrapsLines: true,
                fillsProposedWidth: false,
                tintColor: UIColor(palette.accent),
                contentKey: cellKey
            )
            #else
            textView
                .font(isHeader ? .caption.weight(.semibold) : (semanticColor != nil ? .caption.weight(.semibold) : .caption))
                .foregroundStyle(foreground)
                .multilineTextAlignment(alignment.textAlignment)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            #endif
        }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment.frameAlignment)
            .background(background)
            .overlay(alignment: .bottom) {
                if showBottomDivider {
                    Rectangle()
                        .fill(isHeader ? palette.lineStrong : palette.line)
                        .frame(height: 0.5)
                }
            }
    }
}

/// Deterministic row-major SwiftUI `Layout` for Markdown tables: measures each column to its
/// natural content width capped at `maxColumnWidth`, wraps taller cells cleanly, and places
/// every cell with exact shared column widths and row heights so header fills and hairline
/// dividers span edge-to-edge without gaps.
private struct MarkdownTableLayout: Layout {
    let columnCount: Int
    let rowCount: Int
    let minColumnWidth: CGFloat
    let maxColumnWidth: CGFloat

    private func measure(subviews: Subviews) -> (colWidths: [CGFloat], rowHeights: [CGFloat]) {
        var colWidths = Array(repeating: minColumnWidth, count: columnCount)
        var rowHeights = Array(repeating: CGFloat(0), count: rowCount)

        for row in 0..<rowCount {
            for col in 0..<columnCount {
                let index = row * columnCount + col
                guard index < subviews.count else { continue }
                let ideal = subviews[index].sizeThatFits(ProposedViewSize(width: nil, height: nil))
                colWidths[col] = min(maxColumnWidth, max(colWidths[col], ideal.width.rounded(.up)))
            }
        }

        for row in 0..<rowCount {
            for col in 0..<columnCount {
                let index = row * columnCount + col
                guard index < subviews.count else { continue }
                let fitted = subviews[index].sizeThatFits(ProposedViewSize(width: colWidths[col], height: nil))
                rowHeights[row] = max(rowHeights[row], fitted.height.rounded(.up))
            }
        }

        return (colWidths, rowHeights)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard columnCount > 0, rowCount > 0 else { return .zero }
        let (colWidths, rowHeights) = measure(subviews: subviews)
        return CGSize(
            width: colWidths.reduce(0, +),
            height: rowHeights.reduce(0, +)
        )
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard columnCount > 0, rowCount > 0 else { return }
        let (colWidths, rowHeights) = measure(subviews: subviews)
        var y = bounds.minY
        for row in 0..<rowCount {
            var x = bounds.minX
            let rowHeight = rowHeights[row]
            for col in 0..<columnCount {
                let index = row * columnCount + col
                let colWidth = colWidths[col]
                if index < subviews.count {
                    subviews[index].place(
                        at: CGPoint(x: x, y: y),
                        anchor: .topLeading,
                        proposal: ProposedViewSize(width: colWidth, height: rowHeight)
                    )
                }
                x += colWidth
            }
            y += rowHeight
        }
    }
}
