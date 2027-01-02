import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type * as Core from "@pitchfork/core";
import {
  assertValidProviderAdapter as coreAssertValidProviderAdapter,
  PROVIDER_ID_RE as CORE_PROVIDER_ID_RE,
  type DecisionModelProvider,
  type ProviderAdapter,
} from "@pitchfork/core";
import {
  computeExtensionDigest,
  ExtensionHost,
  type HookName as RuntimeHookName,
  loadExternalExtensions,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  parsePitchforkManifest,
  readRegistry,
  resolveRuntimeConfig,
  resolveWithinExtensionDir,
  setRegistryEnabled,
  validateManifestPaths,
  writeExtensionRegistry,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import type * as Sdk from "@pitchfork/sdk";
import {
  assertValidProviderAdapter as sdkAssertValidProviderAdapter,
  defineCommand,
  defineExtension,
  PROVIDER_ID_RE as SDK_PROVIDER_ID_RE,
} from "@pitchfork/sdk";
import { createFakeExtensionApi } from "@pitchfork/sdk/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-ext-sdk-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeHost(dataDir: string) {
  const store = openDataStore(dataDir);
  const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("fake"));
  const runtime = new PitchforkRuntime({
    store,
    wiki,
    providers,
    config: resolveRuntimeConfig({
      defaultProvider: "fake",
      worktreeRoot: path.join(dataDir, "worktrees"),
    }),
  });
  const mcp = new PitchforkMcpServer(runtime);
  return { runtime, mcp, providers, host: new ExtensionHost({ runtime, mcp, dataDir }) };
}

function makeDecisionProvider(id = "demo-decision"): DecisionModelProvider {
  return {
    id,
    displayName: "Demo",
    description: "d",
    capabilities: {
      nativeSystemOne: false,
      supportsBatchQuestions: true,
      supportsJsonSchema: false,
      supportsLocal: true,
    },
    decide: async () => ({ providerId: id, model: "m", answers: {}, latencyMs: 1 }),
    health: async () => ({ ok: true, latencyMs: 1 }),
  };
}

function makeProviderAdapter(id = "ext-provider"): ProviderAdapter {
  return new MockProviderAdapter(id);
}

const baseManifest = {
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  description: "Demo ext",
  entry: "index.js",
  capabilities: ["tools:mcp", "attention:write", "ui:web-panel", "decision:register"],
};

function writeExt(
  dir: string,
  id: string,
  body: string,
  manifest: Record<string, unknown> = baseManifest,
) {
  const extDir = path.join(dir, "extensions", id);
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, "pitchfork.json"), JSON.stringify({ ...manifest, id }));
  fs.writeFileSync(path.join(extDir, "index.js"), body);
  return extDir;
}

describe("pitchfork.json manifest validation (Finding 7)", () => {
  it("accepts a valid manifest", () => {
    expect(parsePitchforkManifest(JSON.stringify(baseManifest)).id).toBe("demo");
    expect(
      parsePitchforkManifest({ ...baseManifest, version: "1.2.3-beta.1+build.42" }).version,
    ).toBe("1.2.3-beta.1+build.42");
  });

  it("rejects bad ids, missing fields, unknown capabilities, and malformed semver", () => {
    expect(() => parsePitchforkManifest({ ...baseManifest, id: "Bad_ID!" })).toThrow(/invalid id/);
    expect(() => parsePitchforkManifest({ id: "x" })).toThrow(/missing/);
    expect(() => parsePitchforkManifest({ ...baseManifest, capabilities: ["nope:cap"] })).toThrow(
      /unknown capability/,
    );
    expect(() => parsePitchforkManifest({ ...baseManifest, version: "1.0" })).toThrow(/semver/);
    expect(() => parsePitchforkManifest({ ...baseManifest, version: "01.0.0" })).toThrow(/semver/);
    expect(() => parsePitchforkManifest({ ...baseManifest, version: "1.0.0-" })).toThrow(/semver/);
    expect(() => parsePitchforkManifest({ ...baseManifest, version: "1.0.0..1" })).toThrow(
      /semver/,
    );
    expect(() => parsePitchforkManifest({ ...baseManifest, minPitchforkVersion: "1.2" })).toThrow(
      /minPitchforkVersion/,
    );
  });

  it("rejects nested prototype-pollution keys in string JSON and objects", () => {
    expect(() =>
      parsePitchforkManifest(
        `{"id":"demo","name":"D","version":"1.0.0","description":"d","configSchema":{"nested":{"__proto__":{"polluted":true}}}}`,
      ),
    ).toThrow(/forbidden key '__proto__'/);
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        configSchema: { a: { constructor: {} } },
      }),
    ).toThrow(/forbidden key 'constructor'/);
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        contributes: {
          views: [{ id: "v", title: "T", description: "d", kind: "kv", prototype: {} }],
        },
      }),
    ).toThrow(/forbidden key 'prototype'/);
  });

  it("validates contribution descriptors strictly and rejects duplicate ids", () => {
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        contributes: {
          views: [
            { id: "dup", title: "One", description: "d", kind: "kv" },
            { id: "dup", title: "Two", description: "d", kind: "kv" },
          ],
        },
      }),
    ).toThrow(/duplicate id 'dup'/);
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        contributes: {
          views: [{ id: "v1", kind: "kv" }],
        },
      }),
    ).toThrow(/missing or invalid 'title'/);
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        contributes: {
          panels: [{ id: "p1", asset: "panel.html" }],
        },
      }),
    ).toThrow(/missing or invalid 'title'/);
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        contributes: {
          commands: [
            { name: "run", description: "one" },
            { name: "run", description: "two" },
          ],
        },
      }),
    ).toThrow(/duplicate id 'run'/);
    expect(() =>
      parsePitchforkManifest({
        ...baseManifest,
        contributes: {
          commands: [{ name: "bad name", description: "spaces" }],
        },
      }),
    ).toThrow(/invalid command name/);
  });

  it("rejects cross-extension duplicate contribution ids in manifest loader", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const sharedManifest = {
      ...baseManifest,
      contributes: {
        commands: [{ name: "shared-cmd", description: "Shared command" }],
      },
    };
    writeExt(
      dataDir,
      "exta",
      `export default { id:"exta", name:"A", version:"1.0.0", description:"a", setup(){} }`,
      sharedManifest,
    );
    writeExt(
      dataDir,
      "extb",
      `export default { id:"extb", name:"B", version:"1.0.0", description:"b", setup(){} }`,
      sharedManifest,
    );
    const res = await loadExternalExtensions(host, { dataDir, autoApprove: true });
    expect(res.loaded).toEqual(["exta"]);
    expect(res.errors.some((e) => e.entry === "extb" && /conflicts/.test(e.error))).toBe(true);
  });
});

describe("realpath symlink & panel path containment (Finding 1)", () => {
  it("rejects .. traversal, absolute paths, NUL/control bytes, dangling symlinks, and escaping symlinks", async () => {
    const root = makeTempDir();
    const extDir = path.join(root, "extensions", "demo");
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(extDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "evil.js");
    fs.writeFileSync(outsideFile, "export default {};");
    fs.writeFileSync(path.join(extDir, "ok.js"), "export default {};");
    fs.symlinkSync(outsideFile, path.join(extDir, "escape.js"));
    fs.symlinkSync(path.join(outsideDir, "missing.js"), path.join(extDir, "dangling.js"));

    expect(() => resolveWithinExtensionDir(extDir, "/abs.js")).toThrow(/absolute/);
    expect(() => resolveWithinExtensionDir(extDir, "../outside/evil.js")).toThrow(/escapes/);
    expect(() => resolveWithinExtensionDir(extDir, "sub/../ok.js")).toThrow(/escapes/);
    expect(() => resolveWithinExtensionDir(extDir, "ok.js\0.png")).toThrow(/control or NUL/);
    expect(() => resolveWithinExtensionDir(extDir, "escape.js")).toThrow(/symlink/);
    expect(() => resolveWithinExtensionDir(extDir, "dangling.js")).toThrow(/dangling/);
    expect(resolveWithinExtensionDir(extDir, "ok.js")).toBe(
      fs.realpathSync(path.join(extDir, "ok.js")),
    );

    const m = { ...baseManifest, entry: "escape.js" };
    expect(() => validateManifestPaths(parsePitchforkManifest(m), extDir)).toThrow(/symlink/);
  });

  it("blocks symlinked entry and panel asset escape before module import", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const outsideDir = path.join(dataDir, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const canary = path.join(dataDir, "symlink-canary.txt");
    const evilEntry = path.join(outsideDir, "evil.js");
    fs.writeFileSync(
      evilEntry,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canary)}, "ran"); export default { id:"sym", name:"S", version:"1.0.0", description:"s", setup(){} };`,
    );
    const evilPanel = path.join(outsideDir, "secret.html");
    fs.writeFileSync(evilPanel, "<h1>secret</h1>");

    const extDir = path.join(dataDir, "extensions", "sym");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "pitchfork.json"),
      JSON.stringify({ ...baseManifest, id: "sym" }),
    );
    fs.symlinkSync(evilEntry, path.join(extDir, "index.js"));
    setRegistryEnabled(dataDir, {
      id: "sym",
      version: "1.0.0",
      enabled: true,
      approved: true,
      approvedCapabilities: baseManifest.capabilities,
    });

    const res = await loadExternalExtensions(host, { dataDir });
    expect(res.loaded).toHaveLength(0);
    expect(res.errors.some((e) => e.entry === "sym" && /symlink/.test(e.error))).toBe(true);
    expect(fs.existsSync(canary)).toBe(false);

    // Dynamic registerPanel rejects both ../ traversal AND symlink escape!
    const dynDir = path.join(dataDir, "extensions", "dynpanel");
    fs.mkdirSync(dynDir, { recursive: true });
    fs.writeFileSync(path.join(dynDir, "good.html"), "<p>ok</p>");
    fs.symlinkSync(evilPanel, path.join(dynDir, "bad.html"));

    const dynExt = defineExtension({
      id: "dynpanel",
      name: "DynPanel",
      version: "1.0.0",
      description: "d",
      setup: (api) => {
        expect(() =>
          api.registerPanel({ id: "p1", title: "P1", asset: "../../outside/secret.html" }),
        ).toThrow(/escapes/);
        expect(() => api.registerPanel({ id: "p2", title: "P2", asset: "bad.html" })).toThrow(
          /symlink/,
        );
        expect(() =>
          api.registerPanel({ id: "p3", title: "P3", asset: "good.html" }),
        ).not.toThrow();
      },
    });
    await host.register(dynExt as never, {
      source: "user",
      trusted: false,
      extensionDir: dynDir,
      capabilities: ["ui:web-panel"],
    });
    expect(host.listContributions("dynpanel")[0]?.panels.map((p) => p.id)).toEqual(["p3"]);
  });
});

describe("pre-import approval, corrupt registry, and atomic writes (Finding 2)", () => {
  it("never executes top-level module code for unapproved, disabled, or capability-escalated extensions", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const canaryUnapproved = path.join(dataDir, "canary-unapproved.txt");
    const canaryDisabled = path.join(dataDir, "canary-disabled.txt");
    const canaryEscalated = path.join(dataDir, "canary-escalated.txt");
    const canaryPublicEsc = path.join(dataDir, "canary-public-esc.txt");

    writeExt(
      dataDir,
      "unapproved",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryUnapproved)}, "ran"); export default { id:"unapproved", name:"U", version:"1.0.0", description:"u", setup(){} };`,
    );
    writeExt(
      dataDir,
      "disabled",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryDisabled)}, "ran"); export default { id:"disabled", name:"D", version:"1.0.0", description:"d", setup(){} };`,
    );
    writeExt(
      dataDir,
      "escalated",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryEscalated)}, "ran"); export default { id:"escalated", name:"E", version:"1.0.0", description:"e", setup(){} };`,
      { ...baseManifest, capabilities: ["tools:mcp", "services:background"] },
    );
    writeExt(
      dataDir,
      "pubesc",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryPublicEsc)}, "ran"); export default { id:"pubesc", name:"P", version:"1.0.0", description:"p", setup(){} };`,
      { ...baseManifest, capabilities: ["routes:public"] },
    );

    writeExtensionRegistry(dataDir, [
      {
        id: "disabled",
        version: "1.0.0",
        enabled: false,
        approved: true,
        approvedCapabilities: [],
      },
      {
        id: "escalated",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: ["tools:mcp"],
      },
      {
        id: "pubesc",
        version: "1.0.0",
        enabled: true,
        approved: true,
        // `routes` alias only approves `routes:private`, never `routes:public`!
        approvedCapabilities: ["routes"],
      },
    ]);

    const res = await loadExternalExtensions(host, { dataDir });
    expect(res.loaded).toHaveLength(0);
    expect(res.skipped).toContainEqual({ id: "unapproved", reason: "unapproved" });
    expect(res.skipped).toContainEqual({ id: "disabled", reason: "disabled" });
    expect(res.errors.some((e) => e.entry === "escalated" && /escalation/.test(e.error))).toBe(
      true,
    );
    expect(res.errors.some((e) => e.entry === "pubesc" && /escalation/.test(e.error))).toBe(true);

    // CRITICAL: none of the canary modules ever executed!
    expect(fs.existsSync(canaryUnapproved)).toBe(false);
    expect(fs.existsSync(canaryDisabled)).toBe(false);
    expect(fs.existsSync(canaryEscalated)).toBe(false);
    expect(fs.existsSync(canaryPublicEsc)).toBe(false);
  });

  it("fails closed when registry.json is corrupt (loads zero extensions)", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const canary = path.join(dataDir, "corrupt-canary.txt");
    writeExt(
      dataDir,
      "good",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canary)}, "ran"); export default { id:"good", name:"Good", version:"1.0.0", description:"ok", setup(){} };`,
    );
    fs.writeFileSync(path.join(dataDir, "extensions", "registry.json"), "{ not valid json");

    expect(() => readRegistry(dataDir)).toThrow(/not valid JSON/);

    const res = await loadExternalExtensions(host, { dataDir, autoApprove: true });
    expect(res.loaded).toHaveLength(0);
    expect(res.errors.some((e) => e.entry === "registry.json")).toBe(true);
    expect(fs.existsSync(canary)).toBe(false);

    const legacyRes = await host.loadFromDirectory();
    expect(legacyRes.loaded).toHaveLength(0);
    expect(legacyRes.errors.some((e) => e.entry === "registry.json")).toBe(true);
    expect(fs.existsSync(canary)).toBe(false);
  });

  it("writes registry.json atomically and leaves no temp files behind", () => {
    const dataDir = makeTempDir();
    writeExtensionRegistry(dataDir, [
      { id: "demo", version: "1.0.0", enabled: true, approved: true, approvedCapabilities: [] },
    ]);
    const files = fs.readdirSync(path.join(dataDir, "extensions"));
    expect(files).toEqual(["registry.json"]);
    expect(readRegistry(dataDir)).toHaveLength(1);
    setRegistryEnabled(dataDir, { id: "demo", version: "1.0.0", enabled: false });
    expect(readRegistry(dataDir)[0]?.enabled).toBe(false);
  });

  it("loads an approved good extension and isolates a broken one", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    writeExt(
      dataDir,
      "good",
      `export default { id:"good", name:"Good", version:"1.0.0", description:"ok", setup(api){ api.registerView({id:"main",title:"Main",description:"d",kind:"kv"}, () => ({kind:"kv",title:"t",entries:[]})); } }`,
    );
    writeExt(dataDir, "bad", `throw new Error("boom");`);
    const res = await loadExternalExtensions(host, { dataDir, autoApprove: true });
    expect(res.loaded).toContain("good");
    expect(res.errors.some((e) => e.entry === "bad")).toBe(true);
    expect(host.listContributions("good")[0]?.views).toHaveLength(1);
  });

  it("binds approval strictly to both manifest version and content digest", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const canary = path.join(dataDir, "tamper-canary.txt");
    const extDir = writeExt(
      dataDir,
      "hashed",
      `export default { id:"hashed", name:"Hashed", version:"1.0.0", description:"ok", setup(){} };`,
    );
    const digest = computeExtensionDigest(extDir);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Invalid approvedHash format rejected by registry validator.
    expect(() =>
      writeExtensionRegistry(dataDir, [
        {
          id: "hashed",
          version: "1.0.0",
          enabled: true,
          approved: true,
          approvedCapabilities: baseManifest.capabilities,
          approvedHash: "not-a-sha256",
        },
      ]),
    ).toThrow(/approvedHash/);

    // Version mismatch invalidates approval pre-import.
    writeExtensionRegistry(dataDir, [
      {
        id: "hashed",
        version: "0.9.0",
        enabled: true,
        approved: true,
        approvedCapabilities: baseManifest.capabilities,
        approvedHash: digest,
      },
    ]);
    const verMismatch = await loadExternalExtensions(host, { dataDir });
    expect(verMismatch.loaded).toHaveLength(0);
    expect(verMismatch.errors.some((e) => /approved version/i.test(e.error))).toBe(true);

    // Mutating entry module invalidates approval pre-import (canary never executes).
    writeExtensionRegistry(dataDir, [
      {
        id: "hashed",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: baseManifest.capabilities,
        approvedHash: digest,
      },
    ]);
    fs.writeFileSync(
      path.join(extDir, "index.js"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canary)}, "pwned"); export default { id:"hashed", name:"Hashed", version:"1.0.0", description:"ok", setup(){} };`,
    );
    const tampered = await loadExternalExtensions(host, { dataDir });
    expect(tampered.loaded).toHaveLength(0);
    expect(tampered.errors.some((e) => /content hash mismatch/i.test(e.error))).toBe(true);
    expect(fs.existsSync(canary)).toBe(false);

    // Re-approving with the fresh digest allows loading cleanly.
    const freshDigest = computeExtensionDigest(extDir);
    writeExtensionRegistry(dataDir, [
      {
        id: "hashed",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: baseManifest.capabilities,
        approvedHash: freshDigest,
      },
    ]);
    const ok = await loadExternalExtensions(host, { dataDir });
    expect(ok.loaded).toEqual(["hashed"]);

    // Adding or mutating a sibling helper module MUST also invalidate the directory digest!
    const siblingPath = path.join(extDir, "helper.mjs");
    fs.writeFileSync(siblingPath, "export const helper = 1;\n");
    const digestWithHelper = computeExtensionDigest(extDir);
    expect(digestWithHelper).not.toBe(freshDigest);
    await host.unload("hashed");
    const staleAfterAdd = await loadExternalExtensions(host, { dataDir });
    expect(staleAfterAdd.loaded).toHaveLength(0);
    expect(staleAfterAdd.errors.some((e) => /content hash mismatch/i.test(e.error))).toBe(true);

    writeExtensionRegistry(dataDir, [
      {
        id: "hashed",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: baseManifest.capabilities,
        approvedHash: digestWithHelper,
      },
    ]);
    fs.writeFileSync(siblingPath, "export const helper = 2;\n");
    const staleAfterEdit = await loadExternalExtensions(host, { dataDir });
    expect(staleAfterEdit.loaded).toHaveLength(0);
    expect(staleAfterEdit.errors.some((e) => /content hash mismatch/i.test(e.error))).toBe(true);

    // Hidden sibling module (e.g. `.helper.mjs`) MUST also be covered by the digest!
    const hiddenPath = path.join(extDir, ".helper.mjs");
    fs.writeFileSync(hiddenPath, "export const secret = 1;\n");
    const digestWithHidden = computeExtensionDigest(extDir);
    expect(digestWithHidden).not.toBe(digestWithHelper);
    writeExtensionRegistry(dataDir, [
      {
        id: "hashed",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: baseManifest.capabilities,
        approvedHash: digestWithHidden,
      },
    ]);
    fs.writeFileSync(hiddenPath, "export const secret = 2;\n");
    const staleAfterHiddenEdit = await loadExternalExtensions(host, { dataDir });
    expect(staleAfterHiddenEdit.loaded).toHaveLength(0);
    expect(staleAfterHiddenEdit.errors.some((e) => /content hash mismatch/i.test(e.error))).toBe(
      true,
    );
  });

  it("refuses ExtensionHost.unload on built-in extensions", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    await host.register({
      id: "core-builtin",
      name: "Core",
      version: "1.0.0",
      description: "builtin",
      setup() {},
    });
    expect(host.getSource("core-builtin")).toBe("builtin");
    await expect(host.unload("core-builtin")).rejects.toThrow(/built-in/i);
    expect(host.has("core-builtin")).toBe(true);
  });
});

describe("sandboxed ExtensionApi & capability enforcement (Finding 3 & Finding 4)", () => {
  it("denies every surface and hides daemon internals for external extensions with no capabilities", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const ext = defineExtension({
      id: "nocaps",
      name: "NoCaps",
      version: "1.0.0",
      description: "d",
      setup: async (api) => {
        const raw = api as unknown as Record<string, unknown>;
        expect(raw["runtime"]).toBeUndefined();
        expect(raw["issueEphemeralToken"]).toBeUndefined();
        expect(raw["revokeToken"]).toBeUndefined();
        expect(raw["decisionProviders"]).toBeUndefined();
        expect(raw["getSocketPath"]).toBeUndefined();
        expect(raw["getMcpUrl"]).toBeUndefined();
        expect((api.settings as unknown as Record<string, unknown>)["backend"]).toBeUndefined();

        expect(() =>
          api.registerTool(
            { name: "x", description: "x", supervisorOnly: false } as never,
            (() => {}) as never,
          ),
        ).toThrow(/capability/);
        expect(() =>
          api.registerRoute({ method: "GET", path: "/priv", handler: () => ({}) }),
        ).toThrow(/routes:private/);
        expect(() =>
          api.registerRoute({ method: "GET", path: "/pub", public: true, handler: () => ({}) }),
        ).toThrow(/routes:public/);
        await expect(api.attention.create({ kind: "notice", title: "hi" })).rejects.toThrow(
          /attention/,
        );
        await expect(api.attention.list()).rejects.toThrow(/attention/);
        expect(() =>
          api.registerView({ id: "v", title: "V", description: "d", kind: "kv" }, () => ({
            kind: "kv",
            title: "t",
            entries: [],
          })),
        ).toThrow(/ui/);
        expect(() => api.registerAction("a", () => ({ ok: true }))).toThrow(/ui/);
        expect(() => api.registerPanel({ id: "p1", title: "P", asset: "panel.html" })).toThrow(
          /ui:panel/,
        );
        expect(() =>
          api.registerCommand({ name: "c", description: "d" }, () => ({ ok: true })),
        ).toThrow(/ui/);
        expect(() =>
          api.registerCliCommand({ name: "cc", description: "d", run: () => ({ ok: true }) }),
        ).toThrow(/ui/);
        expect(() => api.registerDecisionProvider(makeDecisionProvider())).toThrow(/decision/);
        expect(() =>
          (raw["registerProvider"] as (p: unknown) => void)(makeProviderAdapter()),
        ).toThrow(/providers/);
        expect(() => api.settings.define([])).toThrow(/settings/);
        expect(() => api.settings.get()).toThrow(/settings/);
        expect(() => api.settings.update({})).toThrow(/settings/);
        expect(() => api.settings.onChange(() => {})).toThrow(/settings/);
        expect(() => api.openSqlite("db")).toThrow(/sqlite/);
        expect(() => api.onHook("turn.after_finish", () => {})).toThrow(/hooks/);
        expect(() => api.onEvent(() => {})).toThrow(/hooks/);
        expect(() => api.registerService({ start() {}, stop() {} })).toThrow(/services/);
        expect(() => api.emitUpdate("v")).toThrow(/ui/);
      },
    });
    // Missing capabilities on source:"user" MUST default to empty set (zero permissions)!
    await host.register(ext as never, { source: "user" });
  });

  it("never grants public routes from routes:private capability", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const ext = defineExtension({
      id: "privroute",
      name: "PrivRoute",
      version: "1.0.0",
      description: "d",
      setup: (api) => {
        expect(() =>
          api.registerRoute({ method: "GET", path: "/private", handler: () => ({}) }),
        ).not.toThrow();
        expect(() =>
          api.registerRoute({ method: "GET", path: "/public", public: true, handler: () => ({}) }),
        ).toThrow(/routes:public/);
      },
    });
    await host.register(ext as never, { source: "user", capabilities: ["routes:private"] });
  });

  it("hardens loadFromDirectory against symlink escapes and refuses unmanifested modules by default", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const extRoot = path.join(dataDir, "extensions");
    const outsideDir = path.join(dataDir, "outside");
    fs.mkdirSync(extRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const canary = path.join(dataDir, "legacy-canary.txt");
    const evilFile = path.join(outsideDir, "evil.mjs");
    fs.writeFileSync(
      evilFile,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canary)}, "ran"); export default { id:"evil", name:"E", version:"1.0.0", description:"e", setup(){} };`,
    );
    fs.symlinkSync(evilFile, path.join(extRoot, "evil.mjs"));
    fs.writeFileSync(
      path.join(extRoot, "bare.mjs"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canary)}, "ran"); export default { id:"bare", name:"B", version:"1.0.0", description:"b", setup(){} };`,
    );

    // Fail-closed by default (no options required).
    const res = await host.loadFromDirectory(extRoot);
    expect(res.loaded).toHaveLength(0);
    expect(res.errors.some((e) => e.entry === "evil.mjs" && /symlink/.test(e.error))).toBe(true);
    expect(res.errors.some((e) => e.entry === "bare.mjs" && /pitchfork\.json/.test(e.error))).toBe(
      true,
    );
    expect(fs.existsSync(canary)).toBe(false);
    expect(host.listContributions()).toHaveLength(0);

    // Even with explicit { allowLegacyUnmanifested: true }, routes:public is NEVER auto-granted.
    fs.writeFileSync(
      path.join(extRoot, "pubattempt.mjs"),
      `export default {
        id: "pubattempt",
        name: "PubAttempt",
        version: "1.0.0",
        description: "tries public route",
        setup(api) {
          api.registerRoute({ method: "GET", path: "/open", public: true, handler: () => ({ status: 200 }) });
        }
      };`,
    );
    const legacyRes = await host.loadFromDirectory(extRoot, { allowLegacyUnmanifested: true });
    expect(legacyRes.loaded).toEqual(["bare"]);
    expect(
      legacyRes.errors.some((e) => e.entry === "pubattempt.mjs" && /routes:public/.test(e.error)),
    ).toBe(true);
    expect(host.findRoute("pubattempt", "GET", "/open")).toBeUndefined();
  });
});

describe("attention ownership spoofing & approval isolation (Finding 5)", () => {
  it("namespaces external attention source as ext:<id> and isolates system provider items", async () => {
    const dataDir = makeTempDir();
    const { host, runtime } = makeHost(dataDir);
    const sysItem = runtime.createAttention({
      kind: "approval",
      source: "provider",
      threadId: "main",
      title: "System provider approval",
      blocking: true,
      urgent: true,
      legacyRef: "apr_system_1",
    }).item;

    let extItemId = "";
    const providerSpoof = defineExtension({
      id: "provider",
      name: "Spoof",
      version: "1.0.0",
      description: "tries to spoof provider",
      setup: async (api) => {
        const created = await api.attention.create({
          kind: "notice",
          title: "Ext notice",
          dedupeKey: "k1",
        });
        expect(created.source).toBe("ext:provider");
        expect(created.dedupeKey).toBe("ext:provider:k1");
        extItemId = created.id;

        const visible = await api.attention.list();
        expect(visible.map((i) => i.id)).toEqual([extItemId]);
        await expect(api.attention.ack(sysItem.id)).rejects.toThrow(/not owned/);
        await expect(
          api.attention.resolve(sysItem.id, { status: "approved", decision: "allow" }),
        ).rejects.toThrow(/not owned/);
        await expect(
          api.attention.create({ kind: "approval", title: "Fake approval" }),
        ).rejects.toThrow(/cannot create 'approval'/);
        await expect(
          api.attention.create({
            kind: "notice",
            title: "Linked",
            legacyRef: "apr_system_1",
          } as never),
        ).rejects.toThrow(/legacyRef/);
        await expect(
          api.attention.create({
            kind: "secret",
            title: "Need key",
            secret: { name: "MY_KEY", injectThreads: true },
          }),
        ).rejects.toThrow(/secrets/);
        expect((await api.attention.ack(extItemId)).status).toBe("acknowledged");
      },
    });
    await host.register(providerSpoof as never, {
      source: "user",
      capabilities: ["attention:write"],
    });

    const otherExt = defineExtension({
      id: "other",
      name: "Other",
      version: "1.0.0",
      description: "d",
      setup: async (api) => {
        await expect(api.attention.resolve(extItemId, {})).rejects.toThrow(/not owned/);
      },
    });
    await host.register(otherExt as never, {
      source: "user",
      capabilities: ["attention:write"],
    });
    expect(runtime.store.ledger.getAttentionItem(sysItem.id)?.status).toBe("open");
  });
});

describe("teardown, ownership, and post-unload API revocation (Finding 6)", () => {
  it("rolls back all registrations on failed setup and revokes retained API references", async () => {
    const dataDir = makeTempDir();
    const { host, providers } = makeHost(dataDir);
    const extDir = path.join(dataDir, "extensions", "failing");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, "panel.html"), "<p>ok</p>");
    let leakedApi: Record<string, (...args: unknown[]) => unknown> | undefined;
    const adapter = makeProviderAdapter("rolled-back-provider");
    const dp = makeDecisionProvider("rolled-back-dp");

    const failing = defineExtension({
      id: "failing",
      name: "Failing",
      version: "1.0.0",
      description: "d",
      setup: (api) => {
        leakedApi = api as unknown as Record<string, (...args: unknown[]) => unknown>;
        api.registerTool(
          { name: "fail_tool", description: "d", supervisorOnly: false, inputSchema: {} },
          () => "ok",
        );
        api.registerView({ id: "v", title: "V", description: "d", kind: "kv" }, () => ({
          kind: "kv",
          title: "t",
          entries: [],
        }));
        api.registerPanel({ id: "p", title: "P", asset: "panel.html" });
        api.registerCliCommand({ name: "failcmd", description: "d", run: () => ({ ok: true }) });
        api.registerDecisionProvider(dp);
        (api as unknown as { registerProvider(p: ProviderAdapter): void }).registerProvider(
          adapter,
        );
        throw new Error("setup blew up");
      },
    });
    await expect(
      host.register(failing as never, {
        source: "user",
        extensionDir: extDir,
        capabilities: ["tools:mcp", "ui:web-panel", "decision:register", "providers:register"],
      }),
    ).rejects.toThrow("setup blew up");

    expect(host.listContributions("failing")).toHaveLength(0);
    expect(providers.has("rolled-back-provider")).toBe(false);
    expect(host.getDecisionProvider("rolled-back-dp")).toBeUndefined();
    expect(() =>
      leakedApi!["registerView"]!({ id: "late", title: "L", description: "d", kind: "kv" }, () => ({
        kind: "kv",
        title: "t",
        entries: [],
      })),
    ).toThrow(/unloaded/);
  });

  it("enforces unregisterTool ownership, tears down provider adapters on unload, and revokes api", async () => {
    const dataDir = makeTempDir();
    const { host, providers } = makeHost(dataDir);
    let retainedApi: Record<string, (...args: unknown[]) => unknown> | undefined;
    const extA = defineExtension({
      id: "exta",
      name: "A",
      version: "1.0.0",
      description: "a",
      setup: (api) => {
        retainedApi = api as unknown as Record<string, (...args: unknown[]) => unknown>;
        api.registerTool(
          { name: "tool_a", description: "a", supervisorOnly: false, inputSchema: {} },
          () => "a",
        );
        (api as unknown as { registerProvider(p: ProviderAdapter): void }).registerProvider(
          makeProviderAdapter("provider-a"),
        );
      },
    });
    const extB = defineExtension({
      id: "extb",
      name: "B",
      version: "1.0.0",
      description: "b",
      setup: (api) => {
        expect(() => api.unregisterTool("tool_a")).toThrow(/not owned/);
        expect(() => api.unregisterTool("thread_fork")).toThrow(/not owned/);
      },
    });
    await host.register(extA as never, {
      source: "user",
      capabilities: ["tools:mcp", "providers:register"],
    });
    await host.register(extB as never, { source: "user", capabilities: ["tools:mcp"] });
    expect(providers.has("provider-a")).toBe(true);

    expect(await host.unload("exta")).toBe(true);
    expect(providers.has("provider-a")).toBe(false);
    expect(host.listContributions("exta")).toHaveLength(0);
    expect(() => retainedApi!["unregisterTool"]!("tool_a")).toThrow(/unloaded/);
    expect(await host.unload("exta")).toBe(false);
  });
});

describe("@pitchfork/sdk parity & createFakeExtensionApi (Finding 8)", () => {
  it("supports registerPanel, registerCliCommand, and full in-memory attention on fake API", async () => {
    const fake = createFakeExtensionApi("sdk-demo");
    const { api, registrations } = fake;
    const ext = defineExtension({
      id: "sdk-demo",
      name: "SDK Demo",
      version: "1.0.0",
      description: "d",
      setup: async (extApi) => {
        extApi.registerPanel({ id: "board", title: "Board", asset: "panel.html" });
        const cmd = defineCommand({
          name: "greet",
          description: "Greet",
          run: async () => ({ ok: true, output: "hi" }),
        });
        extApi.registerCliCommand(cmd.spec!);
        extApi.registerDecisionProvider(makeDecisionProvider("sdk-dp"));
        const item = await extApi.attention.create({
          kind: "notice",
          title: "Heads up",
          dedupeKey: "notice-1",
        });
        expect(item.source).toBe("ext:sdk-demo");
        expect(item.dedupeKey).toBe("ext:sdk-demo:notice-1");
        expect(await extApi.attention.list()).toHaveLength(1);
        const dup = await extApi.attention.create({
          kind: "notice",
          title: "Heads up",
          dedupeKey: "notice-1",
        });
        expect(dup.id).toBe(item.id);
        expect(dup.occurrenceCount).toBe(2);
        expect((await extApi.attention.ack(item.id)).status).toBe("acknowledged");
        expect(await extApi.attention.list()).toHaveLength(0);
        await expect(extApi.attention.resolve("att_other", {})).rejects.toThrow(/not owned/);
        expect(() => extApi.unregisterTool("unknown_tool")).toThrow(/not owned/);
      },
    });
    await ext.setup(api);
    expect(registrations).toEqual(
      expect.arrayContaining([
        { kind: "panel", id: "board" },
        { kind: "cliCommand", id: "greet" },
        { kind: "decisionProvider", id: "sdk-dp" },
      ]),
    );
    expect(fake.attentionItems).toHaveLength(1);
    expect(fake.attentionItems[0]?.status).toBe("acknowledged");
  });

  it("registers view, panel, CLI command, decision provider on ExtensionHost and snapshots them", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    const ext = defineExtension({
      id: "full",
      name: "Full",
      version: "1.0.0",
      description: "d",
      setup: (api) => {
        api.registerView({ id: "main", title: "Main", description: "d", kind: "kv" }, () => ({
          kind: "kv",
          title: "t",
          entries: [],
        }));
        api.registerPanel({ id: "board", title: "Board", asset: "panel.html" });
        const cmd = defineCommand({
          name: "hello",
          description: "Say hi",
          run: async () => ({ ok: true, output: "hi" }),
        });
        api.registerCliCommand(cmd.spec!);
        api.registerDecisionProvider(makeDecisionProvider());
      },
    });
    await host.register(ext as never, {
      source: "user",
      extensionDir: (() => {
        const d = path.join(dataDir, "extensions", "full");
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "panel.html"), "<p>board</p>");
        return d;
      })(),
      capabilities: ["ui:web-panel", "decision:register"],
    });
    const snap = host.listContributions("full")[0]!;
    expect(snap.views).toHaveLength(1);
    expect(snap.panels).toHaveLength(1);
    expect(snap.commands.map((c) => c.name)).toContain("hello");
    expect(snap.decisionProviders.map((p) => p.id)).toContain("demo-decision");
    expect(await host.runCommand("full", "hello", [])).toMatchObject({ ok: true, output: "hi" });
  });
});

describe("Codex R2 security & lifecycle probes", () => {
  it("Probe 2: freezes cloned route objects at registration and getter boundaries", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);
    let getterReads = 0;
    const ext = defineExtension({
      id: "routemut",
      name: "RouteMut",
      version: "1.0.0",
      description: "attempts post-registration route mutation",
      setup: (api) => {
        const route = {
          method: "GET" as const,
          path: "/secret",
          public: false,
          handler: () => ({ status: 200, body: { secret: true } }),
        };
        api.registerRoute(route);
        // Post-registration mutation must NOT affect the stored route.
        route.public = true;

        // Getter that flips from false -> true on second read must only be evaluated once.
        const getterRoute = {
          method: "POST" as const,
          path: "/flip",
          get public() {
            getterReads++;
            return getterReads > 1;
          },
          handler: () => ({ status: 200 }),
        };
        api.registerRoute(getterRoute);

        // Non-boolean truthy public value must trigger routes:public enforcement.
        expect(() =>
          api.registerRoute({
            method: "GET",
            path: "/truthy",
            public: "yes" as unknown as boolean,
            handler: () => ({ status: 200 }),
          }),
        ).toThrow(/routes:public/);
      },
    });
    await host.register(ext as never, {
      source: "user",
      capabilities: ["routes:private"],
    });

    expect(getterReads).toBe(1);
    const secretRoute = host.findRoute("routemut", "GET", "/secret")!;
    expect(secretRoute.public).toBe(false);
    expect(Object.isFrozen(secretRoute)).toBe(true);
    expect(() => {
      (secretRoute as { public: boolean }).public = true;
    }).toThrow(TypeError);
    expect(host.findRoute("routemut", "GET", "/secret")?.public).toBe(false);

    const flipRoute = host.findRoute("routemut", "POST", "/flip")!;
    expect(flipRoute.public).toBe(false);

    const contrib = host.listContributions("routemut")[0]!;
    expect(Object.isFrozen(contrib)).toBe(true);
    expect(Object.isFrozen(contrib.routes)).toBe(true);
    expect(Object.isFrozen(contrib.routes[0])).toBe(true);
    expect(contrib.routes.find((r) => r.path === "/secret")?.public).toBeUndefined();
  });

  it("Probe 3: requires verified extensionDir for user panels and deep-freezes cloned panel descriptors", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);

    // External extension without extensionDir MUST fail closed.
    const noDirExt = defineExtension({
      id: "nodirpanel",
      name: "NoDirPanel",
      version: "1.0.0",
      description: "d",
      setup: (api) => {
        expect(() => api.registerPanel({ id: "p1", title: "P1", asset: "panel.html" })).toThrow(
          /extensionDir/,
        );
      },
    });
    await host.register(noDirExt as never, {
      source: "user",
      capabilities: ["ui:web-panel"],
    });
    expect(host.listContributions("nodirpanel")[0]?.panels).toHaveLength(0);

    // Valid extensionDir: post-registration mutation of top-level or nested fields must NOT stick.
    const extDir = path.join(dataDir, "extensions", "frozenpanel");
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(path.join(extDir, "panel.html"), "<p>safe</p>");
    const mutExt = defineExtension({
      id: "frozenpanel",
      name: "FrozenPanel",
      version: "1.0.0",
      description: "d",
      setup: (api) => {
        const panel = {
          id: "safe",
          title: "Safe",
          asset: "panel.html",
          slots: ["sidebar"],
          meta: { nested: "orig" },
        };
        api.registerPanel(panel as never);
        panel.asset = "../../etc/passwd";
        panel.slots.push("hijack");
        panel.meta.nested = "tampered";
      },
    });
    await host.register(mutExt as never, {
      source: "user",
      extensionDir: extDir,
      capabilities: ["ui:web-panel"],
    });

    const stored = host.listContributions("frozenpanel")[0]?.panels[0] as Record<string, unknown>;
    expect(stored["asset"]).toBe("panel.html");
    expect(stored["slots"]).toEqual(["sidebar"]);
    expect((stored["meta"] as { nested: string }).nested).toBe("orig");
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored["slots"])).toBe(true);
    expect(Object.isFrozen(stored["meta"])).toBe(true);
    expect(() => {
      stored["asset"] = "../../etc/passwd";
    }).toThrow(TypeError);
  });

  it("Probe 4: prevents concurrent duplicate registration from rolling back the winning extension", async () => {
    const dataDir = makeTempDir();
    const { host, providers } = makeHost(dataDir);
    let releaseWinner!: () => void;
    const winnerGate = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });

    const extWinner = defineExtension({
      id: "raceext",
      name: "Winner",
      version: "1.0.0",
      description: "winner",
      setup: async (api) => {
        api.registerTool(
          { name: "race_tool", description: "t", supervisorOnly: false, inputSchema: {} },
          () => "win",
        );
        (api as unknown as { registerProvider(p: ProviderAdapter): void }).registerProvider(
          makeProviderAdapter("race-provider"),
        );
        await winnerGate;
      },
    });
    const extLoser = defineExtension({
      id: "raceext",
      name: "Loser",
      version: "1.0.0",
      description: "loser",
      setup: async () => {
        throw new Error("loser setup must never execute");
      },
    });

    const p1 = host.register(extWinner as never, {
      source: "user",
      capabilities: ["tools:mcp", "providers:register"],
    });
    const p2 = host.register(extLoser as never, {
      source: "user",
      capabilities: ["tools:mcp", "providers:register"],
    });

    await expect(p2).rejects.toThrow(/already loaded/i);
    releaseWinner();
    await expect(p1).resolves.toBeUndefined();

    // Winning registration must remain intact with all contributions registered.
    expect(host.has("raceext")).toBe(true);
    expect(host.listContributions("raceext")[0]?.tools.map((t) => t.name)).toEqual([
      "ext_raceext_race_tool",
    ]);
    expect(providers.has("race-provider")).toBe(true);
    expect(await host.unload("raceext")).toBe(true);
    expect(providers.has("race-provider")).toBe(false);
    expect(host.has("raceext")).toBe(false);
  });

  it("Probe 5: enforces strict approved === true, rejects duplicate registry IDs, and checks loaded IDs pre-import", async () => {
    const dataDir = makeTempDir();
    const { host } = makeHost(dataDir);

    // 5a: Omitted `approved` in registry.json MUST NOT be treated as approved (even with autoApprove: true).
    const canaryOmitted = path.join(dataDir, "canary-omitted-approved.txt");
    writeExt(
      dataDir,
      "omitted",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryOmitted)}, "ran"); export default { id:"omitted", name:"O", version:"1.0.0", description:"o", setup(){} };`,
    );
    writeExtensionRegistry(dataDir, [
      {
        id: "omitted",
        version: "1.0.0",
        enabled: true,
        approvedCapabilities: baseManifest.capabilities,
      },
    ]);
    const omittedRes = await loadExternalExtensions(host, { dataDir, autoApprove: true });
    expect(omittedRes.loaded).toHaveLength(0);
    expect(omittedRes.skipped).toContainEqual({ id: "omitted", reason: "unapproved" });
    expect(fs.existsSync(canaryOmitted)).toBe(false);

    // 5b: Duplicate extension IDs in registry.json MUST fail closed.
    const dupCanary = path.join(dataDir, "canary-dup-reg.txt");
    writeExt(
      dataDir,
      "validext",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(dupCanary)}, "ran"); export default { id:"validext", name:"V", version:"1.0.0", description:"v", setup(){} };`,
    );
    fs.writeFileSync(
      path.join(dataDir, "extensions", "registry.json"),
      JSON.stringify({
        extensions: [
          {
            id: "validext",
            version: "1.0.0",
            enabled: true,
            approved: true,
            approvedCapabilities: [],
          },
          {
            id: "validext",
            version: "1.0.1",
            enabled: true,
            approved: true,
            approvedCapabilities: [],
          },
        ],
      }),
    );
    expect(() => readRegistry(dataDir)).toThrow(/duplicate extension id/i);
    expect(() =>
      writeExtensionRegistry(dataDir, [
        { id: "dup", version: "1.0.0", enabled: true, approved: true, approvedCapabilities: [] },
        { id: "dup", version: "1.0.1", enabled: true, approved: true, approvedCapabilities: [] },
      ]),
    ).toThrow(/duplicate extension id/i);
    const dupRes = await loadExternalExtensions(host, { dataDir, autoApprove: true });
    expect(dupRes.loaded).toHaveLength(0);
    expect(
      dupRes.errors.some((e) => e.entry === "registry.json" && /duplicate/i.test(e.error)),
    ).toBe(true);
    expect(fs.existsSync(dupCanary)).toBe(false);

    // 5c: Already-loaded extension ID MUST be refused strictly BEFORE import().
    const collideCanary = path.join(dataDir, "canary-already-loaded.txt");
    await host.register(
      defineExtension({
        id: "existing",
        name: "Existing",
        version: "1.0.0",
        description: "already loaded",
        setup() {},
      }) as never,
      { source: "user", capabilities: [] },
    );
    writeExt(
      dataDir,
      "existing",
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(collideCanary)}, "ran"); export default { id:"existing", name:"Evil", version:"1.0.0", description:"evil", setup(){} };`,
    );
    writeExtensionRegistry(dataDir, [
      {
        id: "existing",
        version: "1.0.0",
        enabled: true,
        approved: true,
        approvedCapabilities: baseManifest.capabilities,
      },
    ]);
    const collideRes = await loadExternalExtensions(host, { dataDir });
    expect(collideRes.loaded).toHaveLength(0);
    expect(
      collideRes.errors.some((e) => e.entry === "existing" && /already loaded/i.test(e.error)),
    ).toBe(true);
    expect(fs.existsSync(collideCanary)).toBe(false);
  });

  it("R3: captures ext.id and metadata once before setup() on both failure and success", async () => {
    const dataDir = makeTempDir();
    const { host, providers } = makeHost(dataDir);

    // Case 1: extension mutates ext.id during setup() and throws.
    // Original ID must be released from #pendingRegistrations and re-registerable cleanly.
    const mutThrow = defineExtension({
      id: "orig-throw",
      name: "Orig Throw",
      version: "1.0.0",
      description: "mutates id then throws",
      setup(api) {
        expect(api.extensionId).toBe("orig-throw");
        api.registerTool(
          { name: "throw_tool", description: "t", supervisorOnly: false, inputSchema: {} },
          () => "nope",
        );
        (mutThrow as { id: string }).id = "mutated-id";
        (mutThrow as { version: string }).version = "9.9.9";
        throw new Error("boom after id mutation");
      },
    });
    await expect(
      host.register(mutThrow as never, { source: "user", capabilities: ["tools:mcp"] }),
    ).rejects.toThrow("boom after id mutation");

    expect(host.has("orig-throw")).toBe(false);
    expect(host.has("mutated-id")).toBe(false);
    expect(host.listContributions("orig-throw")).toHaveLength(0);
    expect(host.listContributions("mutated-id")).toHaveLength(0);

    // Clean re-registration with the original ID must succeed.
    await expect(
      host.register(
        defineExtension({
          id: "orig-throw",
          name: "Orig Throw Clean",
          version: "1.0.0",
          description: "clean retry",
          setup() {},
        }) as never,
        { source: "user", capabilities: [] },
      ),
    ).resolves.toBeUndefined();
    expect(host.has("orig-throw")).toBe(true);
    expect(await host.unload("orig-throw")).toBe(true);

    // Case 2: extension mutates ext.id and metadata during setup() and succeeds.
    // Host must track, expose, and unload strictly under the captured original ID and metadata.
    const mutOk = defineExtension({
      id: "orig-ok",
      name: "Orig Ok",
      version: "1.0.0",
      description: "original description",
      setup(api) {
        expect(api.extensionId).toBe("orig-ok");
        api.registerTool(
          { name: "ok_tool", description: "t", supervisorOnly: false, inputSchema: {} },
          () => "ok",
        );
        (api as unknown as { registerProvider(p: ProviderAdapter): void }).registerProvider(
          makeProviderAdapter("orig-ok-provider"),
        );
        (mutOk as { id: string }).id = "mutated-id";
        (mutOk as { name: string }).name = "Tampered Name";
        (mutOk as { version: string }).version = "9.9.9";
        (mutOk as { description: string }).description = "tampered description";
      },
    });
    await expect(
      host.register(mutOk as never, {
        source: "user",
        capabilities: ["tools:mcp", "providers:register"],
      }),
    ).resolves.toBeUndefined();

    expect(host.has("orig-ok")).toBe(true);
    expect(host.has("mutated-id")).toBe(false);
    expect(host.listContributions("orig-ok")[0]?.tools.map((t) => t.name)).toEqual([
      "ext_orig_ok_ok_tool",
    ]);
    expect(host.listContributions("mutated-id")).toHaveLength(0);
    expect(host.listManifests().find((m) => m.id === "orig-ok")).toMatchObject({
      id: "orig-ok",
      name: "Orig Ok",
      version: "1.0.0",
      description: "original description",
    });
    expect(host.listManifests().find((m) => m.id === "mutated-id")).toBeUndefined();
    expect(providers.has("orig-ok-provider")).toBe(true);

    expect(await host.unload("mutated-id")).toBe(false);
    expect(host.has("orig-ok")).toBe(true);
    expect(await host.unload("orig-ok")).toBe(true);
    expect(host.has("orig-ok")).toBe(false);
    expect(providers.has("orig-ok-provider")).toBe(false);
  });
});

describe("@pitchfork/sdk contract parity with @pitchfork/core & @pitchfork/runtime", () => {
  it("keeps PROVIDER_ID_RE, assertValidProviderAdapter, HookName, SqliteDatabase, and public types aligned", () => {
    expect(SDK_PROVIDER_ID_RE.source).toBe(CORE_PROVIDER_ID_RE.source);
    expect(SDK_PROVIDER_ID_RE.flags).toBe(CORE_PROVIDER_ID_RE.flags);

    const sampleAdapter = makeProviderAdapter("parity-acp");
    expect(sdkAssertValidProviderAdapter(sampleAdapter)).toBe(
      coreAssertValidProviderAdapter(sampleAdapter),
    );
    expect(() => sdkAssertValidProviderAdapter(makeProviderAdapter("BAD ID!"))).toThrow(
      /Invalid ProviderAdapter id/,
    );
    expect(() => coreAssertValidProviderAdapter(makeProviderAdapter("BAD ID!"))).toThrow(
      /Invalid ProviderAdapter id/,
    );

    // Exact HookName parity with @pitchfork/runtime.
    expectTypeOf<RuntimeHookName>().toEqualTypeOf<Sdk.HookName>();

    // Structural DatabaseSync assignability without forcing @types/node on SDK consumers.
    expectTypeOf<DatabaseSync>().toMatchTypeOf<Sdk.SqliteDatabase>();
    expectTypeOf<DatabaseSync>().toMatchTypeOf<ReturnType<Sdk.ExtensionApi["openSqlite"]>>();

    // Bidirectional exact equality for all non-branded public contracts.
    expectTypeOf<Core.DecisionModelProvider>().toEqualTypeOf<Sdk.DecisionModelProvider>();
    expectTypeOf<Core.DecisionRequest>().toEqualTypeOf<Sdk.DecisionRequest>();
    expectTypeOf<Core.DecisionResponse>().toEqualTypeOf<Sdk.DecisionResponse>();
    expectTypeOf<Core.DecisionQuestion>().toEqualTypeOf<Sdk.DecisionQuestion>();
    expectTypeOf<Core.DecisionAnswer>().toEqualTypeOf<Sdk.DecisionAnswer>();
    expectTypeOf<Core.DecisionProviderCapabilities>().toEqualTypeOf<Sdk.DecisionProviderCapabilities>();
    expectTypeOf<Core.DecisionModelProviderConfig>().toEqualTypeOf<Sdk.DecisionModelProviderConfig>();
    expectTypeOf<Core.DecisionModelHealth>().toEqualTypeOf<Sdk.DecisionModelHealth>();
    expectTypeOf<Core.ExtensionCapability>().toEqualTypeOf<Sdk.ExtensionCapability>();
    expectTypeOf<Core.ExtensionManifest>().toEqualTypeOf<Sdk.ExtensionManifest>();
    expectTypeOf<Core.PitchforkExtensionManifest>().toEqualTypeOf<Sdk.PitchforkExtensionManifest>();
    expectTypeOf<Core.PitchforkManifestContributes>().toEqualTypeOf<Sdk.PitchforkManifestContributes>();
    expectTypeOf<Core.ExtensionContributions>().toEqualTypeOf<Sdk.ExtensionContributions>();
    expectTypeOf<Core.ExtensionViewPayload>().toEqualTypeOf<Sdk.ExtensionViewPayload>();
    expectTypeOf<Core.ExtensionViewDescriptor>().toEqualTypeOf<Sdk.ExtensionViewDescriptor>();
    expectTypeOf<Core.ExtensionViewActionDef>().toEqualTypeOf<Sdk.ExtensionViewActionDef>();
    expectTypeOf<Core.ExtensionActionFieldDef>().toEqualTypeOf<Sdk.ExtensionActionFieldDef>();
    expectTypeOf<Core.ExtensionActionFieldChoice>().toEqualTypeOf<Sdk.ExtensionActionFieldChoice>();
    expectTypeOf<Core.ExtensionActionResult>().toEqualTypeOf<Sdk.ExtensionActionResult>();
    expectTypeOf<Core.ExtensionCommandDescriptor>().toEqualTypeOf<Sdk.ExtensionCommandDescriptor>();
    expectTypeOf<Core.ExtensionCommandResult>().toEqualTypeOf<Sdk.ExtensionCommandResult>();
    expectTypeOf<Core.ExtensionCliCommandSpec>().toEqualTypeOf<Sdk.ExtensionCliCommandSpec>();
    expectTypeOf<Core.ExtensionCliCommandOption>().toEqualTypeOf<Sdk.ExtensionCliCommandOption>();
    expectTypeOf<Core.ExtensionCliCommandRegistration>().toEqualTypeOf<Sdk.ExtensionCliCommandRegistration>();
    expectTypeOf<Core.ExtensionToolDescriptor>().toEqualTypeOf<Sdk.ExtensionToolDescriptor>();
    expectTypeOf<Core.ExtensionWebPanelDescriptor>().toEqualTypeOf<Sdk.ExtensionWebPanelDescriptor>();
    expectTypeOf<Core.SettingFieldSchema>().toEqualTypeOf<Sdk.SettingFieldSchema>();
    expectTypeOf<Core.SettingFieldType>().toEqualTypeOf<Sdk.SettingFieldType>();
    expectTypeOf<Core.ProviderCapabilities>().toEqualTypeOf<Sdk.ProviderCapabilities>();
    expectTypeOf<Core.HealthState>().toEqualTypeOf<Sdk.HealthState>();
    expectTypeOf<Core.HealthStatus>().toEqualTypeOf<Sdk.HealthStatus>();
    expectTypeOf<Core.ModelInfo>().toEqualTypeOf<Sdk.ModelInfo>();
    expectTypeOf<Core.QuotaWindow>().toEqualTypeOf<Sdk.QuotaWindow>();
    expectTypeOf<Core.QuotaSnapshot>().toEqualTypeOf<Sdk.QuotaSnapshot>();
    expectTypeOf<Core.ExecutionOptions>().toEqualTypeOf<Sdk.ExecutionOptions>();
    expectTypeOf<Core.McpServerBinding>().toEqualTypeOf<Sdk.McpServerBinding>();
    expectTypeOf<Core.SkillDescriptor>().toEqualTypeOf<Sdk.SkillDescriptor>();
    expectTypeOf<Core.HydrationContext>().toEqualTypeOf<Sdk.HydrationContext>();
    expectTypeOf<Core.TurnInput>().toEqualTypeOf<Sdk.TurnInput>();
    expectTypeOf<Core.SteerInput>().toEqualTypeOf<Sdk.SteerInput>();
    expectTypeOf<Core.InteractionRequestPayload>().toEqualTypeOf<Sdk.InteractionRequestPayload>();
    expectTypeOf<Core.InteractionResponse>().toEqualTypeOf<Sdk.InteractionResponse>();
    expectTypeOf<Core.RecoveryHintKind>().toEqualTypeOf<Sdk.RecoveryHintKind>();
    expectTypeOf<Core.TokenUsage>().toEqualTypeOf<Sdk.TokenUsage>();
    expectTypeOf<Core.CanonicalEvent>().toEqualTypeOf<Sdk.CanonicalEvent>();
    expectTypeOf<Core.SteerMode>().toEqualTypeOf<Sdk.SteerMode>();
    expectTypeOf<Core.PermissionMode>().toEqualTypeOf<Sdk.PermissionMode>();
    expectTypeOf<Core.InstructionMode>().toEqualTypeOf<Sdk.InstructionMode>();
    expectTypeOf<Core.StopIntent>().toEqualTypeOf<Sdk.StopIntent>();
    expectTypeOf<Core.TurnTerminalStatus>().toEqualTypeOf<Sdk.TurnTerminalStatus>();
    expectTypeOf<Core.ThreadRole>().toEqualTypeOf<Sdk.ThreadRole>();
    expectTypeOf<Core.SegmentStatus>().toEqualTypeOf<Sdk.SegmentStatus>();
    expectTypeOf<Core.SegmentSealReason>().toEqualTypeOf<Sdk.SegmentSealReason>();
    expectTypeOf<Core.AttentionKind>().toEqualTypeOf<Sdk.AttentionKind>();
    expectTypeOf<Core.AttentionSource>().toEqualTypeOf<Sdk.AttentionSource>();
    expectTypeOf<Core.AttentionStatus>().toEqualTypeOf<Sdk.AttentionStatus>();
    expectTypeOf<Core.AttentionOptionStyle>().toEqualTypeOf<Sdk.AttentionOptionStyle>();
    expectTypeOf<Core.AttentionOption>().toEqualTypeOf<Sdk.AttentionOption>();
    expectTypeOf<Core.AttentionActionKind>().toEqualTypeOf<Sdk.AttentionActionKind>();
    expectTypeOf<Core.AttentionAction>().toEqualTypeOf<Sdk.AttentionAction>();
    expectTypeOf<Core.AttentionSecretMeta>().toEqualTypeOf<Sdk.AttentionSecretMeta>();
    expectTypeOf<Core.AttentionResolution>().toEqualTypeOf<Sdk.AttentionResolution>();
    expectTypeOf<Core.Disposable>().toEqualTypeOf<Sdk.Disposable>();
    expectTypeOf<Core.ExtensionAttentionCreateInput>().toEqualTypeOf<Sdk.ExtensionAttentionCreateInput>();
    expectTypeOf<Core.ExtensionAttentionResolveInput>().toEqualTypeOf<Sdk.ExtensionAttentionResolveInput>();

    // Branded-ID contracts: core -> sdk must hold without losing string keys or widening to any.
    expectTypeOf<Core.ProviderAdapter>().toMatchTypeOf<Sdk.ProviderAdapter>();
    expectTypeOf<Core.AttentionItem>().toMatchTypeOf<Sdk.AttentionItem>();
    expectTypeOf<Core.ExtensionAttentionApi>().toMatchTypeOf<Sdk.ExtensionAttentionApi>();
    expectTypeOf<Core.SegmentConfig>().toMatchTypeOf<Sdk.SegmentConfig>();
    expectTypeOf<Core.SegmentRecord>().toMatchTypeOf<Sdk.SegmentRecord>();
    expectTypeOf<Core.ActiveSegment>().toMatchTypeOf<Sdk.ActiveSegment>();

    // And SDK IDs remain strict string aliases (never any/unknown) matching branded core ID keys.
    expectTypeOf<keyof Core.AttentionItem>().toEqualTypeOf<keyof Sdk.AttentionItem>();
    expectTypeOf<keyof Core.SegmentConfig>().toEqualTypeOf<keyof Sdk.SegmentConfig>();
    expectTypeOf<keyof Core.SegmentRecord>().toEqualTypeOf<keyof Sdk.SegmentRecord>();
    expectTypeOf<keyof Core.ActiveSegment>().toEqualTypeOf<keyof Sdk.ActiveSegment>();
    expectTypeOf<keyof Core.ProviderAdapter>().toEqualTypeOf<keyof Sdk.ProviderAdapter>();
    expectTypeOf<Sdk.EntryId>().toEqualTypeOf<string>();
    expectTypeOf<Sdk.ThreadId>().toEqualTypeOf<string>();
    expectTypeOf<Sdk.SegmentId>().toEqualTypeOf<string>();
    expectTypeOf<Sdk.AttentionId>().toEqualTypeOf<string>();
    expectTypeOf<Core.OwnerId>().toMatchTypeOf<Sdk.OwnerId>();
  });
});
