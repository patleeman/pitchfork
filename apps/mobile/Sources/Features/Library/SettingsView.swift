import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

public struct SettingsView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(DuoNavigationCoordinator.self) private var duoNav
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture

    @State private var triageMode = "tag_only"
    @State private var committedTriageMode = "tag_only"
    @State private var triageLoaded = false
    @State private var savingTriageMode = false
    @State private var triageError: String?
    @State private var busyExtensionIds: Set<String> = []
    @State private var reloadingExtensions = false
    @State private var reviewedExtension: (id: String, tab: ExtensionReviewSheet.InitialTab)?
    @State private var showRawEditor = false
    @State private var rawDraft = ""
    @State private var showServerEditor = false
    @State private var editingServerID: String?
    @State private var editingOriginalURL = ""
    @State private var editingHasStoredToken = false
    @State private var editingName = ""
    @State private var editingURL = ""
    @State private var editingToken = ""
    @State private var editingBusy = false
    @State private var editingStatus: String?
    @State private var switchingServerID: String?
    @State private var serverToDelete: SavedServer?

    public init() {}

    /// Pure state transition for `triageMode` updates; returns `nil` when cancelled so stale
    /// connection-switch responses never overwrite current UI state.
    @MainActor
    static func applyTriageModeChange(
        requested: String,
        committed: String,
        store: PitchforkStore
    ) async -> (triageMode: String, committedTriageMode: String, error: String?)? {
        switch await store.patchTriageMode(requested, previous: committed) {
        case .success(let confirmed):
            return (triageMode: confirmed, committedTriageMode: confirmed, error: nil)
        case .failure(let error):
            guard !(error is CancellationError) else { return nil }
            let message = "Couldn't update decision model: \(error.localizedDescription)"
            store.showToast(message)
            return (triageMode: committed, committedTriageMode: committed, error: message)
        }
    }

    public var body: some View {
        @Bindable var settings = store.settings

        Form {
            Section("Servers") {
                Toggle("Demo preview mode", isOn: Binding(
                    get: { store.settings.demoMode },
                    set: { enabled in
                        if enabled { store.activateDemoMode() }
                        else { store.settings.demoMode = false }
                    }
                ))

                if !store.settings.savedServers.isEmpty {
                    SavedServersList(
                        servers: store.settings.savedServers,
                        activeServerID: store.settings.activeServerId,
                        activeConnectionState: store.connectionState,
                        switchingServerID: switchingServerID,
                        embeddedInForm: true,
                        onSelect: { server in
                            switchingServerID = server.id
                            Task {
                                await store.switchServer(id: server.id)
                                switchingServerID = nil
                            }
                        },
                        onEdit: beginServerEdit,
                        onDelete: { server in serverToDelete = server }
                    )
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 4))
                }

                ForEach(store.settings.savedServers) { server in
                    if editingServerID == server.id {
                        let sameURL = AppSettings.normalizeURL(editingURL) == AppSettings.normalizeURL(editingOriginalURL)
                        ServerManualForm(
                            displayName: $editingName,
                            serverURL: $editingURL,
                            token: $editingToken,
                            tokenPlaceholder: (sameURL && editingHasStoredToken) ? "Unchanged (stored in Keychain)" : "Optional, stored in Keychain",
                            busy: editingBusy,
                            testStatus: editingStatus
                        ) {
                            Task { await saveServerEdit() }
                        }
                        Button("Cancel Edit") { cancelServerEdit() }
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .foregroundStyle(palette.inkSecondary)
                            .buttonStyle(.plain)
                    }
                }

                Button {
                    showServerEditor = true
                } label: {
                    Label("Add Server", systemImage: "plus.circle")
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .foregroundStyle(palette.accent)
                }
            }

            Section("Appearance") {
                Picker("Theme", selection: $settings.themeMode) {
                    ForEach(AppThemeMode.allCases) { mode in
                        Text(mode.title).tag(mode)
                    }
                }
                Toggle("Haptics", isOn: $settings.hapticsEnabled)
                Toggle("What next? cards", isOn: Binding(
                    get: { store.settings.showWhatNextCards },
                    set: { enabled in
                        Task { await store.setWhatNextCardsEnabled(enabled) }
                    }
                ))
            }

            Section {
                TextField("👍 Agree, 👎 Disagree, ✅ Do it, ❓ Clarify", text: $settings.emojiReactionsRaw)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                let previewItems = store.settings.parsedEmojiReactions
                if !previewItems.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(previewItems) { item in
                                Text(item.text)
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(palette.ink)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 5)
                                    .background(palette.surfaceHover, in: Capsule())
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
                HStack(spacing: 12) {
                    Button("Reset defaults") {
                        settings.emojiReactionsRaw = EmojiReactionParser.defaultItems
                    }
                    .font(.caption.weight(.medium))
                    Spacer()
                    Button("Use compact set") {
                        settings.emojiReactionsRaw = EmojiReactionParser.quickPreset
                    }
                    .font(.caption.weight(.medium))
                }
                Toggle("Assistant message actions", isOn: $settings.showReactionsInAssistantBar)
                Toggle("Text selection menu", isOn: $settings.showReactionsInSelectionMenu)
            } header: {
                Text("Quick Reactions")
            } footer: {
                Text("Up to 8 comma-separated emoji reactions. Leave blank to hide quick reaction buttons.")
            }

            Section("Models & Triage") {
                Button {
                    store.showModelPicker = true
                } label: {
                    LabeledContent("Default model", value: store.currentModel.isEmpty ? "Daemon default" : store.currentModel)
                }

                Picker("Decision model", selection: $triageMode) {
                    Text("Off").tag("off")
                    Text("Tag & group").tag("tag_only")
                    Text("Auto-fork").tag("auto_fork")
                }
                .disabled(savingTriageMode)
                .onChange(of: triageMode) { _, newValue in
                    guard triageLoaded, newValue != committedTriageMode else { return }
                    let previous = committedTriageMode
                    savingTriageMode = true
                    triageError = nil
                    Task {
                        defer { savingTriageMode = false }
                        guard let next = await Self.applyTriageModeChange(
                            requested: newValue,
                            committed: previous,
                            store: store
                        ) else { return }
                        triageMode = next.triageMode
                        committedTriageMode = next.committedTriageMode
                        triageError = next.error
                    }
                }
                if let triageError {
                    Text(triageError)
                        .font(.caption2)
                        .foregroundStyle(palette.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            Section("Providers") {
                if store.providers.isEmpty {
                    Text("No providers loaded.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                } else {
                    ForEach(store.providers) { prov in
                        HStack {
                            Circle()
                                .fill(prov.health?.status == "ok" ? palette.positive : palette.inkMuted)
                                .frame(width: 7, height: 7)
                            Text(ProviderDisplayName.format(prov.id))
                            Spacer()
                            Text(prov.health?.message ?? (prov.enabled == false ? "Disabled" : "Ready"))
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                    }
                }
            }

            Section("Notifications") {
                LabeledContent("Status") {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(pushStatusColor)
                            .frame(width: 7, height: 7)
                        Text(pushStatusLabel)
                            .font(.subheadline)
                            .foregroundStyle(palette.inkMuted)
                    }
                }

                if !store.isPushAuthorized {
                    Button("Enable Push Notifications") {
                        Task {
                            await store.requestPushPermissionAndRegister()
                        }
                    }
                    .fontWeight(.medium)
                }

                if !store.settings.apnsDeviceToken.isEmpty {
                    LabeledContent("Device token", value: "\(store.settings.apnsDeviceToken.prefix(12))…")

                    Button {
                        Task {
                            await store.sendTestPush()
                        }
                    } label: {
                        HStack {
                            Text("Send Test Push")
                            Spacer()
                            if store.isSendingTestPush {
                                ProgressView().controlSize(.small)
                            }
                        }
                    }
                    .disabled(store.isSendingTestPush || store.isDemo)

                    Button {
                        Task {
                            await store.reregisterPushDevice()
                        }
                    } label: {
                        HStack {
                            Text("Re-register Device")
                                .font(.subheadline)
                                .foregroundStyle(palette.inkMuted)
                            Spacer()
                            if store.isRegisteringPush {
                                ProgressView().controlSize(.small)
                            }
                        }
                    }
                    .disabled(store.isRegisteringPush || store.isDemo)

                    if store.pushRouteMissing {
                        Button("Copy fk notify apns-add snippet") {
                            let bundleId = Bundle.main.bundleIdentifier ?? "com.example.pitchfork"
                            let cmd = "fk notify apns-add phone --key /path/to/AuthKey.p8 --key-id KEYID --team-id TEAMID --bundle \(bundleId) --device \(store.settings.apnsDeviceToken)"
                            #if canImport(UIKit)
                            UIPasteboard.general.string = cmd
                            #endif
                            store.showToast("Copied command")
                        }
                        .font(.caption)
                    }
                } else if store.isPushAuthorized && !store.isDemo {
                    Button {
                        Task {
                            await store.reregisterPushDevice()
                        }
                    } label: {
                        HStack {
                            Text("Re-register Device")
                                .font(.subheadline)
                                .foregroundStyle(palette.inkMuted)
                            Spacer()
                            if store.isRegisteringPush {
                                ProgressView().controlSize(.small)
                            }
                        }
                    }
                    .disabled(store.isRegisteringPush)
                }

                if let note = store.pushRegistrationNote {
                    Text(note)
                        .font(.caption2)
                        .foregroundStyle(palette.inkMuted)
                }
            }

            Section("Extensions") {
                if store.extensionsList.isEmpty {
                    Text("No extensions reported.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                } else {
                    ForEach(store.extensionsList) { ext in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .center, spacing: 8) {
                                Button {
                                    reviewedExtension = (id: ext.id, tab: .review)
                                } label: {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(ExtensionTextSanitizer.sanitize(ext.name))
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(palette.ink)
                                                .lineLimit(1)
                                            Text(ExtensionTextSanitizer.sanitize(ext.version))
                                                .font(.caption2)
                                                .tabularDigits()
                                                .foregroundStyle(palette.inkMuted)
                                        }
                                        Text(ExtensionTextSanitizer.sanitize(ext.description))
                                            .font(.caption2)
                                            .foregroundStyle(palette.inkMuted)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                if ext.isUserExtension {
                                    let isPaused = ext.needsApproval || ext.hasTrippedHookBreaker
                                    Toggle(
                                        "",
                                        isOn: Binding(
                                            get: { !isPaused && ext.isEnabled },
                                            set: { enabled in
                                                guard !busyExtensionIds.contains(ext.id) else { return }
                                                busyExtensionIds.insert(ext.id)
                                                Task {
                                                    defer { busyExtensionIds.remove(ext.id) }
                                                    _ = await store.setExtensionEnabled(id: ext.id, enabled: enabled)
                                                }
                                            }
                                        )
                                    )
                                    .labelsHidden()
                                    .disabled(busyExtensionIds.contains(ext.id) || store.isDemo || isPaused)
                                    .accessibilityLabel("Enable \(ext.name)")
                                } else {
                                    Text("Built-in")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(palette.inkMuted)
                                }
                            }

                            if ext.isUserExtension || ext.hasTrippedHookBreaker {
                                HStack(spacing: 6) {
                                    Text(ext.statusLabel)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(
                                            (ext.hasTrippedHookBreaker || ext.needsApproval)
                                                ? palette.warning
                                                : (ext.loadError != nil ? palette.danger : palette.inkSecondary)
                                        )
                                        .padding(.horizontal, 7)
                                        .padding(.vertical, 2)
                                        .background(
                                            ((ext.hasTrippedHookBreaker || ext.needsApproval)
                                                ? palette.warning
                                                : (ext.loadError != nil ? palette.danger : palette.inkSecondary)
                                            ).opacity(0.14),
                                            in: Capsule()
                                        )

                                    if ext.isTierCFrontend {
                                        Text("Desktop-only UI")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(palette.inkMuted)
                                    }

                                    Spacer(minLength: 4)

                                    if ext.needsApproval {
                                        Button("Review…") {
                                            reviewedExtension = (id: ext.id, tab: .review)
                                        }
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.accent)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(palette.accentSoft, in: Capsule())
                                        .frame(minWidth: 44, minHeight: 44)
                                        .contentShape(Rectangle())
                                        .buttonStyle(.plain)
                                    } else if !ext.settingsFields.isEmpty {
                                        Button("Configure") {
                                            reviewedExtension = (id: ext.id, tab: .settings)
                                        }
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(palette.accent)
                                        .frame(minHeight: 34)
                                        .buttonStyle(.plain)
                                    } else if let firstPanel = ext.panels?.first {
                                        Button("Open") {
                                            duoNav.pushLibrary(
                                                .extensionPanel(extId: ext.id, panelId: firstPanel.id, title: firstPanel.title, fallbackViewId: firstPanel.fallbackViewId),
                                                on: store.selectedTab
                                            )
                                        }
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(palette.accent)
                                        .frame(minHeight: 34)
                                        .buttonStyle(.plain)
                                    } else if let firstView = ext.views?.first {
                                        Button("Open") {
                                            duoNav.pushLibrary(
                                                .extensionView(extId: ext.id, viewId: firstView.id, title: firstView.title),
                                                on: store.selectedTab
                                            )
                                        }
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(palette.accent)
                                        .frame(minHeight: 34)
                                        .buttonStyle(.plain)
                                    }
                                }
                            }

                            if let loadError = ext.loadError, !loadError.isEmpty {
                                let cleanErr = ExtensionTextSanitizer.sanitize(loadError)
                                let isEscalationNote = ext.hasEscalation || cleanErr.lowercased().contains("escalation")
                                Text(isEscalationNote && cleanErr.lowercased().hasPrefix("capability escalation paused:")
                                     ? "Escalation paused — requests " + cleanErr.dropFirst("capability escalation paused:".count).trimmingCharacters(in: .whitespaces)
                                     : cleanErr)
                                    .font(.caption2)
                                    .foregroundStyle(isEscalationNote ? palette.warning : palette.danger)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }

                if !store.isDemo {
                    Button {
                        guard !reloadingExtensions else { return }
                        reloadingExtensions = true
                        Task {
                            defer { reloadingExtensions = false }
                            _ = await store.reloadExtensions()
                        }
                    } label: {
                        HStack {
                            Text("Reload Extensions")
                                .font(.subheadline)
                            Spacer()
                            if reloadingExtensions {
                                ProgressView().controlSize(.small)
                            }
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .disabled(reloadingExtensions)
                }
            }

            Section("Advanced") {
                Button("Edit raw settings.json") {
                    rawDraft = store.settingsRawText
                    showRawEditor = true
                }
                Button("Clear offline cache", role: .destructive) {
                    store.clearOfflineCache()
                }
            }

            Section("About") {
                LabeledContent("Version", value: AppVersionInfo.displayString())
            }
        }
        .scrollContentBackground(.hidden)
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .sheet(isPresented: $showRawEditor) {
            NavigationStack {
                TextEditor(text: $rawDraft)
                    .font(.system(.caption, design: .monospaced))
                    .padding(10)
                    .background(palette.bg)
                    .navigationTitle("settings.json")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button("Cancel") { showRawEditor = false }
                        }
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("Save") {
                                Task {
                                    if await store.saveSettingsRaw(rawDraft) {
                                        showRawEditor = false
                                    }
                                }
                            }
                            .fontWeight(.semibold)
                        }
                    }
            }
        }
        .sheet(isPresented: $showServerEditor) {
            ServerEditorSheet()
        }
        .confirmationDialog("Remove this server and its Keychain token?", isPresented: Binding(
            get: { serverToDelete != nil },
            set: { if !$0 { serverToDelete = nil } }
        ), titleVisibility: .visible) {
            if let serverToDelete {
                Button("Remove Server", role: .destructive) {
                    Task {
                        switchingServerID = serverToDelete.id
                        await store.removeServer(id: serverToDelete.id)
                        switchingServerID = nil
                        cancelServerEdit()
                    }
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { reviewedExtension != nil },
            set: { if !$0 { reviewedExtension = nil } }
        )) {
            if let target = reviewedExtension {
                ExtensionReviewSheet(
                    extensionId: target.id,
                    initialTab: target.tab,
                    onOpenView: { viewId, title in
                        duoNav.pushLibrary(
                            .extensionView(extId: target.id, viewId: viewId, title: title),
                            on: store.selectedTab
                        )
                    },
                    onOpenPanel: { panelId, title, fallbackViewId in
                        duoNav.pushLibrary(
                            .extensionPanel(extId: target.id, panelId: panelId, title: title, fallbackViewId: fallbackViewId),
                            on: store.selectedTab
                        )
                    }
                )
            }
        }
        .task {
            let initialTriage = store.statusBoard.triageMode
            triageMode = initialTriage
            committedTriageMode = initialTriage
            triageLoaded = true
            await store.refreshPushAuthorizationStatus()
            await store.loadSettingsRaw()
            await store.loadExtensions()
            rawDraft = store.settingsRawText
        }
    }

    private func beginServerEdit(_ server: SavedServer) {
        editingServerID = server.id
        editingOriginalURL = server.url
        editingHasStoredToken = !(store.settings.token(serverID: server.id) ?? "").isEmpty
        editingName = server.name
        editingURL = server.url
        // Never pre-populate the previous server's secret into the editable field so
        // changing the URL can never forward Server A's bearer token to Server B.
        editingToken = ""
        editingStatus = nil
    }

    private func cancelServerEdit() {
        editingServerID = nil
        editingOriginalURL = ""
        editingHasStoredToken = false
        editingName = ""
        editingURL = ""
        editingToken = ""
        editingBusy = false
        editingStatus = nil
    }

    private func saveServerEdit() async {
        guard let serverID = editingServerID else { return }
        let trimmedURL = editingURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let parsed = PairingURI.parse(trimmedURL) else {
            editingStatus = "Failed: Enter a valid http:// or https:// server URL"
            return
        }
        editingBusy = true
        editingStatus = nil
        let storedOriginalToken = store.settings.token(serverID: serverID)
        let resolvedTestToken = PitchforkStore.resolvedEditToken(
            originalURL: editingOriginalURL,
            candidateURL: parsed.url,
            typedToken: editingToken,
            storedOriginalToken: storedOriginalToken
        ) ?? ""
        let result = await store.testConnection(url: parsed.url, token: resolvedTestToken)
        switch result {
        case .success(let health):
            let typedToken = editingToken.trimmingCharacters(in: .whitespacesAndNewlines)
            let tokenToPersist: String? = typedToken.isEmpty ? nil : typedToken
            let updated = await store.saveServerEdit(
                id: serverID,
                name: editingName,
                url: parsed.url,
                token: tokenToPersist
            )
            editingBusy = false
            if updated != nil {
                cancelServerEdit()
            } else {
                editingStatus = "Connected · seq #\(health.latestSeq)"
            }
        case .failure(let error):
            editingBusy = false
            editingStatus = "Failed: \(error.localizedDescription)"
        }
    }

    private var pushStatusLabel: String {
        if store.isDemo { return "Demo mode" }
        switch store.pushAuthorizationStatus {
        case .denied:
            return "Permission needed"
        case .notDetermined:
            return "Not enabled"
        case .authorized, .provisional, .ephemeral:
            if store.pushRouteMissing { return "Daemon update needed" }
            if !store.settings.apnsDeviceToken.isEmpty {
                if store.pushAPNsConfigured == true { return "Connected" }
                if store.pushAPNsConfigured == false { return "Awaiting APNs key" }
                return "Registered locally"
            }
            return "Registering…"
        @unknown default:
            return "Not enabled"
        }
    }

    private var pushStatusColor: Color {
        if store.isDemo { return palette.inkMuted }
        switch store.pushAuthorizationStatus {
        case .denied:
            return palette.danger
        case .notDetermined:
            return palette.inkMuted
        case .authorized, .provisional, .ephemeral:
            if store.pushRouteMissing { return palette.warning }
            if !store.settings.apnsDeviceToken.isEmpty && store.pushAPNsConfigured == true {
                return palette.positive
            }
            if store.pushAPNsConfigured == false {
                return palette.warning
            }
            return palette.inkMuted
        @unknown default:
            return palette.inkMuted
        }
    }
}
