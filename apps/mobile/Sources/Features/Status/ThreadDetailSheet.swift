import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

/// Reusable thread inspector shown modally (`ThreadDetailSheet`), pushed onto a
/// tab's `NavigationStack` (folded iPhone Duo), or embedded inline inside the
/// unfolded iPhone Duo / iPad Workbench pane.
public struct ThreadDetailView: View {
    let threadId: String
    let embedded: Bool
    let isPushed: Bool
    let onClose: (() -> Void)?

    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.dismiss) private var dismiss

    @State private var detail: ThreadDetailResponse?
    @State private var loading = true
    @State private var steerText = ""
    @FocusState private var steerFocused: Bool
    @State private var mergeMode: MergeMode = .ffOnly
    @State private var working = false

    public init(threadId: String, embedded: Bool = false, isPushed: Bool = false, onClose: (() -> Void)? = nil) {
        self.threadId = threadId
        self.embedded = embedded
        self.isPushed = isPushed
        self.onClose = onClose
    }

    private var thread: ThreadSummary? {
        detail?.thread ?? store.threadsById[threadId]
    }

    private var controls: ThreadInspectorControlsState {
        ThreadInspectorControlsState.compute(for: thread)
    }

    public var body: some View {
        Group {
            if embedded {
                VStack(spacing: 0) {
                    embeddedHeader
                    threadContent
                }
            } else if isPushed {
                threadContent
                    .navigationTitle(thread?.title ?? "Thread")
                    .navigationBarTitleDisplayMode(.inline)
                    .duoBackButtonHidden(posture == .folded)
                    .toolbar {
                        if posture == .folded {
                            if let seq = thread?.forkSeq, seq > 0 {
                                ToolbarItem(placement: .topBarTrailing) {
                                    Button("#\(seq)") {
                                        store.jumpToMain(seq: seq)
                                        duoNav.popToRoot(on: store.selectedTab)
                                    }
                                    .font(.caption.weight(.medium))
                                }
                            }
                        } else if let seq = thread?.forkSeq, seq > 0 {
                            ToolbarItem(placement: .topBarLeading) {
                                Button("Forked at #\(seq)") {
                                    store.jumpToMain(seq: seq)
                                    closeDetail()
                                }
                                .font(.caption.weight(.medium))
                            }
                        }
                    }
            } else {
                NavigationStack {
                    threadContent
                        .navigationTitle(thread?.title ?? "Thread")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            if posture != .folded, let seq = thread?.forkSeq, seq > 0 {
                                ToolbarItem(placement: .topBarLeading) {
                                    Button("Forked at #\(seq)") {
                                        store.jumpToMain(seq: seq)
                                        closeDetail()
                                    }
                                    .font(.caption.weight(.medium))
                                }
                            }
                            ToolbarItem(placement: .topBarTrailing) {
                                Button("Done") { closeDetail() }
                            }
                        }
                }
            }
        }
        .task(id: threadId) {
            let cached = store.cachedThreadDetail(id: threadId)
            detail = cached
            loading = cached == nil
            if let fresh = await store.loadThreadDetail(id: threadId) {
                detail = fresh
            }
            loading = false
        }
    }

    private var embeddedHeader: some View {
        HStack(spacing: 8) {
            Image(systemName: controls.isInteractiveBranch ? "arrow.branch" : "cpu")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.accent)
            Text(thread?.title ?? "Thread")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            Spacer()
            if let seq = thread?.forkSeq, seq > 0 {
                Button {
                    PitchforkHaptics.light()
                    store.jumpToLedgerSeq = seq
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "arrow.left.to.line")
                            .font(.system(size: 9, weight: .semibold))
                        Text("#\(seq)")
                            .font(.caption2.weight(.medium))
                            .tabularDigits()
                    }
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(palette.accentSoft, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Scroll Main to fork point #\(seq)")
            }
            Button {
                closeDetail()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkMuted)
                    .frame(width: 24, height: 24)
                    .background(palette.surface, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close thread")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(palette.bgElevated)
        .overlay(alignment: .bottom) { Divider().overlay(palette.line) }
    }

    private var threadContent: some View {
        let split = WorkerTranscriptPeekState.splitInitialAssignmentPrompt(
            from: detail?.events ?? [],
            isInteractiveBranch: controls.isInteractiveBranch
        )
        let assignmentPrompt = split.prompt
            .flatMap { ($0.text ?? $0.message)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .flatMap { $0.isEmpty ? nil : $0 }

        return VStack(spacing: 0) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    if let thread {
                        headerCard(thread, assignmentPrompt: assignmentPrompt)
                    }

                    if loading {
                        ProgressView("Loading thread…")
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 32)
                    } else if !split.remaining.isEmpty {
                        ForEach(split.remaining) { event in
                            threadEventRow(event)
                        }
                    } else if assignmentPrompt == nil {
                        Text("No events recorded yet.")
                            .font(.caption)
                            .foregroundStyle(palette.inkMuted)
                    }

                    if let wt = detail?.worktree {
                        worktreeCard(wt)
                    }
                }
                .padding(14)
            }

            if controls.showsLandControls {
                landBar
            }

            if controls.showsComposer {
                steerComposer
            }
        }
        .background(palette.bg)
    }

    private func tellMain(about thread: ThreadSummary) {
        PitchforkHaptics.light()
        let previousTab = store.selectedTab
        store.tellMain(aboutWorkerTitle: thread.title)
        if isPushed {
            duoNav.popToRoot(on: previousTab)
            duoNav.popToRoot(on: .main)
        } else if !embedded {
            closeDetail()
        }
    }

    private func stopWorker() {
        guard !working else { return }
        Task {
            working = true
            await store.stopThread(id: threadId)
            if let fresh = await store.loadThreadDetail(id: threadId) {
                detail = fresh
            }
            working = false
        }
    }

    private func closeDetail() {
        if let onClose {
            onClose()
        } else if isPushed {
            _ = duoNav.pop(on: store.selectedTab)
        } else {
            dismiss()
        }
    }

    private func openToolTarget(_ target: ToolEntityTarget, screenId: String? = nil) {
        PitchforkHaptics.light()
        if !embedded && !isPushed {
            closeDetail()
        }
        switch target {
        case .thread(let id, _):
            store.selectedThreadId = id
        case .page(let id, let title):
            if posture.splitsWorkbench {
                withAnimation(.spring(duration: 0.28, bounce: 0.08)) {
                    store.workbenchTab = .library
                    store.workbenchOpen = true
                }
            } else {
                store.selectedTab = .library
            }
            let route = LibraryRoute.pageDetail(id: id, title: title)
            if duoNav.libraryPath.last != route {
                duoNav.push(route)
            }
        case .design(let id, let title):
            let route = LibraryRoute.designDetail(id: id, title: title, screenId: screenId)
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
        case .topic:
            break
        }
    }

    private func headerCard(_ thread: ThreadSummary, assignmentPrompt: String?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(thread.typedStatus.label)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(statusTint(thread.typedStatus).opacity(0.18), in: Capsule())
                    .foregroundStyle(statusTint(thread.typedStatus))
                if controls.isInteractiveBranch {
                    Text("Branch")
                        .font(.caption2)
                        .foregroundStyle(palette.inkMuted)
                }
                Spacer()
            }
            if !thread.goal.isEmpty {
                Text(thread.goal)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink)
                    .lineLimit(assignmentPrompt != nil ? 1 : nil)
                    .truncationMode(.tail)
            }
            WorkerStatsLineView(
                thread: thread,
                segments: detail?.segments ?? [],
                events: detail?.events ?? [],
                catalogModels: store.modelsByProvider,
                usage: store.usageByOwner[threadId]
            )
            let subWorkers = mergedDirectChildren(
                of: thread.id,
                threadsById: store.threadsById,
                subtree: detail?.subtree ?? []
            )
            if !subWorkers.isEmpty {
                WorkerSubWorkersSectionView(children: subWorkers) { child in
                    if isPushed {
                        duoNav.pushThread(child.id, on: store.selectedTab)
                    } else {
                        store.selectedThreadId = child.id
                    }
                }
            }
            if let assignmentPrompt {
                AssignmentPromptDisclosure(
                    text: assignmentPrompt,
                    onOpenPage: { pageId, pageTitle in
                        openToolTarget(.page(id: pageId, title: pageTitle))
                    },
                    onOpenDesign: { designId, designTitle, screenId in
                        openToolTarget(.design(id: designId, title: designTitle), screenId: screenId)
                    }
                )
                .padding(.top, 2)
            }
            if !controls.isInteractiveBranch {
                HStack(spacing: 8) {
                    if controls.showsTellMain {
                        Button {
                            tellMain(about: thread)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "bubble.left")
                                    .font(.system(size: 11, weight: .medium))
                                Text("Tell Main")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(palette.inkSecondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(palette.bgElevated, in: Capsule())
                            .overlay(Capsule().strokeBorder(palette.line, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("worker-tell-main")
                    }

                    if controls.showsStopButton {
                        Button {
                            stopWorker()
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "stop.fill")
                                    .font(.system(size: 9, weight: .semibold))
                                Text("Stop")
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(palette.danger)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(palette.danger.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(working)
                        .accessibilityIdentifier("worker-stop")
                    }

                    Spacer()
                }
                .padding(.top, 2)
            }
        }
        .padding(12)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM))
        .overlay(
            RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM)
                .strokeBorder(palette.line, lineWidth: 0.75)
        )
    }

    private func threadEventRow(_ event: ThreadEvent) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if event.kind == "tool_result" || event.kind == "tool_call", let tool = event.tool {
                let row = ToolFormatter.resolveRow(
                    name: tool,
                    label: nil,
                    summary: event.summary,
                    durationMs: nil,
                    entities: store.toolEntityIndex
                )
                ToolCallRowView(row: row, ok: event.ok != false) { target in
                    openToolTarget(target)
                }
            } else if let text = event.text ?? event.message,
                      !text.isEmpty || !(event.attachmentBlobs?.isEmpty ?? true) {
                let rawAttachments = event.attachmentBlobs ?? []
                let isHuman = event.actor == "human"
                let showTextBubble = AttachmentBubbleRules.shouldShowTextBubble(
                    text: text,
                    attachmentBlobs: rawAttachments
                )
                let reflectionMarkdown = (isHuman || !showTextBubble) ? nil : ReflectionFormatter.formatMarkdown(text)
                let parsed = (isHuman || reflectionMarkdown != nil || !showTextBubble) ? nil : MarkdownRenderCache.shared.parsedNextDocument(for: text)
                let askParsed = parsed.map { AskDirective.extract(from: $0.cleanMarkdown) }
                VStack(alignment: isHuman ? .trailing : .leading, spacing: 6) {
                    if !rawAttachments.isEmpty {
                        AttachmentStripView(
                            hashes: rawAttachments,
                            alignment: isHuman ? .trailing : .leading,
                            largeLayout: posture.splitsWorkbench
                        )
                    }
                    if showTextBubble {
                    VStack(alignment: .leading, spacing: 8) {
                        MarkdownTextView(
                            markdown: reflectionMarkdown ?? askParsed?.cleanMarkdown ?? text,
                            onOpenPage: { pageId, pageTitle in
                                if !embedded && !isPushed {
                                    closeDetail()
                                }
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
                                if !embedded && !isPushed {
                                    closeDetail()
                                }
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
                            onBeforeEntityNavigation: {
                                if !embedded && !isPushed {
                                    closeDetail()
                                }
                            }
                        )
                        if reflectionMarkdown != nil {
                            DisclosureGroup("Raw JSON") {
                                ScrollView(.horizontal, showsIndicators: true) {
                                    #if canImport(UIKit)
                                    let pretty = ReflectionFormatter.prettyPrintedJSON(text)
                                    SelectableTextView(
                                        text: pretty,
                                        font: UIFont.monospacedSystemFont(ofSize: 11, weight: .regular),
                                        textColor: UIColor(palette.inkMuted),
                                        lineSpacing: 1.5,
                                        wrapsLines: false,
                                        fillsProposedWidth: false,
                                        tintColor: UIColor(palette.accent),
                                        contentKey: "\(palette.isDark ? "dark" : "light")|raw-json|\(pretty)"
                                    )
                                    #else
                                    Text(ReflectionFormatter.prettyPrintedJSON(text))
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(palette.inkMuted)
                                        .textSelection(.enabled)
                                    #endif
                                }
                                .padding(.top, 4)
                            }
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(palette.inkMuted)
                            .tint(palette.inkMuted)
                        }
                    }
                    .padding(10)
                    .background(
                        isHuman ? palette.userBubble : palette.surface.opacity(0.6),
                        in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM)
                    )
                    }
                    if !isHuman,
                       controls.showsComposer,
                       let ask = askParsed?.ask {
                        AskDirectiveCardView(directive: ask) { option in
                            steerText = NextDirective.appendDraft(option.label, to: steerText)
                            steerFocused = true
                        }
                    }
                    if !isHuman,
                       controls.showsComposer,
                       store.settings.showWhatNextCards,
                       let directive = parsed?.nextDirective {
                        WhatNextCardView(directive: directive) { draft in
                            steerText = NextDirective.appendDraft(draft, to: steerText)
                            steerFocused = true
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: isHuman ? .trailing : .leading)
            } else if let rawAttachments = event.attachmentBlobs, !rawAttachments.isEmpty {
                let isHuman = event.actor == "human"
                AttachmentStripView(
                    hashes: rawAttachments,
                    alignment: isHuman ? .trailing : .leading,
                    largeLayout: posture.splitsWorkbench
                )
                .frame(maxWidth: .infinity, alignment: isHuman ? .trailing : .leading)
            }
        }
    }

    private func worktreeCard(_ wt: ThreadWorktreeInfo) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Label("Worktree", systemImage: "folder")
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.inkSecondary)
            Text(wt.diffStat.isEmpty ? wt.path : wt.diffStat)
                .font(.caption2)
                .foregroundStyle(palette.inkMuted)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.surface.opacity(0.5), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
    }

    private var landBar: some View {
        VStack(spacing: 8) {
            Picker("Merge", selection: $mergeMode) {
                ForEach(MergeMode.allCases) { mode in
                    Text(mode.label).tag(mode)
                }
            }
            .pickerStyle(.segmented)

            HStack(spacing: 10) {
                Button {
                    Task {
                        working = true
                        let summary = thread?.landSummary ?? "Verified and landed from iOS"
                        await store.landThread(id: threadId, summary: summary, merge: mergeMode)
                        working = false
                        closeDetail()
                    }
                } label: {
                    Text("Land (\(mergeMode.label))")
                        .font(.caption.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(palette.positive.opacity(0.22), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM))
                        .foregroundStyle(palette.positive)
                }
                .buttonStyle(.plain)
                .disabled(working)

                Button {
                    Task {
                        working = true
                        await store.discardThread(id: threadId, reason: "Discarded from iOS")
                        working = false
                        closeDetail()
                    }
                } label: {
                    Text("Discard")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(palette.danger.opacity(0.16), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM))
                        .foregroundStyle(palette.danger)
                }
                .buttonStyle(.plain)
                .disabled(working)
            }
        }
        .padding(12)
        .background(palette.bgElevated)
        .overlay(alignment: .top) { Divider().overlay(palette.line) }
    }

    private var steerComposer: some View {
        HStack(spacing: 8) {
            TextField("Steer or message thread…", text: $steerText)
                .font(.subheadline)
                .focused($steerFocused)
                .textInputAutocapitalization(.sentences)
                .autocorrectionDisabled(false)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD))
                .foregroundStyle(palette.ink)

            Button {
                let text = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { return }
                steerText = ""
                Task { await store.steerThread(id: threadId, message: text) }
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 32, height: 32)
                    .background(palette.accent, in: Circle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(palette.bgElevated)
        .overlay(alignment: .top) { Divider().overlay(palette.line) }
    }

    private func statusTint(_ status: ThreadStatus) -> Color {
        switch status {
        case .readyToLand, .waitingApproval, .waitingHuman: return palette.warning
        case .landed: return palette.positive
        case .discarded, .failed: return palette.danger
        default: return palette.accent
        }
    }
}

public struct ThreadDetailSheet: View {
    let threadId: String

    public init(threadId: String) {
        self.threadId = threadId
    }

    public var body: some View {
        ThreadDetailView(threadId: threadId, embedded: false)
    }
}
