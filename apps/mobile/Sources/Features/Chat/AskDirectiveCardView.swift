import SwiftUI

/// Compact inline fallback card for `::ask{...}` directives when no matching open
/// Attention Dock item is active. Options draft cleanly into the composer without
/// auto-sending so the user stays in control.
public struct AskDirectiveCardView: View {
    public let directive: AskDirective
    public let onSelectOption: (AskDirectiveOption) -> Void

    @Environment(\.palette) private var palette

    public init(
        directive: AskDirective,
        onSelectOption: @escaping (AskDirectiveOption) -> Void
    ) {
        self.directive = directive
        self.onSelectOption = onSelectOption
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Circle()
                    .fill(directive.urgent ? palette.warning : palette.accent)
                    .frame(width: 6, height: 6)
                Text(directive.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !directive.options.isEmpty {
                WrappingChipLayout(horizontalSpacing: 8, verticalSpacing: 6) {
                    ForEach(directive.options) { option in
                        Button {
                            PitchforkHaptics.selection()
                            onSelectOption(option)
                        } label: {
                            Text(option.label)
                                .font(.caption.weight(.medium))
                                .lineLimit(1)
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(palette.surface, in: Capsule())
                                .overlay(
                                    Capsule().strokeBorder(palette.lineStrong, lineWidth: 0.75)
                                )
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(option.label)
                        .accessibilityHint("Drafts this reply in the composer")
                        .accessibilityIdentifier("ask-directive-option-\(option.id)")
                    }
                }
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.surface.opacity(palette.isDark ? 0.45 : 0.65), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                .strokeBorder(palette.lineStrong, lineWidth: 0.6)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ask-directive-card")
    }
}
