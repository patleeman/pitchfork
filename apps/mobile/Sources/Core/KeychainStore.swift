import Foundation
import Security

/// Stores fkd bearer tokens in the iOS Keychain, isolated by normalized server URL.
public enum KeychainStore: Sendable {
    private static let service = "com.example.pitchfork.mobile"
    private static let legacyTokenAccount = "fkd-bearer-token"

    public enum TokenReadResult: Equatable, Sendable {
        case found(String)
        case notFound
        case failure(OSStatus)
    }

    #if DEBUG
    final class InMemoryTestBackend: @unchecked Sendable {
        private let lock = NSLock()
        private var values: [String: String] = [:]
        var failSave: Bool = false
        var failLoad: Bool = false
        var failDelete: Bool = false

        func readResult(account: String) -> TokenReadResult {
            lock.lock()
            defer { lock.unlock() }
            if failLoad {
                return .failure(errSecInteractionNotAllowed)
            }
            guard let value = values[account] else {
                return .notFound
            }
            return .found(value)
        }

        func read(account: String) -> String? {
            if case .found(let value) = readResult(account: account) {
                return value
            }
            return nil
        }

        func save(_ token: String, account: String) -> Bool {
            lock.lock()
            let shouldFail = failSave
            lock.unlock()
            if shouldFail { return false }
            let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return delete(account: account) }
            lock.lock()
            defer { lock.unlock() }
            values[account] = trimmed
            return true
        }

        func delete(account: String) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if failDelete { return false }
            values.removeValue(forKey: account)
            return true
        }
    }

    nonisolated(unsafe) static var testBackend: InMemoryTestBackend?
    #endif

    /// Stable Keychain account for a server. The normalized URL is also the saved-server ID.
    public static func accountKey(for serverURL: String) -> String {
        AppSettings.normalizeURL(serverURL)
    }

    // MARK: - Server-scoped tokens

    public static func readToken(serverURL: String) -> String? {
        readToken(account: accountKey(for: serverURL))
    }

    public static func readTokenResult(serverURL: String) -> TokenReadResult {
        readTokenResult(account: accountKey(for: serverURL))
    }

    @discardableResult
    public static func saveToken(_ token: String, serverURL: String) -> Bool {
        saveToken(token, account: accountKey(for: serverURL))
    }

    @discardableResult
    public static func deleteToken(serverURL: String) -> Bool {
        deleteToken(account: accountKey(for: serverURL))
    }

    // MARK: - Legacy single-server tokens

    /// Reads the pre-multi-server token. New code should use `readToken(serverURL:)`.
    public static func readToken() -> String? {
        readToken(account: legacyTokenAccount)
    }

    public static func readTokenResult() -> TokenReadResult {
        readTokenResult(account: legacyTokenAccount)
    }

    @discardableResult
    public static func saveToken(_ token: String) -> Bool {
        saveToken(token, account: legacyTokenAccount)
    }

    @discardableResult
    public static func deleteToken() -> Bool {
        deleteToken(account: legacyTokenAccount)
    }

    private static func readToken(account: String) -> String? {
        if case .found(let value) = readTokenResult(account: account) {
            return value
        }
        return nil
    }

    private static func readTokenResult(account: String) -> TokenReadResult {
        #if DEBUG
        if let testBackend {
            return testBackend.readResult(account: account)
        }
        #endif
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound {
            return .notFound
        }
        guard status == errSecSuccess else {
            return .failure(status)
        }
        guard let data = result as? Data else {
            return .failure(errSecDecode)
        }
        if data.isEmpty {
            return .notFound
        }
        guard let value = String(data: data, encoding: .utf8) else {
            return .failure(errSecDecode)
        }
        return value.isEmpty ? .notFound : .found(value)
    }

    @discardableResult
    private static func saveToken(_ token: String, account: String) -> Bool {
        #if DEBUG
        if let testBackend {
            return testBackend.save(token, account: account)
        }
        #endif
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return deleteToken(account: account)
        }
        let data = Data(trimmed.utf8)
        let match: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(match as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return true
        }
        var insert = match
        insert[kSecValueData as String] = data
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(insert as CFDictionary, nil) == errSecSuccess
    }

    @discardableResult
    private static func deleteToken(account: String) -> Bool {
        #if DEBUG
        if let testBackend {
            return testBackend.delete(account: account)
        }
        #endif
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}
