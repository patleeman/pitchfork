import SwiftUI

/// Lightweight one-shot draft injection payload passed from `WhatNextCardView` into `ComposerView`
/// so tapping a chip updates only the composer's local `@State` text without store churn.
public struct DraftInjection: Equatable, Sendable {
    public let id: UUID
    public let text: String
    public let preserveTrailingSpace: Bool

    public init(id: UUID = UUID(), text: String, preserveTrailingSpace: Bool = false) {
        self.id = id
        self.text = text
        self.preserveTrailingSpace = preserveTrailingSpace
    }

    public func applied(to existing: String) -> String {
        guard preserveTrailingSpace else {
            return NextDirective.appendDraft(text, to: existing)
        }
        guard !existing.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return text
        }
        if existing.hasSuffix("\n") || existing.hasSuffix(" ") || existing.hasSuffix("\t") {
            return "\(existing)\(text)"
        }
        return "\(existing)\n\(text)"
    }
}

/// Boxless, floating **What next?** action strip rendered directly on the chat canvas below
/// assistant messages containing a `::next{...}` directive. Tapping any chip drafts text
/// into the composer and never auto-sends.
public struct WhatNextCardView: View {
    public let directive: NextDirective
    public let showActions: Bool
    public let onSelectDraft: (String) -> Void

    @Environment(\.palette) private var palette

    public init(
        directive: NextDirective,
        showActions: Bool = true,
        onSelectDraft: @escaping (String) -> Void
    ) {
        self.directive = directive
        self.showActions = showActions
        self.onSelectDraft = onSelectDraft
    }

    private var hasBriefing: Bool {
        showActions && (directive.summary != nil || directive.result != nil)
    }

    private var hasActions: Bool {
        showActions && (!directive.reply.isEmpty || !directive.ask.isEmpty)
    }

    public var body: some View {
        if hasBriefing || hasActions || !directive.notes.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                if hasBriefing || hasActions {
                    Rectangle()
                        .fill(palette.line.opacity(0.5))
                        .frame(height: 0.75)
                }

                if hasBriefing {
                    VStack(alignment: .leading, spacing: 3) {
                        if let summary = directive.summary {
                            Text(summary)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.inkMuted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if let result = directive.result {
                            Text(result)
                                .font(.subheadline)
                                .foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                if hasActions {
                    VStack(alignment: .leading, spacing: 10) {
                        if !directive.reply.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                sectionHeader("Reply")
                                WrappingChipLayout(horizontalSpacing: 8, verticalSpacing: 8) {
                                    ForEach(directive.reply, id: \.self) { item in
                                        replyChip(item)
                                    }
                                }
                            }
                        }
                        if !directive.ask.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                sectionHeader("Ask for")
                                WrappingChipLayout(horizontalSpacing: 8, verticalSpacing: 8) {
                                    ForEach(directive.ask, id: \.self) { item in
                                        askChip(item)
                                    }
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                if !directive.notes.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(directive.notes) { note in
                            btwRow(note)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.top, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("what-next-card")
        }
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(palette.inkMuted)
            .tracking(0.3)
    }

    private func replyChip(_ text: String) -> some View {
        Button {
            PitchforkHaptics.selection()
            onSelectDraft(text)
        } label: {
            Text(text)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 13)
                .padding(.vertical, 7)
                .frame(minHeight: 36)
                .background(palette.accent.opacity(0.12), in: Capsule())
                .overlay(Capsule().strokeBorder(palette.accent.opacity(0.35), lineWidth: 0.75))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Drafts this reply")
        .accessibilityIdentifier("what-next-reply")
    }

    private func askChip(_ text: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
        return Button {
            PitchforkHaptics.selection()
            onSelectDraft(text)
        } label: {
            Text(text)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .frame(minHeight: 36)
                .background(palette.bgElevated.opacity(0.5), in: shape)
                .overlay(
                    shape.strokeBorder(
                        palette.lineStrong,
                        style: StrokeStyle(lineWidth: 0.9, dash: [4, 3])
                    )
                )
                .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Drafts this request")
        .accessibilityIdentifier("what-next-ask")
    }

    @ViewBuilder
    private func btwRow(_ note: NextBtwNote) -> some View {
        if note.actions.isEmpty {
            Button {
                PitchforkHaptics.selection()
                onSelectDraft(note.defaultDraftText)
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if note.isBug {
                        Circle()
                            .fill(palette.danger)
                            .frame(width: 5, height: 5)
                            .alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 3 }
                    }
                    Text(note.text)
                        .font(.caption)
                        .foregroundStyle(note.isBug ? palette.inkSecondary : palette.inkMuted)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    Image(systemName: "arrow.turn.down.left")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundStyle(note.isBug ? palette.danger : palette.inkMuted.opacity(0.8))
                }
                .padding(.vertical, 3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Drafts a follow-up referencing this note")
            .accessibilityIdentifier("what-next-btw-note")
        } else {
            WrappingChipLayout(horizontalSpacing: 6, verticalSpacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if note.isBug {
                        Circle()
                            .fill(palette.danger)
                            .frame(width: 5, height: 5)
                            .alignmentGuide(.firstTextBaseline) { d in d[VerticalAlignment.center] + 3 }
                    }
                    Text(note.text)
                        .font(.caption)
                        .foregroundStyle(note.isBug ? palette.inkSecondary : palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                ForEach(Array(note.actions.enumerated()), id: \.element.id) { index, action in
                    HStack(spacing: 6) {
                        if index > 0 {
                            Text("·")
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted.opacity(0.5))
                        }
                        btwActionChip(action, isBug: note.isBug)
                    }
                }
            }
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func btwActionChip(_ action: NextBtwAction, isBug: Bool) -> some View {
        let isFixAction = isBug || action.label.lowercased() == "fix this"
        return Button {
            PitchforkHaptics.selection()
            onSelectDraft(action.draftText)
        } label: {
            Text(action.label)
                .font(.caption.weight(.medium))
                .foregroundStyle(isFixAction ? palette.danger : palette.accent)
                .underline(false)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 2)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint("Drafts this action")
        .accessibilityIdentifier("what-next-btw-action")
    }
}

/// Flow layout that wraps chips neatly across rows and constrains oversized chips to the
/// container width so narrow folded iPhone Duo viewports never overflow horizontally.
struct WrappingChipLayout: Layout {
    var horizontalSpacing: CGFloat = 8
    var verticalSpacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .greatestFiniteMagnitude
        let rows = computeRows(maxWidth: maxWidth, subviews: subviews)
        let width = rows.map(\.width).max() ?? 0
        let height = rows.enumerated().reduce(CGFloat(0)) { partial, entry in
            partial + entry.element.height + (entry.offset > 0 ? verticalSpacing : 0)
        }
        return CGSize(
            width: proposal.width.map { min($0, max(width, 0)) } ?? width,
            height: height
        )
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in rows {
            var x = bounds.minX
            for item in row.items {
                subviews[item.index].place(
                    at: CGPoint(x: x, y: y),
                    anchor: .topLeading,
                    proposal: ProposedViewSize(width: item.size.width, height: item.size.height)
                )
                x += item.size.width + horizontalSpacing
            }
            y += row.height + verticalSpacing
        }
    }

    private struct PlacedItem {
        let index: Int
        let size: CGSize
    }

    private struct Row {
        var items: [PlacedItem] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func computeRows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
        guard !subviews.isEmpty else { return [] }
        let finiteWidth = maxWidth.isFinite && maxWidth > 0 ? maxWidth : nil
        var rows: [Row] = []
        var current = Row()

        for index in subviews.indices {
            let subview = subviews[index]
            let ideal = subview.sizeThatFits(.unspecified)
            let itemSize: CGSize
            if let finiteWidth, ideal.width > finiteWidth {
                itemSize = subview.sizeThatFits(ProposedViewSize(width: finiteWidth, height: nil))
            } else {
                itemSize = ideal
            }

            let spacing = current.items.isEmpty ? 0 : horizontalSpacing
            if let finiteWidth, !current.items.isEmpty, current.width + spacing + itemSize.width > finiteWidth {
                rows.append(current)
                current = Row(
                    items: [PlacedItem(index: index, size: itemSize)],
                    width: itemSize.width,
                    height: itemSize.height
                )
            } else {
                current.items.append(PlacedItem(index: index, size: itemSize))
                current.width += spacing + itemSize.width
                current.height = max(current.height, itemSize.height)
            }
        }

        if !current.items.isEmpty {
            rows.append(current)
        }
        return rows
    }
}
