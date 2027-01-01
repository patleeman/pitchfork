import SwiftUI

public struct LedgerView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var searchText = ""
    @State private var expandedEntryIds: Set<String> = []

    public init() {}

    public var body: some View {
        let threadsById = Dictionary(store.sortedThreads.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let reviewerIds = ReviewerProvenance.reviewerThreadIds(threads: threadsById, entries: store.entries)
        let monologueIds = MonologueProvenance.monologueThreadIds(threads: threadsById, entries: store.entries)
        let pagesByThread = LedgerSummaryHelpers.indexPageIdsByThread(store.pages)
        let designsByThread = LedgerSummaryHelpers.indexDesignIdsByThread(store.designs)
        let pageOwnersById = LedgerSummaryHelpers.buildPageOwnersById(store.pages)
        let designOwnersById = LedgerSummaryHelpers.buildDesignOwnersById(store.designs)
        let pageTitles = Dictionary(store.pages.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
        let designTitles = Dictionary(store.designs.map { ($0.id, $0.title) }, uniquingKeysWith: { _, latest in latest })
        let knownPageIds = Set(store.pages.map(\.id))
        let knownDesignIds = Set(store.designs.map(\.id))
        let entries = filteredEntries(monologueIds: monologueIds, reviewerIds: reviewerIds)
        let threadsByForkSeq = Dictionary(
            grouping: store.sortedThreads.filter { ($0.forkSeq ?? 0) > 0 },
            by: { $0.forkSeq ?? 0 }
        )

        List {
            ForEach(entries) { entry in
                let isMonoEntry = isMonologueEntry(entry, monologueIds: monologueIds)
                let isRevEntry = isReviewerEntry(entry, reviewerIds: reviewerIds)
                let resolvedSummary = resolvedSummary(for: entry, threadsById: threadsById)
                let bullets = resolvedBullets(for: entry, summary: resolvedSummary)
                let artifacts = resolvedArtifacts(
                    for: entry,
                    threadsById: threadsById,
                    pagesByThread: pagesByThread,
                    designsByThread: designsByThread,
                    knownPageIds: knownPageIds,
                    knownDesignIds: knownDesignIds,
                    pageOwnersById: pageOwnersById,
                    designOwnersById: designOwnersById
                )
                let isExpanded = expandedEntryIds.contains(entry.id)

                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        PitchforkHaptics.light()
                        withAnimation(.easeOut(duration: 0.16)) {
                            if isExpanded {
                                expandedEntryIds.remove(entry.id)
                            } else {
                                expandedEntryIds.insert(entry.id)
                            }
                        }
                    } label: {
                        HStack(alignment: .center, spacing: 8) {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.inkSecondary)
                                .frame(width: 11, alignment: .center)

                            Text("#\(entry.seq)")
                                .font(.caption2.monospaced())
                                .tabularDigits()
                                .foregroundStyle(palette.inkSecondary)
                                .frame(width: 40, alignment: .leading)

                            Text(headline(for: entry, summary: resolvedSummary))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(palette.ink)
                                .lineLimit(1)

                            if isMonoEntry {
                                LedgerMonologueTag()
                            }
                            if isRevEntry {
                                LedgerReviewTag()
                            }

                            Spacer(minLength: 4)

                            Text(PitchforkTime.clockLabel(entry.createdAt))
                                .font(.caption2)
                                .tabularDigits()
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if isExpanded {
                        VStack(alignment: .leading, spacing: 8) {
                            if !bullets.isEmpty {
                                VStack(alignment: .leading, spacing: 6) {
                                    ForEach(Array(bullets.enumerated()), id: \.offset) { _, bullet in
                                        HStack(alignment: .top, spacing: 8) {
                                            Circle()
                                                .fill(palette.inkSecondary)
                                                .frame(width: 4, height: 4)
                                                .padding(.top, 7)
                                            Text(bullet)
                                                .font(.system(size: 13))
                                                .foregroundStyle(palette.ink)
                                                .lineSpacing(2)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }
                                    }
                                }
                            }

                            LedgerChipFlowLayout(spacing: 8, lineSpacing: 4) {
                                ForEach(artifacts.pageIds, id: \.self) { pid in
                                    let label = pageTitles[pid] ?? "Untitled page"
                                    LedgerActionChipButton(label: label, systemImage: "doc.text") {
                                        routePitchforkEntity(.page(id: pid, title: label), store: store, duoNav: duoNav, posture: posture)
                                    }
                                }
                                ForEach(artifacts.designIds, id: \.self) { did in
                                    let label = designTitles[did] ?? "Untitled design"
                                    LedgerActionChipButton(label: label, systemImage: "square.grid.2x2") {
                                        routePitchforkEntity(.design(id: did, title: label), store: store, duoNav: duoNav, posture: posture)
                                    }
                                }
                                if let tid = entry.threadId {
                                    LedgerActionChipButton(label: "Open Worker", systemImage: "arrow.up.right.square", isGhost: true) {
                                        store.selectedThreadId = tid
                                    }
                                }
                                if isMonoEntry && entry.kind == "wiki_commit" {
                                    LedgerActionChipButton(label: "Open Wiki", systemImage: "books.vertical", isGhost: true) {
                                        store.selectedTab = .wiki
                                    }
                                } else if !isMonoEntry && !isRevEntry {
                                    LedgerActionChipButton(label: "Open in Chat", systemImage: "bubble.left", isGhost: true) {
                                        store.jumpToMain(seq: entry.seq)
                                    }
                                }
                            }
                        }
                        .padding(.leading, 59)
                        .padding(.top, 2)
                        .padding(.bottom, 10)
                    }

                    ForEach(threadsByForkSeq[entry.seq] ?? []) { thread in
                        Button {
                            PitchforkHaptics.light()
                            store.selectedThreadId = thread.id
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: thread.isBranch ? "arrow.branch" : "cpu")
                                    .font(.caption2)
                                    .foregroundStyle(palette.accent)
                                Text(thread.title)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                if monologueIds.contains(thread.id) {
                                    LedgerMonologueTag()
                                }
                                if reviewerIds.contains(thread.id) {
                                    LedgerReviewTag()
                                }
                                Spacer()
                                Text(thread.typedStatus.label)
                                    .font(.caption2)
                                    .foregroundStyle(palette.inkSecondary)
                            }
                            .padding(.leading, 59)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .listRowBackground(palette.bg)
                .listRowSeparatorTint(palette.line)
                .listRowInsets(EdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 14))
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Ledger")
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .searchable(text: $searchText, prompt: "Search ledger")
        .task {
            _ = await store.fetchLedgerSummaries()
        }
    }

    private func isMonologueEntry(_ entry: LedgerEntry, monologueIds: Set<String>) -> Bool {
        switch entry.kind {
        case "thread_fork", "thread_land", "thread_discard":
            if let tid = entry.threadId, monologueIds.contains(tid) { return true }
            if entry.kind == "thread_fork" {
                let resolved = entry.threadId.flatMap { id in store.threadsById[id] }
                return MonologueProvenance.isMonologueFork(entry: entry, thread: resolved)
            }
            return false
        case "wiki_commit":
            return MonologueProvenance.isMonologueWikiCommit(entry, monologueThreadIds: monologueIds, strict: false)
        case "message":
            return entry.isQuietUpdate && (entry.text?.lowercased().hasPrefix("internal monologue") == true)
        default:
            return false
        }
    }

    private func isReviewerEntry(_ entry: LedgerEntry, reviewerIds: Set<String>) -> Bool {
        ReviewerProvenance.isReviewerEntry(entry, reviewerThreadIds: reviewerIds)
    }

    private func filteredEntries(monologueIds: Set<String>, reviewerIds: Set<String>) -> [LedgerEntry] {
        let descending = Array(store.entries.reversed())
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return descending }
        return descending.filter {
            ($0.text?.lowercased().contains(q) ?? false)
                || ($0.title?.lowercased().contains(q) ?? false)
                || ($0.summary?.lowercased().contains(q) ?? false)
                || ($0.reason?.lowercased().contains(q) ?? false)
                || "#\($0.seq)".contains(q)
                || (isMonologueEntry($0, monologueIds: monologueIds) && "monologue".contains(q))
                || (isReviewerEntry($0, reviewerIds: reviewerIds) && "review".contains(q))
        }
    }

    private func resolvedSummary(for entry: LedgerEntry, threadsById: [String: ThreadSummary]) -> LedgerItemSummary? {
        switch entry.kind {
        case "thread_fork", "thread_land", "thread_discard":
            guard let tid = entry.threadId, let thr = threadsById[tid] else { return nil }
            let input = LedgerSummaryHelpers.SourceInput(
                key: "thr:\(thr.id)",
                kind: "thread",
                title: thr.title,
                goal: thr.goal,
                outcome: thr.landSummary,
                status: thr.status,
                role: thr.role
            )
            return LedgerSummaryHelpers.resolveSummary(for: input, serverSummaries: store.ledgerSummaries)
        case "approval":
            guard let aid = entry.approvalId else { return nil }
            let input = LedgerSummaryHelpers.SourceInput(
                key: "appr:\(aid)",
                kind: "approval",
                title: entry.summary,
                status: entry.status
            )
            return LedgerSummaryHelpers.resolveSummary(for: input, serverSummaries: store.ledgerSummaries)
        case "message" where entry.isQuietUpdate:
            let input = LedgerSummaryHelpers.SourceInput(
                key: "quiet:\(entry.id)",
                kind: "quiet",
                body: entry.text
            )
            return LedgerSummaryHelpers.resolveSummary(for: input, serverSummaries: store.ledgerSummaries)
        case "wiki_commit":
            let input = LedgerSummaryHelpers.SourceInput(
                key: "wiki:\(entry.id)",
                kind: "wiki_group",
                paths: entry.paths
            )
            return LedgerSummaryHelpers.resolveSummary(for: input, serverSummaries: store.ledgerSummaries)
        default:
            return nil
        }
    }

    private func headline(for entry: LedgerEntry, summary: LedgerItemSummary?) -> String {
        if let summary, !summary.headline.isEmpty {
            return summary.headline
        }
        switch entry.kind {
        case "message":
            let first = (entry.text ?? "").split(separator: "\n", omittingEmptySubsequences: true).first.map(String.init) ?? "(message)"
            return LedgerSummaryHelpers.clipAtWord(LedgerSummaryHelpers.stripMachineryText(first), maxLen: 72)
        case "thread_fork":
            return LedgerSummaryHelpers.stripMachineryText(entry.title ?? entry.goal ?? "Worker")
        case "thread_land":
            return LedgerSummaryHelpers.stripMachineryText(entry.summary ?? "Worker landed")
        case "thread_discard":
            return LedgerSummaryHelpers.stripMachineryText(entry.reason ?? "Worker discarded")
        case "approval":
            return LedgerSummaryHelpers.stripMachineryText(entry.summary ?? "Approval needed")
        case "attention":
            if let res = entry.resolution, !res.isEmpty {
                return LedgerSummaryHelpers.stripMachineryText("\(res) · \(entry.summary ?? "Attention")")
            }
            return LedgerSummaryHelpers.stripMachineryText(entry.summary ?? "Attention item")
        case "wiki_commit":
            let names = (entry.paths ?? []).map { LedgerSummaryHelpers.humanWikiLabel($0) }.joined(separator: ", ")
            return names.isEmpty ? "Updated wiki page" : "Wiki: \(names)"
        default:
            return entry.kind
        }
    }

    private func resolvedBullets(for entry: LedgerEntry, summary: LedgerItemSummary?) -> [String] {
        if let summary {
            let extracted = LedgerSummaryHelpers.extractSummaryBullets(from: summary)
            if !extracted.isEmpty { return extracted }
        }
        if entry.kind == "message", let text = entry.text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return LedgerSummaryHelpers.buildBulletsFromText(text, maxBullets: 4)
        }
        if entry.kind == "thread_discard", let reason = entry.reason {
            return LedgerSummaryHelpers.buildBulletsFromText(reason, stripDiscardedPrefix: true, maxBullets: 3)
        }
        return []
    }

    private func resolvedArtifacts(
        for entry: LedgerEntry,
        threadsById: [String: ThreadSummary],
        pagesByThread: [String: [String]],
        designsByThread: [String: [String]],
        knownPageIds: Set<String>,
        knownDesignIds: Set<String>,
        pageOwnersById: [String: Set<String>],
        designOwnersById: [String: Set<String>]
    ) -> (pageIds: [String], designIds: [String]) {
        if let tid = entry.threadId, let thr = threadsById[tid] {
            return LedgerSummaryHelpers.resolveThreadArtifacts(
                thread: thr,
                pagesByThread: pagesByThread,
                designsByThread: designsByThread,
                knownPageIds: knownPageIds,
                knownDesignIds: knownDesignIds,
                pageOwnersById: pageOwnersById,
                designOwnersById: designOwnersById
            )
        }
        return LedgerSummaryHelpers.collectExplicitArtifactIds(
            texts: [entry.text, entry.summary, entry.goal],
            refs: entry.refs,
            knownPageIds: knownPageIds,
            knownDesignIds: knownDesignIds,
            pageOwnersById: pageOwnersById,
            designOwnersById: designOwnersById,
            allowedOwnerThreadIds: nil
        )
    }
}
