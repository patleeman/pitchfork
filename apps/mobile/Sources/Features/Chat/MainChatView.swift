import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public struct MainChatView: View {
    private static let bottomAnchorID = "bottom-anchor"

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset
    @State private var searchText = ""
    @State private var showTopicDrawer = false
    @State private var searchBackActionId = UUID()
    @State private var scrollPosition = ScrollPosition()
    @State private var isAtBottom = true
    @State private var scrollTracker = MainScrollTracker()
    @State private var draftInjection: DraftInjection?
    @State private var expandedSeamIds: Set<String> = []
    @State private var activityExpandTokens: [String: Int] = [:]

    public init() {}

    public var body: some View {
        @Bindable var duoNav = duoNav
        let activeTopic = store.activeTopic
        let isShowingWorkers = duoNav.showWorkersInMain && activeTopic != nil
        let isFolded = posture == .folded
        let trailingPad: CGFloat = foldedTrailingInset > 0 ? foldedTrailingInset : (isFolded ? 2 : (posture.largeType ? 18 : 14))
        let leadingPad: CGFloat = isFolded ? 12 : (posture.largeType ? 18 : 14)

        NavigationStack(path: $duoNav.mainPath) {
            VStack(spacing: 0) {
                if !isFolded {
                    headerBar
                } else if store.connectionState != .connected && store.connectionState != .demo {
                    foldedConnectionBanner
                }

                if duoNav.mainSearchOpen && !isShowingWorkers {
                    searchBar
                }

                if let activeTopic, !isShowingWorkers {
                    MainTopicStrip(
                        topic: activeTopic,
                        compact: isFolded,
                        showWorkers: duoNav.showWorkersInMain,
                        onSelectMode: { mode in
                            Task {
                                _ = await store.updateTopicOwnershipMode(topicId: activeTopic.id, mode: mode)
                            }
                        },
                        onToggleWorkers: {
                            withAnimation(.easeOut(duration: 0.16)) {
                                duoNav.showWorkersInMain.toggle()
                            }
                        },
                        onShowAll: {
                            withAnimation(.easeOut(duration: 0.16)) {
                                duoNav.showWorkersInMain = false
                                store.clearTopicScope()
                            }
                        }
                    )
                    .padding(.leading, leadingPad)
                    .padding(.trailing, trailingPad)
                }

                if let activeTopic, isShowingWorkers {
                    MainTopicWorkersView(
                        topic: activeTopic,
                        onOpenThread: { threadId in
                            duoNav.pushThread(threadId, on: .main)
                        },
                        onOpenPage: { id, title in
                            duoNav.pushLibrary(.pageDetail(id: id, title: title), on: .main)
                        },
                        onOpenDesign: { id, title in
                            duoNav.pushLibrary(.designDetail(id: id, title: title), on: .main)
                        },
                        onBackToChat: {
                            withAnimation(.easeOut(duration: 0.16)) {
                                duoNav.showWorkersInMain = false
                            }
                        }
                    )
                    .padding(.leading, leadingPad)
                    .padding(.trailing, trailingPad)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                ZStack {
                ScrollViewReader { proxy in
                    VStack(spacing: 0) {
                    GeometryReader { transcriptGeo in
                    let viewportWidth = transcriptGeo.size.width
                    ZStack(alignment: .bottomTrailing) {
                        ScrollView {
                            VStack(alignment: .leading, spacing: 0) {
                                if !store.isDemo && !store.entries.isEmpty {
                                    Button {
                                        Task { await store.loadOlderHistory() }
                                    } label: {
                                        HStack(spacing: 6) {
                                            if store.isLoadingOlder {
                                                ProgressView().controlSize(.mini)
                                            }
                                            Text("Load older history")
                                                .font(.caption.weight(.medium))
                                        }
                                        .foregroundStyle(palette.inkMuted)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 6)
                                    }
                                    .buttonStyle(.plain)
                                }

                                if store.isLoading && store.entries.isEmpty {
                                    ProgressView("Syncing Main…")
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 40)
                                }

                                let items = visibleItems
                                let blocks = timelineBlocks
                                let interleavedIds = interleavedReplyIds
                                let activeBtwEntryId = store.settings.showWhatNextCards
                                    ? PinnedNextChoices.latestUnansweredBtwEntryId(in: items) {
                                        MarkdownRenderCache.shared.parsedNextDocument(for: $0).nextDirective
                                    }
                                    : nil

                                if !store.selectedTopicIds.isEmpty, let activeTopic {
                                    HStack {
                                        Text("Filtered · \(activeTopic.title)")
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(palette.inkMuted)
                                            .lineLimit(1)
                                        Spacer()
                                        Button("Show all") {
                                            PitchforkHaptics.light()
                                            withAnimation(.easeOut(duration: 0.16)) {
                                                duoNav.showWorkersInMain = false
                                                store.clearTopicScope()
                                            }
                                        }
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundStyle(palette.accent)
                                        .buttonStyle(.plain)
                                    }
                                    .padding(.bottom, 2)
                                }

                                ForEach(Array(blocks.enumerated()), id: \.element.id) { index, block in
                                    switch block {
                                    case .seam(let seam):
                                        MainSeamRow(
                                            seam: seam,
                                            isExpanded: expandedSeamIds.contains(seam.id),
                                            compact: posture == .folded,
                                            onToggle: {
                                                if expandedSeamIds.contains(seam.id) {
                                                    expandedSeamIds.remove(seam.id)
                                                } else {
                                                    expandedSeamIds.insert(seam.id)
                                                }
                                            },
                                            onDraft: { draft in
                                                draftInjection = DraftInjection(text: draft)
                                            }
                                        )
                                        .id(seam.id)
                                    case .item(let item):
                                        let prevItem: TimelineItem? = {
                                            guard index > 0 else { return nil }
                                            if case .item(let prev) = blocks[index - 1] {
                                                return prev
                                            }
                                            return nil
                                        }()
                                        let prevAt = prevItem?.at
                                        let showsTimeSeparator: Bool = {
                                            guard ChatTimelineDeclutter.shouldShowTimeSeparator(previousAt: prevAt, currentAt: item.at) else { return false }
                                            return !ChatTimelineDeclutter.timeSeparatorLabel(for: item.at).isEmpty
                                        }()
                                        let rowTopSpacing = showsTimeSeparator ? 0 : Self.rowTopSpacing(after: prevItem?.kind, before: item.kind)
                                        if item.id == unreadBoundaryId {
                                            unreadHairline
                                        }
                                        if showsTimeSeparator {
                                            Text(ChatTimelineDeclutter.timeSeparatorLabel(for: item.at))
                                                .font(.caption2)
                                                .tabularDigits()
                                                .foregroundStyle(palette.inkMuted.opacity(0.8))
                                                .frame(maxWidth: .infinity)
                                                .padding(.top, index > 0 ? 8 : 0)
                                                .padding(.bottom, 4)
                                        }
                                        let isTrailingActivityGroup: Bool = {
                                            guard item.kind == .activityGroup else { return false }
                                            return !blocks[(index + 1)...].contains { laterBlock in
                                                if case .item(let later) = laterBlock {
                                                    return later.kind == .user
                                                        || later.kind == .assistant
                                                        || later.kind == .approval
                                                        || later.kind == .attention
                                                        || later.kind == .quietUpdate
                                                        || later.kind == .activityGroup
                                                }
                                                return false
                                            }
                                        }()
                                        TimelineRowView(
                                            item: item,
                                            isInterleaved: interleavedIds.contains(item.id),
                                            showBtw: item.entryId == activeBtwEntryId,
                                            isTrailingGroup: isTrailingActivityGroup,
                                            activityExpandToken: activityExpandTokens[item.key] ?? 0
                                        ) { draft in
                                            draftInjection = DraftInjection(text: draft)
                                        }
                                        .equatable()
                                        .padding(.top, rowTopSpacing)
                                        .id(item.seq)
                                    }
                                }

                                // Show legacy inline approvals only when not already mirrored in the unified Attention Dock.
                                ForEach(store.unmirroredPendingApprovals) { approval in
                                    InlineApprovalCard(approval: approval)
                                        .padding(.top, 8)
                                }

                                ActiveTurnHostView()

                                Color.clear
                                    .frame(height: 1)
                                    .id(Self.bottomAnchorID)
                            }
                            #if canImport(UIKit)
                            .background(
                                MainScrollViewBridge(handle: scrollTracker.scrollViewHandle)
                                    .frame(width: 0, height: 0)
                                    .accessibilityHidden(true)
                            )
                            #endif
                            .padding(.leading, leadingPad)
                            .padding(.trailing, trailingPad)
                            .padding(.top, isFolded ? 8 : 10)
                            .padding(.bottom, 18)
                            .frame(
                                width: viewportWidth > 0 ? viewportWidth : nil,
                                alignment: .leading
                            )
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .scrollPosition($scrollPosition)
                        .scrollDismissesKeyboard(.interactively)
                        .onScrollGeometryChange(for: MainScrollSnapshot.self) { geo in
                            MainScrollSnapshot(
                                nearBottom: MainScrollMetrics.isNearBottom(
                                    contentHeight: geo.contentSize.height,
                                    topInset: geo.contentInsets.top,
                                    bottomInset: geo.contentInsets.bottom,
                                    containerHeight: geo.containerSize.height,
                                    visibleMaxY: geo.visibleRect.maxY
                                ),
                                contentOffsetY: geo.contentOffset.y,
                                contentHeight: geo.contentSize.height,
                                topInset: geo.contentInsets.top,
                                bottomInset: geo.contentInsets.bottom,
                                containerWidth: geo.containerSize.width,
                                containerHeight: geo.containerSize.height
                            )
                        } action: { _, snap in
                            guard scrollTracker.isTranscriptVisible, snap.containerHeight > 0 else { return }
                            let previous = scrollTracker.lastSnapshot
                            #if canImport(UIKit)
                            let userActive = scrollTracker.isUserScrolling || scrollTracker.scrollViewHandle.isUserInteracting
                            let activeTextInput = scrollTracker.scrollViewHandle.hasActiveTextInputDescendant()
                            #else
                            let userActive = scrollTracker.isUserScrolling
                            let activeTextInput = false
                            #endif
                            let decision = MainScrollMetrics.evaluateChange(
                                previous: previous,
                                current: snap,
                                isPinnedToBottom: scrollTracker.isPinnedToBottom,
                                isUserScrolling: userActive,
                                isProgrammaticScrolling: scrollTracker.isProgrammaticScrolling,
                                hasActiveTextInput: activeTextInput
                            )
                            scrollTracker.currentObservedOffsetY = snap.contentOffsetY
                            scrollTracker.lastScrollOffsetY = snap.contentOffsetY
                            scrollTracker.lastSnapshot = snap
                            scrollTracker.isPinnedToBottom = decision.nextPinnedToBottom
                            scrollTracker.savedWasAtBottom = decision.nextPinnedToBottom

                            let nextPinned = decision.nextPinnedToBottom
                            if isAtBottom != nextPinned {
                                Task { @MainActor in
                                    guard scrollTracker.isPinnedToBottom == nextPinned, isAtBottom != nextPinned else { return }
                                    withAnimation(.easeOut(duration: 0.16)) {
                                        isAtBottom = nextPinned
                                    }
                                }
                            }
                            if snap.nearBottom && nextPinned && store.latestSeq > store.settings.lastSeenSeq {
                                Task { @MainActor in
                                    guard scrollTracker.isPinnedToBottom else { return }
                                    store.markMainSeen()
                                }
                            }
                            if decision.shouldReanchorToBottom {
                                reanchorToBottom(proxy: proxy)
                            }
                        }
                        .onScrollPhaseChange { _, newPhase in
                            switch newPhase {
                            case .tracking:
                                scrollTracker.cancelTasks()
                                scrollTracker.isProgrammaticScrolling = false
                            case .interacting:
                                scrollTracker.cancelTasks()
                                scrollTracker.isUserScrolling = true
                                scrollTracker.isProgrammaticScrolling = false
                            case .decelerating:
                                break
                            case .idle:
                                let wasUserScrolling = scrollTracker.isUserScrolling
                                scrollTracker.isUserScrolling = false
                                scrollTracker.isProgrammaticScrolling = false
                                if wasUserScrolling, let snap = currentScrollSnapshot() {
                                    scrollTracker.lastSnapshot = snap
                                    scrollTracker.currentObservedOffsetY = snap.contentOffsetY
                                    scrollTracker.lastScrollOffsetY = snap.contentOffsetY
                                    let pinned = snap.nearBottom
                                    scrollTracker.isPinnedToBottom = pinned
                                    scrollTracker.savedWasAtBottom = pinned
                                    if isAtBottom != pinned {
                                        withAnimation(.easeOut(duration: 0.16)) {
                                            isAtBottom = pinned
                                        }
                                    }
                                    if pinned {
                                        store.markMainSeen()
                                    }
                                }
                            case .animating:
                                break
                            @unknown default:
                                break
                            }
                        }
                        .refreshable {
                            await store.refreshSnapshot()
                        }
                        .onAppear {
                            scrollTracker.isTranscriptVisible = true
                            if let qaSeq = DuoLaunchFlags.qaJumpSeq ?? (DuoLaunchFlags.qaMultiAttachments ? store.entries.first(where: { $0.id == "e_qa_multi" })?.seq : nil) {
                                let resolved = TimelineItem.resolveScrollTarget(for: qaSeq, in: visibleItems)
                                if let key = resolved.expandActivityGroupKey,
                                   DuoLaunchFlags.qaJumpSeq == nil || qaSeq != resolved.anchorSeq {
                                    activityExpandTokens[key, default: 0] += 1
                                }
                                scrollTracker.beginProgrammaticJumpToEntry()
                                scrollTracker.isPinnedToBottom = false
                                scrollTracker.savedWasAtBottom = false
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                                    scrollTracker.isPinnedToBottom = false
                                    scrollTracker.savedWasAtBottom = false
                                    proxy.scrollTo(resolved.anchorSeq, anchor: DuoLaunchFlags.qaMultiAttachments ? .top : .bottom)
                                    store.jumpToLedgerSeq = nil
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                                        scrollTracker.isProgrammaticScrolling = false
                                    }
                                }
                                return
                            }
                            #if DEBUG || targetEnvironment(simulator)
                            if DuoLaunchFlags.qaTopic != nil {
                                if DuoLaunchFlags.qaStreamingTopic != nil {
                                    scrollTracker.isPinnedToBottom = true
                                    scrollTracker.savedWasAtBottom = true
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                        proxy.scrollTo(Self.bottomAnchorID, anchor: .bottom)
                                    }
                                    return
                                }
                                if let firstSeam = timelineBlocks.compactMap({ block -> MainTimelineSeam? in
                                    if case .seam(let s) = block { return s }
                                    return nil
                                }).first {
                                    scrollTracker.isPinnedToBottom = false
                                    scrollTracker.savedWasAtBottom = false
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                                        proxy.scrollTo(firstSeam.id, anchor: .top)
                                    }
                                    return
                                }
                            }
                            #endif
                            restoreScrollPositionIfNeeded(proxy: proxy)
                        }
                        .onDisappear {
                            scrollTracker.isTranscriptVisible = false
                            scrollTracker.cancelTasks()
                            scrollTracker.isUserScrolling = false
                            scrollTracker.isProgrammaticScrolling = false
                        }
                        .onChange(of: store.selectedTab) { oldTab, newTab in
                            guard newTab == .main, oldTab != .main else { return }
                            scrollTracker.isTranscriptVisible = true
                            restoreScrollPositionIfNeeded(proxy: proxy)
                        }
                        .onChange(of: store.selectedTopicIds) { _, nextIds in
                            #if DEBUG || targetEnvironment(simulator)
                            if DuoLaunchFlags.qaTopic != nil, !nextIds.isEmpty, DuoLaunchFlags.qaStreamingTopic != nil {
                                scrollTracker.isPinnedToBottom = true
                                scrollTracker.savedWasAtBottom = true
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                    proxy.scrollTo(Self.bottomAnchorID, anchor: .bottom)
                                }
                                return
                            }
                            if DuoLaunchFlags.qaTopic != nil, !nextIds.isEmpty,
                               let firstSeam = timelineBlocks.compactMap({ block -> MainTimelineSeam? in
                                   if case .seam(let s) = block { return s }
                                   return nil
                               }).first {
                                scrollTracker.isPinnedToBottom = false
                                scrollTracker.savedWasAtBottom = false
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                                    proxy.scrollTo(firstSeam.id, anchor: .top)
                                }
                            }
                            #endif
                        }
                        .onChange(of: duoNav.mainScrollToBottomToken) { _, _ in
                            scrollToBottom(proxy: proxy, animated: true)
                        }
                        .onChange(of: store.jumpToLedgerSeq) { _, target in
                            if let target {
                                jumpToEntry(seq: target, proxy: proxy)
                            }
                        }
                        .onChange(of: store.entries.count) { oldCount, newCount in
                            #if canImport(UIKit)
                            let activeTextInput = scrollTracker.scrollViewHandle.hasActiveTextInputDescendant()
                            #else
                            let activeTextInput = false
                            #endif
                            guard MainScrollMetrics.shouldAutoScrollForIncomingEntries(
                                isTranscriptVisible: scrollTracker.isTranscriptVisible,
                                hasTopicFilter: !store.selectedTopicIds.isEmpty,
                                oldCount: oldCount,
                                newCount: newCount,
                                hasJumpTarget: store.jumpToLedgerSeq != nil,
                                isPinnedToBottom: scrollTracker.isPinnedToBottom,
                                hasActiveTextInput: activeTextInput
                            ) else { return }
                            scrollToBottom(proxy: proxy, animated: oldCount > 0, respectActiveTextInput: true)
                        }

                        if !isAtBottom {
                            Button {
                                PitchforkHaptics.light()
                                scrollToBottom(proxy: proxy, animated: true)
                            } label: {
                                Image(systemName: "arrow.down")
                                    .font(.system(size: 15, weight: .bold))
                                    .foregroundStyle(palette.ink)
                                    .frame(width: 40, height: 40)
                                    .background(palette.bgElevated, in: Circle())
                                    .overlay(Circle().strokeBorder(palette.lineStrong, lineWidth: 0.75))
                                    .shadow(color: Color.black.opacity(palette.isDark ? 0.45 : 0.14), radius: 8, y: 2)
                                    .frame(width: 44, height: 44)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .padding(.trailing, trailingPad)
                            .padding(.bottom, 8)
                            .zIndex(10)
                            .accessibilityLabel("Jump to latest")
                            .accessibilityIdentifier("scroll-to-bottom-button")
                            .transition(.opacity.combined(with: .scale(scale: 0.9)))
                        }
                    }
                    .frame(width: viewportWidth, height: transcriptGeo.size.height)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    VStack(spacing: 0) {
                        Rectangle()
                            .fill(palette.line.opacity(0.55))
                            .frame(height: 0.75)
                        AttentionDockView(
                            onDiscuss: { item in
                                store.startDiscussingAttention(id: item.id)
                            },
                            onJumpToSeq: { seq in
                                jumpToEntry(seq: seq, proxy: proxy)
                            }
                        )
                        AboveComposerTray(
                            onOpenWorker: { workerId in
                                duoNav.pushThread(workerId, on: .main)
                            },
                            onOpenTopics: {
                                showTopicDrawer = true
                            }
                        )
                        ComposerView(draftInjection: $draftInjection)
                    }
                    .background(palette.bg)
                    .ignoresSafeArea(.container, edges: isFolded ? .bottom : [])
                    }
                }
                .opacity(store.mainViewMode == .chat ? 1 : 0)
                .allowsHitTesting(store.mainViewMode == .chat)
                .accessibilityHidden(store.mainViewMode != .chat)

                if store.mainViewMode == .ledger {
                    MainLedgerInlineView(searchQuery: searchText) { seq in
                        store.mainViewMode = .chat
                        store.jumpToLedgerSeq = seq
                    }
                }
                }
                }
            }
            .background(palette.bg.ignoresSafeArea())
            #if canImport(UIKit)
            .background(
                TabBarRetapInterceptor(
                    isMainSelected: { store.selectedTab == .main },
                    onMainRetap: {
                        PitchforkHaptics.light()
                        _ = duoNav.handleTabTap(current: store.selectedTab, tapped: .main)
                    }
                )
                .frame(width: 0, height: 0)
                .accessibilityHidden(true)
            )
            #endif
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: MainRoute.self) { route in
                switch route {
                case .thread(let threadId):
                    ThreadDetailView(threadId: threadId, embedded: false, isPushed: true)
                case .library(let libRoute):
                    libraryRouteDestinationView(libRoute)
                        .padding(.trailing, foldedTrailingInset)
                }
            }
            .onAppear {
                if DuoLaunchFlags.qaExpandSeam, let firstSeam = timelineBlocks.compactMap({ block -> MainTimelineSeam? in
                    if case .seam(let s) = block { return s }
                    return nil
                }).first {
                    expandedSeamIds.insert(firstSeam.id)
                }
            }
            .onChange(of: store.selectedTopicIds) { _, nextIds in
                if nextIds.isEmpty {
                    duoNav.showWorkersInMain = false
                }
                expandedSeamIds.removeAll()
                if DuoLaunchFlags.qaExpandSeam, let firstSeam = timelineBlocks.compactMap({ block -> MainTimelineSeam? in
                    if case .seam(let s) = block { return s }
                    return nil
                }).first {
                    expandedSeamIds.insert(firstSeam.id)
                }
            }
            .onChange(of: duoNav.mainSearchOpen) { _, isOpen in
                if !isOpen {
                    searchText = ""
                }
                if posture == .folded && isOpen {
                    duoNav.registerBackAction(id: searchBackActionId, on: .main, label: "Close search", rootOnly: true) {
                        withAnimation(.easeOut(duration: 0.18)) {
                            duoNav.mainSearchOpen = false
                            searchText = ""
                        }
                    }
                } else {
                    duoNav.unregisterBackAction(id: searchBackActionId, on: .main)
                }
            }
            .onChange(of: posture) { _, newPosture in
                if newPosture != .folded {
                    duoNav.unregisterBackAction(id: searchBackActionId, on: .main)
                }
            }
            .sheet(isPresented: $showTopicDrawer) {
                TopicsStatusSheet(onOpenWorker: { workerId in
                    duoNav.pushThread(workerId, on: .main)
                })
            }
        }
    }

    private func currentScrollSnapshot() -> MainScrollSnapshot? {
        #if canImport(UIKit)
        return scrollTracker.scrollViewHandle.liveSnapshot() ?? scrollTracker.lastSnapshot
        #else
        return scrollTracker.lastSnapshot
        #endif
    }

    private func restoreScrollPositionIfNeeded(proxy: ScrollViewProxy) {
        if let target = store.jumpToLedgerSeq {
            jumpToEntry(seq: target, proxy: proxy)
            return
        }
        if !store.selectedTopicIds.isEmpty {
            return
        }
        if scrollTracker.savedWasAtBottom {
            scrollToBottom(proxy: proxy, animated: false)
            return
        }
        guard let offsetY = scrollTracker.lastScrollOffsetY, offsetY > 1 else { return }
        scrollTracker.cancelTasks()
        let gen = scrollTracker.taskGeneration
        scrollTracker.settleTask = Task { @MainActor in
            await Task.yield()
            guard !Task.isCancelled, scrollTracker.taskGeneration == gen, !scrollTracker.savedWasAtBottom else { return }
            #if canImport(UIKit)
            scrollTracker.scrollViewHandle.restoreOffset(y: offsetY)
            #endif
            scrollTracker.settleTask = nil
        }
    }

    private func jumpToEntry(seq: Int, proxy: ScrollViewProxy) {
        let blockItems = timelineBlocks.compactMap { block -> TimelineItem? in
            if case .item(let item) = block { return item }
            return nil
        }
        let resolved = TimelineItem.resolveScrollTarget(for: seq, in: blockItems)
        if let key = resolved.expandActivityGroupKey {
            activityExpandTokens[key, default: 0] += 1
        }
        scrollTracker.beginProgrammaticJumpToEntry()
        let gen = scrollTracker.taskGeneration
        withAnimation(.spring(duration: 0.3)) {
            proxy.scrollTo(resolved.anchorSeq, anchor: .center)
        }
        store.jumpToLedgerSeq = nil
        scrollTracker.settleTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(360))
            guard !Task.isCancelled, scrollTracker.taskGeneration == gen else { return }
            scrollTracker.isProgrammaticScrolling = false
            if let snap = currentScrollSnapshot() {
                scrollTracker.lastSnapshot = snap
                scrollTracker.currentObservedOffsetY = snap.contentOffsetY
                scrollTracker.lastScrollOffsetY = snap.contentOffsetY
                scrollTracker.isPinnedToBottom = snap.nearBottom
                scrollTracker.savedWasAtBottom = snap.nearBottom
                if isAtBottom != snap.nearBottom {
                    withAnimation(.easeOut(duration: 0.16)) {
                        isAtBottom = snap.nearBottom
                    }
                }
            }
            scrollTracker.settleTask = nil
        }
    }

    /// Re-pins the transcript during orientation, container-size, inset, or content reflows
    /// asynchronously outside `onScrollGeometryChange`, driving `ScrollPosition.scrollTo(edge: .bottom)`
    /// so `LazyVStack` always materializes tail rows instead of jumping into blank space.
    private func reanchorToBottom(proxy: ScrollViewProxy) {
        #if canImport(UIKit)
        guard !scrollTracker.scrollViewHandle.isUserInteracting,
              !scrollTracker.scrollViewHandle.hasActiveTextInputDescendant() else { return }
        #endif
        guard let gen = scrollTracker.beginReanchor() else { return }
        scrollTracker.settleTask = Task { @MainActor in
            await Task.yield()
            #if canImport(UIKit)
            let blockedByUser = scrollTracker.scrollViewHandle.isUserInteracting
                || scrollTracker.scrollViewHandle.hasActiveTextInputDescendant()
            #else
            let blockedByUser = false
            #endif
            guard !Task.isCancelled, scrollTracker.taskGeneration == gen, scrollTracker.isPinnedToBottom, !blockedByUser else {
                if scrollTracker.taskGeneration == gen {
                    scrollTracker.isReanchoring = false
                    scrollTracker.isProgrammaticScrolling = false
                    scrollTracker.settleTask = nil
                }
                return
            }
            #if canImport(UIKit)
            if let snap = scrollTracker.scrollViewHandle.liveSnapshot() {
                let needsScroll = MainScrollMetrics.needsProxyScrollToBottom(
                    contentOffsetY: snap.contentOffsetY,
                    contentHeight: snap.contentHeight,
                    topInset: snap.topInset,
                    bottomInset: snap.bottomInset,
                    containerHeight: snap.containerHeight
                )
                let targetY = MainScrollMetrics.clampedBottomOffsetY(
                    contentHeight: snap.contentHeight,
                    topInset: snap.topInset,
                    bottomInset: snap.bottomInset,
                    containerHeight: snap.containerHeight
                )
                if !needsScroll && snap.contentOffsetY <= targetY + MainScrollMetrics.settleTolerance {
                    scrollTracker.lastSnapshot = snap
                    scrollTracker.currentObservedOffsetY = snap.contentOffsetY
                    scrollTracker.lastScrollOffsetY = snap.contentOffsetY
                    scrollTracker.isReanchoring = false
                    scrollTracker.isProgrammaticScrolling = false
                    scrollTracker.settleTask = nil
                    return
                }
            }
            #endif
            scrollPosition.scrollTo(edge: .bottom)
            await convergeToBottom(proxy: proxy, delaysMs: [16, 48, 100, 180], exitOnFirstStablePass: true)
            guard scrollTracker.taskGeneration == gen else { return }
            scrollTracker.isReanchoring = false
            scrollTracker.isProgrammaticScrolling = false
            scrollTracker.settleTask = nil
        }
    }

    private func scrollToBottom(proxy: ScrollViewProxy, animated: Bool, respectActiveTextInput: Bool = false) {
        #if canImport(UIKit)
        if respectActiveTextInput && scrollTracker.scrollViewHandle.hasActiveTextInputDescendant() {
            return
        }
        #endif
        scrollTracker.beginProgrammaticScrollToBottom()
        let gen = scrollTracker.taskGeneration
        if !isAtBottom {
            withAnimation(.easeOut(duration: 0.16)) {
                isAtBottom = true
            }
        }

        let liveSnap = currentScrollSnapshot()
        let jumpImmediately = MainScrollMetrics.shouldJumpWithoutAnimation(
            snapshot: liveSnap,
            animated: animated
        )

        let delaysMs: [Int]
        if animated && !jumpImmediately {
            withAnimation(.easeOut(duration: 0.22)) {
                scrollPosition.scrollTo(edge: .bottom)
            }
            delaysMs = [240, 40, 80]
        } else {
            scrollPosition.scrollTo(edge: .bottom)
            delaysMs = jumpImmediately ? [16, 48, 90, 150, 220] : [16, 48, 100]
        }

        scrollTracker.settleTask = Task { @MainActor in
            await convergeToBottom(proxy: proxy, delaysMs: delaysMs)
            guard scrollTracker.taskGeneration == gen else { return }
            scrollTracker.isProgrammaticScrolling = false
            scrollTracker.settleTask = nil
        }
    }

    /// Iteratively drives `ScrollPosition.scrollTo(edge: .bottom)` for undershoot (so tail rows
    /// settle cleanly) and clamps only UIKit overshoot until live geometry rests at bottom.
    private func convergeToBottom(
        proxy: ScrollViewProxy,
        delaysMs: [Int],
        exitOnFirstStablePass: Bool = false
    ) async {
        let requiredStablePasses = exitOnFirstStablePass ? 1 : 2
        var stablePasses = 0
        for delay in delaysMs {
            if delay > 0 {
                try? await Task.sleep(for: .milliseconds(delay))
            }
            guard !Task.isCancelled, scrollTracker.isPinnedToBottom, !scrollTracker.isUserScrolling else {
                return
            }
            #if canImport(UIKit)
            guard !scrollTracker.scrollViewHandle.isUserInteracting,
                  !scrollTracker.scrollViewHandle.hasActiveTextInputDescendant() else { return }
            guard let snap = scrollTracker.scrollViewHandle.liveSnapshot() else {
                scrollPosition.scrollTo(edge: .bottom)
                continue
            }
            if MainScrollMetrics.needsProxyScrollToBottom(
                contentOffsetY: snap.contentOffsetY,
                contentHeight: snap.contentHeight,
                topInset: snap.topInset,
                bottomInset: snap.bottomInset,
                containerHeight: snap.containerHeight
            ) {
                stablePasses = 0
                scrollPosition.scrollTo(edge: .bottom)
            } else if scrollTracker.scrollViewHandle.clampOvershootIfNeeded() {
                stablePasses = 0
            } else {
                stablePasses += 1
                scrollTracker.lastSnapshot = snap
                scrollTracker.currentObservedOffsetY = snap.contentOffsetY
                scrollTracker.lastScrollOffsetY = snap.contentOffsetY
                store.markMainSeen()
                if stablePasses >= requiredStablePasses {
                    return
                }
            }
            #else
            scrollPosition.scrollTo(edge: .bottom)
            #endif
        }
    }

    private static func rowTopSpacing(after previous: TimelineItem.Kind?, before current: TimelineItem.Kind) -> CGFloat {
        guard let previous else { return 0 }
        let prevCompact = previous == .activityGroup || previous == .quietUpdate
        let currCompact = current == .activityGroup || current == .quietUpdate
        if prevCompact && currCompact { return 2 }
        // Assistant action bar already provides quiet bottom padding before a trailing drawer.
        if previous == .assistant && currCompact { return 2 }
        if prevCompact || currCompact { return 6 }
        return 10
    }

    private var interleavedReplyIds: Set<String> {
        let base = store.timelineItems
        var ids = Set<String>()
        for (index, item) in base.enumerated() where isInterleavedReply(item: item, at: index, in: base) {
            ids.insert(item.id)
        }
        return ids
    }

    private var visibleItems: [TimelineItem] {
        let base = store.timelineItems
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return base }
        return base.filter {
            $0.text.lowercased().contains(q)
                || ($0.threadTitle?.lowercased().contains(q) ?? false)
                || ($0.topicTitle?.lowercased().contains(q) ?? false)
                || $0.activityEntries.contains { entry in
                    entry.title.lowercased().contains(q)
                        || entry.detail.lowercased().contains(q)
                        || (entry.topicTitle?.lowercased().contains(q) ?? false)
                        || entry.wikiPaths.contains { $0.lowercased().contains(q) }
                }
        }
    }

    private var timelineBlocks: [MainTimelineBlock] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let baseUnfiltered = store.unfilteredTimelineItems
        if !q.isEmpty {
            return visibleItems.map { .item($0) }
        }
        guard !store.selectedTopicIds.isEmpty else {
            return baseUnfiltered.map { .item($0) }
        }
        let topicIdSet = Set(store.selectedTopicIds)
        let topicThreads = Set(store.topics.filter { topicIdSet.contains($0.id) }.flatMap(\.threadIds))
        let topicsMap = Dictionary(store.topics.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        return MainSeamBuilder.build(
            items: baseUnfiltered,
            topicIds: topicIdSet,
            topicThreadIds: topicThreads,
            topicsById: topicsMap
        )
    }

    private var headerBar: some View {
        let activeTopic = store.activeTopic
        let isFolded = posture == .folded
        let trailingPad: CGFloat = foldedTrailingInset > 0 ? foldedTrailingInset : 14
        return HStack(spacing: 8) {
            if !isFolded {
                if let activeTopic {
                    HStack(spacing: 6) {
                        Text("Main /")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(palette.inkMuted)
                        Circle()
                            .fill(topicDotColor(activeTopic))
                            .frame(width: 6.5, height: 6.5)
                        Text(activeTopic.title)
                            .font(.headline.weight(.semibold))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                    }
                } else {
                    Text("Main")
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(palette.ink)
                }
            }

            if !posture.splitsWorkbench {
                Button {
                    PitchforkHaptics.light()
                    duoNav.showProjectsSheet = true
                } label: {
                    Image(systemName: "folder")
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(store.activeTopicId != nil ? palette.accent : palette.inkSecondary)
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Projects")
            }

            Spacer(minLength: isFolded ? 4 : 8)

            Picker("View", selection: Binding(
                get: { store.mainViewMode },
                set: { store.mainViewMode = $0 }
            )) {
                ForEach(MainViewMode.allCases) { mode in
                    Text(mode.label).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .frame(width: isFolded ? 112 : 132)
            .accessibilityIdentifier("main-view-mode-toggle")

            Button {
                withAnimation(.easeOut(duration: 0.18)) {
                    duoNav.mainSearchOpen.toggle()
                    if !duoNav.mainSearchOpen { searchText = "" }
                }
            } label: {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(duoNav.mainSearchOpen ? palette.accent : palette.inkSecondary)
                    .frame(width: 30, height: 30)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search Main")

            if isFolded {
                DuoOverflowLibraryMenu { route in
                    duoNav.pushLibrary(route, on: .main)
                }
            }

            if store.connectionState != .connected && store.connectionState != .demo {
                Button {
                    store.showHostSheet = true
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(statusDotColor)
                            .frame(width: 6, height: 6)
                        Text(connectionBadgeLabel)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 5)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Connection info")
            }

            if posture.splitsWorkbench && !store.workbenchOpen {
                Button {
                    PitchforkHaptics.light()
                    withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                        store.workbenchOpen = true
                    }
                } label: {
                    Image(systemName: store.workbenchOnLeft ? "sidebar.left" : "sidebar.right")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open Workbench")
            }
        }
        .padding(.leading, isFolded ? 96 : 14)
        .padding(.trailing, trailingPad)
        .padding(.top, isFolded ? 8 : 6)
        .padding(.bottom, 6)
        .background(palette.bg)
    }

    private func topicDotColor(_ topic: Topic) -> Color {
        switch DuoTopicRailBuilder.resolveDotState(
            topic: topic,
            hasNeedsReply: store.topicHasNeedsReply(topic.id),
            isRunning: false
        ) {
        case .moving: return palette.accent
        case .waiting: return palette.warning
        case .cruise: return palette.positive
        case .resting: return palette.inkMuted.opacity(0.65)
        }
    }

    private var foldedConnectionBanner: some View {
        Button {
            store.showHostSheet = true
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusDotColor)
                    .frame(width: 6, height: 6)
                Text(connectionBadgeLabel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                Spacer()
                Text("Connect")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.accent)
            }
            .padding(.leading, 12)
            .padding(.trailing, foldedTrailingInset > 0 ? foldedTrailingInset : (posture == .folded ? 2 : 12))
            .padding(.vertical, 6)
            .background(palette.surface)
            .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Connection info")
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
            TextField("Filter messages, topics, workers…", text: $searchText)
                .font(.subheadline)
                .foregroundStyle(palette.ink)
                .textInputAutocapitalization(.never)
            if !searchText.isEmpty {
                Button { searchText = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(palette.inkMuted)
                }
                .buttonStyle(.plain)
            }
            if posture == .folded {
                Button("Done") {
                    withAnimation(.easeOut(duration: 0.18)) {
                        duoNav.mainSearchOpen = false
                        searchText = ""
                    }
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.accent)
                .buttonStyle(.plain)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, foldedTrailingInset > 0 ? foldedTrailingInset : 12)
        .padding(.vertical, 8)
        .background(palette.surface)
        .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
    }

    private var unreadBoundaryId: String? {
        firstUnreadEntryId(entries: visibleItems, sinceYouLeftSeq: store.statusBoard.sinceYouLeftSeq)
    }

    private var unreadSinceLeftTimeLabel: String? {
        guard let raw = store.statusBoard.sinceYouLeftAt?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else { return nil }
        let clock = PitchforkTime.clockLabel(raw)
        if !clock.isEmpty { return clock }
        let age = PitchforkTime.compactAge(since: raw)
        return age.isEmpty ? nil : age
    }

    private var unreadHairline: some View {
        HStack(spacing: 8) {
            Rectangle()
                .fill(palette.accent.opacity(0.45))
                .frame(height: 0.75)

            HStack(spacing: 5) {
                Text("New since you left")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)

                if let timeLabel = unreadSinceLeftTimeLabel {
                    Text("· \(timeLabel)")
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }

                Button {
                    PitchforkHaptics.light()
                    withAnimation(.easeOut(duration: 0.16)) {
                        store.markCaughtUp()
                    }
                } label: {
                    Text("Catch up")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.inkSecondary)
                        .padding(.leading, 3)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .accessibilityLabel("Catch up and clear unread marker")
            }

            Rectangle()
                .fill(palette.accent.opacity(0.45))
                .frame(height: 0.75)
        }
        .padding(.vertical, 6)
    }

    private var connectionBadgeLabel: String {
        switch store.connectionState {
        case .connected: return "Live"
        case .connecting: return "Reconnecting"
        case .demo: return "Demo"
        case .disconnected: return "Offline"
        }
    }

    private var statusDotColor: Color {
        switch store.connectionState {
        case .connected: return palette.positive
        case .connecting: return palette.warning
        case .demo: return palette.accent
        case .disconnected: return palette.danger
        }
    }
}

// MARK: - Timeline Rows

struct TimelineRowView: View, Equatable {
    nonisolated static func == (lhs: TimelineRowView, rhs: TimelineRowView) -> Bool {
        lhs.item == rhs.item
            && lhs.isInterleaved == rhs.isInterleaved
            && lhs.showBtw == rhs.showBtw
            && lhs.isTrailingGroup == rhs.isTrailingGroup
            && lhs.activityExpandToken == rhs.activityExpandToken
    }

    let item: TimelineItem
    var isInterleaved: Bool = false
    var showBtw: Bool = false
    var isTrailingGroup: Bool = false
    var activityExpandToken: Int = 0
    var onDraft: ((String) -> Void)? = nil
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.shellPosture) private var posture
    @State private var showToolTrace = false
    @State private var copiedFeedback = false

    var body: some View {
        VStack(alignment: item.kind == .user ? .trailing : .leading, spacing: 5) {
            if item.showTopicPill, let title = item.topicTitle, let tid = item.topicId {
                Button {
                    PitchforkHaptics.light()
                    store.activeTopicId = tid
                } label: {
                    HStack(spacing: 3) {
                        Text("#")
                            .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(palette.inkMuted.opacity(0.75))
                        Text(title)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.inkMuted)
                    }
                    .padding(.vertical, 1)
                }
                .buttonStyle(.plain)
            }

            switch item.kind {
            case .user:
                userBubble
            case .assistant:
                assistantBlock
            case .quietUpdate:
                QuietUpdateRowView(item: item)
            case .activityGroup:
                ActivityGroupRowView(item: item, isTrailingGroup: isTrailingGroup, autoExpandToken: activityExpandToken)
            case .approval:
                approvalLogRow
            case .attention:
                let matchedOpen = item.attentionId.flatMap { aid in
                    store.attentionItems.first(where: { $0.id == aid })
                }
                AttentionAnchorCardView(
                    item: matchedOpen,
                    timelineItem: item,
                    onFocusDock: { aid in
                        store.activeAttentionId = aid
                    }
                )
            case .threadFork, .threadLand, .threadDiscard, .wikiCommit:
                // `TimelineItem.build` always folds operational rows into `.activityGroup`.
                EmptyView()
            }
        }
        .frame(maxWidth: .infinity, alignment: item.kind == .user ? .trailing : .leading)
    }

    private var userBubble: some View {
        let matchedEntry = store.entries.first(where: { $0.id == item.entryId })
        let replyAction = {
            if let matchedEntry {
                store.addQuotePill(for: matchedEntry, snippet: nil)
            }
        }
        let quoteSelectionAction: (String) -> Void = { snippet in
            if let matchedEntry {
                store.addQuotePill(for: matchedEntry, snippet: snippet)
            }
        }
        let reactSelectionAction: (EmojiReactionItem, String) -> Void = { reaction, snippet in
            if let matchedEntry {
                store.addReactionPill(for: matchedEntry, reaction: reaction, snippet: snippet)
            }
        }
        let selectionReactions = store.settings.showReactionsInSelectionMenu ? store.settings.parsedEmojiReactions : []
        let bodySize = max(13, ShellPanes.bodyPointSize(dynamicTypeSize) - 2)
        let paletteSig = palette.isDark ? "dark" : "light"
        let hasAttachments = !item.attachmentBlobs.isEmpty
        let showTextBubble = AttachmentBubbleRules.shouldShowTextBubble(
            text: item.text,
            attachmentBlobs: item.attachmentBlobs
        )
        let parsedParts = ComposerPillSerialization.parseUserMessageParts(item.text)
        let hasStructuredParts = parsedParts.contains { part in
            if case .text = part { return false }
            return true
        }
        return VStack(alignment: .trailing, spacing: 5) {
            if !hasStructuredParts, let preview = item.replyPreview {
                replyTether(preview: preview, seq: item.replyToSeq)
            }
            if hasAttachments {
                AttachmentStripView(
                    hashes: item.attachmentBlobs,
                    alignment: .trailing,
                    largeLayout: posture.splitsWorkbench
                )
            }
            if showTextBubble {
                VStack(alignment: .leading, spacing: 6) {
                    if hasStructuredParts {
                        ForEach(parsedParts) { part in
                            switch part {
                            case .quote(_, let seq, let snippet, let emojiReaction):
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(alignment: .top, spacing: 5) {
                                        if let seq {
                                            Text("#\(String(seq))")
                                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                                .foregroundStyle(palette.inkSecondary)
                                        }
                                        Text(snippet)
                                            .font(.caption)
                                            .foregroundStyle(palette.inkSecondary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    if let emojiReaction {
                                        Text(emojiReaction)
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(palette.userBubbleInk)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(palette.isDark ? Color.white.opacity(0.06) : Color.black.opacity(0.045), in: RoundedRectangle(cornerRadius: 7))
                            case .reaction(_, let seq, let text):
                                HStack(spacing: 4) {
                                    Text(text)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.userBubbleInk)
                                    if let seq {
                                        Text("#\(String(seq))")
                                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                                            .foregroundStyle(palette.inkSecondary)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(palette.accentSoft, in: Capsule())
                            case .text(let key, let text):
                                #if canImport(UIKit)
                                SelectableTextView(
                                    text: text,
                                    font: UIFont.systemFont(ofSize: bodySize, weight: .regular),
                                    textColor: UIColor(palette.userBubbleInk),
                                    lineSpacing: 2.0,
                                    wrapsLines: true,
                                    fillsProposedWidth: false,
                                    dataDetectorTypes: .link,
                                    tintColor: UIColor(palette.accent),
                                    contentKey: "\(paletteSig)|\(Int((bodySize * 10).rounded()))|user|\(item.entryId)|\(key)|\(text)",
                                    onReply: replyAction,
                                    onCopyAll: {
                                        UIPasteboard.general.string = item.text
                                        PitchforkHaptics.light()
                                    },
                                    onQuoteSelection: quoteSelectionAction,
                                    onReactSelection: reactSelectionAction,
                                    quickReactions: selectionReactions
                                )
                                #else
                                Text(text)
                                    .font(.subheadline)
                                    .foregroundStyle(palette.userBubbleInk)
                                #endif
                            }
                        }
                    } else {
                        #if canImport(UIKit)
                        SelectableTextView(
                            text: item.text,
                            font: UIFont.systemFont(ofSize: bodySize, weight: .regular),
                            textColor: UIColor(palette.userBubbleInk),
                            lineSpacing: 2.0,
                            wrapsLines: true,
                            fillsProposedWidth: false,
                            dataDetectorTypes: .link,
                            tintColor: UIColor(palette.accent),
                            contentKey: "\(paletteSig)|\(Int((bodySize * 10).rounded()))|user|\(item.entryId)|\(item.text)",
                            onReply: replyAction,
                            onCopyAll: {
                                UIPasteboard.general.string = item.text
                                PitchforkHaptics.light()
                            },
                            onQuoteSelection: quoteSelectionAction,
                            onReactSelection: reactSelectionAction,
                            quickReactions: selectionReactions
                        )
                        #else
                        Text(item.text)
                            .font(.subheadline)
                            .foregroundStyle(palette.userBubbleInk)
                        #endif
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(palette.userBubble, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                        .strokeBorder(palette.userBubbleBorder, lineWidth: 1)
                )
            }
        }
        .swipeToReply(action: replyAction)
        .frame(maxWidth: (posture.largeType || posture.splitsWorkbench) ? 520 : 320, alignment: .trailing)
    }

    @ViewBuilder
    private var assistantBlock: some View {
        let anchor = isInterleaved ? quotedReplyAnchor(for: item, entries: store.entries) : nil
        let parsed = MarkdownRenderCache.shared.parsedNextDocument(for: item.text)
        let askParsed = AskDirective.extract(from: parsed.cleanMarkdown)
        let displayMarkdown = askParsed.cleanMarkdown
        let hasTrace = !item.toolCalls.isEmpty || item.traceRef != nil
        let matchedEntry = store.entries.first(where: { $0.id == item.entryId })
        let hasMatchingOpenAttention: Bool = {
            guard let ask = askParsed.ask else { return false }
            return AskDirective.shouldSuppressForAttention(
                ask: ask,
                entryId: matchedEntry?.id,
                attentionItems: store.attentionItems
            )
        }()
        let replyAction = {
            if let matchedEntry {
                store.addQuotePill(for: matchedEntry, snippet: nil)
            }
        }
        let quoteSelectionAction: (String) -> Void = { snippet in
            if let matchedEntry {
                store.addQuotePill(for: matchedEntry, snippet: snippet)
            }
        }
        let reactSelectionAction: (EmojiReactionItem, String) -> Void = { reaction, snippet in
            if let matchedEntry {
                store.addReactionPill(for: matchedEntry, reaction: reaction, snippet: snippet)
            }
        }
        let selectionReactions = store.settings.showReactionsInSelectionMenu ? store.settings.parsedEmojiReactions : []
        let barReactions = store.settings.showReactionsInAssistantBar ? store.settings.parsedEmojiReactions : []
        let copyAction: () -> Void = {
            #if canImport(UIKit)
            UIPasteboard.general.string = displayMarkdown
            PitchforkHaptics.light()
            copiedFeedback = true
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(1.5))
                copiedFeedback = false
            }
            #endif
        }
        let content = VStack(alignment: .leading, spacing: 6) {
            if let anchor {
                concurrentAnchor(anchor: anchor, isLive: false)
            } else if let preview = item.replyPreview {
                replyTether(preview: preview, seq: item.replyToSeq)
            }

            if ChatTimelineDeclutter.shouldShowToolTombstone(for: item), hasTrace {
                ToolTombstoneView(seq: item.seq, inlineTools: item.toolCalls, hasTraceRef: item.traceRef != nil)
            }

            MarkdownTextView(
                markdown: displayMarkdown,
                onOpenPage: { pageId, pageTitle in
                    if posture.splitsWorkbench {
                        withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                            store.workbenchTab = .library
                            store.workbenchOpen = true
                        }
                    } else {
                        store.selectedTab = .library
                    }
                    let route = LibraryRoute.pageDetail(id: pageId, title: pageTitle)
                    if duoNav.libraryPath.last != route {
                        duoNav.push(route)
                    }
                },
                onOpenDesign: { designId, designTitle, screenId in
                    let route = LibraryRoute.designDetail(id: designId, title: designTitle, screenId: screenId)
                    if posture.splitsWorkbench {
                        withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                            store.workbenchTab = .library
                            store.workbenchOpen = true
                        }
                        if duoNav.libraryPath.last != route {
                            duoNav.libraryPath.append(route)
                        }
                    } else {
                        store.selectedTab = .library
                        if duoNav.libraryPath.last != route {
                            duoNav.push(route)
                        }
                    }
                },
                onReply: replyAction,
                onCopyAll: copyAction,
                onQuoteSelection: quoteSelectionAction,
                onReactSelection: reactSelectionAction,
                quickReactions: selectionReactions,
                sourceEntryId: item.entryId,
                sourceSeq: item.seq
            )
            .equatable()

            if let ask = askParsed.ask, !hasMatchingOpenAttention {
                AskDirectiveCardView(directive: ask) { option in
                    onDraft?(option.label)
                }
            }

            if showBtw,
               store.settings.showWhatNextCards,
               let directive = parsed.nextDirective,
               !directive.notes.isEmpty {
                WhatNextCardView(directive: directive, showActions: false) { draft in
                    onDraft?(draft)
                }
            }

            // Quiet inline actions keep Reply, Copy, Tool trace, and Quick Reactions one tap away
            // with comfortable thumb-sized hit areas (>=44pt height) and zero competing .contextMenu.
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    Button(action: replyAction) {
                        Image(systemName: "arrowshape.turn.up.left")
                            .font(.system(size: 14.5, weight: .medium))
                            .foregroundStyle(palette.inkSecondary.opacity(0.9))
                            .frame(minWidth: 40, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Reply")

                    Button(action: copyAction) {
                        Image(systemName: copiedFeedback ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 14.5, weight: .medium))
                            .foregroundStyle(copiedFeedback ? palette.positive : palette.inkSecondary.opacity(0.9))
                            .frame(minWidth: 40, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(copiedFeedback ? "Copied" : "Copy message")

                    if hasTrace {
                        Button {
                            showToolTrace = true
                        } label: {
                            Image(systemName: "wrench.and.screwdriver")
                                .font(.system(size: 14.5, weight: .medium))
                                .foregroundStyle(palette.inkSecondary.opacity(0.9))
                                .frame(minWidth: 40, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Tool trace")
                    }

                    if !barReactions.isEmpty, let matchedEntry {
                        Rectangle()
                            .fill(palette.line)
                            .frame(width: 1, height: 18)
                            .padding(.horizontal, 4)

                        ForEach(barReactions) { reaction in
                            Button {
                                PitchforkHaptics.light()
                                store.addReactionPill(for: matchedEntry, reaction: reaction)
                            } label: {
                                Text(reaction.emoji)
                                    .font(.system(size: 17))
                                    .frame(minWidth: 40, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(reaction.tooltip(context: "reply to #\(String(item.seq))"))
                        }
                    }
                }
            }
            .padding(.top, 1)
        }
        .swipeToReply(action: replyAction)
        .sheet(isPresented: $showToolTrace) {
            ToolTraceSheet(seq: item.seq, inlineTools: item.toolCalls, hasTraceRef: item.traceRef != nil)
        }

        content
            .padding(.vertical, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func concurrentAnchor(anchor: ReplyAnchor, isLive: Bool) -> some View {
        ConcurrentReplyAnchorChip(anchor: anchor, isLive: isLive) {
            store.jumpToLedgerSeq = anchor.seq
        }
    }

    private func replyTether(preview: String, seq: Int?) -> some View {
        Button {
            if let seq { store.jumpToLedgerSeq = seq }
        } label: {
            HStack(spacing: 4) {
                Text("↩")
                    .font(.caption2.weight(.semibold))
                Text(preview)
                    .font(.caption2)
                    .lineLimit(1)
            }
            .foregroundStyle(palette.inkMuted)
            .padding(.vertical, 1)
        }
        .buttonStyle(.plain)
    }

    private var approvalLogRow: some View {
        let lower = item.approvalStatus?.lowercased() ?? ""
        let tint: Color = {
            if lower.contains("allow") || lower.contains("approv") { return palette.positive }
            if lower.contains("deny") || lower.contains("reject") || lower.contains("fail") { return palette.danger }
            return palette.inkSecondary
        }()
        return HStack(spacing: 7) {
            Circle()
                .fill(tint)
                .frame(width: 5.5, height: 5.5)
            Text(item.text)
                .font(.caption)
                .foregroundStyle(palette.inkSecondary)
                .lineLimit(1)
            Spacer(minLength: 4)
            if let status = item.approvalStatus {
                Text(status)
                    .font(.caption)
                    .foregroundStyle(tint)
            }
        }
        .frame(minHeight: 44)
    }
}

// MARK: - Compact 1-Line Worker Activity Strip & Inline Peek

struct WorkerActivityStripState: Equatable, Sendable {
    let verb: String
    let title: String
    let timeLabel: String
    let subWorkerLabel: String?
    let statusTag: String?
    let isAttentionState: Bool
    let isCriticalAttention: Bool
    let hasDetails: Bool
    let canPeek: Bool

    /// Every worker state starts collapsed to the same clean 1-line strip in Main chat
    /// so zero transcript requests fire until the user explicitly expands a strip.
    var startsCollapsed: Bool { true }
    var canExpand: Bool { canPeek || hasDetails }

    static func subWorkerCountLabel(_ count: Int) -> String? {
        guard count > 0 else { return nil }
        return count == 1 ? "1 sub-worker" : "\(count) sub-workers"
    }

    static func build(
        item: TimelineItem,
        liveStatus: ThreadStatus?,
        thread: ThreadSummary? = nil,
        childCount: Int = 0
    ) -> WorkerActivityStripState {
        let verb: String
        let statusTag: String?
        let isAttentionState: Bool
        let isCriticalAttention: Bool

        switch item.kind {
        case .threadFork:
            switch liveStatus {
            case .waitingApproval, .waitingHuman:
                verb = "Needs you"
                statusTag = "Needs you"
                isAttentionState = true
                isCriticalAttention = true
            case .readyToLand:
                verb = "Ready"
                statusTag = "Ready"
                isAttentionState = true
                isCriticalAttention = false
            case .failed, .interrupted:
                verb = "Failed"
                statusTag = "Failed"
                isAttentionState = true
                isCriticalAttention = true
            case .landed:
                verb = "Landed"
                statusTag = nil
                isAttentionState = false
                isCriticalAttention = false
            case .discarded:
                verb = "Discarded"
                statusTag = nil
                isAttentionState = false
                isCriticalAttention = false
            case .waitingChildren:
                verb = "Waiting"
                statusTag = nil
                isAttentionState = false
                isCriticalAttention = false
            case .active:
                verb = "Running"
                statusTag = nil
                isAttentionState = false
                isCriticalAttention = false
            case nil:
                verb = "Started"
                statusTag = nil
                isAttentionState = false
                isCriticalAttention = false
            }
        case .threadLand:
            verb = "Landed"
            statusTag = nil
            isAttentionState = false
            isCriticalAttention = false
        default:
            verb = "Discarded"
            statusTag = nil
            isAttentionState = false
            isCriticalAttention = false
        }

        let trimmedTitle = item.threadTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let cleanTitle = trimmedTitle.isEmpty ? "Worker" : trimmedTitle
        let hasDetails = !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasThreadId = !(item.threadId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let compactDuration = thread.flatMap { WorkerStatsSummary.finishedDurationLabel(for: $0) }
        let subWorkerLabel = Self.subWorkerCountLabel(childCount)
        let metadataParts = [subWorkerLabel, compactDuration, item.timeLabel.isEmpty ? nil : item.timeLabel].compactMap { $0 }
        let combinedTimeLabel = metadataParts.joined(separator: " · ")

        return WorkerActivityStripState(
            verb: verb,
            title: cleanTitle,
            timeLabel: combinedTimeLabel,
            subWorkerLabel: subWorkerLabel,
            statusTag: statusTag,
            isAttentionState: isAttentionState,
            isCriticalAttention: isCriticalAttention,
            hasDetails: hasDetails,
            canPeek: hasThreadId
        )
    }

    static func resolvedExpanded(userOverride: Bool?, startsCollapsed: Bool) -> Bool {
        userOverride ?? !startsCollapsed
    }
}

func workerPeekMaxHeight(posture: ShellPosture, sizeClass: UserInterfaceSizeClass?) -> CGFloat {
    (posture.splitsWorkbench || posture.largeType || sizeClass == .regular) ? 440 : 360
}

/// Quiet closed disclosure hiding a Worker's initial raw `supervisor` assignment prompt.
struct AssignmentPromptDisclosure: View {
    let text: String
    var onOpenPage: ((String, String) -> Void)? = nil
    var onOpenDesign: ((String, String, String?) -> Void)? = nil

    @Environment(\.palette) private var palette
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                PitchforkHaptics.light()
                withAnimation(.easeOut(duration: 0.16)) {
                    expanded.toggle()
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .semibold))
                    Text("Assignment prompt")
                        .font(.caption2.weight(.medium))
                }
                .foregroundStyle(palette.inkMuted)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(expanded ? "Hide assignment prompt" : "Show assignment prompt")
            .accessibilityIdentifier("assignment-prompt-toggle")

            if expanded {
                MarkdownTextView(
                    markdown: text,
                    onOpenPage: onOpenPage,
                    onOpenDesign: onOpenDesign
                )
                .padding(.top, 2)
                .padding(.bottom, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .transition(.opacity)
            }
        }
    }
}

struct WorkerTranscriptPeekState: Equatable, Sendable {
    struct ToolStep: Equatable, Sendable, Identifiable {
        let id: String
        let row: ResolvedToolRow
        let ok: Bool
    }

    enum TranscriptEntry: Equatable, Sendable, Identifiable {
        case toolGroup(id: String, steps: [ToolStep])
        case message(id: String, markdown: String, isSupervisorSteer: Bool)

        var id: String {
            switch self {
            case .toolGroup(let id, _): return "tools-\(id)"
            case .message(let id, _, _): return "msg-\(id)"
            }
        }
    }

    static let defaultMaxToolSteps = 6
    static let maxMessageLength = 320
    static let maxMarkdownLength = 4_000
    static let maxTranscriptEntries = 24

    let goal: String?
    let assignmentPrompt: String?
    let toolSteps: [ToolStep]
    let totalToolStepCount: Int
    let latestMessage: String?
    let latestMessageMarkdown: String?
    let entries: [TranscriptEntry]
    let isFallbackSummary: Bool

    var isEmpty: Bool {
        goal == nil && assignmentPrompt == nil && toolSteps.isEmpty && latestMessage == nil && entries.isEmpty
    }

    /// Separates the initial raw `supervisor` assignment prompt for non-interactive Workers
    /// while leaving interactive human Branch prompts and later steer messages intact.
    static func splitInitialAssignmentPrompt(
        from events: [ThreadEvent],
        isInteractiveBranch: Bool
    ) -> (prompt: ThreadEvent?, remaining: [ThreadEvent]) {
        guard !isInteractiveBranch else {
            return (prompt: nil, remaining: events)
        }
        for (index, event) in events.enumerated() {
            if event.kind == "tool_call" || event.kind == "tool_result" {
                return (prompt: nil, remaining: events)
            }
            if event.kind == "message" || event.kind == "final" {
                let text = (event.text ?? event.message)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if text.isEmpty { continue }
                if event.kind == "message" && event.actor == "supervisor" {
                    var remaining = events
                    remaining.remove(at: index)
                    return (prompt: event, remaining: remaining)
                }
                return (prompt: nil, remaining: events)
            }
        }
        return (prompt: nil, remaining: events)
    }

    static func build(
        item: TimelineItem,
        thread: ThreadSummary?,
        detail: ThreadDetailResponse?,
        entities: ToolEntityIndex,
        maxToolSteps: Int = defaultMaxToolSteps
    ) -> WorkerTranscriptPeekState {
        let rawGoal = [
            item.threadGoal,
            thread?.goal,
            detail?.thread?.goal,
            item.kind == .threadFork ? item.text : nil,
        ]
        .compactMap { $0 }
        .compactMap { sanitizedPeekText($0, maxLength: 180) }
        .first

        let isInteractive = thread?.isInteractiveBranch ?? detail?.thread?.isInteractiveBranch ?? false
        let events = detail?.events ?? []
        let split = splitInitialAssignmentPrompt(from: events, isInteractiveBranch: isInteractive)
        let assignmentPrompt = split.prompt
            .flatMap { ($0.text ?? $0.message)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }

        let liveEvents = split.remaining

        // Deduplicate paired tool_call / tool_result entries sharing a callId,
        // preferring tool_result so completion status and summary win.
        var orderedSteps: [(key: String, event: ThreadEvent)] = []
        var indexByCallId: [String: Int] = [:]
        for event in liveEvents where (event.kind == "tool_result" || event.kind == "tool_call") && event.tool != nil {
            let callId = event.callId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !callId.isEmpty, let existingIdx = indexByCallId[callId] {
                if event.kind == "tool_result" || orderedSteps[existingIdx].event.kind != "tool_result" {
                    orderedSteps[existingIdx] = (key: callId, event: event)
                }
            } else {
                let stepKey = callId.isEmpty ? event.id : callId
                if !callId.isEmpty { indexByCallId[callId] = orderedSteps.count }
                orderedSteps.append((key: stepKey, event: event))
            }
        }

        let resolvedStepByKey: [String: ToolStep] = orderedSteps.reduce(into: [:]) { acc, pair in
            guard let toolName = pair.event.tool else { return }
            let row = ToolFormatter.resolveRow(
                name: toolName,
                label: nil,
                summary: pair.event.summary,
                durationMs: nil,
                entities: entities
            )
            acc[pair.key] = ToolStep(id: pair.key, row: row, ok: pair.event.ok != false)
        }

        let totalToolStepCount = orderedSteps.count
        let keptStepKeys = Set(orderedSteps.suffix(max(0, maxToolSteps)).map(\.key))
        let recentSteps = orderedSteps.suffix(max(0, maxToolSteps)).compactMap { resolvedStepByKey[$0.key] }

        // Build chronological mini-transcript grouping consecutive deduped tool steps.
        var rawEntries: [TranscriptEntry] = []
        var seenStepKeys = Set<String>()
        var pendingGroupId: String?
        var pendingGroupSteps: [ToolStep] = []

        func flushToolGroup() {
            guard !pendingGroupSteps.isEmpty, let groupId = pendingGroupId else { return }
            rawEntries.append(.toolGroup(id: groupId, steps: pendingGroupSteps))
            pendingGroupId = nil
            pendingGroupSteps.removeAll(keepingCapacity: true)
        }

        var hasAssistantMessage = false
        for event in liveEvents {
            if (event.kind == "tool_result" || event.kind == "tool_call") && event.tool != nil {
                let callId = event.callId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let stepKey = callId.isEmpty ? event.id : callId
                guard !seenStepKeys.contains(stepKey), keptStepKeys.contains(stepKey), let step = resolvedStepByKey[stepKey] else {
                    continue
                }
                seenStepKeys.insert(stepKey)
                if pendingGroupId == nil {
                    pendingGroupId = step.id
                }
                pendingGroupSteps.append(step)
                continue
            }

            guard event.kind == "message" || event.kind == "final" || event.actor == "assistant" else {
                continue
            }
            guard event.actor != "human" else { continue }
            let rawText = (event.text ?? event.message)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !rawText.isEmpty else { continue }

            let isSteer = event.actor == "supervisor"
            guard let markdown = sanitizedPeekMarkdown(rawText, maxLength: maxMarkdownLength) else {
                continue
            }
            if !isSteer,
               let goal = rawGoal,
               let plain = sanitizedPeekText(rawText, maxLength: maxMessageLength),
               goal.caseInsensitiveCompare(plain) == .orderedSame {
                continue
            }

            flushToolGroup()
            if !isSteer {
                hasAssistantMessage = true
            }
            rawEntries.append(.message(id: event.id, markdown: markdown, isSupervisorSteer: isSteer))
        }
        flushToolGroup()

        let latestAssistantEvent = liveEvents
            .reversed()
            .first { event in
                guard event.actor != "human", event.actor != "supervisor" else { return false }
                let isMsg = event.kind == "message" || event.kind == "final" || event.actor == "assistant"
                guard isMsg else { return false }
                let text = (event.text ?? event.message)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return !text.isEmpty
            }

        let latestEventText = latestAssistantEvent.flatMap { sanitizedPeekText($0.text ?? $0.message ?? "", maxLength: maxMessageLength) }
        let latestEventMarkdown = latestAssistantEvent.flatMap { sanitizedPeekMarkdown($0.text ?? $0.message ?? "", maxLength: maxMarkdownLength) }

        var isFallback = false
        var latestMessage = latestEventText
        var latestMessageMarkdown = latestEventMarkdown
        if latestMessage == nil {
            let fallbacks: [String?] = [
                detail?.finalMessage?.text,
                thread?.landSummary,
                detail?.thread?.landSummary,
                (item.kind == .threadLand || item.kind == .threadDiscard) ? item.text : nil,
            ]
            if let rawFallback = fallbacks.compactMap({ $0 }).first(where: { sanitizedPeekText($0, maxLength: maxMessageLength) != nil }),
               let plainFallback = sanitizedPeekText(rawFallback, maxLength: maxMessageLength) {
                latestMessage = plainFallback
                latestMessageMarkdown = sanitizedPeekMarkdown(rawFallback, maxLength: maxMarkdownLength) ?? plainFallback
                isFallback = true
            }
        }

        if let goal = rawGoal, let msg = latestMessage,
           goal.caseInsensitiveCompare(msg) == .orderedSame {
            latestMessage = nil
            latestMessageMarkdown = nil
        }

        if !hasAssistantMessage, let fallbackMd = latestMessageMarkdown {
            rawEntries.append(.message(id: "fallback-\(item.id)", markdown: fallbackMd, isSupervisorSteer: false))
        }

        let cappedEntries = Array(rawEntries.suffix(maxTranscriptEntries))

        return WorkerTranscriptPeekState(
            goal: rawGoal,
            assignmentPrompt: assignmentPrompt,
            toolSteps: recentSteps,
            totalToolStepCount: totalToolStepCount,
            latestMessage: latestMessage,
            latestMessageMarkdown: latestMessageMarkdown,
            entries: cappedEntries,
            isFallbackSummary: isFallback
        )
    }

    static func sanitizedPeekMarkdown(_ raw: String, maxLength: Int) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if ToolFormatter.isRawEntityID(trimmed) {
            return nil
        }
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") {
            if let reflection = ReflectionFormatter.formatMarkdown(trimmed, maxLength: maxLength) {
                return reflection
            }
            return ToolFormatter.extractHumanDetail(from: trimmed, maxLength: maxLength)
        }
        if trimmed.count > maxLength {
            let cut = trimmed.prefix(max(1, maxLength - 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            return "\(cut)…"
        }
        return trimmed
    }

    static func sanitizedPeekText(_ raw: String, maxLength: Int) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if ToolFormatter.isRawEntityID(trimmed) {
            return nil
        }
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") {
            if let summary = ReflectionFormatter.formatSummary(trimmed, maxLength: maxLength) {
                return summary
            }
            return ToolFormatter.extractHumanDetail(from: trimmed, maxLength: maxLength)
        }
        let plain = PitchforkMarkdownPlainText.strip(trimmed)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !plain.isEmpty,
              !ToolFormatter.isRawEntityID(plain),
              !plain.hasPrefix("{"),
              !plain.hasPrefix("[")
        else { return nil }
        if plain.count > maxLength {
            let cut = plain.prefix(max(1, maxLength - 1)).trimmingCharacters(in: .whitespaces)
            return "\(cut)…"
        }
        return plain
    }
}

/// Single de-boxed muted metadata line for Worker execution stats.
/// Uses SwiftUI's native zero-timer relative `Text` while the thread is active.
struct WorkerStatsLineView: View {
    let thread: ThreadSummary
    let segments: [SegmentRecord]
    let events: [ThreadEvent]
    let catalogModels: [String: [ModelInfo]]
    let usage: OwnerUsageSnapshot?

    @Environment(\.palette) private var palette

    var body: some View {
        let stats = WorkerStatsSummary.build(
            thread: thread,
            segments: segments,
            events: events,
            catalogModels: catalogModels,
            usage: usage
        )
        let activeStart = thread.typedStatus.isActive ? PitchforkTime.parse(thread.createdAt) : nil

        if let activeStart {
            let beforeParts = [stats.role, stats.model, stats.provider].compactMap { $0 }
            let afterParts = [stats.toolCountText, stats.tokenText, stats.host].compactMap { $0 }
            let prefix = beforeParts.isEmpty ? "" : beforeParts.joined(separator: " · ") + " · "
            let suffix = afterParts.isEmpty ? "" : " · " + afterParts.joined(separator: " · ")
            Text("\(prefix)\(Text(activeStart, style: .relative))\(suffix)")
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
                .monospacedDigit()
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("worker-stats-line")
        } else if !stats.line.isEmpty {
            Text(stats.line)
                .font(.caption)
                .foregroundStyle(palette.inkMuted)
                .monospacedDigit()
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("worker-stats-line")
        }
    }
}

/// Resolves direct children by combining live `threadsById` with an optional detail `subtree`.
func mergedDirectChildren(
    of parentId: String,
    threadsById: [String: ThreadSummary],
    subtree: [ThreadSummary] = [],
    excludeReviewers: Bool = false,
    reviewerThreadIds: Set<String> = []
) -> [ThreadSummary] {
    var merged = threadsById
    for item in subtree where merged[item.id] == nil {
        merged[item.id] = item
    }
    if excludeReviewers {
        return ThreadSummary.directNonReviewerChildren(
            of: parentId,
            in: Array(merged.values),
            reviewerThreadIds: reviewerThreadIds
        )
    }
    return ThreadSummary.directChildren(of: parentId, in: Array(merged.values))
}

/// Compact, de-boxed list of direct child sub-workers shown directly beneath `WorkerStatsLineView`.
struct WorkerSubWorkersSectionView: View {
    let children: [ThreadSummary]
    let onSelect: (ThreadSummary) -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        if !children.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text("Sub-workers (\(children.count))")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkMuted)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(children.enumerated()), id: \.element.id) { index, child in
                        if index > 0 {
                            Divider()
                                .overlay(palette.line.opacity(0.35))
                        }
                        subWorkerRow(child)
                    }
                }
            }
            .accessibilityIdentifier("worker-sub-workers-section")
        }
    }

    private func subWorkerRow(_ child: ThreadSummary) -> some View {
        let dotColor = statusColor(child.typedStatus)
        let roleStatus = subWorkerMeta(child)
        let duration = WorkerStatsSummary.finishedDurationLabel(for: child)
        let title = child.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Worker" : child.title

        return Button {
            PitchforkHaptics.light()
            onSelect(child)
        } label: {
            HStack(spacing: 7) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 5.5, height: 5.5)

                Text(roleStatus)
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: true, vertical: false)

                Text(title)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 4)

                if let duration {
                    Text(duration)
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: true, vertical: false)
                }

                Image(systemName: "chevron.right")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(palette.inkMuted.opacity(0.65))
            }
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(roleStatus) \(title)")
        .accessibilityHint("Opens sub-worker details")
    }

    private func subWorkerMeta(_ child: ThreadSummary) -> String {
        let role = child.role.trimmingCharacters(in: .whitespacesAndNewlines)
        let status = child.typedStatus
        switch status {
        case .landed, .discarded, .failed, .interrupted:
            return status.label
        case .active where !role.isEmpty:
            return "\(role.capitalized) · \(status.label)"
        default:
            return status.label
        }
    }

    private func statusColor(_ status: ThreadStatus) -> Color {
        switch status {
        case .waitingApproval, .waitingHuman, .readyToLand: return palette.warning
        case .failed, .interrupted, .discarded: return palette.danger
        case .landed: return palette.positive
        default: return palette.inkMuted
        }
    }
}

/// Lazily mounted when a worker strip is expanded inline inside Main chat.
/// Zero network work runs while collapsed; manual Steer/Land stays in `ThreadDetailSheet`.
struct WorkerTranscriptPeekView: View {
    private static let bottomAnchorID = "worker-peek-bottom"

    let item: TimelineItem
    let threadId: String
    let tint: Color
    let isAttentionState: Bool

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @State private var loading = false
    @State private var isPinnedToBottom = true
    @State private var userHasDragged = false

    private var detail: ThreadDetailResponse? {
        store.threadPeekCache[threadId]
    }

    private var maxHeight: CGFloat {
        workerPeekMaxHeight(posture: posture, sizeClass: horizontalSizeClass)
    }

    private func scrollToBottom(proxy: ScrollViewProxy, animated: Bool) {
        Task { @MainActor in
            await Task.yield()
            if animated {
                withAnimation(.easeOut(duration: 0.18)) {
                    proxy.scrollTo(Self.bottomAnchorID, anchor: .bottom)
                }
            } else {
                proxy.scrollTo(Self.bottomAnchorID, anchor: .bottom)
            }
        }
    }

    var body: some View {
        let peek = WorkerTranscriptPeekState.build(
            item: item,
            thread: store.threadsById[threadId],
            detail: detail,
            entities: store.toolEntityIndex
        )
        let tailSignature = "\(loading)|\(detail?.events.count ?? 0)|\(detail?.events.last?.id ?? "")|\(peek.totalToolStepCount)|\(peek.latestMessageMarkdown?.count ?? 0)"

        VStack(alignment: .leading, spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if let goal = peek.goal {
                            Text(goal)
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }

                        if let statsThread = store.threadsById[threadId] ?? detail?.thread {
                            WorkerStatsLineView(
                                thread: statsThread,
                                segments: detail?.segments ?? [],
                                events: detail?.events ?? [],
                                catalogModels: store.modelsByProvider,
                                usage: store.usageByOwner[threadId]
                            )
                        }

                        let subWorkers = mergedDirectChildren(
                            of: threadId,
                            threadsById: store.threadsById,
                            subtree: detail?.subtree ?? [],
                            excludeReviewers: true,
                            reviewerThreadIds: store.reviewerThreadIds
                        )
                        if !subWorkers.isEmpty {
                            WorkerSubWorkersSectionView(children: subWorkers) { child in
                                store.selectedThreadId = child.id
                            }
                        }

                        if let assignmentPrompt = peek.assignmentPrompt {
                            AssignmentPromptDisclosure(
                                text: assignmentPrompt,
                                onOpenPage: { pageId, pageTitle in
                                    openToolEntityTarget(.page(id: pageId, title: pageTitle), store: store, duoNav: duoNav, posture: posture)
                                },
                                onOpenDesign: { designId, designTitle, _ in
                                    openToolEntityTarget(.design(id: designId, title: designTitle), store: store, duoNav: duoNav, posture: posture)
                                }
                            )
                        }

                        if loading && detail == nil {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text("Loading activity…")
                                    .font(.caption2)
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .padding(.vertical, 2)
                        }

                        ForEach(peek.entries) { entry in
                            switch entry {
                            case .toolGroup(_, let steps):
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(steps) { step in
                                        ToolCallRowView(row: step.row, ok: step.ok) { target in
                                            openToolEntityTarget(target, store: store, duoNav: duoNav, posture: posture)
                                        }
                                    }
                                }
                            case .message(_, let markdown, let isSupervisorSteer):
                                if isSupervisorSteer {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text("Follow-up")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(palette.inkMuted)
                                        MarkdownTextView(
                                            markdown: markdown,
                                            onOpenPage: { pageId, pageTitle in
                                                openToolEntityTarget(.page(id: pageId, title: pageTitle), store: store, duoNav: duoNav, posture: posture)
                                            },
                                            onOpenDesign: { designId, designTitle, _ in
                                                openToolEntityTarget(.design(id: designId, title: designTitle), store: store, duoNav: duoNav, posture: posture)
                                            }
                                        )
                                    }
                                } else {
                                    MarkdownTextView(
                                        markdown: markdown,
                                        onOpenPage: { pageId, pageTitle in
                                            openToolEntityTarget(.page(id: pageId, title: pageTitle), store: store, duoNav: duoNav, posture: posture)
                                        },
                                        onOpenDesign: { designId, designTitle, _ in
                                            openToolEntityTarget(.design(id: designId, title: designTitle), store: store, duoNav: duoNav, posture: posture)
                                        }
                                    )
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }

                        if !loading && peek.entries.isEmpty && peek.goal == nil && peek.assignmentPrompt == nil {
                            Text("No activity recorded yet.")
                                .font(.caption2)
                                .foregroundStyle(palette.inkMuted)
                        }

                        Color.clear
                            .frame(height: 1)
                            .id(Self.bottomAnchorID)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                }
                .defaultScrollAnchor(.bottom)
                .onScrollPhaseChange { _, newPhase in
                    if newPhase == .interacting {
                        userHasDragged = true
                    }
                }
                .onScrollGeometryChange(for: Bool.self) { geo in
                    MainScrollMetrics.isNearBottom(
                        contentHeight: geo.contentSize.height,
                        topInset: geo.contentInsets.top,
                        bottomInset: geo.contentInsets.bottom,
                        containerHeight: geo.containerSize.height,
                        visibleMaxY: geo.visibleRect.maxY,
                        threshold: 36
                    )
                } action: { _, nearBottom in
                    if nearBottom {
                        if !isPinnedToBottom {
                            Task { @MainActor in
                                guard !isPinnedToBottom else { return }
                                withAnimation(.easeOut(duration: 0.16)) {
                                    isPinnedToBottom = true
                                }
                            }
                        }
                        userHasDragged = false
                    } else if userHasDragged {
                        if isPinnedToBottom {
                            Task { @MainActor in
                                guard userHasDragged, isPinnedToBottom else { return }
                                withAnimation(.easeOut(duration: 0.16)) {
                                    isPinnedToBottom = false
                                }
                            }
                        }
                    }
                }
                .frame(maxHeight: maxHeight)
                .overlay(alignment: .bottomTrailing) {
                    if !isPinnedToBottom {
                        Button {
                            PitchforkHaptics.light()
                            userHasDragged = false
                            isPinnedToBottom = true
                            scrollToBottom(proxy: proxy, animated: true)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.down")
                                    .font(.system(size: 9, weight: .semibold))
                                Text("Latest")
                                    .font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(palette.bgElevated.opacity(0.96), in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .padding(.trailing, 12)
                        .padding(.bottom, 8)
                        .transition(.opacity)
                        .accessibilityLabel("Jump to latest worker activity")
                        .accessibilityIdentifier("worker-peek-latest")
                    }
                }
                .onAppear {
                    if isPinnedToBottom {
                        scrollToBottom(proxy: proxy, animated: false)
                    }
                }
                .onChange(of: tailSignature) { _, _ in
                    guard isPinnedToBottom else { return }
                    scrollToBottom(proxy: proxy, animated: false)
                }
            }

            Divider()
                .overlay(palette.line.opacity(0.4))

            HStack(spacing: 8) {
                if peek.totalToolStepCount > peek.toolSteps.count {
                    Text("Latest \(peek.toolSteps.count) of \(peek.totalToolStepCount) steps")
                        .font(.caption2)
                        .tabularDigits()
                        .foregroundStyle(palette.inkMuted)
                }
                Spacer()
                Button {
                    PitchforkHaptics.light()
                    store.selectedThreadId = threadId
                } label: {
                    HStack(spacing: 3) {
                        Text("Open")
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 8.5, weight: .semibold))
                    }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isAttentionState ? tint : palette.link)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open worker \(item.threadTitle ?? "Worker")")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .task(id: threadId) {
            loading = store.threadPeekCache[threadId] == nil
            _ = await store.loadThreadEvents(threadId: threadId)
            loading = false
        }
    }
}

// MARK: - Inline Approval Card & Active Streaming Turn

struct InlineApprovalCard: View {
    let approval: ApprovalItem
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @State private var replyText = ""
    @State private var showAllProposals = false
    @State private var detailExpanded = false
    @State private var confirmingCullApply = false
    @State private var isBusy = false

    private var entriesByPath: [String: WikiTreeEntry] {
        Dictionary(store.wikiEntries.map { ($0.path, $0) }, uniquingKeysWith: { _, latest in latest })
    }

    private var cullInfo: WikiCullApprovalInfo? {
        WikiCullApprovalMatcher.resolve(approval: approval, batches: store.wikiCullBatches)
    }

    var body: some View {
        Group {
            if let cull = cullInfo {
                wikiCullCardBody(cull)
            } else {
                standardCardBody
            }
        }
        .padding(13)
        .background(
            palette.elevatedCardFill,
            in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                .strokeBorder(palette.elevatedCardBorder, lineWidth: 0.75)
        )
    }

    @ViewBuilder
    private func wikiCullCardBody(_ cull: WikiCullApprovalInfo) -> some View {
        let visibleProposals = showAllProposals ? cull.proposals : Array(cull.proposals.prefix(4))
        let hiddenCount = max(0, cull.proposals.count - visibleProposals.count)
        let actionCopy = cull.actionCopy

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(palette.warning)
                    .frame(width: 6, height: 6)
                Text("Wiki cull review")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.warning)
                Spacer()
                Text(PitchforkTime.compactAge(since: approval.createdAt))
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
            }

            Text(cull.summary)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(palette.ink)

            if !visibleProposals.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(visibleProposals.enumerated()), id: \.offset) { _, prop in
                        wikiCullProposalRow(prop)
                    }
                    if hiddenCount > 0 {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                showAllProposals = true
                            }
                        } label: {
                            Text("Show \(hiddenCount) more \(hiddenCount == 1 ? "proposal" : "proposals")")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.accent)
                                .padding(.vertical, 4)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    } else if showAllProposals && cull.proposals.count > 4 {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                showAllProposals = false
                            }
                        } label: {
                            Text("Show fewer")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(palette.inkSecondary)
                                .padding(.vertical, 4)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            let helperText: String = {
                if cull.hasLiveBatch { return actionCopy.helperNote }
                if cull.status != .pendingReview {
                    return "This cull batch is already resolved. Dismiss to clear this card."
                }
                return "Live cull batch is unavailable. Review in Wiki or dismiss this card."
            }()

            Text(helperText)
                .font(.caption2)
                .foregroundStyle(palette.inkSecondary)

            if confirmingCullApply && cull.hasLiveBatch {
                HStack(spacing: 8) {
                    Button {
                        applyCull(cull)
                    } label: {
                        Text(actionCopy.confirmLabel)
                            .font(.caption.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(palette.danger, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                            .foregroundStyle(palette.isDark ? palette.bg : .white)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)

                    Button {
                        confirmingCullApply = false
                    } label: {
                        Text("Cancel")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9)
                            .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                            .foregroundStyle(palette.ink)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy)
                }
            } else {
                VStack(spacing: 6) {
                    HStack(spacing: 8) {
                        if cull.hasLiveBatch {
                            Button {
                                if actionCopy.isDestructive {
                                    confirmingCullApply = true
                                } else {
                                    applyCull(cull)
                                }
                            } label: {
                                Text(actionCopy.primaryLabel)
                                    .font(.caption.weight(.semibold))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 9)
                                    .background(
                                        actionCopy.isDestructive ? palette.positive : palette.surfaceHover,
                                        in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS)
                                    )
                                    .foregroundStyle(actionCopy.isDestructive ? (palette.isDark ? palette.bg : .white) : palette.ink)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(isBusy)
                        }

                        Button {
                            dismissCull(cull)
                        } label: {
                            Text("Dismiss")
                                .font(.caption.weight(.semibold))
                                .frame(maxWidth: cull.hasLiveBatch ? nil : .infinity)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 9)
                                .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                                .foregroundStyle(palette.inkSecondary)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                    }

                    Button {
                        store.autoExpandWikiCullBatchId = cull.batchId.isEmpty ? "__active__" : cull.batchId
                        duoNav.wikiPath.removeAll()
                        store.selectedTab = .wiki
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "book")
                                .font(.caption2)
                            Text("Review in Wiki")
                                .font(.caption.weight(.medium))
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                        .overlay(
                            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS)
                                .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                        )
                        .foregroundStyle(palette.ink)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("wiki-cull-approval-card")
    }

    @ViewBuilder
    private func wikiCullProposalRow(_ prop: WikiCullProposal) -> some View {
        let actionLower = prop.action.lowercased()
        let actionColor: Color = actionLower == "delete"
            ? palette.danger
            : (actionLower == "promote" ? palette.info : palette.warning)
        let displayTitle = WikiDisplayHelpers.displayName(for: prop.path, entriesByPath: entriesByPath)
        Button {
            let entry = store.wikiEntry(for: prop.path)
            let route = LibraryRoute.wikiNode(entry)
            store.selectedTab = .wiki
            if duoNav.wikiPath.last != route {
                duoNav.wikiPath.append(route)
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .center, spacing: 6) {
                    Text(prop.action.capitalized)
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            actionColor.opacity(palette.isDark ? 0.22 : 0.14),
                            in: RoundedRectangle(cornerRadius: 4, style: .continuous)
                        )
                        .foregroundStyle(actionColor)

                    Text(displayTitle)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    if let target = prop.targetPath, !target.isEmpty {
                        Text("→ \(WikiDisplayHelpers.displayName(for: target, entriesByPath: entriesByPath))")
                            .font(.caption2)
                            .foregroundStyle(palette.inkSecondary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.inkMuted)
                }
                Text(WikiCullApprovalMatcher.stripBatchIds(from: prop.reason))
                    .font(.caption2)
                    .foregroundStyle(palette.inkSecondary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 9)
            .padding(.vertical, 8)
            .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
            .overlay(
                RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS)
                    .strokeBorder(palette.line, lineWidth: 0.6)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(prop.action) \(displayTitle): \(prop.reason)")
        .accessibilityHint("Opens this Wiki page")
    }

    private func applyCull(_ cull: WikiCullApprovalInfo) {
        guard !isBusy, cull.hasLiveBatch else { return }
        isBusy = true
        Task {
            defer {
                isBusy = false
                confirmingCullApply = false
            }
            _ = await store.applyWikiCullBatch(id: cull.batchId)
        }
    }

    private func dismissCull(_ cull: WikiCullApprovalInfo) {
        guard !isBusy else { return }
        isBusy = true
        Task {
            defer { isBusy = false }
            if cull.hasLiveBatch {
                _ = await store.dismissWikiCullBatch(id: cull.batchId)
            } else {
                await store.dismissApproval(approval)
            }
        }
    }

    @ViewBuilder
    private var standardCardBody: some View {
        let canSend = WikiCullApprovalMatcher.canSendReply(replyText)
        let detail = approval.detailText
        let isLongDetail = (detail?.count ?? 0) > 220

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(palette.warning)
                    .frame(width: 6, height: 6)
                Text(approval.isQuestion ? "Question from agent" : "Approval needed")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.warning)
                Spacer()
                Text(PitchforkTime.compactAge(since: approval.createdAt))
                    .font(.caption2)
                    .foregroundStyle(palette.inkMuted)
            }

            Text(approval.displayTitle)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let detail, !detail.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    MarkdownTextView(markdown: detail)
                        .lineLimit(isLongDetail && !detailExpanded ? 5 : nil)
                    if isLongDetail {
                        Button(detailExpanded ? "Show less" : "Show more") {
                            withAnimation(.easeOut(duration: 0.16)) {
                                detailExpanded.toggle()
                            }
                        }
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(palette.accent)
                        .padding(.vertical, 2)
                        .buttonStyle(.plain)
                    }
                }
            }

            if approval.isQuestion {
                if !approval.questionOptions.isEmpty {
                    VStack(spacing: 6) {
                        ForEach(approval.questionOptions, id: \.self) { option in
                            Button {
                                Task { await store.answerApproval(approval, answer: option) }
                            } label: {
                                Text(option)
                                    .font(.caption.weight(.medium))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 9)
                                    .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                                    .foregroundStyle(palette.ink)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                HStack(spacing: 8) {
                    TextField("Write a reply…", text: $replyText)
                        .font(.caption)
                        .textInputAutocapitalization(.sentences)
                        .autocorrectionDisabled(false)
                        .padding(9)
                        .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                        .onSubmit {
                            guard canSend else { return }
                            let txt = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                            replyText = ""
                            Task { await store.answerApproval(approval, answer: txt) }
                        }
                    Button {
                        guard canSend else { return }
                        let txt = replyText.trimmingCharacters(in: .whitespacesAndNewlines)
                        replyText = ""
                        Task { await store.answerApproval(approval, answer: txt) }
                    } label: {
                        Text("Send")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .background(
                                canSend ? palette.accent : palette.surfaceHover,
                                in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS)
                            )
                            .foregroundStyle(canSend ? (palette.isDark ? palette.bg : .white) : palette.inkMuted)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canSend)
                    .accessibilityLabel("Send reply")
                }

                if !approval.isBlocking {
                    Button {
                        Task { await store.dismissApproval(approval) }
                    } label: {
                        Text("Dismiss")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.inkSecondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss question")
                }
            } else {
                HStack(spacing: 8) {
                    Button {
                        Task { await store.resolveApproval(approval, decision: "allow") }
                    } label: {
                        Text("Approve")
                            .font(.caption.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(palette.positive.opacity(0.2), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                            .foregroundStyle(palette.positive)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Button {
                        Task { await store.resolveApproval(approval, decision: "deny") }
                    } label: {
                        Text("Deny")
                            .font(.caption.weight(.semibold))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(palette.danger.opacity(0.16), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                            .foregroundStyle(palette.danger)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }
}

/// Isolates live streaming turn observation so delta flushes never invalidate
/// `MainChatView.body` or the static transcript `ForEach`.
private struct ActiveTurnHostView: View {
    @Environment(PitchforkStore.self) private var store

    var body: some View {
        let turns = store.visibleMainActiveTurns
        if !turns.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(turns) { turn in
                    ActiveTurnBubble(turn: turn)
                }
            }
            .padding(.top, 8)
        }
    }
}

struct ConcurrentReplyAnchorChip: View {
    let anchor: ReplyAnchor
    var isLive: Bool = false
    let onTap: () -> Void
    @Environment(\.palette) private var palette

    var body: some View {
        Button {
            PitchforkHaptics.light()
            onTap()
        } label: {
            HStack(spacing: 5) {
                Text("↳")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(palette.inkMuted)
                Text("#\(String(anchor.seq))")
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundStyle(palette.inkMuted)
                Text("\"\(anchor.snippet)\"")
                    .font(.caption2)
                    .italic()
                    .foregroundStyle(palette.inkSecondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if isLive {
                    Text("· live")
                        .font(.system(size: 10.5))
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(
                palette.surface.opacity(0.75),
                in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Jump to message #\(anchor.seq): \(anchor.snippet)")
    }
}

struct ActiveTurnBubble: View {
    let turn: ActiveTurn
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette

    var body: some View {
        let displayModel = turn.model.flatMap { $0.isEmpty ? nil : $0 } ?? turn.provider
        let interleaved = isInterleavedReply(turn: turn, in: store.entries)
        let anchor = interleaved ? quotedReplyAnchor(for: turn, entries: store.entries) : nil
        let isLiveConcurrent = interleaved || turn.concurrentFork == true

        let content = VStack(alignment: .leading, spacing: 6) {
            if let anchor {
                ConcurrentReplyAnchorChip(anchor: anchor, isLive: true) {
                    store.jumpToLedgerSeq = anchor.seq
                }
            }

            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text(displayModel)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(palette.inkMuted)
                if isLiveConcurrent && anchor == nil {
                    Text("· live")
                        .font(.caption2)
                        .foregroundStyle(palette.inkMuted.opacity(0.8))
                }
            }
            if !turn.tools.isEmpty {
                let entities = store.toolEntityIndex
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(turn.tools.suffix(4)) { t in
                        let row = ToolFormatter.resolveRow(
                            name: t.tool,
                            label: nil,
                            summary: t.summary,
                            durationMs: nil,
                            entities: entities
                        )
                        ToolCallRowView(row: row, ok: t.status != "error")
                    }
                }
            }
            let displayStreaming = SilentOutputFilter.cleanAssistantStreamingText(turn.streamingText)
            if !displayStreaming.isEmpty {
                StreamingMarkdownView(markdown: displayStreaming)
            }
        }

        content
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}
