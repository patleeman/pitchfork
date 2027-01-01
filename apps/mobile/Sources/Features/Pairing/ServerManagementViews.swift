import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct ScanQRCodeButton: View {
    @Environment(\.palette) private var palette
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("Scan QR Code", systemImage: "qrcode.viewfinder")
                .font(.body.weight(.semibold))
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(palette.accent, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                .foregroundStyle(palette.isDark ? palette.bg : .white)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Pair a remote fkd server")
    }
}

struct PastePairingLinkButton: View {
    @Environment(\.palette) private var palette
    let payload: PairingPayload
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("Paste Pairing Link", systemImage: "doc.on.clipboard")
                .font(.subheadline.weight(.medium))
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                .foregroundStyle(palette.ink)
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                        .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                )
        }
        .buttonStyle(.plain)
    }
}

struct SavedServersList: View {
    @Environment(\.palette) private var palette
    let servers: [SavedServer]
    let activeServerID: String?
    let activeConnectionState: ConnectionState?
    let switchingServerID: String?
    var embeddedInForm: Bool = false
    let onSelect: (SavedServer) -> Void
    var onEdit: ((SavedServer) -> Void)? = nil
    var onDelete: ((SavedServer) -> Void)? = nil

    var body: some View {
        VStack(spacing: embeddedInForm ? 0 : 8) {
            ForEach(Array(servers.enumerated()), id: \.element.id) { index, server in
                let isActive = server.id == activeServerID
                HStack(spacing: 0) {
                    Button {
                        onSelect(server)
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(server.name)
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                        .lineLimit(1)
                                    if isActive && (onEdit != nil || onDelete != nil) {
                                        Text(activeConnectionState == .connecting ? "Connecting" : "Active")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(palette.accent)
                                    }
                                }
                                Text(server.url)
                                    .font(.caption)
                                    .foregroundStyle(palette.inkSecondary)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 2)
                            if isActive && onEdit == nil && onDelete == nil {
                                Text(activeConnectionState == .connecting ? "Connecting" : "Active")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(palette.accent)
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(palette.accent)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                        .padding(.horizontal, embeddedInForm ? 0 : 12)
                        .padding(.vertical, embeddedInForm ? 6 : 0)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(server.name), \(server.url)")
                    .accessibilityValue(isActive ? "Active" : "Tap to switch")

                    if onEdit != nil || onDelete != nil {
                        HStack(spacing: 0) {
                            if let onEdit {
                                Button {
                                    onEdit(server)
                                } label: {
                                    Image(systemName: "pencil")
                                        .font(.subheadline)
                                        .foregroundStyle(palette.inkSecondary)
                                        .frame(width: 44, height: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Edit \(server.name)")
                            }
                            if let onDelete {
                                Button {
                                    onDelete(server)
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.subheadline)
                                        .foregroundStyle(palette.danger)
                                        .frame(width: 44, height: 44)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Delete \(server.name)")
                            }
                        }
                    }
                }
                .background(
                    embeddedInForm ? Color.clear : palette.surface,
                    in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous)
                )

                if embeddedInForm && index < servers.count - 1 {
                    Divider().overlay(palette.line)
                }
            }
            .disabled(switchingServerID != nil)
        }
    }
}

struct ServerManualForm: View {
    @Environment(\.palette) private var palette
    @Binding var displayName: String
    @Binding var serverURL: String
    @Binding var token: String
    var tokenPlaceholder: String = "Optional, stored in Keychain"
    let busy: Bool
    let testStatus: String?
    let onTestAndSave: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Display Name")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                TextField("Optional", text: $displayName)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(11)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                    .foregroundStyle(palette.ink)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Server URL")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                TextField("http://your-host.ts.net:4790", text: $serverURL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .padding(11)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                    .foregroundStyle(palette.ink)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Bearer Token")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.inkSecondary)
                SecureField(tokenPlaceholder, text: $token)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(11)
                    .background(palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusSM, style: .continuous))
                    .foregroundStyle(palette.ink)
            }

            if let testStatus {
                Text(testStatus)
                    .font(.caption)
                    .foregroundStyle(testStatus.hasPrefix("Connected") ? palette.positive : palette.danger)
            }

            Button(action: onTestAndSave) {
                HStack {
                    if busy { ProgressView().controlSize(.small).tint(palette.ink) }
                    Text("Test & Save")
                        .fontWeight(.semibold)
                }
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(palette.surfaceHover, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous))
                .foregroundStyle(palette.ink)
                .overlay(
                    RoundedRectangle(cornerRadius: PitchforkMetrics.radiusMD, style: .continuous)
                        .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                )
            }
            .buttonStyle(.plain)
            .disabled(serverURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || busy)
        }
    }
}

struct ServerEditorSheet: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    @State private var displayName = ""
    @State private var serverURL = ""
    @State private var token = ""
    @State private var busy = false
    @State private var testStatus: String?
    @State private var showQRScanner = false
    @State private var clipboardPairing: PairingPayload?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    ScanQRCodeButton {
                        PitchforkHaptics.light()
                        showQRScanner = true
                    }

                    if let clipboardPairing {
                        PastePairingLinkButton(payload: clipboardPairing) {
                            PitchforkHaptics.success()
                            displayName = clipboardPairing.hostName ?? ""
                            serverURL = clipboardPairing.url
                            token = clipboardPairing.token ?? ""
                            Task { await store.pair(with: clipboardPairing) }
                        }
                    }

                    ServerManualForm(
                        displayName: $displayName,
                        serverURL: $serverURL,
                        token: $token,
                        busy: busy,
                        testStatus: testStatus,
                        onTestAndSave: { Task { await testAndSave() } }
                    )
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(palette.bg.ignoresSafeArea())
            .navigationTitle("Add Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .foregroundStyle(palette.inkSecondary)
                }
            }
            .sheet(isPresented: $showQRScanner) {
                QRScannerSheet { payload in
                    showQRScanner = false
                    displayName = payload.hostName ?? ""
                    serverURL = payload.url
                    token = payload.token ?? ""
                    Task {
                        await store.pair(with: payload)
                        dismiss()
                    }
                }
            }
            .task { refreshClipboardPairing() }
            .onChange(of: scenePhase) { _, newPhase in
                if newPhase == .active { refreshClipboardPairing() }
            }
        }
        .presentationDetents([.large])
    }

    private func testAndSave() async {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let payload = PairingURI.parse(trimmed) else {
            testStatus = "Enter a valid http:// or https:// server URL"
            return
        }
        busy = true
        testStatus = nil
        let resolvedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let result = await store.testConnection(url: payload.url, token: resolvedToken)
        busy = false
        guard case .success(let health) = result else {
            if case .failure(let error) = result { testStatus = "Failed: \(error.localizedDescription)" }
            return
        }
        PitchforkHaptics.success()
        await store.pair(with: PairingPayload(
            url: payload.url,
            token: resolvedToken.isEmpty ? payload.token : resolvedToken,
            hostName: displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? payload.hostName : displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        ))
        testStatus = "Connected · seq #\(health.latestSeq)"
        dismiss()
    }

    private func refreshClipboardPairing() {
        #if canImport(UIKit)
        if let text = UIPasteboard.general.string,
           PairingURI.looksLikePairingLink(text),
           let payload = PairingURI.parse(text) {
            clipboardPairing = payload
        } else {
            clipboardPairing = nil
        }
        #endif
    }
}
