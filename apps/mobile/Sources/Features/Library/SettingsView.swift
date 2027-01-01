import SwiftUI
import UserNotifications
#if canImport(UIKit)
import UIKit
#endif

public struct SettingsView: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture

    @State private var daemonURL = ""
    @State private var token = ""
    @State private var testing = false
    @State private var testStatus: String?
    @State private var triageMode = "tag_only"
    @State private var showRawEditor = false
    @State private var rawDraft = ""

    public init() {}

    public var body: some View {
        @Bindable var settings = store.settings

        Form {
            Section("Daemon Connection") {
                Toggle("Demo preview mode", isOn: Binding(
                    get: { store.settings.demoMode },
                    set: { enabled in
                        if enabled { store.activateDemoMode() }
                        else { store.settings.demoMode = false }
                    }
                ))

                TextField("https://your-fkd-host:4110", text: $daemonURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)

                SecureField("Bearer token (Keychain)", text: $token)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()

                HStack {
                    Button {
                        Task {
                            testing = true
                            testStatus = nil
                            let result = await store.testConnection(url: daemonURL, token: token)
                            testing = false
                            switch result {
                            case .success(let health):
                                testStatus = "Connected · seq #\(health.latestSeq)"
                            case .failure(let err):
                                testStatus = "Failed: \(err.localizedDescription)"
                            }
                        }
                    } label: {
                        if testing { ProgressView().controlSize(.small) }
                        else { Text("Test Connection") }
                    }
                    .disabled(daemonURL.trimmingCharacters(in: .whitespaces).isEmpty || testing)

                    Spacer()

                    Button("Save & Connect") {
                        Task {
                            await store.configureServer(url: daemonURL, token: token)
                            store.showToast("Connected to daemon")
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(daemonURL.trimmingCharacters(in: .whitespaces).isEmpty)
                }

                if let testStatus {
                    Text(testStatus)
                        .font(.caption)
                        .foregroundStyle(testStatus.hasPrefix("Connected") ? palette.positive : palette.danger)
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
                .onChange(of: triageMode) { _, newValue in
                    guard !store.isDemo else { return }
                    Task {
                        try? await store.client?.patchSettings(["triage": ["mode": newValue]])
                    }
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
                            Text(prov.id.capitalized)
                            Spacer()
                            Text(prov.health?.message ?? (prov.enabled == false ? "Disabled" : "Ready"))
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                    }
                }
            }

            Section("Push Notifications") {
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
                ForEach(store.extensionsList) { ext in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            Text(ext.name)
                                .font(.subheadline.weight(.medium))
                            Spacer()
                            Text(ext.version)
                                .font(.caption2)
                                .foregroundStyle(palette.inkMuted)
                        }
                        Text(ext.description)
                            .font(.caption2)
                            .foregroundStyle(palette.inkMuted)
                    }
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
        .task {
            daemonURL = store.settings.daemonURL
            token = store.settings.bearerToken
            triageMode = store.statusBoard.triageMode
            await store.refreshPushAuthorizationStatus()
            await store.loadSettingsRaw()
            rawDraft = store.settingsRawText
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
