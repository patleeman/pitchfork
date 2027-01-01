import Foundation
import Observation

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
    }

    private let defaults: UserDefaults

    public var daemonURL: String {
        didSet { defaults.set(Self.normalizeURL(daemonURL), forKey: Keys.daemonURL) }
    }

    public var demoMode: Bool {
        didSet { defaults.set(demoMode, forKey: Keys.demoMode) }
    }

    public var themeMode: AppThemeMode {
        didSet { defaults.set(themeMode.rawValue, forKey: Keys.themeMode) }
    }

    public var lastSeenSeq: Int {
        didSet { defaults.set(lastSeenSeq, forKey: Keys.lastSeenSeq) }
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

        self.daemonURL = Self.normalizeURL(defaults.string(forKey: Keys.daemonURL) ?? "")
        if launchDemo {
            self.demoMode = true
        } else if defaults.object(forKey: Keys.demoMode) != nil {
            self.demoMode = defaults.bool(forKey: Keys.demoMode)
        } else {
            self.demoMode = false
        }
        let rawTheme = defaults.string(forKey: Keys.themeMode) ?? AppThemeMode.studioDark.rawValue
        self.themeMode = AppThemeMode(rawValue: rawTheme) ?? .studioDark
        self.lastSeenSeq = defaults.integer(forKey: Keys.lastSeenSeq)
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

    public var hasConfiguredServer: Bool {
        !Self.normalizeURL(daemonURL).isEmpty && URL(string: Self.normalizeURL(daemonURL)) != nil
    }

    public var bearerToken: String {
        get { KeychainStore.readToken() ?? "" }
        set { KeychainStore.saveToken(newValue) }
    }

    public static func normalizeURL(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return trimmed
    }
}
