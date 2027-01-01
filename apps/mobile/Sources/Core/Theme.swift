import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public enum AppThemeMode: String, CaseIterable, Identifiable, Sendable, Codable {
    case studioDark = "studio_dark"
    case studioLight = "studio_light"
    case system = "system"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .studioDark: return "Studio Dark"
        case .studioLight: return "Studio Light"
        case .system: return "System"
        }
    }

    public var preferredColorScheme: ColorScheme? {
        switch self {
        case .studioDark: return .dark
        case .studioLight: return .light
        case .system: return nil
        }
    }
}

/// Studio-inspired achromatic palette matching Pitchfork Desktop's Mineral (Dark) & Mist (Light).
public struct PitchforkPalette: Sendable {
    public let isDark: Bool
    public let bg: Color
    public let bgElevated: Color
    public let surface: Color
    public let surfaceHover: Color
    public let line: Color
    public let lineStrong: Color
    public let ink: Color
    public let inkSecondary: Color
    public let inkMuted: Color
    public let accent: Color
    public let accentSoft: Color
    public let info: Color
    public let important: Color
    public let link: Color
    public let codeInk: Color
    public let codeBg: Color
    public let userBubble: Color
    public let userBubbleBorder: Color
    public let userBubbleInk: Color
    public let elevatedCardFill: Color
    public let elevatedCardBorder: Color
    public let activityStripFill: Color
    public let activityStripBorder: Color
    public let positive: Color
    public let warning: Color
    public let danger: Color
    public let syntaxKeyword: Color
    public let syntaxString: Color
    public let syntaxComment: Color
    public let syntaxNumber: Color
    public let syntaxType: Color

    public static let dark = PitchforkPalette(
        isDark: true,
        bg: Color(red: 0.067, green: 0.071, blue: 0.078),          // #111214
        bgElevated: Color(red: 0.094, green: 0.098, blue: 0.110),  // #18191C
        surface: Color(red: 0.118, green: 0.122, blue: 0.137),     // #1E1F23
        surfaceHover: Color(red: 0.153, green: 0.157, blue: 0.176),// #27282D
        line: Color.white.opacity(0.09),
        lineStrong: Color.white.opacity(0.16),
        ink: Color(red: 0.937, green: 0.945, blue: 0.965),         // #EFF1F6 crisp primary prose ink
        inkSecondary: Color(red: 0.690, green: 0.706, blue: 0.737),
        inkMuted: Color(red: 0.494, green: 0.514, blue: 0.553),
        accent: Color(red: 0.490, green: 0.659, blue: 0.941),      // #7DA8F0 paper-blue
        accentSoft: Color(red: 0.490, green: 0.659, blue: 0.941).opacity(0.14),
        info: Color(red: 0.424, green: 0.714, blue: 0.961),        // #6CB6F5 sky
        important: Color(red: 0.655, green: 0.573, blue: 0.941),   // #A792F0 indigo/violet
        link: Color(red: 0.459, green: 0.722, blue: 1.000),        // #75B8FF link sky
        codeInk: Color(red: 0.937, green: 0.945, blue: 0.965),     // #EFF1F6 neutral ink
        codeBg: Color.white.opacity(0.07),                         // subtle neutral chip fill
        userBubble: Color(red: 0.17, green: 0.185, blue: 0.225),   // distinct elevated slate
        userBubbleBorder: Color.white.opacity(0.16),
        userBubbleInk: Color(red: 0.965, green: 0.973, blue: 0.984), // #F6F8FB
        elevatedCardFill: Color.white.opacity(0.065),
        elevatedCardBorder: Color.white.opacity(0.12),
        activityStripFill: Color.white.opacity(0.04),
        activityStripBorder: Color.white.opacity(0.08),
        positive: Color(red: 0.349, green: 0.733, blue: 0.533),    // #59BB88 emerald
        warning: Color(red: 0.898, green: 0.663, blue: 0.302),     // #E5A94D amber
        danger: Color(red: 0.890, green: 0.412, blue: 0.396),      // #E36965 coral
        syntaxKeyword: Color(red: 0.678, green: 0.616, blue: 0.820), // muted lavender
        syntaxString: Color(red: 0.545, green: 0.725, blue: 0.596),  // muted sage
        syntaxComment: Color(red: 0.494, green: 0.514, blue: 0.553), // quiet gray
        syntaxNumber: Color(red: 0.820, green: 0.690, blue: 0.498),  // muted sand
        syntaxType: Color(red: 0.525, green: 0.706, blue: 0.796)     // muted steel blue
    )

    public static let light = PitchforkPalette(
        isDark: false,
        bg: Color(red: 0.980, green: 0.980, blue: 0.980),          // #FAFAFA
        bgElevated: Color.white,
        surface: Color(red: 0.949, green: 0.953, blue: 0.961),     // #F2F3F5
        surfaceHover: Color(red: 0.918, green: 0.922, blue: 0.933),
        line: Color.black.opacity(0.08),
        lineStrong: Color.black.opacity(0.15),
        ink: Color(red: 0.110, green: 0.118, blue: 0.133),
        inkSecondary: Color(red: 0.333, green: 0.357, blue: 0.400),
        inkMuted: Color(red: 0.518, green: 0.541, blue: 0.580),
        accent: Color(red: 0.212, green: 0.416, blue: 0.741),      // #366ABD
        accentSoft: Color(red: 0.212, green: 0.416, blue: 0.741).opacity(0.10),
        info: Color(red: 0.114, green: 0.373, blue: 0.659),        // #1D5FA8 sky
        important: Color(red: 0.357, green: 0.247, blue: 0.659),   // #5B3FA8 indigo
        link: Color(red: 0.090, green: 0.361, blue: 0.827),        // #175CD3 link blue
        codeInk: Color(red: 0.110, green: 0.118, blue: 0.133),     // neutral primary ink
        codeBg: Color.black.opacity(0.055),                        // subtle neutral chip fill
        userBubble: Color(red: 0.949, green: 0.953, blue: 0.961),  // #F2F3F5 neutral elevated surface
        userBubbleBorder: Color.black.opacity(0.08),
        userBubbleInk: Color(red: 0.110, green: 0.118, blue: 0.133),
        elevatedCardFill: Color.black.opacity(0.04),
        elevatedCardBorder: Color.black.opacity(0.09),
        activityStripFill: Color.black.opacity(0.025),
        activityStripBorder: Color.black.opacity(0.07),
        positive: Color(red: 0.082, green: 0.502, blue: 0.239),    // #15803D emerald
        warning: Color(red: 0.561, green: 0.329, blue: 0.020),     // #8F5405 amber
        danger: Color(red: 0.706, green: 0.137, blue: 0.094),      // #B42318 coral/red
        syntaxKeyword: Color(red: 0.408, green: 0.302, blue: 0.612), // muted plum
        syntaxString: Color(red: 0.196, green: 0.435, blue: 0.278),  // muted forest
        syntaxComment: Color(red: 0.431, green: 0.459, blue: 0.506), // quiet gray
        syntaxNumber: Color(red: 0.541, green: 0.369, blue: 0.145),  // muted ochre
        syntaxType: Color(red: 0.188, green: 0.424, blue: 0.545)     // muted slate blue
    )

    public static func forScheme(_ scheme: ColorScheme) -> PitchforkPalette {
        scheme == .dark ? .dark : .light
    }

    public static func color(fromHex hex: String?, fallback: Color) -> Color {
        guard let hex else { return fallback }
        var cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("#") { cleaned.removeFirst() }
        guard cleaned.count == 6, let value = UInt64(cleaned, radix: 16) else { return fallback }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        return Color(red: r, green: g, blue: b)
    }
}

private struct PaletteKey: EnvironmentKey {
    static let defaultValue: PitchforkPalette = .dark
}

public extension EnvironmentValues {
    var palette: PitchforkPalette {
        get { self[PaletteKey.self] }
        set { self[PaletteKey.self] = newValue }
    }
}

public enum PitchforkMetrics {
    public static let radiusXS: CGFloat = 6
    public static let radiusSM: CGFloat = 8
    public static let radiusMD: CGFloat = 10
    public static let radiusLG: CGFloat = 14
    public static let radiusPill: CGFloat = 999
}

public struct GlassSurfaceModifier: ViewModifier {
    let cornerRadius: CGFloat
    @Environment(\.palette) private var palette

    public func body(content: Content) -> some View {
        content
            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(palette.line, lineWidth: 0.75)
            )
    }
}

public extension View {
    func pitchforkGlass(cornerRadius: CGFloat = PitchforkMetrics.radiusMD) -> some View {
        modifier(GlassSurfaceModifier(cornerRadius: cornerRadius))
    }

    func tabularDigits() -> some View {
        monospacedDigit()
    }
}

@MainActor
public enum PitchforkHaptics {
    public static var isEnabled: Bool = true

    public static func light() {
        guard isEnabled else { return }
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    public static func selection() {
        guard isEnabled else { return }
        #if canImport(UIKit)
        UISelectionFeedbackGenerator().selectionChanged()
        #endif
    }

    public static func medium() {
        guard isEnabled else { return }
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        #endif
    }

    public static func success() {
        guard isEnabled else { return }
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        #endif
    }

    public static func warning() {
        guard isEnabled else { return }
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        #endif
    }

    public static func error() {
        guard isEnabled else { return }
        #if canImport(UIKit)
        UINotificationFeedbackGenerator().notificationOccurred(.error)
        #endif
    }
}

public enum PitchforkTime {
    private static let isoWithFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let isoWithoutFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: false)
    private static let clockFormat = Date.FormatStyle()
        .hour(.twoDigits(amPM: .omitted))
        .minute(.twoDigits)

    public static func parse(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        if let d = try? isoWithFraction.parse(raw) {
            return d
        }
        return try? isoWithoutFraction.parse(raw)
    }

    public static func isoString(_ date: Date = Date()) -> String {
        date.formatted(isoWithFraction)
    }

    public static func clockLabel(_ raw: String?) -> String {
        guard let date = parse(raw) else { return "" }
        return date.formatted(clockFormat)
    }

    public static func compactAge(since raw: String?, now: Date = Date()) -> String {
        guard let date = parse(raw) else { return "" }
        let seconds = max(0, Int(now.timeIntervalSince(date)))
        if seconds < 45 { return "now" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h" }
        let days = hours / 24
        return "\(days)d"
    }

    public static func elapsedLabel(since raw: String?, now: Date = Date()) -> String {
        guard let date = parse(raw) else { return "" }
        let seconds = max(0, Int(now.timeIntervalSince(date)))
        if seconds < 60 { return "\(seconds)s" }
        let minutes = seconds / 60
        let rest = seconds % 60
        if minutes < 60 { return rest > 0 ? "\(minutes)m \(rest)s" : "\(minutes)m" }
        let hours = minutes / 60
        return "\(hours)h \(minutes % 60)m"
    }
}
