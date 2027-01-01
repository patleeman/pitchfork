import { describe, expect, it } from "vitest";
import {
  filterProviderModels,
  formatContextWindowBadge,
  formatModelDisplayName,
  formatReasoningEffortLabel,
  visibleProvidersForPicker,
} from "../src/components/ModelReasoningPicker";
import type { ModelInfo, ProviderStatus } from "../src/lib/types";

describe("visibleProvidersForPicker", () => {
  const providers: ProviderStatus[] = [
    {
      id: "antigravity",
      enabled: true,
      capabilities: { reasoningLevels: ["low", "medium", "high"] },
      health: { status: "ok" },
    },
    {
      id: "pi",
      enabled: false,
      capabilities: { reasoningLevels: ["low", "medium", "high"] },
      health: { status: "ok" },
    },
    {
      id: "codex",
      capabilities: { reasoningLevels: ["medium", "high"] },
      health: { status: "needs_auth", authenticated: false },
    },
  ];

  it("keeps enabled and unset-enabled providers while hiding disabled ones", () => {
    expect(visibleProvidersForPicker(providers).map((p) => p.id)).toEqual(["antigravity", "codex"]);
  });

  it("returns an empty array when every provider is disabled", () => {
    expect(visibleProvidersForPicker(providers.filter((p) => p.enabled === false))).toEqual([]);
  });
});

describe("formatModelDisplayName", () => {
  it("strips redundant provider prefixes when route matches providerId", () => {
    expect(
      formatModelDisplayName({ id: "opencode/gpt-5-nano", label: "GPT-5 Nano" }, "opencode"),
    ).toEqual({ label: "GPT-5 Nano" });
  });

  it("preserves meaningful sub-route tags such as llmgw and google-ai-ultra", () => {
    expect(
      formatModelDisplayName({ id: "llmgw/qwen4-35b-a3b", label: "llmgw/Qwen 4 35B-A3B" }, "pi"),
    ).toEqual({ label: "Qwen 4 35B-A3B", route: "llmgw" });

    expect(
      formatModelDisplayName(
        { id: "google-ai-ultra/gemini-3-neon-high", label: "Gemini Neon High" },
        "antigravity",
      ),
    ).toEqual({ label: "Gemini Neon High", route: "google-ai-ultra" });
  });

  it("strips redundant brand prefixes while leaving meaningful names intact", () => {
    expect(
      formatModelDisplayName({ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }, "claude"),
    ).toEqual({ label: "Sonnet 4.5" });

    expect(
      formatModelDisplayName({ id: "gpt-5.4-high", label: "OpenAI GPT-5.4 High" }, "codex"),
    ).toEqual({ label: "GPT-5.4 High" });
  });

  it("falls back to formatted bare ID when label is empty", () => {
    const out = formatModelDisplayName({ id: "llmgw/qwen4-35b-a3b", label: "" }, "pi");
    expect(out.route).toBe("llmgw");
    expect(out.label).toContain("Qwen 4");
  });
});

describe("filterProviderModels", () => {
  const models: ModelInfo[] = [
    { id: "legacy-opus-4-5", label: "Legacy Opus 4.5", contextWindow: 200_000 },
    { id: "llmgw/qwen4-35b-a3b", label: "Qwen 4 35B-A3B", contextWindow: 131_072 },
    {
      id: "google-ai-ultra/gemini-3-neon-high",
      label: "Gemini Neon High",
      contextWindow: 1_000_000,
    },
    { id: "opus-fast", label: "Opus Fast", contextWindow: 200_000 },
  ];

  it("returns all models when query is empty or whitespace", () => {
    expect(filterProviderModels(models, "   ", "antigravity")).toHaveLength(4);
  });

  it("matches by label, raw ID, and route qualifier across whitespace tokens", () => {
    expect(filterProviderModels(models, "llmgw qwen", "pi").map((m) => m.id)).toEqual([
      "llmgw/qwen4-35b-a3b",
    ]);
    expect(filterProviderModels(models, "ultra neon", "antigravity").map((m) => m.id)).toEqual([
      "google-ai-ultra/gemini-3-neon-high",
    ]);
  });

  it("ranks prefix/exact label matches above substring matches", () => {
    expect(filterProviderModels(models, "opus", "claude").map((m) => m.id)).toEqual([
      "opus-fast",
      "legacy-opus-4-5",
    ]);
  });

  it("returns empty when no models match", () => {
    expect(filterProviderModels(models, "nonexistent-model", "claude")).toEqual([]);
  });
});

describe("reasoning & context formatters", () => {
  it("formats effort keys cleanly", () => {
    expect(formatReasoningEffortLabel("off")).toBe("Off");
    expect(formatReasoningEffortLabel("none")).toBe("Off");
    expect(formatReasoningEffortLabel("low")).toBe("Low");
    expect(formatReasoningEffortLabel("medium")).toBe("Medium");
    expect(formatReasoningEffortLabel("high")).toBe("High");
    expect(formatReasoningEffortLabel("xhigh")).toBe("XHigh");
    expect(formatReasoningEffortLabel("max")).toBe("Max");
    expect(formatReasoningEffortLabel("custom")).toBe("Custom");
    expect(formatReasoningEffortLabel(undefined)).toBe("");
  });

  it("formats context window badges in uppercase compact form", () => {
    expect(formatContextWindowBadge(1_000_000)).toBe("1M");
    expect(formatContextWindowBadge(200_000)).toBe("200K");
    expect(formatContextWindowBadge(400_000)).toBe("400K");
    expect(formatContextWindowBadge(0)).toBeNull();
    expect(formatContextWindowBadge(undefined)).toBeNull();
  });
});
