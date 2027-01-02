import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KNOWN_ACP_AGENTS } from "@pitchfork/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import { createDefaultProviderRegistry } from "../src/server.js";
import { BUILTIN_DEFAULT_PROVIDERS, SettingsStore } from "../src/settings.js";
import * as setupModule from "../src/setup.js";
import {
  detectBestProvider,
  detectInstalledAcpHarnesses,
  detectInstalledHarnesses,
  formatSetupReport,
  runSetup,
  SUPPORTED_ACP_HARNESSES,
  SUPPORTED_HARNESSES,
} from "../src/setup.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-setup-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeBinary(binDir: string, name: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", "utf8");
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function writeFile(filePath: string, content = "placeholder"): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeEnv(
  binDir: string,
  homeDir: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    PATH: binDir,
    HOME: homeDir,
    ...extra,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectInstalledHarnesses", () => {
  it("lists all five registered Pitchfork provider harnesses with exact IDs and binaries", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const report = detectInstalledHarnesses({
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(SUPPORTED_HARNESSES.map((h) => [h.id, h.binary])).toEqual([
      ["claude-code", "claude"],
      ["codex", "codex"],
      ["antigravity", "agy"],
      ["opencode", "opencode"],
      ["pi", "pi"],
    ]);
    expect(SUPPORTED_ACP_HARNESSES.map((h) => [h.id, h.binary])).toEqual([
      ["acp-gemini", "gemini"],
      ["acp-cursor", "cursor-agent"],
      ["acp-grok", "grok"],
      ["acp-copilot", "copilot"],
      ["acp-goose", "goose"],
      ["acp-qwen", "qwen"],
      ["acp-kimi", "kimi"],
      ["acp-mistral", "vibe"],
      ["acp-omp", "omp"],
      ["acp-hermes", "hermes"],
    ]);
    expect(report.harnesses).toHaveLength(15);
    expect(report.harnesses.filter((h) => h.kind === "native")).toHaveLength(5);
    expect(report.harnesses.filter((h) => h.kind === "acp")).toHaveLength(10);
    expect(report.installed).toHaveLength(0);
    expect(report.recommendedProvider).toBeNull();
  });

  it("detects each supported harness individually when only its binary is present", () => {
    for (const spec of SUPPORTED_HARNESSES) {
      const home = makeTempDir();
      const bin = makeTempDir();
      const binPath = makeFakeBinary(bin, spec.binary);
      const report = detectInstalledHarnesses({
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      });
      expect(report.installed.map((h) => h.id)).toEqual([spec.id]);
      expect(report.recommendedProvider).toBe(spec.id);
      const found = report.harnesses.find((h) => h.id === spec.id);
      expect(found).toMatchObject({
        installed: true,
        binaryPath: binPath,
        authPresent: false,
        configPresent: false,
        status: "needs_login",
      });
    }
  });

  it("ranks auth-present ahead of config-only ahead of binary-only", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    // claude-code: binary only
    makeFakeBinary(bin, "claude");
    // codex: config dir only
    makeFakeBinary(bin, "codex");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    // pi: auth file present
    makeFakeBinary(bin, "pi");
    writeFile(path.join(home, ".pi", "agent", "auth.json"), '{"key":"dummy"}');

    const report = detectInstalledHarnesses({
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(report.recommendedProvider).toBe("pi");

    // Adding config dir to claude-code still loses to auth-present pi
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    expect(
      detectBestProvider({
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      }),
    ).toBe("pi");

    // Adding auth file to claude-code breaks the auth-present tie by priority order
    writeFile(path.join(home, ".claude", ".credentials.json"), '{"token":"dummy"}');
    expect(
      detectBestProvider({
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      }),
    ).toBe("claude-code");
  });

  it("breaks ties by priority order when multiple harnesses share the same readiness", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeBinary(bin, "opencode");
    makeFakeBinary(bin, "agy");
    makeFakeBinary(bin, "codex");
    writeFile(path.join(home, ".local", "share", "opencode", "auth.json"), "{}");
    writeFile(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "tok");
    expect(
      detectBestProvider({
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      }),
    ).toBe("antigravity");
  });

  it("treats empty auth files as not authenticated", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeBinary(bin, "codex");
    writeFile(path.join(home, ".codex", "auth.json"), "");
    const report = detectInstalledHarnesses({
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    const codex = report.harnesses.find((h) => h.id === "codex");
    expect(codex?.authPresent).toBe(false);
    expect(codex?.configPresent).toBe(true);
    expect(codex?.status).toBe("configured");
  });

  it("respects custom config dir env overrides and XDG paths", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const customCodex = makeTempDir();
    const xdgConfig = makeTempDir();
    const xdgData = makeTempDir();
    const customPi = makeTempDir();
    const customClaude = makeTempDir();

    makeFakeBinary(bin, "claude");
    makeFakeBinary(bin, "codex");
    makeFakeBinary(bin, "opencode");
    makeFakeBinary(bin, "pi");
    writeFile(path.join(customClaude, ".credentials.json"), "x");
    writeFile(path.join(customCodex, "auth.json"), "x");
    writeFile(path.join(xdgData, "opencode", "auth.json"), "x");
    fs.mkdirSync(path.join(xdgConfig, "opencode"), { recursive: true });
    writeFile(path.join(customPi, "auth.json"), "x");

    const report = detectInstalledHarnesses({
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home, {
        CLAUDE_CONFIG_DIR: customClaude,
        CODEX_HOME: customCodex,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        PI_CODING_AGENT_DIR: customPi,
      }),
    });
    for (const id of ["claude-code", "codex", "opencode", "pi"]) {
      expect(report.harnesses.find((h) => h.id === id)?.status).toBe("ready");
    }
  });

  it("supports injectable which resolver", () => {
    const home = makeTempDir();
    const report = detectInstalledHarnesses({
      homeDir: home,
      env: { HOME: home },
      which: (binary) => (binary === "agy" ? "/custom/bin/agy" : undefined),
    });
    expect(report.recommendedProvider).toBe("antigravity");
    expect(report.harnesses.find((h) => h.id === "antigravity")?.binaryPath).toBe(
      "/custom/bin/agy",
    );
  });

  it("never reads or leaks secret token values from files or env vars", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    const fileSecret = "SUPER_SECRET_FILE_TOKEN_XYZ_987654321";
    const envSecret = "sk-ant-api03-SUPER_SECRET_ENV_TOKEN_123456789";

    makeFakeBinary(bin, "claude");
    makeFakeBinary(bin, "codex");
    writeFile(
      path.join(home, ".claude", ".credentials.json"),
      JSON.stringify({ token: fileSecret }),
    );
    writeFile(path.join(home, ".codex", "auth.json"), JSON.stringify({ apiKey: fileSecret }));

    const result = runSetup({
      dataDir,
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home, {
        ANTHROPIC_API_KEY: envSecret,
        OPENAI_API_KEY: envSecret,
      }),
    });

    const jsonOutput = JSON.stringify(result);
    const textOutput = formatSetupReport(result);
    for (const output of [jsonOutput, textOutput]) {
      expect(output).not.toContain(fileSecret);
      expect(output).not.toContain(envSecret);
    }
    expect(result.harnesses.find((h) => h.id === "claude-code")?.authSignals).toEqual([
      "file:.credentials.json",
      "env:ANTHROPIC_API_KEY",
    ]);
  });
});

describe("runSetup", () => {
  it("writes claude-code to settings.json and passes schema validation", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "claude");
    writeFile(path.join(home, ".claude", ".credentials.json"), "x");

    const result = runSetup({
      dataDir,
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home),
    });

    expect(result.action).toBe("configured");
    expect(result.settingsWritten).toBe(true);
    expect(result.defaultProvider).toBe("claude-code");
    const store = new SettingsStore(dataDir);
    expect(store.read().defaultProvider).toBe("claude-code");
    expect(store.validateRaw(store.read())).toEqual([]);
  });

  it("is idempotent, preserves unrelated settings, and keeps existing defaultProvider unless --force", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "claude");
    writeFile(path.join(home, ".claude", ".credentials.json"), "x");

    const store = new SettingsStore(dataDir);
    store.update({
      defaultProvider: "pi",
      theme: "light",
      runtime: { maxActiveThreads: 8 },
    });

    const kept = runSetup({
      dataDir,
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home),
    });
    expect(kept.action).toBe("kept_existing");
    expect(kept.settingsWritten).toBe(false);
    expect(kept.defaultProvider).toBe("pi");
    expect(kept.recommendedProvider).toBe("claude-code");
    expect(store.read().defaultProvider).toBe("pi");
    expect(store.read().theme).toBe("light");
    expect(store.read().runtime?.maxActiveThreads).toBe(8);

    const updated = runSetup({
      dataDir,
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home),
      force: true,
    });
    expect(updated.action).toBe("updated");
    expect(updated.settingsWritten).toBe(true);
    expect(updated.previousProvider).toBe("pi");
    expect(updated.defaultProvider).toBe("claude-code");
    expect(store.read().defaultProvider).toBe("claude-code");
    expect(store.read().theme).toBe("light");
    expect(store.read().runtime?.maxActiveThreads).toBe(8);
  });

  it("makes zero filesystem writes in --dry-run mode", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = path.join(makeTempDir(), "not-created-yet");
    makeFakeBinary(bin, "opencode");

    const result = runSetup({
      dataDir,
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home),
      dryRun: true,
    });
    expect(result.action).toBe("would_configure");
    expect(result.dryRun).toBe(true);
    expect(result.settingsWritten).toBe(false);
    expect(result.defaultProvider).toBe("opencode");
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(formatSetupReport(result)).toContain("Dry run");
  });

  it("does not write settings.json when no supported harness is installed", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = path.join(makeTempDir(), "empty-data");

    const result = runSetup({
      dataDir,
      homeDir: home,
      includeStandardDirs: false,
      env: makeEnv(bin, home),
    });
    expect(result.action).toBe("no_harness_found");
    expect(result.settingsWritten).toBe(false);
    expect(result.defaultProvider).toBeNull();
    expect(result.recommendedProvider).toBeNull();
    expect(fs.existsSync(dataDir)).toBe(false);
  });
});

describe("loadDaemonConfig auto-detection precedence", () => {
  it("auto-detects installed harness when unset and falls back to codex when none exist", () => {
    const prevPath = process.env["PATH"];
    const prevHome = process.env["HOME"];
    const prevProv = process.env["PITCHFORK_DEFAULT_PROVIDER"];
    const prevCodex = process.env["CODEX_HOME"];
    const prevClaude = process.env["CLAUDE_CONFIG_DIR"];
    const prevPi = process.env["PI_CODING_AGENT_DIR"];
    const prevXdgCfg = process.env["XDG_CONFIG_HOME"];
    const prevXdgData = process.env["XDG_DATA_HOME"];
    const prevAnthKey = process.env["ANTHROPIC_API_KEY"];
    const prevAnthTok = process.env["ANTHROPIC_AUTH_TOKEN"];
    const prevOpenaiKey = process.env["OPENAI_API_KEY"];
    const prevOpencodeKey = process.env["OPENCODE_API_KEY"];

    try {
      const home = makeTempDir();
      const bin = makeTempDir();
      const dataDir = makeTempDir();
      process.env["PATH"] = bin;
      process.env["HOME"] = home;
      delete process.env["PITCHFORK_DEFAULT_PROVIDER"];
      delete process.env["CODEX_HOME"];
      delete process.env["CLAUDE_CONFIG_DIR"];
      delete process.env["PI_CODING_AGENT_DIR"];
      delete process.env["ANTHROPIC_API_KEY"];
      delete process.env["ANTHROPIC_AUTH_TOKEN"];
      delete process.env["OPENAI_API_KEY"];
      delete process.env["OPENCODE_API_KEY"];
      process.env["XDG_CONFIG_HOME"] = path.join(home, ".config");
      process.env["XDG_DATA_HOME"] = path.join(home, ".local", "share");

      // Auth-present opencode beats any unconfigured binary in standard dirs
      makeFakeBinary(bin, "opencode");
      writeFile(path.join(home, ".local", "share", "opencode", "auth.json"), "{}");
      expect(loadDaemonConfig({ dataDir }).defaultProvider).toBe("opencode");

      // Empty/whitespace env var should not override auto-detection
      process.env["PITCHFORK_DEFAULT_PROVIDER"] = "   ";
      expect(loadDaemonConfig({ dataDir }).defaultProvider).toBe("opencode");

      // settings.json beats auto-detection
      new SettingsStore(dataDir).update({ defaultProvider: "pi" });
      expect(loadDaemonConfig({ dataDir }).defaultProvider).toBe("pi");

      // PITCHFORK_DEFAULT_PROVIDER beats settings.json
      process.env["PITCHFORK_DEFAULT_PROVIDER"] = "antigravity";
      expect(loadDaemonConfig({ dataDir }).defaultProvider).toBe("antigravity");

      // Explicit override beats everything
      expect(loadDaemonConfig({ dataDir, defaultProvider: "codex" }).defaultProvider).toBe("codex");
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      if (prevProv === undefined) delete process.env["PITCHFORK_DEFAULT_PROVIDER"];
      else process.env["PITCHFORK_DEFAULT_PROVIDER"] = prevProv;
      if (prevCodex === undefined) delete process.env["CODEX_HOME"];
      else process.env["CODEX_HOME"] = prevCodex;
      if (prevClaude === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = prevClaude;
      if (prevPi === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevPi;
      if (prevXdgCfg === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = prevXdgCfg;
      if (prevXdgData === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = prevXdgData;
      if (prevAnthKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = prevAnthKey;
      if (prevAnthTok === undefined) delete process.env["ANTHROPIC_AUTH_TOKEN"];
      else process.env["ANTHROPIC_AUTH_TOKEN"] = prevAnthTok;
      if (prevOpenaiKey === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenaiKey;
      if (prevOpencodeKey === undefined) delete process.env["OPENCODE_API_KEY"];
      else process.env["OPENCODE_API_KEY"] = prevOpencodeKey;
    }
  });
});

describe("ACP harness integration", () => {
  it("fixes acp-copilot description copy in KNOWN_ACP_AGENTS", () => {
    const copilot = KNOWN_ACP_AGENTS.find((entry) => entry.id === "acp-copilot");
    expect(copilot?.description).toBe("GitHub Copilot CLI via ACP.");
  });

  it("allows claude-code, acp, and all KNOWN_ACP_AGENTS IDs in defaultProvider settings", () => {
    const dataDir = makeTempDir();
    const store = new SettingsStore(dataDir);
    const expectedIds = [
      "claude-code",
      "codex",
      "antigravity",
      "pi",
      "opencode",
      "acp",
      ...KNOWN_ACP_AGENTS.map((entry) => entry.id),
    ];
    expect(BUILTIN_DEFAULT_PROVIDERS).toEqual(expectedIds);

    for (const id of ["claude-code", "acp", "acp-gemini", "acp-copilot", "acp-opencode"]) {
      store.update({ defaultProvider: id });
      expect(store.read().defaultProvider).toBe(id);
      expect(store.validateRaw(store.read())).toEqual([]);
    }
  });

  it("ranks native harnesses ahead of ACP harnesses and falls back to ACP before codex", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "gemini");
    makeFakeBinary(bin, "copilot");

    const acpOnly = detectInstalledHarnesses({
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(acpOnly.installed.map((h) => h.id)).toEqual(["acp-gemini", "acp-copilot"]);
    expect(acpOnly.recommendedProvider).toBe("acp-gemini");

    const setupResult = runSetup({
      dataDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(setupResult.defaultProvider).toBe("acp-gemini");
    expect(setupResult.action).toBe("configured");
    expect(formatSetupReport(setupResult)).toContain("Detected ACP harnesses:");
    expect(formatSetupReport(setupResult)).toContain("acp-gemini");
    expect(formatSetupReport(setupResult)).toContain("acp-copilot");

    // Any installed native harness (even binary-only) beats installed ACP harnesses
    makeFakeBinary(bin, "pi");
    expect(
      detectBestProvider({
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      }),
    ).toBe("pi");

    // acp-opencode is excluded from auto-detected ACP harnesses because native opencode exists
    makeFakeBinary(bin, "opencode");
    const acpList = detectInstalledAcpHarnesses({
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(acpList.some((h) => h.id === "acp-opencode")).toBe(false);
  });

  it("registers installed KNOWN_ACP_AGENTS in createDefaultProviderRegistry with explicit settings overrides", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "gemini");
    makeFakeBinary(bin, "copilot");
    makeFakeBinary(bin, "goose");
    makeFakeBinary(bin, "opencode");

    const config = loadDaemonConfig({ dataDir, defaultProvider: "codex" });
    const registry = createDefaultProviderRegistry(config, {
      detectOptions: {
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      },
      providerSettings: {
        "acp-goose": { enabled: false },
        "acp-kimi": { enabled: true },
      },
    });
    const ids = registry.list().map((p) => p.id());

    // Native + generic acp stay registered
    for (const id of ["pi", "codex", "antigravity", "opencode", "claude-code", "acp"]) {
      expect(ids).toContain(id);
    }
    // Installed ACP entries register automatically
    expect(ids).toContain("acp-gemini");
    expect(ids).toContain("acp-copilot");
    // Explicitly disabled installed ACP entry is skipped
    expect(ids).not.toContain("acp-goose");
    // Explicitly enabled uninstalled ACP entry is registered
    expect(ids).toContain("acp-kimi");
    // acp-opencode is skipped unless explicitly enabled
    expect(ids).not.toContain("acp-opencode");

    // Enabling acp-opencode explicitly registers it
    const withAcpOpencode = createDefaultProviderRegistry(config, {
      detectOptions: {
        homeDir: home,
        env: makeEnv(bin, home),
        includeStandardDirs: false,
      },
      providerSettings: {
        "acp-opencode": { enabled: true },
      },
    });
    expect(withAcpOpencode.list().map((p) => p.id())).toContain("acp-opencode");
  });
});

describe("R1 review regression fixes", () => {
  it("fails closed on malformed or non-object settings.json without overwriting it", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeBinary(bin, "claude");

    for (const badContent of ["{ malformed json", '["not-an-object"]', '"plain-string"']) {
      const dataDir = makeTempDir();
      const settingsPath = path.join(dataDir, "settings.json");
      fs.writeFileSync(settingsPath, badContent, "utf8");

      expect(() =>
        runSetup({
          dataDir,
          homeDir: home,
          env: makeEnv(bin, home),
          includeStandardDirs: false,
        }),
      ).toThrow(/Refusing to overwrite/);

      expect(() =>
        runSetup({
          dataDir,
          homeDir: home,
          env: makeEnv(bin, home),
          includeStandardDirs: false,
          dryRun: true,
        }),
      ).toThrow(/Refusing to overwrite/);

      expect(fs.readFileSync(settingsPath, "utf8")).toBe(badContent);
    }
  });

  it("preserves unknown and unrelated top-level keys when updating defaultProvider", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "claude");
    const settingsPath = path.join(dataDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          customExperimentalFlag: true,
          myCustomSection: { nested: [1, 2, 3], label: "keep-me" },
        },
        null,
        2,
      ),
      "utf8",
    );

    const res = runSetup({
      dataDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(res.action).toBe("configured");
    const onDisk = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
    expect(onDisk["defaultProvider"]).toBe("claude-code");
    expect(onDisk["theme"]).toBe("dark");
    expect(onDisk["customExperimentalFlag"]).toBe(true);
    expect(onDisk["myCustomSection"]).toEqual({ nested: [1, 2, 3], label: "keep-me" });
  });

  it("checks auth env vars purely by key presence without ever reading secret values", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    makeFakeBinary(bin, "claude");
    makeFakeBinary(bin, "codex");
    makeFakeBinary(bin, "opencode");

    const baseEnv: Record<string, string> = { PATH: bin, HOME: home };
    const secretKeys = new Set([
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
      "OPENCODE_API_KEY",
    ]);
    for (const key of secretKeys) {
      Object.defineProperty(baseEnv, key, {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error(`SECRET_VALUE_READ:${key}`);
        },
      });
    }
    const envProxy = new Proxy(baseEnv, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && secretKeys.has(prop)) {
          throw new Error(`PROXY_SECRET_GET:${prop}`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const report = detectInstalledHarnesses({
      homeDir: home,
      env: envProxy as NodeJS.ProcessEnv,
      includeStandardDirs: false,
    });
    expect(report.harnesses.find((h) => h.id === "claude-code")?.authSignals).toEqual([
      "env:ANTHROPIC_API_KEY",
      "env:ANTHROPIC_AUTH_TOKEN",
    ]);
    expect(report.harnesses.find((h) => h.id === "codex")?.authSignals).toEqual([
      "env:OPENAI_API_KEY",
    ]);
    expect(report.harnesses.find((h) => h.id === "opencode")?.authSignals).toEqual([
      "env:OPENCODE_API_KEY",
    ]);
  });

  it("never selects or persists an explicitly disabled provider in setup or loadDaemonConfig", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "claude");
    makeFakeBinary(bin, "codex");
    makeFakeBinary(bin, "gemini");
    writeFile(path.join(home, ".claude", ".credentials.json"), "x");

    const settingsPath = path.join(dataDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        providers: {
          "claude-code": { enabled: false },
        },
      }),
      "utf8",
    );

    const setupResult = runSetup({
      dataDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(setupResult.recommendedProvider).toBe("codex");
    expect(setupResult.defaultProvider).toBe("codex");
    expect(new SettingsStore(dataDir).read().defaultProvider).toBe("codex");

    // Disable all installed providers -> no_harness_found, does not overwrite
    const allDisabledDir = makeTempDir();
    fs.writeFileSync(
      path.join(allDisabledDir, "settings.json"),
      JSON.stringify({
        providers: {
          "claude-code": { enabled: false },
          codex: { enabled: false },
          "acp-gemini": { enabled: false },
        },
      }),
      "utf8",
    );
    const noneRes = runSetup({
      dataDir: allDisabledDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(noneRes.action).toBe("no_harness_found");
    expect(noneRes.recommendedProvider).toBeNull();
    expect(noneRes.settingsWritten).toBe(false);

    // loadDaemonConfig auto-detection also skips disabled providers
    const prevPath = process.env["PATH"];
    const prevHome = process.env["HOME"];
    const prevProv = process.env["PITCHFORK_DEFAULT_PROVIDER"];
    const prevClaude = process.env["CLAUDE_CONFIG_DIR"];
    const prevCodex = process.env["CODEX_HOME"];
    const prevAnthKey = process.env["ANTHROPIC_API_KEY"];
    const prevAnthTok = process.env["ANTHROPIC_AUTH_TOKEN"];
    const prevOpenaiKey = process.env["OPENAI_API_KEY"];
    const prevOpencodeKey = process.env["OPENCODE_API_KEY"];
    try {
      const cfgDir = makeTempDir();
      fs.writeFileSync(
        path.join(cfgDir, "settings.json"),
        JSON.stringify({
          providers: {
            "claude-code": { enabled: false },
          },
        }),
        "utf8",
      );
      process.env["PATH"] = bin;
      process.env["HOME"] = home;
      delete process.env["PITCHFORK_DEFAULT_PROVIDER"];
      delete process.env["CLAUDE_CONFIG_DIR"];
      delete process.env["CODEX_HOME"];
      delete process.env["ANTHROPIC_API_KEY"];
      delete process.env["ANTHROPIC_AUTH_TOKEN"];
      delete process.env["OPENAI_API_KEY"];
      delete process.env["OPENCODE_API_KEY"];
      expect(loadDaemonConfig({ dataDir: cfgDir }).defaultProvider).toBe("codex");
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      if (prevProv === undefined) delete process.env["PITCHFORK_DEFAULT_PROVIDER"];
      else process.env["PITCHFORK_DEFAULT_PROVIDER"] = prevProv;
      if (prevClaude === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = prevClaude;
      if (prevCodex === undefined) delete process.env["CODEX_HOME"];
      else process.env["CODEX_HOME"] = prevCodex;
      if (prevAnthKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = prevAnthKey;
      if (prevAnthTok === undefined) delete process.env["ANTHROPIC_AUTH_TOKEN"];
      else process.env["ANTHROPIC_AUTH_TOKEN"] = prevAnthTok;
      if (prevOpenaiKey === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenaiKey;
      if (prevOpencodeKey === undefined) delete process.env["OPENCODE_API_KEY"];
      else process.env["OPENCODE_API_KEY"] = prevOpencodeKey;
    }
  });

  it("rejects missing or flag-like operands for --data-dir without writing to disk", async () => {
    const { spawnSync } = await import("node:child_process");
    const cliBin = path.resolve(import.meta.dirname, "../dist/cli.js");
    const cwd = makeTempDir();
    for (const args of [
      ["setup", "--data-dir", "--dry-run"],
      ["setup", "--data-dir"],
      ["setup", "--data-dir="],
      ["setup", "--data-dir=--dry-run"],
    ]) {
      const res = spawnSync(process.execPath, [cliBin, ...args], {
        cwd,
        encoding: "utf8",
      });
      expect(res.status, args.join(" ")).not.toBe(0);
      expect(res.stderr, args.join(" ")).toContain("Missing directory path for --data-dir");
      expect(fs.existsSync(path.join(cwd, "--dry-run"))).toBe(false);
    }
  });

  it("passes resolved executable path outside PATH into registered ACP adapters", async () => {
    const home = makeTempDir();
    const emptyPathBin = makeTempDir();
    const extraBin = makeTempDir();
    const dataDir = makeTempDir();
    const geminiMarker = path.join(extraBin, "gemini.called");
    const geminiPath = path.join(extraBin, "gemini");
    fs.writeFileSync(
      geminiPath,
      `#!/bin/sh\necho "$@" >> "${geminiMarker}"\necho gemini-fake 1.2.3\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(geminiPath, 0o755);

    const opencodeMarker = path.join(extraBin, "opencode.called");
    const opencodePath = path.join(extraBin, "opencode");
    fs.writeFileSync(
      opencodePath,
      `#!/bin/sh\necho "$@" >> "${opencodeMarker}"\necho opencode-fake 1.0.0\nexit 0\n`,
      "utf8",
    );
    fs.chmodSync(opencodePath, 0o755);

    const config = loadDaemonConfig({ dataDir, defaultProvider: "codex" });
    const registry = createDefaultProviderRegistry(config, {
      detectOptions: {
        homeDir: home,
        env: makeEnv(emptyPathBin, home),
        includeStandardDirs: false,
        extraBinDirs: [extraBin],
      },
      providerSettings: {
        "acp-opencode": { enabled: true },
      },
    });

    const geminiAdapter = registry.get("acp-gemini");
    expect(geminiAdapter).toBeDefined();
    // Calls health() with process.env.PATH unchanged (extraBin is NOT in process.env.PATH).
    // If the resolved absolute path wasn't passed in, health() would return missing_executable.
    const geminiHealth = await geminiAdapter!.health();
    expect(geminiHealth.status).not.toBe("missing_executable");
    expect(fs.existsSync(geminiMarker)).toBe(true);

    const acpOpencodeAdapter = registry.get("acp-opencode");
    expect(acpOpencodeAdapter).toBeDefined();
    const opencodeHealth = await acpOpencodeAdapter!.health();
    expect(opencodeHealth.status).not.toBe("missing_executable");
    expect(fs.existsSync(opencodeMarker)).toBe(true);
  });

  it("replaces an explicitly disabled saved defaultProvider in runSetup without --force", () => {
    const home = makeTempDir();
    const bin = makeTempDir();
    const dataDir = makeTempDir();
    makeFakeBinary(bin, "codex");
    makeFakeBinary(bin, "claude");
    writeFile(path.join(home, ".codex", "auth.json"), "x");

    const settingsPath = path.join(dataDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        defaultProvider: "codex",
        providers: {
          codex: { enabled: false },
        },
      }),
      "utf8",
    );

    const dry = runSetup({
      dataDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
      dryRun: true,
    });
    expect(dry.action).toBe("would_update");
    expect(dry.previousProvider).toBe("codex");
    expect(dry.defaultProvider).toBe("claude-code");
    expect(dry.settingsWritten).toBe(false);

    const updated = runSetup({
      dataDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(updated.action).toBe("updated");
    expect(updated.previousProvider).toBe("codex");
    expect(updated.defaultProvider).toBe("claude-code");
    expect(updated.settingsWritten).toBe(true);
    expect(new SettingsStore(dataDir).read().defaultProvider).toBe("claude-code");

    // Disabled saved default with NO enabled installed harness reports clearly
    const disabledOnlyDir = makeTempDir();
    fs.writeFileSync(
      path.join(disabledOnlyDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "codex",
        providers: {
          codex: { enabled: false },
          "claude-code": { enabled: false },
        },
      }),
      "utf8",
    );
    const noneEnabled = runSetup({
      dataDir: disabledOnlyDir,
      homeDir: home,
      env: makeEnv(bin, home),
      includeStandardDirs: false,
    });
    expect(noneEnabled.action).toBe("no_harness_found");
    expect(noneEnabled.previousProvider).toBe("codex");
    expect(noneEnabled.defaultProvider).toBeNull();
    expect(noneEnabled.settingsWritten).toBe(false);
    expect(formatSetupReport(noneEnabled)).toContain("is disabled");
  });

  it("ignores disabled disk.defaultProvider and disabled codex fallback in loadDaemonConfig", () => {
    const prevPath = process.env["PATH"];
    const prevHome = process.env["HOME"];
    const prevProv = process.env["PITCHFORK_DEFAULT_PROVIDER"];
    const prevClaude = process.env["CLAUDE_CONFIG_DIR"];
    const prevCodex = process.env["CODEX_HOME"];
    const prevPi = process.env["PI_CODING_AGENT_DIR"];
    const prevXdgCfg = process.env["XDG_CONFIG_HOME"];
    const prevXdgData = process.env["XDG_DATA_HOME"];
    const prevAnthKey = process.env["ANTHROPIC_API_KEY"];
    const prevAnthTok = process.env["ANTHROPIC_AUTH_TOKEN"];
    const prevOpenaiKey = process.env["OPENAI_API_KEY"];
    const prevOpencodeKey = process.env["OPENCODE_API_KEY"];

    try {
      const home = makeTempDir();
      const bin = makeTempDir();
      const dataDir = makeTempDir();
      makeFakeBinary(bin, "opencode");
      writeFile(path.join(home, ".local", "share", "opencode", "auth.json"), "{}");

      // disk.defaultProvider is codex, but codex is disabled -> falls through to auto-detect (opencode)
      fs.writeFileSync(
        path.join(dataDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "codex",
          providers: {
            codex: { enabled: false },
          },
        }),
        "utf8",
      );

      process.env["PATH"] = bin;
      process.env["HOME"] = home;
      delete process.env["PITCHFORK_DEFAULT_PROVIDER"];
      delete process.env["CLAUDE_CONFIG_DIR"];
      delete process.env["CODEX_HOME"];
      delete process.env["PI_CODING_AGENT_DIR"];
      process.env["XDG_CONFIG_HOME"] = path.join(home, ".config");
      process.env["XDG_DATA_HOME"] = path.join(home, ".local", "share");
      delete process.env["ANTHROPIC_API_KEY"];
      delete process.env["ANTHROPIC_AUTH_TOKEN"];
      delete process.env["OPENAI_API_KEY"];
      delete process.env["OPENCODE_API_KEY"];

      expect(loadDaemonConfig({ dataDir }).defaultProvider).toBe("opencode");

      // When detectBestProvider returns null and codex is disabled, final fallback skips codex
      const fallbackDir = makeTempDir();
      fs.writeFileSync(
        path.join(fallbackDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "codex",
          providers: {
            codex: { enabled: false },
          },
        }),
        "utf8",
      );
      const spy = vi.spyOn(setupModule, "detectBestProvider").mockReturnValueOnce(null);
      try {
        expect(loadDaemonConfig({ dataDir: fallbackDir }).defaultProvider).toBe("claude-code");
      } finally {
        spy.mockRestore();
      }

      const nextFallbackDir = makeTempDir();
      fs.writeFileSync(
        path.join(nextFallbackDir, "settings.json"),
        JSON.stringify({
          providers: {
            codex: { enabled: false },
            "claude-code": { enabled: false },
          },
        }),
        "utf8",
      );
      const spy2 = vi.spyOn(setupModule, "detectBestProvider").mockReturnValueOnce(null);
      try {
        expect(loadDaemonConfig({ dataDir: nextFallbackDir }).defaultProvider).toBe("antigravity");
      } finally {
        spy2.mockRestore();
      }
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      if (prevProv === undefined) delete process.env["PITCHFORK_DEFAULT_PROVIDER"];
      else process.env["PITCHFORK_DEFAULT_PROVIDER"] = prevProv;
      if (prevClaude === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = prevClaude;
      if (prevCodex === undefined) delete process.env["CODEX_HOME"];
      else process.env["CODEX_HOME"] = prevCodex;
      if (prevPi === undefined) delete process.env["PI_CODING_AGENT_DIR"];
      else process.env["PI_CODING_AGENT_DIR"] = prevPi;
      if (prevXdgCfg === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = prevXdgCfg;
      if (prevXdgData === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = prevXdgData;
      if (prevAnthKey === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = prevAnthKey;
      if (prevAnthTok === undefined) delete process.env["ANTHROPIC_AUTH_TOKEN"];
      else process.env["ANTHROPIC_AUTH_TOKEN"] = prevAnthTok;
      if (prevOpenaiKey === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = prevOpenaiKey;
      if (prevOpencodeKey === undefined) delete process.env["OPENCODE_API_KEY"];
      else process.env["OPENCODE_API_KEY"] = prevOpencodeKey;
    }
  });
});
