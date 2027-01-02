import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderAdapter } from "@pitchfork/core";
import { defineProvider } from "@pitchfork/sdk";
import { createFakeExtensionApi } from "@pitchfork/sdk/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  parsePitchforkManifest,
  prepareManifestExtensionDir,
  setRegistryEnabled,
} from "../src/index.js";

function makeAdapter(id: string): ProviderAdapter {
  return {
    id: () => id,
    capabilities: () => ({
      supportsToolFreeReflection: false,
      steerMode: "queue",
      supportsResume: false,
      supportsUsage: false,
      permissionModes: ["ask"],
      reasoningLevels: [],
    }),
    health: async () => ({ status: "ready", version: "1.0.0" }),
    listModels: async () => [],
    startSegment: async () => {
      throw new Error("unused");
    },
    resumeSegment: async () => {
      throw new Error("unused");
    },
    sendTurn: async function* () {},
    steerTurn: async function* () {},
    resolveInteraction: async () => {},
    stopSegment: async () => {},
  };
}

const dirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-provider-ext-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("providers-as-extensions (SDK + ExtensionHost)", () => {
  it("validates adapters via defineProvider and tracks ownership in fake SDK api", () => {
    expect(() => defineProvider({} as ProviderAdapter)).toThrow(/Invalid ProviderAdapter/);
    expect(() => defineProvider(makeAdapter("BAD ID!"))).toThrow(/Invalid ProviderAdapter id/);

    const valid = defineProvider(makeAdapter("custom-acp"));
    const fake = createFakeExtensionApi("my-ext");
    fake.api.registerProvider(valid);
    expect(fake.registrations).toContainEqual({ kind: "provider", id: "custom-acp" });

    expect(() => fake.api.unregisterProvider("other-ext-provider")).toThrow(/not owned/);
    fake.api.unregisterProvider("custom-acp");
  });

  it("enforces providers:register capability, ownership, and cleanup on unload", async () => {
    const dataDir = makeTmpDir();
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: { defaultProvider: "alpha" },
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });

    try {
      // Untrusted extension without providers:register fails closed.
      await expect(
        host.register(
          {
            id: "no-cap",
            name: "No Cap",
            version: "1.0.0",
            description: "Should fail without capability",
            setup(api) {
              api.registerProvider(makeAdapter("blocked"));
            },
          },
          { source: "user", trusted: false, capabilities: [] },
        ),
      ).rejects.toThrow(/providers/);
      expect(providers.has("blocked")).toBe(false);

      // Extension A registers alpha; Extension B registers beta and cannot unregister alpha.
      await host.register(
        {
          id: "ext-a",
          name: "Ext A",
          version: "1.0.0",
          description: "Provides alpha",
          setup(api) {
            api.registerProvider(makeAdapter("alpha"));
          },
        },
        { source: "user", trusted: false, capabilities: ["providers:register"] },
      );
      expect(providers.has("alpha")).toBe(true);
      expect(host.listContributions("ext-a")[0]?.providers).toEqual(["alpha"]);

      let bApiRef: { unregisterProvider(id: string): void } | undefined;
      await host.register(
        {
          id: "ext-b",
          name: "Ext B",
          version: "1.0.0",
          description: "Provides beta",
          setup(api) {
            bApiRef = api;
            api.registerProvider(makeAdapter("beta"));
          },
        },
        { source: "user", trusted: false, capabilities: ["providers:register"] },
      );
      expect(() => bApiRef?.unregisterProvider("alpha")).toThrow(/not owned/);

      // Unloading ext-a cleans up alpha immediately without touching beta.
      await host.unload("ext-a");
      expect(providers.has("alpha")).toBe(false);
      expect(providers.has("beta")).toBe(true);

      // Direct registerProvider enforces the same full adapter contract as defineProvider.
      await expect(
        host.register(
          {
            id: "incomplete-prov",
            name: "Incomplete",
            version: "1.0.0",
            description: "Missing adapter methods",
            setup(api) {
              api.registerProvider({ id: () => "broken" } as unknown as ProviderAdapter);
            },
          },
          { source: "user", trusted: false, capabilities: ["providers:register"] },
        ),
      ).rejects.toThrow(/missing required method/);
    } finally {
      await host.stopAll();
      store.ledger.close();
    }
  });

  it("rejects manifest provider contribution conflicts across extensions", async () => {
    const dataDir = makeTmpDir();
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: { defaultProvider: "shared-prov" },
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });

    try {
      await host.register(
        {
          id: "owner-ext",
          name: "Owner",
          version: "1.0.0",
          description: "Owns shared-prov",
          setup(api) {
            api.registerProvider(makeAdapter("shared-prov"));
          },
        },
        { source: "user", trusted: false, capabilities: ["providers:register"] },
      );

      const extDir = path.join(dataDir, "extensions", "conflict-ext");
      fs.mkdirSync(extDir, { recursive: true });
      const manifest = {
        id: "conflict-ext",
        name: "Conflict",
        version: "1.0.0",
        description: "Tries to claim shared-prov",
        entry: "index.mjs",
        capabilities: ["providers:register"],
        contributes: { providers: ["shared-prov"] },
      };
      fs.writeFileSync(path.join(extDir, "pitchfork.json"), JSON.stringify(manifest), "utf8");
      fs.writeFileSync(
        path.join(extDir, "index.mjs"),
        `export default { id: "conflict-ext", name: "Conflict", version: "1.0.0", description: "x", setup() {} };`,
        "utf8",
      );
      expect(parsePitchforkManifest(manifest).contributes?.providers).toEqual(["shared-prov"]);
      setRegistryEnabled(dataDir, {
        id: "conflict-ext",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: ["providers:register"],
      });

      await expect(
        prepareManifestExtensionDir(host, extDir, [], { autoApprove: true }),
      ).rejects.toThrow(/conflicts with extension 'owner-ext'/);
    } finally {
      await host.stopAll();
      store.ledger.close();
    }
  });
});
