import Foundation
import Observation

public struct SavedServer: Codable, Identifiable, Equatable, Sendable {
    public var id: String
    public var name: String
    public var url: String
    public var lastConnectedAt: Date?
    public var lastSeenSeq: Int

    public init(
        id: String,
        name: String,
        url: String,
        lastConnectedAt: Date? = nil,
        lastSeenSeq: Int = 0
    ) {
        self.id = id
        self.name = name
        self.url = url
        self.lastConnectedAt = lastConnectedAt
        self.lastSeenSeq = lastSeenSeq
    }
}

@Observable
@MainActor
public final class AppSettings {
    private enum Keys {
        static let daemonURL = "pitchfork.daemonURL"
        static let demoMode = "pitchfork.demoMode"
        static let themeMode = "pitchfork.themeMode"
        static let lastSeenSeq = "pitchfork.lastSeenSeq"
        static let hapticsEnabled = "pitchfork.hapticsEnabled"
        static let showWhatNextCards = "pitchfork.showWhatNextCards"
        static let apnsToken = "pitchfork.apnsToken"
        static let pushEnabled = "pitchfork.pushEnabled"
        static let selectedProvider = "pitchfork.selectedProvider"
        static let selectedModel = "pitchfork.selectedModel"
        static let selectedReasoning = "pitchfork.selectedReasoning"
        static let emojiReactionsRaw = "pitchfork.emojiReactionsRaw"
        static let showReactionsInAssistantBar = "pitchfork.showReactionsInAssistantBar"
        static let showReactionsInSelectionMenu = "pitchfork.showReactionsInSelectionMenu"
        static let savedServers = "pitchfork.savedServers"
        static let activeServerId = "pitchfork.activeServerId"
        static let legacyMigrationComplete = "pitchfork.legacyServerMigrationComplete"
    }

    private let defaults: UserDefaults

    public var savedServers: [SavedServer] = [] {
        didSet { persistSavedServers() }
    }

    public var activeServerId: String? {
        didSet { defaults.set(activeServerId, forKey: Keys.activeServerId) }
    }

    public var demoMode: Bool {
        didSet { defaults.set(demoMode, forKey: Keys.demoMode) }
    }

    public var themeMode: AppThemeMode {
        didSet { defaults.set(themeMode.rawValue, forKey: Keys.themeMode) }
    }

    public var hapticsEnabled: Bool {
        didSet {
            defaults.set(hapticsEnabled, forKey: Keys.hapticsEnabled)
            PitchforkHaptics.isEnabled = hapticsEnabled
        }
    }

    public var showWhatNextCards: Bool {
        didSet { defaults.set(showWhatNextCards, forKey: Keys.showWhatNextCards) }
    }

    public var apnsDeviceToken: String {
        didSet { defaults.set(apnsDeviceToken, forKey: Keys.apnsToken) }
    }

    public var pushEnabled: Bool {
        didSet { defaults.set(pushEnabled, forKey: Keys.pushEnabled) }
    }

    public var selectedProvider: String {
        didSet { defaults.set(selectedProvider, forKey: Keys.selectedProvider) }
    }

    public var selectedModel: String {
        didSet { defaults.set(selectedModel, forKey: Keys.selectedModel) }
    }

    public var selectedReasoning: String {
        didSet { defaults.set(selectedReasoning, forKey: Keys.selectedReasoning) }
    }

    public var emojiReactionsRaw: String {
        didSet { defaults.set(emojiReactionsRaw, forKey: Keys.emojiReactionsRaw) }
    }

    public var showReactionsInAssistantBar: Bool {
        didSet { defaults.set(showReactionsInAssistantBar, forKey: Keys.showReactionsInAssistantBar) }
    }

    public var showReactionsInSelectionMenu: Bool {
        didSet { defaults.set(showReactionsInSelectionMenu, forKey: Keys.showReactionsInSelectionMenu) }
    }

    public var parsedEmojiReactions: [EmojiReactionItem] {
        EmojiReactionParser.parse(emojiReactionsRaw)
    }

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let args = ProcessInfo.processInfo.arguments
        #if DEBUG || targetEnvironment(simulator)
        let launchStress = args.contains("-qaStress") || args.contains("--stress") || args.contains("fixture=stress") || ProcessInfo.processInfo.environment["PITCHFORK_QA_STRESS"] == "1"
        #else
        let launchStress = false
        #endif
        let launchDemo = launchStress || args.contains("-demo") || args.contains("--demo") || args.contains("demo=1")

        let restoredServers = Self.loadSavedServers(from: defaults)
        let legacyURL = Self.normalizeURL(defaults.string(forKey: Keys.daemonURL) ?? "")
        let migrationDone = defaults.bool(forKey: Keys.legacyMigrationComplete)
        var migratedServers = restoredServers
        let restoredActiveID = defaults.string(forKey: Keys.activeServerId)
        var resolvedActiveID = migratedServers.contains(where: { $0.id == restoredActiveID })
            ? restoredActiveID
            : migratedServers.first?.id

        // A legacy profile owns the old shared token. Read it with OSStatus awareness,
        // copy it once, persist migrated servers first, then clear legacy keys and mark
        // migration complete last so an interruption never loses a profile or token.
        if !migrationDone, migratedServers.isEmpty, !legacyURL.isEmpty {
            let legacyToken: String?
            let canProceed: Bool
            switch KeychainStore.readTokenResult() {
            case .found(let token):
                legacyToken = token
                canProceed = KeychainStore.saveToken(token, serverURL: legacyURL)
            case .notFound:
                legacyToken = nil
                canProceed = true
            case .failure:
                legacyToken = nil
                canProceed = false
            }
            if canProceed {
                let host = URL(string: legacyURL)?.host ?? legacyURL
                let migratedServer = SavedServer(
                    id: KeychainStore.accountKey(for: legacyURL),
                    name: host,
                    url: legacyURL,
                    lastSeenSeq: defaults.integer(forKey: Keys.lastSeenSeq)
                )
                migratedServers = [migratedServer]
                resolvedActiveID = migratedServer.id

                // Commit migrated state BEFORE clearing legacy keys or setting the done flag.
                if let data = try? JSONEncoder().encode(migratedServers) {
                    defaults.set(data, forKey: Keys.savedServers)
                    defaults.set(resolvedActiveID, forKey: Keys.activeServerId)
                    defaults.removeObject(forKey: Keys.daemonURL)
                    defaults.removeObject(forKey: Keys.lastSeenSeq)
                    let legacyDeleted = legacyToken == nil || KeychainStore.deleteToken()
                    if legacyDeleted {
                        defaults.set(true, forKey: Keys.legacyMigrationComplete)
                    }
                }
            }
        } else if !migrationDone, !migratedServers.isEmpty {
            defaults.removeObject(forKey: Keys.daemonURL)
            defaults.removeObject(forKey: Keys.lastSeenSeq)
            if KeychainStore.deleteToken() {
                defaults.set(true, forKey: Keys.legacyMigrationComplete)
            }
        }

        self.savedServers = migratedServers
        self.activeServerId = resolvedActiveID

        if launchDemo {
            self.demoMode = true
        } else if defaults.object(forKey: Keys.demoMode) != nil {
            self.demoMode = defaults.bool(forKey: Keys.demoMode)
        } else {
            self.demoMode = false
        }
        let rawTheme = defaults.string(forKey: Keys.themeMode) ?? AppThemeMode.studioDark.rawValue
        self.themeMode = AppThemeMode(rawValue: rawTheme) ?? .studioDark
        if defaults.object(forKey: Keys.hapticsEnabled) != nil {
            self.hapticsEnabled = defaults.bool(forKey: Keys.hapticsEnabled)
        } else {
            self.hapticsEnabled = true
        }
        if defaults.object(forKey: Keys.showWhatNextCards) != nil {
            self.showWhatNextCards = defaults.bool(forKey: Keys.showWhatNextCards)
        } else {
            self.showWhatNextCards = true
        }
        self.apnsDeviceToken = defaults.string(forKey: Keys.apnsToken) ?? ""
        self.pushEnabled = defaults.bool(forKey: Keys.pushEnabled)
        self.selectedProvider = defaults.string(forKey: Keys.selectedProvider) ?? ""
        self.selectedModel = defaults.string(forKey: Keys.selectedModel) ?? ""
        self.selectedReasoning = defaults.string(forKey: Keys.selectedReasoning) ?? "medium"
        self.emojiReactionsRaw = defaults.string(forKey: Keys.emojiReactionsRaw) ?? EmojiReactionParser.defaultItems
        if defaults.object(forKey: Keys.showReactionsInAssistantBar) != nil {
            self.showReactionsInAssistantBar = defaults.bool(forKey: Keys.showReactionsInAssistantBar)
        } else {
            self.showReactionsInAssistantBar = true
        }
        if defaults.object(forKey: Keys.showReactionsInSelectionMenu) != nil {
            self.showReactionsInSelectionMenu = defaults.bool(forKey: Keys.showReactionsInSelectionMenu)
        } else {
            self.showReactionsInSelectionMenu = true
        }
        PitchforkHaptics.isEnabled = self.hapticsEnabled
    }

    public var activeServer: SavedServer? {
        savedServers.first { $0.id == activeServerId }
    }

    public var daemonURL: String {
        get { activeServer?.url ?? "" }
        set {
            let normalized = Self.normalizeURL(newValue)
            guard !normalized.isEmpty, let activeServer else { return }
            updateServer(id: activeServer.id, name: activeServer.name, url: normalized, token: nil)
        }
    }

    public var hasConfiguredServer: Bool {
        guard let url = activeServer?.url, !url.isEmpty else { return false }
        guard let parsed = URL(string: url) else { return false }
        return parsed.scheme == "http" || parsed.scheme == "https"
    }

    public var bearerToken: String {
        get {
            guard let url = activeServer?.url, !url.isEmpty else { return "" }
            return KeychainStore.readToken(serverURL: url) ?? ""
        }
        set {
            guard let url = activeServer?.url, !url.isEmpty else { return }
            _ = KeychainStore.saveToken(newValue, serverURL: url)
        }
    }

    public var lastSeenSeq: Int {
        get { activeServer?.lastSeenSeq ?? 0 }
        set {
            guard let activeServer else { return }
            mutateServer(activeServer.id) { $0.lastSeenSeq = max(0, newValue) }
        }
    }

    public func server(id: String?) -> SavedServer? {
        savedServers.first { $0.id == id }
    }

    public func token(serverID: String?) -> String? {
        guard let server = server(id: serverID) else { return nil }
        return KeychainStore.readToken(serverURL: server.url)
    }

    @discardableResult
    public func addServer(
        name: String?,
        url: String,
        token: String? = nil,
        lastSeenSeq: Int? = nil,
        lastConnectedAt: Date? = nil
    ) -> SavedServer? {
        upsertServer(
            name: name,
            url: url,
            token: token,
            lastSeenSeq: lastSeenSeq,
            lastConnectedAt: lastConnectedAt
        )
    }

    @discardableResult
    public func upsertServer(
        name: String?,
        url: String,
        token: String? = nil,
        lastSeenSeq: Int? = nil,
        lastConnectedAt: Date? = nil
    ) -> SavedServer? {
        guard let normalized = Self.validServerURL(url) else { return nil }
        let existing = savedServers.first { $0.url == normalized }
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let defaultName = URL(string: normalized)?.host ?? normalized
        var server = existing ?? SavedServer(
            id: KeychainStore.accountKey(for: normalized),
            name: defaultName,
            url: normalized
        )
        if let trimmedName, !trimmedName.isEmpty {
            server.name = trimmedName
        }
        server.url = normalized
        if let lastSeenSeq {
            server.lastSeenSeq = max(0, lastSeenSeq)
        }
        if let lastConnectedAt {
            server.lastConnectedAt = lastConnectedAt
        }

        if let token {
            _ = KeychainStore.saveToken(token, serverURL: normalized)
        } else if existing == nil {
            _ = KeychainStore.deleteToken(serverURL: normalized)
        }

        if let index = savedServers.firstIndex(where: { $0.id == server.id }) {
            savedServers[index] = server
        } else {
            savedServers.append(server)
        }
        if activeServerId == nil {
            activeServerId = server.id
        }
        return server
    }

    @discardableResult
    public func updateServer(
        id: String,
        name: String?,
        url: String,
        token: String? = nil,
        lastSeenSeq: Int? = nil,
        lastConnectedAt: Date? = nil
    ) -> SavedServer? {
        guard let existing = server(id: id), let normalized = Self.validServerURL(url) else { return nil }
        var updated = existing
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        updated.name = trimmedName?.isEmpty == false ? trimmedName ?? existing.name : existing.name
        updated.lastConnectedAt = lastConnectedAt ?? existing.lastConnectedAt
        if let lastSeenSeq {
            updated.lastSeenSeq = max(0, lastSeenSeq)
        }

        if existing.url != normalized,
           let targetIndex = savedServers.firstIndex(where: { $0.url == normalized && $0.id != existing.id }) {
            // The destination already owns this URL/account and cursor. Merge the edit
            // into it instead of creating duplicate IDs or carrying the source token over.
            var target = savedServers[targetIndex]
            if let trimmedName, !trimmedName.isEmpty {
                target.name = trimmedName
            }
            target.lastConnectedAt = lastConnectedAt ?? target.lastConnectedAt
            savedServers.remove(at: targetIndex)
            let activeID = activeServerId
            let removedIndex = savedServers.firstIndex { $0.id == existing.id }
            if let removedIndex {
                savedServers.remove(at: removedIndex)
            }
            _ = KeychainStore.deleteToken(serverURL: existing.url)
            savedServers.append(target)
            if activeID == existing.id {
                activeServerId = target.id
            }
            return target
        }

        if existing.url != normalized {
            // Never carry the original server's stored Keychain token or ledger cursor
            // across to a different normalized URL; only persist a token when explicitly provided.
            if let token {
                _ = KeychainStore.saveToken(token, serverURL: normalized)
            }
            updated.id = KeychainStore.accountKey(for: normalized)
            updated.url = normalized
            updated.lastSeenSeq = 0
            _ = KeychainStore.deleteToken(serverURL: existing.url)
        } else if let token {
            _ = KeychainStore.saveToken(token, serverURL: normalized)
        }

        if let index = savedServers.firstIndex(where: { $0.id == existing.id }) {
            savedServers[index] = updated
            if activeServerId == existing.id {
                activeServerId = updated.id
            }
        }
        return updated
    }

    @discardableResult
    public func renameServer(id: String, name: String) -> Bool {
        guard let index = savedServers.firstIndex(where: { $0.id == id }) else { return false }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        savedServers[index].name = trimmed
        return true
    }

    @discardableResult
    public func selectServer(id: String) -> Bool {
        guard savedServers.contains(where: { $0.id == id }), activeServerId != id else { return false }
        activeServerId = id
        return true
    }

    @discardableResult
    public func deleteServer(id: String) -> Bool {
        guard let index = savedServers.firstIndex(where: { $0.id == id }) else { return false }
        let removed = savedServers[index]
        savedServers.remove(at: index)
        KeychainStore.deleteToken(serverURL: removed.url)
        if activeServerId == removed.id {
            activeServerId = savedServers.first?.id
        }
        return true
    }

    public func touchServer(id: String, at date: Date = Date()) {
        mutateServer(id) { $0.lastConnectedAt = date }
    }

    func persistActiveServerLastSeenSeq() {
        guard let activeServer else { return }
        let seq = max(0, lastSeenSeq)
        mutateServer(activeServer.id) { $0.lastSeenSeq = seq }
    }

    private func mutateServer(_ id: String, _ transform: (inout SavedServer) -> Void) {
        guard let index = savedServers.firstIndex(where: { $0.id == id }) else { return }
        transform(&savedServers[index])
        persistSavedServers()
    }

    private func persistSavedServers() {
        if let data = try? JSONEncoder().encode(savedServers) {
            defaults.set(data, forKey: Keys.savedServers)
        }
    }

    private static func loadSavedServers(from defaults: UserDefaults) -> [SavedServer] {
        guard let data = defaults.data(forKey: Keys.savedServers) else { return [] }
        return (try? JSONDecoder().decode([SavedServer].self, from: data)) ?? []
    }

    nonisolated public static func normalizeURL(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return trimmed
    }

    private static func validServerURL(_ raw: String) -> String? {
        let normalized = normalizeURL(raw)
        guard !normalized.isEmpty,
              let url = URL(string: normalized),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines),
              !host.isEmpty
        else { return nil }
        return normalized
    }
}
