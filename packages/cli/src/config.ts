import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SettingsStore } from "./settings.js";
import { detectBestProvider } from "./setup.js";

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
  /** Explicit escape hatch: allow a non-loopback bind without an API token. Default false (fail closed). */
  readonly allowUnauthenticatedNetwork?: boolean;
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

export function defaultProfilesDir(): string {
  const xdg = process.env["XDG_DATA_HOME"];
  const base = xdg && xdg.trim().length > 0 ? xdg : path.join(os.homedir(), ".local", "share");
  return path.join(base, "pitchfork-profiles");
}

export const DEFAULT_DAEMON_PORT = 4790;

const CANONICAL_DECIMAL_OCTET = /^(0|[1-9]\d{0,2})$/;

function isLoopbackIPv4(address: string): boolean {
  const parts = address.split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!CANONICAL_DECIMAL_OCTET.test(part)) return false;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return false;
    octets.push(value);
  }
  return octets[0] === 127;
}

export function isLoopbackHost(host: string): boolean {
  const clean = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (clean === "::1" || clean === "localhost") return true;
  if (isLoopbackIPv4(clean)) return true;
  // IPv4-mapped IPv6 form: only the dotted 127.0.0.0/8 form counts.
  if (clean.startsWith("::ffff:")) return isLoopbackIPv4(clean.slice("::ffff:".length));
  return false;
}

export function parseUnauthenticatedNetworkEnv(value: string | undefined): boolean {
  const clean = value?.trim().toLowerCase();
  return clean === "1" || clean === "true" || clean === "yes";
}

const MAX_TOKEN_FILE_BYTES = 64 * 1024;

function readTokenFileSafely(tokenFile: string): string {
  const lstat = fs.lstatSync(tokenFile);
  if (lstat.isSymbolicLink()) {
    throw new Error("token file must not be a symlink");
  }
  if (!lstat.isFile()) {
    throw new Error("token file must be a regular file");
  }
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(tokenFile, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error("token file must be a regular file");
    }
    if (stat.size > MAX_TOKEN_FILE_BYTES) {
      throw new Error(`token file exceeds maximum size (${MAX_TOKEN_FILE_BYTES} bytes)`);
    }
    const buf = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buf.byteLength) {
      const read = fs.readSync(fd, buf, offset, buf.byteLength - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > MAX_TOKEN_FILE_BYTES) {
      throw new Error(`token file exceeds maximum size (${MAX_TOKEN_FILE_BYTES} bytes)`);
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      throw new Error("token file contains NUL bytes");
    }
    return slice.toString("utf8").trim();
  } finally {
    fs.closeSync(fd);
  }
}

function readTokenSecret(): string | undefined {
  const inline = process.env["PITCHFORK_API_TOKEN"]?.trim();
  const tokenFile = process.env["PITCHFORK_API_TOKEN_FILE"]?.trim();
  let fileContent: string | undefined;
  if (tokenFile) {
    // Fail closed: an explicitly configured token file must be readable and non-empty.
    // Never silently fall back to unauthenticated mode when the operator set it.
    let content: string;
    try {
      content = readTokenFileSafely(tokenFile);
    } catch (err) {
      throw new Error(
        `PITCHFORK_API_TOKEN_FILE is set to '${tokenFile}' but the file could not be read (${err instanceof Error ? err.message : String(err)}). Fix the file or unset PITCHFORK_API_TOKEN_FILE; refusing to start without an API token.`,
      );
    }
    if (content.length === 0) {
      throw new Error(
        `PITCHFORK_API_TOKEN_FILE is set to '${tokenFile}' but the file is empty. Write a non-empty token into the file or unset PITCHFORK_API_TOKEN_FILE; refusing to start without an API token.`,
      );
    }
    fileContent = content;
  }
  if (inline) return inline;
  return fileContent;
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
  const allowUnauthenticatedNetwork =
    overrides.allowUnauthenticatedNetwork ??
    parseUnauthenticatedNetworkEnv(process.env["PITCHFORK_UNSAFE_ALLOW_UNAUTHENTICATED_NETWORK"]);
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
  const envDefaultProvider = process.env["PITCHFORK_DEFAULT_PROVIDER"]?.trim();
  const diskDefaultProvider =
    disk.defaultProvider && disk.providers?.[disk.defaultProvider]?.enabled !== false
      ? disk.defaultProvider
      : undefined;
  const fallbackProvider =
    ["codex", "claude-code", "antigravity", "opencode", "pi"].find(
      (id) => disk.providers?.[id]?.enabled !== false,
    ) ?? "codex";
  const defaultProvider =
    overrides.defaultProvider ??
    (envDefaultProvider && envDefaultProvider.length > 0 ? envDefaultProvider : undefined) ??
    diskDefaultProvider ??
    detectBestProvider({
      ...(disk.providers !== undefined ? { providerSettings: disk.providers } : {}),
    }) ??
    fallbackProvider;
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
    ...(allowUnauthenticatedNetwork ? { allowUnauthenticatedNetwork } : {}),
    ...(allowedOrigins !== undefined && allowedOrigins.length > 0 ? { allowedOrigins } : {}),
    ...(desktopDistDir !== undefined ? { desktopDistDir } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultCwd !== undefined ? { defaultCwd } : {}),
    ...(mcpPublicUrl !== undefined ? { mcpPublicUrl } : {}),
  };
}
