import Foundation

/// Parsed connection payload from a `pitchfork://pair` URI or raw HTTP(S) server URL.
public struct PairingPayload: Equatable, Sendable {
    public let url: String
    public let token: String?
    public let hostName: String?

    public init(url: String, token: String? = nil, hostName: String? = nil) {
        self.url = url
        self.token = token
        self.hostName = hostName
    }

    /// Friendly label for toasts and confirmation messages.
    public var displayName: String {
        if let hostName, !hostName.isEmpty {
            return hostName
        }
        if let parsed = URL(string: url), let host = parsed.host, !host.isEmpty {
            if let port = parsed.port {
                return "\(host):\(port)"
            }
            return host
        }
        return url
    }
}

/// Parses Pitchfork pairing deep links and raw server URL QR codes.
///
/// Supported formats:
/// - `pitchfork://pair?url=<encoded-base-url>[&name=<encoded-host-name>][&token=<encoded-token>]`
/// - `http://host[:port]` or `https://host[:port]`
public enum PairingURI {
    public static func parse(_ raw: String) -> PairingPayload? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains(where: { $0.isWhitespace || $0.isNewline }),
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased()
        else {
            return nil
        }

        switch scheme {
        case "pitchfork":
            guard components.host?.lowercased() == "pair",
                  components.path.isEmpty || components.path == "/"
            else {
                return nil
            }
            let items = components.queryItems ?? []
            guard let rawURL = firstValue(named: "url", in: items),
                  let normalizedURL = normalizeServerURL(rawURL)
            else {
                return nil
            }
            let token = nonEmptyTrimmed(firstValue(named: "token", in: items))
            let hostName = nonEmptyTrimmed(firstValue(named: "name", in: items))
            return PairingPayload(url: normalizedURL, token: token, hostName: hostName)

        case "http", "https":
            guard let normalizedURL = normalizeServerURL(trimmed) else {
                return nil
            }
            return PairingPayload(url: normalizedURL, token: nil, hostName: nil)

        default:
            return nil
        }
    }

    /// True when the string appears to be a `pitchfork://pair` deep link.
    public static func looksLikePairingLink(_ raw: String?) -> Bool {
        guard let raw else { return false }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed.hasPrefix("pitchfork://pair")
    }

    private static func firstValue(named name: String, in items: [URLQueryItem]) -> String? {
        items.first { $0.name.lowercased() == name }?.value
    }

    private static func nonEmptyTrimmed(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else {
            return nil
        }
        return trimmed
    }

    private static func normalizeServerURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains(where: { $0.isWhitespace || $0.isNewline }),
              var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty
        else {
            return nil
        }

        components.scheme = scheme
        var path = components.path
        while path.hasSuffix("/") {
            path.removeLast()
        }
        components.path = path

        guard let normalized = components.string, !normalized.isEmpty else {
            return nil
        }
        return normalized
    }
}
