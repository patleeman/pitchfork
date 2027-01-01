import SwiftUI
import XCTest
#if canImport(UIKit)
import UIKit
#endif
@testable import PitchforkMobile

final class SelectableTextViewTests: XCTestCase {

    // MARK: - Pure Sizing Math

    func testResolvedSizeHandlesFiniteNilInfiniteAndCodeModes() {
        // Wrapping prose fills proposed width and rounds height up.
        let full = SelectableTextSizing.resolvedSize(
            measuredSize: CGSize(width: 140, height: 37.2),
            proposedWidth: 320,
            verticalInset: 0,
            wrapsLines: true,
            fillsProposedWidth: true
        )
        XCTAssertEqual(full.width, 320)
        XCTAssertEqual(full.height, 38)

        // Shrink-wrapped user bubble hugs narrow content and caps at proposed width.
        let hugged = SelectableTextSizing.resolvedSize(
            measuredSize: CGSize(width: 48.3, height: 21.1),
            proposedWidth: 320,
            verticalInset: 0,
            wrapsLines: true,
            fillsProposedWidth: false
        )
        XCTAssertEqual(hugged.width, 49)
        XCTAssertEqual(hugged.height, 22)

        // Nil / infinite proposals fall back to measured bounds without collapsing.
        let nilWidth = SelectableTextSizing.resolvedSize(
            measuredSize: CGSize(width: 180, height: 24),
            proposedWidth: nil,
            verticalInset: 0,
            wrapsLines: true,
            fillsProposedWidth: true
        )
        XCTAssertEqual(nilWidth, CGSize(width: 180, height: 24))

        let infWidth = SelectableTextSizing.resolvedSize(
            measuredSize: CGSize(width: 180, height: 24),
            proposedWidth: .infinity,
            verticalInset: 0,
            wrapsLines: true,
            fillsProposedWidth: true
        )
        XCTAssertEqual(infWidth, CGSize(width: 180, height: 24))

        // Non-wrapping code keeps its full measured width even when proposal is narrower.
        let codeSize = SelectableTextSizing.resolvedSize(
            measuredSize: CGSize(width: 612.4, height: 84.1),
            proposedWidth: 280,
            verticalInset: 20,
            wrapsLines: false,
            fillsProposedWidth: false
        )
        XCTAssertEqual(codeSize.width, 613)
        XCTAssertEqual(codeSize.height, 85)

        // Zero-height input never collapses below minimum height floor.
        let floor = SelectableTextSizing.resolvedSize(
            measuredSize: .zero,
            proposedWidth: 200,
            verticalInset: 12,
            wrapsLines: true,
            fillsProposedWidth: true
        )
        XCTAssertEqual(floor.height, 13)

        // Container width honors horizontal inset only when wrapping.
        XCTAssertEqual(
            SelectableTextSizing.textContainerWidth(proposedWidth: 300, horizontalInset: 20, wrapsLines: true),
            280
        )
        XCTAssertEqual(
            SelectableTextSizing.textContainerWidth(proposedWidth: 300, horizontalInset: 20, wrapsLines: false),
            .greatestFiniteMagnitude
        )
        XCTAssertEqual(
            SelectableTextSizing.textContainerWidth(proposedWidth: nil, horizontalInset: 20, wrapsLines: true),
            .greatestFiniteMagnitude
        )
    }

    #if canImport(UIKit)
    // MARK: - UITextView Configuration & Selection Stability

    @MainActor
    func testSelectableTextViewDefaultFlags() {
        let view = PitchforkSelectableUITextView()
        XCTAssertTrue(view.isSelectable)
        XCTAssertFalse(view.isEditable)
        XCTAssertFalse(view.isScrollEnabled)
        XCTAssertEqual(view.backgroundColor, .clear)
        XCTAssertEqual(view.textContainerInset, .zero)
        XCTAssertEqual(view.textContainer.lineFragmentPadding, 0)
        XCTAssertTrue(view.linkTextAttributes.isEmpty)
        XCTAssertEqual(view.contentInsetAdjustmentBehavior, .never)
    }

    @MainActor
    func testSizeThatFitsScalesHeightAcrossWidthsAndHandlesUnconstrained() {
        let prose = "Pitchfork Mobile renders long markdown replies with crisp typography, proper wrapping, and native iOS word and line selection handles across folded and unfolded postures."
        let representable = SelectableTextView(
            text: prose,
            font: UIFont.systemFont(ofSize: 15),
            textColor: UIColor(PitchforkPalette.dark.ink),
            wrapsLines: true,
            fillsProposedWidth: true,
            contentKey: "size-test"
        )
        let coordinator = representable.makeCoordinator()
        let view = PitchforkSelectableUITextView()
        view.delegate = coordinator
        view.attributedText = representable.attributedText
        coordinator.lastAttributedText = representable.attributedText
        coordinator.lastContentKey = representable.contentKey

        // Measure across narrow, medium, and wide widths using the underlying TextKit sizing helper.
        let narrow = measure(representable, view: view, width: 160)
        let medium = measure(representable, view: view, width: 320)
        let wide = measure(representable, view: view, width: 640)
        let unconstrained = measure(representable, view: view, width: nil)

        XCTAssertEqual(narrow.width, 160)
        XCTAssertEqual(medium.width, 320)
        XCTAssertEqual(wide.width, 640)
        XCTAssertGreaterThan(narrow.height, medium.height, "Narrower width must wrap to more lines")
        XCTAssertGreaterThan(medium.height, wide.height, "Medium width must wrap taller than wide")
        XCTAssertGreaterThan(wide.height, 0)
        XCTAssertGreaterThan(unconstrained.width, 0)
        XCTAssertGreaterThan(unconstrained.height, 0)
    }

    @MainActor
    func testShrinkWrappedBubbleAndNonWrappingCodeBlockSizing() {
        let bubble = SelectableTextView(
            text: "ok",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            wrapsLines: true,
            fillsProposedWidth: false
        )
        let bubbleView = PitchforkSelectableUITextView()
        bubbleView.attributedText = bubble.attributedText
        let bubbleSize = measure(bubble, view: bubbleView, width: 320)
        XCTAssertLessThan(bubbleSize.width, 80, "Short user bubble should hug its text width")
        XCTAssertGreaterThan(bubbleSize.height, 14)

        let longCodeLine = "let result = veryLongFunctionNameWithManyArguments(firstArgument: 1, secondArgument: 2, thirdArgument: 3, fourthArgument: 4)"
        let code = SelectableTextView(
            text: longCodeLine,
            font: UIFont.monospacedSystemFont(ofSize: 12, weight: .regular),
            textColor: .white,
            wrapsLines: false,
            fillsProposedWidth: false,
            textContainerInset: UIEdgeInsets(top: 10, left: 10, bottom: 10, right: 10)
        )
        let codeView = PitchforkSelectableUITextView()
        codeView.textContainer.widthTracksTextView = false
        codeView.textContainer.lineBreakMode = .byClipping
        codeView.textContainerInset = code.textContainerInset
        codeView.attributedText = code.attributedText
        let codeSize = measure(code, view: codeView, width: 220)
        XCTAssertGreaterThan(codeSize.width, 400, "Non-wrapping code must keep its natural single-line width")
    }

    @MainActor
    func testUpdatePreservesSelectedRangeWhenContentUnchanged() {
        let initial = SelectableTextView(
            text: "Select individual lines cleanly without losing handles.",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            contentKey: "dark|150|msg-1"
        )
        let coordinator = initial.makeCoordinator()
        let view = PitchforkSelectableUITextView()
        view.delegate = coordinator
        apply(initial, to: view, coordinator: coordinator)

        let activeRange = NSRange(location: 7, length: 10) // "individual"
        view.selectedRange = activeRange
        let assignmentsBefore = view.attributedTextAssignmentCount

        // Re-apply identical content & key (simulates parent re-render or streaming tick).
        let tick = SelectableTextView(
            text: "Select individual lines cleanly without losing handles.",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            contentKey: "dark|150|msg-1"
        )
        apply(tick, to: view, coordinator: coordinator)

        XCTAssertEqual(view.selectedRange, activeRange, "Active selection range must not be clobbered")
        XCTAssertEqual(view.attributedTextAssignmentCount, assignmentsBefore, "attributedText must not be reassigned when unchanged")
    }

    @MainActor
    func testUpdatePreservesPrefixSelectedRangeDuringStreamingAppend() {
        let initial = SelectableTextView(
            text: "First sentence stays selected",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            contentKey: "stream-1"
        )
        let coordinator = initial.makeCoordinator()
        let view = PitchforkSelectableUITextView()
        view.delegate = coordinator
        apply(initial, to: view, coordinator: coordinator)

        let prefixRange = NSRange(location: 0, length: 14) // "First sentence"
        view.selectedRange = prefixRange

        let appended = SelectableTextView(
            text: "First sentence stays selected while more tokens stream in.",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            contentKey: "stream-2"
        )
        apply(appended, to: view, coordinator: coordinator)

        XCTAssertEqual(view.selectedRange, prefixRange, "Selection in settled prefix should survive streaming append")
        XCTAssertEqual(view.attributedText?.string, "First sentence stays selected while more tokens stream in.")
    }

    @MainActor
    func testUpdateReassignsWhenContentOrStyleChanges() {
        let dark = SelectableTextView(
            text: "Hello",
            font: UIFont.systemFont(ofSize: 15),
            textColor: UIColor(PitchforkPalette.dark.ink),
            contentKey: "dark|150|Hello"
        )
        let coordinator = dark.makeCoordinator()
        let view = PitchforkSelectableUITextView()
        view.delegate = coordinator
        apply(dark, to: view, coordinator: coordinator)

        let light = SelectableTextView(
            text: "Hello",
            font: UIFont.systemFont(ofSize: 15),
            textColor: UIColor(PitchforkPalette.light.ink),
            contentKey: "light|150|Hello"
        )
        apply(light, to: view, coordinator: coordinator)

        let color = view.attributedText?.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? UIColor
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color?.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertLessThan(r, 0.3, "Switching dark -> light must update foreground ink color")
    }

    // MARK: - NSAttributedString Markdown & Code Rendering

    @MainActor
    func testBuildMarkdownStylesAllRichConstructs() {
        let cache = MarkdownRenderCache(countLimit: 16)
        let markdown = """
        # Title Heading

        A paragraph with **bold**, *italic*, ~~strike~~, `inlineCode`, and [Example](https://example.com).

        - First bullet
        - Second bullet

        1. First step
        2. Second step

        ```swift
        let answer = 42
        ```
        """
        let entities = MarkdownEntityLookup(
            threads: [:],
            pages: ["pg_01TESTPAGE": "Spec Page"],
            designs: [:],
            topics: [:]
        )
        let rendered = SelectableAttributedTextBuilder.buildMarkdown(
            markdown,
            palette: .dark,
            basePointSize: 15,
            cache: cache,
            entities: entities
        )
        let full = rendered.string as NSString

        // Heading is larger and bold.
        let headingRange = full.range(of: "Title Heading")
        XCTAssertNotEqual(headingRange.location, NSNotFound)
        let headingFont = rendered.attribute(.font, at: headingRange.location, effectiveRange: nil) as? UIFont
        XCTAssertNotNil(headingFont)
        XCTAssertGreaterThan(headingFont?.pointSize ?? 0, 18)
        XCTAssertTrue(headingFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)

        // Bold & italic traits.
        let boldFont = rendered.attribute(.font, at: full.range(of: "bold").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(boldFont?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)

        let italicFont = rendered.attribute(.font, at: full.range(of: "italic").location, effectiveRange: nil) as? UIFont
        XCTAssertTrue(italicFont?.fontDescriptor.symbolicTraits.contains(.traitItalic) == true)

        // Strikethrough.
        let strikeStyle = rendered.attribute(.strikethroughStyle, at: full.range(of: "strike").location, effectiveRange: nil) as? Int
        XCTAssertEqual(strikeStyle, NSUnderlineStyle.single.rawValue)

        // Inline code has monospaced font + background chip.
        let codeLoc = full.range(of: "inlineCode").location
        let codeFont = rendered.attribute(.font, at: codeLoc, effectiveRange: nil) as? UIFont
        XCTAssertTrue(codeFont?.fontDescriptor.symbolicTraits.contains(.traitMonoSpace) == true)
        XCTAssertNotNil(rendered.attribute(.backgroundColor, at: codeLoc, effectiveRange: nil) as? UIColor)

        // Link keeps URL and underline.
        let linkLoc = full.range(of: "Example").location
        XCTAssertEqual(
            (rendered.attribute(.link, at: linkLoc, effectiveRange: nil) as? URL)?.absoluteString,
            "https://example.com"
        )
        XCTAssertEqual(
            rendered.attribute(.underlineStyle, at: linkLoc, effectiveRange: nil) as? Int,
            NSUnderlineStyle.single.rawValue
        )

        // Lists use hanging indents with tab stops.
        let bulletLoc = full.range(of: "First bullet").location
        let bulletPara = rendered.attribute(.paragraphStyle, at: bulletLoc, effectiveRange: nil) as? NSParagraphStyle
        XCTAssertGreaterThan(bulletPara?.headIndent ?? 0, 0)
        XCTAssertFalse((bulletPara?.tabStops ?? []).isEmpty)

        let orderedLoc = full.range(of: "First step").location
        let orderedPara = rendered.attribute(.paragraphStyle, at: orderedLoc, effectiveRange: nil) as? NSParagraphStyle
        XCTAssertGreaterThan(orderedPara?.headIndent ?? 0, bulletPara?.headIndent ?? 0)

        // Code block uses monospace font.
        let blockCodeLoc = full.range(of: "let answer = 42").location
        let blockCodeFont = rendered.attribute(.font, at: blockCodeLoc, effectiveRange: nil) as? UIFont
        XCTAssertTrue(blockCodeFont?.fontDescriptor.symbolicTraits.contains(.traitMonoSpace) == true)
    }

    @MainActor
    func testBuildMarkdownRendersEntityPillWithoutUnderline() {
        let cache = MarkdownRenderCache(countLimit: 16)
        let entities = MarkdownEntityLookup(
            threads: [:],
            pages: ["pg_01HZXTESTPAGE00000000000": "Architecture Notes"],
            designs: [:],
            topics: [:]
        )
        let rendered = SelectableAttributedTextBuilder.buildMarkdown(
            "See ::page{id=\"pg_01HZXTESTPAGE00000000000\" title=\"Architecture Notes\"} for details.",
            palette: .light,
            basePointSize: 15,
            cache: cache,
            entities: entities
        )
        let full = rendered.string as NSString
        let pillRange = full.range(of: "Architecture Notes")
        XCTAssertNotEqual(pillRange.location, NSNotFound)
        let link = rendered.attribute(.link, at: pillRange.location, effectiveRange: nil) as? URL
        XCTAssertEqual(MarkdownEntityKind.parse(url: link!)?.kind, .page)
        XCTAssertNotNil(rendered.attribute(.backgroundColor, at: pillRange.location, effectiveRange: nil) as? UIColor)
        XCTAssertNil(rendered.attribute(.underlineStyle, at: pillRange.location, effectiveRange: nil))
    }

    @MainActor
    func testBuildDiffPreservesLineBackgroundsAndEmptyLinePlaceholder() {
        let diffText = """
        --- a/File.swift
        +++ b/File.swift
        @@ -1,3 +1,4 @@
         let unchanged = 1

        -let old = 2
        +let new = 3
        """
        let lines = MarkdownDiffLine.parseAll(diffText)
        let built = SelectableAttributedTextBuilder.buildDiff(lines: lines, pointSize: 12, palette: .dark)
        XCTAssertEqual(built.lineBackgrounds.count, lines.count)
        XCTAssertNotNil(built.lineBackgrounds[0], "fileHeader should have wash background")
        XCTAssertNotNil(built.lineBackgrounds[2], "hunk header should have wash background")
        XCTAssertNil(built.lineBackgrounds[3], "context line should have no wash")
        XCTAssertNotNil(built.lineBackgrounds[5], "deletion should have danger wash")
        XCTAssertNotNil(built.lineBackgrounds[6], "addition should have positive wash")
        XCTAssertEqual(built.attributed.string.components(separatedBy: "\n").count, lines.count)
    }

    @MainActor
    func testDelegateRoutesEntityLinkLazilyAndLeavesStandardLinkDefault() {
        var opened: [URL] = []
        let view = SelectableTextView(
            text: "link",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            onOpenURL: { url in
                opened.append(url)
                return true
            }
        )
        let coordinator = view.makeCoordinator()
        let textView = PitchforkSelectableUITextView()
        let defaultAction = UIAction(title: "Open") { _ in }

        // Ensure entity URL is claimed lazily without firing before the action executes.
        let entityURL = URL(string: "pitchfork-entity://page/pg_01TEST")!
        XCTAssertTrue(MarkdownEntityKind.parse(url: entityURL) != nil)

        // Note: UITextItem cannot be constructed directly outside UIKit, so verify
        // the edit menu builder attaches Reply and Copy Message actions cleanly.
        let fullMenu = coordinator.textView(
            textView,
            editMenuForTextIn: NSRange(location: 0, length: 4),
            suggestedActions: [defaultAction]
        )
        XCTAssertNotNil(fullMenu)
        XCTAssertTrue(opened.isEmpty)

        var replied = false
        var copied = false
        let actionView = SelectableTextView(
            text: "hi",
            font: UIFont.systemFont(ofSize: 15),
            textColor: .white,
            onReply: { replied = true },
            onCopyAll: { copied = true }
        )
        let actionCoord = actionView.makeCoordinator()
        let menu = actionCoord.textView(
            textView,
            editMenuForTextIn: NSRange(location: 0, length: 2),
            suggestedActions: [defaultAction]
        )
        let titles = menu?.children.flatMap { element -> [String] in
            if let submenu = element as? UIMenu {
                return submenu.children.map(\.title)
            }
            return [element.title]
        } ?? []
        XCTAssertTrue(titles.contains("Reply"))
        XCTAssertTrue(titles.contains("Copy Message"))
        XCTAssertFalse(replied)
        XCTAssertFalse(copied)
    }

    // MARK: - Helpers

    @MainActor
    private func measure(
        _ representable: SelectableTextView,
        view: PitchforkSelectableUITextView,
        width: CGFloat?
    ) -> CGSize {
        representable.measureSize(for: view, proposedWidth: width)
    }

    @MainActor
    private func apply(
        _ representable: SelectableTextView,
        to view: PitchforkSelectableUITextView,
        coordinator: SelectableTextView.Coordinator
    ) {
        coordinator.parent = representable
        representable.applyConfiguration(to: view, coordinator: coordinator)
    }
    #endif
}
