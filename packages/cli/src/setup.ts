import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KNOWN_ACP_AGENTS } from "@pitchfork/providers";
import { SettingsStore } from "./settings.js";

export type HarnessKind = "native" | "acp";

export type NativeHarnessId = "claude-code" | "codex" | "antigravity" | "opencode" | "pi";
export type SupportedHarnessId = NativeHarnessId | (string & {});

export interface HarnessSpec {
  readonly id: NativeHarnessId;
  readonly displayName: string;
  readonly binary: string;
  readonly loginCommand: string;
  readonly installUrl: string;
  readonly priority: number;
  readonly resolveConfigDirs: (homeDir: string, env: NodeJS.ProcessEnv) => readonly string[];
  readonly resolveAuthFiles: (homeDir: string, env: NodeJS.ProcessEnv) => readonly string[];
  readonly authEnvVars: readonly string[];
}

export interface AcpHarnessSpec {
  readonly id: string;
  readonly displayName: string;
  readonly binary: string;
  readonly description: string;
  readonly priority: number;
}

export type HarnessStatus = "ready" | "configured" | "needs_login" | "installed" | "not_installed";

export interface DetectedHarness {
  readonly id: string;
  readonly kind: HarnessKind;
  readonly displayName: string;
  readonly binary: string;
  readonly loginCommand: string;
  readonly installUrl: string;
  readonly installed: boolean;
  readonly binaryPath?: string;
  readonly authPresent: boolean;
  readonly configPresent: boolean;
  /** Safe metadata labels describing which presence-only signals matched (never secret values). */
  readonly authSignals: readonly string[];
  readonly status: HarnessStatus;
}

export interface DetectHarnessesOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  /** Defaults to true. Set false in tests to inspect only `env.PATH` (plus `extraBinDirs`). */
  readonly includeStandardDirs?: boolean;
  readonly extraBinDirs?: readonly string[];
  /** Injectable binary resolver for deterministic tests (must not spawn subprocesses). */
  readonly which?: (binary: string, env: NodeJS.ProcessEnv) => string | undefined;
  /** Optional per-provider user settings; entries with `enabled === false` are never recommended. */
  readonly providerSettings?: Readonly<Record<string, { readonly enabled?: boolean }>>;
}

export interface HarnessDetectionReport {
  readonly harnesses: readonly DetectedHarness[];
  readonly installed: readonly DetectedHarness[];
  readonly recommendedProvider: string | null;
}

export interface SetupOptions extends DetectHarnessesOptions {
  readonly dataDir: string;
  readonly auto?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

export type SetupAction =
  | "configured"
  | "updated"
  | "kept_existing"
  | "would_configure"
  | "would_update"
  | "no_harness_found";

export interface SetupResult {
  readonly action: SetupAction;
  readonly dryRun: boolean;
  readonly settingsPath: string;
  readonly previousProvider: string | null;
  readonly defaultProvider: string | null;
  readonly recommendedProvider: string | null;
  readonly settingsWritten: boolean;
  readonly harnesses: readonly DetectedHarness[];
  readonly nextStep: string;
}

function resolveXdgDir(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  envKey: string,
  fallbackSegments: readonly string[],
): string {
  const raw = env[envKey]?.trim();
  if (raw && raw.length > 0) return raw;
  return path.join(homeDir, ...fallbackSegments);
}

/**
 * All native provider adapters registered in `packages/cli/src/server.ts`,
 * ordered by auto-selection priority when readiness tiers tie.
 */
export const SUPPORTED_HARNESSES: readonly HarnessSpec[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    binary: "claude",
    loginCommand: "claude login",
    installUrl: "https://docs.anthropic.com/en/docs/claude-code",
    priority: 0,
    resolveConfigDirs: (home, env) => {
      const override = env["CLAUDE_CONFIG_DIR"]?.trim();
      return [override && override.length > 0 ? override : path.join(home, ".claude")];
    },
    resolveAuthFiles: (home, env) => {
      const override = env["CLAUDE_CONFIG_DIR"]?.trim();
      const dir = override && override.length > 0 ? override : path.join(home, ".claude");
      return [path.join(dir, ".credentials.json"), path.join(dir, "credentials.json")];
    },
    authEnvVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  },
  {
    id: "codex",
    displayName: "Codex",
    binary: "codex",
    loginCommand: "codex login",
    installUrl: "https://developers.openai.com/codex/cli",
    priority: 1,
    resolveConfigDirs: (home, env) => {
      const override = env["CODEX_HOME"]?.trim();
      return [override && override.length > 0 ? override : path.join(home, ".codex")];
    },
    resolveAuthFiles: (home, env) => {
      const override = env["CODEX_HOME"]?.trim();
      const dir = override && override.length > 0 ? override : path.join(home, ".codex");
      return [path.join(dir, "auth.json")];
    },
    authEnvVars: ["OPENAI_API_KEY"],
  },
  {
    id: "antigravity",
    displayName: "Antigravity",
    binary: "agy",
    loginCommand: "agy login",
    installUrl: "https://antigravity.google",
    priority: 2,
    resolveConfigDirs: (home) => [path.join(home, ".gemini", "antigravity-cli")],
    resolveAuthFiles: (home) => [
      path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      path.join(home, ".gemini", "antigravity-cli", "oauth_creds.json"),
      path.join(home, ".gemini", "oauth_creds.json"),
    ],
    authEnvVars: [],
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    binary: "opencode",
    loginCommand: "opencode providers login",
    installUrl: "https://opencode.ai",
    priority: 3,
    resolveConfigDirs: (home, env) => [
      path.join(resolveXdgDir(env, home, "XDG_CONFIG_HOME", [".config"]), "opencode"),
    ],
    resolveAuthFiles: (home, env) => [
      path.join(
        resolveXdgDir(env, home, "XDG_DATA_HOME", [".local", "share"]),
        "opencode",
        "auth.json",
      ),
    ],
    authEnvVars: ["OPENCODE_API_KEY"],
  },
  {
    id: "pi",
    displayName: "Pi",
    binary: "pi",
    loginCommand: "pi --help",
    installUrl: "https://github.com/badlogic/pi-mono",
    priority: 4,
    resolveConfigDirs: (home, env) => {
      const override = env["PI_CODING_AGENT_DIR"]?.trim();
      return [override && override.length > 0 ? override : path.join(home, ".pi", "agent")];
    },
    resolveAuthFiles: (home, env) => {
      const override = env["PI_CODING_AGENT_DIR"]?.trim();
      const dir = override && override.length > 0 ? override : path.join(home, ".pi", "agent");
      return [path.join(dir, "auth.json")];
    },
    authEnvVars: [],
  },
];

/**
 * Built-in ACP harnesses derived from `KNOWN_ACP_AGENTS`.
 * Excludes `acp-opencode` because native `opencode` is already registered and detected directly.
 */
export const SUPPORTED_ACP_HARNESSES: readonly AcpHarnessSpec[] = KNOWN_ACP_AGENTS.filter(
  (entry) => entry.id !== "acp-opencode",
).map((entry, idx) => ({
  id: entry.id,
  displayName: entry.name,
  binary: entry.command.command,
  description: entry.description ?? `${entry.name} via ACP.`,
  priority: SUPPORTED_HARNESSES.length + idx,
}));

function isNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function isExistingDir(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectSearchDirs(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  includeStandardDirs: boolean,
  extraBinDirs: readonly string[],
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const push = (dir: string | undefined): void => {
    const trimmed = dir?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    dirs.push(trimmed);
  };

  const pathValue = env["PATH"] ?? "";
  for (const entry of pathValue.split(path.delimiter)) {
    push(entry);
  }
  for (const entry of extraBinDirs) {
    push(entry);
  }
  if (includeStandardDirs) {
    push(path.join(homeDir, ".local", "bin"));
    push(path.join(homeDir, ".npm-global", "bin"));
    push(path.join(homeDir, ".bun", "bin"));
    push(path.join(homeDir, ".opencode", "bin"));
    push("/opt/homebrew/bin");
    push("/usr/local/bin");
  }
  return dirs;
}

function resolveBinary(
  binary: string,
  searchDirs: readonly string[],
  env: NodeJS.ProcessEnv,
): string | undefined {
  const extensions =
    process.platform === "win32"
      ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((ext) => ext.trim())
          .filter((ext) => ext.length > 0)
      : [""];

  for (const dir of searchDirs) {
    if (
      !binary ||
      binary.startsWith("-") ||
      binary.includes("/") ||
      binary.includes("\\") ||
      binary.includes("..") ||
      binary.includes("\0")
    ) {
      return undefined;
    }
    for (const ext of extensions) {
      const candidate = path.join(dir, ext && !binary.endsWith(ext) ? `${binary}${ext}` : binary);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function readinessRank(harness: DetectedHarness): number {
  if (!harness.installed) return 0;
  if (harness.kind === "acp") return 1;
  if (harness.authPresent) return 4;
  if (harness.configPresent) return 3;
  return 2;
}

function buildResolver(options: DetectHarnessesOptions): {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly findBinary: (binary: string) => string | undefined;
} {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env["HOME"]?.trim() ?? os.homedir();
  const includeStandardDirs = options.includeStandardDirs ?? true;
  const extraBinDirs = options.extraBinDirs ?? [];
  const searchDirs = options.which
    ? []
    : collectSearchDirs(env, homeDir, includeStandardDirs, extraBinDirs);
  const findBinary = options.which
    ? (binary: string) => options.which?.(binary, env)
    : (binary: string) => resolveBinary(binary, searchDirs, env);
  return { env, homeDir, findBinary };
}

/**
 * Resolves a single CLI binary using PATH and optional standard install directories.
 * Never spawns subprocesses.
 */
export function resolveInstalledBinary(
  binary: string,
  options: DetectHarnessesOptions = {},
): string | undefined {
  return buildResolver(options).findBinary(binary);
}

/**
 * Pure filesystem/PATH detector for built-in ACP agents from `KNOWN_ACP_AGENTS`
 * (excluding `acp-opencode`, since native `opencode` is registered separately).
 * Never spawns subprocesses and never reads secrets.
 */
export function detectInstalledAcpHarnesses(
  options: DetectHarnessesOptions = {},
): readonly DetectedHarness[] {
  const { findBinary } = buildResolver(options);
  return SUPPORTED_ACP_HARNESSES.map((spec) => {
    const binaryPath = findBinary(spec.binary);
    const installed = typeof binaryPath === "string" && binaryPath.length > 0;
    return {
      id: spec.id,
      kind: "acp",
      displayName: spec.displayName,
      binary: spec.binary,
      loginCommand: `${spec.binary} --help`,
      installUrl: "https://agentclientprotocol.com",
      installed,
      ...(installed && binaryPath ? { binaryPath } : {}),
      authPresent: false,
      configPresent: false,
      authSignals: [],
      status: installed ? "installed" : "not_installed",
    };
  });
}

/**
 * Pure filesystem/PATH detector for all supported Pitchfork coding harnesses
 * (5 native adapters + built-in `KNOWN_ACP_AGENTS` excluding `acp-opencode`).
 * Never spawns subprocesses and never reads, logs, or returns secret values.
 */
export function detectInstalledHarnesses(
  options: DetectHarnessesOptions = {},
): HarnessDetectionReport {
  const { env, homeDir, findBinary } = buildResolver(options);

  const nativeHarnesses: DetectedHarness[] = SUPPORTED_HARNESSES.map((spec) => {
    const binaryPath = findBinary(spec.binary);
    const installed = typeof binaryPath === "string" && binaryPath.length > 0;

    // Presence-only checks: never read file contents or env var values.
    const authSignals: string[] = [];
    for (const authFile of spec.resolveAuthFiles(homeDir, env)) {
      if (isNonEmptyFile(authFile)) {
        authSignals.push(`file:${path.basename(authFile)}`);
      }
    }
    for (const envVar of spec.authEnvVars) {
      // Presence-only check: never read or invoke getters on secret env var values.
      if (Object.prototype.hasOwnProperty.call(env, envVar)) {
        authSignals.push(`env:${envVar}`);
      }
    }

    const configPresent = spec.resolveConfigDirs(homeDir, env).some((dir) => isExistingDir(dir));
    const authPresent = authSignals.length > 0;

    const status: HarnessStatus = !installed
      ? "not_installed"
      : authPresent
        ? "ready"
        : configPresent
          ? "configured"
          : "needs_login";

    return {
      id: spec.id,
      kind: "native",
      displayName: spec.displayName,
      binary: spec.binary,
      loginCommand: spec.loginCommand,
      installUrl: spec.installUrl,
      installed,
      ...(installed && binaryPath ? { binaryPath } : {}),
      authPresent,
      configPresent,
      authSignals,
      status,
    };
  });

  const acpHarnesses = detectInstalledAcpHarnesses({
    env,
    homeDir,
    which: (binary) => findBinary(binary),
  });

  const harnesses = [...nativeHarnesses, ...acpHarnesses];
  const installed = harnesses.filter((h) => h.installed);
  const eligible = installed.filter((h) => options.providerSettings?.[h.id]?.enabled !== false);
  const priorityById = new Map<string, number>([
    ...SUPPORTED_HARNESSES.map((spec): [string, number] => [spec.id, spec.priority]),
    ...SUPPORTED_ACP_HARNESSES.map((spec): [string, number] => [spec.id, spec.priority]),
  ]);
  const ranked = [...eligible].sort((a, b) => {
    const rankDiff = readinessRank(b) - readinessRank(a);
    if (rankDiff !== 0) return rankDiff;
    return (priorityById.get(a.id) ?? 99) - (priorityById.get(b.id) ?? 99);
  });

  return {
    harnesses,
    installed,
    recommendedProvider: ranked[0]?.id ?? null,
  };
}

/**
 * Returns the best installed harness ID for first-run defaults, or `null` if none are found.
 * Native harnesses always rank ahead of ACP harnesses; ACP harnesses beat the final fallback.
 */
export function detectBestProvider(options: DetectHarnessesOptions = {}): string | null {
  return detectInstalledHarnesses(options).recommendedProvider;
}

function extractProviderSettings(
  rawProviders: unknown,
): Readonly<Record<string, { readonly enabled?: boolean }>> {
  if (!rawProviders || typeof rawProviders !== "object" || Array.isArray(rawProviders)) {
    return {};
  }
  const out: Record<string, { enabled?: boolean }> = {};
  for (const [id, val] of Object.entries(rawProviders as Record<string, unknown>)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const enabled = (val as Record<string, unknown>)["enabled"];
    if (typeof enabled === "boolean") {
      out[id] = { enabled };
    }
  }
  return out;
}

/**
 * Detects installed harnesses and updates `defaultProvider` in `settings.json` idempotently.
 * Fails closed on malformed `settings.json`, preserves unrelated and unknown keys,
 * never selects an explicitly disabled provider, and keeps an existing `defaultProvider`
 * unless `force` is true.
 */
export function runSetup(options: SetupOptions): SetupResult {
  const dryRun = options.dryRun === true;
  const force = options.force === true;
  const store = new SettingsStore(options.dataDir);
  const rawExisting = store.readRawStrict();
  const rawDefaultProvider = rawExisting["defaultProvider"];
  const previousProvider =
    typeof rawDefaultProvider === "string" && rawDefaultProvider.trim().length > 0
      ? rawDefaultProvider.trim()
      : null;
  const providerSettings = {
    ...extractProviderSettings(rawExisting["providers"]),
    ...(options.providerSettings ?? {}),
  };
  const previousIsDisabled =
    previousProvider !== null && providerSettings[previousProvider]?.enabled === false;
  const report = detectInstalledHarnesses({ ...options, providerSettings });
  const recommended = report.recommendedProvider;

  if (!recommended) {
    return {
      action: "no_harness_found",
      dryRun,
      settingsPath: store.filePath,
      previousProvider,
      defaultProvider: previousIsDisabled ? null : previousProvider,
      recommendedProvider: null,
      settingsWritten: false,
      harnesses: report.harnesses,
      nextStep: previousIsDisabled
        ? `Existing defaultProvider '${previousProvider}' is disabled and no enabled coding harness was found. Enable '${previousProvider}' or install another supported harness, then run \`fk setup\` again.`
        : "Install (or enable) a supported coding harness (Claude Code, Codex, Antigravity, OpenCode, Pi, or an ACP agent), then run `fk setup` again.",
    };
  }

  if (previousProvider !== null && !force && !previousIsDisabled) {
    const matched = report.harnesses.find((h) => h.id === previousProvider);
    const nextStep =
      matched &&
      matched.kind === "native" &&
      matched.installed &&
      !matched.authPresent &&
      !matched.configPresent
        ? `Run \`${matched.loginCommand}\` to sign in, then run \`fk\`.`
        : "Run `fk` to start Pitchfork.";
    return {
      action: "kept_existing",
      dryRun,
      settingsPath: store.filePath,
      previousProvider,
      defaultProvider: previousProvider,
      recommendedProvider: recommended,
      settingsWritten: false,
      harnesses: report.harnesses,
      nextStep,
    };
  }

  const isUpdate = previousProvider !== null;
  const chosen = report.harnesses.find((h) => h.id === recommended);
  const nextStep =
    chosen && chosen.kind === "native" && !chosen.authPresent && !chosen.configPresent
      ? `Run \`${chosen.loginCommand}\` to sign in, then run \`fk\`.`
      : "Run `fk` to start Pitchfork.";

  if (dryRun) {
    return {
      action: isUpdate ? "would_update" : "would_configure",
      dryRun: true,
      settingsPath: store.filePath,
      previousProvider,
      defaultProvider: recommended,
      recommendedProvider: recommended,
      settingsWritten: false,
      harnesses: report.harnesses,
      nextStep,
    };
  }

  store.updatePreservingUnknown({ defaultProvider: recommended });
  return {
    action: isUpdate ? "updated" : "configured",
    dryRun: false,
    settingsPath: store.filePath,
    previousProvider,
    defaultProvider: recommended,
    recommendedProvider: recommended,
    settingsWritten: true,
    harnesses: report.harnesses,
    nextStep,
  };
}

function formatStatusLabel(harness: DetectedHarness): string {
  switch (harness.status) {
    case "ready":
      return `ready (${harness.authSignals.join(", ")})`;
    case "configured":
      return "installed (config dir found)";
    case "needs_login":
      return `installed (run \`${harness.loginCommand}\`)`;
    case "installed":
      return "installed (ACP)";
    case "not_installed":
      return "not installed";
  }
}

export function formatSetupReport(result: SetupResult): string {
  const lines: string[] = [];
  if (result.dryRun) {
    lines.push("Dry run: no changes written to settings.json.");
    lines.push("");
  }

  const native = result.harnesses.filter((h) => h.kind === "native");
  const installedAcp = result.harnesses.filter((h) => h.kind === "acp" && h.installed);

  lines.push("Detected coding harnesses:");
  for (const h of native) {
    const marker = h.installed ? "+" : "-";
    const location = h.binaryPath ? ` — ${h.binaryPath}` : "";
    lines.push(`  ${marker} ${h.displayName} (${h.id}): ${formatStatusLabel(h)}${location}`);
  }
  if (installedAcp.length > 0) {
    lines.push("");
    lines.push("Detected ACP harnesses:");
    for (const h of installedAcp) {
      const location = h.binaryPath ? ` — ${h.binaryPath}` : "";
      lines.push(`  + ${h.displayName} (${h.id}): ${formatStatusLabel(h)}${location}`);
    }
  }
  lines.push("");

  switch (result.action) {
    case "configured":
      lines.push(`Set defaultProvider to '${result.defaultProvider}' in ${result.settingsPath}.`);
      break;
    case "updated":
      lines.push(
        `Updated defaultProvider from '${result.previousProvider}' to '${result.defaultProvider}' in ${result.settingsPath}.`,
      );
      break;
    case "would_configure":
      lines.push(
        `Would set defaultProvider to '${result.defaultProvider}' in ${result.settingsPath}.`,
      );
      break;
    case "would_update":
      lines.push(
        `Would update defaultProvider from '${result.previousProvider}' to '${result.defaultProvider}' in ${result.settingsPath}.`,
      );
      break;
    case "kept_existing":
      lines.push(
        `Kept existing defaultProvider '${result.previousProvider}' in ${result.settingsPath}.`,
      );
      if (result.recommendedProvider && result.recommendedProvider !== result.previousProvider) {
        lines.push(
          `Detected recommended provider '${result.recommendedProvider}'. Pass --force to replace it.`,
        );
      }
      break;
    case "no_harness_found":
      if (result.previousProvider && result.defaultProvider === null) {
        lines.push(
          `Existing defaultProvider '${result.previousProvider}' is disabled and no enabled coding harnesses were found.`,
        );
      } else {
        lines.push("No supported coding harnesses found. Left settings unchanged.");
      }
      break;
  }

  lines.push(`Next step: ${result.nextStep}`);
  return `${lines.join("\n")}\n`;
}
