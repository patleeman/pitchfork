import XCTest
@testable import PitchforkMobile

final class StreamingMarkdownTests: XCTestCase {

    // MARK: - Block Splitting

    func testHeadingAndParagraphSettleOnlyAfterBoundary() {
        // Heading without trailing newline stays in liveTail.
        let partialHeading = StreamingMarkdown.prepare("# Summary")
        XCTAssertTrue(partialHeading.settled.isEmpty)
        XCTAssertEqual(partialHeading.liveTail, "# Summary")

        // Heading terminated by newline settles immediately.
        let settledHeading = StreamingMarkdown.prepare("# Summary\n")
        XCTAssertEqual(settledHeading.settled.map(\.raw), ["# Summary"])
        XCTAssertEqual(settledHeading.liveTail, "")

        // Paragraph followed by single newline stays live (more lines could join).
        let singleNewlinePara = StreamingMarkdown.prepare("# Summary\nFirst line\n")
        XCTAssertEqual(singleNewlinePara.settled.map(\.raw), ["# Summary"])
        XCTAssertEqual(singleNewlinePara.liveTail, "First line\n")

        // Paragraph followed by blank line settles.
        let settledPara = StreamingMarkdown.prepare("# Summary\nFirst line\n\nSecond")
        XCTAssertEqual(settledPara.settled.map(\.raw), ["# Summary", "First line"])
        XCTAssertEqual(settledPara.liveTail, "Second")
    }

    func testCodeFenceStaysLiveUntilClosingFenceNewline() {
        // Unclosed fence remains in liveTail verbatim.
        let openFence = StreamingMarkdown.prepare("Intro\n\n```swift\nlet x = **1**\n")
        XCTAssertEqual(openFence.settled.map(\.raw), ["Intro"])
        XCTAssertEqual(openFence.liveTail, "```swift\nlet x = **1**\n")
        XCTAssertEqual(openFence.healedLiveTail, "```swift\nlet x = **1**\n")

        // Closing fence without trailing newline stays live so ``` cannot become ```info.
        let closingNoNewline = StreamingMarkdown.prepare("Intro\n\n```swift\nlet x = 1\n```")
        XCTAssertEqual(closingNoNewline.settled.map(\.raw), ["Intro"])
        XCTAssertEqual(closingNoNewline.liveTail, "```swift\nlet x = 1\n```")

        // Closing fence followed by newline settles cleanly.
        let closedFence = StreamingMarkdown.prepare("Intro\n\n```swift\nlet x = 1\n```\nAfter")
        XCTAssertEqual(closedFence.settled.map(\.raw), ["Intro", "```swift\nlet x = 1\n```"])
        XCTAssertEqual(closedFence.liveTail, "After")

        // Tilde fences work identically and ignore inner backticks.
        let tildeFence = StreamingMarkdown.prepare("~~~md\n```\ninside\n~~~\nDone")
        XCTAssertEqual(tildeFence.settled.map(\.raw), ["~~~md\n```\ninside\n~~~"])
        XCTAssertEqual(tildeFence.liveTail, "Done")
    }

    func testListBlockquoteAndTableBoundaries() {
        // List with trailing single newline stays live so next bullet joins the same list.
        let activeList = StreamingMarkdown.prepare("- One\n- Two\n")
        XCTAssertTrue(activeList.settled.isEmpty)
        XCTAssertEqual(activeList.liveTail, "- One\n- Two\n")

        // List followed by blank line settles.
        let settledList = StreamingMarkdown.prepare("- One\n- Two\n\nNext")
        XCTAssertEqual(settledList.settled.map(\.raw), ["- One\n- Two"])
        XCTAssertEqual(settledList.liveTail, "Next")

        // Blockquote settles after blank line.
        let settledQuote = StreamingMarkdown.prepare("> Line 1\n> Line 2\n\nAfter")
        XCTAssertEqual(settledQuote.settled.map(\.raw), ["> Line 1\n> Line 2"])
        XCTAssertEqual(settledQuote.liveTail, "After")

        // Table stays live while rows could still arrive, then settles after blank line.
        let activeTable = StreamingMarkdown.prepare("| Name | Status |\n| --- | --- |\n| Core | PASS |\n")
        XCTAssertTrue(activeTable.settled.isEmpty)

        let settledTable = StreamingMarkdown.prepare("| Name | Status |\n| --- | --- |\n| Core | PASS |\n\nDone")
        XCTAssertEqual(settledTable.settled.map(\.raw), ["| Name | Status |\n| --- | --- |\n| Core | PASS |"])
        XCTAssertEqual(settledTable.liveTail, "Done")
    }

    func testSettledChunkIDsStayStableAsStreamGrows() {
        let step1 = StreamingMarkdown.prepare("## Plan\n\nFirst step.\n\n```sh\necho hi")
        XCTAssertEqual(step1.settled.count, 2)
        XCTAssertEqual(step1.settled.map(\.id), [0, 1])

        let step2 = StreamingMarkdown.prepare("## Plan\n\nFirst step.\n\n```sh\necho hi\n```\n\n- Check **tests")
        XCTAssertEqual(step2.settled.count, 3)
        XCTAssertEqual(Array(step2.settled.prefix(2)), step1.settled)
        XCTAssertEqual(step2.settled[2].id, 2)
        XCTAssertEqual(step2.healedLiveTail, "- Check **tests**")
    }

    // MARK: - Tail Completion Healing

    func testInlineEmphasisStrikethroughAndSnakeCase() {
        XCTAssertEqual(StreamingMarkdown.healInline("This is **bold"), "This is **bold**")
        XCTAssertEqual(StreamingMarkdown.healInline("This is __strong"), "This is __strong__")
        XCTAssertEqual(StreamingMarkdown.healInline("This is ~~gone"), "This is ~~gone~~")
        XCTAssertEqual(StreamingMarkdown.healInline("This is *ital"), "This is *ital*")
        XCTAssertEqual(StreamingMarkdown.healInline("This is _ital"), "This is _ital_")
        XCTAssertEqual(StreamingMarkdown.healInline("Nested **bold and *ital"), "Nested **bold and *ital***")
        XCTAssertEqual(StreamingMarkdown.healInline("Triple ***combo"), "Triple ***combo***")

        // Single-asterisk token boundary right before closing ** heals cleanly.
        XCTAssertEqual(StreamingMarkdown.healInline("Hello **world*"), "Hello **world**")

        // Dangling openers with no content drop cleanly instead of flashing markers.
        XCTAssertEqual(StreamingMarkdown.healInline("Almost **"), "Almost")
        XCTAssertEqual(StreamingMarkdown.healInline("Almost *"), "Almost")

        // Identifiers, math, and prose tildes stay untouched.
        XCTAssertEqual(StreamingMarkdown.healInline("Check foo_bar_baz and thr_01ABC"), "Check foo_bar_baz and thr_01ABC")
        XCTAssertEqual(StreamingMarkdown.healInline("2 * 3 equals 6"), "2 * 3 equals 6")
        XCTAssertEqual(StreamingMarkdown.healInline("Takes ~5 seconds"), "Takes ~5 seconds")
    }

    func testInlineCodeAndLinksHealGracefully() {
        XCTAssertEqual(StreamingMarkdown.healInline("Run `pnpm check"), "Run `pnpm check`")
        XCTAssertEqual(StreamingMarkdown.healInline("Run ``code ` inner"), "Run ``code ` inner``")
        XCTAssertEqual(StreamingMarkdown.healInline("Run `"), "Run")

        // Incomplete links show readable label text; incomplete images are hidden.
        XCTAssertEqual(StreamingMarkdown.healInline("See [Pitchfork docs](https://ex"), "See Pitchfork docs")
        XCTAssertEqual(StreamingMarkdown.healInline("Check **[docs](https://ex"), "Check **docs**")
        XCTAssertEqual(StreamingMarkdown.healInline("Preview ![shot](https://ex"), "Preview")

        // Complete links and inline code stay untouched.
        XCTAssertEqual(
            StreamingMarkdown.healInline("See [docs](https://example.com) and `ok`"),
            "See [docs](https://example.com) and `ok`"
        )
    }

    func testMultiLineParagraphHealsEmphasisAcrossLines() {
        let state = StreamingMarkdown.prepare("Starting a **bold phrase\nthat spans two lines")
        XCTAssertTrue(state.settled.isEmpty)
        XCTAssertEqual(state.healedLiveTail, "Starting a **bold phrase\nthat spans two lines**")
    }

    func testStructuredLineHealingPreservesPrefixes() {
        XCTAssertEqual(StreamingMarkdown.healTail("## **Live heading"), "## **Live heading**")
        XCTAssertEqual(StreamingMarkdown.healTail("##"), "")
        XCTAssertEqual(StreamingMarkdown.healTail("- **Bullet item"), "- **Bullet item**")
        XCTAssertEqual(StreamingMarkdown.healTail("1. *Step one"), "1. *Step one*")
        XCTAssertEqual(StreamingMarkdown.healTail("> [!NOTE] Watch `this"), "> [!NOTE] Watch `this`")
    }

    func testPartialTableDelimiterAndUnclosedDetailsHeal() {
        let partialTable = StreamingMarkdown.prepare("| Service | Status |\n| --- | :")
        XCTAssertEqual(partialTable.healedLiveTail, "| Service | Status |\n| --- | :--- |")

        let partialTableMissingCol = StreamingMarkdown.prepare("| A | B | C |\n| --- |")
        XCTAssertEqual(partialTableMissingCol.healedLiveTail, "| A | B | C |\n| --- | --- | --- |")

        // Unclosed <details> without </summary> stays hidden so raw HTML never flashes.
        let halfOpenDetails = StreamingMarkdown.prepare("Before\n\n<details><summary>Trace")
        XCTAssertEqual(halfOpenDetails.settled.map(\.raw), ["Before"])
        XCTAssertEqual(halfOpenDetails.healedLiveTail, "")

        // Unclosed <details> once </summary> completes auto-closes so the disclosure card renders.
        let openDetailsWithSummary = StreamingMarkdown.prepare("Before\n\n<details><summary>Trace</summary>\nLine 1")
        XCTAssertEqual(openDetailsWithSummary.settled.map(\.raw), ["Before"])
        XCTAssertEqual(openDetailsWithSummary.healedLiveTail, "<details><summary>Trace</summary>\nLine 1\n</details>")
    }

    // MARK: - Directives & HTML Embeds

    func testDirectivesStripPartialAndNextWhilePreservingCompletedPageAndDesign() {
        // Completed ::page and ::design survive streaming so cards/pills never pop in late.
        let withCompleted = """
        Here is the spec:

        ::page{id="pg_1" title="Streaming Spec"}

        See ::design{id="dsn_1" title="Duo Mock"} for layout.

        ::next{reply="Ship it|Hold"}
        """
        let state = StreamingMarkdown.prepare(withCompleted)
        XCTAssertTrue(state.settled.contains(where: { $0.raw == #"::page{id="pg_1" title="Streaming Spec"}"# }))
        XCTAssertTrue(
            state.settled.contains(where: { $0.raw.contains(#"::design{id="dsn_1" title="Duo Mock"}"#) })
                || state.healedLiveTail.contains(#"::design{id="dsn_1" title="Duo Mock"}"#)
        )
        XCTAssertFalse(state.settled.contains(where: { $0.raw.contains("::next") }))
        XCTAssertFalse(state.healedLiveTail.contains("::next"))

        // Partial trailing directives stay hidden (standalone and inline).
        XCTAssertEqual(StreamingMarkdown.prepare("Done.\n\n::next{reply=\"Ship").healedLiveTail, "Done.")
        XCTAssertEqual(StreamingMarkdown.prepare("Done.\n::pa").healedLiveTail, "Done.")
        XCTAssertEqual(StreamingMarkdown.prepare("See ::design{id=\"dsn_1\" tit").healedLiveTail, "See")
        XCTAssertEqual(StreamingMarkdown.prepare("Check ::page{id=\"pg_").healedLiveTail, "Check")

        // Inline directive followed by a completed blank line settles cleanly.
        let settledDesign = StreamingMarkdown.prepare("See ::design{id=\"dsn_1\" title=\"Duo Mock\"} for layout.\n\nNext")
        XCTAssertEqual(settledDesign.settled.map(\.raw), [#"See ::design{id="dsn_1" title="Duo Mock"} for layout."#])
        XCTAssertEqual(settledDesign.liveTail, "Next")

        // Inline healing must not corrupt completed directive attributes containing asterisks/underscores.
        let inlineWithDirective = #"Updated ::page{id="pg_01_alpha" title="A * B"} with **bold"#
        XCTAssertEqual(
            StreamingMarkdown.healInline(inlineWithDirective),
            #"Updated ::page{id="pg_01_alpha" title="A * B"} with **bold**"#
        )

        // Code fences protect literal directive examples.
        let fencedDirective = "```md\n::next{reply=\"keep\"}\n```"
        XCTAssertEqual(StreamingMarkdown.stripStreamingDirectives(from: fencedDirective), fencedDirective)
    }

    func testUnclosedHTMLEmbedFenceShowsPendingState() {
        let streaming = "Previewing:\n\n```html-embed\n<div>half"
        let state = StreamingMarkdown.prepare(streaming)
        XCTAssertTrue(state.isPendingHTMLEmbed)
        XCTAssertEqual(state.healedLiveTail, "Previewing:")

        let multiBlock = "# Title\n\nPreviewing:\n\n```html-embed\n<div>half"
        let multiState = StreamingMarkdown.prepare(multiBlock)
        XCTAssertTrue(multiState.isPendingHTMLEmbed)
        XCTAssertEqual(multiState.settled.map(\.raw), ["# Title"])
        XCTAssertEqual(multiState.healedLiveTail, "Previewing:")
    }

    // MARK: - Settled-to-Final Equivalence & Cache Isolation

    @MainActor
    func testSettledChunksMatchFinalParsedBlocks() {
        let cache = MarkdownRenderCache(countLimit: 200)
        let finalDoc = """
        # Streaming Report

        All checks are **green** with `foo_bar` intact.

        - First item
        - Second item

        | Target | Result |
        | --- | --- |
        | Mobile | PASS |

        ```swift
        struct Demo { let ok = true }
        ```

        > [!NOTE] Ready for TestFlight.

        ::page{id="pg_report" title="Full Report"}

        <details><summary>Details</summary>
        Extra context here.
        </details>

        Final paragraph.

        ::next{reply="Looks good|Hold"}
        """

        let finalClean = cache.parsedNextDocument(for: finalDoc).cleanMarkdown
        let finalBlocks = cache.blocks(for: finalClean, fontSize: 15, paletteSignature: "dark")

        let streamState = StreamingMarkdown.prepare(finalDoc)
        var streamBlocks: [MarkdownBlock] = []
        for chunk in streamState.settled {
            streamBlocks.append(contentsOf: cache.blocks(for: chunk.raw, fontSize: 15, paletteSignature: "dark"))
        }
        if !streamState.healedLiveTail.isEmpty {
            streamBlocks.append(contentsOf: cache.blocks(for: streamState.healedLiveTail, fontSize: 15, paletteSignature: "dark"))
        }

        XCTAssertEqual(streamBlocks.map(\.kind), finalBlocks.map(\.kind))
    }

    @MainActor
    func testLiveTailCacheDoesNotEvictMainCache() {
        let mainCache = MarkdownRenderCache(countLimit: 8)
        let tailCache = MarkdownRenderCache(countLimit: 4)

        _ = mainCache.blocks(for: "Pinned message", fontSize: 15, paletteSignature: "dark")
        let baselineParses = mainCache.parseCount

        for i in 0..<20 {
            _ = tailCache.blocks(for: "Streaming token \(i)", fontSize: 15, paletteSignature: "dark")
        }

        _ = mainCache.blocks(for: "Pinned message", fontSize: 15, paletteSignature: "dark")
        XCTAssertEqual(mainCache.parseCount, baselineParses)
        XCTAssertEqual(mainCache.hitCount, 1)
    }

    func testProgressiveCharacterStreamingNeverThrowsOrFlashesRawMarkers() {
        let full = """
        ### Ship Summary

        Built **streaming Markdown** with `healInline` and [docs](https://example.com).

        ```swift
        let ok = true
        ```

        - Item one
        - Item **two**

        ::next{reply="Nice|Undo"}
        """

        var prefix = ""
        for ch in full {
            prefix.append(ch)
            let state = StreamingMarkdown.prepare(prefix)
            XCTAssertFalse(state.healedLiveTail.contains("::next{"), "Raw ::next leaked at: \(prefix)")
            for chunk in state.settled {
                XCTAssertFalse(chunk.raw.contains("::next{"), "Raw ::next leaked in settled chunk")
            }
        }
    }

    @MainActor
    func testDetailsBlockHandlesLengthChangingUnicodeCharacters() {
        let cache = MarkdownRenderCache(countLimit: 20)
        // Turkish dotted capital I (U+0130) expands when lowercased and previously shifted indices into `line`.
        let doc = "İİİİİİİİİİ <details open><summary>Trace</summary>\nBody line\n</details>\n\nAfter"
        let blocks = cache.blocks(for: doc, fontSize: 15, paletteSignature: "dark")
        XCTAssertFalse(blocks.isEmpty)
        let prepared = StreamingMarkdown.prepare(doc)
        XCTAssertFalse(prepared.settled.isEmpty)
    }
}
