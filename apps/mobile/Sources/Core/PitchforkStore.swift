import Foundation
import Observation
import os
import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

private let storeLogger = Logger(subsystem: "pitchfork.mobile", category: "store")

public enum RootTab: String, CaseIterable, Identifiable, Sendable {
    case main
    case library
    case wiki

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .main: return "Main"
        case .library: return "Library"
        case .wiki: return "Wiki"
        }
    }

    public var sfSymbol: String {
        switch self {
        case .main: return "bubble.left.and.text.bubble.right"
        case .library: return "square.grid.2x2"
        case .wiki: return "books.vertical"
        }
    }
}

public enum WorkbenchTab: String, CaseIterable, Identifiable, Sendable {
    case projects
    case library
    case wiki
    case thread
    case settings

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .projects: return "Projects"
        case .library: return "Library"
        case .wiki: return "Wiki"
        case .thread: return "Thread"
        case .settings: return "Settings"
        }
    }

    public var sfSymbol: String {
        switch self {
        case .projects: return "folder"
        case .library: return "square.grid.2x2"
        case .wiki: return "books.vertical"
        case .thread: return "arrow.branch"
        case .settings: return "gearshape"
        }
    }
}

public struct StagedImageAttachment: Identifiable, Sendable, Equatable {
    public let id: String
    public let filename: String
    public let mimeType: String
    public let data: Data
    public var uploadedHash: String?

    public init(id: String = UUID().uuidString, filename: String, mimeType: String, data: Data, uploadedHash: String? = nil) {
        self.id = id
        self.filename = filename
        self.mimeType = mimeType
        self.data = data
        self.uploadedHash = uploadedHash
    }
}

@Observable
@MainActor
public final class PitchforkStore {
    public let settings: AppSettings
    public private(set) var client: FkdClient?
    /// Monotonic counter bumped whenever the active daemon/demo identity changes so
    /// stale in-flight library responses never mutate the newly selected host's state.
    public private(set) var connectionGeneration: UInt64 = 0

    func isCurrentConnection(generation: UInt64, client: FkdClient?) -> Bool {
        connectionGeneration == generation && self.client === client
    }

    /// Resolves the bearer token to use when testing or saving an edited server profile.
    /// Never carries the original server's stored token across to a different normalized URL.
    public static func resolvedEditToken(
        originalURL: String,
        candidateURL: String,
        typedToken: String,
        storedOriginalToken: String?
    ) -> String? {
        let trimmedTyped = typedToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedTyped.isEmpty {
            return trimmedTyped
        }
        let normOriginal = AppSettings.normalizeURL(originalURL)
        let normCandidate = AppSettings.normalizeURL(candidateURL)
        guard !normOriginal.isEmpty, normOriginal == normCandidate else {
            return nil
        }
        return storedOriginalToken
    }

    func setClientForTesting(_ client: FkdClient?) {
        cancelInFlightLedgerSummaryTasks()
        self.client = client
        self.connectionGeneration &+= 1
    }

    #if DEBUG
    @ObservationIgnored var pushAuthorizationStatusProvider: (@MainActor () async -> UNAuthorizationStatus)?
    @ObservationIgnored var pushPermissionRequester: (@MainActor () async -> Bool)?
    @ObservationIgnored var remoteNotificationsRegistrar: (@MainActor () -> Void)?
    #endif
    private let stream = FkdStreamClient()
    /// Test seam for resolving server configurations without a real daemon.
    @ObservationIgnored var clientFactory: ((FkdClientConfig) -> FkdClient)?

    // Navigation & overlays
    public var selectedTab: RootTab = .main
    public var mainViewMode: MainViewMode = .chat
    public var projectSortMode: ProjectSortMode = .priority
    public var workbenchTab: WorkbenchTab = .projects
    public var workbenchOpen: Bool = true
    public var workbenchOnLeft: Bool = false
    /// Ordered list of watched Topic IDs shared globally across Main Chat, Status, Pages, and Designs.
    /// Empty means All Topics (`* All`).
    public var selectedTopicIds: [String] = [] {
        didSet {
            trayStateVersion &+= 1
            timelineVersion &+= 1
            if oldValue != selectedTopicIds {
                // Never carry a Discuss tether across project switches.
                discussingAttentionId = nil
            }
        }
    }
    /// Single-topic convenience synced to `selectedTopicIds` (`nil` when 0 or 2+ Topics are watched).
    public var activeTopicId: String? {
        get { selectedTopicIds.count == 1 ? selectedTopicIds.first : nil }
        set {
            if let id = newValue?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
                selectedTopicIds = [id]
            } else {
                selectedTopicIds = []
            }
        }
    }
    /// Global Project scope shared across Main Chat, Ledger, Library, and Composer (`nil` = All Projects or multi-project).
    public var selectedTopicId: String? {
        get { activeTopicId }
        set { activeTopicId = newValue }
    }
    public var selectedThreadId: String?
    public var jumpToLedgerSeq: Int?
    public var showHostSheet = false
    public var showModelPicker = false
    public var toastMessage: String?
    public var lastError: String?
    public var isLoading = false
    public var isRefreshing = false
    public var isLoadingOlder = false
    public var pushRegistrationNote: String?
    public var pushRouteMissing = false
    public var pushAuthorizationStatus: UNAuthorizationStatus = .notDetermined
    public var pushAPNsConfigured: Bool?
    public var isSendingTestPush = false
    public var isRegisteringPush = false

    // Live daemon state
    public var connectionState: ConnectionState = .disconnected
    public var latestSeq: Int = 0
    public var wikiCommit: String = ""
    public var defaultProvider: String = ""
    public var activeMainSegment: SegmentRecord?
    public static let deltaFlushInterval: Duration = .milliseconds(75)
    public static let statusBoardDebounceInterval: Duration = .milliseconds(700)
    public static let snapshotDebounceInterval: Duration = .milliseconds(800)
    public static let libraryDebounceInterval: Duration = .milliseconds(400)

    public var entries: [LedgerEntry] = [] {
        didSet { timelineVersion &+= 1 }
    }
    public var threadsById: [String: ThreadSummary] = [:] {
        didSet {
            timelineVersion &+= 1
            trayStateVersion &+= 1
        }
    }
    public var approvals: [ApprovalItem] = [] {
        didSet { trayStateVersion &+= 1 }
    }
    public var attentionItems: [AttentionItem] = [] {
        didSet { trayStateVersion &+= 1 }
    }
    public var attentionPerTopicCounts: [String: Int] = [:]
    /// Monotonic epoch bumped on every WS attention event and every local attention mutation
    /// so an older in-flight `listAttention()` fetch on the same connection can never resurrect
    /// a resolved item or overwrite newer state.
    public private(set) var attentionMutationEpoch: UInt64 = 0
    public var discussingAttentionId: String? = nil
    public var activeAttentionId: String? = nil
    public var busyAttentionIds: Set<String> = []
    public var proposals: [WikiProposalRecord] = [] {
        didSet { trayStateVersion &+= 1 }
    }
    public var canonicalInbox: [CanonicalInboxItem] = [] {
        didSet { trayStateVersion &+= 1 }
    }
    public var hiddenStatusItemIds: Set<String> = [] {
        didSet { trayStateVersion &+= 1 }
    }
    public var busyStatusItemIds: Set<String> = []
    public var topics: [Topic] = [] {
        didSet {
            timelineVersion &+= 1
            trayStateVersion &+= 1
        }
    }
    public var monologueEnabled: Bool? = nil
    public var isEnablingMonologue: Bool = false
    private var monologueStatusSeq: UInt64 = 0
    private var appliedMonologueStatusSeq: UInt64 = 0
    private var enableMonologueReqSeq: UInt64 = 0
    public var ledgerTags: [Int: LedgerTag] = [:] {
        didSet { timelineVersion &+= 1 }
    }
    public var ledgerSummaries: [String: LedgerItemSummary] = [:]
    public var queuedMain: [QueuedMessageItem] = []
    public var statusBoard: StatusBoardResponse = StatusBoardResponse() {
        didSet { trayStateVersion &+= 1 }
    }
    public var activeTurns: [String: ActiveTurn] = [:]
    public var usageByOwner: [String: OwnerUsageSnapshot] = [:]

    // Library, Skills, Wiki telemetry/cull, Review tray & settings metadata
    public var installedSkills: [InstalledSkill] = []
    public var wikiUsageByPath: [String: WikiUsageStats] = [:]
    public var wikiCullBatches: [WikiCullBatch] = []
    public var autoExpandWikiCullBatchId: String? = nil
    public var draftReviewNotes: [ReviewNote] = []
    public var providers: [ProviderInfo] = []
    public var modelsByProvider: [String: [ModelInfo]] = [:]
    public var modelLoadErrors: [String: String] = [:]
    public var loadingModelProviders: Set<String> = []
    public var pages: [PageSummary] = []
    public var pageDetails: [String: PageDetail] = [:]
    public var designs: [DesignSummary] = []
    public var designDetails: [String: DesignDetail] = [:]
    public var designScreenHTMLCache = BoundedCache<String, String>(
        maxCount: 48,
        maxCost: 16 * 1024 * 1024,
        costProvider: { $0.utf8.count }
    )
    var designUpdatedAtById: [String: String] = [:]
    var designScreenHTMLRevisions: [String: String] = [:]
    public var lastDesignsError: String?
    public var wikiEntries: [WikiTreeEntry] = []
    public var wikiBodies = BoundedCache<String, String>(
        maxCount: 128,
        maxCost: 8 * 1024 * 1024,
        costProvider: { $0.utf8.count }
    )
    public var extensionsList: [ExtensionManifest] = []
    public var settingsRawText: String = "{}"
    public var settingsFilePath: String = ""
    public var traceCache: [Int: [CompactToolCall]] = [:]
    public var blobCache = BoundedCache<String, Data>(
        maxCount: 64,
        maxCost: 32 * 1024 * 1024,
        costProvider: { $0.count }
    )
    public var blobMimeCache = BoundedCache<String, String>(maxCount: 128)
    var blobCacheGeneration: UInt64 = 0
    @ObservationIgnored var inFlightBlobFetches: [String: Task<(data: Data, contentType: String?)?, Never>] = [:]
    public var threadPeekCache = BoundedCache<String, ThreadDetailResponse>(maxCount: 64)
    public var topicHubCache = BoundedCache<String, TopicHubResponse>(maxCount: 32)
    public var decodeErrorCount: Int = 0
    public var consecutiveDecodeErrors: Int = 0
    public var lastDecodeError: String?

    private struct PendingOptimisticSend: Sendable {
        let entry: LedgerEntry
        let tag: LedgerTag?
        let topicTitle: String?
        let replyToEntryId: String?
        let replyToSeq: Int?
        let replyPreview: String?
        let localAttachmentKeys: [String]
        let baselineSeq: Int
        let matchText: String
        var uploadedHashes: [String]
        var sendSucceeded: Bool
    }

    @ObservationIgnored private var nextOptimisticSeq: Int = -1
    @ObservationIgnored private var claimedOptimisticMatchEntryIds: Set<String> = []
    private var pendingOptimisticSends: [PendingOptimisticSend] = [] {
        didSet { timelineVersion &+= 1 }
    }

    // Pending reply tether, multi-pill inline quotes/reactions, and one-shot composer draft injection
    public var replyToEntry: LedgerEntry? {
        didSet {
            if let entry = replyToEntry {
                replyToEntry = nil
                addQuotePill(for: entry, snippet: nil)
            }
        }
    }
    public var composerPills: [ComposerPillData] = []
    public var inspectedVisual: VisualInspectRequest?
    public var mainDraftInjection: DraftInjection?

    public func addComposerPill(_ pill: ComposerPillData) {
        // Avoid accidental duplicate message-level emoji pill on the exact same entry + reaction.
        if pill.kind == .emoji,
           pill.snippet == nil,
           composerPills.contains(where: {
               $0.kind == .emoji && $0.entryId == pill.entryId && $0.snippet == nil && $0.emoji == pill.emoji && $0.label == pill.label
           }) {
            return
        }
        composerPills.append(pill)
    }

    public func removeComposerPill(id: String) {
        composerPills.removeAll { $0.id == id }
    }

    public func clearComposerPills() {
        composerPills.removeAll()
    }

    public func addQuotePill(for entry: LedgerEntry, snippet: String?) {
        let rawSnippet = snippet ?? entry.text
        let normalized = ComposerPillSerialization.normalizeSnippet(rawSnippet, maxLen: 180)
        guard !normalized.isEmpty else { return }
        addComposerPill(
            ComposerPillData(
                kind: .quote,
                entryId: entry.id,
                seq: entry.seq,
                snippet: normalized
            )
        )
    }

    public func addReactionPill(for entry: LedgerEntry, reaction: EmojiReactionItem, snippet: String? = nil) {
        let normalizedSnippet = snippet.map { ComposerPillSerialization.normalizeSnippet($0, maxLen: 180) }
            .flatMap { $0.isEmpty ? nil : $0 }
        addComposerPill(
            ComposerPillData(
                kind: .emoji,
                entryId: entry.id,
                seq: entry.seq,
                snippet: normalizedSnippet,
                emoji: reaction.emoji,
                label: reaction.label.isEmpty ? nil : reaction.label
            )
        )
    }

    private var toastTask: Task<Void, Never>?

    @ObservationIgnored private var isSceneActive = true
    private var timelineVersion: Int = 0
    private var trayStateVersion: Int = 0
    @ObservationIgnored private var cachedTraySnapshot: AboveComposerTraySnapshot?
    @ObservationIgnored private var cachedTrayVersion: Int = -1
    @ObservationIgnored private var cachedTrayReviewerIds: Set<String> = []
    @ObservationIgnored private var cachedRunningThreads: [ThreadSummary] = []
    @ObservationIgnored private var cachedRunningThreadsVersion: Int = -1
    @ObservationIgnored private var cachedRunningThreadsReviewerIds: Set<String> = []
    @ObservationIgnored private var cachedReviewerThreadIds: Set<String> = []
    @ObservationIgnored private var cachedReviewerThreadIdsVersion: Int = -1
    @ObservationIgnored private var cachedBaseTimeline: [TimelineItem] = []
    @ObservationIgnored private var cachedBaseTimelineVersion: Int = -1
    @ObservationIgnored private var cachedFilteredTimeline: [TimelineItem] = []
    @ObservationIgnored private var cachedFilteredTopicIds: [String] = []
    @ObservationIgnored private var cachedFilteredTimelineVersion: Int = -1

    private struct PendingTurnMeta: Sendable {
        let ownerId: String
        let turnId: String?
        let replyToEntryId: String?
        let concurrentFork: Bool?
    }

    @ObservationIgnored private var pendingTextDeltas: [String: String] = [:]
    @ObservationIgnored private var pendingThinkingDeltas: [String: String] = [:]
    @ObservationIgnored private var pendingTurnMeta: [String: PendingTurnMeta] = [:]
    @ObservationIgnored private var deltaFlushTask: Task<Void, Never>?
    @ObservationIgnored private var statusBoardRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var isRefreshingStatusBoard = false
    @ObservationIgnored private var statusBoardRefreshPending = false
    @ObservationIgnored private var snapshotRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var pagesRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var designsRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var hasRequestedAPNsThisSession = false
    @ObservationIgnored private var syncedAPNsKey: String?
    @ObservationIgnored private var inFlightAPNsKey: String?
    private struct LedgerSummaryReceipt: Sendable {
        let updatedAt: Date?
        let seq: UInt64
        let isWebSocket: Bool
    }

    @ObservationIgnored private var inFlightAllLedgerSummariesTask: (id: UUID, task: Task<[String: LedgerItemSummary], Never>)?
    @ObservationIgnored private var inFlightKeyedLedgerSummaryTasks: [UUID: (keys: Set<String>, task: Task<Void, Never>)] = [:]
    @ObservationIgnored private var ledgerSummaryReceipts: [String: LedgerSummaryReceipt] = [:]
    @ObservationIgnored private var nextLedgerSummaryReceiptSeq: UInt64 = 0

    public var hasPendingDeltas: Bool {
        !pendingTextDeltas.isEmpty || !pendingThinkingDeltas.isEmpty
    }

    public init(settings: AppSettings = AppSettings()) {
        self.settings = settings
        stream.onStateChange = { [weak self] state in
            self?.connectionState = state
        }
        stream.onEvent = { [weak self] event in
            self?.handle(event)
        }
        stream.onReconnectSync = { [weak self] in
            guard let self else { return }
            Task {
                await self.refreshSnapshot()
                if self.lastError == nil {
                    await self.syncPushRegistrationIfAuthorized(force: true)
                }
            }
        }
        loadCachedSnapshotIfPresent()
    }

    // MARK: - Derived Properties

    public var isDemo: Bool { settings.demoMode }

    public var needsOnboarding: Bool {
        !settings.demoMode && !settings.hasConfiguredServer && entries.isEmpty
    }

    public var sortedThreads: [ThreadSummary] {
        threadsById.values.sorted { $0.updatedAt > $1.updatedAt }
    }

    public var activeBranches: [ThreadSummary] {
        sortedThreads.filter { $0.isBranch && $0.typedStatus.isActive }
    }

    public var reviewerThreadIds: Set<String> {
        if cachedReviewerThreadIdsVersion == timelineVersion {
            return cachedReviewerThreadIds
        }
        let ids = ReviewerProvenance.reviewerThreadIds(threads: threadsById, entries: entries)
        cachedReviewerThreadIds = ids
        cachedReviewerThreadIdsVersion = timelineVersion
        return ids
    }

    public var activeWorkers: [ThreadSummary] {
        let revIds = reviewerThreadIds
        return sortedThreads.filter {
            !$0.isBranch && !revIds.contains($0.id) && $0.typedStatus.isActive
        }
    }

    public var runningThreads: [ThreadSummary] {
        let version = trayStateVersion
        let revIds = reviewerThreadIds
        if cachedRunningThreadsVersion == version && cachedRunningThreadsReviewerIds == revIds {
            return cachedRunningThreads
        }
        let filtered = AboveComposerTraySnapshot.filterRunningThreads(Array(threadsById.values), reviewerThreadIds: revIds)
        cachedRunningThreads = filtered
        cachedRunningThreadsVersion = version
        cachedRunningThreadsReviewerIds = revIds
        return filtered
    }

    public var aboveComposerTray: AboveComposerTraySnapshot {
        let version = trayStateVersion
        let revIds = reviewerThreadIds
        if cachedTrayVersion == version && cachedTrayReviewerIds == revIds, let cached = cachedTraySnapshot {
            return cached
        }
        let snapshot = AboveComposerTraySnapshot.build(
            threads: Array(threadsById.values),
            needsYouCount: needsYouCount,
            topics: topics,
            activeTopicId: activeTopicId,
            selectedTopicIds: selectedTopicIds,
            needsYouItems: deduplicatedNeedsYou,
            runningItems: statusBoard.running,
            reviewerThreadIds: revIds
        )
        cachedTraySnapshot = snapshot
        cachedTrayVersion = version
        cachedTrayReviewerIds = revIds
        return snapshot
    }

    public var pendingApprovals: [ApprovalItem] {
        approvals.filter { $0.status == "pending" }
    }

    public var openAttentionItems: [AttentionItem] {
        AttentionQueueOrdering.orderedOpen(attentionItems)
    }

    public var scopedAttentionQueue: (visible: [AttentionItem], otherProjectsCount: Int) {
        AttentionQueueOrdering.scoped(items: attentionItems, selectedTopicIds: selectedTopicIds)
    }

    public var discussingAttentionItem: AttentionItem? {
        guard let id = discussingAttentionId else { return nil }
        return attentionItems.first { $0.id == id && $0.isOpen }
    }

    public var activeAttentionItem: AttentionItem? {
        let visible = scopedAttentionQueue.visible
        guard !visible.isEmpty else { return nil }
        if let activeId = activeAttentionId, let hit = visible.first(where: { $0.id == activeId }) {
            return hit
        }
        return visible.first
    }

    public var unmirroredPendingApprovals: [ApprovalItem] {
        let mirroredRefs = Set(openAttentionItems.compactMap(\.legacyRef))
        return pendingApprovals.filter { !mirroredRefs.contains($0.id) }
    }

    public var pendingProposals: [WikiProposalRecord] {
        proposals.filter { $0.status == "pending" }
    }

    public var deduplicatedNeedsYou: [StatusBoardItem] {
        let visible = statusBoard.needsYou.filter { !hiddenStatusItemIds.contains($0.id) }
        return StatusBoardDeduplicator.deduplicateNeedsYou(
            visible,
            proposals: pendingProposals,
            canonicalInbox: canonicalInbox
        )
    }

    public var needsYouCount: Int {
        if !openAttentionItems.isEmpty {
            return openAttentionItems.count
        }
        if !statusBoard.needsYou.isEmpty {
            return deduplicatedNeedsYou.count
        }
        return pendingApprovals.count + pendingProposals.count + sortedThreads.filter { $0.typedStatus == .readyToLand }.count
    }

    public var needsReplyInboxCount: Int {
        if !openAttentionItems.isEmpty {
            return openAttentionItems.count
        }
        return pendingApprovals.count
    }

    public func topicHasNeedsReply(_ topicId: String) -> Bool {
        if (attentionPerTopicCounts[topicId] ?? 0) > 0 {
            return true
        }
        if openAttentionItems.contains(where: { $0.topicId == topicId }) {
            return true
        }
        if let topic = topics.first(where: { $0.id == topicId }),
           topic.effectiveDelegationState == .waitingOnYou {
            return true
        }
        return pendingApprovals.contains { approval in
            topics.first(where: { $0.id == topicId })?.threadIds.contains(approval.threadId) ?? false
        }
    }

    public var currentModelDisplayName: String {
        let modelId = currentModel
        if modelId.isEmpty {
            return currentProvider.isEmpty ? "Model" : currentProvider.capitalized
        }
        var catalogLabel: String?
        if let list = modelsByProvider[currentProvider],
           let match = list.first(where: { $0.id == modelId }) {
            catalogLabel = match.label
        } else {
            for list in modelsByProvider.values {
                if let match = list.first(where: { $0.id == modelId }) {
                    catalogLabel = match.label
                    break
                }
            }
        }
        return ModelDisplayName.format(modelId, catalogLabel: catalogLabel)
    }

    public var currentModelContextWindow: Int? {
        let modelId = currentModel
        guard !modelId.isEmpty else { return nil }
        if let list = modelsByProvider[currentProvider],
           let match = list.first(where: { $0.id == modelId }),
           let ctx = match.contextWindow, ctx > 0 {
            return ctx
        }
        for list in modelsByProvider.values {
            if let match = list.first(where: { $0.id == modelId }),
               let ctx = match.contextWindow, ctx > 0 {
                return ctx
            }
        }
        return nil
    }

    public var mainUsage: OwnerUsageSnapshot {
        let raw = usageByOwner["main"] ?? OwnerUsageSnapshot()
        return raw.resolved(
            modelId: currentModel,
            catalogContextWindow: currentModelContextWindow
        )
    }

    public func activeTurns(for ownerId: String) -> [ActiveTurn] {
        activeTurns.values
            .filter { $0.ownerId == ownerId }
            .sorted { lhs, rhs in
                if lhs.startedAt != rhs.startedAt {
                    return lhs.startedAt < rhs.startedAt
                }
                return lhs.turnKey < rhs.turnKey
            }
    }

    public func isOwnerStreaming(_ ownerId: String) -> Bool {
        activeTurns.values.contains { $0.ownerId == ownerId }
    }

    public var mainActiveTurns: [ActiveTurn] {
        activeTurns(for: "main")
    }

    /// In-flight Main turns visible under the active Project filter (`selectedTopicIds`).
    /// Unfiltered Main returns all active Main turns unchanged.
    public var visibleMainActiveTurns: [ActiveTurn] {
        LiveTurnTopicFilter.filter(
            mainActiveTurns,
            topicIds: selectedTopicIds,
            entries: entries,
            ledgerTags: ledgerTags
        )
    }

    public var hasVisibleMainActiveTurns: Bool {
        !visibleMainActiveTurns.isEmpty
    }

    /// Targeted `turnIds` payload for interrupting visible Main turn(s) in the current view.
    /// Returns `nil` when unfiltered (or legacy turn omits `turnId`), `[]` when filtered with none visible.
    public func visibleMainInterruptTurnIds() -> [String]? {
        LiveTurnTopicFilter.interruptTurnIds(
            visibleTurns: visibleMainActiveTurns,
            hasTopicFilter: !LiveTurnTopicFilter.normalizeTopicIds(selectedTopicIds).isEmpty
        )
    }

    public var mainActiveTurn: ActiveTurn? {
        mainActiveTurns.last
    }

    public var selectedTopics: [Topic] {
        selectedTopicIds.compactMap { id in
            topics.first { $0.id == id }
        }
    }

    public var isMultiTopicScoped: Bool {
        selectedTopicIds.count > 1
    }

    public var hasTopicScope: Bool {
        !selectedTopicIds.isEmpty
    }

    public var activeTopic: Topic? {
        guard selectedTopicIds.count == 1, let id = selectedTopicIds.first else { return nil }
        return topics.first { $0.id == id }
    }

    public func toggleWatchedTopic(_ topicId: String) {
        let trimmed = topicId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = selectedTopicIds.firstIndex(of: trimmed) {
            selectedTopicIds.remove(at: idx)
        } else {
            selectedTopicIds.append(trimmed)
        }
    }

    public func selectSingleTopic(_ topicId: String?) {
        activeTopicId = topicId
        if let topicId, !topicId.isEmpty {
            Task { await markProjectQuietRead(topicId: topicId) }
        }
    }

    public func clearTopicScope() {
        selectedTopicIds = []
    }

    /// Full chronological timeline with zero topic filtering (used by 1-line seams view).
    public var unfilteredTimelineItems: [TimelineItem] {
        if cachedBaseTimelineVersion != timelineVersion {
            var built = TimelineItem.build(from: entries, threads: threadsById, topics: topics, ledgerTags: ledgerTags)
            if !pendingOptimisticSends.isEmpty {
                built.append(contentsOf: pendingOptimisticSends.map { send in
                    let e = send.entry
                    return TimelineItem(
                        key: "opt-\(e.id)",
                        seq: e.seq,
                        entryId: e.id,
                        kind: .user,
                        text: e.text ?? "",
                        at: e.createdAt,
                        timeLabel: PitchforkTime.clockLabel(e.createdAt),
                        provider: e.provider,
                        model: e.model,
                        toolCalls: [],
                        traceRef: nil,
                        attachmentBlobs: e.attachmentBlobs ?? [],
                        threadId: nil,
                        threadTitle: nil,
                        threadGoal: nil,
                        approvalId: nil,
                        approvalStatus: nil,
                        wikiPaths: [],
                        replyToEntryId: send.replyToEntryId,
                        replyToSeq: send.replyToSeq,
                        replyPreview: send.replyPreview,
                        topicId: send.tag?.topicId,
                        topicTitle: send.topicTitle,
                        showTopicPill: send.tag?.topicId != nil,
                        tag: send.tag
                    )
                })
            }
            cachedBaseTimeline = built
            cachedBaseTimelineVersion = timelineVersion
            cachedFilteredTimelineVersion = -1
        }
        return cachedBaseTimeline
    }

    public var timelineItems: [TimelineItem] {
        let base = unfilteredTimelineItems
        guard !selectedTopicIds.isEmpty else {
            return base
        }
        if cachedFilteredTimelineVersion != timelineVersion || cachedFilteredTopicIds != selectedTopicIds {
            let topicIdSet = Set(selectedTopicIds)
            let topicThreads = Set(topics.filter { topicIdSet.contains($0.id) }.flatMap(\.threadIds))
            cachedFilteredTimeline = TimelineItem.filterByTopics(base, topicIds: topicIdSet, topicThreadIds: topicThreads)
            cachedFilteredTopicIds = selectedTopicIds
            cachedFilteredTimelineVersion = timelineVersion
        }
        return cachedFilteredTimeline
    }

    public var visibleQueuedMain: [QueuedMessageItem] {
        guard !selectedTopicIds.isEmpty else { return queuedMain }
        let topicIdSet = Set(selectedTopicIds)
        return queuedMain.filter { item in
            let tid = (item.topicId?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
                ?? (item.triageDecision?.topicId?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            guard let tid else { return false }
            return topicIdSet.contains(tid)
        }
    }

    public var unreadAnchorSeq: Int? {
        let seen = settings.lastSeenSeq
        guard seen > 0 else { return nil }
        return entries.first { $0.seq > seen }?.seq
    }

    public var currentHostLabel: String {
        if settings.demoMode { return "Demo preview" }
        return client?.hostLabel ?? (settings.hasConfiguredServer ? settings.daemonURL : "Not connected")
    }

    public var currentProvider: String {
        if !settings.selectedProvider.isEmpty { return settings.selectedProvider }
        if let seg = activeMainSegment?.provider, !seg.isEmpty { return seg }
        return defaultProvider
    }

    public var currentModel: String {
        if !settings.selectedModel.isEmpty { return settings.selectedModel }
        return activeMainSegment?.model ?? ""
    }

    // MARK: - Lifecycle & Mode Switching

    public func bootstrap() async {
        if settings.demoMode {
            activateDemoMode(showBanner: false)
            return
        }
        guard settings.hasConfiguredServer else {
            connectionState = .disconnected
            return
        }
        connectLive()
        await refreshSnapshot()
        if lastError == nil {
            await syncPushRegistrationIfAuthorized(force: true)
        }
    }

    public func activateDemoMode(showBanner: Bool = true) {
        settings.persistActiveServerLastSeenSeq()
        prepareForServerSwitch()
        settings.demoMode = true
        connectionState = .demo
        lastError = nil
        var loadedStressFixture = false
        #if DEBUG || targetEnvironment(simulator)
        if StressFixtures.isRequested {
            loadedStressFixture = true
            for (hash, data) in StressFixtures.allSyntheticBlobs() {
                blobCache.setValue(data, forKey: hash)
                if let mime = StressFixtures.syntheticMimeTypes[hash] {
                    blobMimeCache.setValue(mime, forKey: hash)
                }
                #if canImport(UIKit)
                if StressFixtures.syntheticMimeTypes[hash] == "image/png" {
                    AttachmentImageCache.shared.decodeAndCache(data: data, forKey: hash)
                }
                #endif
            }
            applySnapshot(StressFixtures.snapshot(), persist: false)
            attentionItems = StressFixtures.attentionItems
            attentionPerTopicCounts = AttentionQueueOrdering.countByTopic(attentionItems).perTopic
            canonicalInbox = StressFixtures.canonicalInbox
            applyQAAttentionLaunchFlags()
            if let qaStreamingTopic = DuoLaunchFlags.qaStreamingTopic,
               !qaStreamingTopic.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let trimmedTopic = qaStreamingTopic.trimmingCharacters(in: .whitespacesAndNewlines)
                let streamTitle = topics.first(where: { $0.id == trimmedTopic })?.title ?? trimmedTopic
                activeTurns["turn_qa_stream"] = ActiveTurn(
                    ownerId: "main",
                    turnId: "turn_qa_stream",
                    replyToEntryId: nil,
                    concurrentFork: true,
                    topicIds: [trimmedTopic],
                    provider: "antigravity",
                    model: "studio-preview",
                    startedAt: PitchforkTime.isoString(),
                    streamingText: "Auditing typography rhythm and trailing safe-area contrast for **\(streamTitle)**. Verified hairline dividers hold cleanly in dark and light themes.",
                    thinkingText: "",
                    tools: [
                        ActiveTurnTool(callId: "qa_c1", tool: "read_file", status: "success", summary: "apps/mobile/Sources/Features/Chat/MainChatView.swift"),
                        ActiveTurnTool(callId: "qa_c2", tool: "edit_file", status: "pending", summary: "Refine spacing in Design Discipline pass")
                    ]
                )
            }
        }
        #endif
        if !loadedStressFixture {
            for (hash, data) in DemoFixtures.attachmentBlobs {
                blobCache.setValue(data, forKey: hash)
            }
            applySnapshot(DemoFixtures.snapshot(), persist: false)
            if DuoLaunchFlags.qaMultiAttachments {
                let multiSeq = (entries.map(\.seq).max() ?? 109) + 1
                entries.append(LedgerEntry(
                    seq: multiSeq,
                    id: "e_qa_multi",
                    kind: "message",
                    actor: "human",
                    createdAt: "2026-12-27T08:11:00.000Z",
                    role: "human",
                    text: "",
                    attachmentBlobs: [
                        DemoFixtures.composerScreenshotBlobHash,
                        DemoFixtures.composerAltScreenshotBlobHash,
                    ]
                ))
                jumpToLedgerSeq = multiSeq
            }
            canonicalInbox = DemoFixtures.canonicalInbox
            attentionItems = DemoFixtures.attentionItems
            attentionPerTopicCounts = AttentionQueueOrdering.countByTopic(attentionItems).perTopic
            #if DEBUG || targetEnvironment(simulator)
            applyQAAttentionLaunchFlags()
            #endif
        }
        providers = DemoFixtures.providers
        pages = DemoFixtures.pages.map { detail in
            #if DEBUG || targetEnvironment(simulator)
            let scopedThreadId = (loadedStressFixture && detail.id == "pg_demo_spec") ? "thr_stress_typo" : detail.threadId
            #else
            let scopedThreadId = detail.threadId
            #endif
            return PageSummary(
                id: detail.id,
                relPath: detail.relPath,
                title: detail.title,
                kind: detail.kind,
                status: detail.status,
                pinned: detail.pinned,
                rev: detail.rev,
                createdAt: detail.createdAt,
                updatedAt: detail.updatedAt,
                bodyPreview: String(detail.body.prefix(160)),
                openCommentCount: detail.comments.filter { $0.effectiveState != "resolved" }.count,
                threadId: scopedThreadId,
                rootThreadId: detail.rootThreadId
            )
        }
        pageDetails = Dictionary(DemoFixtures.pages.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        designs = DemoFixtures.designs.map { detail in
            #if DEBUG || targetEnvironment(simulator)
            let scopedThreadId = (loadedStressFixture && detail.id == "dsn_demo_arch") ? "thr_stress_typo" : detail.threadId
            #else
            let scopedThreadId = detail.threadId
            #endif
            return DesignSummary(
                id: detail.id,
                title: detail.title,
                status: detail.status,
                rev: detail.rev,
                updatedAt: detail.updatedAt,
                screens: detail.screens,
                openCommentCount: detail.comments.filter { $0.state == "open" }.count,
                draftCommentCount: detail.comments.filter { $0.state == "draft" }.count,
                elementCount: detail.board?.elements.count,
                board: detail.board,
                threadId: scopedThreadId,
                rootThreadId: detail.rootThreadId
            )
        }
        designDetails = Dictionary(DemoFixtures.designs.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        #if DEBUG || targetEnvironment(simulator)
        if !loadedStressFixture {
            wikiEntries = DemoFixtures.wikiEntries
            wikiCullBatches = DemoFixtures.wikiCullBatches
        } else {
            wikiCullBatches = StressFixtures.wikiCullBatches
        }
        #else
        wikiEntries = DemoFixtures.wikiEntries
        wikiCullBatches = DemoFixtures.wikiCullBatches
        #endif
        wikiUsageByPath = DemoFixtures.wikiUsageByPath
        installedSkills = DemoFixtures.installedSkills
        wikiBodies.removeAll()
        for (path, body) in DemoFixtures.wikiBodies {
            wikiBodies.setValue(body, forKey: path)
        }
        extensionsList = [
            ExtensionManifest(id: "tasks", name: "Tasks & Smart Queue", version: "0.1.0", description: "Message queueing, batching, and triage.", source: "builtin", loaded: true, enabled: true, approved: true, status: "loaded"),
            ExtensionManifest(id: "pages", name: "Pages", version: "0.1.0", description: "Markdown specs, plans, and inline review comments.", source: "builtin", loaded: true, enabled: true, approved: true, status: "loaded"),
            ExtensionManifest(id: "designs", name: "Designs & Whiteboards", version: "0.1.0", description: "Collaborative canvas and HTML design screens.", source: "builtin", loaded: true, enabled: true, approved: true, status: "loaded"),
            ExtensionManifest(id: "push-notifications", name: "Push Notifications", version: "0.1.0", description: "Direct HTTP/2 APNs and relay alerts.", source: "builtin", loaded: true, enabled: true, approved: true, status: "loaded"),
        ]
        settingsRawText = """
        {
          "triage": {
            "mode": "tag_only",
            "provider": "custom",
            "model": "decision-default"
          },
          "providers": {
            "antigravity": { "enabled": true },
            "codex": { "enabled": true }
          }
        }
        """
        settingsFilePath = "demo://settings.json"
        if showBanner {
            showToast("Demo mode active")
        }
    }

    public func configureServer(url: String, token: String) async {
        guard let server = settings.upsertServer(name: nil, url: url, token: token) else {
            showToast("Enter a valid http:// or https:// server URL")
            return
        }
        settings.demoMode = false
        await switchServer(id: server.id, force: true)
    }

    public func pair(with payload: PairingPayload) async {
        showHostSheet = false
        guard let server = settings.upsertServer(name: payload.hostName, url: payload.url, token: payload.token ?? "") else {
            showToast("Invalid pairing link")
            return
        }
        settings.demoMode = false
        let switched = await switchServer(id: server.id, force: true)
        guard switched,
              settings.activeServerId == server.id,
              !settings.demoMode
        else { return }
        showToast("Connected to \(payload.displayName)")
    }

    /// Atomically switches the live client, cursor, credentials, and cached server state.
    @MainActor
    @discardableResult
    public func switchServer(id: String, force: Bool = false) async -> Bool {
        guard let target = settings.server(id: id) else {
            showToast("Server no longer exists")
            return false
        }
        if !force, target.id == settings.activeServerId, client != nil {
            settings.touchServer(id: target.id)
            return true
        }
        guard settings.activeServer != nil else {
            prepareForServerSwitch()
            settings.activeServerId = target.id
            return await activateServer(target)
        }

        settings.persistActiveServerLastSeenSeq()
        prepareForServerSwitch()
        settings.selectServer(id: target.id)
        return await activateServer(target)
    }

    public func saveServerEdit(
        id: String,
        name: String,
        url: String,
        token: String?
    ) async -> SavedServer? {
        let previous = settings.server(id: id)
        let wasActive = settings.activeServerId == id
        let oldToken = wasActive ? settings.token(serverID: id) : nil
        if wasActive {
            settings.persistActiveServerLastSeenSeq()
        }
        let persistedSeq = settings.server(id: id)?.lastSeenSeq
        let normalizedTargetURL = AppSettings.normalizeURL(url)
        let sameDestination = previous?.url == normalizedTargetURL
        guard let updated = settings.updateServer(
            id: id,
            name: name,
            url: url,
            token: token,
            lastSeenSeq: sameDestination ? persistedSeq : 0,
            lastConnectedAt: previous?.lastConnectedAt
        ) else {
            showToast("Enter a valid http:// or https:// server URL")
            return nil
        }
        if wasActive, (updated.id != previous?.id || (token != nil && token != oldToken)) {
            prepareForServerSwitch()
            settings.activeServerId = updated.id
            _ = await activateServer(updated)
        }
        return updated
    }

    public func removeServer(id: String) async {
        guard let removed = settings.server(id: id) else { return }
        let wasActive = settings.activeServerId == removed.id
        let fallback = settings.savedServers.first { $0.id != removed.id }
        settings.persistActiveServerLastSeenSeq()

        if !wasActive {
            _ = settings.deleteServer(id: removed.id)
            showToast("Removed \(removed.name)")
            return
        }

        prepareForServerSwitch()
        _ = settings.deleteServer(id: removed.id)
        if let fallback {
            settings.activeServerId = fallback.id
            _ = await activateServer(fallback)
        } else {
            disconnect()
            showToast("Removed \(removed.name) and disconnected")
        }
    }

    @discardableResult
    private func activateServer(_ server: SavedServer) async -> Bool {
        latestSeq = server.lastSeenSeq
        connectionState = .disconnected
        connectLive()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        let refreshed = await performSnapshotRefresh()
        guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else {
            return false
        }
        if refreshed {
            settings.touchServer(id: server.id)
        }
        if refreshed && lastError == nil {
            await syncPushRegistrationIfAuthorized(force: true)
        }
        return isCurrentConnection(generation: expectedGeneration, client: expectedClient)
            && settings.activeServerId == server.id
    }

    public func connectLive() {
        guard !settings.demoMode, settings.hasConfiguredServer else { return }
        let cfg = FkdClientConfig(baseURL: settings.daemonURL, token: settings.bearerToken)
        let fkd = clientFactory?(cfg) ?? FkdClient(config: cfg)
        self.client = fkd
        stream.start(client: fkd)
    }

    public func disconnect() {
        settings.persistActiveServerLastSeenSeq()
        prepareForServerSwitch()
        connectionState = .disconnected
    }

    /// Clears every server-owned task, stream, cache, cursor, and transient UI state.
    private func prepareForServerSwitch() {
        cancelScheduledTasks()
        cancelInFlightLedgerSummaryTasks()
        toastTask?.cancel()
        toastTask = nil
        stream.stop()
        client = nil
        connectionGeneration &+= 1

        selectedTab = .main
        mainViewMode = .chat
        workbenchTab = .projects
        workbenchOpen = true
        selectedTopicIds = []
        selectedThreadId = nil
        jumpToLedgerSeq = nil
        showHostSheet = false
        showModelPicker = false
        toastMessage = nil
        lastError = nil
        isLoading = false
        isRefreshing = false
        isLoadingOlder = false
        pushRegistrationNote = nil
        pushRouteMissing = false
        pushAPNsConfigured = nil
        pushAuthorizationStatus = .notDetermined
        isSendingTestPush = false
        isRegisteringPush = false
        isRefreshingStatusBoard = false
        statusBoardRefreshPending = false
        connectionState = .disconnected
        latestSeq = 0
        wikiCommit = ""
        defaultProvider = ""
        activeMainSegment = nil
        entries = []
        threadsById = [:]
        approvals = []
        attentionItems = []
        attentionPerTopicCounts = [:]
        attentionMutationEpoch = 0
        discussingAttentionId = nil
        activeAttentionId = nil
        busyAttentionIds = []
        proposals = []
        canonicalInbox = []
        hiddenStatusItemIds = []
        busyStatusItemIds = []
        topics = []
        monologueEnabled = nil
        isEnablingMonologue = false
        monologueStatusSeq &+= 1
        appliedMonologueStatusSeq = monologueStatusSeq
        enableMonologueReqSeq &+= 1
        ledgerTags = [:]
        ledgerSummaries = [:]
        queuedMain = []
        statusBoard = StatusBoardResponse()
        activeTurns = [:]
        usageByOwner = [:]
        installedSkills = []
        wikiUsageByPath = [:]
        wikiCullBatches = []
        autoExpandWikiCullBatchId = nil
        draftReviewNotes = []
        providers = []
        modelsByProvider = [:]
        modelLoadErrors = [:]
        loadingModelProviders = []
        pages = []
        pageDetails = [:]
        designs = []
        designDetails = [:]
        lastDesignsError = nil
        wikiEntries = []
        extensionsList = []
        settingsRawText = "{}"
        settingsFilePath = ""
        traceCache = [:]
        inFlightBlobFetches.values.forEach { $0.cancel() }
        inFlightBlobFetches = [:]
        blobCache.removeAll()
        blobMimeCache.removeAll()
        blobCacheGeneration &+= 1
        threadPeekCache.removeAll()
        topicHubCache.removeAll()
        wikiBodies.removeAll()
        designScreenHTMLCache.removeAll()
        designScreenHTMLRevisions = [:]
        designUpdatedAtById = [:]
        decodeErrorCount = 0
        consecutiveDecodeErrors = 0
        lastDecodeError = nil

        pendingTextDeltas = [:]
        pendingThinkingDeltas = [:]
        pendingTurnMeta = [:]
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        statusBoardRefreshTask?.cancel()
        statusBoardRefreshTask = nil
        snapshotRefreshTask?.cancel()
        snapshotRefreshTask = nil
        pagesRefreshTask?.cancel()
        pagesRefreshTask = nil
        designsRefreshTask?.cancel()
        designsRefreshTask = nil
        nextOptimisticSeq = -1
        clearAllOptimisticSends()
        replyToEntry = nil
        composerPills = []
        inspectedVisual = nil
        mainDraftInjection = nil

        ledgerSummaryReceipts = [:]
        nextLedgerSummaryReceiptSeq = 0
        syncedAPNsKey = nil
        inFlightAPNsKey = nil
        hasRequestedAPNsThisSession = false

        cachedTraySnapshot = nil
        cachedTrayVersion = -1
        cachedTrayReviewerIds = []
        cachedRunningThreads = []
        cachedRunningThreadsVersion = -1
        cachedRunningThreadsReviewerIds = []
        cachedReviewerThreadIds = []
        cachedReviewerThreadIdsVersion = -1
        cachedBaseTimeline = []
        cachedBaseTimelineVersion = -1
        cachedFilteredTimeline = []
        cachedFilteredTopicIds = []
        cachedFilteredTimelineVersion = -1

        MediaTempFileCache.shared.removeAll()
        #if canImport(UIKit)
        AttachmentImageCache.shared.removeAll()
        #endif
    }

    private var currentActivitySurface: String {
        selectedTab == .main ? "composer" : selectedTab.rawValue
    }

    private func reportActivity(_ state: String) {
        guard !settings.demoMode, let client else { return }
        let surface = currentActivitySurface
        stream.sendClientActivity(state: state, surface: surface)
        Task {
            await client.reportClientActivity(state: state, surface: surface)
        }
    }

    public func handleSceneInactive() {
        isSceneActive = false
        reportActivity("idle")
    }

    public func handleSceneBackground() {
        isSceneActive = false
        reportActivity("idle")
        cancelScheduledTasks()
        stream.setPaused(true)
    }

    public func handleSceneActive() {
        isSceneActive = true
        flushPendingDeltas()
        stream.setPaused(false)
        guard !settings.demoMode, settings.hasConfiguredServer else { return }
        if client == nil || connectionState == .disconnected {
            connectLive()
        }
        reportActivity("active")
        Task {
            await refreshSnapshot()
            if lastError == nil {
                await syncPushRegistrationIfAuthorized(force: false)
            }
        }
    }

    private func cancelScheduledTasks() {
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        statusBoardRefreshTask?.cancel()
        statusBoardRefreshTask = nil
        statusBoardRefreshPending = false
        snapshotRefreshTask?.cancel()
        snapshotRefreshTask = nil
        pagesRefreshTask?.cancel()
        pagesRefreshTask = nil
        designsRefreshTask?.cancel()
        designsRefreshTask = nil
    }

    public func testConnection(url: String, token: String) async -> Result<HealthResponse, Error> {
        let cfg = FkdClientConfig(baseURL: url, token: token)
        let tempClient = clientFactory?(cfg) ?? FkdClient(config: cfg)
        do {
            let health = try await tempClient.health()
            return .success(health)
        } catch {
            return .failure(error)
        }
    }

    // MARK: - Snapshot & Cache

    @discardableResult
    private func performSnapshotRefresh() async -> Bool {
        if settings.demoMode {
            isRefreshing = false
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        if entries.isEmpty { isLoading = true }
        isRefreshing = true
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: client) {
                isLoading = false
                isRefreshing = false
            }
        }
        do {
            let snapshotBaselineSeq = nextLedgerSummaryReceiptSeq
            let snap = try await client.snapshot()
            guard isCurrentConnection(generation: expectedGeneration, client: client), !settings.demoMode else {
                return false
            }
            applySnapshot(snap, persist: true, snapshotBaselineSeq: snapshotBaselineSeq)
            lastError = nil
            await refreshSnapshotSidecars(client: client)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client), !settings.demoMode else {
                return false
            }
            lastError = error.localizedDescription
            return false
        }
    }

    public func refreshSnapshot() async {
        _ = await performSnapshotRefresh()
    }

    private func cancelInFlightLedgerSummaryTasks() {
        inFlightAllLedgerSummariesTask?.task.cancel()
        inFlightAllLedgerSummariesTask = nil
        for entry in inFlightKeyedLedgerSummaryTasks.values {
            entry.task.cancel()
        }
        inFlightKeyedLedgerSummaryTasks.removeAll()
    }

    private func resetLedgerSummariesState() {
        cancelInFlightLedgerSummaryTasks()
        ledgerSummaries.removeAll()
        ledgerSummaryReceipts.removeAll()
        nextLedgerSummaryReceiptSeq = 0
    }

    private func shouldApplyLedgerSummary(
        _ incoming: LedgerItemSummary,
        over existing: LedgerItemSummary?,
        receipt: LedgerSummaryReceipt?,
        incomingIsWebSocket: Bool,
        requestBaselineSeq: UInt64?
    ) -> Bool {
        guard existing != nil else { return true }
        let incomingDate = PitchforkTime.parse(incoming.updatedAt)
        let existingDate = receipt?.updatedAt ?? existing.flatMap { PitchforkTime.parse($0.updatedAt) }
        if let incomingDate, let existingDate {
            if incomingDate > existingDate { return true }
            if incomingDate < existingDate { return false }
        }
        if incomingIsWebSocket { return true }
        if let receipt, receipt.isWebSocket {
            if let baseline = requestBaselineSeq {
                return receipt.seq <= baseline
            }
            return false
        }
        return true
    }

    private func applyLedgerSummary(
        _ incoming: LedgerItemSummary,
        isWebSocket: Bool,
        requestBaselineSeq: UInt64? = nil
    ) {
        let existing = ledgerSummaries[incoming.key]
        let receipt = ledgerSummaryReceipts[incoming.key]
        guard shouldApplyLedgerSummary(
            incoming,
            over: existing,
            receipt: receipt,
            incomingIsWebSocket: isWebSocket,
            requestBaselineSeq: requestBaselineSeq
        ) else {
            return
        }
        nextLedgerSummaryReceiptSeq &+= 1
        ledgerSummaries[incoming.key] = incoming
        ledgerSummaryReceipts[incoming.key] = LedgerSummaryReceipt(
            updatedAt: PitchforkTime.parse(incoming.updatedAt),
            seq: nextLedgerSummaryReceiptSeq,
            isWebSocket: isWebSocket
        )
    }

    /// Fetches cached v2 bullet-point summaries from `/api/v1/ledger-summaries`, deduplicating
    /// concurrent in-flight requests and returning cached summaries cleanly offline/in Demo mode.
    @discardableResult
    public func fetchLedgerSummaries(keys: [String]? = nil) async -> [String: LedgerItemSummary] {
        guard !settings.demoMode, let client else {
            return ledgerSummaries
        }
        let gen = connectionGeneration
        let normalizedKeys: [String] = (keys ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        if normalizedKeys.isEmpty {
            if let existing = inFlightAllLedgerSummariesTask {
                return await existing.task.value
            }
            let taskId = UUID()
            let requestBaselineSeq = nextLedgerSummaryReceiptSeq
            let task = Task<[String: LedgerItemSummary], Never> { @MainActor [weak self] in
                guard let self else { return [:] }
                defer {
                    if self.inFlightAllLedgerSummariesTask?.id == taskId {
                        self.inFlightAllLedgerSummariesTask = nil
                    }
                }
                do {
                    let fetched = try await client.ledgerSummaries()
                    guard !Task.isCancelled, self.isCurrentConnection(generation: gen, client: client) else { return self.ledgerSummaries }
                    for (_, summary) in fetched {
                        self.applyLedgerSummary(summary, isWebSocket: false, requestBaselineSeq: requestBaselineSeq)
                    }
                    return self.ledgerSummaries
                } catch {
                    storeLogger.debug("fetchLedgerSummaries failed: \(error.localizedDescription, privacy: .public)")
                    return self.ledgerSummaries
                }
            }
            inFlightAllLedgerSummariesTask = (id: taskId, task: task)
            return await task.value
        }

        let requestedSet = Set(normalizedKeys)
        var tasksToAwait: [Task<Void, Never>] = []
        var alreadyCovered = Set<String>()
        for entry in inFlightKeyedLedgerSummaryTasks.values where !entry.keys.isDisjoint(with: requestedSet) {
            tasksToAwait.append(entry.task)
            alreadyCovered.formUnion(entry.keys)
        }
        let missing = normalizedKeys
            .filter { !alreadyCovered.contains($0) }
            .reduce(into: [String]()) { acc, key in
                if !acc.contains(key) { acc.append(key) }
            }

        if !missing.isEmpty {
            let taskId = UUID()
            let missingSet = Set(missing)
            let requestBaselineSeq = nextLedgerSummaryReceiptSeq
            let task = Task<Void, Never> { @MainActor [weak self] in
                guard let self else { return }
                defer {
                    self.inFlightKeyedLedgerSummaryTasks.removeValue(forKey: taskId)
                }
                do {
                    let fetched = try await client.ledgerSummaries(keys: missing)
                    guard !Task.isCancelled, self.isCurrentConnection(generation: gen, client: client) else { return }
                    for (_, summary) in fetched {
                        self.applyLedgerSummary(summary, isWebSocket: false, requestBaselineSeq: requestBaselineSeq)
                    }
                } catch {
                    storeLogger.debug("fetchLedgerSummaries(keys:) failed: \(error.localizedDescription, privacy: .public)")
                }
            }
            inFlightKeyedLedgerSummaryTasks[taskId] = (keys: missingSet, task: task)
            tasksToAwait.append(task)
        }

        for task in tasksToAwait {
            await task.value
        }
        return ledgerSummaries
    }

    public func loadOlderHistory() async {
        guard !settings.demoMode, let client, !isLoadingOlder else { return }
        guard let minSeq = entries.map(\.seq).min(), minSeq > 1 else { return }
        let expectedGeneration = connectionGeneration
        isLoadingOlder = true
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: client) {
                isLoadingOlder = false
            }
        }
        do {
            let page = try await client.ledger(beforeSeq: minSeq, limit: 80)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            let existingIds = Set(entries.map(\.id))
            let added = page.entries.filter { !existingIds.contains($0.id) }
            if !added.isEmpty {
                entries = (added + entries).sorted { $0.seq < $1.seq }
            }
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Couldn't load older messages")
        }
    }

    private func applySnapshot(_ snap: SnapshotResponse, persist: Bool, snapshotBaselineSeq: UInt64? = nil) {
        let previousWikiCommit = wikiCommit
        latestSeq = snap.status.latestSeq
        wikiCommit = snap.status.wikiCommit
        if !previousWikiCommit.isEmpty && !wikiCommit.isEmpty && previousWikiCommit != wikiCommit {
            wikiBodies.removeAll()
        }
        defaultProvider = snap.status.defaultProvider
        activeMainSegment = snap.status.activeMainSegment
        entries = Dictionary(snap.ledger.entries.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest }).values.sorted { $0.seq < $1.seq }
        threadsById = Dictionary(snap.threads.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        approvals = snap.approvals ?? []
        proposals = snap.proposals ?? []
        if let board = snap.statusBoard {
            statusBoard = board
            topics = Self.mergeTopicsPreservingClosed(incoming: board.topics, existing: topics)
        }
        var parsedTags: [Int: LedgerTag] = [:]
        if let rawTags = snap.ledgerTags {
            for (k, v) in rawTags {
                if let seq = Int(k) { parsedTags[seq] = v }
            }
        }
        ledgerTags = parsedTags
        if let summaries = snap.ledgerSummaries {
            let incomingKeys = Set(summaries.keys)
            // Evict obsolete entries unless a fresher live WebSocket update arrived during the fetch.
            var nextSummaries: [String: LedgerItemSummary] = [:]
            var nextReceipts: [String: LedgerSummaryReceipt] = [:]
            if let baseline = snapshotBaselineSeq {
                for (k, existing) in ledgerSummaries where !incomingKeys.contains(k) {
                    if let receipt = ledgerSummaryReceipts[k], receipt.isWebSocket, receipt.seq > baseline {
                        nextSummaries[k] = existing
                        nextReceipts[k] = receipt
                    }
                }
            }
            for (k, incoming) in summaries {
                let existing = ledgerSummaries[k]
                let receipt = ledgerSummaryReceipts[k]
                if shouldApplyLedgerSummary(
                    incoming,
                    over: existing,
                    receipt: receipt,
                    incomingIsWebSocket: false,
                    requestBaselineSeq: snapshotBaselineSeq
                ) {
                    nextLedgerSummaryReceiptSeq &+= 1
                    nextSummaries[k] = incoming
                    nextReceipts[k] = LedgerSummaryReceipt(
                        updatedAt: PitchforkTime.parse(incoming.updatedAt),
                        seq: nextLedgerSummaryReceiptSeq,
                        isWebSocket: false
                    )
                } else if let existing, let receipt {
                    nextSummaries[k] = existing
                    nextReceipts[k] = receipt
                }
            }
            ledgerSummaries = nextSummaries
            ledgerSummaryReceipts = nextReceipts
        }
        reconcilePendingOptimisticSends(against: entries)
        queuedMain = snap.queuedMessages?["main"] ?? []
        var turns: [String: ActiveTurn] = [:]
        for turn in snap.status.activeTurns ?? [] {
            turns[turn.turnKey] = turn
        }
        activeTurns = turns
        usageByOwner = snap.usage ?? snap.status.usage ?? [:]
        if let wiki = snap.wiki {
            wikiEntries = wiki.entries
        }
        if persist {
            persistSnapshotCache(snap)
        }
    }

    private var cacheURL: URL? {
        guard let serverURL = settings.activeServer?.url else { return nil }
        let encoded = Data(serverURL.utf8).base64EncodedString()
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "=", with: "")
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("pitchfork-snapshot-cache", isDirectory: true)
            .appendingPathComponent("\(encoded).json")
    }

    private func persistSnapshotCache(_ snap: SnapshotResponse) {
        guard let url = cacheURL else { return }
        let fm = FileManager.default
        try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(snap) {
            try? data.write(to: url, options: .atomic)
        }
    }

    private func loadCachedSnapshotIfPresent() {
        guard !settings.demoMode, let url = cacheURL,
              let data = try? Data(contentsOf: url),
              let snap = try? JSONDecoder().decode(SnapshotResponse.self, from: data)
        else { return }
        applySnapshot(snap, persist: false)
    }

    public func clearOfflineCache() {
        if let url = cacheURL {
            try? FileManager.default.removeItem(at: url)
        }
        traceCache.removeAll()
        blobCache.removeAll()
        blobMimeCache.removeAll()
        for task in inFlightBlobFetches.values {
            task.cancel()
        }
        inFlightBlobFetches.removeAll()
        blobCacheGeneration &+= 1
        MediaTempFileCache.shared.removeAll()
        #if canImport(UIKit)
        AttachmentImageCache.shared.removeAll()
        #endif
        wikiBodies.removeAll()
        designScreenHTMLCache.removeAll()
        designScreenHTMLRevisions.removeAll()
        designUpdatedAtById.removeAll()
        threadPeekCache.removeAll()
        topicHubCache.removeAll()
        resetLedgerSummariesState()
        decodeErrorCount = 0
        consecutiveDecodeErrors = 0
        lastDecodeError = nil
        showToast("Cleared offline cache")
    }

    public func markMainSeen() {
        if latestSeq > settings.lastSeenSeq {
            settings.lastSeenSeq = latestSeq
        }
    }

    /// Optimistically clears the `Since you left` watermark locally and notifies `fkd`.
    public func markCaughtUp() {
        let catchUpSeq = latestSeq > 0 ? latestSeq : statusBoard.sinceYouLeftSeq
        let catchUpAt = PitchforkTime.isoString()
        var updated = statusBoard
        updated.sinceYouLeftAt = nil
        updated.sinceYouLeftSeq = nil
        updated.sinceYouLeft = []
        statusBoard = updated
        markMainSeen()

        guard !settings.demoMode, let client else { return }
        Task {
            do {
                try await client.catchUpMain(seq: catchUpSeq, at: catchUpAt)
            } catch {
                storeLogger.warning("catchUpMain failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    // MARK: - Live Event Handling

    /// Applies any coalesced streaming text/thinking delta buffers immediately to `activeTurns`.
    public func flushPendingDeltas() {
        deltaFlushTask?.cancel()
        deltaFlushTask = nil
        guard !pendingTextDeltas.isEmpty || !pendingThinkingDeltas.isEmpty else { return }

        let textBatch = pendingTextDeltas
        let thinkingBatch = pendingThinkingDeltas
        let metaBatch = pendingTurnMeta
        pendingTextDeltas.removeAll(keepingCapacity: true)
        pendingThinkingDeltas.removeAll(keepingCapacity: true)
        pendingTurnMeta.removeAll(keepingCapacity: true)

        var turns = activeTurns
        for (turnKey, chunk) in textBatch where !chunk.isEmpty {
            if turns[turnKey] == nil {
                let meta = metaBatch[turnKey]
                turns[turnKey] = ActiveTurn(
                    ownerId: meta?.ownerId ?? turnKey,
                    turnId: meta?.turnId,
                    replyToEntryId: meta?.replyToEntryId,
                    concurrentFork: meta?.concurrentFork,
                    provider: currentProvider,
                    model: currentModel,
                    startedAt: PitchforkTime.isoString(),
                    streamingText: chunk,
                    thinkingText: "",
                    tools: []
                )
            } else {
                turns[turnKey]?.streamingText.append(chunk)
            }
        }
        for (turnKey, chunk) in thinkingBatch where !chunk.isEmpty {
            if turns[turnKey] == nil {
                let meta = metaBatch[turnKey]
                turns[turnKey] = ActiveTurn(
                    ownerId: meta?.ownerId ?? turnKey,
                    turnId: meta?.turnId,
                    replyToEntryId: meta?.replyToEntryId,
                    concurrentFork: meta?.concurrentFork,
                    provider: currentProvider,
                    model: currentModel,
                    startedAt: PitchforkTime.isoString(),
                    streamingText: "",
                    thinkingText: chunk,
                    tools: []
                )
            } else {
                turns[turnKey]?.thinkingText.append(chunk)
            }
        }
        activeTurns = turns
    }

    /// Buffers a streaming text delta without mutating `@Observable` state until the coalesce interval elapses.
    public func enqueueTextDelta(
        ownerId: String,
        text: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    ) {
        guard !text.isEmpty else { return }
        let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
        pendingTextDeltas[turnKey, default: ""].append(text)
        if pendingTurnMeta[turnKey] == nil {
            pendingTurnMeta[turnKey] = PendingTurnMeta(
                ownerId: ownerId,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        }
        scheduleDeltaFlushIfNeeded()
    }

    /// Buffers a streaming thinking delta without mutating `@Observable` state until the coalesce interval elapses.
    public func enqueueThinkingDelta(
        ownerId: String,
        text: String,
        turnId: String? = nil,
        replyToEntryId: String? = nil,
        concurrentFork: Bool? = nil
    ) {
        guard !text.isEmpty else { return }
        let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
        pendingThinkingDeltas[turnKey, default: ""].append(text)
        if pendingTurnMeta[turnKey] == nil {
            pendingTurnMeta[turnKey] = PendingTurnMeta(
                ownerId: ownerId,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        }
        scheduleDeltaFlushIfNeeded()
    }

    private func scheduleDeltaFlushIfNeeded() {
        guard deltaFlushTask == nil else { return }
        deltaFlushTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.deltaFlushInterval)
            guard !Task.isCancelled, let self else { return }
            self.flushPendingDeltas()
        }
    }

    private func scheduleStatusBoardRefresh() {
        guard isSceneActive, !settings.demoMode, client != nil else { return }
        statusBoardRefreshTask?.cancel()
        statusBoardRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.statusBoardDebounceInterval)
            guard !Task.isCancelled, let self, self.isSceneActive else { return }
            self.statusBoardRefreshTask = nil
            await self.refreshStatusBoard()
        }
    }

    private func scheduleSnapshotRefresh() {
        guard isSceneActive, !settings.demoMode, client != nil else { return }
        snapshotRefreshTask?.cancel()
        snapshotRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.snapshotDebounceInterval)
            guard !Task.isCancelled, let self, self.isSceneActive else { return }
            self.snapshotRefreshTask = nil
            await self.refreshSnapshot()
        }
    }

    private func schedulePagesRefresh() {
        guard isSceneActive, !settings.demoMode, client != nil else { return }
        pagesRefreshTask?.cancel()
        pagesRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.libraryDebounceInterval)
            guard !Task.isCancelled, let self, self.isSceneActive else { return }
            self.pagesRefreshTask = nil
            await self.loadPages()
        }
    }

    private func scheduleDesignsRefresh() {
        guard isSceneActive, !settings.demoMode, client != nil else { return }
        designsRefreshTask?.cancel()
        designsRefreshTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: Self.libraryDebounceInterval)
            guard !Task.isCancelled, let self, self.isSceneActive else { return }
            self.designsRefreshTask = nil
            await self.loadDesigns()
        }
    }

    private func clearPendingDeltas(for turnKey: String) {
        pendingTextDeltas.removeValue(forKey: turnKey)
        pendingThinkingDeltas.removeValue(forKey: turnKey)
        pendingTurnMeta.removeValue(forKey: turnKey)
    }

    func handle(_ event: ServerEvent) {
        if case .unknown = event {
            // handled below without resetting consecutiveDecodeErrors
        } else {
            consecutiveDecodeErrors = 0
        }
        switch event {
        case .turnStarted(let ownerId, let provider, let model, let startedAt, let turnId, let replyToEntryId, let concurrentFork, let topicIds):
            let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
            clearPendingDeltas(for: turnKey)
            activeTurns[turnKey] = ActiveTurn(
                ownerId: ownerId,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork,
                topicIds: topicIds,
                provider: provider,
                model: model,
                startedAt: startedAt,
                streamingText: "",
                thinkingText: "",
                tools: []
            )
        case .turnFinished(let ownerId, _, _, let turnId, _, _):
            let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
            flushPendingDeltas()
            clearPendingDeltas(for: turnKey)
            activeTurns.removeValue(forKey: turnKey)
        case .outputReset(let ownerId, let turnId):
            let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
            clearPendingDeltas(for: turnKey)
            activeTurns[turnKey]?.streamingText = ""
            activeTurns[turnKey]?.thinkingText = ""
        case .textDelta(let ownerId, let text, let turnId, let replyToEntryId, let concurrentFork):
            enqueueTextDelta(
                ownerId: ownerId,
                text: text,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case .thinkingDelta(let ownerId, let text, let turnId, let replyToEntryId, let concurrentFork):
            enqueueThinkingDelta(
                ownerId: ownerId,
                text: text,
                turnId: turnId,
                replyToEntryId: replyToEntryId,
                concurrentFork: concurrentFork
            )
        case .toolCall(let ownerId, let callId, let tool, let turnId, let replyToEntryId, let concurrentFork):
            let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
            flushPendingDeltas()
            if activeTurns[turnKey] == nil {
                activeTurns[turnKey] = ActiveTurn(
                    ownerId: ownerId,
                    turnId: turnId,
                    replyToEntryId: replyToEntryId,
                    concurrentFork: concurrentFork,
                    provider: currentProvider,
                    model: currentModel,
                    startedAt: PitchforkTime.isoString(),
                    streamingText: "",
                    thinkingText: "",
                    tools: []
                )
            }
            activeTurns[turnKey]?.tools.append(ActiveTurnTool(callId: callId, tool: tool, status: "pending"))
        case .toolResult(let ownerId, let callId, let tool, let ok, let summary, let output, let turnId, let replyToEntryId, let concurrentFork):
            let turnKey = ActiveTurn.makeTurnKey(ownerId: ownerId, turnId: turnId)
            if activeTurns[turnKey] == nil {
                activeTurns[turnKey] = ActiveTurn(
                    ownerId: ownerId,
                    turnId: turnId,
                    replyToEntryId: replyToEntryId,
                    concurrentFork: concurrentFork,
                    provider: currentProvider,
                    model: currentModel,
                    startedAt: PitchforkTime.isoString(),
                    streamingText: "",
                    thinkingText: "",
                    tools: []
                )
            }
            if let idx = activeTurns[turnKey]?.tools.firstIndex(where: { $0.callId == callId }) {
                activeTurns[turnKey]?.tools[idx].status = ok ? "success" : "error"
                activeTurns[turnKey]?.tools[idx].summary = summary
                activeTurns[turnKey]?.tools[idx].output = output
            } else {
                activeTurns[turnKey]?.tools.append(ActiveTurnTool(callId: callId, tool: tool, status: ok ? "success" : "error", summary: summary, output: output))
            }
        case .ledgerEntry(let entry):
            if entry.role == "assistant" {
                flushPendingDeltas()
                let replyTargets = Set(entry.refs.filter { $0.relation == "replies_to" }.map(\.target))
                let matchingKeys = activeTurns.values
                    .filter { $0.ownerId == "main" && ($0.replyToEntryId.map { replyTargets.contains($0) } ?? false) }
                    .map(\.turnKey)
                if !matchingKeys.isEmpty {
                    for key in matchingKeys {
                        clearPendingDeltas(for: key)
                        activeTurns.removeValue(forKey: key)
                    }
                } else {
                    let mainTurns = activeTurns.values.filter { $0.ownerId == "main" }
                    if mainTurns.count == 1, let only = mainTurns.first, only.turnId == nil {
                        clearPendingDeltas(for: only.turnKey)
                        activeTurns.removeValue(forKey: only.turnKey)
                    }
                }
            }
            if !entries.contains(where: { $0.id == entry.id }) {
                entries.append(entry)
                entries.sort { $0.seq < $1.seq }
            }
            if entry.role == "human" {
                reconcilePendingOptimisticSends(against: [entry])
            }
            latestSeq = max(latestSeq, entry.seq)
        case .contextWindow(let ownerId, let used, let maxTokens):
            let existing = usageByOwner[ownerId]
            let preservedMax: Int? = {
                if maxTokens > 0 { return maxTokens }
                if let prev = existing?.maxTokens, prev > 0 { return prev }
                return nil
            }()
            usageByOwner[ownerId] = OwnerUsageSnapshot(
                segmentId: existing?.segmentId,
                contextTokens: max(0, used),
                maxTokens: preservedMax,
                inputTokens: existing?.inputTokens ?? 0,
                outputTokens: existing?.outputTokens ?? 0,
                updatedAt: PitchforkTime.isoString()
            )
        case .usage:
            scheduleSnapshotRefresh()
        case .threadUpdated(let thread):
            threadsById[thread.id] = thread
            if let runningBatch = wikiCullBatches.first(where: { $0.status == .running && $0.threadId == thread.id }),
               WikiCullBatch.shouldRefreshForThreadStatus(thread.status) {
                storeLogger.debug("wiki-cull thread \(thread.id, privacy: .public) finished for batch \(runningBatch.id, privacy: .public); refreshing")
                Task { await loadWikiCullBatches() }
            }
        case .approvalCreated(let approval):
            if let idx = approvals.firstIndex(where: { $0.id == approval.id }) {
                approvals[idx] = approval
            } else {
                approvals.append(approval)
            }
            PitchforkHaptics.warning()
        case .approvalResolved(let approval):
            if let idx = approvals.firstIndex(where: { $0.id == approval.id }) {
                approvals[idx] = approval
            }
        case .attentionCreated(let item, let counts):
            upsertAttentionLocally(item, counts: counts)
            if item.urgent {
                PitchforkHaptics.warning()
            }
        case .attentionUpdated(let item, let counts):
            upsertAttentionLocally(item, counts: counts)
        case .attentionResolved(let item, let counts):
            removeOrResolveAttentionLocally(item, counts: counts)
        case .wikiProposalCreated(let prop):
            if let idx = proposals.firstIndex(where: { $0.id == prop.id }) {
                proposals[idx] = prop
            } else {
                proposals.append(prop)
            }
            scheduleStatusBoardRefresh()
        case .wikiProposalResolved(let prop):
            if let idx = proposals.firstIndex(where: { $0.id == prop.id }) {
                proposals[idx] = prop
            }
            scheduleStatusBoardRefresh()
        case .queueUpdated(let ownerId, let items):
            if ownerId == "main" {
                queuedMain = items
            }
        case .ledgerTagged(let tag):
            ledgerTags[tag.ledgerSeq] = tag
        case .ledgerSummaryUpdated(let summary):
            applyLedgerSummary(summary, isWebSocket: true)
        case .statusBoardUpdated:
            scheduleStatusBoardRefresh()
        case .extensionUpdated(let extId):
            if extId == "wiki-cull" {
                Task { await loadWikiCullBatches() }
            } else if extId == "topics" {
                Task { await loadAllTopics() }
                scheduleStatusBoardRefresh()
            } else if extId == "monologue" {
                Task { await refreshMonologueStatus() }
            } else if extId == "tasks" {
                scheduleStatusBoardRefresh()
            }
        case .pagesUpdated:
            schedulePagesRefresh()
        case .designsUpdated:
            scheduleDesignsRefresh()
        case .threadEvent(let threadId, let event):
            appendLiveThreadEvent(threadId: threadId, event: event)
        case .unknown(let eventType, let reason, let byteCount):
            if let reason {
                decodeErrorCount += 1
                consecutiveDecodeErrors += 1
                let label = eventType ?? "<none>"
                lastDecodeError = "\(label) (\(byteCount)B): \(reason)"
                storeLogger.warning("Stream decode error #\(self.decodeErrorCount): \(self.lastDecodeError ?? "", privacy: .public)")
                if consecutiveDecodeErrors == 5 {
                    showToast("Stream decode errors — check daemon version")
                }
            }
        }
    }

    public func refreshStatusBoard() async {
        guard !settings.demoMode, isSceneActive, let client else { return }
        if isRefreshingStatusBoard {
            statusBoardRefreshPending = true
            return
        }
        let expectedGeneration = connectionGeneration
        isRefreshingStatusBoard = true
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: client) {
                isRefreshingStatusBoard = false
                if statusBoardRefreshPending && isSceneActive {
                    statusBoardRefreshPending = false
                    scheduleStatusBoardRefresh()
                } else {
                    statusBoardRefreshPending = false
                }
            }
        }
        await performStatusBoardRefresh(client: client)
    }

    // MARK: - Messaging & Queue Actions

    public static func mergeRestoredDraftText(failed: String, current: String) -> String {
        guard !failed.isEmpty else { return current }
        guard !current.isEmpty else { return failed }
        return "\(failed)\n\n\(current)"
    }

    public static func mergeRestoredPills(failed: [ComposerPillData], current: [ComposerPillData]) -> [ComposerPillData] {
        guard !failed.isEmpty else { return current }
        let existingIds = Set(current.map(\.id))
        let uniqueFailed = failed.filter { !existingIds.contains($0.id) }
        return uniqueFailed + current
    }

    @discardableResult
    public func sendMessage(text: String, attachments: [StagedImageAttachment], mode: SendMode = .immediate) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let stagedPills = composerPills
        guard !trimmed.isEmpty || !attachments.isEmpty || !stagedPills.isEmpty else { return true }
        let serializedText = ComposerPillSerialization.serialize(pills: stagedPills, text: trimmed)
        let singleReplyEntryId = ComposerPillSerialization.resolveSingleReplyEntryId(pills: stagedPills)
        let singleReplyEntry = singleReplyEntryId.flatMap { id in entries.first(where: { $0.id == id }) }
        let singleQuotedPreview: String? = {
            guard stagedPills.isEmpty else { return nil }
            return singleReplyEntry?.text.map { PitchforkMarkdownPlainText.preview(for: $0, maxLength: 140) }.flatMap { $0.isEmpty ? nil : $0 }
        }()
        let scopedTopicId = activeTopicId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveTopicId = (scopedTopicId?.isEmpty == false) ? scopedTopicId : nil
        let tetherTopicIds = selectedTopicIds
        let tetherAttentionId = discussingAttentionId
        discussingAttentionId = nil
        composerPills.removeAll()
        PitchforkHaptics.medium()

        if settings.demoMode {
            if mode == .queue {
                let id = "q_demo_\(UUID().uuidString.prefix(8))"
                queuedMain.append(QueuedMessageItem(
                    id: id,
                    text: serializedText.isEmpty ? "Attached image" : serializedText,
                    createdAt: PitchforkTime.isoString(),
                    topicId: effectiveTopicId
                ))
                showToast("Queued")
                return true
            }
            if let tetherAttentionId,
               let idx = attentionItems.firstIndex(where: { $0.id == tetherAttentionId && $0.isOpen }) {
                let target = attentionItems[idx]
                if target.discussResolvesItem {
                    let nextStatus: AttentionStatus = target.kind == .decision ? .answered : .acknowledged
                    let resolved = target.withResolved(
                        status: nextStatus,
                        resolution: AttentionResolution(text: String(trimmed.prefix(100)), actor: "human", method: "discuss")
                    )
                    removeOrResolveAttentionLocally(resolved, counts: nil)
                    let attSeq = (entries.map(\.seq).max() ?? 100) + 1
                    entries.append(LedgerEntry(
                        seq: attSeq,
                        id: "e_att_\(attSeq)",
                        kind: "attention",
                        actor: "human",
                        createdAt: PitchforkTime.isoString(),
                        topicId: target.topicId,
                        summary: target.title,
                        status: "resolved",
                        attentionId: target.id,
                        attentionKind: target.kind.rawValue,
                        urgent: target.urgent,
                        resolution: resolved.resolutionSummary
                    ))
                    latestSeq = attSeq
                }
            }
            var demoHashes: [String] = []
            for item in attachments {
                let hash = "demo:\(item.id)"
                blobCache.setValue(item.data, forKey: hash)
                demoHashes.append(hash)
            }
            let nextSeq = (entries.map(\.seq).max() ?? 100) + 1
            let human = LedgerEntry(
                seq: nextSeq,
                id: "e_\(nextSeq)",
                kind: "message",
                actor: "human",
                createdAt: PitchforkTime.isoString(),
                refs: singleReplyEntryId.map { [LedgerRef(target: $0, relation: "replies_to")] } ?? [],
                role: "human",
                text: serializedText,
                quotedText: singleQuotedPreview,
                attachmentBlobs: demoHashes.isEmpty ? nil : demoHashes
            )
            entries.append(human)
            if let effectiveTopicId {
                ledgerTags[nextSeq] = LedgerTag(
                    ledgerSeq: nextSeq,
                    topicId: effectiveTopicId,
                    threadId: nil,
                    routing: "stay_main",
                    confidence: 1.0,
                    reason: "explicit_scope",
                    source: "human",
                    undone: false,
                    shadowRouting: nil,
                    shadowForkTitle: nil,
                    updatedAt: PitchforkTime.isoString()
                )
            }
            latestSeq = nextSeq
            activeTurns["main"] = ActiveTurn(ownerId: "main", provider: "demo", model: "studio-preview", startedAt: PitchforkTime.isoString(), streamingText: "Preview response: ", thinkingText: "", tools: [])
            try? await Task.sleep(for: .milliseconds(350))
            let replySeq = nextSeq + 1
            activeTurns["main"] = nil
            entries.append(LedgerEntry(
                seq: replySeq,
                id: "e_\(replySeq)",
                kind: "message",
                actor: "main",
                createdAt: PitchforkTime.isoString(),
                refs: [LedgerRef(target: human.id, relation: "replies_to")],
                role: "assistant",
                text: "Got it in Demo mode — once you connect an `fkd` server in **Library → Settings**, this goes straight to your live Main agent.",
                provider: "demo",
                model: "studio-preview",
                toolCalls: [CompactToolCall(name: "read_file", summary: "apps/mobile/Sources/Core/PitchforkStore.swift", ok: true, durationMs: 190)]
            ))
            if let effectiveTopicId {
                ledgerTags[replySeq] = LedgerTag(
                    ledgerSeq: replySeq,
                    topicId: effectiveTopicId,
                    threadId: nil,
                    routing: "stay_main",
                    confidence: 1.0,
                    reason: "explicit_scope",
                    source: "human",
                    undone: false,
                    shadowRouting: nil,
                    shadowForkTitle: nil,
                    updatedAt: PitchforkTime.isoString()
                )
            }
            latestSeq = replySeq
            return true
        }

        guard let client else {
            restoreDiscussingAttentionIfEligible(tetherAttentionId, expectedTopicIds: tetherTopicIds)
            composerPills = Self.mergeRestoredPills(failed: stagedPills, current: composerPills)
            showToast("Connect a daemon in Settings first")
            return false
        }
        let wireText = serializedText.isEmpty ? "Attached image" : serializedText
        let optimisticId: String?
        var localAttachmentKeys: [String] = []
        if mode == .immediate {
            let optId = "optimistic_\(UUID().uuidString)"
            let optSeq = nextOptimisticSeq
            nextOptimisticSeq -= 1
            let baselineSeq = max(latestSeq, entries.map(\.seq).max() ?? 0)
            for item in attachments {
                let localKey = "local:\(optId):\(item.id)"
                blobCache.setValue(item.data, forKey: localKey)
                localAttachmentKeys.append(localKey)
            }
            let optimisticEntry = LedgerEntry(
                seq: optSeq,
                id: optId,
                kind: "message",
                actor: "human",
                createdAt: PitchforkTime.isoString(),
                refs: singleReplyEntryId.map { [LedgerRef(target: $0, relation: "replies_to")] } ?? [],
                role: "human",
                text: serializedText,
                quotedText: singleQuotedPreview,
                attachmentBlobs: localAttachmentKeys.isEmpty ? nil : localAttachmentKeys
            )
            let optimisticTag: LedgerTag? = effectiveTopicId.map { tid in
                LedgerTag(
                    ledgerSeq: optSeq,
                    topicId: tid,
                    threadId: nil,
                    routing: "stay_main",
                    confidence: 1.0,
                    reason: "explicit_scope",
                    source: "human",
                    undone: false,
                    shadowRouting: nil,
                    shadowForkTitle: nil,
                    updatedAt: PitchforkTime.isoString()
                )
            }
            let topicTitle = effectiveTopicId.flatMap { tid in topics.first { $0.id == tid }?.title }
            pendingOptimisticSends.append(PendingOptimisticSend(
                entry: optimisticEntry,
                tag: optimisticTag,
                topicTitle: topicTitle,
                replyToEntryId: singleReplyEntryId,
                replyToSeq: singleReplyEntry?.seq,
                replyPreview: singleQuotedPreview,
                localAttachmentKeys: localAttachmentKeys,
                baselineSeq: baselineSeq,
                matchText: wireText,
                uploadedHashes: [],
                sendSucceeded: false
            ))
            optimisticId = optId
        } else {
            optimisticId = nil
        }

        let expectedGeneration = connectionGeneration
        do {
            var hashes: [String] = []
            for item in attachments {
                let startBlobGen = blobCacheGeneration
                let hash = try await client.uploadBlob(data: item.data, filename: item.filename, mimeType: item.mimeType)
                guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
                if !Task.isCancelled && blobCacheGeneration == startBlobGen {
                    blobCache.setValue(item.data, forKey: hash)
                }
                hashes.append(hash)
            }
            if let optId = optimisticId,
               let idx = pendingOptimisticSends.firstIndex(where: { $0.entry.id == optId }) {
                pendingOptimisticSends[idx].uploadedHashes = hashes
            }
            let responseData = try await client.sendMainMessage(
                text: wireText,
                provider: settings.selectedProvider.isEmpty ? nil : settings.selectedProvider,
                model: settings.selectedModel.isEmpty ? nil : settings.selectedModel,
                reasoningLevel: settings.selectedReasoning.isEmpty ? nil : settings.selectedReasoning,
                attachmentBlobs: hashes,
                replyToEntryId: singleReplyEntryId,
                replyToAttentionId: tetherAttentionId,
                quotedText: singleQuotedPreview,
                topicId: effectiveTopicId,
                mode: mode.rawValue
            )
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            let decoded = FkdClient.decodeSendMainMessageResponse(from: responseData)
            if mode == .queue || decoded?.isQueued == true {
                if let optId = optimisticId {
                    removeOptimisticSend(id: optId)
                }
                showToast("Queued")
                _ = await performSnapshotRefresh()
                return true
            } else {
                if let optId = optimisticId,
                   let idx = pendingOptimisticSends.firstIndex(where: { $0.entry.id == optId }) {
                    pendingOptimisticSends[idx].sendSucceeded = true
                }
                // Reconcile immediately against current entries in case the SSE .ledgerEntry
                // arrived before the HTTP send response resolved.
                reconcilePendingOptimisticSends(against: entries)
                if let optId = optimisticId,
                   !pendingOptimisticSends.contains(where: { $0.entry.id == optId }) {
                    return true
                }
                let refreshSucceeded = await performSnapshotRefresh()
                guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
                if refreshSucceeded, let optId = optimisticId {
                    // This specific snapshot refresh succeeded, so clear this send only
                    // (leaving any other concurrent in-flight optimistic sends intact).
                    removeOptimisticSend(id: optId)
                }
                // If this follow-up refresh failed, leave this send pending with sendSucceeded = true
                // so the next snapshot refresh or SSE .ledgerEntry reconciles and cleans it up cleanly.
                return true
            }
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if let optId = optimisticId {
                removeOptimisticSend(id: optId)
            }
            restoreDiscussingAttentionIfEligible(tetherAttentionId, expectedTopicIds: tetherTopicIds)
            composerPills = Self.mergeRestoredPills(failed: stagedPills, current: composerPills)
            lastError = error.localizedDescription
            showToast("Send failed: \(error.localizedDescription)")
            return false
        }
    }

    private func removeOptimisticSend(id: String) {
        guard let idx = pendingOptimisticSends.firstIndex(where: { $0.entry.id == id }) else { return }
        let removed = pendingOptimisticSends.remove(at: idx)
        if pendingOptimisticSends.isEmpty {
            claimedOptimisticMatchEntryIds.removeAll()
        }
        for key in removed.localAttachmentKeys {
            blobCache.removeValue(forKey: key)
            #if canImport(UIKit)
            AttachmentImageCache.shared.removeObject(forKey: key)
            #endif
        }
    }

    private func clearAllOptimisticSends() {
        let removed = pendingOptimisticSends
        pendingOptimisticSends = []
        claimedOptimisticMatchEntryIds.removeAll()
        for send in removed {
            for key in send.localAttachmentKeys {
                blobCache.removeValue(forKey: key)
                #if canImport(UIKit)
                AttachmentImageCache.shared.removeObject(forKey: key)
                #endif
            }
        }
    }

    private func reconcilePendingOptimisticSends(against incomingEntries: [LedgerEntry]) {
        guard !pendingOptimisticSends.isEmpty else {
            claimedOptimisticMatchEntryIds.removeAll()
            return
        }
        let humanEntries = incomingEntries.filter { $0.role == "human" }
        guard !humanEntries.isEmpty else { return }
        var idsToRemove: [String] = []
        for send in pendingOptimisticSends where send.sendSucceeded {
            if let match = humanEntries.first(where: { real in
                guard real.seq > send.baselineSeq, !claimedOptimisticMatchEntryIds.contains(real.id) else { return false }
                let realText = (real.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard realText == send.matchText else { return false }
                if !send.uploadedHashes.isEmpty {
                    let realBlobs = real.attachmentBlobs ?? []
                    return Set(realBlobs) == Set(send.uploadedHashes)
                }
                return true
            }) {
                claimedOptimisticMatchEntryIds.insert(match.id)
                idsToRemove.append(send.entry.id)
            }
        }
        for id in idsToRemove {
            removeOptimisticSend(id: id)
        }
    }

    public func interruptVisibleMain() async {
        let targetTurnIds = visibleMainInterruptTurnIds()
        if let targetTurnIds, targetTurnIds.isEmpty {
            return
        }
        await interruptMain(turnIds: targetTurnIds)
    }

    public func interruptMain(turnIds: [String]? = nil) async {
        let cleanedTurnIds: [String]?
        if let turnIds {
            let normalized = ActiveTurn.normalizeTopicIds(turnIds) ?? []
            if normalized.isEmpty { return }
            cleanedTurnIds = normalized
        } else {
            cleanedTurnIds = nil
        }
        PitchforkHaptics.light()
        if settings.demoMode {
            if let cleanedTurnIds {
                let targetSet = Set(cleanedTurnIds)
                activeTurns = activeTurns.filter { _, turn in
                    guard turn.ownerId == "main" else { return true }
                    if let rawId = turn.turnId?.trimmingCharacters(in: .whitespacesAndNewlines), !rawId.isEmpty {
                        return !targetSet.contains(rawId)
                    }
                    return !targetSet.contains(turn.turnKey)
                }
            } else {
                activeTurns = activeTurns.filter { $0.value.ownerId != "main" }
            }
            return
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.interrupt(ownerId: "main", turnIds: cleanedTurnIds)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Stop failed: \(error.localizedDescription)")
        }
    }

    public func sendQueuedNow(_ item: QueuedMessageItem) async {
        PitchforkHaptics.light()
        if settings.demoMode {
            queuedMain.removeAll { $0.id == item.id }
            await sendMessage(text: item.text, attachments: [])
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            try await client.sendQueuedNow(id: item.id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Failed to send queued item")
        }
    }

    public func forkQueuedNow(_ item: QueuedMessageItem) async {
        PitchforkHaptics.medium()
        if settings.demoMode {
            queuedMain.removeAll { $0.id == item.id }
            let id = "thr_demo_\(Int.random(in: 100...999))"
            threadsById[id] = ThreadSummary(
                id: id,
                forkRef: "seq:\(latestSeq)",
                title: String(item.text.prefix(36)),
                goal: item.text,
                role: "worker",
                status: "active",
                host: "demo-host",
                createdAt: PitchforkTime.isoString(),
                updatedAt: PitchforkTime.isoString()
            )
            showToast("Forked worker")
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            try await client.forkQueuedNow(id: item.id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Forked worker")
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Failed to fork queued item")
        }
    }

    public func deleteQueued(_ item: QueuedMessageItem) async {
        if settings.demoMode {
            queuedMain.removeAll { $0.id == item.id }
            return
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.deleteQueued(id: item.id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Delete queued failed: \(error.localizedDescription)")
        }
    }

    public func reorderQueue(orderedIds: [String]) async {
        let previous = queuedMain
        let byId = Dictionary(queuedMain.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        var seen = Set<String>()
        var next: [QueuedMessageItem] = []
        next.reserveCapacity(queuedMain.count)
        for id in orderedIds where seen.insert(id).inserted {
            if let item = byId[id] {
                next.append(item)
            }
        }
        for item in queuedMain where !seen.contains(item.id) {
            next.append(item)
        }
        queuedMain = next
        if !settings.demoMode {
            guard let client else { return }
            let expectedGeneration = connectionGeneration
            do {
                try await client.reorderQueue(orderedIds: next.map(\.id))
            } catch {
                guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                queuedMain = previous
                showToast("Reorder failed: \(error.localizedDescription)")
            }
        }
    }

    public func groupQueued(ids: [String]) async {
        guard ids.count >= 2 else { return }
        if settings.demoMode {
            let gid = "grp_\(UUID().uuidString.prefix(6))"
            for i in queuedMain.indices where ids.contains(queuedMain[i].id) {
                queuedMain[i].groupId = gid
            }
            return
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.groupQueue(ids: ids)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Group failed: \(error.localizedDescription)")
        }
    }

    public func ungroupQueue(groupId: String) async {
        if settings.demoMode {
            for i in queuedMain.indices where queuedMain[i].groupId == groupId {
                queuedMain[i].groupId = nil
            }
            return
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.ungroupQueue(groupId: groupId)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Ungroup failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Tool Trace & Model Switching

    public func loadTrace(seq: Int) async -> [CompactToolCall] {
        if let cached = traceCache[seq] { return cached }
        if settings.demoMode {
            let tools = entries.first { $0.seq == seq }?.toolCalls ?? []
            traceCache[seq] = tools
            return tools
        }
        guard let client else { return [] }
        let expectedGeneration = connectionGeneration
        do {
            let resp = try await client.ledgerTrace(seq: seq)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return [] }
            traceCache[seq] = resp.tools
            return resp.tools
        } catch {
            return []
        }
    }

    public func loadModels(for provider: String) async {
        let trimmed = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if settings.demoMode {
            modelLoadErrors.removeValue(forKey: trimmed)
            loadingModelProviders.remove(trimmed)
            modelsByProvider[trimmed] = [
                ModelInfo(id: "studio-preview", label: "Studio Preview", contextWindow: 1_000_000, reasoningLevels: ["low", "medium", "high"], isDefault: true),
                ModelInfo(id: "fast-draft", label: "Fast Draft", contextWindow: 200_000, reasoningLevels: ["low", "medium"], isDefault: false),
            ]
            return
        }
        guard let client else {
            modelLoadErrors[trimmed] = "Connect a daemon in Settings to load models."
            return
        }
        let expectedGeneration = connectionGeneration
        loadingModelProviders.insert(trimmed)
        modelLoadErrors.removeValue(forKey: trimmed)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: client) {
                loadingModelProviders.remove(trimmed)
            }
        }
        do {
            let list = try await client.models(for: trimmed)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            modelsByProvider[trimmed] = list
            modelLoadErrors.removeValue(forKey: trimmed)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            modelLoadErrors[trimmed] = error.localizedDescription
        }
    }

    public func selectModel(provider: String, model: String, reasoning: String) async {
        let prevProvider = settings.selectedProvider
        let prevModel = settings.selectedModel
        let prevReasoning = settings.selectedReasoning
        settings.selectedProvider = provider
        settings.selectedModel = model
        settings.selectedReasoning = reasoning
        PitchforkHaptics.light()
        if !settings.demoMode {
            guard let client else {
                settings.selectedProvider = prevProvider
                settings.selectedModel = prevModel
                settings.selectedReasoning = prevReasoning
                showToast("Connect a daemon in Settings first")
                return
            }
            let expectedGeneration = connectionGeneration
            do {
                try await client.switchModel(ownerId: "main", provider: provider, model: model.isEmpty ? nil : model)
                guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            } catch {
                guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                settings.selectedProvider = prevProvider
                settings.selectedModel = prevModel
                settings.selectedReasoning = prevReasoning
                showToast("Model switch failed: \(error.localizedDescription)")
                return
            }
        }
        let label = model.isEmpty ? provider : ModelDisplayName.format(model, catalogLabel: modelsByProvider[provider]?.first(where: { $0.id == model })?.label)
        showToast("Switched to \(label)")
    }

    public func transcribe(audioData: Data) async -> String? {
        if settings.demoMode {
            return "Draft note from voice dictation in Demo mode."
        }
        guard let client else {
            showToast("Connect a daemon to transcribe voice")
            return nil
        }
        let expectedGeneration = connectionGeneration
        do {
            let text = try await client.transcribeAudio(data: audioData, mimeType: "audio/m4a")
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            return text
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            showToast("Transcription failed: \(error.localizedDescription)")
            return nil
        }
    }

    // MARK: - Approvals, Wiki Proposals, Inbox, Tasks & Threads

    public func proposal(for item: StatusBoardItem) -> WikiProposalRecord? {
        guard let pid = item.proposalId, !pid.isEmpty else { return nil }
        return proposals.first { $0.id == pid }
    }

    public func approval(for item: StatusBoardItem) -> ApprovalItem? {
        guard let aid = item.approvalId, !aid.isEmpty else { return nil }
        return approvals.first { $0.id == aid }
    }

    public func resolveCanonicalInboxId(for item: StatusBoardItem) -> String? {
        StatusBoardDeduplicator.resolveCanonicalInboxId(for: item, in: canonicalInbox)
    }

    public func approveWikiProposal(id: String) async -> Bool {
        PitchforkHaptics.success()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyStatusItemIds.insert("proposal:\(id)")
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyStatusItemIds.remove("proposal:\(id)")
            }
        }
        if settings.demoMode {
            proposals.removeAll { $0.id == id }
            statusBoard.needsYou.removeAll { $0.proposalId == id }
            showToast("Approved wiki change")
            return true
        }
        guard let client else { return false }
        let matchedItemIds = statusBoard.needsYou.filter { $0.proposalId == id }.map(\.id)
        hiddenStatusItemIds.formUnion(matchedItemIds)
        do {
            try await client.approveWikiProposal(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await refreshStatusBoard()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            hiddenStatusItemIds.subtract(matchedItemIds)
            showToast("Approved wiki change")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            hiddenStatusItemIds.subtract(matchedItemIds)
            showToast("Approve failed: \(error.localizedDescription)")
            return false
        }
    }

    public func rejectWikiProposal(id: String, reason: String = "Rejected by user") async -> Bool {
        PitchforkHaptics.warning()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyStatusItemIds.insert("proposal:\(id)")
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyStatusItemIds.remove("proposal:\(id)")
            }
        }
        if settings.demoMode {
            proposals.removeAll { $0.id == id }
            statusBoard.needsYou.removeAll { $0.proposalId == id }
            showToast("Rejected wiki change")
            return true
        }
        guard let client else { return false }
        let matchedItemIds = statusBoard.needsYou.filter { $0.proposalId == id }.map(\.id)
        hiddenStatusItemIds.formUnion(matchedItemIds)
        do {
            try await client.rejectWikiProposal(id: id, reason: reason)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await refreshStatusBoard()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            hiddenStatusItemIds.subtract(matchedItemIds)
            showToast("Rejected wiki change")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            hiddenStatusItemIds.subtract(matchedItemIds)
            showToast("Reject failed: \(error.localizedDescription)")
            return false
        }
    }

    public func approveAllWikiProposals(ids: [String]) async {
        guard !ids.isEmpty else { return }
        PitchforkHaptics.success()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        var succeeded = 0
        var lastErr: String?
        for id in ids {
            guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else { return }
            busyStatusItemIds.insert("proposal:\(id)")
            if settings.demoMode {
                proposals.removeAll { $0.id == id }
                statusBoard.needsYou.removeAll { $0.proposalId == id }
                succeeded += 1
            } else if let client {
                do {
                    try await client.approveWikiProposal(id: id)
                    guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                    succeeded += 1
                } catch {
                    guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                    lastErr = error.localizedDescription
                }
            }
            busyStatusItemIds.remove("proposal:\(id)")
        }
        guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else { return }
        if !settings.demoMode {
            await refreshStatusBoard()
            guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else { return }
        }
        if let lastErr {
            showToast("Approved \(succeeded)/\(ids.count): \(lastErr)")
        } else {
            showToast("Approved \(succeeded) wiki \(succeeded == 1 ? "change" : "changes")")
        }
    }

    public func rejectAllWikiProposals(ids: [String], reason: String = "Rejected by user") async {
        guard !ids.isEmpty else { return }
        PitchforkHaptics.warning()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        var succeeded = 0
        var lastErr: String?
        for id in ids {
            guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else { return }
            busyStatusItemIds.insert("proposal:\(id)")
            if settings.demoMode {
                proposals.removeAll { $0.id == id }
                statusBoard.needsYou.removeAll { $0.proposalId == id }
                succeeded += 1
            } else if let client {
                do {
                    try await client.rejectWikiProposal(id: id, reason: reason)
                    guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                    succeeded += 1
                } catch {
                    guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                    lastErr = error.localizedDescription
                }
            }
            busyStatusItemIds.remove("proposal:\(id)")
        }
        guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else { return }
        if !settings.demoMode {
            await refreshStatusBoard()
            guard isCurrentConnection(generation: expectedGeneration, client: expectedClient) else { return }
        }
        if let lastErr {
            showToast("Rejected \(succeeded)/\(ids.count): \(lastErr)")
        } else {
            showToast("Rejected \(succeeded) wiki \(succeeded == 1 ? "change" : "changes")")
        }
    }

    /// Updates a Project's binary ownership mode (`pairing` | `delegated`)
    /// via `PATCH /api/v1/topics/:id`, falling back gracefully on 404 for older daemons.
    @discardableResult
    public func updateTopicOwnershipMode(topicId: String, mode: TopicOwnershipMode) async -> Bool {
        await patchProject(topicId: topicId, ownershipMode: mode)
    }

    func claimMonologueStatusSeq() -> UInt64 {
        monologueStatusSeq &+= 1
        return monologueStatusSeq
    }

    func applyMonologueEnabledIfLatest(seq: UInt64, enabled: Bool?, generation: UInt64, client: FkdClient) {
        guard isCurrentConnection(generation: generation, client: client),
              let enabled,
              seq >= appliedMonologueStatusSeq else { return }
        appliedMonologueStatusSeq = seq
        monologueEnabled = enabled
    }

    public func refreshMonologueStatus() async {
        struct MonologueStatusEnabledOnly: Decodable, Sendable {
            let enabled: Bool
        }
        let seq = claimMonologueStatusSeq()
        if settings.demoMode {
            if monologueEnabled == nil { monologueEnabled = true }
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let status = try await client.get("/api/v1/monologue/status", as: MonologueStatusEnabledOnly.self)
            applyMonologueEnabledIfLatest(seq: seq, enabled: status.enabled, generation: expectedGeneration, client: client)
        } catch {
            // Keep existing value untouched on transient failure so we don't falsely warn.
        }
    }

    @discardableResult
    public func enableMonologue() async -> Bool {
        guard !isEnablingMonologue else { return false }
        isEnablingMonologue = true
        let busyReqSeq = enableMonologueReqSeq &+ 1
        enableMonologueReqSeq = busyReqSeq
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        defer {
            if enableMonologueReqSeq == busyReqSeq,
               expectedClient == nil || (connectionGeneration == expectedGeneration && client === expectedClient) {
                isEnablingMonologue = false
            }
        }
        if settings.demoMode {
            monologueEnabled = true
            showToast("Background Monologue enabled")
            return true
        }
        guard let client else { return false }
        do {
            try await client.patchSettings(["extensions": ["monologue": ["enabled": true]]])
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            let confirmSeq = claimMonologueStatusSeq()
            struct MonologueStatusEnabledOnly: Decodable, Sendable { let enabled: Bool }
            let status = try await client.get("/api/v1/monologue/status", as: MonologueStatusEnabledOnly.self)
            guard isCurrentConnection(generation: expectedGeneration, client: client),
                  confirmSeq >= appliedMonologueStatusSeq else { return false }
            applyMonologueEnabledIfLatest(seq: confirmSeq, enabled: status.enabled, generation: expectedGeneration, client: client)
            if monologueEnabled == true {
                showToast("Background Monologue enabled")
                return true
            }
            showToast("Could not confirm Background Monologue is enabled")
            return false
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Couldn't enable Monologue: \(error.localizedDescription)")
            return false
        }
    }

    // MARK: - Unified Attention Queue (Slice 3)

    #if DEBUG || targetEnvironment(simulator)
    private func applyQAAttentionLaunchFlags() {
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "-qaAttentionKind"),
           args.indices.contains(idx + 1),
           let kind = AttentionKind(rawValue: args[idx + 1].lowercased()),
           let match = attentionItems.first(where: { $0.kind == kind && $0.isOpen }) {
            activeAttentionId = match.id
        }
        if args.contains("-qaAttentionDiscuss"), let active = activeAttentionItem {
            discussingAttentionId = active.id
        }
    }
    #endif

    public func upsertAttentionLocally(_ item: AttentionItem, counts: AttentionCounts?) {
        attentionMutationEpoch &+= 1
        if item.isOpen {
            if let idx = attentionItems.firstIndex(where: { $0.id == item.id }) {
                attentionItems[idx] = item
            } else {
                attentionItems.append(item)
            }
        } else {
            attentionItems.removeAll { $0.id == item.id }
            if discussingAttentionId == item.id { discussingAttentionId = nil }
            if activeAttentionId == item.id { activeAttentionId = nil }
        }
        if let counts {
            attentionPerTopicCounts = counts.perTopic
        } else {
            attentionPerTopicCounts = AttentionQueueOrdering.countByTopic(attentionItems).perTopic
        }
    }

    public func removeOrResolveAttentionLocally(_ item: AttentionItem, counts: AttentionCounts?) {
        attentionMutationEpoch &+= 1
        attentionItems.removeAll { $0.id == item.id }
        if discussingAttentionId == item.id { discussingAttentionId = nil }
        if activeAttentionId == item.id { activeAttentionId = nil }
        if let counts {
            attentionPerTopicCounts = counts.perTopic
        } else {
            attentionPerTopicCounts = AttentionQueueOrdering.countByTopic(attentionItems).perTopic
        }
    }

    /// Restores a Discuss tether after a failed send ONLY when still in the same project scope,
    /// no newer tether is active, and the item is still open locally.
    func restoreDiscussingAttentionIfEligible(_ id: String?, expectedTopicIds: [String]) {
        guard let id,
              discussingAttentionId == nil,
              selectedTopicIds == expectedTopicIds,
              attentionItems.contains(where: { $0.id == id && $0.isOpen })
        else { return }
        discussingAttentionId = id
    }

    /// Applies an attention snapshot ONLY if both connection identity and mutation epoch match
    /// what was active when the HTTP request started (preventing stale fetch resurrections).
    @discardableResult
    func applyFetchedAttention(
        _ res: AttentionQueueResponse,
        startEpoch: UInt64,
        generation: UInt64,
        client: FkdClient
    ) -> Bool {
        guard isCurrentConnection(generation: generation, client: client) else { return false }
        guard attentionMutationEpoch == startEpoch else {
            storeLogger.debug("Dropping stale listAttention response (epoch \(startEpoch) != \(self.attentionMutationEpoch))")
            return false
        }
        attentionItems = res.items.filter(\.isOpen)
        attentionPerTopicCounts = res.perTopic
        if let disc = discussingAttentionId,
           !attentionItems.contains(where: { $0.id == disc }) {
            discussingAttentionId = nil
        }
        if let active = activeAttentionId,
           !attentionItems.contains(where: { $0.id == active }) {
            activeAttentionId = nil
        }
        return true
    }

    public func startDiscussingAttention(id: String) {
        guard attentionItems.contains(where: { $0.id == id && $0.isOpen }) else { return }
        discussingAttentionId = id
        PitchforkHaptics.selection()
    }

    public func clearDiscussingAttention() {
        discussingAttentionId = nil
    }

    public func cycleAttention(delta: Int) {
        let visible = scopedAttentionQueue.visible
        guard visible.count > 1 else { return }
        let currentIndex = activeAttentionId.flatMap { id in visible.firstIndex(where: { $0.id == id }) } ?? 0
        let nextIndex = (currentIndex + delta + visible.count) % visible.count
        activeAttentionId = visible[nextIndex].id
        PitchforkHaptics.selection()
    }

    public func refreshAttention() async {
        guard !settings.demoMode, let client else { return }
        let expectedGeneration = connectionGeneration
        let startEpoch = attentionMutationEpoch
        do {
            let res = try await client.listAttention(status: "open")
            applyFetchedAttention(res, startEpoch: startEpoch, generation: expectedGeneration, client: client)
        } catch let err as FkdAPIError where err.isMissingRoute {
            // Older daemon without /api/v1/attention yet.
        } catch {
            storeLogger.warning("refreshAttention failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    @discardableResult
    public func answerAttention(id: String, optionId: String? = nil, text: String? = nil) async -> Bool {
        guard let item = attentionItems.first(where: { $0.id == id && $0.isOpen }) else { return false }
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyAttentionIds.insert(id)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyAttentionIds.remove(id)
            }
        }
        PitchforkHaptics.success()

        let resolution = AttentionResolution(optionId: optionId, text: text, actor: "human", method: "answer")
        if settings.demoMode {
            let resolved = item.withResolved(status: .answered, resolution: resolution)
            removeOrResolveAttentionLocally(resolved, counts: nil)
            showToast(resolved.resolutionSummary ?? "Answered")
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        do {
            let res = try await client.answerAttention(id: id, optionId: optionId, text: text)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            removeOrResolveAttentionLocally(res.item, counts: res.counts)
            showToast(res.item.resolutionSummary ?? "Answered")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Answer failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func approveAttention(id: String, decision: String, reason: String? = nil) async -> Bool {
        guard let item = attentionItems.first(where: { $0.id == id && $0.isOpen }) else { return false }
        guard decision == "allow" || decision == "allow_session" || decision == "deny" else { return false }
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyAttentionIds.insert(id)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyAttentionIds.remove(id)
            }
        }
        if decision == "deny" {
            PitchforkHaptics.warning()
        } else {
            PitchforkHaptics.success()
        }

        let toast: String = {
            switch decision {
            case "allow_session": return "Allowed for session"
            case "deny": return "Denied"
            default: return "Approved"
            }
        }()

        if settings.demoMode {
            let status: AttentionStatus = decision == "deny" ? .denied : .approved
            let resolved = item.withResolved(
                status: status,
                resolution: AttentionResolution(decision: decision, reason: reason, actor: "human", method: "approve")
            )
            removeOrResolveAttentionLocally(resolved, counts: nil)
            showToast(toast)
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        do {
            let res = try await client.approveAttention(id: id, decision: decision, reason: reason)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            removeOrResolveAttentionLocally(res.item, counts: res.counts)
            showToast(toast)
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Approval failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func ackAttention(id: String) async -> Bool {
        guard let item = attentionItems.first(where: { $0.id == id && $0.isOpen }) else { return false }
        guard item.allowsAck else { return false }
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyAttentionIds.insert(id)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyAttentionIds.remove(id)
            }
        }
        PitchforkHaptics.light()

        if settings.demoMode {
            let resolved = item.withResolved(
                status: .acknowledged,
                resolution: AttentionResolution(actor: "human", method: "ack")
            )
            removeOrResolveAttentionLocally(resolved, counts: nil)
            showToast("Acknowledged")
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        do {
            let res = try await client.ackAttention(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            removeOrResolveAttentionLocally(res.item, counts: res.counts)
            showToast("Acknowledged")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Ack failed: \(error.localizedDescription)")
            return false
        }
    }

    /// Cancels/dismisses an open `secret` or `decision` prompt via `/api/v1/attention/:id/cancel`.
    /// Keeps `approval` gates fail-closed and never discards live or waiting threads.
    @discardableResult
    public func cancelAttention(id: String, reason: String? = nil) async -> Bool {
        guard let item = attentionItems.first(where: { $0.id == id && $0.isOpen }),
              item.allowsCancel else { return false }
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyAttentionIds.insert(id)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyAttentionIds.remove(id)
            }
        }
        PitchforkHaptics.light()

        let toast = item.kind == .secret ? "Cancelled" : "Dismissed"
        if settings.demoMode {
            let resolved = item.withResolved(
                status: .cancelled,
                resolution: AttentionResolution(reason: reason, actor: "human", method: "cancel")
            )
            removeOrResolveAttentionLocally(resolved, counts: nil)
            showToast(toast)
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        do {
            let res = try await client.cancelAttention(id: id, reason: reason)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            removeOrResolveAttentionLocally(res.item, counts: res.counts)
            showToast(toast)
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("\(item.kind == .secret ? "Cancel" : "Dismiss") failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func triggerAttentionAction(id: String) async -> Bool {
        await performAttentionAction(id: id).ok
    }

    /// Executes an attention action and applies any client-side follow-up (`open_url` / `custom_draft`).
    @discardableResult
    public func performAttentionAction(id: String) async -> (ok: Bool, effect: AttentionActionEffect) {
        guard let item = attentionItems.first(where: { $0.id == id && $0.isOpen }),
              let action = item.action else { return (false, .none) }
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyAttentionIds.insert(id)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyAttentionIds.remove(id)
            }
        }
        PitchforkHaptics.medium()

        let effect = action.clientEffect
        func applyClientEffect() {
            if case .draftText(let draft) = effect {
                mainDraftInjection = DraftInjection(text: draft)
            }
        }

        if settings.demoMode {
            let resolved = item.withResolved(
                status: .acknowledged,
                resolution: AttentionResolution(text: "\(action.label) done", actor: "human", method: "action:\(action.kind.rawValue)")
            )
            removeOrResolveAttentionLocally(resolved, counts: nil)
            applyClientEffect()
            showToast("\(action.label) completed")
            return (true, effect)
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return (false, .none)
        }
        do {
            let res = try await client.triggerAttentionAction(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return (false, .none) }
            removeOrResolveAttentionLocally(res.item, counts: res.counts)
            applyClientEffect()
            showToast(res.summary ?? "\(action.label) completed")
            return (true, effect)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return (false, .none) }
            showToast("Action failed: \(error.localizedDescription)")
            return (false, .none)
        }
    }

    /// Submits a masked secret strictly bound to `id`. Never logs, caches, or persists `value`.
    @discardableResult
    public func fulfillAttentionSecret(id: String, value: String) async -> Bool {
        guard let item = attentionItems.first(where: { $0.id == id && $0.isOpen && $0.kind == .secret }),
              !value.isEmpty else { return false }
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyAttentionIds.insert(id)
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyAttentionIds.remove(id)
            }
        }
        PitchforkHaptics.success()

        let keyName = item.secretMeta?.name ?? "secret"
        if settings.demoMode {
            let resolved = item.withResolved(
                status: .fulfilled,
                resolution: AttentionResolution(actor: "human", method: "secret_saved")
            )
            removeOrResolveAttentionLocally(resolved, counts: nil)
            showToast("Saved \(keyName)")
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        do {
            let res = try await client.fulfillAttentionSecret(id: id, value: value)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            removeOrResolveAttentionLocally(res.item, counts: res.counts)
            showToast("Saved \(keyName)")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Secret save failed: \(error.localizedDescription)")
            return false
        }
    }

    // MARK: - Legacy Status Dismiss & Approvals

    /// Optimistically dismisses any `Needs you` card (question, approval, proposal, bundle, worker, task, or alert).
    @discardableResult
    public func dismissNeedsYouItem(_ item: StatusBoardItem, canonicalInboxId: String? = nil) async -> Bool {
        PitchforkHaptics.light()
        let originalIndex = statusBoard.needsYou.firstIndex(where: { $0.id == item.id })
        hiddenStatusItemIds.insert(item.id)
        statusBoard.needsYou.removeAll { $0.id == item.id }

        let resolvedInboxId = canonicalInboxId ?? resolveCanonicalInboxId(for: item)
        if let resolvedInboxId {
            canonicalInbox.removeAll { $0.id == resolvedInboxId }
        }
        guard let client else {
            if let pid = item.proposalId {
                proposals.removeAll { $0.id == pid }
            }
            if let aid = item.approvalId {
                approvals.removeAll { $0.id == aid }
            }
            showToast("Dismissed")
            return true
        }
        if settings.demoMode {
            if let pid = item.proposalId {
                proposals.removeAll { $0.id == pid }
            }
            if let aid = item.approvalId {
                approvals.removeAll { $0.id == aid }
            }
            showToast("Dismissed")
            return true
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.dismissStatusItem(
                itemId: item.id,
                inboxId: resolvedInboxId,
                approvalId: item.approvalId,
                proposalId: item.proposalId,
                threadId: item.threadId,
                taskId: item.taskId
            )
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await refreshStatusBoard()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Dismissed")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            hiddenStatusItemIds.remove(item.id)
            if !statusBoard.needsYou.contains(where: { $0.id == item.id }) {
                if let idx = originalIndex, idx <= statusBoard.needsYou.count {
                    statusBoard.needsYou.insert(item, at: idx)
                } else {
                    statusBoard.needsYou.append(item)
                }
            }
            showToast("Dismiss failed: \(error.localizedDescription)")
            return false
        }
    }

    public func resolveApproval(_ approval: ApprovalItem, decision: String) async {
        PitchforkHaptics.success()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyStatusItemIds.insert("approval:\(approval.id)")
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyStatusItemIds.remove("approval:\(approval.id)")
            }
        }
        if settings.demoMode {
            approvals.removeAll { $0.id == approval.id }
            statusBoard.needsYou.removeAll { $0.approvalId == approval.id }
            showToast("Resolved: \(decision)")
            return
        }
        guard let client else { return }
        do {
            try await client.resolveApproval(id: approval.id, decision: decision)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            await refreshSnapshot()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Resolved")
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Approval failed: \(error.localizedDescription)")
        }
    }

    public func answerApproval(_ approval: ApprovalItem, answer: String) async {
        PitchforkHaptics.success()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyStatusItemIds.insert("approval:\(approval.id)")
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyStatusItemIds.remove("approval:\(approval.id)")
            }
        }
        if settings.demoMode {
            approvals.removeAll { $0.id == approval.id }
            statusBoard.needsYou.removeAll { $0.approvalId == approval.id }
            showToast("Answered")
            return
        }
        guard let client else { return }
        do {
            try await client.answerQuestion(id: approval.id, answers: [answer])
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            await refreshSnapshot()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Sent reply")
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Reply failed: \(error.localizedDescription)")
        }
    }

    public func dismissApproval(_ approval: ApprovalItem) async {
        PitchforkHaptics.light()
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        busyStatusItemIds.insert("approval:\(approval.id)")
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: expectedClient) {
                busyStatusItemIds.remove("approval:\(approval.id)")
            }
        }
        if settings.demoMode {
            approvals.removeAll { $0.id == approval.id }
            statusBoard.needsYou.removeAll { $0.approvalId == approval.id }
            showToast("Dismissed")
            return
        }
        guard let client else { return }
        do {
            try await client.answerQuestion(id: approval.id, answers: ["Dismissed"], freeText: "Dismissed")
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            approvals.removeAll { $0.id == approval.id }
            statusBoard.needsYou.removeAll { $0.approvalId == approval.id }
            await refreshSnapshot()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Dismissed")
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Dismiss failed: \(error.localizedDescription)")
        }
    }

    public func wikiEntry(for path: String) -> WikiTreeEntry {
        let normalized = path.hasPrefix("/") ? path : "/\(path)"
        return wikiEntries.first(where: { $0.path == normalized })
            ?? WikiDisplayHelpers.fallbackEntry(for: normalized)
    }

    func removeLinkedCullApprovals(batchId: String) {
        let matchedIds = Set(approvals.filter { $0.rawCullBatchId == batchId }.map(\.id))
        guard !matchedIds.isEmpty else { return }
        approvals.removeAll { matchedIds.contains($0.id) }
        statusBoard.needsYou.removeAll { item in
            guard let aid = item.approvalId else { return false }
            return matchedIds.contains(aid)
        }
    }

    public func cachedThreadDetail(id: String) -> ThreadDetailResponse? {
        threadPeekCache[id]
    }

    public func loadThreadDetail(id: String) async -> ThreadDetailResponse? {
        if settings.demoMode {
            guard let th = threadsById[id] else { return nil }
            let detail = DemoFixtures.threadDetail(for: th)
            threadPeekCache.setValue(detail, forKey: id)
            return detail
        }
        guard let client else { return threadPeekCache.value(forKey: id) }
        let expectedGeneration = connectionGeneration
        do {
            let detail = try await client.threadDetail(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            threadPeekCache.setValue(detail, forKey: id)
            return detail
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            storeLogger.warning("loadThreadDetail(\(id, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
            return threadPeekCache.value(forKey: id)
        }
    }

    /// Lazily fetches compact worker events (`detail=tools`) for an expanded inline peek.
    /// Terminal threads (`landed`/`discarded`) reuse the cached response without refetching.
    public func loadThreadEvents(threadId: String, forceRefresh: Bool = false) async -> ThreadDetailResponse? {
        if !forceRefresh, let cached = threadPeekCache.value(forKey: threadId) {
            let liveStatus = threadsById[threadId]?.typedStatus
            if liveStatus == .landed || liveStatus == .discarded {
                return cached
            }
        }
        if settings.demoMode {
            guard let th = threadsById[threadId] else { return nil }
            let detail = DemoFixtures.threadDetail(for: th)
            threadPeekCache.setValue(detail, forKey: threadId)
            return detail
        }
        guard let client else { return threadPeekCache.value(forKey: threadId) }
        let expectedGeneration = connectionGeneration
        do {
            let detail = try await client.threadPeek(id: threadId)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            threadPeekCache.setValue(detail, forKey: threadId)
            return detail
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            storeLogger.warning("loadThreadEvents(\(threadId, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
            return threadPeekCache.value(forKey: threadId)
        }
    }

    /// Appends a streamed `thread_event` only for threads already fetched into `threadPeekCache`.
    public func appendLiveThreadEvent(threadId: String, event: ThreadEvent) {
        guard let existing = threadPeekCache[threadId] else { return }
        guard !existing.events.contains(where: { $0.id == event.id }) else { return }
        var updatedEvents = existing.events
        updatedEvents.append(event)
        updatedEvents.sort { $0.seq < $1.seq }
        threadPeekCache[threadId] = ThreadDetailResponse(
            threadId: existing.threadId,
            thread: existing.thread,
            events: updatedEvents,
            totalEvents: max(existing.totalEvents ?? 0, updatedEvents.count),
            finalMessage: existing.finalMessage,
            worktree: existing.worktree,
            subtree: existing.subtree,
            segments: existing.segments
        )
    }

    public func steerThread(id: String, message: String) async {
        if settings.demoMode {
            showToast("Steered worker (Demo)")
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            try await client.steerThread(id: id, message: message)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Sent to thread")
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Steer failed: \(error.localizedDescription)")
        }
    }

    public func stopThread(id: String) async {
        PitchforkHaptics.light()
        if settings.demoMode {
            if let th = threadsById[id] {
                threadsById[id] = ThreadSummary(
                    id: th.id,
                    parentId: th.parentId,
                    rootAncestorId: th.rootAncestorId,
                    depth: th.depth,
                    forkRef: th.forkRef,
                    title: th.title,
                    goal: th.goal,
                    role: th.role,
                    status: "interrupted",
                    interactive: th.interactive,
                    origin: th.origin,
                    cwd: th.cwd,
                    host: th.host,
                    wikiCommit: th.wikiCommit,
                    wikiPaths: th.wikiPaths,
                    landSummary: th.landSummary,
                    createdAt: th.createdAt,
                    updatedAt: PitchforkTime.isoString(),
                    sealedAt: th.sealedAt
                )
            }
            showToast("Stopped worker (Demo)")
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            try await client.interrupt(ownerId: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Stopped worker")
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Stop failed: \(error.localizedDescription)")
        }
    }

    public func landThread(id: String, summary: String, merge: MergeMode) async {
        PitchforkHaptics.success()
        if settings.demoMode {
            if let th = threadsById[id] {
                threadsById[id] = ThreadSummary(
                    id: th.id,
                    parentId: th.parentId,
                    rootAncestorId: th.rootAncestorId,
                    depth: th.depth,
                    forkRef: th.forkRef,
                    title: th.title,
                    goal: th.goal,
                    role: th.role,
                    status: "landed",
                    interactive: th.interactive,
                    origin: th.origin,
                    cwd: th.cwd,
                    host: th.host,
                    wikiCommit: th.wikiCommit,
                    wikiPaths: th.wikiPaths,
                    landSummary: summary,
                    createdAt: th.createdAt,
                    updatedAt: PitchforkTime.isoString(),
                    sealedAt: PitchforkTime.isoString()
                )
            }
            statusBoard.needsYou.removeAll { $0.threadId == id }
            showToast("Landed (\(merge.label))")
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            try await client.landThread(id: id, summary: summary, merge: merge)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Landed (\(merge.label))")
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Land failed: \(error.localizedDescription)")
        }
    }

    public func discardThread(id: String, reason: String) async {
        PitchforkHaptics.warning()
        if settings.demoMode {
            threadsById[id] = nil
            statusBoard.needsYou.removeAll { $0.threadId == id }
            if selectedThreadId == id {
                selectedThreadId = nil
                if workbenchTab == .thread { workbenchTab = .projects }
            }
            showToast("Discarded")
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            try await client.discardThread(id: id, reason: reason)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            if selectedThreadId == id {
                selectedThreadId = nil
                if workbenchTab == .thread { workbenchTab = .projects }
            }
            showToast("Discarded")
            await refreshSnapshot()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Discard failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Topics Hub & Asset Linking


    // MARK: - Push Notifications

    public var isPushAuthorized: Bool {
        Self.isAuthorizedPushStatus(pushAuthorizationStatus)
    }

    public nonisolated static func isAuthorizedPushStatus(_ status: UNAuthorizationStatus) -> Bool {
        switch status {
        case .authorized, .provisional, .ephemeral:
            return true
        case .notDetermined, .denied:
            return false
        @unknown default:
            return false
        }
    }

    private func isCurrentPushContext(
        generation: UInt64,
        client: FkdClient?,
        serverId: String?,
        demoMode: Bool
    ) -> Bool {
        isCurrentConnection(generation: generation, client: client)
            && settings.activeServerId == serverId
            && settings.demoMode == demoMode
    }

    private func fetchPushAuthorizationStatus() async -> UNAuthorizationStatus {
        #if DEBUG
        if let pushAuthorizationStatusProvider {
            return await pushAuthorizationStatusProvider()
        }
        #endif
        return await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }

    private func requestSystemPushPermission() async -> Bool {
        #if DEBUG
        if let pushPermissionRequester {
            return await pushPermissionRequester()
        }
        #endif
        return (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])) ?? false
    }

    private func triggerRemoteNotificationRegistration() {
        #if DEBUG
        if let remoteNotificationsRegistrar {
            remoteNotificationsRegistrar()
            return
        }
        #endif
        #if canImport(UIKit)
        UIApplication.shared.registerForRemoteNotifications()
        #endif
    }

    public func refreshPushAuthorizationStatus() async {
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        let expectedServerId = settings.activeServerId
        let expectedDemoMode = settings.demoMode
        let status = await fetchPushAuthorizationStatus()
        guard isCurrentPushContext(
            generation: expectedGeneration,
            client: expectedClient,
            serverId: expectedServerId,
            demoMode: expectedDemoMode
        ) else { return }
        pushAuthorizationStatus = status
    }

    /// Checks notification authorization without prompting and registers/re-syncs the APNs token when authorized.
    public func syncPushRegistrationIfAuthorized(force: Bool = false) async {
        guard !settings.demoMode, let expectedClient = client else { return }
        let expectedGeneration = connectionGeneration
        let expectedServerId = settings.activeServerId
        let status = await fetchPushAuthorizationStatus()
        guard isCurrentPushContext(
            generation: expectedGeneration,
            client: expectedClient,
            serverId: expectedServerId,
            demoMode: false
        ) else { return }
        pushAuthorizationStatus = status
        guard Self.isAuthorizedPushStatus(status) else { return }
        settings.pushEnabled = true
        if force || !hasRequestedAPNsThisSession {
            hasRequestedAPNsThisSession = true
            triggerRemoteNotificationRegistration()
        }
        if !settings.apnsDeviceToken.isEmpty {
            await registerAPNsToken(settings.apnsDeviceToken, force: force)
        }
    }

    public func requestPushPermissionAndRegister() async {
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        let expectedServerId = settings.activeServerId
        let expectedDemoMode = settings.demoMode
        let current = await fetchPushAuthorizationStatus()
        guard isCurrentPushContext(
            generation: expectedGeneration,
            client: expectedClient,
            serverId: expectedServerId,
            demoMode: expectedDemoMode
        ) else { return }
        pushAuthorizationStatus = current
        if current == .denied {
            showToast("Enable notifications in iOS Settings")
            return
        }
        let granted: Bool
        if Self.isAuthorizedPushStatus(current) {
            granted = true
        } else {
            granted = await requestSystemPushPermission()
            guard isCurrentPushContext(
                generation: expectedGeneration,
                client: expectedClient,
                serverId: expectedServerId,
                demoMode: expectedDemoMode
            ) else { return }
        }
        let updated = await fetchPushAuthorizationStatus()
        guard isCurrentPushContext(
            generation: expectedGeneration,
            client: expectedClient,
            serverId: expectedServerId,
            demoMode: expectedDemoMode
        ) else { return }
        pushAuthorizationStatus = updated
        if granted || Self.isAuthorizedPushStatus(updated) {
            settings.pushEnabled = true
            hasRequestedAPNsThisSession = true
            triggerRemoteNotificationRegistration()
            if !settings.apnsDeviceToken.isEmpty {
                await registerAPNsToken(settings.apnsDeviceToken, force: true)
                guard isCurrentPushContext(
                    generation: expectedGeneration,
                    client: expectedClient,
                    serverId: expectedServerId,
                    demoMode: expectedDemoMode
                ) else { return }
            }
            showToast("APNs registration requested")
        } else {
            settings.pushEnabled = false
            showToast("Permission denied")
        }
    }

    public func reregisterPushDevice() async {
        let expectedGeneration = connectionGeneration
        let expectedClient = client
        let expectedServerId = settings.activeServerId
        let expectedDemoMode = settings.demoMode
        await refreshPushAuthorizationStatus()
        guard isCurrentPushContext(
            generation: expectedGeneration,
            client: expectedClient,
            serverId: expectedServerId,
            demoMode: expectedDemoMode
        ) else { return }
        guard isPushAuthorized else {
            await requestPushPermissionAndRegister()
            return
        }
        settings.pushEnabled = true
        hasRequestedAPNsThisSession = true
        triggerRemoteNotificationRegistration()
        if !settings.apnsDeviceToken.isEmpty {
            await registerAPNsToken(settings.apnsDeviceToken, force: true)
            guard isCurrentPushContext(
                generation: expectedGeneration,
                client: expectedClient,
                serverId: expectedServerId,
                demoMode: expectedDemoMode
            ) else { return }
            if pushRouteMissing {
                showToast("Daemon needs push route update")
            } else if let note = pushRegistrationNote {
                showToast(note)
            }
        } else {
            showToast("APNs registration requested")
        }
    }

    public func sendTestPush() async {
        guard !settings.demoMode else {
            showToast("Test push unavailable in Demo mode")
            return
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return
        }
        let expectedGeneration = connectionGeneration
        let token = settings.apnsDeviceToken.isEmpty ? nil : settings.apnsDeviceToken
        isSendingTestPush = true
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: client) {
                isSendingTestPush = false
            }
        }
        do {
            let result = try await client.sendTestPush(deviceToken: token)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast(result.message)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Test push failed: \(error.localizedDescription)")
        }
    }

    public func registerAPNsToken(_ token: String, force: Bool = false) async {
        settings.apnsDeviceToken = token
        guard !token.isEmpty else { return }
        guard !settings.demoMode, let client else {
            pushRouteMissing = false
            pushAPNsConfigured = nil
            pushRegistrationNote = "Saved token locally. Run `fk notify apns-add` on your daemon host."
            return
        }
        let syncKey = "\(client.config.baseURL)|\(token)"
        let expectedGeneration = connectionGeneration
        if inFlightAPNsKey == syncKey { return }
        if !force && syncedAPNsKey == syncKey { return }
        isRegisteringPush = true
        inFlightAPNsKey = syncKey
        defer {
            if isCurrentConnection(generation: expectedGeneration, client: client) {
                isRegisteringPush = false
                if inFlightAPNsKey == syncKey { inFlightAPNsKey = nil }
            }
        }
        let bundleId = Bundle.main.bundleIdentifier ?? "com.example.pitchfork"
        #if canImport(UIKit)
        let deviceName = UIDevice.current.name
        #else
        let deviceName = ""
        #endif
        do {
            let result = try await client.registerPushDevice(
                token: token,
                bundleId: bundleId,
                sandbox: PushDeviceRegistrationPayload.defaultIsSandbox,
                name: deviceName
            )
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            switch result {
            case .registered(let apnsConfigured, _):
                pushRouteMissing = false
                pushAPNsConfigured = apnsConfigured
                syncedAPNsKey = syncKey
            case .rejected:
                pushRouteMissing = false
                pushAPNsConfigured = false
            case .missingRoute:
                pushRouteMissing = true
                pushAPNsConfigured = false
            }
            pushRegistrationNote = result.statusMessage(hostLabel: client.hostLabel)
        } catch {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            pushRouteMissing = false
            pushRegistrationNote = "APNs enrollment note: \(error.localizedDescription)"
        }
    }

    // MARK: - Context Awareness & Navigation Helpers

    public func reportViewport(kind: String, title: String, artifactId: String? = nil, path: String? = nil) {
        guard !settings.demoMode else { return }
        stream.sendWorkbenchContext(kind: kind, title: title, artifactId: artifactId, path: path)
    }

    public func openThreadInWorkbench(_ id: String) {
        selectedThreadId = id
        workbenchTab = .thread
        workbenchOpen = true
        if let seq = threadsById[id]?.forkSeq, seq > 0 {
            jumpToLedgerSeq = seq
        }
    }

    public func closeThreadInWorkbench() {
        selectedThreadId = nil
        if workbenchTab == .thread {
            workbenchTab = .projects
        }
    }

    public func jumpToMain(seq: Int) {
        selectedThreadId = nil
        if workbenchTab == .thread {
            workbenchTab = .projects
        }
        activeTopicId = nil
        selectedTab = .main
        mainViewMode = .chat
        jumpToLedgerSeq = seq
    }

    public func tellMain(aboutWorkerTitle title: String) {
        let draft = ThreadInspectorControlsState.tellMainDraft(for: title)
        selectedThreadId = nil
        if workbenchTab == .thread {
            workbenchTab = .projects
        }
        activeTopicId = nil
        selectedTab = .main
        mainViewMode = .chat
        mainDraftInjection = DraftInjection(text: draft, preserveTrailingSpace: true)
    }

    public func showToast(_ message: String) {
        toastMessage = message
        toastTask?.cancel()
        toastTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(2.4))
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }
}
