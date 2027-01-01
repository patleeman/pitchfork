import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inferModelContextWindow, resolveContextWindow } from "@pitchfork/core";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  PitchforkRuntime,
  ProviderRegistry,
  type RuntimeEvent,
  resolveRuntimeConfig,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ctx-window-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveContextWindow & inferModelContextWindow", () => {
  it("resolves active Antigravity, Gemini, Claude, Codex/GPT, and Qwen4 models accurately", () => {
    expect(inferModelContextWindow("gemini-4-neon-high")).toBe(1_000_000);
    expect(inferModelContextWindow("Gemini Helium (High)")).toBe(1_000_000);
    expect(inferModelContextWindow("carbon-high")).toBe(1_000_000);
    expect(inferModelContextWindow("hydrogen-medium")).toBe(1_000_000);
    expect(inferModelContextWindow("Orchestrator (Neon)")).toBe(1_000_000);
    expect(inferModelContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(inferModelContextWindow("gemini-3-flash")).toBe(1_000_000);
    expect(inferModelContextWindow("claude-opus-5-5-high")).toBe(1_000_000);
    expect(inferModelContextWindow("claude-sonnet-4-6")).toBe(1_000_000);
    expect(inferModelContextWindow("claude-sonnet-4-5")).toBe(200_000);
    expect(inferModelContextWindow("claude-haiku-4-5")).toBe(200_000);
    expect(inferModelContextWindow("gpt-5.4")).toBe(400_000);
    expect(inferModelContextWindow("gpt-5.1-codex")).toBe(400_000);
    expect(inferModelContextWindow("o3-mini")).toBe(200_000);
    expect(inferModelContextWindow("gpt-4.1")).toBe(1_000_000);
    expect(inferModelContextWindow("gpt-4o")).toBe(128_000);
    expect(inferModelContextWindow("llmgw/worker")).toBe(311_000);
    expect(inferModelContextWindow("qwen4-35b-a3b")).toBe(311_000);
  });

  it("ignores zero, negative, and NaN reportedMaxTokens and returns undefined for unknown models", () => {
    expect(
      resolveContextWindow({
        model: "gemini-4-neon-high",
        reportedMaxTokens: 0,
      }),
    ).toBe(1_000_000);
    expect(
      resolveContextWindow({
        model: "gemini-4-neon-high",
        reportedMaxTokens: Number.NaN,
      }),
    ).toBe(1_000_000);
    expect(
      resolveContextWindow({
        model: "custom/unknown-model",
        reportedMaxTokens: 0,
      }),
    ).toBeUndefined();
    expect(
      resolveContextWindow({
        model: "custom/unknown-model",
        reportedMaxTokens: -50,
      }),
    ).toBeUndefined();
    expect(
      resolveContextWindow({
        model: "custom/acme-model",
        models: [{ id: "custom/acme-model", label: "Acme", contextWindow: 512_000 }],
        reportedMaxTokens: 0,
      }),
    ).toBe(512_000);
  });
});

describe("PitchforkRuntime context_window zero-guard and fallback resolution", () => {
  it("resolves fallback maxTokens for known models instead of emitting 0 and omits maxTokens on reset", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const adapter = new MockProviderAdapter("antigravity", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "context_window", usedTokens: 400_000, maxTokens: 0 };
      yield {
        kind: "usage",
        total: { inputTokens: 400_000, outputTokens: 1_200 },
        last: { inputTokens: 400_000, outputTokens: 1_200, contextTokens: 400_000 },
      };
      yield { kind: "turn_completed", status: "completed", finalText: "done" };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "antigravity",
        defaultModel: "gemini-4-neon-high",
        autoWakeSupervisors: false,
      }),
    });

    const ctxEvents: Array<Extract<RuntimeEvent, { type: "context_window" }>> = [];
    runtime.onEvent((ev) => {
      if (ev.type === "context_window") ctxEvents.push(ev);
    });

    try {
      await runtime.sendMainMessage("Hello");
      await waitFor(() => ctxEvents.length >= 2);

      expect(ctxEvents.some((ev) => ev.maxTokens === 0)).toBe(false);
      expect(ctxEvents[0]).toMatchObject({
        ownerId: "main",
        usedTokens: 400_000,
        maxTokens: 1_000_000,
      });
      expect(runtime.listContextUsage()[0]).toMatchObject({
        ownerId: "main",
        contextTokens: 400_000,
        maxTokens: 1_000_000,
      });
      expect(runtime.listUsage()["main"]).toMatchObject({
        contextTokens: 400_000,
        maxTokens: 1_000_000,
      });

      const beforeReset = ctxEvents.length;
      await runtime.resetSegment("main");
      await waitFor(() => ctxEvents.length > beforeReset);
      const resetEvent = ctxEvents.at(-1);
      expect(resetEvent?.usedTokens).toBe(0);
      expect(resetEvent?.maxTokens).toBeUndefined();
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("omits maxTokens (never emits 0) for unknown custom models and backfills known models on restart", async () => {
    const dir = makeTempDir();
    const dataDir = path.join(dir, "data");
    const store1 = openDataStore(dataDir);
    const wiki1 = new GitWikiStore(path.join(dataDir, "wiki"));

    const customAdapter = new MockProviderAdapter("custom", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "context_window", usedTokens: 120_000, maxTokens: 0 };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    });
    const providers1 = new ProviderRegistry();
    providers1.register(customAdapter);

    const rt1 = new PitchforkRuntime({
      store: store1,
      wiki: wiki1,
      providers: providers1,
      config: resolveRuntimeConfig({
        defaultProvider: "custom",
        defaultModel: "custom/mystery-llm",
        autoWakeSupervisors: false,
      }),
    });

    const ctxEvents: Array<Extract<RuntimeEvent, { type: "context_window" }>> = [];
    rt1.onEvent((ev) => {
      if (ev.type === "context_window") ctxEvents.push(ev);
    });

    try {
      await rt1.sendMainMessage("hi");
      await waitFor(() => ctxEvents.length >= 1);
      const firstEvent = ctxEvents[0];
      expect(firstEvent?.usedTokens).toBe(120_000);
      expect(firstEvent?.maxTokens).toBeUndefined();
      expect(firstEvent && "maxTokens" in firstEvent).toBe(false);
    } finally {
      await rt1.shutdown();
      store1.close();
    }

    // Simulate a legacy persisted usage-state.json missing maxTokens on a known Antigravity model.
    const dataDir2 = path.join(dir, "data2");
    const store2 = openDataStore(dataDir2);
    const wiki2 = new GitWikiStore(path.join(dataDir2, "wiki"));
    const seg = store2.ledger.createSegment({
      id: "seg_legacy_agy" as never,
      ownerId: "main",
      provider: "antigravity",
      host: "local",
      model: "gemini-4-neon-high",
    });
    const usageFile = path.join(dataDir2, "runtime", "usage-state.json");
    fs.mkdirSync(path.dirname(usageFile), { recursive: true });
    fs.writeFileSync(
      usageFile,
      JSON.stringify({
        owners: {
          main: {
            segmentId: seg.id,
            contextTokens: 400_000,
            inputTokens: 400_000,
            outputTokens: 500,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    );

    const providers2 = new ProviderRegistry();
    providers2.register(new MockProviderAdapter("antigravity", async function* () {}));
    const rt2 = new PitchforkRuntime({
      store: store2,
      wiki: wiki2,
      providers: providers2,
      config: resolveRuntimeConfig({
        defaultProvider: "antigravity",
        defaultModel: "gemini-4-neon-high",
        autoWakeSupervisors: false,
      }),
    });

    try {
      expect(rt2.listContextUsage()).toContainEqual({
        ownerId: "main",
        segmentId: seg.id,
        contextTokens: 400_000,
        maxTokens: 1_000_000,
      });
      expect(rt2.listUsage()["main"]).toMatchObject({
        contextTokens: 400_000,
        maxTokens: 1_000_000,
      });
    } finally {
      await rt2.shutdown();
      store2.close();
    }
  });
});
