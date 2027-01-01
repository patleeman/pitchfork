import type { ModelInfo } from "./provider.js";

/**
 * Formats a context window size cleanly (e.g. `1_000_000` → `1M`, `311_000` → `311k`, `200_000` → `200k`).
 */
export function formatContextWindow(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 1_000_000) {
    const k = tokens / 1_000;
    return k >= 10 || Number.isInteger(k) ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  const m = tokens / 1_000_000;
  const rounded = Number(m.toFixed(1));
  return Number.isInteger(rounded) ? `${rounded}M` : `${rounded.toFixed(1)}M`;
}

/**
 * Fallback context window lookup for well-known model families when a provider's
 * `listModels()` omits `contextWindow` or has not loaded yet.
 * Returns `undefined` for unknown/custom models so callers omit `maxTokens` rather than emitting `0`.
 */
export function inferModelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const raw = model.trim().toLowerCase();
  if (!raw || raw === "default") return undefined;
  const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;

  // Local gateway aliases and Qwen4 35B family (311k context).
  if (
    raw === "llmgw/worker" ||
    raw === "llmgw/smart" ||
    /(?:^|[/\s._-])qwen4(?:$|[\s._-])/.test(raw) ||
    /qwen3[._-]5-35b/.test(bare)
  ) {
    return 311_000;
  }

  // Gemini 1.5 / 2 / 2.5 / 3 / 4 and named Gemini / Orchestrator tiers (1M context).
  if (
    /(?:^|[/\s._-])gemini(?:$|[\s._-])/.test(raw) ||
    /(?:^|[/\s._-])(?:neon|carbon|helium|hydrogen|argon|orchestrator)(?:$|[\s._(-])/.test(bare)
  ) {
    return 1_000_000;
  }

  // Claude family: explicit 1M or Opus/Sonnet 4.6 / 5.x → 1M; other Opus/Sonnet/Haiku → 200k.
  if (/(?:^|[/\s._-])claude(?:$|[\s._-])/.test(raw)) {
    if (/(?:\[1m\]|[\s._-]1m(?:$|[\s._-]))/.test(raw)) {
      return 1_000_000;
    }
    if (
      /claude[\s._-]*(?:(?:opus|sonnet)[\s._-]*(?:4[._-]6|5(?:$|[\s._-]))|(?:4[._-]6|5(?:$|[\s._-]))[\s._-]*(?:opus|sonnet))/.test(
        bare,
      )
    ) {
      return 1_000_000;
    }
    return 200_000;
  }

  // OpenAI GPT / Codex / o-series families.
  if (/gpt[._-]4[._-]1(?:$|[\s._-])/.test(bare)) {
    return 1_000_000;
  }
  if (/gpt[._-][56](?:$|[\s._-])/.test(bare)) {
    return 400_000;
  }
  if (/gpt[._-]4(?:o|[\s._-]turbo)/.test(bare)) {
    return 128_000;
  }
  if (/(?:^|[\s._-])codex(?:$|[\s._-])/.test(bare) || /^o[134](?:$|[\s._-])/.test(bare)) {
    return 200_000;
  }

  // Common open-weight model families.
  if (/qwen3[._-]coder/.test(bare)) return 262_144;
  if (/qwen(?:3|2[._-]5)(?:$|[\s._-])/.test(bare)) return 128_000;
  if (/deepseek(?:$|[\s._-])/.test(bare)) return 128_000;
  if (/kimi[._-]k2/.test(bare)) return 256_000;
  if (/glm[._-][45](?:$|[\s._-])/.test(bare)) return 128_000;

  return undefined;
}

function findMatchingModel(
  models: readonly ModelInfo[] | undefined,
  model: string | undefined,
): ModelInfo | undefined {
  if (!models || models.length === 0) return undefined;
  const trimmed = model?.trim();
  if (!trimmed) {
    return models.find((m) => m.isDefault);
  }
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return exact;
  const suffixMatches = models.filter(
    (m) => m.id.endsWith(`/${trimmed}`) || trimmed.endsWith(`/${m.id}`),
  );
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

/**
 * Resolves the active model's context window size in tokens.
 * Priority: live provider `context_window` max → `ModelInfo.contextWindow` → known-family fallback.
 * Never returns `0` or non-positive values; returns `undefined` when genuinely unknown.
 */
export function resolveContextWindow(params: {
  readonly model?: string | undefined;
  readonly models?: readonly ModelInfo[] | undefined;
  readonly reportedMaxTokens?: number | undefined;
}): number | undefined {
  if (
    typeof params.reportedMaxTokens === "number" &&
    Number.isFinite(params.reportedMaxTokens) &&
    params.reportedMaxTokens > 0
  ) {
    return Math.round(params.reportedMaxTokens);
  }

  const matched = findMatchingModel(params.models, params.model);
  if (
    typeof matched?.contextWindow === "number" &&
    Number.isFinite(matched.contextWindow) &&
    matched.contextWindow > 0
  ) {
    return Math.round(matched.contextWindow);
  }

  return (
    inferModelContextWindow(params.model) ??
    inferModelContextWindow(matched?.id) ??
    inferModelContextWindow(matched?.label)
  );
}
