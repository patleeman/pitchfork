import SwiftUI

/// Reusable curated Projects list used in BOTH the unfolded iPhone Duo left/right rail
/// and the folded Duo / phone Projects switcher sheet.
public struct ProjectsSidebarView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    var embeddedInPane: Bool = false
    var onSelectProject: ((String?) -> Void)?
    var onOpenLibrary: (() -> Void)?
    var onOpenWiki: (() -> Void)?
    var onOpenSettings: (() -> Void)?

    @State private var showNewProject = false
    @State private var newProjectTitle = ""
    @State private var newProjectDelegated = false
    @State private var isCreating = false
    @State private var showOlderProjects = false

    public init(
        embeddedInPane: Bool = false,
        onSelectProject: ((String?) -> Void)? = nil,
        onOpenLibrary: (() -> Void)? = nil,
        onOpenWiki: (() -> Void)? = nil,
        onOpenSettings: (() -> Void)? = nil
    ) {
        self.embeddedInPane = embeddedInPane
        self.onSelectProject = onSelectProject
        self.onOpenLibrary = onOpenLibrary
        self.onOpenWiki = onOpenWiki
        self.onOpenSettings = onOpenSettings
    }

    public var body: some View {
        let partitioned = ProjectPresentation.partitionAndSort(
            topics: store.topics,
            threads: store.threadsById,
            sortMode: store.projectSortMode
        )

        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if embeddedInPane {
                    primaryNavSection
                    sectionDivider
                }

                projectsHeader

                if showNewProject {
                    newProjectForm
                }

                if partitioned.active.isEmpty && partitioned.parked.isEmpty {
                    Text("No active projects yet. Tap + New Project to start one.")
                        .font(.system(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                } else {
                    VStack(spacing: 2) {
                        ForEach(partitioned.active) { topic in
                            projectRow(topic, isMuted: false)
                        }
                        if !partitioned.parked.isEmpty {
                            ForEach(partitioned.parked) { topic in
                                projectRow(topic, isMuted: true)
                            }
                        }
                    }
                    .padding(.horizontal, 8)
                }

                if !partitioned.older.isEmpty {
                    Button {
                        withAnimation(.easeOut(duration: 0.16)) {
                            showOlderProjects.toggle()
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showOlderProjects ? "chevron.down" : "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                            Text("Older Projects")
                                .font(.system(size: 12, weight: .medium))
                            Text("\(partitioned.older.count)")
                                .font(.system(size: 11))
                                .tabularDigits()
                            Spacer()
                        }
                        .foregroundStyle(palette.inkMuted)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if showOlderProjects {
                        VStack(spacing: 2) {
                            ForEach(partitioned.older) { topic in
                                projectRow(topic, isMuted: true)
                            }
                        }
                        .padding(.horizontal, 8)
                    }
                }

                if embeddedInPane {
                    sectionDivider
                    Button {
                        PitchforkHaptics.light()
                        onOpenSettings?()
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "gearshape")
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(palette.inkMuted)
                                .frame(width: 20)
                            Text("Settings")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundStyle(palette.inkSecondary)
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.bottom, 20)
        }
        .background(embeddedInPane ? palette.surface.opacity(0.45) : palette.bg)
    }

    private var primaryNavSection: some View {
        VStack(alignment: .leading, spacing: 2) {
            navButton(
                title: "Main",
                subtitle: "Continuous chat & quiet updates",
                icon: "bubble.left.and.text.bubble.right",
                isActive: store.selectedTab == .main && store.activeTopicId == nil
            ) {
                store.clearTopicScope()
                onSelectProject?(nil)
            }

            navButton(
                title: "Library",
                subtitle: "Pages & Designs",
                icon: "square.grid.2x2",
                isActive: false
            ) {
                onOpenLibrary?()
            }

            navButton(
                title: "Wiki",
                subtitle: "Policy, usage & cull review",
                icon: "books.vertical",
                isActive: false
            ) {
                onOpenWiki?()
            }
        }
        .padding(.horizontal, 8)
        .padding(.top, 10)
    }

    private func navButton(
        title: String,
        subtitle: String,
        icon: String,
        isActive: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            PitchforkHaptics.light()
            action()
        } label: {
            HStack(spacing: 10) {
                Image(systemName: icon)
                    .font(.system(size: 14, weight: isActive ? .semibold : .medium))
                    .foregroundStyle(isActive ? palette.accent : palette.inkSecondary)
                    .frame(width: 20)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.system(size: 13.5, weight: isActive ? .semibold : .medium))
                        .foregroundStyle(palette.ink)
                    Text(subtitle)
                        .font(.system(size: 11))
                        .foregroundStyle(palette.inkMuted)
                }
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                isActive ? palette.surfaceHover : Color.clear,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var projectsHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("PROJECTS")
                    .font(.system(size: 11, weight: .semibold))
                    .tracking(0.45)
                    .foregroundStyle(palette.inkMuted)

                Spacer()

                Picker("Sort", selection: Binding(
                    get: { store.projectSortMode },
                    set: { store.projectSortMode = $0 }
                )) {
                    ForEach(ProjectSortMode.allCases) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .frame(width: 132)

                Button {
                    PitchforkHaptics.light()
                    withAnimation(.easeOut(duration: 0.16)) {
                        showNewProject.toggle()
                    }
                } label: {
                    Image(systemName: showNewProject ? "xmark" : "plus")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.inkSecondary)
                        .frame(width: 26, height: 26)
                        .background(palette.surfaceHover, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(showNewProject ? "Close new project form" : "New Project")
            }

            if store.activeTopicId != nil {
                Button {
                    PitchforkHaptics.light()
                    store.clearTopicScope()
                    onSelectProject?(nil)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "line.3.horizontal.decrease.circle")
                            .font(.system(size: 11))
                        Text("Show All Projects")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(palette.accent)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, embeddedInPane ? 2 : 12)
        .padding(.bottom, 8)
    }

    private var newProjectForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("Project name…", text: $newProjectTitle)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(palette.bg, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                )

            HStack {
                Toggle("Delegated", isOn: $newProjectDelegated)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(palette.inkSecondary)
                    .toggleStyle(.switch)
                    .controlSize(.mini)

                Spacer(minLength: 10)

                Button("Create") {
                    Task { await submitNewProject() }
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    newProjectTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isCreating
                        ? palette.inkMuted.opacity(0.45)
                        : palette.accent,
                    in: Capsule()
                )
                .disabled(newProjectTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isCreating)
                .buttonStyle(.plain)
            }
        }
        .padding(10)
        .background(palette.bgElevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 0.75)
        )
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
    }

    private func projectRow(_ topic: Topic, isMuted: Bool) -> some View {
        let isSelected = store.activeTopicId == topic.id
        let blurb = ProjectPresentation.statusBlurb(for: topic, threads: store.threadsById, monologueEnabled: store.monologueEnabled)
        let latestISO = ProjectPresentation.latestActivityISO(for: topic, threads: store.threadsById)
        let hasUnreadQuiet = (topic.unreadQuietCount ?? 0) > 0

        return Button {
            PitchforkHaptics.selection()
            if isSelected {
                store.clearTopicScope()
                onSelectProject?(nil)
            } else {
                store.selectSingleTopic(topic.id)
                onSelectProject?(topic.id)
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    if topic.isDelegated {
                        Image(systemName: "sparkles")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(palette.accent)
                            .accessibilityLabel("Delegated")
                    }

                    Text(topic.title)
                        .font(.system(size: 13.5, weight: isSelected ? .semibold : .medium))
                        .foregroundStyle(isMuted ? palette.inkMuted : palette.ink)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if let latestISO {
                        Text(PitchforkTime.compactAge(since: latestISO))
                            .font(.system(size: 11))
                            .tabularDigits()
                            .foregroundStyle(palette.inkMuted)
                    }

                    if hasUnreadQuiet {
                        Circle()
                            .fill(palette.accent)
                            .frame(width: 7, height: 7)
                            .accessibilityLabel("Unread quiet updates")
                    }
                }

                Text(blurb.text)
                    .font(.system(size: 11.5))
                    .foregroundStyle(
                        blurb.tone == .warning
                            ? palette.warning
                            : (isMuted ? palette.inkMuted.opacity(0.85) : palette.inkSecondary)
                    )
                    .lineLimit(1)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                isSelected ? palette.surfaceHover : Color.clear,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(isMuted && !isSelected ? 0.72 : 1.0)
    }

    private var sectionDivider: some View {
        Rectangle()
            .fill(palette.line)
            .frame(height: 0.75)
            .padding(.vertical, 10)
            .padding(.horizontal, 12)
    }

    private func submitNewProject() async {
        let title = newProjectTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, !isCreating else { return }
        isCreating = true
        defer { isCreating = false }
        let ok = await store.createProject(
            title: title,
            ownershipMode: newProjectDelegated ? .delegated : .pairing
        )
        if ok {
            newProjectTitle = ""
            newProjectDelegated = false
            withAnimation(.easeOut(duration: 0.16)) {
                showNewProject = false
            }
        }
    }
}

/// Sheet wrapper for choosing/creating curated Projects on folded Duo or phone posture.
public struct ProjectsSwitcherSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.palette) private var palette

    public init() {}

    public var body: some View {
        NavigationStack {
            ProjectsSidebarView(
                embeddedInPane: false,
                onSelectProject: { _ in dismiss() }
            )
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
