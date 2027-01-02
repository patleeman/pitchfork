import SwiftUI

/// Native SwiftUI renderer for Tier-A declarative extension views (`list_detail`, `table`, `markdown`, `kv`),
/// including action confirmation dialogs, declarative form sheets (with `allowCustom` select fields),
/// hook circuit-breaker notices, and live `extension_updated` auto-refresh.
public struct ExtensionViewScreen: View {
    public let extId: String
    public let viewId: String
    public let initialTitle: String

    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.shellPosture) private var posture
    @Environment(\.foldedContentTrailingInset) private var foldedTrailingInset

    @State private var payload: ExtensionViewPayload?
    @State private var loading = true
    @State private var errorMessage: String?
    @State private var busyActionId: String?
    @State private var selectedItemId: String?
    @State private var pendingConfirm: (action: ExtensionViewActionDef, itemId: String?)?
    @State private var pendingForm: (action: ExtensionViewActionDef, itemId: String?)?
    @State private var statusBanner: (message: String, isError: Bool)?

    public init(extId: String, viewId: String, initialTitle: String) {
        self.extId = extId
        self.viewId = viewId
        self.initialTitle = initialTitle
    }

    private var trailingPad: CGFloat {
        foldedTrailingInset > 0 ? foldedTrailingInset : (posture == .folded ? 12 : 16)
    }

    private var ownerExtension: ExtensionManifest? {
        store.extensionsList.first(where: { $0.id == extId })
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let hook = ownerExtension?.hookHealth, hook.tripped {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "bolt.trianglebadge.exclamationmark.fill")
                            .font(.subheadline)
                            .foregroundStyle(palette.warning)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Hook circuit breaker tripped")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.warning)
                            Text("Reload extension in Settings to reset after fixing \(hook.consecutiveFailures) consecutive errors.")
                                .font(.caption2)
                                .foregroundStyle(palette.inkSecondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(palette.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(palette.warning.opacity(0.35), lineWidth: 0.75)
                    )
                }

                if let banner = statusBanner {
                    HStack(spacing: 8) {
                        Image(systemName: banner.isError ? "exclamationmark.circle" : "checkmark.circle")
                            .foregroundStyle(banner.isError ? palette.danger : palette.positive)
                        Text(ExtensionTextSanitizer.sanitize(banner.message))
                            .font(.caption)
                            .foregroundStyle(palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer()
                        Button { statusBanner = nil } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(palette.inkMuted)
                                .frame(minWidth: 32, minHeight: 32)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background((banner.isError ? palette.danger : palette.positive).opacity(0.12), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                if loading && payload == nil {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Loading view…")
                            .font(.subheadline)
                            .foregroundStyle(palette.inkMuted)
                    }
                    .frame(maxWidth: .infinity, minHeight: 160)
                } else if let errorMessage, payload == nil {
                    VStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.title2)
                            .foregroundStyle(palette.warning)
                        Text(ExtensionTextSanitizer.sanitize(errorMessage))
                            .font(.subheadline)
                            .foregroundStyle(palette.inkSecondary)
                            .multilineTextAlignment(.center)
                        Button("Retry") { Task { await refresh() } }
                            .font(.subheadline.weight(.semibold))
                            .frame(minWidth: 88, minHeight: 44)
                            .foregroundStyle(palette.accent)
                    }
                    .frame(maxWidth: .infinity, minHeight: 180)
                } else if let payload {
                    headerSection(payload)
                    bodySection(payload)
                }
            }
            .padding(.leading, 14)
            .padding(.trailing, trailingPad)
            .padding(.vertical, 12)
        }
        .refreshable { await refresh() }
        .background(palette.bg.ignoresSafeArea())
        .navigationTitle(ExtensionTextSanitizer.sanitize(payload?.title ?? initialTitle))
        .navigationBarTitleDisplayMode(.inline)
        .duoBackButtonHidden(posture == .folded)
        .task(id: "\(extId)/\(viewId)") {
            await refresh()
        }
        .onChange(of: store.extensionUpdateSeq) { _, _ in
            let updatedId = store.lastExtensionUpdatedId
            if updatedId == "*" || updatedId == extId {
                Task { await refresh() }
            }
        }
        .confirmationDialog(
            ExtensionTextSanitizer.sanitize(pendingConfirm?.action.label ?? "Confirm action"),
            isPresented: Binding(
                get: { pendingConfirm != nil },
                set: { if !$0 { pendingConfirm = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let pending = pendingConfirm {
                Button(
                    ExtensionTextSanitizer.sanitize(pending.action.label),
                    role: pending.action.style == "danger" ? .destructive : nil
                ) {
                    let action = pending.action
                    let itemId = pending.itemId
                    pendingConfirm = nil
                    if let fields = action.fields, !fields.isEmpty {
                        pendingForm = (action: action, itemId: itemId)
                    } else {
                        Task { await runAction(action, itemId: itemId, formValues: [:]) }
                    }
                }
                Button("Cancel", role: .cancel) {
                    pendingConfirm = nil
                }
            }
        } message: {
            if let confirmText = pendingConfirm?.action.confirm {
                Text(ExtensionTextSanitizer.sanitize(confirmText))
            }
        }
        .sheet(isPresented: Binding(
            get: { pendingForm != nil },
            set: { if !$0 { pendingForm = nil } }
        )) {
            if let pending = pendingForm {
                ExtensionActionFormSheet(
                    action: pending.action,
                    busy: busyActionId == pending.action.id,
                    onCancel: { pendingForm = nil },
                    onSubmit: { values in
                        pendingForm = nil
                        Task { await runAction(pending.action, itemId: pending.itemId, formValues: values) }
                    }
                )
            }
        }
    }

    private func headerSection(_ payload: ExtensionViewPayload) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let summary = payload.summary, !summary.isEmpty {
                Text(ExtensionTextSanitizer.sanitize(summary))
                    .font(.subheadline)
                    .foregroundStyle(palette.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let globals = payload.globalActions, !globals.isEmpty {
                HStack(spacing: 8) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(globals) { action in
                                actionButton(action, itemId: nil)
                            }
                        }
                    }
                    Button {
                        Task { await refresh() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(palette.inkSecondary)
                            .frame(width: 40, height: 40)
                            .background(palette.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .strokeBorder(palette.lineStrong, lineWidth: 0.75)
                            )
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(loading)
                    .accessibilityLabel("Refresh view")
                }
            }
        }
    }

    @ViewBuilder
    private func bodySection(_ payload: ExtensionViewPayload) -> some View {
        switch payload.kind {
        case "kv":
            kvView(payload.entries ?? [])
        case "table":
            tableView(columns: payload.columns ?? [], rows: payload.rows ?? [])
        case "markdown":
            markdownView(payload.markdown ?? "")
        case "list_detail":
            listDetailView(payload.items ?? [], emptyMessage: payload.emptyMessage)
        default:
            kvView(payload.entries ?? [])
        }
    }

    private func kvView(_ entries: [ExtensionKvEntry]) -> some View {
        VStack(spacing: 0) {
            if entries.isEmpty {
                Text("No entries reported.")
                    .font(.caption)
                    .foregroundStyle(palette.inkMuted)
                    .padding(.vertical, 24)
                    .frame(maxWidth: .infinity)
            } else {
                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 148), spacing: 8)],
                    spacing: 8
                ) {
                    ForEach(entries) { entry in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(ExtensionTextSanitizer.sanitize(entry.key).uppercased())
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(1)
                            Text(ExtensionTextSanitizer.sanitize(entry.value))
                                .font(.subheadline.weight(.semibold))
                                .tabularDigits()
                                .foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(palette.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(palette.line, lineWidth: 0.75)
                        )
                    }
                }
            }
        }
    }

    private func tableView(columns: [String], rows: [[String]]) -> some View {
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 0) {
                    ForEach(Array(columns.enumerated()), id: \.offset) { _, col in
                        Text(ExtensionTextSanitizer.sanitize(col))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(palette.inkMuted)
                            .frame(minWidth: 96, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                    }
                }
                .background(palette.surface)
                Divider().overlay(palette.lineStrong)
                if rows.isEmpty {
                    Text("No rows.")
                        .font(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .padding(16)
                } else {
                    ForEach(Array(rows.enumerated()), id: \.offset) { idx, row in
                        HStack(spacing: 0) {
                            ForEach(Array(columns.indices), id: \.self) { colIdx in
                                let cell = colIdx < row.count ? row[colIdx] : ""
                                Text(ExtensionTextSanitizer.sanitize(cell))
                                    .font(.caption)
                                    .tabularDigits()
                                    .foregroundStyle(palette.ink)
                                    .frame(minWidth: 96, alignment: .leading)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 8)
                            }
                        }
                        .background(idx.isMultiple(of: 2) ? Color.clear : palette.surface.opacity(0.45))
                        Divider().overlay(palette.line.opacity(0.5))
                    }
                }
            }
            .background(palette.bgElevated)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(palette.line, lineWidth: 0.75)
            )
        }
    }

    private func markdownView(_ markdown: String) -> some View {
        let clean = ExtensionTextSanitizer.sanitize(markdown)
        return VStack(alignment: .leading, spacing: 8) {
            if let attr = try? AttributedString(markdown: clean, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) {
                Text(attr)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                Text(clean)
                    .font(.subheadline)
                    .foregroundStyle(palette.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(12)
        .background(palette.surface, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(palette.line, lineWidth: 0.75)
        )
    }

    private func listDetailView(_ items: [ExtensionViewItem], emptyMessage: String?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if items.isEmpty {
                Text(ExtensionTextSanitizer.sanitize(emptyMessage ?? "Nothing to display yet."))
                    .font(.subheadline)
                    .foregroundStyle(palette.inkMuted)
                    .padding(.vertical, 32)
                    .frame(maxWidth: .infinity)
            } else {
                ForEach(items) { item in
                    let isExpanded = selectedItemId == item.id || items.count == 1
                    VStack(alignment: .leading, spacing: 8) {
                        Button {
                            withAnimation(.easeOut(duration: 0.16)) {
                                selectedItemId = (selectedItemId == item.id) ? nil : item.id
                            }
                        } label: {
                            HStack(spacing: 8) {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(ExtensionTextSanitizer.sanitize(item.label))
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(palette.ink)
                                        if let badge = item.badge, !badge.isEmpty {
                                            Text(ExtensionTextSanitizer.sanitize(badge))
                                                .font(.system(size: 10, weight: .semibold))
                                                .foregroundStyle(badgeColor(badge))
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(badgeColor(badge).opacity(0.14), in: Capsule())
                                        }
                                    }
                                    if let desc = item.description, !desc.isEmpty {
                                        Text(ExtensionTextSanitizer.sanitize(desc))
                                            .font(.caption)
                                            .foregroundStyle(palette.inkSecondary)
                                            .lineLimit(isExpanded ? nil : 2)
                                    }
                                }
                                Spacer()
                                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(palette.inkMuted)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if isExpanded {
                            if let md = item.detailMarkdown, !md.isEmpty {
                                Text(ExtensionTextSanitizer.sanitize(md))
                                    .font(.caption)
                                    .foregroundStyle(palette.inkSecondary)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            if let actions = item.actions, !actions.isEmpty {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 8) {
                                        ForEach(actions) { action in
                                            actionButton(action, itemId: item.id)
                                        }
                                    }
                                }
                                .padding(.top, 2)
                            }
                        }
                    }
                    .padding(.vertical, 8)
                    Divider().overlay(palette.line.opacity(0.6))
                }
            }
        }
    }

    private func actionButton(_ action: ExtensionViewActionDef, itemId: String?) -> some View {
        let isPrimary = action.style == "primary"
        let isDanger = action.style == "danger"
        let fg: Color = isPrimary ? (palette.isDark ? Color.black : Color.white) : (isDanger ? palette.danger : palette.ink)
        let bg: Color = isPrimary ? palette.accent : (isDanger ? palette.danger.opacity(0.12) : palette.surface)
        let stroke: Color = isPrimary ? Color.clear : (isDanger ? palette.danger.opacity(0.35) : palette.lineStrong)
        return Button {
            if let confirm = action.confirm, !confirm.isEmpty {
                pendingConfirm = (action: action, itemId: itemId)
            } else if let fields = action.fields, !fields.isEmpty {
                pendingForm = (action: action, itemId: itemId)
            } else {
                Task { await runAction(action, itemId: itemId, formValues: [:]) }
            }
        } label: {
            HStack(spacing: 6) {
                if busyActionId == action.id {
                    ProgressView().controlSize(.mini)
                }
                Text(ExtensionTextSanitizer.sanitize(action.label))
                    .font(.caption.weight(.semibold))
            }
            .foregroundStyle(fg)
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
            .background(bg, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(stroke, lineWidth: 0.75)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(busyActionId != nil)
    }

    private func badgeColor(_ raw: String) -> Color {
        let lower = raw.lowercased()
        if lower.contains("err") || lower.contains("fail") || lower.contains("crit") { return palette.danger }
        if lower.contains("warn") || lower.contains("degrad") || lower.contains("pause") || lower.contains("trip") { return palette.warning }
        if lower.contains("ok") || lower.contains("health") || lower.contains("live") {
            return palette.isDark ? palette.positive : Color(red: 0.145, green: 0.435, blue: 0.255)
        }
        return palette.inkSecondary
    }

    private func refresh() async {
        loading = true
        defer { loading = false }
        do {
            let fetched = try await store.loadExtensionView(extId: extId, viewId: viewId)
            payload = fetched
            errorMessage = nil
        } catch is CancellationError {
            return
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runAction(_ action: ExtensionViewActionDef, itemId: String?, formValues: [String: Any]) async {
        busyActionId = action.id
        defer { busyActionId = nil }
        var body: [String: Any] = [:]
        if let staticPayload = action.payload {
            for (k, v) in staticPayload {
                body[k] = v.foundationValue
            }
        }
        if let itemId { body["itemId"] = itemId }
        for (k, v) in formValues { body[k] = v }
        do {
            let payloadData = (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{}".utf8)
            let res = try await store.invokeExtensionAction(extId: extId, actionId: action.id, payloadData: payloadData)
            if let msg = res.message, !msg.isEmpty {
                statusBanner = (message: msg, isError: !res.ok)
            } else if !res.ok {
                statusBanner = (message: "Action '\(action.label)' failed.", isError: true)
            }
            if res.refresh != false {
                await refresh()
            }
        } catch is CancellationError {
            return
        } catch {
            statusBanner = (message: error.localizedDescription, isError: true)
        }
    }
}

/// Declarative action form sheet supporting `text`, `textarea`, `number`, `boolean`, `secret`,
/// and `select` fields including **`allowCustom`** freeform overrides.
public struct ExtensionActionFormSheet: View {
    let action: ExtensionViewActionDef
    let busy: Bool
    let onCancel: () -> Void
    let onSubmit: ([String: Any]) -> Void

    @Environment(\.palette) private var palette
    @State private var textValues: [String: String] = [:]
    @State private var boolValues: [String: Bool] = [:]
    @State private var customMode: Set<String> = []
    @State private var validationError: String?

    public init(
        action: ExtensionViewActionDef,
        busy: Bool = false,
        onCancel: @escaping () -> Void,
        onSubmit: @escaping ([String: Any]) -> Void
    ) {
        self.action = action
        self.busy = busy
        self.onCancel = onCancel
        self.onSubmit = onSubmit
    }

    public var body: some View {
        NavigationStack {
            Form {
                ForEach(action.fields ?? []) { field in
                    fieldSection(field)
                }
                if let validationError {
                    Section {
                        Text(validationError)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(palette.danger)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(palette.bg.ignoresSafeArea())
            .navigationTitle(ExtensionTextSanitizer.sanitize(action.label))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Run") { submit() }
                        .fontWeight(.semibold)
                        .disabled(busy)
                }
            }
            .onAppear { seedDefaults() }
        }
    }

    @ViewBuilder
    private func fieldSection(_ field: ExtensionActionFieldDef) -> some View {
        Section {
            let label = ExtensionTextSanitizer.sanitize(field.label) + (field.required == true ? " *" : "")
            switch field.kind {
            case "boolean":
                Toggle(label, isOn: Binding(
                    get: { boolValues[field.name] ?? false },
                    set: { boolValues[field.name] = $0 }
                ))
            case "textarea":
                VStack(alignment: .leading, spacing: 6) {
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.inkSecondary)
                    TextEditor(text: binding(for: field.name))
                        .frame(minHeight: 88)
                        .font(.subheadline)
                }
            case "secret":
                VStack(alignment: .leading, spacing: 6) {
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.inkSecondary)
                    SecureField(field.placeholder ?? "Secret value", text: binding(for: field.name))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
            case "number":
                VStack(alignment: .leading, spacing: 6) {
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.inkSecondary)
                    TextField(field.placeholder ?? "0", text: binding(for: field.name))
                        .keyboardType(.decimalPad)
                        .tabularDigits()
                }
            case "select":
                let choices = field.resolvedChoices
                let isCustom = customMode.contains(field.name)
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.inkSecondary)
                        Spacer()
                        if field.allowCustom == true {
                            Button(isCustom ? "Use preset" : "Custom…") {
                                if isCustom {
                                    customMode.remove(field.name)
                                    textValues[field.name] = choices.first?.value ?? ""
                                } else {
                                    customMode.insert(field.name)
                                    textValues[field.name] = ""
                                }
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.accent)
                            .buttonStyle(.plain)
                        }
                    }
                    if isCustom {
                        TextField(ExtensionTextSanitizer.sanitize(field.placeholder ?? "Enter custom value"), text: binding(for: field.name))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else {
                        Picker(label, selection: binding(for: field.name)) {
                            ForEach(choices, id: \.value) { choice in
                                Text(ExtensionTextSanitizer.sanitize(choice.label)).tag(choice.value)
                            }
                        }
                        .labelsHidden()
                        .pickerStyle(.menu)
                    }
                }
            default:
                VStack(alignment: .leading, spacing: 6) {
                    Text(label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(palette.inkSecondary)
                    TextField(field.placeholder ?? "", text: binding(for: field.name))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
            }
        }
    }

    private func binding(for name: String) -> Binding<String> {
        Binding(
            get: { textValues[name] ?? "" },
            set: { textValues[name] = $0; validationError = nil }
        )
    }

    private func seedDefaults() {
        for field in (action.fields ?? []) {
            if field.kind == "boolean" {
                boolValues[field.name] = field.defaultValue?.boolValue ?? false
            } else if let def = field.defaultValue?.stringValue {
                textValues[field.name] = def
                if field.kind == "select", field.allowCustom == true {
                    let validValues = Set(field.resolvedChoices.map(\.value))
                    if !validValues.contains(def) {
                        customMode.insert(field.name)
                    }
                }
            } else if let num = field.defaultValue?.doubleValue {
                textValues[field.name] = String(num)
            } else if field.kind == "select", let first = field.resolvedChoices.first?.value {
                textValues[field.name] = first
            }
        }
    }

    private func submit() {
        var out: [String: Any] = [:]
        for field in (action.fields ?? []) {
            let safeLabel = ExtensionTextSanitizer.sanitize(field.label)
            if field.kind == "boolean" {
                out[field.name] = boolValues[field.name] ?? false
                continue
            }
            let raw = textValues[field.name] ?? ""
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if field.required == true && trimmed.isEmpty {
                validationError = "\(safeLabel) is required."
                return
            }
            if field.kind == "number" {
                if !trimmed.isEmpty {
                    guard let num = Double(trimmed), num.isFinite else {
                        validationError = "\(safeLabel) must be a finite number."
                        return
                    }
                    out[field.name] = num
                }
            } else if field.kind == "select" && field.allowCustom != true {
                let allowed = Set(field.resolvedChoices.map(\.value))
                if !raw.isEmpty && !allowed.isEmpty && !allowed.contains(raw) {
                    validationError = "Choose a valid option for \(safeLabel)."
                    return
                }
                if !raw.isEmpty {
                    out[field.name] = raw
                }
            } else if !raw.isEmpty {
                out[field.name] = raw
            }
        }
        onSubmit(out)
    }
}

private extension JSONValue {
    var foundationValue: Any {
        switch self {
        case .string(let s): return s
        case .number(let n): return n
        case .bool(let b): return b
        case .null: return NSNull()
        case .array(let arr): return arr.map(\.foundationValue)
        case .object(let dict): return dict.mapValues(\.foundationValue)
        }
    }
}
