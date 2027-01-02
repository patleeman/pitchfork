import Foundation
import os

private let libraryLogger = Logger(subsystem: "pitchfork.mobile", category: "library")

extension FkdClient {
    public func listTopicsWithMeta(includeClosed: Bool = true) async throws -> (topics: [Topic], monologueEnabled: Bool?) {
        struct Wrap: Decodable, Sendable {
            let topics: [Topic]
            let monologueEnabled: Bool?
        }
        let flag = includeClosed ? "1" : "0"
        let res: Wrap = try await get("/api/v1/topics?include_closed=\(flag)")
        return (res.topics, res.monologueEnabled)
    }

    public func listTopics(includeClosed: Bool = true) async throws -> [Topic] {
        try await listTopicsWithMeta(includeClosed: includeClosed).topics
    }
}

extension PitchforkStore {
    // MARK: - Topics Sync & Closed Topic Preservation

    public static func isClosedTopicStatus(_ status: String) -> Bool {
        switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "done", "dropped", "parked":
            return true
        default:
            return false
        }
    }

    /// Merges open topics from `/api/v1/status-board` with previously loaded closed topics
    /// so closed (`done`/`parked`/`dropped`) topic pills remain resolved between full refreshes.
    public static func mergeTopicsPreservingClosed(incoming: [Topic], existing: [Topic]) -> [Topic] {
        let incomingIds = Set(incoming.map(\.id))
        let preservedClosed = existing.filter { !incomingIds.contains($0.id) && isClosedTopicStatus($0.status) }
        return incoming + preservedClosed
    }

    public func loadAllTopics() async {
        guard !settings.demoMode, let client else { return }
        let expectedGeneration = connectionGeneration
        let monoSeq = claimMonologueStatusSeq()
        do {
            let fetched = try await client.listTopicsWithMeta(includeClosed: true)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            topics = fetched.topics
            applyMonologueEnabledIfLatest(seq: monoSeq, enabled: fetched.monologueEnabled, generation: expectedGeneration, client: client)
        } catch let err as FkdAPIError where err.isMissingRoute {
            // Older daemons may not expose /api/v1/topics yet.
        } catch {
            libraryLogger.warning("loadAllTopics failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func refreshSnapshotSidecars(client: FkdClient) async {
        let expectedGeneration = connectionGeneration
        let startAttentionEpoch = attentionMutationEpoch
        let monoSeq = claimMonologueStatusSeq()
        async let provTask = try? client.providers()
        async let extTask = try? client.extensions()
        async let attentionTask = try? client.listAttention(status: "open")
        async let topicsTask = try? client.listTopicsWithMeta(includeClosed: true)
        async let skillsTask = try? client.skills()
        async let cullTask = try? client.wikiCullBatches()
        let needLibrarySeed = pages.isEmpty && designs.isEmpty
        async let librarySeedTask: (pages: [PageSummary], designs: [DesignSummary])? = needLibrarySeed ? (try? client.library()) : nil
        guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
        if let provs = await provTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            self.providers = provs
        }
        if let exts = await extTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            self.extensionsList = exts
        }
        if let attentionRes = await attentionTask {
            applyFetchedAttention(attentionRes, startEpoch: startAttentionEpoch, generation: expectedGeneration, client: client)
        }
        if let allTopics = await topicsTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            self.topics = allTopics.topics
            applyMonologueEnabledIfLatest(seq: monoSeq, enabled: allTopics.monologueEnabled, generation: expectedGeneration, client: client)
        }
        if let skills = await skillsTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            self.installedSkills = skills
        }
        if let batches = await cullTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            self.wikiCullBatches = batches
        }
        if let seeded = await librarySeedTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            if self.pages.isEmpty { self.pages = seeded.pages }
            if self.designs.isEmpty { self.designs = seeded.designs }
        }
    }

    func performStatusBoardRefresh(client: FkdClient) async {
        let expectedGeneration = connectionGeneration
        let startAttentionEpoch = attentionMutationEpoch
        async let boardTask = try? client.statusBoard()
        async let attentionTask = try? client.listAttention(status: "open")
        async let propTask = try? client.wikiProposals(status: "pending")
        async let topicsTask = try? client.listTopics(includeClosed: true)
        let fetchedBoard = await boardTask
        let fetchedAllTopics = await topicsTask
        guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
        if let board = fetchedBoard {
            statusBoard = board
            if let fetchedAllTopics {
                topics = fetchedAllTopics
            } else {
                topics = Self.mergeTopicsPreservingClosed(incoming: board.topics, existing: topics)
            }
            let activeIds = Set(board.needsYou.map(\.id))
            hiddenStatusItemIds = hiddenStatusItemIds.intersection(activeIds)
        } else if let fetchedAllTopics {
            topics = fetchedAllTopics
        }
        if let attentionRes = await attentionTask {
            applyFetchedAttention(attentionRes, startEpoch: startAttentionEpoch, generation: expectedGeneration, client: client)
        }
        if let pendingProps = await propTask {
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            proposals = pendingProps
        }
    }

    // MARK: - Topics Hub & Asset Links

    public func topic(forPageId pageId: String) -> Topic? {
        let pageThreadId = pages.first(where: { $0.id == pageId })?.threadId
        if let match = TopicScopeFilter.topic(forPageId: pageId, pageThreadId: pageThreadId, in: topics) {
            return match
        }
        return topicHubCache.values.first(where: { $0.pages.contains(where: { $0.id == pageId }) })?.topic
    }

    public func topic(forDesignId designId: String) -> Topic? {
        if let match = TopicScopeFilter.topic(forDesignId: designId, in: topics) {
            return match
        }
        return topicHubCache.values.first(where: { $0.designs.contains(where: { $0.id == designId }) })?.topic
    }

    public func topicCounts(for topic: Topic) -> (pages: Int, designs: Int, workers: Int, messages: Int) {
        let cached = topicHubCache[topic.id]
        let pageCount = max(topic.pageIds.count, cached?.pages.count ?? 0)
        let designCount = max(topic.designIds.count, cached?.designs.count ?? 0)
        let cachedReviewerIds = Set((cached?.threads ?? []).compactMap { thr -> String? in
            ReviewerProvenance.isReviewerThread(thr) ? thr.id : nil
        })
        let excludedIds = reviewerThreadIds.union(cachedReviewerIds)
        let topicWorkerIds = Set(topic.threadIds.filter { id in
            !excludedIds.contains(id) && !ReviewerProvenance.isReviewerThread(threadsById[id])
        })
        let cachedWorkerIds = Set((cached?.threads ?? []).compactMap { thr -> String? in
            guard !excludedIds.contains(thr.id), !ReviewerProvenance.isReviewerThread(thr) else { return nil }
            return thr.id
        })
        let workerCount = max(topicWorkerIds.count, cachedWorkerIds.count)
        let taggedMsgCount = ledgerTags.values.filter { $0.undone != true && $0.topicId == topic.id }.count
        let messageCount = max(topic.messageCount ?? 0, max(cached?.messages.count ?? 0, taggedMsgCount))
        return (pageCount, designCount, workerCount, messageCount)
    }

    public func synthesizeTopicHub(id: String) -> TopicHubResponse? {
        guard let topic = topics.first(where: { $0.id == id }) ?? topicHubCache[id]?.topic else {
            return nil
        }
        return TopicHubResponse.synthesize(
            topic: topic,
            pages: pages,
            designs: designs,
            threads: sortedThreads,
            entries: entries,
            ledgerTags: ledgerTags
        )
    }

    public func loadTopicHub(id: String) async -> TopicHubResponse? {
        if settings.demoMode || client == nil {
            if let local = synthesizeTopicHub(id: id) {
                topicHubCache.setValue(local, forKey: id)
                return local
            }
            return topicHubCache.value(forKey: id)
        }
        guard let client else { return topicHubCache.value(forKey: id) }
        let expectedGeneration = connectionGeneration
        do {
            let hub = try await client.topicHub(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            topicHubCache.setValue(hub, forKey: id)
            replaceTopicLocally(hub.topic)
            return hub
        } catch let err as FkdAPIError where err.isMissingRoute {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            if let local = synthesizeTopicHub(id: id) {
                topicHubCache.setValue(local, forKey: id)
                return local
            }
            return topicHubCache.value(forKey: id)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            libraryLogger.warning("loadTopicHub(\(id, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
            if let cached = topicHubCache.value(forKey: id) {
                return cached
            }
            if let local = synthesizeTopicHub(id: id) {
                topicHubCache.setValue(local, forKey: id)
                return local
            }
            return nil
        }
    }

    @discardableResult
    public func attachAssetToTopic(
        topicId: String,
        kind: TopicAssetKind,
        assetId: String,
        action: TopicAssetAction = .attach
    ) async -> Topic? {
        func applyLocalFallback() -> Topic? {
            guard let existing = topics.first(where: { $0.id == topicId }) else { return nil }
            let updated = existing.updatingAsset(kind: kind, assetId: assetId, action: action)
            replaceTopicLocally(updated)
            if let local = synthesizeTopicHub(id: topicId) {
                topicHubCache.setValue(local, forKey: topicId)
            }
            showToast(action == .attach ? "Linked to #\(updated.title)" : "Removed from #\(updated.title)")
            return updated
        }

        if settings.demoMode || client == nil {
            return applyLocalFallback()
        }
        guard let client else { return nil }
        let expectedGeneration = connectionGeneration
        do {
            let updated = try await client.updateTopicAsset(
                topicId: topicId,
                kind: kind,
                assetId: assetId,
                action: action
            )
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            replaceTopicLocally(updated)
            topicHubCache.removeValue(forKey: topicId)
            showToast(action == .attach ? "Linked to #\(updated.title)" : "Removed from #\(updated.title)")
            return updated
        } catch let err as FkdAPIError where err.isMissingRoute {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            return applyLocalFallback()
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            showToast("Couldn't update topic: \(error.localizedDescription)")
            return nil
        }
    }

    func replaceTopicLocally(_ updated: Topic) {
        if let idx = topics.firstIndex(where: { $0.id == updated.id }) {
            topics[idx] = updated
        } else {
            topics.append(updated)
        }
    }

    // MARK: - Curated Projects, Quiet Updates, Skills, Wiki Telemetry/Cull & Async Reviews

    @discardableResult
    public func createProject(
        title: String,
        summary: String? = nil,
        standingBar: String? = nil,
        status: String = "active",
        priority: Int = 0,
        checkIntervalMinutes: Int? = nil,
        ownershipMode: TopicOwnershipMode = .pairing
    ) async -> Bool {
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        if settings.demoMode || client == nil {
            let created = Topic(
                id: "top_demo_\(Int.random(in: 1000...9999))",
                title: clean,
                status: status,
                priority: priority,
                summary: summary ?? "",
                unreadQuietCount: 0,
                updatedAt: PitchforkTime.isoString(),
                lastTouchedAt: PitchforkTime.isoString(),
                ownershipMode: ownershipMode.rawValue,
                delegationState: ownershipMode == .delegated ? TopicDelegationState.healthy.rawValue : TopicDelegationState.moving.rawValue,
                standingBar: standingBar,
                checkIntervalMinutes: checkIntervalMinutes ?? (ownershipMode == .delegated ? 360 : nil)
            )
            topics.insert(created, at: 0)
            showToast("Created project \(clean)")
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            let created = try await client.createTopic(
                title: clean,
                summary: summary,
                standingBar: standingBar,
                status: status,
                priority: priority,
                checkIntervalMinutes: checkIntervalMinutes,
                ownershipMode: ownershipMode
            )
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            replaceTopicLocally(created)
            showToast("Created project \(clean)")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Couldn't create project: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func patchProject(
        topicId: String,
        title: String? = nil,
        status: String? = nil,
        priority: Int? = nil,
        ownershipMode: TopicOwnershipMode? = nil,
        standingBar: String?? = nil,
        checkIntervalMinutes: Int?? = nil,
        summary: String? = nil
    ) async -> Bool {
        guard let existing = topics.first(where: { $0.id == topicId }) else { return false }
        let previous = existing
        let optimistic = existing.withPatch(
            status: status,
            priority: priority,
            ownershipMode: ownershipMode,
            standingBar: standingBar,
            checkIntervalMinutes: checkIntervalMinutes
        )
        replaceTopicLocally(optimistic)
        PitchforkHaptics.selection()

        if settings.demoMode || client == nil {
            if let ownershipMode { showToast("Mode: \(ownershipMode.label)") }
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            let confirmed = try await client.patchTopic(
                id: topicId,
                title: title,
                status: status,
                priority: priority,
                ownershipMode: ownershipMode,
                standingBar: standingBar,
                checkIntervalMinutes: checkIntervalMinutes,
                summary: summary
            )
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if let confirmed {
                replaceTopicLocally(confirmed)
            }
            if let ownershipMode { showToast("Mode: \(ownershipMode.label)") }
            return true
        } catch let err as FkdAPIError where err.isMissingRoute {
            return isCurrentConnection(generation: expectedGeneration, client: client)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            replaceTopicLocally(previous)
            showToast("Project update failed: \(error.localizedDescription)")
            return false
        }
    }

    /// Marks a Project's quiet updates read optimistically, rolling back and notifying on ANY error.
    @discardableResult
    public func markProjectQuietRead(topicId: String) async -> Bool {
        guard let existing = topics.first(where: { $0.id == topicId }) else { return false }
        let prevCount = existing.unreadQuietCount ?? 0
        guard prevCount > 0 else { return true }

        replaceTopicLocally(existing.withUnreadQuietCount(0))
        if settings.demoMode || client == nil {
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            let confirmed = try await client.markTopicQuietRead(topicId: topicId)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if let confirmed {
                replaceTopicLocally(confirmed.withUnreadQuietCount(0))
            }
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            replaceTopicLocally(existing.withUnreadQuietCount(prevCount))
            showToast("Could not mark quiet updates read: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func mergeProject(sourceId: String, targetId: String) async -> Bool {
        guard sourceId != targetId else { return false }
        if settings.demoMode || client == nil {
            if let src = topics.first(where: { $0.id == sourceId }) {
                replaceTopicLocally(src.withPatch(status: "dropped"))
            }
            if activeTopicId == sourceId { activeTopicId = targetId }
            showToast("Merged project")
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            try await client.mergeTopics(sourceId: sourceId, targetId: targetId)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadAllTopics()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if activeTopicId == sourceId { activeTopicId = targetId }
            showToast("Merged project")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Merge failed: \(error.localizedDescription)")
            return false
        }
    }

    public func loadSkills() async {
        if settings.demoMode {
            installedSkills = DemoFixtures.installedSkills
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let fetched = try await client.skills()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            installedSkills = fetched
        } catch {
            libraryLogger.warning("loadSkills failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func loadLibrary() async {
        if settings.demoMode { return }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let result = try await client.library()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            pages = result.pages
            designs = result.designs
        } catch {
            libraryLogger.warning("loadLibrary failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func createDesign(title: String) async -> DesignDetail? {
        if settings.demoMode {
            let id = "dsn_demo_\(Int.random(in: 100...999))"
            let now = PitchforkTime.isoString()
            let detail = DesignDetail(
                id: id,
                title: title,
                status: "active",
                rev: "demo-1",
                updatedAt: now,
                rounds: [],
                screens: [],
                comments: [],
                board: nil
            )
            designDetails[id] = detail
            designs.insert(DesignSummary(
                id: id,
                title: title,
                status: "active",
                rev: "demo-1",
                updatedAt: now,
                screens: [],
                openCommentCount: 0,
                draftCommentCount: 0,
                elementCount: 0,
                board: nil
            ), at: 0)
            return detail
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return nil
        }
        let expectedGeneration = connectionGeneration
        do {
            let detail = try await client.createDesign(title: title)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            designDetails[detail.id] = detail
            await loadDesigns()
            return detail
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            showToast("Create design failed: \(error.localizedDescription)")
            return nil
        }
    }

    public func loadWikiUsage() async {
        if settings.demoMode {
            wikiUsageByPath = DemoFixtures.wikiUsageByPath
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let rows = try await client.wikiUsage()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            var next = wikiUsageByPath
            for row in rows { next[row.path] = row }
            wikiUsageByPath = next
        } catch {
            libraryLogger.warning("loadWikiUsage failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func recordWikiUsage(path: String, kind: String = "read") async {
        if settings.demoMode {
            let cur = wikiUsageByPath[path] ?? WikiUsageStats(path: path)
            wikiUsageByPath[path] = WikiUsageStats(
                path: path,
                reads: cur.reads + (kind == "read" ? 1 : 0),
                mounts: cur.mounts + (kind == "mount" ? 1 : 0),
                hints: cur.hints + (kind == "hint" ? 1 : 0),
                lastUsedAt: PitchforkTime.isoString(),
                lastKind: kind
            )
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        if let updated = try? await client.recordWikiUsage(path: path, kind: kind) {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            wikiUsageByPath[path] = updated
        }
    }

    public func loadWikiCullBatches() async {
        if settings.demoMode { return }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let batches = try await client.wikiCullBatches()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            wikiCullBatches = batches
        } catch {
            libraryLogger.warning("loadWikiCullBatches failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    @discardableResult
    public func triggerWikiCull(reason: String? = "Manual cull audit from Wiki view") async -> Bool {
        if settings.demoMode {
            wikiCullBatches.insert(
                WikiCullBatch(
                    id: "cull_demo_\(Int.random(in: 100...999))",
                    status: .running,
                    summary: "Audit running…",
                    createdAt: PitchforkTime.isoString()
                ),
                at: 0
            )
            showToast("Wiki cull audit started")
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            let res = try await client.triggerWikiCull(reason: reason)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            wikiCullBatches.insert(
                WikiCullBatch(
                    id: res.batchId,
                    status: .running,
                    summary: res.message,
                    threadId: res.threadId,
                    createdAt: PitchforkTime.isoString()
                ),
                at: 0
            )
            showToast("Wiki cull audit started")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Cull audit failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func applyWikiCullBatch(id: String) async -> Bool {
        if settings.demoMode {
            wikiCullBatches = wikiCullBatches.map { b in
                b.id == id ? WikiCullBatch(id: b.id, status: .approved, summary: b.summary, proposals: b.proposals, threadId: b.threadId, createdAt: b.createdAt, resolvedAt: PitchforkTime.isoString()) : b
            }
            removeLinkedCullApprovals(batchId: id)
            showToast("Applied cull batch")
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            let res = try await client.applyWikiCullBatch(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            wikiCullBatches = wikiCullBatches.map { $0.id == id ? res.batch : $0 }
            removeLinkedCullApprovals(batchId: id)
            await loadWikiTree(forceRefresh: true)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            let count = res.deletedPaths.count
            showToast(count > 0 ? "Deleted \(count) \(count == 1 ? "page" : "pages")" : "Marked cull batch reviewed")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Apply failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func dismissWikiCullBatch(id: String) async -> Bool {
        if settings.demoMode {
            wikiCullBatches = wikiCullBatches.map { b in
                b.id == id ? WikiCullBatch(id: b.id, status: .rejected, summary: b.summary, proposals: b.proposals, threadId: b.threadId, createdAt: b.createdAt, resolvedAt: PitchforkTime.isoString()) : b
            }
            removeLinkedCullApprovals(batchId: id)
            showToast("Dismissed cull batch")
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            let updated = try await client.dismissWikiCullBatch(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            wikiCullBatches = wikiCullBatches.map { $0.id == id ? updated : $0 }
            removeLinkedCullApprovals(batchId: id)
            showToast("Dismissed cull batch")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Dismiss failed: \(error.localizedDescription)")
            return false
        }
    }

    public func addDraftReviewNote(_ note: ReviewNote) {
        draftReviewNotes.append(note)
    }

    public func removeDraftReviewNote(id: String) {
        draftReviewNotes.removeAll { $0.id == id }
    }

    /// Sends queued Page/Design review drafts with `async: true` so the tray clears immediately.
    /// Fails safely (preserving drafts) when disconnected outside demo mode.
    @discardableResult
    public func sendDraftReviews(targetThreadId: String = "main") async -> Bool {
        let pending = draftReviewNotes.filter { !$0.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !pending.isEmpty else { return false }
        if settings.demoMode {
            draftReviewNotes.removeAll()
            showToast("Sent \(pending.count) review \(pending.count == 1 ? "note" : "notes")")
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        let expectedGen = connectionGeneration
        do {
            var stored: [(note: ReviewNote, commentId: String)] = []
            for note in pending {
                if let cid = note.commentId, !cid.isEmpty {
                    stored.append((note, cid))
                } else if note.artifactKind == "page" {
                    let c = try await client.addPageComment(pageId: note.artifactId, body: note.body, quote: note.quote, state: "draft")
                    guard connectionGeneration == expectedGen, self.client === client else { return false }
                    stored.append((note, c.id))
                } else {
                    let c = try await client.addDesignComment(designId: note.artifactId, screenId: note.screenId ?? "", body: note.body, anchor: nil)
                    guard connectionGeneration == expectedGen, self.client === client else { return false }
                    stored.append((note, c.id))
                }
            }
            var grouped: [String: (kind: String, id: String, commentIds: [String])] = [:]
            for pair in stored {
                let key = "\(pair.note.artifactKind):\(pair.note.artifactId)"
                var entry = grouped[key] ?? (pair.note.artifactKind, pair.note.artifactId, [])
                entry.commentIds.append(pair.commentId)
                grouped[key] = entry
            }
            let payloadItems = grouped.values.map {
                ReviewSendItemPayload(artifactKind: $0.kind, artifactId: $0.id, commentIds: $0.commentIds)
            }
            let result = try await client.sendReview(items: payloadItems, targetThreadId: targetThreadId, async: true)
            guard connectionGeneration == expectedGen, self.client === client else { return false }
            let confirmed = Set(result.sentCommentIds ?? stored.map(\.commentId))
            let sentDraftIds = Set(stored.filter { confirmed.contains($0.commentId) }.map(\.note.id))
            draftReviewNotes.removeAll { sentDraftIds.contains($0.id) }
            showToast("Sent \(sentDraftIds.count) review \(sentDraftIds.count == 1 ? "note" : "notes")")
            return true
        } catch {
            guard connectionGeneration == expectedGen, self.client === client else { return false }
            showToast("Review send failed: \(error.localizedDescription)")
            return false
        }
    }

    // MARK: - Pages, Designs, Wiki, Blobs & Settings

    public func loadPages(query: String? = nil) async {
        if settings.demoMode { return }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let fetched = try await client.listPages(query: query)
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            pages = fetched
        } catch {
            libraryLogger.warning("loadPages failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func loadPageDetail(id: String) async -> PageDetail? {
        if let cached = pageDetails[id], settings.demoMode { return cached }
        guard let client else { return pageDetails[id] }
        let expectedGeneration = connectionGeneration
        do {
            let detail = try await client.readPage(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            pageDetails[id] = detail
            return detail
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            libraryLogger.warning("loadPageDetail(\(id, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
            return pageDetails[id]
        }
    }

    public func createPage(title: String, body: String) async -> PageDetail? {
        if settings.demoMode {
            let id = "pg_demo_\(Int.random(in: 100...999))"
            let now = PitchforkTime.isoString()
            let detail = PageDetail(id: id, relPath: "notes/\(id).md", title: title, kind: "note", status: "active", pinned: false, rev: "demo-1", createdAt: now, updatedAt: now, body: body, comments: [], threadId: nil)
            pageDetails[id] = detail
            pages.insert(PageSummary(id: id, relPath: detail.relPath, title: title, kind: "note", status: "active", pinned: false, rev: "demo-1", createdAt: now, updatedAt: now, bodyPreview: String(body.prefix(120)), openCommentCount: 0, threadId: nil), at: 0)
            return detail
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return nil
        }
        let expectedGeneration = connectionGeneration
        do {
            let detail = try await client.createPage(title: title, body: body)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            pageDetails[detail.id] = detail
            await loadPages()
            return detail
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            showToast("Create page failed: \(error.localizedDescription)")
            return nil
        }
    }

    public func savePage(_ detail: PageDetail, title: String, body: String) async -> PageDetail? {
        if settings.demoMode {
            let updated = PageDetail(id: detail.id, relPath: detail.relPath, title: title, kind: detail.kind, status: detail.status, pinned: detail.pinned, rev: "demo-\(Int.random(in: 2...999))", createdAt: detail.createdAt, updatedAt: PitchforkTime.isoString(), body: body, comments: detail.comments, threadId: detail.threadId)
            pageDetails[detail.id] = updated
            return updated
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return nil
        }
        let expectedGeneration = connectionGeneration
        do {
            let updated = try await client.editPage(id: detail.id, expectedRev: detail.rev, title: title, body: body)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            pageDetails[updated.id] = updated
            return updated
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            showToast("Save page failed: \(error.localizedDescription)")
            return nil
        }
    }

    @discardableResult
    public func addPageComment(pageId: String, body: String, quote: String? = nil) async -> PageComment? {
        if settings.demoMode {
            guard var detail = pageDetails[pageId] else { return nil }
            let comment = PageComment(id: "pc_\(UUID().uuidString.prefix(6))", pageId: pageId, body: body, quote: quote, sectionHeading: nil, author: "human", state: "draft", status: "draft", createdAt: PitchforkTime.isoString())
            detail = PageDetail(id: detail.id, relPath: detail.relPath, title: detail.title, kind: detail.kind, status: detail.status, pinned: detail.pinned, rev: detail.rev, createdAt: detail.createdAt, updatedAt: detail.updatedAt, body: detail.body, comments: detail.comments + [comment], threadId: detail.threadId)
            pageDetails[pageId] = detail
            showToast("Added draft comment")
            return comment
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return nil
        }
        let expectedGen = connectionGeneration
        do {
            let comment = try await client.addPageComment(pageId: pageId, body: body, quote: quote)
            // Ignore stale in-flight responses if the active host/connection changed mid-request.
            guard connectionGeneration == expectedGen, self.client === client else {
                return nil
            }
            if let existing = pageDetails[pageId] {
                pageDetails[pageId] = PageDetail(id: existing.id, relPath: existing.relPath, title: existing.title, kind: existing.kind, status: existing.status, pinned: existing.pinned, rev: existing.rev, createdAt: existing.createdAt, updatedAt: existing.updatedAt, body: existing.body, comments: existing.comments + [comment], threadId: existing.threadId)
            }
            showToast("Added draft comment")
            return comment
        } catch {
            guard connectionGeneration == expectedGen, self.client === client else {
                return nil
            }
            showToast("Comment failed: \(error.localizedDescription)")
            return nil
        }
    }

    /// Evicts cached screen HTML entries for `designId` when its `updatedAt` or any screen's `htmlRev` changes.
    public func invalidateStaleDesignScreenHTML(
        designId: String,
        updatedAt: String,
        screens: [DesignScreen]
    ) {
        let designChanged = designUpdatedAtById[designId].map { $0 != updatedAt } ?? false
        if designChanged {
            let prefix = "\(designId)::"
            designScreenHTMLCache.remove { key, _ in key.hasPrefix(prefix) }
            designScreenHTMLRevisions = designScreenHTMLRevisions.filter { !$0.key.hasPrefix(prefix) }
        }
        designUpdatedAtById[designId] = updatedAt

        for screen in screens {
            let key = "\(designId)::\(screen.id)"
            let revision = screen.htmlRev ?? "\(screen.version)::\(screen.updatedAt)"
            if let cachedRev = designScreenHTMLRevisions[key], cachedRev != revision {
                designScreenHTMLCache.removeValue(forKey: key)
            }
            designScreenHTMLRevisions[key] = revision
        }
    }

    /// Applies a refreshed list of design summaries, evicting screen HTML for updated or deleted designs.
    public func applyDesignsList(_ updated: [DesignSummary]) {
        let activeIds = Set(updated.map(\.id))
        let removedIds = Set(designUpdatedAtById.keys).subtracting(activeIds)
        for removedId in removedIds {
            let prefix = "\(removedId)::"
            designScreenHTMLCache.remove { key, _ in key.hasPrefix(prefix) }
            designScreenHTMLRevisions = designScreenHTMLRevisions.filter { !$0.key.hasPrefix(prefix) }
            designUpdatedAtById.removeValue(forKey: removedId)
        }
        for summary in updated {
            invalidateStaleDesignScreenHTML(
                designId: summary.id,
                updatedAt: summary.updatedAt,
                screens: summary.screens
            )
        }
        designs = updated
    }

    public func loadDesigns() async {
        if settings.demoMode {
            lastDesignsError = nil
            return
        }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let list = try await client.listDesigns()
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            applyDesignsList(list)
            lastDesignsError = nil
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            lastDesignsError = error.localizedDescription
        }
    }

    public func loadDesignDetail(id: String) async -> DesignDetail? {
        if settings.demoMode { return designDetails[id] }
        guard let client else { return designDetails[id] }
        let expectedGeneration = connectionGeneration
        do {
            let detail = try await client.readDesign(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            invalidateStaleDesignScreenHTML(
                designId: detail.id,
                updatedAt: detail.updatedAt,
                screens: detail.screens
            )
            designDetails[id] = detail
            return detail
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return nil }
            lastDesignsError = error.localizedDescription
            showToast("Couldn't load design: \(error.localizedDescription)")
            return designDetails[id]
        }
    }

    public func saveBoard(designId: String, elements: [WhiteboardElement]) async {
        let previous = designDetails[designId]?.board
        if var detail = designDetails[designId] {
            detail.board = DesignBoard(version: 1, updatedAt: PitchforkTime.isoString(), updatedBy: "human", elements: elements)
            designDetails[designId] = detail
        }
        if settings.demoMode {
            showToast("Saved board")
            return
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.saveDesignBoard(designId: designId, elements: elements)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            if var detail = designDetails[designId] {
                detail.board = previous
                designDetails[designId] = detail
            }
            showToast("Save board failed: \(error.localizedDescription)")
        }
    }

    @discardableResult
    public func addDesignPin(designId: String, screenId: String, body: String, anchor: DesignPoint) async -> DesignComment? {
        if settings.demoMode {
            guard var detail = designDetails[designId] else { return nil }
            let pin = (detail.comments.map(\.pin).max() ?? 0) + 1
            let comment = DesignComment(id: "dc_\(UUID().uuidString.prefix(6))", designId: designId, screenId: screenId, body: body, pin: pin, state: "draft", anchor: anchor, createdAt: PitchforkTime.isoString())
            detail.comments.append(comment)
            designDetails[designId] = detail
            showToast("Pinned comment #\(pin)")
            return comment
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return nil
        }
        let expectedGen = connectionGeneration
        do {
            let comment = try await client.addDesignComment(designId: designId, screenId: screenId, body: body, anchor: anchor)
            // Ignore stale in-flight responses if the active host/connection changed mid-request.
            guard connectionGeneration == expectedGen, self.client === client else {
                return nil
            }
            designDetails[designId]?.comments.append(comment)
            showToast("Pinned comment #\(comment.pin)")
            return comment
        } catch {
            guard connectionGeneration == expectedGen, self.client === client else {
                return nil
            }
            showToast("Pin comment failed: \(error.localizedDescription)")
            return nil
        }
    }

    /// Returns cached or freshly fetched HTML for a Design screen, surfacing the real error on failure.
    public func fetchScreenHTMLResult(designId: String, screenId: String, forceRefresh: Bool = false) async -> Result<String, Error> {
        let key = "\(designId)::\(screenId)"
        if !forceRefresh, let cached = designScreenHTMLCache.value(forKey: key), !cached.isEmpty {
            return .success(cached)
        }
        if settings.demoMode {
            let demo = DemoFixtures.demoScreenHTML
            designScreenHTMLCache.setValue(demo, forKey: key)
            return .success(demo)
        }
        guard let client else {
            if let cached = designScreenHTMLCache.value(forKey: key), !cached.isEmpty {
                return .success(cached)
            }
            return .failure(FkdAPIError(status: 0, message: "Not connected to daemon.", route: "POST /api/v1/designs/screenHtml"))
        }
        let expectedGeneration = connectionGeneration
        do {
            let html = try await client.designScreenHTML(designId: designId, screenId: screenId)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            let trimmed = html.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else {
                return .failure(FkdAPIError(status: 500, message: "Screen returned empty HTML.", route: "POST /api/v1/designs/screenHtml"))
            }
            designScreenHTMLCache.setValue(html, forKey: key)
            return .success(html)
        } catch {
            return .failure(error)
        }
    }

    /// Returns cached or freshly fetched HTML for a Design screen, or `nil` if unavailable.
    /// Cached in memory by `(designId, screenId)` so scrolling never re-fetches.
    public func fetchScreenHTMLOptional(designId: String, screenId: String, forceRefresh: Bool = false) async -> String? {
        switch await fetchScreenHTMLResult(designId: designId, screenId: screenId, forceRefresh: forceRefresh) {
        case .success(let html):
            return html
        case .failure:
            return nil
        }
    }

    public func fetchScreenHTML(designId: String, screenId: String) async -> String {
        if let html = await fetchScreenHTMLOptional(designId: designId, screenId: screenId) {
            return html
        }
        return "<html><body><p>Preview unavailable.</p></body></html>"
    }

    public func fetchBlobData(hash: String) async -> Data? {
        await fetchBlobMedia(hash: hash)?.data
    }

    public func fetchBlobMedia(hash: String) async -> (data: Data, contentType: String?)? {
        if let cached = blobCache.value(forKey: hash) {
            return (cached, blobMimeCache.value(forKey: hash))
        }
        guard !settings.demoMode, let client else { return nil }
        if let inFlight = inFlightBlobFetches[hash] {
            return await inFlight.value
        }
        let startGeneration = blobCacheGeneration
        let task = Task<(data: Data, contentType: String?)?, Never> { [weak self] in
            do {
                let result = try await client.fetchBlobWithMetadata(hash: hash)
                await MainActor.run {
                    guard let self, self.blobCacheGeneration == startGeneration else { return }
                    self.blobCache.setValue(result.data, forKey: hash)
                    if let mime = result.contentType {
                        self.blobMimeCache.setValue(mime, forKey: hash)
                    }
                }
                return result
            } catch {
                libraryLogger.warning("fetchBlobMedia(\(hash, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
                return nil
            }
        }
        inFlightBlobFetches[hash] = task
        let result = await task.value
        if blobCacheGeneration == startGeneration {
            inFlightBlobFetches.removeValue(forKey: hash)
        }
        return result
    }

    /// Applies a refreshed Wiki tree, clearing all cached bodies on `forceRefresh` or evicting
    /// removed/changed entries during normal refreshes.
    public func applyWikiTree(_ entries: [WikiTreeEntry], forceRefresh: Bool = false) {
        if forceRefresh {
            wikiBodies.removeAll()
        } else {
            let previousByPath = Dictionary(wikiEntries.map { ($0.path, $0) }, uniquingKeysWith: { _, latest in latest })
            let nextByPath = Dictionary(entries.map { ($0.path, $0) }, uniquingKeysWith: { _, latest in latest })
            wikiBodies.remove { path, _ in
                guard let next = nextByPath[path] else { return true }
                guard let prev = previousByPath[path] else { return false }
                return prev != next
            }
        }
        wikiEntries = entries
    }

    public func loadWikiTree(forceRefresh: Bool = false) async {
        if settings.demoMode { return }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let entries = try await client.wikiTree()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            applyWikiTree(entries, forceRefresh: forceRefresh)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            showToast("Couldn't refresh wiki: \(error.localizedDescription)")
        }
    }

    public func loadWikiBody(path: String, forceRefresh: Bool = false) async -> String {
        if !forceRefresh, let cached = wikiBodies.value(forKey: path) { return cached }
        guard !settings.demoMode, let client else { return wikiBodies[path] ?? "" }
        let expectedGeneration = connectionGeneration
        do {
            let node = try await client.wikiNode(path: path)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return "" }
            let text = node.body ?? node.raw
            wikiBodies.setValue(text, forKey: path)
            return text
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return "" }
            showToast("Couldn't load wiki node: \(error.localizedDescription)")
            return wikiBodies[path] ?? ""
        }
    }

    /// Loads raw markdown including YAML frontmatter strictly from the daemon (or demo cache).
    /// Fails closed on network/server errors so the editor never opens body-only cached text
    /// and accidentally overwrites YAML frontmatter on save.
    public func loadWikiRaw(path: String) async -> Result<String, Error> {
        if settings.demoMode {
            return .success(wikiBodies.value(forKey: path) ?? "")
        }
        guard let client else {
            return .failure(FkdAPIError(status: 0, message: "Connect a daemon in Settings to edit Wiki pages.", route: "GET /api/v1/wiki/node"))
        }
        let expectedGeneration = connectionGeneration
        do {
            let node = try await client.wikiNode(path: path)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            let raw = node.raw
            guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return .failure(FkdAPIError(status: 500, message: "Server returned empty raw content for this Wiki page.", route: "GET /api/v1/wiki/node"))
            }
            wikiBodies.setValue(raw, forKey: path)
            return .success(raw)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            return .failure(error)
        }
    }

    @discardableResult
    public func saveWikiNode(path: String, content: String, reason: String = "Edited directly on iOS") async -> Result<WikiNode, Error> {
        let cleanReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalReason = cleanReason.isEmpty ? "Edited directly on iOS" : cleanReason
        if settings.demoMode {
            let node = WikiNode(path: path, raw: content, body: WikiDisplayHelpers.stripFrontmatter(content))
            wikiBodies.setValue(content, forKey: path)
            showToast("Saved wiki page (Demo)")
            return .success(node)
        }
        guard let client else {
            let err = FkdAPIError(status: 0, message: "Connect a daemon in Settings first.", route: "POST /api/v1/wiki/node")
            return .failure(err)
        }
        let expectedGeneration = connectionGeneration
        do {
            let result = try await client.writeWikiNode(path: path, content: content, reason: finalReason)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            let savedRaw = result.node.raw.isEmpty ? content : result.node.raw
            wikiBodies.setValue(savedRaw, forKey: result.node.path)
            if let idx = wikiEntries.firstIndex(where: { $0.path == result.node.path }) {
                let prev = wikiEntries[idx]
                wikiEntries[idx] = WikiTreeEntry(
                    path: prev.path,
                    title: result.node.title ?? prev.title,
                    summary: result.node.summary ?? prev.summary,
                    involvement: result.node.involvement ?? prev.involvement,
                    usage: prev.usage
                )
            }
            showToast("Saved wiki page")
            return .success(result.node)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            return .failure(error)
        }
    }

    public func loadProviders() async {
        guard !settings.demoMode, let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let fetched = try await client.providers()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            providers = fetched
        } catch {
            libraryLogger.warning("loadProviders failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func loadExtensions() async {
        guard !settings.demoMode, let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let fetched = try await client.extensions()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
            extensionsList = fetched
        } catch {
            libraryLogger.warning("loadExtensions failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    @discardableResult
    public func setExtensionEnabled(id: String, enabled: Bool) async -> Bool {
        if settings.demoMode {
            showToast("Extension toggles are unavailable in demo mode")
            return false
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        let expectedGeneration = connectionGeneration
        do {
            let res = try await client.setExtensionEnabled(id: id, enabled: enabled)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadExtensions()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if res.ok {
                showToast(enabled ? "Enabled \(id)" : "Disabled \(id)")
                return true
            }
            if res.reason == "unapproved" || res.approved == false {
                showToast("Approve \(id) capabilities before enabling")
            } else {
                showToast(res.error ?? "Couldn't update \(id)")
            }
            return false
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadExtensions()
            showToast("Couldn't update \(id): \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func approveExtension(id: String, capabilities: [String]? = nil) async -> Bool {
        if settings.demoMode {
            showToast("Extension approval is unavailable in demo mode")
            return false
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        let expectedGeneration = connectionGeneration
        do {
            let res = try await client.approveExtension(id: id, capabilities: capabilities)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadExtensions()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if res.ok {
                showToast("Approved \(id)")
                return true
            }
            showToast(res.error ?? "Couldn't approve \(id)")
            return false
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Couldn't approve \(id): \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func reloadExtensions() async -> Bool {
        if settings.demoMode {
            showToast("Extension reload is unavailable in demo mode")
            return false
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        let expectedGeneration = connectionGeneration
        do {
            let res = try await client.reloadExtensions()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadExtensions()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            let loadedCount = res.loaded?.count ?? 0
            showToast("Reloaded extensions (\(loadedCount) loaded)")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Reload failed: \(error.localizedDescription)")
            return false
        }
    }

    @discardableResult
    public func deleteExtension(id: String) async -> Bool {
        if settings.demoMode {
            extensionsList.removeAll { $0.id == id }
            showToast("Removed \(id) (demo)")
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        let expectedGeneration = connectionGeneration
        do {
            let res = try await client.deleteExtension(id: id)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadExtensions()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            if res.ok {
                showToast("Removed \(id)")
                return true
            }
            showToast("Couldn't remove \(id)")
            return false
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Remove failed: \(error.localizedDescription)")
            return false
        }
    }

    public func loadExtensionView(extId: String, viewId: String) async throws -> ExtensionViewPayload {
        if settings.demoMode {
            return DemoFixtures.extensionViewPayload(extId: extId, viewId: viewId)
        }
        guard let client else {
            throw FkdAPIError(status: 0, message: "Connect a daemon in Settings first", route: "extensionView")
        }
        let expectedGeneration = connectionGeneration
        let payload = try await client.extensionView(extId: extId, viewId: viewId)
        guard isCurrentConnection(generation: expectedGeneration, client: client) else {
            throw CancellationError()
        }
        return payload
    }

    public func invokeExtensionAction(
        extId: String,
        actionId: String,
        payloadData: Data = Data("{}".utf8)
    ) async throws -> ExtensionActionResult {
        if settings.demoMode {
            return ExtensionActionResult(ok: true, message: "Ran '\(actionId)' (demo)", refresh: true)
        }
        guard let client else {
            throw FkdAPIError(status: 0, message: "Connect a daemon in Settings first", route: "extensionAction")
        }
        let expectedGeneration = connectionGeneration
        let res = try await client.extensionActionData(extId: extId, actionId: actionId, payloadData: payloadData)
        guard isCurrentConnection(generation: expectedGeneration, client: client) else {
            throw CancellationError()
        }
        return res
    }

    public func runExtensionCommand(
        extId: String,
        cmdName: String,
        args: [String] = []
    ) async throws -> ExtensionCommandResult {
        if settings.demoMode {
            if let fallback = extensionsList.first(where: { $0.id == extId })?.preferredFallbackViewId {
                return ExtensionCommandResult(
                    ok: true,
                    output: "Ran /\(cmdName) (demo)",
                    openView: .init(extensionId: extId, viewId: fallback)
                )
            }
            return ExtensionCommandResult(ok: true, output: "Ran /\(cmdName) (demo)")
        }
        guard let client else {
            throw FkdAPIError(status: 0, message: "Connect a daemon in Settings first", route: "extensionCommand")
        }
        let expectedGeneration = connectionGeneration
        let res = try await client.extensionCommand(extId: extId, cmdName: cmdName, args: args)
        guard isCurrentConnection(generation: expectedGeneration, client: client) else {
            throw CancellationError()
        }
        return res
    }

    public func loadExtensionPanelHtml(extId: String, panelId: String) async throws -> String {
        if settings.demoMode {
            return DemoFixtures.extensionPanelHTML(extId: extId, panelId: panelId)
        }
        guard let client else {
            throw FkdAPIError(status: 0, message: "Connect a daemon in Settings first", route: "extensionPanelHtml")
        }
        let expectedGeneration = connectionGeneration
        let html = try await client.extensionPanelHtml(extId: extId, panelId: panelId)
        guard isCurrentConnection(generation: expectedGeneration, client: client) else {
            throw CancellationError()
        }
        return html
    }

    public func extensionRouteFetch(
        extId: String,
        method: String,
        subPath: String,
        bodyData: Data? = nil
    ) async throws -> (ok: Bool, status: Int, bodyData: Data) {
        if settings.demoMode {
            let demoObj: [String: Any] = ["ok": true, "extId": extId, "path": subPath, "demo": true]
            let data = (try? JSONSerialization.data(withJSONObject: demoObj)) ?? Data("{}".utf8)
            return (ok: true, status: 200, bodyData: data)
        }
        guard let client else {
            throw FkdAPIError(status: 0, message: "Connect a daemon in Settings first", route: "extensionRouteFetch")
        }
        let expectedGeneration = connectionGeneration
        let res = try await client.extensionRouteFetchData(extId: extId, method: method, subPath: subPath, bodyData: bodyData)
        guard isCurrentConnection(generation: expectedGeneration, client: client) else {
            throw CancellationError()
        }
        return (ok: res.ok, status: res.status, bodyData: res.data)
    }

    public func loadExtensionSettingsValues(extId: String) async -> [String: JSONValue] {
        if settings.demoMode {
            return DemoFixtures.extensionSettingsValues(extId: extId)
        }
        guard let client else { return [:] }
        let expectedGeneration = connectionGeneration
        do {
            let payload = try await client.settingsRaw()
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return [:] }
            if case .object(let exts)? = payload.settings?["extensions"],
               case .object(let ns)? = exts[extId] {
                return ns
            }
        } catch {
            libraryLogger.warning("loadExtensionSettingsValues(\(extId, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
        }
        return [:]
    }

    @discardableResult
    public func saveExtensionSettings(extId: String, values: [String: Any]) async -> Bool {
        if settings.demoMode {
            showToast("Saved \(extId) settings (demo)")
            return true
        }
        guard let client else {
            showToast("Connect a daemon in Settings first")
            return false
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.patchSettings(["extensions": [extId: values]])
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            await loadSettingsRaw()
            showToast("Saved \(extId) settings")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Couldn't save settings: \(error.localizedDescription)")
            return false
        }
    }

    public func loadSettingsRaw() async {
        if settings.demoMode { return }
        guard let client else { return }
        let expectedGeneration = connectionGeneration
        do {
            let payload = try await client.settingsRaw()
            guard self.connectionGeneration == expectedGeneration, self.client === client else { return }
            settingsRawText = payload.raw ?? (payload.settings.map { JSONValue.object($0).prettyString } ?? "{}")
            settingsFilePath = payload.filePath ?? ""
            if let agentReplies = payload.settings?["agentReplies"]?.objectValue,
               let nextRow = agentReplies["nextRow"]?.boolValue {
                settings.showWhatNextCards = nextRow
            }
        } catch {
            libraryLogger.warning("loadSettingsRaw failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    public func patchTriageMode(_ nextMode: String, previous: String) async -> Result<String, Error> {
        if settings.demoMode {
            return .success(nextMode)
        }
        guard let client else {
            return .failure(FkdAPIError(status: 0, message: "Connect a daemon in Settings to change decision model.", route: "PATCH /api/v1/settings"))
        }
        let expectedGeneration = connectionGeneration
        do {
            try await client.patchSettings(["triage": ["mode": nextMode]])
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            return .success(nextMode)
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else {
                return .failure(CancellationError())
            }
            return .failure(error)
        }
    }

    public func setWhatNextCardsEnabled(_ enabled: Bool) async {
        let previous = settings.showWhatNextCards
        settings.showWhatNextCards = enabled
        guard !settings.demoMode, let client else { return }
        if let data = settingsRawText.data(using: .utf8),
           let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           obj["agentReplies"] != nil {
            let expectedGeneration = connectionGeneration
            do {
                try await client.patchSettings(["agentReplies": ["nextRow": enabled]])
            } catch {
                guard isCurrentConnection(generation: expectedGeneration, client: client) else { return }
                settings.showWhatNextCards = previous
                showToast("Couldn't update setting: \(error.localizedDescription)")
            }
        }
    }

    public func saveSettingsRaw(_ raw: String) async -> Bool {
        if settings.demoMode {
            settingsRawText = raw
            showToast("Saved settings (Demo)")
            return true
        }
        guard let client else { return false }
        let expectedGeneration = connectionGeneration
        do {
            try await client.saveSettingsRaw(raw)
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            settingsRawText = raw
            showToast("Saved settings.json")
            return true
        } catch {
            guard isCurrentConnection(generation: expectedGeneration, client: client) else { return false }
            showToast("Invalid settings: \(error.localizedDescription)")
            return false
        }
    }
}
