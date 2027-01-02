import SwiftUI

/// Full fail-closed Permission & Capability Review Sheet + Declarative Settings Form
/// + Tier-A/B/C surface launcher for Pitchfork Mobile.
public struct ExtensionReviewSheet: View {
    public enum InitialTab: String, CaseIterable, Identifiable {
        case review = "Review"
        case settings = "Settings"
        public var id: String { rawValue }
    }

    let extensionId: String
    let initialTab: InitialTab

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    var onOpenView: ((String, String) -> Void)?
    var onOpenPanel: ((String, String, String?) -> Void)?

    @State private var selectedTab: InitialTab
    @State private var busy = false
    @State private var showRemoveConfirm = false

    // Declarative settings state
    @State private var settingsLoaded = false
    @State private var savingSettings = false
    @State private var stringDrafts: [String: String] = [:]
    @State private var boolDrafts: [String: Bool] = [:]
    @State private var committedStrings: [String: String] = [:]
    @State private var committedBools: [String: Bool] = [:]
    @State private var fieldErrors: [String: String] = [:]
    @State private var settingsStatus: String?

    public init(
        extensionId: String,
        initialTab: InitialTab = .review,
        onOpenView: ((String, String) -> Void)? = nil,
        onOpenPanel: ((String, String, String?) -> Void)? = nil
    ) {
        self.extensionId = extensionId
        self.initialTab = initialTab
        self.onOpenView = onOpenView
        self.onOpenPanel = onOpenPanel
        _selectedTab = State(initialValue: initialTab)
    }

    private var ext: ExtensionManifest? {
        store.extensionsList.first(where: { $0.id == extensionId })
    }

    public var body: some View {
        NavigationStack {
            Group {
                if let ext {
                    content(for: ext)
                } else {
                    ContentUnavailableView(
                        "Extension unavailable",
                        systemImage: "puzzlepiece.extension",
                        description: Text("This extension is no longer installed.")
                    )
                }
            }
            .background(palette.bg.ignoresSafeArea())
            .navigationTitle(ext.map { ExtensionTextSanitizer.sanitize($0.name) } ?? "Extension")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .font(.subheadline.weight(.semibold))
                }
            }
        }
        .task {
            await loadDeclarativeSettings()
        }
        .confirmationDialog(
            "Remove this extension?",
            isPresented: $showRemoveConfirm,
            titleVisibility: .visible
        ) {
            if let ext {
                Button("Remove \(ExtensionTextSanitizer.sanitize(ext.name))", role: .destructive) {
                    Task {
                        busy = true
                        defer { busy = false }
                        if await store.deleteExtension(id: ext.id) {
                            dismiss()
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Removes the extension directory and registry approval from your daemon.")
        }
    }

    @ViewBuilder
    private func content(for ext: ExtensionManifest) -> some View {
        let fields = ext.settingsFields
        VStack(spacing: 0) {
            if !fields.isEmpty {
                Picker("Section", selection: $selectedTab) {
                    ForEach(InitialTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .overlay(alignment: .bottom) {
                    Divider().overlay(palette.line)
                }
            }

            if selectedTab == .settings && !fields.isEmpty {
                declarativeSettingsForm(ext: ext, fields: fields)
            } else {
                reviewForm(ext: ext)
            }
        }
    }

    private func reviewForm(ext: ExtensionManifest) -> some View {
        let safeName = ExtensionTextSanitizer.sanitize(ext.name)
        let safeDesc = ExtensionTextSanitizer.sanitize(ext.description)
        let requestedCaps = ext.capabilities ?? []
        let approvedCaps = Set(ext.approvedCapabilities ?? [])
        let escalatedCaps = Set(ext.escalatedCapabilities ?? [])

        return Form {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(safeName)
                            .font(.headline)
                            .foregroundStyle(palette.ink)
                        Text(ExtensionTextSanitizer.sanitize(ext.version))
                            .font(.caption.monospaced())
                            .tabularDigits()
                            .foregroundStyle(palette.inkMuted)
                        Spacer()
                        statusBadge(for: ext)
                    }
                    if !safeDesc.isEmpty {
                        Text(safeDesc)
                            .font(.subheadline)
                            .foregroundStyle(palette.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let hashPrefix = ext.displayHashPrefix {
                        HStack(spacing: 6) {
                            Image(systemName: "lock.shield")
                                .font(.caption2)
                                .foregroundStyle(palette.inkMuted)
                            Text("SHA-256")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(palette.inkMuted)
                            Text("\(ExtensionTextSanitizer.sanitize(hashPrefix))…")
                                .font(.caption2.monospaced())
                                .foregroundStyle(palette.inkSecondary)
                        }
                        .padding(.top, 2)
                    }
                }
                .padding(.vertical, 4)

                if let hook = ext.hookHealth, hook.tripped {
                    hookBreakerBanner(hook)
                        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                }

                if ext.isTierCFrontend {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "desktopcomputer")
                            .font(.subheadline)
                            .foregroundStyle(palette.warning)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Desktop-only React UI (ui:frontend)")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.ink)
                            Text("Runs same-origin code inside Pitchfork Desktop. On Mobile, this extension opens its declarative fallback view.")
                                .font(.caption2)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.vertical, 4)
                    .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                }

                if ext.hasEscalation {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.subheadline)
                            .foregroundStyle(palette.warning)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Capability escalation paused")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.warning)
                            Text("This update requests new capabilities that require your explicit review before running.")
                                .font(.caption2)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.vertical, 4)
                    .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                }

                if let err = ext.loadError,
                   !err.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   !(ext.hasEscalation && (err.lowercased().hasPrefix("capability escalation paused") || err.lowercased().hasPrefix("escalation paused"))) {
                    Text(ExtensionTextSanitizer.sanitize(err))
                        .font(.caption)
                        .foregroundStyle(palette.danger)
                        .fixedSize(horizontal: false, vertical: true)
                        .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                }
            }

            Section("Requested Capabilities") {
                if requestedCaps.isEmpty {
                    Text("No privileged capabilities declared.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                } else {
                    ForEach(requestedCaps, id: \.self) { cap in
                        let cleanCap = ExtensionTextSanitizer.sanitize(cap)
                        let risk = ExtensionCapabilityRisk.classify(cap)
                        let isNew = escalatedCaps.contains(cap) || (ext.isUserExtension && !approvedCaps.contains(cap))
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(cleanCap)
                                    .font(.caption.monospaced().weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                Spacer()
                                if isNew && ext.isUserExtension {
                                    Text("NEW")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(palette.warning)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(palette.warning.opacity(0.16), in: Capsule())
                                }
                                Text(risk.label)
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(riskColor(risk))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(riskColor(risk).opacity(0.14), in: Capsule())
                            }
                            Text(ExtensionCapabilityRisk.description(for: cap))
                                .font(.caption2)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 2)
                    }
                }
            }

            let views = ext.views ?? []
            let panels = ext.panels ?? []
            let commands = ext.commands ?? []
            if !views.isEmpty || !panels.isEmpty || !commands.isEmpty {
                Section("Surfaces") {
                    ForEach(views) { v in
                        Button {
                            dismiss()
                            onOpenView?(v.id, ExtensionTextSanitizer.sanitize(v.title))
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "rectangle.stack")
                                    .foregroundStyle(palette.accent)
                                    .frame(width: 22)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(ExtensionTextSanitizer.sanitize(v.title))
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                    Text(v.description.isEmpty ? "Tier-A declarative view (\(v.kind))" : ExtensionTextSanitizer.sanitize(v.description))
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                        .lineLimit(2)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .frame(minHeight: 44)
                        }
                        .buttonStyle(.plain)
                    }

                    ForEach(panels) { p in
                        Button {
                            dismiss()
                            onOpenPanel?(p.id, ExtensionTextSanitizer.sanitize(p.title), p.fallbackViewId)
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "lock.rectangle")
                                    .foregroundStyle(palette.accent)
                                    .frame(width: 22)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(ExtensionTextSanitizer.sanitize(p.title))
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(palette.ink)
                                    Text("Sandboxed Tier-B panel")
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                }
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .frame(minHeight: 44)
                        }
                        .buttonStyle(.plain)
                    }

                    ForEach(commands) { c in
                        HStack(spacing: 10) {
                            Image(systemName: "terminal")
                                .foregroundStyle(palette.inkSecondary)
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("/\(ExtensionTextSanitizer.sanitize(c.name))")
                                    .font(.caption.monospaced().weight(.semibold))
                                    .foregroundStyle(palette.ink)
                                if !c.description.isEmpty {
                                    Text(ExtensionTextSanitizer.sanitize(c.description))
                                        .font(.caption2)
                                        .foregroundStyle(palette.inkMuted)
                                }
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            }

            if ext.isUserExtension {
                Section("Manage") {
                    Button(role: .destructive) {
                        showRemoveConfirm = true
                    } label: {
                        Label("Remove Extension", systemImage: "trash")
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }
                    .disabled(busy)
                }
            }
        }
        .scrollContentBackground(.hidden)
        .safeAreaInset(edge: .bottom) {
            if ext.isUserExtension && ext.needsApproval {
                HStack(spacing: 10) {
                    Button {
                        dismiss()
                    } label: {
                        Text("Keep Paused")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)

                    Button {
                        Task {
                            busy = true
                            defer { busy = false }
                            if await store.approveExtension(id: ext.id, capabilities: ext.capabilities) {
                                dismiss()
                            }
                        }
                    } label: {
                        Group {
                            if busy {
                                ProgressView().controlSize(.small)
                            } else {
                                Text(ext.hasEscalation ? "Approve Update" : "Approve")
                                    .font(.subheadline.weight(.semibold))
                            }
                        }
                        .foregroundStyle(palette.isDark ? Color.black : Color.white)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(palette.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(palette.bgElevated)
                .overlay(alignment: .top) { Divider().overlay(palette.lineStrong) }
            }
        }
    }

    private func declarativeSettingsForm(ext: ExtensionManifest, fields: [ExtensionConfigField]) -> some View {
        Form {
            if !settingsLoaded {
                Section {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Loading settings…")
                            .font(.subheadline)
                            .foregroundStyle(palette.inkMuted)
                    }
                }
            } else {
                Section("Configuration") {
                    ForEach(fields) { field in
                        VStack(alignment: .leading, spacing: 6) {
                            switch field.kind {
                            case .boolean:
                                Toggle(isOn: Binding(
                                    get: { boolDrafts[field.key] ?? field.defaultValue?.boolValue ?? false },
                                    set: { boolDrafts[field.key] = $0; fieldErrors[field.key] = nil }
                                )) {
                                    Text(ExtensionTextSanitizer.sanitize(field.title))
                                        .font(.subheadline)
                                        .foregroundStyle(palette.ink)
                                }
                            case .select:
                                Picker(ExtensionTextSanitizer.sanitize(field.title), selection: Binding(
                                    get: { stringDrafts[field.key] ?? field.enumValues.first ?? "" },
                                    set: { stringDrafts[field.key] = $0; fieldErrors[field.key] = nil }
                                )) {
                                    ForEach(field.enumValues, id: \.self) { opt in
                                        Text(ExtensionTextSanitizer.sanitize(opt)).tag(opt)
                                    }
                                }
                            case .secret:
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(ExtensionTextSanitizer.sanitize(field.title) + (field.required ? " *" : ""))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.inkSecondary)
                                    SecureField("Secret value (masked)", text: Binding(
                                        get: { stringDrafts[field.key] ?? "" },
                                        set: { stringDrafts[field.key] = $0; fieldErrors[field.key] = nil }
                                    ))
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                }
                            case .integer, .number:
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(ExtensionTextSanitizer.sanitize(field.title) + (field.required ? " *" : ""))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.inkSecondary)
                                    TextField(
                                        field.kind == .integer ? "Whole number" : "Number",
                                        text: Binding(
                                            get: { stringDrafts[field.key] ?? "" },
                                            set: { stringDrafts[field.key] = $0; fieldErrors[field.key] = nil }
                                        )
                                    )
                                    .keyboardType(field.kind == .integer ? .numberPad : .decimalPad)
                                    .tabularDigits()
                                }
                            case .string:
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(ExtensionTextSanitizer.sanitize(field.title) + (field.required ? " *" : ""))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(palette.inkSecondary)
                                    TextField(
                                        field.defaultValue?.stringValue ?? "",
                                        text: Binding(
                                            get: { stringDrafts[field.key] ?? "" },
                                            set: { stringDrafts[field.key] = $0; fieldErrors[field.key] = nil }
                                        )
                                    )
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                }
                            }

                            if let desc = field.description, !desc.isEmpty {
                                Text(ExtensionTextSanitizer.sanitize(desc))
                                    .font(.caption2)
                                    .foregroundStyle(palette.inkMuted)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if let err = fieldErrors[field.key] {
                                Text(err)
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(palette.danger)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }

                if let settingsStatus {
                    Section {
                        Text(settingsStatus)
                            .font(.caption)
                            .foregroundStyle(palette.inkSecondary)
                    }
                }

                Section {
                    Button {
                        Task { await saveDeclarativeSettings(ext: ext, fields: fields) }
                    } label: {
                        HStack {
                            Spacer()
                            if savingSettings {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("Save Settings")
                                    .font(.subheadline.weight(.semibold))
                            }
                            Spacer()
                        }
                        .frame(minHeight: 44)
                        .foregroundStyle(palette.isDark ? Color.black : Color.white)
                        .background(palette.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(savingSettings)
                    .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 4, trailing: 16))
                    .listRowBackground(Color.clear)

                    Button("Reset Changes") {
                        stringDrafts = committedStrings
                        boolDrafts = committedBools
                        fieldErrors = [:]
                        settingsStatus = "Reset to last loaded values."
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .disabled(savingSettings)
                }
            }
        }
        .scrollContentBackground(.hidden)
        .safeAreaInset(edge: .bottom) {
            if ext.isUserExtension && ext.needsApproval {
                HStack(spacing: 10) {
                    Button {
                        dismiss()
                    } label: {
                        Text("Keep Paused")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(palette.ink)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)

                    Button {
                        Task {
                            busy = true
                            defer { busy = false }
                            if await store.approveExtension(id: ext.id, capabilities: ext.capabilities) {
                                dismiss()
                            }
                        }
                    } label: {
                        Group {
                            if busy {
                                ProgressView().controlSize(.small)
                            } else {
                                Text(ext.hasEscalation ? "Approve Update" : "Approve")
                                    .font(.subheadline.weight(.semibold))
                            }
                        }
                        .foregroundStyle(palette.isDark ? Color.black : Color.white)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(palette.accent, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
                .background(palette.bgElevated)
                .overlay(alignment: .top) { Divider().overlay(palette.lineStrong) }
            }
        }
    }

    private func loadDeclarativeSettings() async {
        guard let ext, !ext.settingsFields.isEmpty else {
            settingsLoaded = true
            return
        }
        let values = await store.loadExtensionSettingsValues(extId: ext.id)
        var sDrafts: [String: String] = [:]
        var bDrafts: [String: Bool] = [:]
        for field in ext.settingsFields {
            let v = values[field.key] ?? field.defaultValue
            switch field.kind {
            case .boolean:
                bDrafts[field.key] = v?.boolValue ?? false
            case .number, .integer:
                if let d = v?.doubleValue {
                    sDrafts[field.key] = field.kind == .integer ? String(Int(d)) : String(d)
                } else {
                    sDrafts[field.key] = v?.stringValue ?? ""
                }
            case .secret:
                // Never pre-fill stored secrets into plain draft state.
                sDrafts[field.key] = ""
            case .string, .select:
                sDrafts[field.key] = v?.stringValue ?? (field.enumValues.first ?? "")
            }
        }
        stringDrafts = sDrafts
        boolDrafts = bDrafts
        committedStrings = sDrafts
        committedBools = bDrafts
        settingsLoaded = true
    }

    private func saveDeclarativeSettings(ext: ExtensionManifest, fields: [ExtensionConfigField]) async {
        var errs: [String: String] = [:]
        var patch: [String: Any] = [:]
        for field in fields {
            if field.kind == .boolean {
                patch[field.key] = boolDrafts[field.key] ?? false
                continue
            }
            let raw = stringDrafts[field.key] ?? ""
            if field.kind == .secret && raw.isEmpty {
                // Leave unchanged secret empty instead of wiping it.
                continue
            }
            if let err = ExtensionConfigSchemaParser.validate(field: field, rawValue: raw) {
                errs[field.key] = err
                continue
            }
            switch field.kind {
            case .integer:
                if let intVal = Int(raw.trimmingCharacters(in: .whitespaces)) {
                    patch[field.key] = intVal
                }
            case .number:
                if let dblVal = Double(raw.trimmingCharacters(in: .whitespaces)) {
                    patch[field.key] = dblVal
                }
            case .string, .select, .secret:
                patch[field.key] = raw
            case .boolean:
                break
            }
        }
        fieldErrors = errs
        guard errs.isEmpty else {
            settingsStatus = "Fix validation errors before saving."
            return
        }
        savingSettings = true
        defer { savingSettings = false }
        if await store.saveExtensionSettings(extId: ext.id, values: patch) {
            // Never keep plaintext secret drafts in memory after a successful save.
            for field in fields where field.kind == .secret {
                stringDrafts[field.key] = ""
            }
            committedStrings = stringDrafts
            committedBools = boolDrafts
            settingsStatus = "Saved."
        } else {
            settingsStatus = "Save failed."
        }
    }

    private func hookBreakerBanner(_ hook: ExtensionHookHealth) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "bolt.trianglebadge.exclamationmark.fill")
                .font(.subheadline)
                .foregroundStyle(palette.warning)
            VStack(alignment: .leading, spacing: 2) {
                Text("Hook circuit breaker tripped (\(hook.consecutiveFailures) failures)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(palette.warning)
                if let err = hook.lastError, !err.isEmpty {
                    Text(ExtensionTextSanitizer.sanitize(err))
                        .font(.caption2)
                        .foregroundStyle(palette.inkSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, 4)
    }

    private func statusBadge(for ext: ExtensionManifest) -> some View {
        let color: Color
        if ext.hasTrippedHookBreaker || ext.needsApproval {
            color = palette.warning
        } else if ext.loadError != nil {
            color = palette.danger
        } else if !ext.isEnabled {
            color = palette.inkMuted
        } else {
            color = palette.positive
        }
        return Text(ext.statusLabel)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.14), in: Capsule())
    }

    private func riskColor(_ risk: ExtensionCapabilityRisk) -> Color {
        switch risk {
        case .high: return palette.warning
        case .medium: return palette.inkSecondary
        case .low: return palette.inkSecondary
        }
    }
}
