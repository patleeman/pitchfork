import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

public struct DesignsView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var searchText = ""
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

            if filteredDesigns.isEmpty {
                emptyState
            } else {
                List {
                    ForEach(filteredDesigns) { design in
                        NavigationLink(value: LibraryRoute.designDetail(id: design.id, title: design.title)) {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(design.title)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(palette.ink)
                                    Spacer()
                                    let pins = design.openCommentCount + design.draftCommentCount
                                    if pins > 0 {
                                        Label("\(pins)", systemImage: "mappin.circle")
                                            .font(.caption2)
                                            .foregroundStyle(palette.warning)
                                    }
                                }
                                HStack(spacing: 6) {
                                    let elementCount = design.elementCount ?? design.board?.elements.count ?? 0
                                    let summaryParts = designMetaText(elementCount: elementCount, screenCount: design.screens.count, updatedAt: design.updatedAt)
                                    Text(summaryParts)
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                    if let topic = store.topic(forDesignId: design.id) {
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
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Designs")
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .searchable(text: $searchText, prompt: "Search designs")
        .onChange(of: store.selectedTopicIds) { _, _ in
            ignoreTopicScope = false
        }
        .refreshable { await store.loadDesigns() }
        .task { await store.loadDesigns() }
    }

    @ViewBuilder
    private var emptyState: some View {
        VStack(spacing: 12) {
            Spacer()
            if !store.designs.isEmpty && !ignoreTopicScope && !store.selectedTopicIds.isEmpty {
                Image(systemName: "line.3.horizontal.decrease.circle")
                    .font(.title2)
                    .foregroundStyle(palette.inkMuted)
                Text(store.selectedTopicIds.count == 1 ? "No designs in this topic" : "No designs in these topics")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                if !store.selectedTopics.isEmpty {
                    let scopeLabel = AboveComposerTraySnapshot.scopeTitle(for: store.selectedTopics, maxLength: 24)
                    Text("\(store.designs.count) \(store.designs.count == 1 ? "design is" : "designs are") outside #\(scopeLabel).")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .multilineTextAlignment(.center)
                }
                Button("Show all designs") {
                    PitchforkHaptics.selection()
                    ignoreTopicScope = true
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.accent)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                .buttonStyle(.plain)
            } else if let error = store.lastDesignsError, !error.isEmpty {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title2)
                    .foregroundStyle(palette.warning)
                Text("Couldn't load designs")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                Text(error)
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
                Button("Retry") {
                    PitchforkHaptics.selection()
                    Task { await store.loadDesigns() }
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(palette.accent)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                .buttonStyle(.plain)
            } else if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text("No matching designs")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.inkMuted)
            } else {
                Text("No designs yet")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.inkMuted)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func designMetaText(elementCount: Int, screenCount: Int, updatedAt: String) -> String {
        let age = PitchforkTime.compactAge(since: updatedAt)
        if elementCount == 0 && screenCount > 0 {
            return "\(screenCount) \(screenCount == 1 ? "screen" : "screens") · \(age)"
        }
        return "\(elementCount) elements · \(screenCount) \(screenCount == 1 ? "screen" : "screens") · \(age)"
    }

    private var filteredDesigns: [DesignSummary] {
        TopicScopeFilter.filterDesigns(
            store.designs,
            topicIds: ignoreTopicScope ? [] : Set(store.selectedTopicIds),
            topics: store.topics,
            query: searchText
        )
    }
}

struct DesignDetailView: View {
    let designId: String
    let initialTitle: String
    let initialScreenId: String?

    init(designId: String, initialTitle: String, initialScreenId: String? = nil) {
        self.designId = designId
        self.initialTitle = initialTitle
        self.initialScreenId = initialScreenId
    }

    typealias Mode = DesignDetailMode

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @State private var detail: DesignDetail?
    @State private var mode: Mode = .board
    @State private var didSelectInitialMode = false
    @State private var selectedScreenId: String?
    @State private var screenHTML: String?
    @State private var screenLoadError: String?
    @State private var isLoadingScreen = false
    @State private var fitWideScreen = true
    @State private var showExpandedSheet = false
    @State private var elements: [WhiteboardElement] = []
    @State private var showNotePrompt = false
    @State private var dropNoteText = ""
    @State private var dropPinMode = false
    @State private var pendingAnchor: DesignPoint?

    // Zoom & pan for whiteboard
    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero

    private var sortedScreens: [DesignScreen] {
        detail?.sortedScreens ?? []
    }

    private var selectedScreen: DesignScreen? {
        if let selectedScreenId {
            return sortedScreens.first(where: { $0.id == selectedScreenId })
        }
        return sortedScreens.first
    }

    private var hasWideSelectedScreen: Bool {
        guard let vp = selectedScreen?.viewport else { return false }
        return vp.width > 500
    }

    var body: some View {
        VStack(spacing: 0) {
            Picker("Mode", selection: $mode) {
                ForEach(Mode.allCases) { m in
                    Text(m.rawValue).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)

            if mode == .screen && sortedScreens.count > 1 {
                screenSwitcherBar
            }

            if mode == .board {
                whiteboardSurface
            } else {
                screenPreviewSurface
            }
        }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle(detail?.title ?? initialTitle)
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .toolbar {
            if mode == .board {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        dropPinMode.toggle()
                        store.showToast(dropPinMode ? "Tap canvas to drop pin" : "Pan mode")
                    } label: {
                        Image(systemName: dropPinMode ? "mappin.circle.fill" : "mappin.circle")
                            .foregroundStyle(dropPinMode ? palette.warning : palette.inkSecondary)
                    }
                    Button {
                        scale = 1.0
                        lastScale = 1.0
                        offset = .zero
                        lastOffset = .zero
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                    }
                    Button {
                        dropNoteText = ""
                        pendingAnchor = nil
                        showNotePrompt = true
                    } label: {
                        Image(systemName: "note.text.badge.plus")
                    }
                }
            } else if screenHTML != nil {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    if hasWideSelectedScreen {
                        Button {
                            PitchforkHaptics.selection()
                            fitWideScreen.toggle()
                        } label: {
                            Text(fitWideScreen ? "1:1" : "Fit")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.inkSecondary)
                        }
                    }
                    Button {
                        PitchforkHaptics.selection()
                        showExpandedSheet = true
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                    }
                }
            }
        }
        .sheet(isPresented: $showExpandedSheet) {
            if let html = screenHTML, !html.isEmpty {
                SandboxedHTMLSheetView(
                    title: selectedScreen?.title ?? detail?.title ?? initialTitle,
                    subtitle: selectedScreen?.caption,
                    html: html,
                    designViewport: selectedScreen?.viewport
                )
            }
        }
        .alert(pendingAnchor != nil ? "Add Comment Pin" : "Add Sticky Note", isPresented: $showNotePrompt) {
            TextField("Note text", text: $dropNoteText)
            Button("Save") {
                let text = dropNoteText.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !text.isEmpty else { return }
                if let anchor = pendingAnchor, let screenId = selectedScreen?.id {
                    Task {
                        guard let created = await store.addDesignPin(designId: designId, screenId: screenId, body: text, anchor: anchor) else {
                            return
                        }
                        store.addDraftReviewNote(ReviewNote(
                            commentId: created.id,
                            artifactKind: "design",
                            artifactId: designId,
                            artifactTitle: detail?.title ?? initialTitle,
                            body: text,
                            screenId: screenId
                        ))
                        detail = await store.loadDesignDetail(id: designId)
                    }
                } else {
                    let sticky = WhiteboardElement(
                        id: "el_\(UUID().uuidString.prefix(8))",
                        kind: "shape",
                        shape: "sticky",
                        x: 120 - Double(offset.width / max(scale, 0.2)),
                        y: 120 - Double(offset.height / max(scale, 0.2)),
                        w: 190,
                        h: 100,
                        label: text,
                        color: "#E5A94D"
                    )
                    elements.append(sticky)
                    Task { await store.saveBoard(designId: designId, elements: elements) }
                }
                pendingAnchor = nil
                dropPinMode = false
            }
            Button("Cancel", role: .cancel) { pendingAnchor = nil }
        }
        .task(id: designId) {
            // Apply cached detail synchronously if available to prevent a flash of empty Whiteboard.
            if let cached = store.designDetails[designId] {
                applyLoadedDetail(cached)
            } else if let initialScreenId, !initialScreenId.isEmpty {
                mode = .screen
                selectedScreenId = initialScreenId
            }

            if let loaded = await store.loadDesignDetail(id: designId) {
                applyLoadedDetail(loaded)
                store.reportViewport(kind: "design", title: loaded.title, artifactId: designId)
            }
        }
        .task(id: selectedScreenId) {
            guard let screenId = selectedScreenId, !screenId.isEmpty else { return }
            await loadScreen(screenId: screenId, forceRefresh: false)
        }
    }

    private func applyLoadedDetail(_ loaded: DesignDetail) {
        detail = loaded
        elements = loaded.board?.elements ?? []
        if !didSelectInitialMode {
            mode = loaded.defaultMode(initialScreenId: initialScreenId)
            didSelectInitialMode = true
        }
        if selectedScreenId == nil || !loaded.screens.contains(where: { $0.id == selectedScreenId }) {
            selectedScreenId = loaded.defaultScreenId(initialScreenId: initialScreenId)
        }
    }

    private func loadScreen(screenId: String, forceRefresh: Bool) async {
        let key = "\(designId)::\(screenId)"
        if !forceRefresh, let cached = store.designScreenHTMLCache[key], !cached.isEmpty {
            screenHTML = cached
            screenLoadError = nil
            isLoadingScreen = false
            return
        }
        isLoadingScreen = true
        screenLoadError = nil
        if forceRefresh {
            screenHTML = nil
        }
        defer { isLoadingScreen = false }
        let result = await store.fetchScreenHTMLResult(designId: designId, screenId: screenId, forceRefresh: forceRefresh)
        guard selectedScreenId == screenId else { return }
        switch result {
        case .success(let html):
            screenHTML = html
            screenLoadError = nil
        case .failure(let error):
            screenHTML = nil
            screenLoadError = error.localizedDescription
        }
    }

    private var screenSwitcherBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(sortedScreens) { screen in
                    let isSelected = screen.id == (selectedScreenId ?? sortedScreens.first?.id)
                    Button {
                        PitchforkHaptics.selection()
                        guard selectedScreenId != screen.id else { return }
                        selectedScreenId = screen.id
                        fitWideScreen = true
                    } label: {
                        Text(screen.compactChipLabel)
                            .font(.caption.weight(isSelected ? .semibold : .medium))
                            .foregroundStyle(isSelected ? palette.accent : palette.inkSecondary)
                            .lineLimit(1)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                isSelected ? palette.accent.opacity(0.14) : palette.surface,
                                in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous)
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(palette.line).frame(height: 0.5)
        }
    }

    @ViewBuilder
    private var screenPreviewSurface: some View {
        if sortedScreens.isEmpty && detail != nil {
            VStack(spacing: 8) {
                Spacer()
                Text("No HTML screens yet")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.inkMuted)
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.bg)
        } else if let error = screenLoadError, screenHTML == nil {
            VStack(spacing: 10) {
                Spacer()
                Image(systemName: "exclamationmark.triangle")
                    .font(.title3)
                    .foregroundStyle(palette.warning)
                Text("Couldn't load screen")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(palette.ink)
                Text(error)
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
                if let screenId = selectedScreen?.id {
                    Button("Retry") {
                        PitchforkHaptics.selection()
                        Task { await loadScreen(screenId: screenId, forceRefresh: true) }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS, style: .continuous))
                    .buttonStyle(.plain)
                }
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.bg)
        } else if let html = screenHTML, !html.isEmpty {
            #if canImport(UIKit) && canImport(WebKit)
            GeometryReader { geo in
                let vp = selectedScreen?.viewport
                let isWide = (vp?.width ?? 0) > Double(geo.size.width) && geo.size.width > 0
                if isWide && fitWideScreen, let vp, vp.height > 0 {
                    let aspectHeight = min(max(180, geo.size.height - 76), geo.size.width * CGFloat(vp.height / vp.width))
                    VStack(spacing: 12) {
                        Spacer(minLength: 8)
                        SandboxedHTMLWebView(
                            html: html,
                            surfaceColor: UIColor(palette.bg),
                            designViewport: vp,
                            containerWidth: geo.size.width,
                            forceNaturalScale: false
                        )
                        .frame(width: geo.size.width, height: aspectHeight)
                        .overlay(alignment: .top) {
                            Rectangle().fill(palette.line).frame(height: 0.5)
                        }
                        .overlay(alignment: .bottom) {
                            Rectangle().fill(palette.line).frame(height: 0.5)
                        }
                        screenMetadataCaption(viewport: vp)
                        Spacer(minLength: 8)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    SandboxedHTMLWebView(
                        html: html,
                        surfaceColor: UIColor(palette.bg),
                        designViewport: vp,
                        containerWidth: geo.size.width,
                        forceNaturalScale: isWide && !fitWideScreen
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .background(palette.bg)
            #else
            ScrollView {
                Text(html)
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(palette.ink)
                    .padding(14)
            }
            .background(palette.bg)
            #endif
        } else {
            VStack(spacing: 8) {
                Spacer()
                ProgressView().controlSize(.small)
                Text(isLoadingScreen ? "Loading screen…" : "Preparing preview…")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                Spacer()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(palette.bg)
        }
    }

    @ViewBuilder
    private func screenMetadataCaption(viewport: DesignViewport) -> some View {
        VStack(spacing: 4) {
            if let screen = selectedScreen {
                let roundLabel = detail?.roundTitle(for: screen.round).map { "R\(screen.round) · \($0)" } ?? "R\(screen.round)"
                Text("\(roundLabel) · \(Int(viewport.width.rounded()))×\(Int(viewport.height.rounded()))")
                    .font(.caption2.weight(.medium))
                    .tabularDigits()
                    .foregroundStyle(palette.inkSecondary)
                if let caption = screen.caption, !caption.isEmpty {
                    Text(caption)
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 18)
                }
            }
        }
    }

    private var whiteboardSurface: some View {
        ZStack(alignment: .bottomLeading) {
            Canvas { context, size in
                context.translateBy(x: offset.width, y: offset.height)
                context.scaleBy(x: scale, y: scale)

                // Subtle dot grid
                let gridStep: CGFloat = 32
                let dotColor = palette.ink.opacity(0.08)
                var gx: CGFloat = -640
                while gx <= size.width + 640 {
                    var gy: CGFloat = -640
                    while gy <= size.height + 640 {
                        context.fill(Path(ellipseIn: CGRect(x: gx - 1, y: gy - 1, width: 2, height: 2)), with: .color(dotColor))
                        gy += gridStep
                    }
                    gx += gridStep
                }

                for el in elements {
                    drawElement(el, in: &context)
                }

                for comment in detail?.comments ?? [] {
                    if let anchor = comment.anchor {
                        let center = CGPoint(x: anchor.x, y: anchor.y)
                        let rect = CGRect(x: center.x - 11, y: center.y - 11, width: 22, height: 22)
                        context.fill(Path(ellipseIn: rect), with: .color(palette.warning))
                        let pinText = Text("\(comment.pin)").font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                        context.draw(pinText, at: center)
                    }
                }
            }
            .contentShape(Rectangle())
            .gesture(
                SpatialTapGesture()
                    .onEnded { value in
                        guard dropPinMode else { return }
                        let canvasX = Double((value.location.x - offset.width) / max(scale, 0.2))
                        let canvasY = Double((value.location.y - offset.height) / max(scale, 0.2))
                        pendingAnchor = DesignPoint(x: canvasX, y: canvasY)
                        dropNoteText = ""
                        showNotePrompt = true
                    }
            )
            .gesture(
                DragGesture()
                    .onChanged { value in
                        guard !dropPinMode else { return }
                        offset = CGSize(
                            width: lastOffset.width + value.translation.width,
                            height: lastOffset.height + value.translation.height
                        )
                    }
                    .onEnded { _ in
                        lastOffset = offset
                    }
            )
            .simultaneousGesture(
                MagnifyGesture()
                    .onChanged { value in
                        scale = min(4.0, max(0.35, lastScale * value.magnification))
                    }
                    .onEnded { _ in
                        lastScale = scale
                    }
            )

            Text("\(Int(round(scale * 100)))% · \(elements.count) items")
                .font(.caption2.weight(.medium))
                .tabularDigits()
                .foregroundStyle(palette.inkSecondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .pitchforkGlass(cornerRadius: PitchforkMetrics.radiusPill)
                .padding(12)
        }
        .background(palette.bg)
    }

    private func drawElement(_ el: WhiteboardElement, in context: inout GraphicsContext) {
        let strokeColor = PitchforkPalette.color(fromHex: el.color, fallback: palette.inkSecondary)
        switch el.kind {
        case "shape":
            let rect = CGRect(x: el.x ?? 0, y: el.y ?? 0, width: el.w ?? 160, height: el.h ?? 80)
            let isSticky = el.shape == "sticky"
            let path: Path
            if el.shape == "ellipse" {
                path = Path(ellipseIn: rect)
            } else if el.shape == "diamond" {
                var p = Path()
                p.move(to: CGPoint(x: rect.midX, y: rect.minY))
                p.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
                p.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
                p.addLine(to: CGPoint(x: rect.minX, y: rect.midY))
                p.closeSubpath()
                path = p
            } else {
                path = Path(roundedRect: rect, cornerRadius: el.shape == "rect" ? 2 : 10)
            }
            let fill = isSticky ? strokeColor.opacity(0.22) : strokeColor.opacity(0.12)
            context.fill(path, with: .color(fill))
            context.stroke(path, with: .color(strokeColor), lineWidth: isSticky ? 1.5 : 1.25)
            if let label = el.label, !label.isEmpty {
                let text = Text(label).font(.system(size: 12, weight: .medium)).foregroundStyle(palette.ink)
                context.draw(text, in: rect.insetBy(dx: 8, dy: 8))
            }

        case "arrow":
            let p1 = CGPoint(x: el.x1 ?? 0, y: el.y1 ?? 0)
            let p2 = CGPoint(x: el.x2 ?? 80, y: el.y2 ?? 0)
            var line = Path()
            line.move(to: p1)
            line.addLine(to: p2)
            context.stroke(line, with: .color(strokeColor), lineWidth: 1.5)
            let angle = atan2(p2.y - p1.y, p2.x - p1.x)
            var head = Path()
            let size: CGFloat = 8
            head.move(to: p2)
            head.addLine(to: CGPoint(x: p2.x - size * cos(angle - .pi / 6), y: p2.y - size * sin(angle - .pi / 6)))
            head.move(to: p2)
            head.addLine(to: CGPoint(x: p2.x - size * cos(angle + .pi / 6), y: p2.y - size * sin(angle + .pi / 6)))
            context.stroke(head, with: .color(strokeColor), lineWidth: 1.5)
            if let label = el.label, !label.isEmpty {
                let mid = CGPoint(x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 - 10)
                context.draw(Text(label).font(.system(size: 10)).foregroundStyle(palette.inkMuted), at: mid)
            }

        case "draw":
            guard let pts = el.points, pts.count > 1 else { return }
            var path = Path()
            path.move(to: CGPoint(x: pts[0][0], y: pts[0][1]))
            for pt in pts.dropFirst() where pt.count >= 2 {
                path.addLine(to: CGPoint(x: pt[0], y: pt[1]))
            }
            context.stroke(path, with: .color(strokeColor), style: StrokeStyle(lineWidth: el.width ?? 2, lineCap: .round, lineJoin: .round))

        case "text":
            let pt = CGPoint(x: el.x ?? 0, y: el.y ?? 0)
            let fontSize = CGFloat(el.fontSize ?? 14)
            let txt = Text(el.text ?? el.label ?? "").font(.system(size: fontSize, weight: .semibold)).foregroundStyle(palette.ink)
            context.draw(txt, at: pt, anchor: .topLeading)

        case "image":
            let rect = CGRect(x: el.x ?? 0, y: el.y ?? 0, width: el.w ?? 200, height: el.h ?? 140)
            let path = Path(roundedRect: rect, cornerRadius: 8)
            context.fill(path, with: .color(palette.surface))
            context.stroke(path, with: .color(palette.lineStrong), lineWidth: 1)
            #if canImport(UIKit)
            if let hash = el.blobHash, let data = store.blobCache[hash], let uiImg = UIImage(data: data) {
                context.draw(Image(uiImage: uiImg), in: rect)
                return
            }
            #endif
            context.draw(Text(el.caption ?? "Image").font(.caption).foregroundStyle(palette.inkMuted), at: CGPoint(x: rect.midX, y: rect.midY))

        default:
            break
        }
    }
}
