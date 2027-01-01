import SwiftUI

/// Renders live streaming Markdown incrementally: finalized prefix blocks stay
/// permanently cached in `MarkdownRenderCache.shared` with stable IDs, while only
/// the active trailing block re-parses through a small dedicated cache so streaming
/// never evicts committed transcript messages.
struct StreamingMarkdownView: View {
    @MainActor
    static let liveTailCache = MarkdownRenderCache(countLimit: 16)

    let markdown: String
    var onOpenPage: ((String, String) -> Void)? = nil
    var onOpenDesign: ((String, String, String?) -> Void)? = nil
    var onOpenTopic: ((String, String) -> Void)? = nil
    var onOpenThread: ((String) -> Void)? = nil
    var onBeforeEntityNavigation: (() -> Void)? = nil

    @Environment(PitchforkStore.self) private var store: PitchforkStore?
    @Environment(DuoNavigationCoordinator.self) private var duoNav: DuoNavigationCoordinator?
    @Environment(\.shellPosture) private var posture

    private var resolvedOpenPage: ((String, String) -> Void)? {
        if let onOpenPage { return onOpenPage }
        guard let store, let duoNav else { return nil }
        return { pageId, pageTitle in
            routePitchforkEntity(
                .page(id: pageId, title: pageTitle),
                store: store,
                duoNav: duoNav,
                posture: posture
            )
        }
    }

    private var resolvedOpenDesign: ((String, String, String?) -> Void)? {
        if let onOpenDesign { return onOpenDesign }
        guard let store, let duoNav else { return nil }
        return { designId, designTitle, screenId in
            routePitchforkEntity(
                .design(id: designId, title: designTitle),
                store: store,
                duoNav: duoNav,
                posture: posture,
                screenId: screenId
            )
        }
    }

    var body: some View {
        let state = StreamingMarkdown.prepare(markdown)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(state.settled) { chunk in
                MarkdownTextView(
                    markdown: chunk.raw,
                    onOpenPage: resolvedOpenPage,
                    onOpenDesign: resolvedOpenDesign,
                    onOpenTopic: onOpenTopic,
                    onOpenThread: onOpenThread,
                    onBeforeEntityNavigation: onBeforeEntityNavigation
                )
                .equatable()
            }
            if !state.healedLiveTail.isEmpty {
                MarkdownTextView(
                    markdown: state.healedLiveTail,
                    onOpenPage: resolvedOpenPage,
                    onOpenDesign: resolvedOpenDesign,
                    onOpenTopic: onOpenTopic,
                    onOpenThread: onOpenThread,
                    onBeforeEntityNavigation: onBeforeEntityNavigation,
                    cache: Self.liveTailCache
                )
            }
            if state.isPendingHTMLEmbed {
                MarkdownHTMLEmbedPendingView()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
