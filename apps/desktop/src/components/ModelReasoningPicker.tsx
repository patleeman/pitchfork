// Ported from BB Studio (MIT License) — apps/app/src/components/pickers/ModelReasoningPicker.tsx
// Adapted cleanly to Pitchfork Desktop's store, types, and Tailwind v4 tokens.

import { Check, ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";
import {
  type KeyboardEventHandler,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  currentOwner,
  data,
  loadModels,
  setOverlayOpen,
  setReasoningLevel,
  switchModel,
} from "../lib/app";
import { compactTokens, modelLabel } from "../lib/format";
import { formatProviderLabel, isMissingExecutableHealth } from "../lib/provider-format";
import { useStore } from "../lib/store";
import type { ModelInfo, ProviderStatus } from "../lib/types";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { cn } from "./ui/utils";

const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  none: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

const EFFORT_ORDER = ["off", "none", "low", "medium", "high", "xhigh", "max"] as const;
const PAREN_EFFORT_RE = /\s*\((off|none|low|medium|high|xhigh|max)\)\s*$/i;
const DASH_EFFORT_RE = /-(off|none|low|medium|high|xhigh|max)$/i;

export interface CollapsedModelGroup {
  groupKey: string;
  baseLabel: string;
  route?: string;
  contextWindow?: number;
  reasoningLevels: string[];
  variantsByLevel: Record<string, ModelInfo>;
  defaultModel: ModelInfo;
  hasBakedVariants: boolean;
}

/** Extracts baked reasoning effort suffix from a model's label (or ID) if present. */
export function parseBakedEffortVariant(
  model: Pick<ModelInfo, "id" | "label">,
  providerId?: string,
): { baseLabel: string; route?: string; effort: string | null } {
  const display = formatModelDisplayName(model, providerId);
  const parenMatch = PAREN_EFFORT_RE.exec(display.label);
  if (parenMatch) {
    const effort = parenMatch[1]!.toLowerCase();
    const baseLabel = display.label.slice(0, parenMatch.index).trim() || display.label;
    return { baseLabel, ...(display.route ? { route: display.route } : {}), effort };
  }
  const dashMatch = DASH_EFFORT_RE.exec(model.id.trim());
  if (dashMatch && !model.label?.trim()) {
    const effort = dashMatch[1]!.toLowerCase();
    const strippedId = model.id.trim().slice(0, dashMatch.index);
    const baseLabel = formatModelDisplayName({ id: strippedId, label: "" }, providerId).label;
    return { baseLabel, ...(display.route ? { route: display.route } : {}), effort };
  }
  return {
    baseLabel: display.label,
    ...(display.route ? { route: display.route } : {}),
    effort: null,
  };
}

/**
 * Collapses provider-baked effort variants (e.g. `Gemini Neon (Low / Medium / High / XHigh)`)
 * into a single model row controlled by the single Reasoning submenu so effort never prints twice.
 */
export function collapseModelEffortVariants(
  models: readonly ModelInfo[],
  providerId?: string,
): CollapsedModelGroup[] {
  const groups: CollapsedModelGroup[] = [];
  const byKey = new Map<string, CollapsedModelGroup>();

  for (const model of models) {
    const parsed = parseBakedEffortVariant(model, providerId);
    const routeKey = parsed.route?.toLowerCase() ?? "";
    // Only collapse models that genuinely carry a provider-baked effort suffix;
    // never merge unrelated model IDs that happen to share a friendly label.
    const groupKey =
      parsed.effort !== null
        ? `${routeKey}::effort::${parsed.baseLabel.toLowerCase()}`
        : `${routeKey}::id::${model.id.trim().toLowerCase()}`;
    let group = byKey.get(groupKey);
    if (!group) {
      group = {
        groupKey,
        baseLabel: parsed.baseLabel,
        ...(parsed.route ? { route: parsed.route } : {}),
        ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
        reasoningLevels: [],
        variantsByLevel: {},
        defaultModel: model,
        hasBakedVariants: parsed.effort !== null,
      };
      byKey.set(groupKey, group);
      groups.push(group);
    }

    if (
      typeof model.contextWindow === "number" &&
      (group.contextWindow === undefined || model.contextWindow > group.contextWindow)
    ) {
      group.contextWindow = model.contextWindow;
    }

    if (parsed.effort) {
      group.hasBakedVariants = true;
      group.variantsByLevel[parsed.effort] = model;
      if (!group.reasoningLevels.includes(parsed.effort)) {
        group.reasoningLevels.push(parsed.effort);
      }
      if (model.isDefault || parsed.effort === "high" || parsed.effort === "medium") {
        if (model.isDefault || !group.defaultModel.isDefault) {
          group.defaultModel = model;
        }
      }
    } else if (Array.isArray(model.reasoningLevels)) {
      for (const lvl of model.reasoningLevels) {
        const norm = lvl.trim().toLowerCase();
        if (norm && !group.reasoningLevels.includes(norm)) {
          group.reasoningLevels.push(norm);
        }
      }
      if (model.isDefault) group.defaultModel = model;
    }
  }

  const orderIndex = (level: string) => {
    const idx = EFFORT_ORDER.indexOf(level as (typeof EFFORT_ORDER)[number]);
    return idx === -1 ? EFFORT_ORDER.length : idx;
  };
  for (const group of groups) {
    group.reasoningLevels.sort((a, b) => orderIndex(a) - orderIndex(b) || a.localeCompare(b));
  }
  return groups;
}

/** Filters collapsed model groups against a search query. */
export function filterCollapsedModelGroups(
  groups: readonly CollapsedModelGroup[],
  query: string,
): CollapsedModelGroup[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...groups];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return groups.filter((group) => {
    const variantIds = Object.values(group.variantsByLevel).map((m) => m.id);
    const haystack = [group.baseLabel, group.route ?? "", group.defaultModel.id, ...variantIds]
      .join(" ")
      .toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

const BRAND_PREFIXES: Record<string, readonly string[]> = {
  claude: ["anthropic ", "claude "],
  "claude-code": ["anthropic ", "claude "],
  anthropic: ["anthropic ", "claude "],
  codex: ["openai "],
  openai: ["openai "],
  antigravity: ["google "],
  gemini: ["google "],
};

export interface FormattedModelName {
  label: string;
  route?: string;
}

/** Returns only providers enabled for picker browsing (preserving order). */
export function visibleProvidersForPicker(providers: readonly ProviderStatus[]): ProviderStatus[] {
  return providers.filter((provider) => provider.enabled !== false);
}

/** Formats a raw effort key ("xhigh") into a display label ("XHigh"). */
export function formatReasoningEffortLabel(level: string | undefined): string {
  if (!level) return "";
  const normalized = level.trim().toLowerCase();
  if (!normalized) return "";
  const known = EFFORT_LABELS[normalized];
  if (known) return known;
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/** Compact uppercase context window badge ("1M", "200K"), or null if absent. */
export function formatContextWindowBadge(tokens: number | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
  return compactTokens(tokens).toUpperCase();
}

/**
 * Formats a model entry into a friendly display label and optional route tag.
 * Strips redundant route/brand prefixes while keeping meaningful sub-routes
 * (such as `llmgw` vs `google-ai-ultra`) visible for clarity.
 */
export function formatModelDisplayName(
  model: Pick<ModelInfo, "id" | "label">,
  providerId?: string,
): FormattedModelName {
  const rawId = model.id.trim();
  const rawLabel = model.label?.trim() ?? "";
  const providerKey = providerId?.trim().toLowerCase() ?? "";

  let route: string | undefined;
  let bareId = rawId;
  const slashIdx = rawId.indexOf("/");
  if (slashIdx > 0 && slashIdx < rawId.length - 1) {
    const prefix = rawId.slice(0, slashIdx).trim();
    bareId = rawId.slice(slashIdx + 1).trim();
    if (prefix.toLowerCase() !== providerKey) {
      route = prefix;
    }
  }

  let label = rawLabel || modelLabel(bareId, providerId);

  // Strip a matching leading "route/" prefix from label if present.
  if (slashIdx > 0) {
    const fullPrefix = `${rawId.slice(0, slashIdx)}/`;
    if (label.toLowerCase().startsWith(fullPrefix.toLowerCase())) {
      const rest = label.slice(fullPrefix.length).trim();
      if (rest) label = rest;
    }
  }

  // Strip redundant provider brand prefixes while preserving non-empty labels.
  const brandPrefixes = BRAND_PREFIXES[providerKey];
  if (brandPrefixes) {
    const lower = label.toLowerCase();
    for (const prefix of brandPrefixes) {
      if (lower.startsWith(prefix)) {
        const rest = label.slice(prefix.length).trim();
        if (rest) {
          label = rest;
          break;
        }
      }
    }
  }

  return route ? { label, route } : { label };
}

/** Filters and ranks one provider's models by label, ID, or route prefix. */
export function filterProviderModels(
  models: readonly ModelInfo[],
  query: string,
  providerId?: string,
): ModelInfo[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...models];
  const tokens = trimmed.split(/\s+/).filter(Boolean);

  const scored: { model: ModelInfo; score: number; index: number }[] = [];
  for (let i = 0; i < models.length; i += 1) {
    const model = models[i] as ModelInfo;
    const display = formatModelDisplayName(model, providerId);
    const haystack = [model.id, model.label, display.label, display.route ?? ""]
      .join(" ")
      .toLowerCase();
    if (!tokens.every((tok) => haystack.includes(tok))) continue;

    const lowerLabel = display.label.toLowerCase();
    const lowerId = model.id.toLowerCase();
    let score = 2;
    if (lowerLabel === trimmed || lowerId === trimmed) score = 0;
    else if (lowerLabel.startsWith(trimmed) || lowerId.startsWith(trimmed)) score = 1;
    scored.push({ model, score, index: i });
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.model);
}

function providerDisplayName(providerId: string, displayName?: string): string {
  return formatProviderLabel(providerId, displayName);
}

function providerHealthSummary(provider: ProviderStatus | undefined): string {
  if (!provider) return "";
  if (isMissingExecutableHealth(provider.health)) {
    return "Not installed";
  }
  const status = provider.health?.status ?? "";
  if (!status || status === "ok" || status === "healthy") {
    return provider.health?.version ? `Healthy · v${provider.health.version}` : "Healthy";
  }
  if (
    status === "needs_auth" ||
    status === "needs_login" ||
    provider.health?.authenticated === false
  ) {
    return "Sign-in required";
  }
  return provider.health?.message?.trim() || status.replace(/_/g, " ");
}

function providerNeedsAttention(provider: ProviderStatus): boolean {
  const status = provider.health?.status;
  return Boolean(
    provider.health?.authenticated === false || (status && status !== "ok" && status !== "healthy"),
  );
}

/** Monochrome 16x16 SVG glyph per provider, with a neutral fallback mark. */
export function ProviderGlyph({
  providerId,
  className,
}: {
  providerId: string;
  className?: string;
}): ReactNode {
  const key = providerId.toLowerCase();
  const cls = cn("size-3.5 shrink-0", className);

  if (key === "antigravity" || key === "gemini") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className={cls} aria-hidden="true">
        <path
          d="M8 1.75L13.5 13.25H11.35L9.9 10.1H6.1L4.65 13.25H2.5L8 1.75ZM8 5.2L6.85 8.15H9.15L8 5.2Z"
          fill="currentColor"
        />
      </svg>
    );
  }

  if (key === "codex" || key === "openai") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className={cls} aria-hidden="true">
        <path
          d="M8 1.75L13.4 4.87V11.13L8 14.25L2.6 11.13V4.87L8 1.75Z"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <circle cx="8" cy="8" r="2.1" fill="currentColor" />
      </svg>
    );
  }

  if (key === "claude" || key === "claude-code" || key === "anthropic") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className={cls} aria-hidden="true">
        <path
          d="M8 1.5V14.5M1.5 8H14.5M3.4 3.4L12.6 12.6M12.6 3.4L3.4 12.6"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (key === "pi") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className={cls} aria-hidden="true">
        <path
          d="M2.5 4.25H13.5M5.6 4.25L4.8 12.5M10.4 4.25L10.95 10.6C11.05 11.65 11.55 12.35 12.45 12.35"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (key === "opencode") {
    return (
      <svg viewBox="0 0 16 16" fill="none" className={cls} aria-hidden="true">
        <path
          d="M5.75 4.25L2.5 8L5.75 11.75M10.25 4.25L13.5 8L10.25 11.75"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 16 16" fill="none" className={cls} aria-hidden="true">
      <rect
        x="2.5"
        y="2.5"
        width="11"
        height="11"
        rx="2.5"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
  );
}

export interface ModelReasoningPickerProps {
  providers?: readonly ProviderStatus[];
  modelsByProvider?: Record<string, readonly ModelInfo[]>;
  activeProvider?: string;
  activeModel?: string;
  reasoningLevel?: string;
  onSelectModel?: (providerId: string, modelId?: string) => void | Promise<void>;
  onSelectReasoning?: (level: string) => void;
  onLoadModels?: (providerId: string) => void | Promise<void>;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  disabled?: boolean;
  className?: string;
  /** Optional "Auto" entry rendered at the top of the model list (for routing-rule defaults). */
  allowAuto?: boolean;
  autoLabel?: string;
  isAutoSelected?: boolean;
  onSelectAuto?: () => void | Promise<void>;
  /** Hide the Reasoning submenu row when the caller only configures provider + model. */
  showReasoning?: boolean;
}

export function ModelReasoningPicker({
  providers: providersProp,
  modelsByProvider: modelsProp,
  activeProvider: activeProviderProp,
  activeModel: activeModelProp,
  reasoningLevel: reasoningProp,
  onSelectModel,
  onSelectReasoning,
  onLoadModels,
  align = "start",
  side = "top",
  disabled = false,
  className,
  allowAuto = false,
  autoLabel = "Auto (routing rules)",
  isAutoSelected = false,
  onSelectAuto,
  showReasoning = true,
}: ModelReasoningPickerProps) {
  const storeStatus = useStore(data, (s) => s.status);
  const storeProviders = useStore(data, (s) => s.providers);
  const storeModels = useStore(data, (s) => s.models);
  const storeBranchId = useStore(data, (s) => s.branchId);
  const storeReasoning = useStore(data, (s) => s.reasoning[s.branchId ?? "main"] ?? "");

  const providers = providersProp ?? storeProviders;
  const modelsByProvider = modelsProp ?? storeModels;
  const selectedProviderId =
    activeProviderProp ??
    storeStatus?.activeMainSegment?.provider ??
    storeStatus?.defaultProvider ??
    providers.find((p) => p.enabled !== false)?.id ??
    providers[0]?.id ??
    "";
  const selectedModelId = activeModelProp ?? storeStatus?.activeMainSegment?.model;
  const selectedReasoning = reasoningProp ?? storeReasoning;

  const [open, setOpen] = useState(false);
  const [browseProviderId, setBrowseProviderId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const [reasoningOpen, setReasoningOpen] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const reasoningBackRef = useRef<HTMLButtonElement>(null);
  const reasoningRowRef = useRef<HTMLButtonElement>(null);
  const wasReasoningOpenRef = useRef(false);
  const navId = useId();
  const listboxId = `${navId}-listbox`;

  const enabledProviders = useMemo(() => visibleProvidersForPicker(providers), [providers]);

  const tabProviders = useMemo(() => {
    if (enabledProviders.length > 0) return enabledProviders;
    return [
      {
        id: selectedProviderId,
        enabled: true,
        capabilities: { reasoningLevels: ["low", "medium", "high"] },
        health: { status: "ok" },
      } satisfies ProviderStatus,
    ];
  }, [enabledProviders, selectedProviderId]);

  const effectiveProviderId = useMemo(() => {
    if (browseProviderId && tabProviders.some((p) => p.id === browseProviderId)) {
      return browseProviderId;
    }
    if (tabProviders.some((p) => p.id === selectedProviderId)) {
      return selectedProviderId;
    }
    return tabProviders[0]?.id ?? selectedProviderId;
  }, [browseProviderId, selectedProviderId, tabProviders]);

  const activeProviderObj = useMemo(
    () => tabProviders.find((p) => p.id === effectiveProviderId),
    [effectiveProviderId, tabProviders],
  );
  const selectedProviderObj = useMemo(
    () =>
      providers.find((p) => p.id === selectedProviderId) ??
      tabProviders.find((p) => p.id === selectedProviderId),
    [providers, selectedProviderId, tabProviders],
  );

  const loadModelsFn = onLoadModels ?? loadModels;

  useEffect(() => {
    setOverlayOpen("model-reasoning-picker", open);
    return () => setOverlayOpen("model-reasoning-picker", false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    for (const provider of tabProviders) {
      void loadModelsFn(provider.id);
    }
  }, [open, tabProviders, loadModelsFn]);

  useEffect(() => {
    if (!open) {
      setBrowseProviderId(null);
      setSearchQuery("");
      setHighlightedIndex(-1);
      setReasoningOpen(false);
      return;
    }
    if (!reasoningOpen) {
      const id = requestAnimationFrame(() => searchInputRef.current?.focus());
      return () => cancelAnimationFrame(id);
    }
  }, [open, reasoningOpen]);

  useLayoutEffect(() => {
    if (reasoningOpen) {
      reasoningBackRef.current?.focus();
    } else if (wasReasoningOpenRef.current && open) {
      reasoningRowRef.current?.focus();
    }
    wasReasoningOpenRef.current = reasoningOpen;
  }, [reasoningOpen, open]);

  const activeModels = modelsByProvider[effectiveProviderId] ?? [];
  const collapsedGroups = useMemo(
    () => collapseModelEffortVariants(activeModels, effectiveProviderId),
    [activeModels, effectiveProviderId],
  );
  const filteredGroups = useMemo(
    () => filterCollapsedModelGroups(collapsedGroups, searchQuery),
    [collapsedGroups, searchQuery],
  );

  useEffect(() => {
    if (highlightedIndex < 0) return;
    const el = document.getElementById(`${navId}-opt-${highlightedIndex}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, navId]);

  const selectedModelMeta = useMemo(
    () => (modelsByProvider[selectedProviderId] ?? []).find((m) => m.id === selectedModelId),
    [modelsByProvider, selectedModelId, selectedProviderId],
  );

  const selectedProviderGroups = useMemo(
    () =>
      collapseModelEffortVariants(modelsByProvider[selectedProviderId] ?? [], selectedProviderId),
    [modelsByProvider, selectedProviderId],
  );

  const selectedGroup = useMemo(() => {
    if (!selectedModelId) return undefined;
    return selectedProviderGroups.find(
      (g) =>
        g.defaultModel.id === selectedModelId ||
        Object.values(g.variantsByLevel).some((v) => v.id === selectedModelId),
    );
  }, [selectedModelId, selectedProviderGroups]);

  const selectedBakedEffort = useMemo(() => {
    if (!selectedModelMeta && !selectedModelId) return null;
    return parseBakedEffortVariant(
      selectedModelMeta ?? { id: selectedModelId ?? "", label: "" },
      selectedProviderId,
    ).effort;
  }, [selectedModelId, selectedModelMeta, selectedProviderId]);

  const effectiveReasoningLevel = selectedBakedEffort || selectedReasoning;

  const activeGroup = useMemo(() => {
    if (!selectedModelId) return undefined;
    return collapsedGroups.find(
      (g) =>
        g.defaultModel.id === selectedModelId ||
        Object.values(g.variantsByLevel).some((v) => v.id === selectedModelId),
    );
  }, [collapsedGroups, selectedModelId]);

  const reasoningLevels = useMemo(() => {
    if (effectiveProviderId === selectedProviderId && activeGroup?.reasoningLevels.length) {
      return activeGroup.reasoningLevels;
    }
    const modelLevels =
      effectiveProviderId === selectedProviderId
        ? activeModels.find((m) => m.id === selectedModelId)?.reasoningLevels
        : undefined;
    if (modelLevels && modelLevels.length > 0) return modelLevels;
    return activeProviderObj?.capabilities?.reasoningLevels ?? [];
  }, [
    activeGroup,
    activeModels,
    activeProviderObj,
    effectiveProviderId,
    selectedModelId,
    selectedProviderId,
  ]);

  const triggerModelText = useMemo(() => {
    if (allowAuto && isAutoSelected) {
      return autoLabel;
    }
    if (selectedGroup) {
      return selectedGroup.baseLabel;
    }
    if (selectedModelMeta) {
      return parseBakedEffortVariant(selectedModelMeta, selectedProviderId).baseLabel;
    }
    if (selectedModelId) {
      return parseBakedEffortVariant({ id: selectedModelId, label: "" }, selectedProviderId)
        .baseLabel;
    }
    return providerDisplayName(selectedProviderId, selectedProviderObj?.displayName);
  }, [
    allowAuto,
    autoLabel,
    isAutoSelected,
    selectedGroup,
    selectedModelId,
    selectedModelMeta,
    selectedProviderId,
    selectedProviderObj?.displayName,
  ]);

  const triggerEffortText =
    showReasoning && !(allowAuto && isAutoSelected)
      ? formatReasoningEffortLabel(effectiveReasoningLevel)
      : "";
  const triggerTooltip =
    allowAuto && isAutoSelected
      ? autoLabel
      : [
          `${providerDisplayName(selectedProviderId, selectedProviderObj?.displayName)}: ${triggerModelText}`,
          triggerEffortText ? `${triggerEffortText} reasoning` : "",
        ]
          .filter(Boolean)
          .join(" · ");

  const commitAuto = useCallback(() => {
    setOpen(false);
    setReasoningOpen(false);
    setSearchQuery("");
    setBrowseProviderId(null);
    setHighlightedIndex(-1);
    if (onSelectAuto) {
      void onSelectAuto();
    }
  }, [onSelectAuto]);

  const commitModel = useCallback(
    (providerId: string, modelId?: string) => {
      setOpen(false);
      setReasoningOpen(false);
      setSearchQuery("");
      setBrowseProviderId(null);
      setHighlightedIndex(-1);
      if (onSelectModel) {
        void onSelectModel(providerId, modelId);
      } else {
        void switchModel(providerId, modelId);
      }
    },
    [onSelectModel],
  );

  const commitGroup = useCallback(
    (providerId: string, group: CollapsedModelGroup) => {
      const preferred =
        (showReasoning ? group.variantsByLevel[effectiveReasoningLevel] : undefined) ??
        group.defaultModel;
      const resolvedEffort = parseBakedEffortVariant(preferred, providerId).effort;
      commitModel(providerId, preferred.id);
      if (showReasoning && resolvedEffort) {
        if (onSelectReasoning) onSelectReasoning(resolvedEffort);
        else setReasoningLevel(storeBranchId ?? currentOwner(), resolvedEffort);
      }
    },
    [commitModel, effectiveReasoningLevel, onSelectReasoning, showReasoning, storeBranchId],
  );

  const commitReasoning = useCallback(
    (level: string) => {
      const variant = selectedGroup?.variantsByLevel[level];
      if (variant && variant.id !== selectedModelId) {
        if (onSelectModel) void onSelectModel(selectedProviderId, variant.id);
        else void switchModel(selectedProviderId, variant.id);
      }
      if (onSelectReasoning) {
        onSelectReasoning(level);
      } else {
        const owner = storeBranchId ?? currentOwner();
        setReasoningLevel(owner, level);
      }
      setReasoningOpen(false);
    },
    [
      onSelectModel,
      onSelectReasoning,
      selectedGroup,
      selectedModelId,
      selectedProviderId,
      storeBranchId,
    ],
  );

  const cycleReasoning = useCallback(
    (dir: 1 | -1) => {
      if (reasoningLevels.length === 0) return;
      const idx = reasoningLevels.indexOf(effectiveReasoningLevel);
      const nextIdx = idx < 0 ? 0 : (idx + dir + reasoningLevels.length) % reasoningLevels.length;
      const next = reasoningLevels[nextIdx];
      if (next) commitReasoning(next);
    },
    [commitReasoning, effectiveReasoningLevel, reasoningLevels],
  );

  const handleSearchKeyDown = useCallback<KeyboardEventHandler<HTMLInputElement>>(
    (event) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (filteredGroups.length === 0) return;
        setHighlightedIndex((cur) => (cur >= filteredGroups.length - 1 ? 0 : cur + 1));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (filteredGroups.length === 0) return;
        setHighlightedIndex((cur) => (cur <= 0 ? filteredGroups.length - 1 : cur - 1));
        return;
      }
      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        const target = highlightedIndex >= 0 ? filteredGroups[highlightedIndex] : filteredGroups[0];
        if (target) {
          commitGroup(effectiveProviderId, target);
        } else if (activeModels.length === 0) {
          commitModel(effectiveProviderId);
        }
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (searchQuery) {
          setSearchQuery("");
          setHighlightedIndex(-1);
        } else {
          setOpen(false);
        }
      }
    },
    [
      activeModels.length,
      commitGroup,
      commitModel,
      effectiveProviderId,
      filteredGroups,
      highlightedIndex,
      searchQuery,
    ],
  );

  const showProviderTabs = tabProviders.length > 1;
  const activeReasoningLabel =
    triggerEffortText || formatReasoningEffortLabel(reasoningLevels[0]) || "Default";
  const selectedProviderHealth = providerHealthSummary(selectedProviderObj);

  return (
    <Popover open={open} onOpenChange={disabled ? undefined : setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={triggerTooltip}
          title={
            selectedProviderHealth
              ? `${triggerTooltip} (${selectedProviderHealth})`
              : triggerTooltip
          }
          className={cn(
            "inline-flex h-7 max-w-[230px] cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-55",
            open && "bg-state-active text-foreground",
            className,
          )}
        >
          {!(allowAuto && isAutoSelected) ? (
            <ProviderGlyph
              providerId={selectedProviderId}
              className="size-3.5 text-foreground/85"
            />
          ) : null}
          <span className="min-w-0 truncate font-medium text-foreground/90">
            {triggerModelText}
          </span>
          {triggerEffortText ? (
            <span className="shrink-0 text-subtle-foreground">{triggerEffortText}</span>
          ) : null}
          <ChevronDown className="size-3 shrink-0 text-muted-foreground opacity-75" />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side={side}
        align={align}
        onEscapeKeyDown={(event) => {
          if (reasoningOpen) {
            event.preventDefault();
            setReasoningOpen(false);
          }
        }}
        className="flex w-72 flex-col overflow-hidden rounded-lg border border-border bg-popover p-0 text-popover-foreground shadow-md"
      >
        {reasoningOpen ? (
          <div className="flex flex-col">
            <div className="shrink-0 border-b border-border-seam p-1">
              <button
                ref={reasoningBackRef}
                type="button"
                aria-label="Back to models"
                onClick={() => setReasoningOpen(false)}
                className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none"
              >
                <ChevronLeft className="size-3.5 text-muted-foreground" />
                <span>Reasoning</span>
              </button>
            </div>
            <fieldset
              aria-label="Reasoning level"
              className="m-0 flex max-h-64 flex-col gap-0.5 overflow-y-auto overscroll-contain border-0 p-1"
            >
              {reasoningLevels.map((level) => {
                const isSelected = level === effectiveReasoningLevel;
                return (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => commitReasoning(level)}
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none",
                      isSelected
                        ? "bg-state-active font-medium text-foreground"
                        : "text-foreground",
                    )}
                  >
                    <span>{formatReasoningEffortLabel(level)}</span>
                    {isSelected ? <Check className="size-3.5 shrink-0 text-foreground" /> : null}
                  </button>
                );
              })}
            </fieldset>
          </div>
        ) : (
          <>
            {showProviderTabs ? (
              <div
                role="tablist"
                aria-label="Providers"
                className="flex shrink-0 items-center gap-0.5 border-b border-border-seam bg-background px-2 pt-1"
              >
                {tabProviders.map((provider) => {
                  const isActive = provider.id === effectiveProviderId;
                  const needsAuth = providerNeedsAttention(provider);
                  const healthText = providerHealthSummary(provider);
                  const tooltip = `${providerDisplayName(provider.id, provider.displayName)}${healthText ? ` · ${healthText}` : ""}`;
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      aria-label={tooltip}
                      title={tooltip}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setBrowseProviderId(provider.id);
                        setSearchQuery("");
                        setHighlightedIndex(-1);
                        void loadModelsFn(provider.id);
                      }}
                      className={cn(
                        "relative flex h-8 min-w-8 cursor-pointer items-center justify-center border-b-2 px-2 transition-colors focus-visible:outline-none",
                        isActive
                          ? "border-b-2 border-foreground text-foreground"
                          : "border-transparent text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <ProviderGlyph providerId={provider.id} className="size-3.5" />
                      {needsAuth ? (
                        <span
                          className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warning"
                          aria-hidden="true"
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="shrink-0 border-b border-border-seam px-2 py-1.5">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-1.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setHighlightedIndex(event.target.value.trim() ? 0 : -1);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  placeholder="Search models"
                  aria-label="Search models"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={listboxId}
                  aria-autocomplete="list"
                  aria-activedescendant={
                    highlightedIndex >= 0 ? `${navId}-opt-${highlightedIndex}` : undefined
                  }
                  className="h-7 w-full bg-transparent pr-2 pl-7 text-xs text-foreground placeholder:text-subtle-foreground focus:outline-none"
                />
              </div>
            </div>

            <div
              id={listboxId}
              role="listbox"
              aria-label={`${providerDisplayName(effectiveProviderId, activeProviderObj?.displayName)} models`}
              className="max-h-64 min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
            >
              {allowAuto && !searchQuery.trim() ? (
                <button
                  type="button"
                  role="option"
                  aria-selected={isAutoSelected}
                  onClick={commitAuto}
                  className={cn(
                    "mb-1 flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border-b border-border-seam px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none",
                    isAutoSelected
                      ? "bg-state-active font-medium text-foreground"
                      : "text-foreground hover:bg-state-hover",
                  )}
                >
                  <span className="truncate">{autoLabel}</span>
                  <span className="flex size-3.5 shrink-0 items-center justify-center">
                    {isAutoSelected ? <Check className="size-3.5 text-foreground" /> : null}
                  </span>
                </button>
              ) : null}

              <div className="px-2 py-1 text-[10.5px] font-medium uppercase tracking-wide text-subtle-foreground">
                {providerDisplayName(effectiveProviderId, activeProviderObj?.displayName)}
              </div>

              {filteredGroups.length > 0 ? (
                filteredGroups.map((group, idx) => {
                  const isSelected =
                    !(allowAuto && isAutoSelected) &&
                    selectedProviderId === effectiveProviderId &&
                    (group.defaultModel.id === selectedModelId ||
                      Object.values(group.variantsByLevel).some((v) => v.id === selectedModelId));
                  const isHighlighted = idx === highlightedIndex;
                  const ctxBadge = formatContextWindowBadge(group.contextWindow);
                  return (
                    <button
                      key={group.groupKey}
                      id={`${navId}-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onClick={() => commitGroup(effectiveProviderId, group)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none",
                        isSelected
                          ? "bg-state-active font-medium text-foreground"
                          : isHighlighted
                            ? "bg-state-hover text-foreground"
                            : "text-foreground hover:bg-state-hover",
                      )}
                    >
                      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="truncate">{group.baseLabel}</span>
                        {group.route ? (
                          <span className="shrink-0 rounded bg-surface-recessed px-1 py-px font-mono text-[10px] text-subtle-foreground">
                            {group.route}
                          </span>
                        ) : null}
                      </span>
                      {ctxBadge ? (
                        <span className="shrink-0 tabular-nums text-[10.5px] text-subtle-foreground">
                          {ctxBadge}
                        </span>
                      ) : null}
                      <span className="flex size-3.5 shrink-0 items-center justify-center">
                        {isSelected ? <Check className="size-3.5 text-foreground" /> : null}
                      </span>
                    </button>
                  );
                })
              ) : activeModels.length > 0 ? (
                <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                  No models match &ldquo;{searchQuery.trim()}&rdquo;
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => commitModel(effectiveProviderId)}
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover",
                    selectedProviderId === effectiveProviderId &&
                      !selectedModelId &&
                      "bg-state-active font-medium",
                  )}
                >
                  <span>
                    Use {providerDisplayName(effectiveProviderId, activeProviderObj?.displayName)}{" "}
                    default
                  </span>
                  {selectedProviderId === effectiveProviderId && !selectedModelId ? (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  ) : null}
                </button>
              )}
            </div>

            {showReasoning && reasoningLevels.length > 0 ? (
              <div className="shrink-0 border-t border-border-seam p-1">
                <button
                  ref={reasoningRowRef}
                  type="button"
                  aria-label={`Reasoning ${activeReasoningLabel}`}
                  onClick={() => setReasoningOpen(true)}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowRight") {
                      event.preventDefault();
                      cycleReasoning(1);
                    } else if (event.key === "ArrowLeft") {
                      event.preventDefault();
                      cycleReasoning(-1);
                    }
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs text-foreground transition-colors hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none"
                >
                  <span>Reasoning</span>
                  <span className="ml-auto truncate text-muted-foreground">
                    {activeReasoningLabel}
                  </span>
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              </div>
            ) : null}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
