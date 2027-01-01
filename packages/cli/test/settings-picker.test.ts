import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionListDetailViewPayload,
  ModelInfo,
  ProviderCapabilities,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";
import { createHttpPitchforkClient, loadDaemonConfig, startPitchforkDaemon } from "../src/index.js";

class CatalogMockProvider extends MockProviderAdapter {
  readonly #models: readonly ModelInfo[] | (() => Promise<readonly ModelInfo[]>);
  readonly #reasoningLevels: readonly string[];

  constructor(
    id: string,
    models: readonly ModelInfo[] | (() => Promise<readonly ModelInfo[]>),
    reasoningLevels: readonly string[],
  ) {
    super(id);
    this.#models = models;
    this.#reasoningLevels = reasoningLevels;
  }

  override capabilities(): ProviderCapabilities {
    return {
      ...super.capabilities(),
      reasoningLevels: this.#reasoningLevels,
    };
  }

  override async listModels(): Promise<readonly ModelInfo[]> {
    return typeof this.#models === "function" ? this.#models() : this.#models;
  }
}

function findSettingItem(view: ExtensionListDetailViewPayload, id: string) {
  const item = view.items.find((i) => i.id === id);
  if (!item) throw new Error(`Missing setting item ${id}`);
  return item;
}

describe("Settings extension provider-aware model and reasoning picker", () => {
  it("populates model and reasoning choices for the active defaultProvider and updates cleanly through daemon actions", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-settings-picker-"));
    const providers = new ProviderRegistry();
    providers.register(
      new CatalogMockProvider(
        "codex",
        [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            isDefault: true,
            reasoningLevels: ["low", "medium", "high", "xhigh"],
          },
          { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", reasoningLevels: ["low", "high"] },
        ],
        ["low", "medium", "high", "xhigh"],
      ),
    );
    providers.register(
      new CatalogMockProvider(
        "antigravity",
        [
          {
            id: "gemini-4-neon-high",
            label: "Gemini Neon High",
            isDefault: true,
            reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
          },
          {
            id: "gemini-4-neon-low",
            label: "Gemini Neon Low",
            reasoningLevels: ["low", "medium"],
          },
        ],
        ["none", "low", "medium", "high", "xhigh", "max"],
      ),
    );
    providers.register(
      new CatalogMockProvider("opencode", async () => {
        throw new Error("opencode binary missing");
      }, ["low", "medium", "high"]),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "test-token",
        defaultProvider: "codex",
      }),
      providers,
    });
    const client = createHttpPitchforkClient({
      baseUrl: daemon.baseUrl,
      apiToken: "test-token",
    });

    try {
      // 1. Initial view uses codex's models & reasoning levels.
      const codexView = await client.getExtensionView!("settings", "main");
      expect(codexView.kind).toBe("list_detail");
      if (codexView.kind !== "list_detail") return;

      const codexModelField = findSettingItem(codexView, "defaultModel").actions?.[0]?.fields?.[0];
      expect(codexModelField?.kind).toBe("select");
      expect(codexModelField?.allowCustom).toBe(true);
      expect(codexModelField?.choices?.map((c) => c.value)).toEqual([
        "",
        "gpt-5.4",
        "gpt-5.3-codex",
      ]);
      expect(codexModelField?.choices?.[0]?.label).toBe("provider default");

      const codexReasoningField = findSettingItem(codexView, "defaultReasoningLevel").actions?.[0]
        ?.fields?.[0];
      expect(codexReasoningField?.kind).toBe("select");
      expect(codexReasoningField?.choices?.map((c) => c.value)).toEqual([
        "",
        "low",
        "medium",
        "high",
        "xhigh",
      ]);

      // 2. Switch defaultProvider to antigravity -> model & reasoning choices switch to antigravity.
      const setProvRes = await client.invokeExtensionAction!("settings", "set", {
        key: "defaultProvider",
        value: "antigravity",
      });
      expect(setProvRes.ok).toBe(true);

      const agyView = await client.getExtensionView!("settings", "main");
      expect(agyView.kind).toBe("list_detail");
      if (agyView.kind !== "list_detail") return;

      const agyModelField = findSettingItem(agyView, "defaultModel").actions?.[0]?.fields?.[0];
      expect(agyModelField?.kind).toBe("select");
      expect(agyModelField?.allowCustom).toBe(true);
      expect(agyModelField?.choices?.map((c) => c.value)).toEqual([
        "",
        "gemini-4-neon-high",
        "gemini-4-neon-low",
      ]);

      // 3. Apply model updates directly via the settings extension action contract.
      const setModelRes = await client.invokeExtensionAction!("settings", "set", {
        key: "defaultModel",
        value: "gemini-4-neon-low",
      });
      expect(setModelRes.ok).toBe(true);
      expect((await client.getSettings()).defaultModel).toBe("gemini-4-neon-low");
      expect(daemon.runtime.config.defaultModel).toBe("gemini-4-neon-low");

      // Re-open defaultModel view -> reasoning levels for selected model now narrow to low/medium.
      const afterModelView = await client.getExtensionView!("settings", "main");
      expect(afterModelView.kind).toBe("list_detail");
      if (afterModelView.kind === "list_detail") {
        const reasoningField = findSettingItem(afterModelView, "defaultReasoningLevel").actions?.[0]
          ?.fields?.[0];
        expect(reasoningField?.choices?.map((c) => c.value)).toEqual(["", "low", "medium"]);
      }

      // Select provider default -> clears defaultModel to "" / undefined!
      await client.invokeExtensionAction!("settings", "set", {
        key: "defaultModel",
        value: "",
      });
      expect((await client.getSettings()).defaultModel).toBeUndefined();
      expect(daemon.runtime.config.defaultModel).toBeUndefined();

      // Enter custom unlisted model -> persists cleanly and shows up on reopen.
      await client.invokeExtensionAction!("settings", "set", {
        key: "defaultModel",
        value: "gemini-5-preview-custom",
      });
      expect((await client.getSettings()).defaultModel).toBe("gemini-5-preview-custom");
      const customView = await client.getExtensionView!("settings", "main");
      if (customView.kind === "list_detail") {
        const choices = findSettingItem(customView, "defaultModel").actions?.[0]?.fields?.[0]
          ?.choices;
        expect(choices?.some((c) => c.value === "gemini-5-preview-custom")).toBe(true);
      }

      // 4. Switching to a provider whose listModels() fails still renders cleanly with fallback.
      await client.invokeExtensionAction!("settings", "set", {
        key: "defaultProvider",
        value: "opencode",
      });
      await client.invokeExtensionAction!("settings", "set", {
        key: "defaultModel",
        value: "",
      });
      const opencodeView = await client.getExtensionView!("settings", "main");
      expect(opencodeView.kind).toBe("list_detail");
      if (opencodeView.kind === "list_detail") {
        const opencodeField = findSettingItem(opencodeView, "defaultModel").actions?.[0]
          ?.fields?.[0];
        expect(opencodeField?.kind).toBe("select");
        expect(opencodeField?.allowCustom).toBe(true);
        expect(opencodeField?.choices?.map((c) => c.value)).toEqual([""]);
      }
    } finally {
      await client.close();
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
