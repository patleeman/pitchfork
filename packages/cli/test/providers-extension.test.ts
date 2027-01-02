import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBuiltinProvidersExtension,
  ProviderCatalogService,
} from "../src/extensions/providers.js";
import { handleProviderRoutes } from "../src/routes/providers.js";
import { SettingsStore } from "../src/settings.js";

const dirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-cli-providers-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("built-in providers extension & HTTP routes", () => {
  it("registers built-in providers through ExtensionHost and serves catalog/updates/install/update routes", async () => {
    const dataDir = makeTmpDir();
    const binDir = path.join(dataDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    // Create fake installed `codex` binary so PATH detection finds it cleanly.
    const fakeCodex = path.join(binDir, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex 0.175.0'\n", { mode: 0o755 });

    const settings = new SettingsStore(dataDir);
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: { defaultProvider: "codex" },
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir, settings });

    const detectOptions = {
      env: { PATH: binDir },
      includeStandardDirs: false,
    };

    const recordedRuns: { command: string; args: readonly string[] }[] = [];
    const service = new ProviderCatalogService({
      dataDir,
      settings,
      detectOptions,
      fetcher: async (url) => {
        if (url.includes("registry.npmjs.org")) {
          return {
            ok: true,
            text: async () => JSON.stringify({ version: "0.180.0" }),
          };
        }
        return { ok: false, text: async () => "" };
      },
      runner: async (command, args) => {
        if (args[0] === "--version") {
          return { ok: true, stdout: "codex 0.175.0\n", stderr: "" };
        }
        recordedRuns.push({ command, args });
        return { ok: true, stdout: "ok\n", stderr: "" };
      },
      hasRegisteredProvider: (id) => providers.has(id),
      onRegisterAdapter: (adapter) => {
        if (!providers.has(adapter.id())) providers.register(adapter);
      },
    });

    await host.register(
      createBuiltinProvidersExtension({
        service,
        detectOptions,
        getProviderSettings: () => settings.read().providers ?? {},
        hasRegisteredProvider: (id) => providers.has(id),
      }),
    );

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void handleProviderRoutes(
        { catalog: service },
        req.method || "GET",
        url.pathname,
        url,
        req,
        res,
      ).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Built-in providers registered through ExtensionHost.
      const contrib = host.listContributions("providers")[0];
      expect(contrib?.providers).toContain("codex");
      expect(contrib?.providers).toContain("claude-code");
      expect(contrib?.providers).toContain("pi");
      expect(contrib?.providers).toContain("opencode");
      expect(contrib?.providers).toContain("antigravity");
      expect(contrib?.providers).toContain("acp");

      // Catalog route returns native + 46+ ACP entries.
      const catRes = await fetch(`${base}/api/v1/providers/catalog`);
      expect(catRes.status).toBe(200);
      const cat = (await catRes.json()) as { providers: { id: string; installed: boolean }[] };
      expect(cat.providers.length).toBeGreaterThanOrEqual(45);
      expect(cat.providers.find((p) => p.id === "codex")?.installed).toBe(true);

      // Registry alias works with search query.
      const regRes = await fetch(`${base}/api/v1/providers/registry?q=gemini`);
      expect(regRes.status).toBe(200);
      const reg = (await regRes.json()) as { providers: { id: string }[] };
      expect(reg.providers.some((p) => p.id === "gemini")).toBe(true);

      // Updates route detects codex update when wait=1.
      const updRes = await fetch(`${base}/api/v1/providers/updates?refresh=1&wait=1`);
      expect(updRes.status).toBe(200);
      const upd = (await updRes.json()) as {
        updateCount: number;
        updates: { providerId: string; latestVersion: string }[];
      };
      expect(upd.updateCount).toBe(1);
      expect(upd.updates[0]?.providerId).toBe("codex");
      expect(upd.updates[0]?.latestVersion).toBe("0.180.0");

      // Rejects invalid & unknown IDs.
      expect(
        (await fetch(`${base}/api/v1/providers/bad%20id/install`, { method: "POST" })).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/api/v1/providers/does-not-exist/install`, { method: "POST" })).status,
      ).toBe(404);

      // Manual install returns 422 with copyable agent prompt.
      const manualRes = await fetch(`${base}/api/v1/providers/antigravity/install`, {
        method: "POST",
      });
      expect(manualRes.status).toBe(422);
      const manualBody = (await manualRes.json()) as {
        manualRequired: boolean;
        agentPrompt: string;
      };
      expect(manualBody.manualRequired).toBe(true);
      expect(manualBody.agentPrompt).toContain("Install Antigravity");

      // Automatable update runs fixed-argv npm command.
      const okUpd = await fetch(`${base}/api/v1/providers/codex/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(okUpd.status).toBe(200);
      expect(recordedRuns[0]).toEqual({
        command: "npm",
        args: ["install", "-g", "--no-audit", "--no-fund", "--", "@openai/codex@latest"],
      });

      // Rejects non-boolean dryRun with HTTP 400.
      const badDryRun = await fetch(`${base}/api/v1/providers/codex/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dryRun: "yes" }),
      });
      expect(badDryRun.status).toBe(400);

      // CLI command `providers` works cleanly and rejects ambiguous/unknown update flags.
      const listCmd = await host.runCommand("providers", "providers", ["list"]);
      expect(listCmd.ok).toBe(true);
      expect(listCmd.output).toContain("codex");
      const browseCmd = await host.runCommand("providers", "providers", [
        "browse",
        "--q",
        "auggie",
      ]);
      expect(browseCmd.ok).toBe(true);
      expect(browseCmd.output).toContain("auggie");
      const dryInstall = await host.runCommand("providers", "providers", [
        "install",
        "gemini",
        "--dry-run",
      ]);
      expect(dryInstall.ok).toBe(true);
      expect(dryInstall.output).toContain("Would run: npm install -g");
      const bareUpdate = await host.runCommand("providers", "providers", ["update"]);
      expect(bareUpdate.ok).toBe(false);
      expect(bareUpdate.output).toContain("--all");
      const badFlagUpdate = await host.runCommand("providers", "providers", ["update", "--bogus"]);
      expect(badFlagUpdate.ok).toBe(false);
      expect(badFlagUpdate.output).toContain("Unknown flag");
    } finally {
      server.close();
      await host.stopAll();
      store.ledger.close();
    }
  });

  it("does not report npx/uvx runners as installed ACP agents, owns live installs, and returns 409 when busy", async () => {
    const dataDir = makeTmpDir();
    const binDir = path.join(dataDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "npx"), "#!/bin/sh\necho '10.9.0'\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "uvx"), "#!/bin/sh\necho '0.6.0'\n", { mode: 0o755 });

    const settings = new SettingsStore(dataDir);
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: { defaultProvider: "codex" },
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir, settings });

    const detectOptions = { env: { PATH: binDir }, includeStandardDirs: false };
    const probedBinaries: string[] = [];
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((r) => {
      releaseInstall = r;
    });

    const service = new ProviderCatalogService({
      dataDir,
      settings,
      detectOptions,
      offline: true,
      runner: async (cmd, args) => {
        if (args[0] === "--version") {
          probedBinaries.push(cmd);
          return { ok: true, stdout: "9.9.9\n", stderr: "" };
        }
        await installGate;
        return { ok: true, stdout: "installed\n", stderr: "" };
      },
      hasRegisteredProvider: (id) => providers.has(id),
    });

    await host.register(
      createBuiltinProvidersExtension({
        service,
        detectOptions,
        getProviderSettings: () => settings.read().providers ?? {},
        hasRegisteredProvider: (id) => providers.has(id),
      }),
    );

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void handleProviderRoutes(
        { catalog: service },
        req.method || "GET",
        url.pathname,
        url,
        req,
        res,
      ).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const cat = await service.getCatalog({ probeVersions: true });
      const auggie = cat.providers.find((p) => p.id === "auggie");
      expect(auggie?.installed).toBe(false);
      expect(auggie?.installedVersion).toBeUndefined();
      expect(probedBinaries).toEqual([]);

      const firstPromise = fetch(`${base}/api/v1/providers/auggie/install`, { method: "POST" });
      await new Promise((r) => setTimeout(r, 25));
      const secondRes = await fetch(`${base}/api/v1/providers/auggie/install`, { method: "POST" });
      expect(secondRes.status).toBe(409);

      releaseInstall();
      const firstRes = await firstPromise;
      expect(firstRes.status).toBe(200);

      const contrib = host.listContributions("providers")[0];
      expect(contrib?.providers).toContain("auggie");
    } finally {
      server.close();
      await host.stopAll();
      store.ledger.close();
    }
  });

  it("restores enabled non-snapshot cached ACP registry providers on daemon startup", async () => {
    const dataDir = makeTmpDir();
    const cacheDir = path.join(dataDir, "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(cacheDir, "acp-registry.json"),
      JSON.stringify({
        version: "1.0.0",
        agents: [
          {
            id: "cached-only-acp",
            name: "Cached Only ACP",
            version: "1.0.0",
            distribution: {
              npx: { package: "@example/cached-only-acp@1.0.0", args: ["--acp"] },
            },
          },
        ],
      }),
      "utf8",
    );

    const settings = new SettingsStore(dataDir);
    settings.update({
      providers: {
        "cached-only-acp": { enabled: true },
      },
    });
    const store = openDataStore(dataDir);
    const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: { defaultProvider: "codex" },
    });
    const mcp = new PitchforkMcpServer(runtime);
    const host = new ExtensionHost({ runtime, mcp, dataDir, settings });

    try {
      const service = new ProviderCatalogService({
        dataDir,
        settings,
        offline: true,
        detectOptions: { env: { PATH: "" }, includeStandardDirs: false },
        hasRegisteredProvider: (id) => providers.has(id),
      });
      await host.register(
        createBuiltinProvidersExtension({
          service,
          detectOptions: { env: { PATH: "" }, includeStandardDirs: false },
          getProviderSettings: () => settings.read().providers ?? {},
          hasRegisteredProvider: (id) => providers.has(id),
        }),
      );
      expect(providers.has("cached-only-acp")).toBe(true);
      expect(host.listContributions("providers")[0]?.providers).toContain("cached-only-acp");
    } finally {
      await host.stopAll();
      store.ledger.close();
    }
  });
});
