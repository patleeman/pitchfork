import SwiftUI

public struct ModelPickerSheet: View {
    @Environment(PitchforkStore.self) private var store
    @Environment(\.palette) private var palette
    @Environment(\.dismiss) private var dismiss

    @State private var selectedProvider = ""
    @State private var selectedModel = ""
    @State private var selectedReasoning = "medium"
    @State private var searchText = ""

    private let fallbackReasoningOptions = ["low", "medium", "high", "xhigh"]

    public init() {}

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(store.providers.filter { $0.enabled != false }) { provider in
                            let isActive = selectedProvider == provider.id
                            Button {
                                selectedProvider = provider.id
                                Task { await store.loadModels(for: provider.id) }
                            } label: {
                                HStack(spacing: 5) {
                                    Circle()
                                        .fill(palette.positive)
                                        .frame(width: 6, height: 6)
                                    Text(ProviderDisplayName.format(provider.id))
                                        .font(.caption.weight(.medium))
                                }
                                .foregroundStyle(isActive ? palette.ink : palette.inkSecondary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(isActive ? palette.accentSoft : palette.surface, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }

                Divider().overlay(palette.line)

                List {
                    if let errorText = store.modelLoadErrors[selectedProvider], !errorText.isEmpty {
                        HStack(alignment: .center, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(palette.danger)
                            Text("Couldn't load models: \(errorText)")
                                .font(.caption)
                                .foregroundStyle(palette.danger)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 4)
                            Button("Retry") {
                                Task { await store.loadModels(for: selectedProvider) }
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(palette.accent)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                            .buttonStyle(.plain)
                        }
                        .listRowSeparator(.hidden)
                    } else if store.loadingModelProviders.contains(selectedProvider) && filteredGroups.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Loading models…")
                                .font(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 12)
                        .listRowSeparator(.hidden)
                    }
                    ForEach(filteredGroups) { group in
                        let isSelected = isGroupSelected(group)
                        Button {
                            selectGroup(group)
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(group.baseLabel)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(palette.ink)
                                        if let route = group.route, !route.isEmpty {
                                            Text(route)
                                                .font(.caption2)
                                                .foregroundStyle(palette.inkMuted)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(palette.surfaceHover, in: Capsule())
                                        }
                                    }
                                    if let ctx = group.contextWindow, ctx > 0 {
                                        Text("Context \(OwnerUsageSnapshot.formatTokens(ctx))")
                                            .font(.caption2)
                                            .foregroundStyle(palette.inkMuted)
                                    }
                                }
                                Spacer()
                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .foregroundStyle(palette.accent)
                                }
                            }
                        }
                    }
                }
                .listStyle(.plain)
                .searchable(text: $searchText, prompt: "Search models")

                Divider().overlay(palette.line)

                VStack(alignment: .leading, spacing: 8) {
                    Text("Reasoning")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(palette.inkMuted)
                    HStack(spacing: 6) {
                        ForEach(availableReasoningLevels, id: \.self) { level in
                            let isActive = selectedReasoning == level
                            Button {
                                selectReasoning(level)
                            } label: {
                                Text(ModelEffortCollapser.formatEffortLabel(level))
                                    .font(.caption.weight(.medium))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 7)
                                    .background(isActive ? palette.accentSoft : palette.surface, in: RoundedRectangle(cornerRadius: PitchforkMetrics.radiusXS))
                                    .foregroundStyle(isActive ? palette.accent : palette.inkSecondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(14)
                .background(palette.bgElevated)
            }
            .background(palette.bg)
            .navigationTitle("Model & Reasoning")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Apply") {
                        Task {
                            await store.selectModel(
                                provider: selectedProvider,
                                model: selectedModel,
                                reasoning: selectedReasoning
                            )
                            dismiss()
                        }
                    }
                    .fontWeight(.semibold)
                }
            }
            .task {
                if store.providers.isEmpty {
                    await store.loadProviders()
                }
                selectedProvider = store.currentProvider.isEmpty
                    ? (store.providers.first(where: { $0.enabled != false })?.id ?? store.providers.first?.id ?? "")
                    : store.currentProvider
                selectedModel = store.currentModel
                selectedReasoning = store.settings.selectedReasoning.lowercased()
                if !selectedProvider.isEmpty {
                    await store.loadModels(for: selectedProvider)
                }
                if let baked = activeGroup.flatMap({ g in
                    g.variantsByLevel.first(where: { $0.value.id == selectedModel })?.key
                }) {
                    selectedReasoning = baked
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var collapsedGroups: [CollapsedModelGroup] {
        let list = store.modelsByProvider[selectedProvider] ?? []
        return ModelEffortCollapser.collapse(list, providerId: selectedProvider)
    }

    private var filteredGroups: [CollapsedModelGroup] {
        ModelEffortCollapser.filter(collapsedGroups, query: searchText)
    }

    private var activeGroup: CollapsedModelGroup? {
        collapsedGroups.first { isGroupSelected($0) }
    }

    private func isGroupSelected(_ group: CollapsedModelGroup) -> Bool {
        if group.defaultModel.id == selectedModel { return true }
        return group.variantsByLevel.values.contains { $0.id == selectedModel }
    }

    private func selectGroup(_ group: CollapsedModelGroup) {
        if let variant = group.variantsByLevel[selectedReasoning] {
            selectedModel = variant.id
        } else {
            selectedModel = group.defaultModel.id
            if let baked = ModelEffortCollapser.parseBakedEffortVariant(group.defaultModel, providerId: selectedProvider).effort {
                selectedReasoning = baked
            }
        }
    }

    private func selectReasoning(_ level: String) {
        selectedReasoning = level
        if let variant = activeGroup?.variantsByLevel[level] {
            selectedModel = variant.id
        }
    }

    private var availableReasoningLevels: [String] {
        if let group = activeGroup, !group.reasoningLevels.isEmpty {
            return group.reasoningLevels
        }
        if let prov = store.providers.first(where: { $0.id == selectedProvider }),
           !prov.capabilities.reasoningLevels.isEmpty {
            return prov.capabilities.reasoningLevels.map { $0.lowercased() }
        }
        return fallbackReasoningOptions
    }
}
