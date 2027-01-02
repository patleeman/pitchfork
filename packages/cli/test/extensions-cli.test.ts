import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  approveInstalledExtension,
  installLocalExtension,
  loadDaemonConfig,
  PANEL_CSP,
  runExtensionDoctor,
  runSerializedExtensionMutation,
  setInstalledExtensionEnabled,
  startPitchforkDaemon,
  uninstallExtension,
} from "@pitchfork/cli";
import {
  computeExtensionDigest,
  ExtensionHost,
  loadExternalExtensions,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const CLI_BIN = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function runFk(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

function writePanelExtension(dir: string, id = "demo-panel", extraCaps: readonly string[] = []) {
  fs.mkdirSync(path.join(dir, "panel"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "pitchfork.json"),
    JSON.stringify(
      {
        id,
        name: "Demo Panel",
        version: "1.0.0",
        description: "Panel extension for tests",
        entry: "index.mjs",
        capabilities: ["ui:web-panel", "ui:slots", ...extraCaps],
        contributes: {
          panels: [
            {
              id: "main",
              title: "Demo Panel",
              asset: "panel/index.html",
              fallbackViewId: "summary",
            },
          ],
          views: [
            {
              id: "summary",
              title: "Summary",
              description: "Fallback KV summary",
              kind: "kv",
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "index.mjs"),
    `
export default {
  id: ${JSON.stringify(id)},
  name: "Demo Panel",
  version: "1.0.0",
  description: "Panel extension for tests",
  setup(api) {
    api.registerPanel({
      id: "main",
      title: "Demo Panel",
      asset: "panel/index.html",
      fallbackViewId: "summary",
    });
    api.registerView(
      { id: "summary", title: "Summary", description: "Fallback KV summary", kind: "kv" },
      () => ({ kind: "kv", title: "Summary", entries: [{ key: "Status", value: "ok" }] }),
    );
    api.registerCommand(
      { name: ${JSON.stringify(id)}, description: "Demo panel command" },
      () => ({ ok: true, output: "panel-ready" }),
    );
  },
};
`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "panel", "index.html"),
    "<!doctype html><html><body><h1>Demo</h1><script src='./app.js'></script></body></html>",
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "panel", "app.js"), "console.log('ok');\n", "utf8");
  fs.writeFileSync(path.join(dir, "panel", "raw.unknownext"), "binary-ish", "utf8");
}

function makeDaemon(dataDir: string, apiToken = "ext-cli-test-token") {
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  return startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      apiToken,
      defaultProvider: "mock",
    }),
    providers,
    loadBuiltinExtensions: false,
  });
}

describe("fk ext CLI lifecycle", () => {
  it("runs init -> install (unapproved fail-closed) -> list -> doctor -> approve -> enable -> disable -> uninstall", () => {
    const dataDir = makeTmpDir("pf-ext-cli-data-");
    const srcDir = path.join(makeTmpDir("pf-ext-cli-src-"), "sample-ext");

    // 1. init
    const initRes = runFk(["ext", "init", "sample-ext", "--dir", srcDir, "--json"]);
    expect(initRes.status, initRes.stderr).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as { ok: boolean; id: string; dir: string };
    expect(initJson.ok).toBe(true);
    expect(initJson.id).toBe("sample-ext");
    expect(fs.existsSync(path.join(srcDir, "pitchfork.json"))).toBe(true);
    const indexSrc = fs.readFileSync(path.join(srcDir, "index.mjs"), "utf8");
    expect(indexSrc).toContain('@type {import("@pitchfork/sdk").ExtensionDefinition}');
    expect(indexSrc).not.toMatch(/^\s*import\s+/m);
    expect(indexSrc).toContain("export default");

    // 2. install (default non-interactive: approved MUST be false!)
    const installRes = runFk(["ext", "install", srcDir, "--data-dir", dataDir, "--json"]);
    expect(installRes.status, installRes.stderr).toBe(0);
    const installJson = JSON.parse(installRes.stdout) as {
      ok: boolean;
      id: string;
      approved: boolean;
      enabled: boolean;
      capabilities: string[];
    };
    expect(installJson.ok).toBe(true);
    expect(installJson.approved).toBe(false);
    expect(installJson.enabled).toBe(true);
    expect(installJson.capabilities).toEqual(["ui:slots"]);

    const regAfterInstall = JSON.parse(
      fs.readFileSync(path.join(dataDir, "extensions", "registry.json"), "utf8"),
    ) as { extensions: { id: string; approved: boolean; approvedCapabilities: string[] }[] };
    expect(regAfterInstall.extensions[0]?.approved).toBe(false);
    expect(regAfterInstall.extensions[0]?.approvedCapabilities).toEqual([]);

    // 3. list
    const listRes = runFk(["ext", "list", "--data-dir", dataDir, "--json"]);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      extensions: { id: string; status: string; approved: boolean }[];
    };
    expect(listJson.extensions).toHaveLength(1);
    expect(listJson.extensions[0]?.id).toBe("sample-ext");
    expect(listJson.extensions[0]?.status).toBe("unapproved");

    // 4. doctor (warns unapproved, no hard errors)
    const docRes = runFk(["ext", "doctor", "--data-dir", dataDir, "--json"]);
    expect(docRes.status, docRes.stderr).toBe(0);
    const docJson = JSON.parse(docRes.stdout) as {
      ok: boolean;
      registryOk: boolean;
      issues: { severity: string; code: string }[];
    };
    expect(docJson.ok).toBe(true);
    expect(docJson.registryOk).toBe(true);
    expect(docJson.issues.some((i) => i.code === "unapproved")).toBe(true);

    // 5. enable before approve MUST stay unapproved!
    const earlyEnable = runFk(["ext", "enable", "sample-ext", "--data-dir", dataDir, "--json"]);
    expect(earlyEnable.status, earlyEnable.stderr).toBe(0);
    expect((JSON.parse(earlyEnable.stdout) as { approved: boolean }).approved).toBe(false);

    // 6. approve
    const approveRes = runFk(["ext", "approve", "sample-ext", "--data-dir", dataDir, "--json"]);
    expect(approveRes.status, approveRes.stderr).toBe(0);
    const approveJson = JSON.parse(approveRes.stdout) as {
      approved: boolean;
      approvedCapabilities: string[];
    };
    expect(approveJson.approved).toBe(true);
    expect(approveJson.approvedCapabilities).toEqual(["ui:slots"]);

    // 7. enable & disable
    const enableRes = runFk(["ext", "enable", "sample-ext", "--data-dir", dataDir, "--json"]);
    expect(enableRes.status, enableRes.stderr).toBe(0);
    expect((JSON.parse(enableRes.stdout) as { enabled: boolean }).enabled).toBe(true);

    const disableRes = runFk(["ext", "disable", "sample-ext", "--data-dir", dataDir, "--json"]);
    expect(disableRes.status, disableRes.stderr).toBe(0);
    expect((JSON.parse(disableRes.stdout) as { enabled: boolean }).enabled).toBe(false);

    // 8. uninstall
    const uninstallRes = runFk(["ext", "uninstall", "sample-ext", "--data-dir", dataDir, "--json"]);
    expect(uninstallRes.status, uninstallRes.stderr).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "extensions", "sample-ext"))).toBe(false);

    const listAfter = runFk(["ext", "list", "--data-dir", dataDir, "--json"]);
    expect(listAfter.status).toBe(0);
    expect((JSON.parse(listAfter.stdout) as { extensions: unknown[] }).extensions).toEqual([]);
  });

  it("rejects symlinked files on install, flags corrupt registry & symlink escapes in doctor, and uninstalls symlinks safely", () => {
    const dataDir = makeTmpDir("pf-ext-sym-data-");
    const outsideDir = makeTmpDir("pf-ext-outside-");
    const secretFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretFile, "TOP-SECRET", "utf8");

    const badSrc = path.join(makeTmpDir("pf-ext-bad-src-"), "bad-ext");
    writePanelExtension(badSrc, "bad-ext");
    fs.symlinkSync(secretFile, path.join(badSrc, "panel", "leak.txt"));

    const installRes = runFk(["ext", "install", badSrc, "--approve", "--data-dir", dataDir]);
    expect(installRes.status).not.toBe(0);
    expect(installRes.stderr).toMatch(/symlink/i);

    // Plant a symlink directory in extensions/ and verify uninstall removes ONLY the symlink.
    const extRoot = path.join(dataDir, "extensions");
    fs.mkdirSync(extRoot, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(extRoot, "evil-link"));

    const docSym = runFk(["ext", "doctor", "--data-dir", dataDir, "--json"]);
    expect(docSym.status).not.toBe(0);
    const docSymJson = JSON.parse(docSym.stdout) as {
      ok: boolean;
      issues: { code: string; extensionId?: string }[];
    };
    expect(docSymJson.ok).toBe(false);
    expect(docSymJson.issues.some((i) => i.code === "symlink_escape")).toBe(true);

    const unRes = runFk(["ext", "uninstall", "evil-link", "--data-dir", dataDir]);
    expect(unRes.status, unRes.stderr).toBe(0);
    expect(fs.existsSync(secretFile)).toBe(true);

    // Corrupt registry.json fails closed in doctor.
    fs.writeFileSync(path.join(extRoot, "registry.json"), "{broken json", "utf8");
    const docCorrupt = runFk(["ext", "doctor", "--data-dir", dataDir, "--json"]);
    expect(docCorrupt.status).not.toBe(0);
    const docCorruptJson = JSON.parse(docCorrupt.stdout) as {
      registryOk: boolean;
      issues: { code: string }[];
    };
    expect(docCorruptJson.registryOk).toBe(false);
    expect(docCorruptJson.issues.some((i) => i.code === "corrupt_registry")).toBe(true);
  });

  it("loads a scaffolded fk ext init starter outside the repo with zero errors", async () => {
    const outsideBase = makeTmpDir("pf-ext-standalone-");
    const srcDir = path.join(outsideBase, "starter-src");
    const dataDir = path.join(outsideBase, "data");

    const initRes = runFk(["ext", "init", "starter-ext", "--dir", srcDir, "--json"]);
    expect(initRes.status, initRes.stderr).toBe(0);

    const installRes = runFk([
      "ext",
      "install",
      srcDir,
      "--approve",
      "--data-dir",
      dataDir,
      "--json",
    ]);
    expect(installRes.status, installRes.stderr).toBe(0);

    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "mock",
        mcpUrl: "http://127.0.0.1:0/mcp",
      }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    try {
      const loaded = await loadExternalExtensions(host, { dataDir });
      expect(loaded.loaded).toEqual(["starter-ext"]);
      expect(loaded.errors).toEqual([]);
      expect(loaded.skipped).toEqual([]);
    } finally {
      await host.stopAll();
      store.close();
    }
  });

  it("rolls back upgraded directory when registry write fails and leaves old version + approval intact", () => {
    const dataDir = makeTmpDir("pf-ext-rollback-data-");
    const v1Src = path.join(makeTmpDir("pf-ext-v1-"), "demo-panel");
    const v2Src = path.join(makeTmpDir("pf-ext-v2-"), "demo-panel");
    writePanelExtension(v1Src, "demo-panel");
    writePanelExtension(v2Src, "demo-panel");
    const v2ManifestPath = path.join(v2Src, "pitchfork.json");
    const v2Manifest = JSON.parse(fs.readFileSync(v2ManifestPath, "utf8")) as { version: string };
    v2Manifest.version = "2.0.0";
    fs.writeFileSync(v2ManifestPath, JSON.stringify(v2Manifest, null, 2), "utf8");

    installLocalExtension({ dataDir, sourceDir: v1Src, approve: true });

    expect(() =>
      installLocalExtension({
        dataDir,
        sourceDir: v2Src,
        approve: true,
        writeRegistry: () => {
          throw new Error("simulated disk full");
        },
      }),
    ).toThrow(/simulated disk full/);

    const installedManifest = JSON.parse(
      fs.readFileSync(path.join(dataDir, "extensions", "demo-panel", "pitchfork.json"), "utf8"),
    ) as { version: string };
    expect(installedManifest.version).toBe("1.0.0");

    const reg = JSON.parse(
      fs.readFileSync(path.join(dataDir, "extensions", "registry.json"), "utf8"),
    ) as { extensions: { id: string; version: string; approved: boolean }[] };
    expect(reg.extensions).toHaveLength(1);
    expect(reg.extensions[0]?.version).toBe("1.0.0");
    expect(reg.extensions[0]?.approved).toBe(true);
  });

  it("rejects symlinked extensions root on uninstall and rejects --server on local-only commands", () => {
    const dataDir = makeTmpDir("pf-ext-symroot-");
    const outsideDir = makeTmpDir("pf-ext-symroot-target-");
    const sentinel = path.join(outsideDir, "demo-panel");
    fs.mkdirSync(sentinel, { recursive: true });
    fs.writeFileSync(path.join(sentinel, "keep.txt"), "keep", "utf8");
    fs.symlinkSync(outsideDir, path.join(dataDir, "extensions"));

    expect(() => uninstallExtension(dataDir, "demo-panel")).toThrow(/symlink/i);
    expect(() => setInstalledExtensionEnabled(dataDir, "demo-panel", false)).toThrow(/symlink/i);
    expect(fs.existsSync(path.join(sentinel, "keep.txt"))).toBe(true);

    // Put a real approved registry.json + extension inside the symlink target; doctor/list/daemon MUST refuse it.
    const extSrc = path.join(makeTmpDir("pf-ext-symroot-src-"), "demo-panel");
    writePanelExtension(extSrc, "demo-panel");
    fs.cpSync(extSrc, sentinel, { recursive: true });
    const outsideRegPath = path.join(outsideDir, "registry.json");
    const origOutsideReg = JSON.stringify(
      {
        extensions: [
          {
            id: "demo-panel",
            version: "1.0.0",
            enabled: true,
            approved: true,
            approvedCapabilities: ["ui:web-panel", "ui:slots"],
          },
        ],
      },
      null,
      2,
    );
    fs.writeFileSync(outsideRegPath, origOutsideReg, "utf8");

    const docReport = runExtensionDoctor(dataDir);
    expect(docReport.ok).toBe(false);
    expect(docReport.registryOk).toBe(false);
    expect(docReport.issues.some((i) => i.code === "symlink_escape")).toBe(true);

    const docCli = runFk(["ext", "doctor", "--data-dir", dataDir, "--json"]);
    expect(docCli.status).not.toBe(0);
    expect((JSON.parse(docCli.stdout) as { ok: boolean }).ok).toBe(false);

    const listCli = runFk(["ext", "list", "--data-dir", dataDir, "--json"]);
    expect(listCli.status).toBe(0);
    expect(
      (JSON.parse(listCli.stdout) as { registryOk: boolean; extensions: unknown[] }).registryOk,
    ).toBe(false);

    // Ensure registry.json outside dataDir was NOT modified by rejected CLI/enable/disable calls.
    expect(fs.readFileSync(outsideRegPath, "utf8")).toBe(origOutsideReg);

    // Even when external registry.json is malformed, install and approve MUST fail with the symlink error, never JSON parse error.
    fs.writeFileSync(outsideRegPath, "{broken", "utf8");
    expect(() => installLocalExtension({ dataDir, sourceDir: extSrc, approve: true })).toThrow(
      /symlink/i,
    );
    expect(() => approveInstalledExtension(dataDir, "demo-panel")).toThrow(/symlink/i);
    expect(() => setInstalledExtensionEnabled(dataDir, "demo-panel", false)).toThrow(/symlink/i);
    expect(fs.readFileSync(outsideRegPath, "utf8")).toBe("{broken");

    for (const localArgs of [
      ["--server", "remote", "ext", "init", "foo"],
      ["--server", "remote", "ext", "install", outsideDir],
      ["--server", "remote", "ext", "uninstall", "demo-panel"],
      ["--server", "remote", "ext", "doctor"],
    ]) {
      const res = runFk(localArgs);
      expect(res.status, `expected non-zero for ${localArgs.join(" ")}`).not.toBe(0);
      expect(res.stderr).toMatch(/local files|--server/i);
    }
  });

  it("refuses symlinked extensions root on daemon startup, disable, and reload without touching target registry.json", async () => {
    const dataDir = makeTmpDir("pf-ext-symroot-daemon-");
    const outsideDir = makeTmpDir("pf-ext-symroot-ext-");
    const targetExt = path.join(outsideDir, "demo-panel");
    writePanelExtension(targetExt, "demo-panel");
    const outsideRegPath = path.join(outsideDir, "registry.json");
    const origOutsideReg = JSON.stringify(
      {
        extensions: [
          {
            id: "demo-panel",
            version: "1.0.0",
            enabled: true,
            approved: true,
            approvedCapabilities: ["ui:web-panel", "ui:slots"],
          },
        ],
      },
      null,
      2,
    );
    fs.writeFileSync(outsideRegPath, origOutsideReg, "utf8");
    fs.symlinkSync(outsideDir, path.join(dataDir, "extensions"));

    const daemon = await makeDaemon(dataDir);
    const authHeaders = {
      Authorization: "Bearer ext-cli-test-token",
      "Content-Type": "application/json",
    };
    try {
      const listRes = await fetch(`${daemon.baseUrl}/api/v1/extensions`, { headers: authHeaders });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        registryOk: boolean;
        extensions: { id: string; loaded: boolean }[];
      };
      expect(listBody.registryOk).toBe(false);
      expect(listBody.extensions).toHaveLength(0);

      const disableRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/disable`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(disableRes.status).toBe(403);

      const reloadRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/reload`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(reloadRes.status).toBe(403);

      // Confirm outside registry.json was never touched.
      expect(fs.readFileSync(outsideRegPath, "utf8")).toBe(origOutsideReg);
    } finally {
      await daemon.close();
    }
  });

  it("serializes concurrent extension mutations per host", async () => {
    const dataDir = makeTmpDir("pf-ext-serial-");
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "mock",
        mcpUrl: "http://127.0.0.1:0/mcp",
      }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir });
    const trace: string[] = [];
    try {
      await Promise.all([
        runSerializedExtensionMutation(host, async () => {
          trace.push("a:start");
          await new Promise((r) => setTimeout(r, 25));
          trace.push("a:end");
        }),
        runSerializedExtensionMutation(host, async () => {
          trace.push("b:start");
          await new Promise((r) => setTimeout(r, 10));
          trace.push("b:end");
        }),
        runSerializedExtensionMutation(host, async () => {
          trace.push("c:start");
          trace.push("c:end");
        }),
      ]);
      expect(trace).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
    } finally {
      await host.stopAll();
      store.close();
    }
  });
});

describe("daemon loadExternalExtensions, /api/v1/extensions*, and CSP panel assets", () => {
  it("loads zero external extensions on corrupt registry.json without crashing fkd", async () => {
    const dataDir = makeTmpDir("pf-ext-corrupt-daemon-");
    const validSrc = path.join(makeTmpDir("pf-ext-valid-src-"), "demo-panel");
    writePanelExtension(validSrc, "demo-panel");
    expect(runFk(["ext", "install", validSrc, "--approve", "--data-dir", dataDir]).status).toBe(0);

    // Corrupt registry.json
    fs.writeFileSync(path.join(dataDir, "extensions", "registry.json"), "{bad", "utf8");

    const daemon = await makeDaemon(dataDir);
    try {
      const res = await fetch(`${daemon.baseUrl}/api/v1/extensions`, {
        headers: { Authorization: "Bearer ext-cli-test-token" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        registryOk: boolean;
        registryError?: string;
        extensions: { id: string; loaded: boolean }[];
      };
      expect(body.registryOk).toBe(false);
      expect(body.registryError).toBeTruthy();
      expect(body.extensions.filter((e) => e.loaded)).toHaveLength(0);
    } finally {
      await daemon.close();
    }
  });

  it("enforces auth, approve/enable/disable lifecycle, isolation of broken extensions, strict CSP headers, and traversal rejection", async () => {
    const dataDir = makeTmpDir("pf-ext-http-data-");
    const outsideDir = makeTmpDir("pf-ext-http-outside-");
    const secretFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(secretFile, "NEVER-SERVE-THIS", "utf8");

    const panelSrc = path.join(makeTmpDir("pf-ext-panel-src-"), "demo-panel");
    writePanelExtension(panelSrc, "demo-panel");
    // Install unapproved first!
    expect(runFk(["ext", "install", panelSrc, "--data-dir", dataDir]).status).toBe(0);

    // Also add a broken extension dir that throws during setup; must NOT crash fkd.
    const brokenDir = path.join(dataDir, "extensions", "broken-ext");
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(
      path.join(brokenDir, "pitchfork.json"),
      JSON.stringify({
        id: "broken-ext",
        name: "Broken",
        version: "0.1.0",
        description: "Throws in setup",
        entry: "index.mjs",
        capabilities: [],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(brokenDir, "index.mjs"),
      'export default { id: "broken-ext", name: "Broken", version: "0.1.0", description: "x", setup() { throw new Error("boom"); } };',
      "utf8",
    );
    const regPath = path.join(dataDir, "extensions", "registry.json");
    const reg = JSON.parse(fs.readFileSync(regPath, "utf8")) as {
      extensions: Record<string, unknown>[];
    };
    reg.extensions.push({
      id: "broken-ext",
      version: "0.1.0",
      enabled: true,
      approved: true,
      approvedCapabilities: [],
      approvedHash: computeExtensionDigest(brokenDir),
    });
    fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), "utf8");

    const daemon = await makeDaemon(dataDir);
    const authHeaders = {
      Authorization: "Bearer ext-cli-test-token",
      "Content-Type": "application/json",
    };

    try {
      // Unauthenticated requests MUST return 401.
      expect((await fetch(`${daemon.baseUrl}/api/v1/extensions`)).status).toBe(401);
      expect(
        (await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/approve`, { method: "POST" }))
          .status,
      ).toBe(401);
      // Unauthenticated, cross-origin, and non-GET requests on panel routes MUST include all 4 security headers.
      const unauthPanel = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main`);
      expect(unauthPanel.status).toBe(401);
      expect(unauthPanel.headers.get("content-security-policy")).toBe(PANEL_CSP);
      expect(unauthPanel.headers.get("x-content-type-options")).toBe("nosniff");
      expect(unauthPanel.headers.get("referrer-policy")).toBe("no-referrer");
      expect(unauthPanel.headers.get("cache-control")).toBe("no-store");

      const badOriginPanel = await fetch(
        `${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main`,
        {
          headers: {
            Authorization: "Bearer ext-cli-test-token",
            Origin: "https://evil.example.com",
          },
        },
      );
      expect(badOriginPanel.status).toBe(403);
      expect(badOriginPanel.headers.get("content-security-policy")).toBe(PANEL_CSP);
      expect(badOriginPanel.headers.get("x-content-type-options")).toBe("nosniff");
      expect(badOriginPanel.headers.get("referrer-policy")).toBe("no-referrer");
      expect(badOriginPanel.headers.get("cache-control")).toBe("no-store");

      const postPanel = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(postPanel.status).toBe(405);
      expect(postPanel.headers.get("content-security-policy")).toBe(PANEL_CSP);
      expect(postPanel.headers.get("x-content-type-options")).toBe("nosniff");
      expect(postPanel.headers.get("referrer-policy")).toBe("no-referrer");
      expect(postPanel.headers.get("cache-control")).toBe("no-store");

      // Initially demo-panel is discovered but unapproved (NOT loaded); broken-ext failed without crashing.
      const listBefore = (await (
        await fetch(`${daemon.baseUrl}/api/v1/extensions`, { headers: authHeaders })
      ).json()) as {
        extensions: {
          id: string;
          loaded: boolean;
          approved: boolean;
          status: string;
          loadError?: string;
        }[];
      };
      const demoBefore = listBefore.extensions.find((e) => e.id === "demo-panel")!;
      expect(demoBefore.loaded).toBe(false);
      expect(demoBefore.approved).toBe(false);
      expect(demoBefore.status).toBe("unapproved");

      const brokenEntry = listBefore.extensions.find((e) => e.id === "broken-ext")!;
      expect(brokenEntry.loaded).toBe(false);
      expect(brokenEntry.loadError).toMatch(/boom/);

      // Enable before approve MUST return 409 and NOT load or auto-approve.
      const enUnapproved = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/enable`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(enUnapproved.status).toBe(409);
      const enUnapprovedBody = (await enUnapproved.json()) as {
        loaded: boolean;
        approved: boolean;
        reason: string;
      };
      expect(enUnapprovedBody.loaded).toBe(false);
      expect(enUnapprovedBody.approved).toBe(false);
      expect(enUnapprovedBody.reason).toBe("unapproved");

      // Approve loads demo-panel cleanly and exposes its contributions.
      const approveRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/approve`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(approveRes.status).toBe(200);
      const approveBody = (await approveRes.json()) as {
        ok: boolean;
        approved: boolean;
        loaded: boolean;
      };
      expect(approveBody.ok).toBe(true);
      expect(approveBody.approved).toBe(true);
      expect(approveBody.loaded).toBe(true);

      const listLoaded = (await (
        await fetch(`${daemon.baseUrl}/api/v1/extensions`, { headers: authHeaders })
      ).json()) as {
        extensions: {
          id: string;
          loaded: boolean;
          panels: { id: string }[];
          views: { id: string }[];
          commands: { name: string }[];
        }[];
      };
      const demoLoaded = listLoaded.extensions.find((e) => e.id === "demo-panel")!;
      expect(demoLoaded.loaded).toBe(true);
      expect(demoLoaded.panels.map((p) => p.id)).toEqual(["main"]);
      expect(demoLoaded.views.map((v) => v.id)).toEqual(["summary"]);
      expect(demoLoaded.commands.map((c) => c.name)).toEqual(["demo-panel"]);

      // Panel HTML asset serves with exact strict CSP headers.
      const htmlRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main`, {
        headers: { Authorization: "Bearer ext-cli-test-token" },
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-security-policy")).toBe(PANEL_CSP);
      expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");
      expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await htmlRes.text()).toContain("<h1>Demo</h1>");

      // Sibling JS asset serves with JS MIME + strict CSP.
      const jsRes = await fetch(
        `${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main/app.js`,
        { headers: { Authorization: "Bearer ext-cli-test-token" } },
      );
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(jsRes.headers.get("content-security-policy")).toBe(PANEL_CSP);

      // Unknown extension falls back to application/octet-stream + attachment.
      const rawRes = await fetch(
        `${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main/raw.unknownext`,
        { headers: { Authorization: "Bearer ext-cli-test-token" } },
      );
      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get("content-type")).toBe("application/octet-stream");
      expect(rawRes.headers.get("content-disposition")).toBe("attachment");

      // Traversal & symlink escape rejections (400/403/404, never leaks secret!).
      const plantSymlink = path.join(dataDir, "extensions", "demo-panel", "panel", "escape.txt");
      fs.symlinkSync(secretFile, plantSymlink);

      for (const badPath of [
        "/api/v1/extensions/demo-panel/panels/main/..%2f..%2fregistry.json",
        "/api/v1/extensions/demo-panel/panels/main/%2e%2e/index.mjs",
        "/api/v1/extensions/demo-panel/panels/main/..%5cindex.mjs",
        "/api/v1/extensions/demo-panel/panels/main/../../etc/passwd",
        "/api/v1/extensions/demo-panel/panels/main/escape.txt",
        "/api/v1/extensions/demo-panel/panels/main/missing.js",
      ]) {
        const res = await fetch(`${daemon.baseUrl}${badPath}`, {
          headers: { Authorization: "Bearer ext-cli-test-token" },
        });
        expect([400, 403, 404], `bad status for ${badPath}: ${res.status}`).toContain(res.status);
        const text = await res.text();
        expect(text).not.toContain("NEVER-SERVE-THIS");
      }
      // Clean up the planted escaping symlink before testing normal disable/re-enable lifecycle.
      fs.unlinkSync(plantSymlink);

      // Disable unloads cleanly (panel returns 404, approved stays true).
      const disableRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/disable`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(disableRes.status).toBe(200);
      expect((await disableRes.json()) as { unloaded: boolean; approved: boolean }).toMatchObject({
        unloaded: true,
        approved: true,
      });
      expect(
        (
          await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/panels/main`, {
            headers: { Authorization: "Bearer ext-cli-test-token" },
          })
        ).status,
      ).toBe(404);

      // Re-enable reloads cleanly since it is still approved.
      const reEnable = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/enable`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(reEnable.status).toBe(200);
      expect((await reEnable.json()) as { loaded: boolean }).toMatchObject({ loaded: true });

      // Reload uses manifest-only loadExternalExtensions (unmanifested .mjs is ignored).
      fs.writeFileSync(
        path.join(dataDir, "extensions", "legacy-bare.mjs"),
        'export default { id: "legacy-bare", name: "Legacy", version: "1.0.0", description: "x", setup() {} };',
        "utf8",
      );
      const reloadRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/reload`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(reloadRes.status).toBe(200);
      const reloadBody = (await reloadRes.json()) as { loaded: string[]; unloaded: string[] };
      expect(reloadBody.loaded).toEqual(["demo-panel"]);
      expect(reloadBody.loaded).not.toContain("legacy-bare");

      // Concurrent enable/disable calls serialize cleanly so runtime matches registry.json.
      await Promise.all([
        fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/disable`, {
          method: "POST",
          headers: authHeaders,
          body: "{}",
        }),
        fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/enable`, {
          method: "POST",
          headers: authHeaders,
          body: "{}",
        }),
        fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/disable`, {
          method: "POST",
          headers: authHeaders,
          body: "{}",
        }),
      ]);
      const regFinal = JSON.parse(
        fs.readFileSync(path.join(dataDir, "extensions", "registry.json"), "utf8"),
      ) as { extensions: { id: string; enabled: boolean }[] };
      const finalEnabled = regFinal.extensions.find((e) => e.id === "demo-panel")!.enabled;
      const listFinal = (await (
        await fetch(`${daemon.baseUrl}/api/v1/extensions`, { headers: authHeaders })
      ).json()) as { extensions: { id: string; loaded: boolean }[] };
      expect(listFinal.extensions.find((e) => e.id === "demo-panel")!.loaded).toBe(finalEnabled);

      // Simulate capability escalation in manifest -> enable MUST return 409 fail-closed!
      const manifestFile = path.join(dataDir, "extensions", "demo-panel", "pitchfork.json");
      const m = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { capabilities: string[] };
      m.capabilities.push("secrets:request");
      fs.writeFileSync(manifestFile, JSON.stringify(m, null, 2), "utf8");

      const escalatedRes = await fetch(`${daemon.baseUrl}/api/v1/extensions/demo-panel/enable`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      expect(escalatedRes.status).toBe(409);
      const escBody = (await escalatedRes.json()) as { loaded: boolean; error: string };
      expect(escBody.loaded).toBe(false);
      expect(escBody.error).toMatch(/capability escalation/i);
    } finally {
      await daemon.close();
    }
  });
});
