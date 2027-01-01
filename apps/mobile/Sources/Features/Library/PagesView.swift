import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public struct PagesView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var searchText = ""
    @State private var showCreate = false
    @State private var newTitle = ""
    @State private var ignoreTopicScope = false

    public init() {}

    public var body: some View {
        VStack(spacing: 0) {
            if !store.selectedTopicIds.isEmpty {
                TopicScopeBarView(
                    topicTitle: AboveComposerTraySnapshot.scopeTitle(for: store.selectedTopics, maxLength: 22),
                    isShowingAll: ignoreTopicScope,
                    onToggle: { ignoreTopicScope.toggle() }
                )
            }

            List {
                ForEach(filteredPages) { page in
                    NavigationLink(value: LibraryRoute.pageDetail(id: page.id, title: page.title)) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                if page.pinned {
                                    Image(systemName: "pin.fill")
                                        .font(.caption2)
                                        .foregroundStyle(palette.accent)
                                }
                                Text(page.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                    .lineLimit(1)
                                Spacer()
                                if page.openCommentCount > 0 {
                                    Label("\(page.openCommentCount)", systemImage: "bubble.right")
                                        .font(.caption2)
                                        .foregroundStyle(palette.warning)
                                }
                            }
                            if !page.bodyPreview.isEmpty {
                                Text(page.bodyPreview)
                                    .font(.caption)
                                    .foregroundStyle(palette.inkMuted)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 6) {
                                Text("\(page.kind.capitalized) · \(PitchforkTime.compactAge(since: page.updatedAt))")
                                    .font(.caption2)
                                    .foregroundStyle(palette.inkMuted)
                                if let topic = store.topic(forPageId: page.id) {
                                    Text("·")
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted.opacity(0.5))
                                    HStack(spacing: 2) {
                                        Text("#")
                                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                        Text(topic.title)
                                            .font(.caption2)
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(palette.inkMuted)
                                }
                            }
                        }
                        .padding(.vertical, 3)
                    }
                }
            }
            .listStyle(.plain)
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Pages")
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .searchable(text: $searchText, prompt: "Search pages")
        .onChange(of: store.selectedTopicIds) { _, _ in
            ignoreTopicScope = false
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    newTitle = ""
                    showCreate = true
                } label: {
                    Image(systemName: "plus")
                }
            }
        }
        .alert("New Page", isPresented: $showCreate) {
            TextField("Title", text: $newTitle)
            Button("Create") {
                let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !title.isEmpty else { return }
                Task { _ = await store.createPage(title: title, body: "# \(title)\n\n") }
            }
            Button("Cancel", role: .cancel) {}
        }
        .refreshable { await store.loadPages() }
        .task { await store.loadPages() }
    }

    private var filteredPages: [PageSummary] {
        TopicScopeFilter.filterPages(
            store.pages,
            topicIds: ignoreTopicScope ? [] : Set(store.selectedTopicIds),
            topics: store.topics,
            query: searchText
        )
    }
}

/// Calm inline scope bar shared by `PagesView` and `DesignsView` when a global Topic scope is active.
struct TopicScopeBarView: View {
    let topicTitle: String
    let isShowingAll: Bool
    let onToggle: () -> Void

    @Environment(\.palette) private var palette

    var body: some View {
        HStack(spacing: 6) {
            if isShowingAll {
                Text("Showing all")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                Spacer()
                Button("Filter #\(topicTitle)") {
                    PitchforkHaptics.selection()
                    onToggle()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
                .buttonStyle(.plain)
            } else {
                Text("Scope:")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                HStack(spacing: 2) {
                    Text("#")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(palette.inkMuted)
                    Text(topicTitle)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                }
                Text("·")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted.opacity(0.5))
                Button("Show all") {
                    PitchforkHaptics.selection()
                    onToggle()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(palette.inkSecondary)
                .buttonStyle(.plain)
                Spacer()
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(palette.bg)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(palette.line.opacity(0.65))
                .frame(height: 0.75)
        }
    }
}

struct PageDetailView: View {
    let pageId: String
    let initialTitle: String

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var detail: PageDetail?
    @State private var isEditing = false
    @State private var draftTitle = ""
    @State private var draftBody = ""
    @State private var showComments = false
    @State private var newComment = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let detail {
                    if isEditing {
                        TextField("Title", text: $draftTitle)
                            .font(.title3.weight(.semibold))
                            .padding(10)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                        TextEditor(text: $draftBody)
                            .font(.system(.caption, design: .monospaced))
                            .frame(minHeight: 360)
                            .padding(6)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                    } else {
                        MarkdownTableBodyView(markdown: detail.body)
                    }
                } else {
                    ProgressView("Loading page…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 40)
                }
            }
            .padding(16)
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle(detail?.title ?? initialTitle)
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showComments = true
                } label: {
                    Image(systemName: "bubble.right")
                }
                Button(isEditing ? "Save" : "Edit") {
                    if isEditing, let current = detail {
                        Task {
                            if let updated = await store.savePage(current, title: draftTitle, body: draftBody) {
                                detail = updated
                                isEditing = false
                                store.showToast("Saved page")
                            }
                        }
                    } else if let current = detail {
                        draftTitle = current.title
                        draftBody = current.body
                        isEditing = true
                    }
                }
            }
        }
        .sheet(isPresented: $showComments) {
            NavigationStack {
                VStack(spacing: 0) {
                    List {
                        ForEach(detail?.comments ?? []) { comment in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(comment.effectiveState.capitalized)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(comment.effectiveState == "draft" ? palette.warning : palette.accent)
                                    Spacer()
                                    Text(PitchforkTime.compactAge(since: comment.createdAt))
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                }
                                if let quote = comment.quote, !quote.isEmpty {
                                    #if canImport(UIKit)
                                    SelectableTextView(
                                        text: "“\(quote)”",
                                        font: UIFont.italicSystemFont(ofSize: 11),
                                        textColor: UIColor(palette.inkMuted),
                                        lineSpacing: 1.5,
                                        wrapsLines: true,
                                        fillsProposedWidth: true,
                                        tintColor: UIColor(palette.accent),
                                        contentKey: "\(palette.isDark ? "dark" : "light")|comment-quote|\(comment.id)|\(quote)"
                                    )
                                    #else
                                    Text("“\(quote)”")
                                        .font(.caption2.italic())
                                        .foregroundStyle(palette.inkMuted)
                                    #endif
                                }
                                #if canImport(UIKit)
                                SelectableTextView(
                                    text: comment.body,
                                    font: UIFont.systemFont(ofSize: 15, weight: .regular),
                                    textColor: UIColor(palette.ink),
                                    lineSpacing: 2,
                                    wrapsLines: true,
                                    fillsProposedWidth: true,
                                    tintColor: UIColor(palette.accent),
                                    contentKey: "\(palette.isDark ? "dark" : "light")|comment-body|\(comment.id)|\(comment.body)"
                                )
                                #else
                                Text(comment.body)
                                    .font(.subheadline)
                                    .foregroundStyle(palette.ink)
                                #endif
                            }
                            .padding(.vertical, 2)
                        }
                    }
                    HStack(spacing: 8) {
                        TextField("Add draft comment…", text: $newComment)
                            .font(.subheadline)
                            .textInputAutocapitalization(.sentences)
                            .autocorrectionDisabled(false)
                            .padding(10)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM))
                        Button("Add") {
                            let body = newComment.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !body.isEmpty else { return }
                            newComment = ""
                            Task {
                                guard let created = await store.addPageComment(pageId: pageId, body: body) else {
                                    return
                                }
                                store.addDraftReviewNote(ReviewNote(
                                    commentId: created.id,
                                    artifactKind: "page",
                                    artifactId: pageId,
                                    artifactTitle: detail?.title ?? initialTitle,
                                    body: body
                                ))
                                detail = await store.loadPageDetail(id: pageId)
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                    .padding(12)
                    .background(palette.bgElevated)
                }
                .navigationTitle("Comments")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        if !store.draftReviewNotes.isEmpty {
                            Button("Send (\(store.draftReviewNotes.count))") {
                                Task { await store.sendDraftReviews() }
                            }
                            .fontWeight(.semibold)
                        }
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { showComments = false }
                    }
                }
            }
            .presentationDetents([.medium, .large])
        }
        .task {
            detail = await store.loadPageDetail(id: pageId)
            if let title = detail?.title {
                store.reportViewport(kind: "page", title: title, artifactId: pageId)
            }
        }
    }
}

/// Renders Markdown paragraphs, headings, fenced code, lists, blockquotes, and GFM tables natively on iOS.
struct MarkdownTableBodyView: View {
    let markdown: String
    @Environment(DuoNavigationCoordinator.self) private var duoNav

    var body: some View {
        MarkdownTextView(
            markdown: markdown,
            onOpenPage: { pageId, pageTitle in
                let route = LibraryRoute.pageDetail(id: pageId, title: pageTitle)
                if duoNav.libraryPath.last != route {
                    duoNav.push(route)
                }
            },
            onOpenDesign: { designId, designTitle, screenId in
                let route = LibraryRoute.designDetail(id: designId, title: designTitle, screenId: screenId)
                if duoNav.libraryPath.last != route {
                    duoNav.push(route)
                }
            }
        )
    }
}
