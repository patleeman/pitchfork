// Resolves the active model's context window size cleanly
// and formats live context occupancy vs. cumulative provider usage honestly.

import { compactTokens } from "./format";
import type { ModelInfo } from "./types";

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

  // Gemini 1.5 / 2 / 2.5 / 3 / 4 and named Gemini tiers (1M context).
  if (
    /(?:^|[/\s._-])gemini(?:$|[\s._-])/.test(raw) ||
    /(?:^|[/\s._-])(?:neon|carbon|helium|hydrogen|argon|orchestrator)(?:$|[\s._(-])/.test(bare)
  ) {
    return 1_000_000;
  }

  // Claude family: explicit 1M or Opus/Sonnet 4.6 / 5.x -> 1M; others -> 200k.
  if (/(?:^|[/\s._-])claude(?:$|[\s._-])/.test(raw)) {
    if (/(?:\[1m\]|[\s._-]1m(?:$|[\s._-]))/.test(raw)) return 1_000_000;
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
  if (/gpt[._-]4[._-]1(?:$|[\s._-])/.test(bare)) return 1_000_000;
  if (/gpt[._-][56](?:$|[\s._-])/.test(bare)) return 400_000;
  if (/gpt[._-]4(?:o|[\s._-]turbo)/.test(bare)) return 128_000;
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
  if (!trimmed) return models.find((m) => m.isDefault);
  const exact = models.find((m) => m.id === trimmed);
  if (exact) return exact;
  const suffixMatches = models.filter(
    (m) => m.id.endsWith(`/${trimmed}`) || trimmed.endsWith(`/${m.id}`),
  );
  return suffixMatches.length === 1 ? suffixMatches[0] : undefined;
}

export function resolveContextWindow(params: {
  model?: string;
  models?: readonly ModelInfo[];
  reportedMaxTokens?: number;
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

export interface ContextDisplay {
  mode: "window" | "cumulative";
  ratio: number;
  pct: number | null;
  label: string;
  tooltip: string;
  tone: "ok" | "warn" | "high" | "neutral";
}

export function describeContextUsage(used: number, max: number | undefined): ContextDisplay {
  const safeUsed = Number.isFinite(used) && used > 0 ? Math.round(used) : 0;
  const safeMax =
    typeof max === "number" && Number.isFinite(max) && max > 0 ? Math.round(max) : undefined;

  // Some providers (e.g., Antigravity multi-step tool turns) report cumulative session tokens
  // rather than single-request window occupancy, which can exceed the model context window.
  if (!safeMax) {
    return {
      mode: "cumulative",
      ratio: safeUsed > 0 ? 0.35 : 0,
      pct: null,
      label: `${compactTokens(safeUsed)} tok`,
      tooltip:
        safeUsed > 0
          ? `Context usage: ${safeUsed.toLocaleString()} tokens`
          : "Context usage pending first turn",
      tone: "neutral",
    };
  }

  if (safeUsed > safeMax) {
    return {
      mode: "cumulative",
      ratio: 0.35,
      pct: null,
      label: `${compactTokens(safeUsed)} tok`,
      tooltip: `Session tokens: ${safeUsed.toLocaleString()} (provider reports cumulative usage · model window ${compactTokens(safeMax)})`,
      tone: "neutral",
    };
  }

  const ratio = Math.min(1, Math.max(0, safeUsed / safeMax));
  const pct = Math.round(ratio * 100);
  const tone = ratio >= 0.9 ? "high" : ratio >= 0.75 ? "warn" : "ok";
  return {
    mode: "window",
    ratio,
    pct,
    label: `${compactTokens(safeUsed)} / ${compactTokens(safeMax)}`,
    tooltip: `Context window: ${safeUsed.toLocaleString()} / ${safeMax.toLocaleString()} tokens (${pct}%)`,
    tone,
  };
}
