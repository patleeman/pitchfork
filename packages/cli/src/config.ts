import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SettingsStore } from "./settings.js";

export interface SshHostConfig {
  readonly sshTarget: string;
  readonly runnerBin?: string;
  readonly providers: readonly string[];
}

export interface PitchforkDaemonConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly apiToken?: string;
  readonly allowedOrigins?: readonly string[];
  readonly desktopDistDir?: string;
  readonly mcpPublicUrl?: string;
  readonly defaultProvider: string;
  readonly defaultModel?: string;
  readonly defaultCwd?: string;
  readonly maxDepth: number;
  readonly maxActiveThreads: number;
  readonly maxDescendantsPerTree: number;
  readonly sshHosts: Readonly<Record<string, SshHostConfig>>;
}

export function defaultDataDir(): string {
  const xdg = process.env["XDG_DATA_HOME"];
  const base = xdg && xdg.trim().length > 0 ? xdg : path.join(os.homedir(), ".local", "share");
  return path.join(base, "pitchfork");
}

export const DEFAULT_DAEMON_PORT = 0;

function readTokenSecret(): string | undefined {
  const inline = process.env["PITCHFORK_API_TOKEN"]?.trim();
  if (inline) {
    return inline;
  }
  const tokenFile = process.env["PITCHFORK_API_TOKEN_FILE"]?.trim();
  if (tokenFile && fs.existsSync(tokenFile)) {
    const content = fs.readFileSync(tokenFile, "utf8").trim();
    if (content.length > 0) return content;
  }
  return undefined;
}

/**
 * Loads non-secret configuration with precedence:
 * explicit CLI overrides > environment variables > `<dataDir>/settings.json` > defaults.
 * Secrets (`PITCHFORK_API_TOKEN` / `PITCHFORK_API_TOKEN_FILE`) are never read from `settings.json`.
 */
export function loadDaemonConfig(
  overrides: Partial<PitchforkDaemonConfig> = {},
): PitchforkDaemonConfig {
  const dataDir = path.resolve(
    overrides.dataDir ?? process.env["PITCHFORK_DATA_DIR"] ?? defaultDataDir(),
  );
  const disk = new SettingsStore(dataDir).read();

  const host = overrides.host ?? process.env["PITCHFORK_HOST"] ?? disk.daemon?.host ?? "127.0.0.1";
  const envPort = process.env["PITCHFORK_PORT"];
  const port =
    overrides.port !== undefined
      ? overrides.port
      : envPort !== undefined && envPort.trim().length > 0
        ? Number(envPort)
        : (disk.daemon?.port ?? DEFAULT_DAEMON_PORT);
  const apiToken = overrides.apiToken ?? readTokenSecret();
  const envAllowedOrigins = process.env["PITCHFORK_ALLOWED_ORIGINS"]
    ?.split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  const allowedOrigins =
    overrides.allowedOrigins ??
    (envAllowedOrigins && envAllowedOrigins.length > 0
      ? envAllowedOrigins
      : disk.daemon?.allowedOrigins);
  const envDesktopDistDir = process.env["PITCHFORK_DESKTOP_DIST_DIR"]?.trim();
  const desktopDistDir =
    overrides.desktopDistDir ??
    (envDesktopDistDir && envDesktopDistDir.length > 0
      ? envDesktopDistDir
      : disk.daemon?.desktopDistDir?.trim() || undefined);
  const defaultProvider =
    overrides.defaultProvider ??
    process.env["PITCHFORK_DEFAULT_PROVIDER"] ??
    disk.defaultProvider ??
    "codex";
  const defaultModel =
    overrides.defaultModel ??
    process.env["PITCHFORK_DEFAULT_MODEL"] ??
    disk.defaultModel ??
    undefined;
  const defaultCwd =
    overrides.defaultCwd ??
    process.env["PITCHFORK_DEFAULT_CWD"] ??
    disk.runtime?.defaultCwd ??
    undefined;
  const mcpPublicUrl =
    overrides.mcpPublicUrl ?? process.env["PITCHFORK_MCP_PUBLIC_URL"] ?? undefined;

  return {
    dataDir,
    host,
    port,
    defaultProvider,
    maxDepth: overrides.maxDepth ?? disk.runtime?.maxDepth ?? 6,
    maxActiveThreads: overrides.maxActiveThreads ?? disk.runtime?.maxActiveThreads ?? 16,
    maxDescendantsPerTree:
      overrides.maxDescendantsPerTree ?? disk.runtime?.maxDescendantsPerTree ?? 32,
    sshHosts: overrides.sshHosts ?? disk.sshHosts ?? {},
    ...(apiToken !== undefined ? { apiToken } : {}),
    ...(allowedOrigins !== undefined && allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(desktopDistDir !== undefined ? { desktopDistDir } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultCwd !== undefined ? { defaultCwd } : {}),
    ...(mcpPublicUrl !== undefined ? { mcpPublicUrl } : {}),
  };
}
