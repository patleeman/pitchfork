import Foundation

public extension String {
    /// Normalizes whitespace and truncates text cleanly to at most `maxLength` characters,
    /// appending an ellipsis (`…`) when shortened.
    ///
    /// - Parameters:
    ///   - maxLength: Maximum character length of the returned string including the ellipsis.
    ///   - wordBoundary: When `true`, snaps back to the last space beyond half of `maxLength`
    ///     so preview prose doesn't cut mid-word.
    ///   - collapseWhitespace: When `true`, replaces control chars (< 0x20) and runs of whitespace
    ///     with a single space before trimming and truncating.
    func pitchforkTruncated(
        to maxLength: Int,
        wordBoundary: Bool = false,
        collapseWhitespace: Bool = true
    ) -> String {
        let base: String
        if collapseWhitespace {
            let sanitized = String(String.UnicodeScalarView(unicodeScalars.map { scalar in
                scalar.value < 0x20 ? " " : scalar
            }))
            base = sanitized.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        } else {
            base = trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard base.count > maxLength else { return base }
        guard maxLength > 1 else {
            return String(base.prefix(max(0, maxLength)))
        }
        var prefix = String(base.prefix(maxLength - 1))
        if wordBoundary,
           let lastSpace = prefix.lastIndex(of: " "),
           prefix.distance(from: prefix.startIndex, to: lastSpace) > maxLength / 2 {
            prefix = String(prefix[..<lastSpace])
        }
        return prefix.trimmingCharacters(in: .whitespacesAndNewlines) + "…"
    }
}
