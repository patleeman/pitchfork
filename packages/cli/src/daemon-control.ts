import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateUlid } from "@pitchfork/core";
import { DEFAULT_DAEMON_PORT, defaultDataDir } from "./config.js";
import { isValidInstanceId, isValidServerId } from "./servers-store.js";
import { SettingsStore } from "./settings.js";

export interface DaemonInstanceRecord {
  readonly instanceId: string;
  readonly createdAt: string;
}

export interface DaemonDiscoveryRecord {
  readonly pid: number;
  readonly instanceId?: string;
  readonly socketPath?: string;
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly startedAt: string;
  readonly version: string;
}

export interface DaemonHealthProbe {
  readonly ok: boolean;
  readonly instanceId?: string;
  readonly pid?: number;
  readonly dataDir?: string;
  readonly socketPath?: string;
  readonly startedAt?: string;
  readonly latestSeq?: number;
  readonly wikiCommit?: string;
  readonly activeThreads?: number;
  readonly activeTurns?: number;
  readonly providers?: readonly string[];
}

export interface DaemonStatusInfo {
  readonly running: boolean;
  readonly instanceId?: string;
  readonly dataDir: string;
  readonly discoveryPath: string;
  readonly socketPath?: string;
  readonly logPath: string;
  readonly serviceInstalled: boolean;
  readonly serviceActive: boolean;
  readonly serviceName?: string;
  readonly servicePath?: string;
  readonly daemon?: DaemonDiscoveryRecord;
  readonly health?: DaemonHealthProbe;
}

const SYSTEMD_UNIT_NAME = "pitchfork.service";
const SYSTEMD_TEMPLATE_UNIT_NAME = "pitchfork@.service";
const LAUNCHD_LABEL = "com.pitchfork.fkd";
const MAX_INSTANCE_FILE_BYTES = 4 * 1024;

function assertValidProfileId(profileId: string): string {
  const trimmed = profileId.trim();
  if (!isValidServerId(trimmed)) {
    throw new Error(`Invalid profile id '${profileId}'`);
  }
  return trimmed;
}

function hasControlCharsOrNewline(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function systemdQuoteArg(arg: string): string {
  if (hasControlCharsOrNewline(arg)) {
    throw new Error("Refusing to write control characters into systemd unit");
  }
  return /[\s"'\\]/.test(arg) ? `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : arg;
}

function systemdEnvLine(key: string, value: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
    throw new Error(`Invalid environment variable name '${key}'`);
  }
  if (hasControlCharsOrNewline(value)) {
    throw new Error(`Refusing to write control characters for env var '${key}'`);
  }
  if (/[\s"'\\$]/.test(value)) {
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
    return `${key}="${escaped}"`;
  }
  return `${key}=${value}`;
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function resolveConfigHome(override?: string): string {
  if (override && override.trim().length > 0) return path.resolve(override);
  const xdg = process.env["XDG_CONFIG_HOME"]?.trim();
  return xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config");
}

export function daemonInstancePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "instance.json");
}

export function daemonDiscoveryPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "daemon.json");
}

export function daemonLogPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "fkd.log");
}

/**
 * Reads `<dataDir>/instance.json` safely (rejecting symlinks, non-regular files,
 * oversized files, NUL bytes, and corrupt JSON). Returns `null` ONLY when missing.
 */
export function readDaemonInstance(dataDir: string): DaemonInstanceRecord | null {
  const filePath = daemonInstancePath(dataDir);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (lstat.isSymbolicLink()) {
    throw new Error(`instance.json must not be a symlink: '${filePath}'`);
  }
  if (!lstat.isFile()) {
    throw new Error(`instance.json must be a regular file: '${filePath}'`);
  }
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`instance.json must be a regular file: '${filePath}'`);
    }
    if (stat.size > MAX_INSTANCE_FILE_BYTES) {
      throw new Error(`instance.json exceeds maximum size (${MAX_INSTANCE_FILE_BYTES} bytes)`);
    }
    const buf = Buffer.alloc(MAX_INSTANCE_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buf.byteLength) {
      const n = fs.readSync(fd, buf, offset, buf.byteLength - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > MAX_INSTANCE_FILE_BYTES) {
      throw new Error(`instance.json exceeds maximum size (${MAX_INSTANCE_FILE_BYTES} bytes)`);
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      throw new Error(`instance.json contains NUL bytes: '${filePath}'`);
    }
    const parsed = JSON.parse(slice.toString("utf8")) as Partial<DaemonInstanceRecord>;
    const rawId = typeof parsed?.instanceId === "string" ? parsed.instanceId.trim() : "";
    if (!rawId || !isValidInstanceId(rawId)) {
      throw new Error(`instance.json contains an invalid instanceId: '${filePath}'`);
    }
    const createdAt =
      typeof parsed?.createdAt === "string" && parsed.createdAt.trim().length > 0
        ? parsed.createdAt.trim()
        : new Date(0).toISOString();
    return { instanceId: rawId, createdAt };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Returns the persistent immutable `instanceId` record for `dataDir`, generating and
 * atomically hard-linking `<dataDir>/instance.json` (`0o600`, `O_EXCL | O_NOFOLLOW`)
 * on first creation so concurrent startups agree on one immutable identity.
 */
export function ensureDaemonInstance(dataDir: string): DaemonInstanceRecord {
  const existing = readDaemonInstance(dataDir);
  if (existing) return existing;

  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const filePath = daemonInstancePath(resolvedDir);
  const record: DaemonInstanceRecord = {
    instanceId: `inst_${generateUlid()}`,
    createdAt: new Date().toISOString(),
  };
  const tmpPath = path.join(
    resolvedDir,
    `.instance.json.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmpPath, openFlags, 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      const winner = readDaemonInstance(resolvedDir);
      if (winner) return winner;
    }
    throw err;
  }
  fs.rmSync(tmpPath, { force: true });
  return record;
}

export async function verifyDaemonInstanceId(
  target: string | { readonly socketPath?: string; readonly url?: string },
  expectedInstanceId?: string,
  timeoutMs = 750,
): Promise<{
  readonly reachable: boolean;
  readonly health: DaemonHealthProbe | null;
  readonly matched: boolean;
  readonly mismatch: boolean;
  readonly actualInstanceId?: string;
}> {
  const health = await probeDaemonHealth(target, timeoutMs);
  if (!health) {
    return { reachable: false, health: null, matched: false, mismatch: false };
  }
  const actualInstanceId =
    typeof health.instanceId === "string" && health.instanceId.trim().length > 0
      ? health.instanceId.trim()
      : undefined;
  if (!expectedInstanceId) {
    return {
      reachable: true,
      health,
      matched: true,
      mismatch: false,
      ...(actualInstanceId !== undefined ? { actualInstanceId } : {}),
    };
  }
  if (!actualInstanceId) {
    return { reachable: true, health, matched: false, mismatch: false };
  }
  const matched = actualInstanceId === expectedInstanceId;
  return {
    reachable: true,
    health,
    matched,
    mismatch: !matched,
    actualInstanceId,
  };
}

/**
 * Returns the Unix domain socket path for `dataDir` on POSIX systems.
 * Linux/macOS enforce a ~104-byte `sun_path` kernel limit; deep paths automatically
 * fall back to a deterministic hashed socket under `os.tmpdir()`.
 */
export function daemonSocketPath(dataDir: string): string | undefined {
  if (process.platform === "win32") return undefined;
  const resolved = path.resolve(dataDir);
  const direct = path.join(resolved, "fkd.sock");
  if (Buffer.byteLength(direct, "utf8") <= 96) {
    return direct;
  }
  const hash = crypto.createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return path.join(os.tmpdir(), `fkd-${hash}.sock`);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readDaemonDiscovery(dataDir: string): DaemonDiscoveryRecord | null {
  const filePath = daemonDiscoveryPath(dataDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<DaemonDiscoveryRecord>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.url === "string" &&
      typeof parsed.dataDir === "string"
    ) {
      return parsed as DaemonDiscoveryRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeDaemonDiscovery(record: DaemonDiscoveryRecord): void {
  const filePath = daemonDiscoveryPath(record.dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

export function removeDaemonDiscovery(dataDir: string, expectedPid?: number): void {
  const filePath = daemonDiscoveryPath(dataDir);
  if (!fs.existsSync(filePath)) return;
  if (expectedPid !== undefined) {
    const cur = readDaemonDiscovery(dataDir);
    if (cur && cur.pid !== expectedPid) {
      return;
    }
  }
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup races
  }
}

function probeUnixSocketHealth(
  socketPath: string,
  timeoutMs: number,
): Promise<DaemonHealthProbe | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: DaemonHealthProbe | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request({ socketPath, path: "/health", method: "GET" }, (res) => {
      if ((res.statusCode ?? 500) >= 400) {
        res.resume();
        finish(null);
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        try {
          const data = JSON.parse(body) as DaemonHealthProbe;
          finish(data?.ok ? data : null);
        } catch {
          finish(null);
        }
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

export async function probeDaemonHealth(
  target: string | { readonly socketPath?: string; readonly url?: string },
  timeoutMs = 750,
): Promise<DaemonHealthProbe | null> {
  const socketPath = typeof target === "string" ? undefined : target.socketPath;
  const baseUrl = typeof target === "string" ? target : target.url;

  if (socketPath && fs.existsSync(socketPath)) {
    const viaSocket = await probeUnixSocketHealth(socketPath, timeoutMs);
    if (viaSocket) return viaSocket;
  }

  if (!baseUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/health`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as DaemonHealthProbe;
    return data?.ok ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Discovers a healthy running `fkd` daemon for `dataDir` via `<dataDir>/daemon.json`.
 * Probes the Unix domain socket first, then falls back to URL if needed.
 * Cleans up stale discovery files left behind by crashed processes.
 */
export async function discoverRunningDaemon(
  dataDir: string,
): Promise<{ readonly record: DaemonDiscoveryRecord; readonly health: DaemonHealthProbe } | null> {
  const resolved = path.resolve(dataDir);
  const rec = readDaemonDiscovery(resolved);
  if (!rec) return null;

  if (!isProcessAlive(rec.pid)) {
    removeDaemonDiscovery(resolved, rec.pid);
    return null;
  }

  const health = await probeDaemonHealth({
    ...(rec.socketPath !== undefined ? { socketPath: rec.socketPath } : {}),
    url: rec.url,
  });
  if (!health) {
    if (!isProcessAlive(rec.pid)) {
      removeDaemonDiscovery(resolved, rec.pid);
    }
    return null;
  }

  if (health.dataDir && path.resolve(health.dataDir) !== resolved) {
    return null;
  }

  if (rec.instanceId && health.instanceId && rec.instanceId !== health.instanceId) {
    return null;
  }

  return { record: rec, health };
}

export function systemdServiceName(profileId?: string): string {
  if (profileId === undefined) return SYSTEMD_UNIT_NAME;
  return `pitchfork@${assertValidProfileId(profileId)}.service`;
}

export function systemdTemplateUnitPath(configHome?: string): string {
  return path.join(resolveConfigHome(configHome), "systemd", "user", SYSTEMD_TEMPLATE_UNIT_NAME);
}

export function systemdUnitPath(profileId?: string, configHome?: string): string {
  const dir = path.join(resolveConfigHome(configHome), "systemd", "user");
  if (profileId === undefined) {
    return path.join(dir, SYSTEMD_UNIT_NAME);
  }
  assertValidProfileId(profileId);
  return path.join(dir, SYSTEMD_TEMPLATE_UNIT_NAME);
}

export function systemdInstanceDropInPath(profileId: string, configHome?: string): string {
  const id = assertValidProfileId(profileId);
  return path.join(
    resolveConfigHome(configHome),
    "systemd",
    "user",
    `pitchfork@${id}.service.d`,
    "10-profile.conf",
  );
}

export function profileEnvPath(profileId: string, configHome?: string): string {
  const id = assertValidProfileId(profileId);
  return path.join(resolveConfigHome(configHome), "pitchfork", "profiles", `${id}.env`);
}

export function launchdLabel(profileId?: string): string {
  if (profileId === undefined) return LAUNCHD_LABEL;
  return `${LAUNCHD_LABEL}.${assertValidProfileId(profileId)}`;
}

export function launchdPlistPath(profileId?: string, homeDir?: string): string {
  const home = homeDir && homeDir.trim().length > 0 ? path.resolve(homeDir) : os.homedir();
  return path.join(home, "Library", "LaunchAgents", `${launchdLabel(profileId)}.plist`);
}

export function isDefaultDataDir(dataDir: string): boolean {
  return path.resolve(dataDir) === path.resolve(defaultDataDir());
}

export function resolveManagedServiceId(dataDir: string, profileId?: string): string | undefined {
  if (isDefaultDataDir(dataDir)) return undefined;
  if (profileId === undefined) return undefined;
  return assertValidProfileId(profileId);
}

export function isolatedHomeEnv(dataDir: string): Record<string, string> {
  const isoRoot = path.join(path.resolve(dataDir), "home");
  return {
    HOME: isoRoot,
    XDG_CONFIG_HOME: path.join(isoRoot, ".config"),
    XDG_DATA_HOME: path.join(isoRoot, ".local", "share"),
    XDG_CACHE_HOME: path.join(isoRoot, ".cache"),
    PITCHFORK_ISOLATED_HOME: "1",
  };
}

export function prepareIsolatedHome(dataDir: string): Record<string, string> {
  const env = isolatedHomeEnv(dataDir);
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"] as const) {
    const dir = env[key]!;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  return env;
}

function buildEffectivePath(): string {
  const localBin = path.join(os.homedir(), ".local", "bin");
  const pathParts = (process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin").split(path.delimiter);
  if (!pathParts.includes(localBin)) {
    pathParts.unshift(localBin);
  }
  return pathParts.join(path.delimiter);
}

export interface RenderSystemdUnitOptions {
  readonly dataDir: string;
  readonly nodeBin: string;
  readonly daemonBin: string;
  readonly host: string;
  readonly port: number;
  readonly defaultProvider?: string;
  readonly tokenFile?: string;
  readonly isolatedHome?: boolean;
  readonly homeDir?: string;
  readonly pathEnv?: string;
}

export function renderSystemdUnit(options: RenderSystemdUnitOptions): string {
  const resolvedDir = path.resolve(options.dataDir);
  const homeDir = options.homeDir ?? os.homedir();
  const effectivePath = options.pathEnv ?? buildEffectivePath();
  const execArgs = [
    options.nodeBin,
    options.daemonBin,
    "--data-dir",
    resolvedDir,
    "--host",
    options.host,
    "--port",
    String(options.port),
    ...(options.defaultProvider ? ["--provider", options.defaultProvider] : []),
  ]
    .map(systemdQuoteArg)
    .join(" ");

  const envLines = [
    `Environment=${systemdQuoteArg(`PATH=${effectivePath}`)}`,
    `Environment=${systemdQuoteArg(`HOME=${options.isolatedHome ? path.join(resolvedDir, "home") : homeDir}`)}`,
  ];
  if (options.isolatedHome) {
    const iso = isolatedHomeEnv(resolvedDir);
    envLines.push(
      `Environment=${systemdQuoteArg(`XDG_CONFIG_HOME=${iso["XDG_CONFIG_HOME"]}`)}`,
      `Environment=${systemdQuoteArg(`XDG_DATA_HOME=${iso["XDG_DATA_HOME"]}`)}`,
      `Environment=${systemdQuoteArg(`XDG_CACHE_HOME=${iso["XDG_CACHE_HOME"]}`)}`,
      `Environment=${systemdQuoteArg("PITCHFORK_ISOLATED_HOME=1")}`,
    );
  }
  if (options.tokenFile) {
    envLines.push(
      `Environment=${systemdQuoteArg(`PITCHFORK_API_TOKEN_FILE=${options.tokenFile}`)}`,
    );
  }

  return [
    "[Unit]",
    "Description=Pitchfork (fkd) Continuous Ledger Agent Daemon",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${systemdQuoteArg(homeDir)}`,
    `ExecStart=${execArgs}`,
    ...envLines,
    `StandardOutput=append:${daemonLogPath(resolvedDir)}`,
    `StandardError=append:${daemonLogPath(resolvedDir)}`,
    "Restart=on-failure",
    "RestartSec=2",
    "KillMode=mixed",
    "TimeoutStopSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderSystemdTemplateUnit(options: {
  readonly nodeBin: string;
  readonly daemonBin: string;
  readonly configHome?: string;
  readonly homeDir?: string;
  readonly pathEnv?: string;
}): string {
  const configHome = resolveConfigHome(options.configHome);
  const homeDir = options.homeDir ?? os.homedir();
  const effectivePath = options.pathEnv ?? buildEffectivePath();
  const envFilePattern = path.join(configHome, "pitchfork", "profiles", "%i.env");
  const execArgs = [options.nodeBin, options.daemonBin].map(systemdQuoteArg).join(" ");
  return [
    "[Unit]",
    "Description=Pitchfork (fkd) Profile Daemon (%i)",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${systemdQuoteArg(homeDir)}`,
    `Environment=${systemdQuoteArg(`PATH=${effectivePath}`)}`,
    `Environment=${systemdQuoteArg(`HOME=${homeDir}`)}`,
    `EnvironmentFile=${systemdQuoteArg(envFilePattern)}`,
    `ExecStart=${execArgs}`,
    "Restart=on-failure",
    "RestartSec=2",
    "KillMode=mixed",
    "TimeoutStopSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderSystemdInstanceDropIn(options: {
  readonly dataDir: string;
  readonly envFile: string;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  return [
    "[Service]",
    `EnvironmentFile=${systemdQuoteArg(options.envFile)}`,
    `StandardOutput=append:${daemonLogPath(resolvedDir)}`,
    `StandardError=append:${daemonLogPath(resolvedDir)}`,
    "",
  ].join("\n");
}

export function renderProfileEnvFile(options: {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly defaultProvider?: string;
  readonly tokenFile?: string;
  readonly isolatedHome?: boolean;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const lines = [
    systemdEnvLine("PITCHFORK_DATA_DIR", resolvedDir),
    systemdEnvLine("PITCHFORK_HOST", options.host),
    systemdEnvLine("PITCHFORK_PORT", String(options.port)),
  ];
  if (options.defaultProvider) {
    lines.push(systemdEnvLine("PITCHFORK_DEFAULT_PROVIDER", options.defaultProvider));
  }
  if (options.tokenFile) {
    lines.push(systemdEnvLine("PITCHFORK_API_TOKEN_FILE", options.tokenFile));
  }
  if (options.isolatedHome) {
    const iso = isolatedHomeEnv(resolvedDir);
    for (const [key, val] of Object.entries(iso)) {
      lines.push(systemdEnvLine(key, val));
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderLaunchdPlist(options: {
  readonly profileId?: string;
  readonly dataDir: string;
  readonly nodeBin: string;
  readonly daemonBin: string;
  readonly host: string;
  readonly port: number;
  readonly defaultProvider?: string;
  readonly tokenFile?: string;
  readonly isolatedHome?: boolean;
  readonly homeDir?: string;
  readonly pathEnv?: string;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const homeDir = options.homeDir ?? os.homedir();
  const effectivePath = options.pathEnv ?? buildEffectivePath();
  const label = launchdLabel(options.profileId);
  const args = [
    options.nodeBin,
    options.daemonBin,
    "--data-dir",
    resolvedDir,
    "--host",
    options.host,
    "--port",
    String(options.port),
    ...(options.defaultProvider ? ["--provider", options.defaultProvider] : []),
  ];
  const envEntries: Record<string, string> = {
    PATH: effectivePath,
    HOME: homeDir,
    PITCHFORK_DATA_DIR: resolvedDir,
    ...(options.tokenFile ? { PITCHFORK_API_TOKEN_FILE: options.tokenFile } : {}),
    ...(options.isolatedHome ? isolatedHomeEnv(resolvedDir) : {}),
  };
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key><string>${xmlEscape(label)}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...args.map((a) => `    <string>${xmlEscape(a)}</string>`),
    `  </array>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(envEntries).map(
      ([k, v]) => `    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`,
    ),
    `  </dict>`,
    `  <key>WorkingDirectory</key><string>${xmlEscape(homeDir)}</string>`,
    `  <key>StandardOutPath</key><string>${xmlEscape(daemonLogPath(resolvedDir))}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(daemonLogPath(resolvedDir))}</string>`,
    `  <key>RunAtLoad</key><true/>`,
    `  <key>KeepAlive</key><true/>`,
    `</dict>`,
    `</plist>`,
    "",
  ].join("\n");
}

function writeFileAtomically0600(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink: '${filePath}'`);
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmpPath, openFlags, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, filePath);
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function isServiceInstalled(profileId?: string): {
  readonly installed: boolean;
  readonly serviceName?: string;
  readonly servicePath?: string;
} {
  if (process.platform === "linux") {
    const unitName = systemdServiceName(profileId);
    if (profileId === undefined) {
      const p = systemdUnitPath();
      return { installed: fs.existsSync(p), serviceName: unitName, servicePath: p };
    }
    const tpl = systemdTemplateUnitPath();
    const envFile = profileEnvPath(profileId);
    return {
      installed: fs.existsSync(tpl) && fs.existsSync(envFile),
      serviceName: unitName,
      servicePath: tpl,
    };
  }
  if (process.platform === "darwin") {
    const label = launchdLabel(profileId);
    const p = launchdPlistPath(profileId);
    return { installed: fs.existsSync(p), serviceName: label, servicePath: p };
  }
  return { installed: false };
}

export function isSystemdServiceActive(profileId?: string): boolean {
  if (process.platform !== "linux") return false;
  try {
    const out = execFileSync("systemctl", ["--user", "is-active", systemdServiceName(profileId)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return out === "active";
  } catch {
    return false;
  }
}

function resolveDaemonBinPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sibling = path.join(here, "daemon-bin.js");
  if (fs.existsSync(sibling)) {
    return sibling;
  }
  const distSibling = path.resolve(here, "..", "dist", "daemon-bin.js");
  if (fs.existsSync(distSibling)) {
    return distSibling;
  }
  throw new Error(
    `Could not locate built fkd binary (checked ${sibling} and ${distSibling}). Run 'pnpm build'.`,
  );
}

function resolveDaemonBind(
  dataDir: string,
  hostOverride?: string,
  portOverride?: number,
): { readonly host: string; readonly port: number; readonly isExplicitPort: boolean } {
  const disk = new SettingsStore(dataDir).read();
  const host = hostOverride ?? process.env["PITCHFORK_HOST"] ?? disk.daemon?.host ?? "127.0.0.1";
  const envPortRaw = process.env["PITCHFORK_PORT"]?.trim();
  const envPort = envPortRaw && envPortRaw.length > 0 ? Number(envPortRaw) : undefined;
  const hasEnvPort = envPort !== undefined && Number.isFinite(envPort);
  const hasDiskPort = disk.daemon?.port !== undefined;
  const isExplicitPort = portOverride !== undefined || hasEnvPort || hasDiskPort;
  const port =
    portOverride !== undefined
      ? portOverride
      : hasEnvPort
        ? envPort!
        : (disk.daemon?.port ?? DEFAULT_DAEMON_PORT);
  return { host, port, isExplicitPort };
}

export interface EnsureDaemonOptions {
  readonly dataDir: string;
  readonly profileId?: string;
  readonly host?: string;
  readonly port?: number;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
  readonly tokenFile?: string;
  readonly isolatedHome?: boolean;
  readonly timeoutMs?: number;
}

/**
 * Ensures an independent background `fkd` daemon is running for `dataDir`.
 * Attaches to an existing healthy daemon if one is already up; otherwise starts
 * `fkd` detached (or via `systemctl --user` if installed) so the agent outlives the TUI.
 */
export async function ensureDaemonRunning(options: EnsureDaemonOptions): Promise<{
  readonly record: DaemonDiscoveryRecord;
  readonly health: DaemonHealthProbe;
  readonly startedByCall: boolean;
}> {
  const resolvedDir = path.resolve(options.dataDir);
  const serviceId = resolveManagedServiceId(resolvedDir, options.profileId);
  const existing = await discoverRunningDaemon(resolvedDir);
  if (existing) {
    return { ...existing, startedByCall: false };
  }

  if (
    (isDefaultDataDir(resolvedDir) || serviceId !== undefined) &&
    process.platform === "linux" &&
    isServiceInstalled(serviceId).installed
  ) {
    try {
      execFileSync("systemctl", ["--user", "start", systemdServiceName(serviceId)], {
        stdio: "ignore",
        timeout: 4000,
      });
      const waited = await waitForDaemon(resolvedDir, options.timeoutMs ?? 6000);
      if (waited) {
        return { ...waited, startedByCall: true };
      }
    } catch {
      // Fall back to direct detached spawn below.
    }
  }

  fs.mkdirSync(resolvedDir, { recursive: true });
  const logFile = daemonLogPath(resolvedDir);
  const logFd = fs.openSync(logFile, "a", 0o600);

  const {
    host: targetHost,
    port: targetPort,
    isExplicitPort,
  } = resolveDaemonBind(resolvedDir, options.host, options.port);

  const daemonBin = resolveDaemonBinPath();
  const spawnArgs = [daemonBin, "--data-dir", resolvedDir, "--host", targetHost];
  if (isExplicitPort) {
    spawnArgs.push("--port", String(targetPort));
  }
  if (options.defaultProvider) {
    spawnArgs.push("--provider", options.defaultProvider);
  }
  if (options.defaultModel) {
    spawnArgs.push("--model", options.defaultModel);
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (options.profileId !== undefined || options.tokenFile !== undefined) {
    // Never leak ambient bearer tokens into named/profile daemons.
    delete childEnv["PITCHFORK_API_TOKEN"];
  }
  if (options.tokenFile !== undefined) {
    childEnv["PITCHFORK_API_TOKEN_FILE"] = options.tokenFile;
  }
  childEnv["PITCHFORK_DATA_DIR"] = resolvedDir;
  if (options.isolatedHome) {
    Object.assign(childEnv, prepareIsolatedHome(resolvedDir));
  }

  try {
    const child = spawn(process.execPath, spawnArgs, {
      cwd: options.isolatedHome ? childEnv["HOME"] : os.homedir(),
      env: childEnv,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  const started = await waitForDaemon(resolvedDir, options.timeoutMs ?? 6000);
  if (!started) {
    const tail = fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").split("\n").slice(-15).join("\n")
      : "";
    throw new Error(
      `Timed out waiting for fkd to start (${resolvedDir}).${tail ? `\nRecent fkd.log:\n${tail}` : ""}`,
    );
  }
  return { ...started, startedByCall: true };
}

async function waitForDaemon(
  dataDir: string,
  timeoutMs: number,
): Promise<{ readonly record: DaemonDiscoveryRecord; readonly health: DaemonHealthProbe } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await discoverRunningDaemon(dataDir);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 80));
  }
  return null;
}

function extractExecErrorMessage(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
    const stderr = e.stderr ? String(e.stderr).trim() : "";
    const stdout = e.stdout ? String(e.stdout).trim() : "";
    return [stderr, stdout, e.message ?? ""].filter(Boolean).join(" | ");
  }
  return String(err);
}

function isSystemdNotLoadedError(err: unknown): boolean {
  const msg = extractExecErrorMessage(err);
  if (
    /failed to connect to bus|bus connection|permission denied|access denied|transport endpoint|connection refused/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /unit\s+\S+\s+(?:not loaded|could not be found|does not exist)|failed to disable unit:\s*unit file\s+\S+\s+does not exist|no files found for\s+\S+\.(?:service|socket|timer)/i.test(
    msg,
  );
}

function isLaunchdNotLoadedError(err: unknown): boolean {
  const msg = extractExecErrorMessage(err);
  return /could not find (?:specified )?service|service\b.*\bnot loaded|unload failed:\s*no such process|plist\b.*\bdoes not exist/i.test(
    msg,
  );
}

function readProcessArgv(pid: number): readonly string[] | null {
  if (process.platform === "linux") {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
      return raw
        .toString("utf8")
        .split("\0")
        .filter((part) => part.length > 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      return null;
    }
  }
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out ? out.split(/\s+/) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies that `rec.pid` actually belongs to a Pitchfork `fkd` daemon managing `dataDir`
 * before sending any signal, preventing accidental termination of a reused/unrelated PID.
 */
export async function isVerifiedDaemonProcess(
  rec: DaemonDiscoveryRecord,
  dataDir: string,
): Promise<boolean> {
  const resolvedDir = path.resolve(dataDir);
  if (!isProcessAlive(rec.pid)) return false;

  const health = await probeDaemonHealth(
    {
      ...(rec.socketPath !== undefined ? { socketPath: rec.socketPath } : {}),
      url: rec.url,
    },
    500,
  );
  if (health) {
    if (typeof health.pid !== "number" || health.pid !== rec.pid) return false;
    if (typeof health.dataDir !== "string" || path.resolve(health.dataDir) !== resolvedDir) {
      return false;
    }
    if (rec.instanceId && health.instanceId !== rec.instanceId) return false;
    return true;
  }

  const argv = readProcessArgv(rec.pid);
  if (!argv || argv.length === 0) return false;
  const looksLikeFkd = argv.some((arg) => {
    const base = path.basename(arg);
    return base === "daemon-bin.js" || base === "fkd";
  });
  let matchesDataDir = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1]) {
      if (path.resolve(argv[i + 1]!) === resolvedDir) {
        matchesDataDir = true;
        break;
      }
    } else if (arg.startsWith("--data-dir=")) {
      if (path.resolve(arg.slice("--data-dir=".length)) === resolvedDir) {
        matchesDataDir = true;
        break;
      }
    }
  }
  return looksLikeFkd && matchesDataDir;
}

export async function stopDaemon(
  dataDir: string,
  profileId?: string,
): Promise<{ readonly stopped: boolean; readonly pid?: number }> {
  const resolvedDir = path.resolve(dataDir);
  const serviceId = resolveManagedServiceId(resolvedDir, profileId);

  if (
    (isDefaultDataDir(resolvedDir) || serviceId !== undefined) &&
    isSystemdServiceActive(serviceId)
  ) {
    const prev = readDaemonDiscovery(resolvedDir);
    execFileSync("systemctl", ["--user", "stop", systemdServiceName(serviceId)], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 8000,
    });
    removeDaemonDiscovery(resolvedDir);
    return { stopped: true, ...(prev ? { pid: prev.pid } : {}) };
  }

  const rec = readDaemonDiscovery(resolvedDir);
  if (!rec) {
    return { stopped: false };
  }
  if (!isProcessAlive(rec.pid)) {
    removeDaemonDiscovery(resolvedDir, rec.pid);
    return { stopped: false };
  }

  const verified = await isVerifiedDaemonProcess(rec, resolvedDir);
  if (!verified) {
    process.stderr.write(
      `fk: refusing to signal unverified PID ${rec.pid} from ${daemonDiscoveryPath(resolvedDir)}; removing stale discovery file.\n`,
    );
    removeDaemonDiscovery(resolvedDir, rec.pid);
    return { stopped: false };
  }

  try {
    process.kill(rec.pid, "SIGTERM");
  } catch {
    removeDaemonDiscovery(resolvedDir, rec.pid);
    return { stopped: false };
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isProcessAlive(rec.pid)) {
      removeDaemonDiscovery(resolvedDir, rec.pid);
      return { stopped: true, pid: rec.pid };
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  if (await isVerifiedDaemonProcess(rec, resolvedDir)) {
    try {
      process.kill(rec.pid, "SIGKILL");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
        throw err;
      }
    }
  }
  removeDaemonDiscovery(resolvedDir, rec.pid);
  return { stopped: true, pid: rec.pid };
}

export async function getDaemonStatus(
  dataDir: string,
  profileId?: string,
): Promise<DaemonStatusInfo> {
  const resolvedDir = path.resolve(dataDir);
  const serviceId = resolveManagedServiceId(resolvedDir, profileId);
  const discovered = await discoverRunningDaemon(resolvedDir);
  const svc = isServiceInstalled(serviceId);
  const svcActive =
    (isDefaultDataDir(resolvedDir) || serviceId !== undefined) && isSystemdServiceActive(serviceId);
  const sockPath = discovered?.record.socketPath ?? daemonSocketPath(resolvedDir);
  let instanceId = discovered?.health.instanceId ?? discovered?.record.instanceId;
  if (!instanceId) {
    try {
      instanceId = readDaemonInstance(resolvedDir)?.instanceId;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        instanceId = undefined;
      }
    }
  }
  return {
    running: discovered !== null,
    ...(instanceId !== undefined ? { instanceId } : {}),
    dataDir: resolvedDir,
    discoveryPath: daemonDiscoveryPath(resolvedDir),
    ...(sockPath !== undefined ? { socketPath: sockPath } : {}),
    logPath: daemonLogPath(resolvedDir),
    serviceInstalled: svc.installed,
    serviceActive: svcActive,
    ...(svc.serviceName !== undefined ? { serviceName: svc.serviceName } : {}),
    ...(svc.servicePath !== undefined ? { servicePath: svc.servicePath } : {}),
    ...(discovered ? { daemon: discovered.record, health: discovered.health } : {}),
  };
}

export interface InstallServiceOptions {
  readonly dataDir: string;
  readonly profileId?: string;
  readonly host?: string;
  readonly port?: number;
  readonly defaultProvider?: string;
  readonly tokenFile?: string;
  readonly isolatedHome?: boolean;
}

export async function installDaemonService(options: InstallServiceOptions): Promise<{
  readonly serviceName: string;
  readonly servicePath: string;
  readonly daemon: DaemonDiscoveryRecord;
}> {
  const resolvedDir = path.resolve(options.dataDir);
  const serviceId = resolveManagedServiceId(resolvedDir, options.profileId);
  const { host, port } = resolveDaemonBind(resolvedDir, options.host, options.port);
  const daemonBin = resolveDaemonBinPath();
  const nodeBin = process.execPath;

  await stopDaemon(resolvedDir, serviceId);
  fs.mkdirSync(resolvedDir, { recursive: true });
  if (options.isolatedHome) {
    prepareIsolatedHome(resolvedDir);
  }

  if (process.platform === "linux") {
    const unitName = systemdServiceName(serviceId);
    let unitFile: string;
    if (serviceId === undefined) {
      unitFile = systemdUnitPath();
      fs.mkdirSync(path.dirname(unitFile), { recursive: true });
      const unit = renderSystemdUnit({
        dataDir: resolvedDir,
        nodeBin,
        daemonBin,
        host,
        port,
        ...(options.defaultProvider !== undefined
          ? { defaultProvider: options.defaultProvider }
          : {}),
        ...(options.tokenFile !== undefined ? { tokenFile: options.tokenFile } : {}),
        ...(options.isolatedHome ? { isolatedHome: true } : {}),
      });
      writeFileAtomically0600(unitFile, unit);
    } else {
      unitFile = systemdTemplateUnitPath();
      const tpl = renderSystemdTemplateUnit({ nodeBin, daemonBin });
      writeFileAtomically0600(unitFile, tpl);

      const envFile = profileEnvPath(serviceId);
      const envContent = renderProfileEnvFile({
        dataDir: resolvedDir,
        host,
        port,
        ...(options.defaultProvider !== undefined
          ? { defaultProvider: options.defaultProvider }
          : {}),
        ...(options.tokenFile !== undefined ? { tokenFile: options.tokenFile } : {}),
        ...(options.isolatedHome ? { isolatedHome: true } : {}),
      });
      writeFileAtomically0600(envFile, envContent);

      const dropInFile = systemdInstanceDropInPath(serviceId);
      const dropIn = renderSystemdInstanceDropIn({ dataDir: resolvedDir, envFile });
      writeFileAtomically0600(dropInFile, dropIn);
    }

    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
    execFileSync("systemctl", ["--user", "enable", "--now", unitName], {
      stdio: "inherit",
    });

    const started = await waitForDaemon(resolvedDir, 6000);
    if (!started) {
      throw new Error(`${unitName} started but fkd did not report healthy in ${resolvedDir}`);
    }
    return { serviceName: unitName, servicePath: unitFile, daemon: started.record };
  }

  if (process.platform === "darwin") {
    const label = launchdLabel(serviceId);
    const plistFile = launchdPlistPath(serviceId);
    const plist = renderLaunchdPlist({
      ...(serviceId !== undefined ? { profileId: serviceId } : {}),
      dataDir: resolvedDir,
      nodeBin,
      daemonBin,
      host,
      port,
      ...(options.defaultProvider !== undefined
        ? { defaultProvider: options.defaultProvider }
        : {}),
      ...(options.tokenFile !== undefined ? { tokenFile: options.tokenFile } : {}),
      ...(options.isolatedHome ? { isolatedHome: true } : {}),
    });
    writeFileAtomically0600(plistFile, plist);
    try {
      execFileSync("launchctl", ["unload", plistFile], { stdio: "ignore" });
    } catch {
      // ignore if not loaded
    }
    execFileSync("launchctl", ["load", "-w", plistFile], { stdio: "inherit" });
    const started = await waitForDaemon(resolvedDir, 6000);
    if (!started) {
      throw new Error(
        `LaunchAgent ${label} loaded but fkd did not report healthy in ${resolvedDir}`,
      );
    }
    return { serviceName: label, servicePath: plistFile, daemon: started.record };
  }

  throw new Error(
    `Service installation is supported on Linux (systemd --user) and macOS (launchd).`,
  );
}

export async function uninstallDaemonService(
  dataDir: string,
  profileId?: string,
): Promise<{
  readonly removed: boolean;
  readonly serviceName?: string;
  readonly servicePath?: string;
}> {
  const resolvedDir = path.resolve(dataDir);
  const serviceId = resolveManagedServiceId(resolvedDir, profileId);
  if (process.platform === "linux") {
    const unitName = systemdServiceName(serviceId);
    if (serviceId === undefined) {
      const unitFile = systemdUnitPath();
      if (!fs.existsSync(unitFile)) {
        await stopDaemon(resolvedDir);
        return { removed: false, serviceName: unitName, servicePath: unitFile };
      }
      try {
        execFileSync("systemctl", ["--user", "disable", "--now", unitName], {
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
        });
      } catch (err) {
        if (!isSystemdNotLoadedError(err)) {
          throw new Error(
            `Failed to disable systemd unit '${unitName}': ${extractExecErrorMessage(err)}`,
          );
        }
      }
      const prevUnitContent = fs.readFileSync(unitFile, "utf8");
      fs.rmSync(unitFile, { force: true });
      try {
        execFileSync("systemctl", ["--user", "daemon-reload"], {
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
        });
      } catch (err) {
        writeFileAtomically0600(unitFile, prevUnitContent);
        throw new Error(
          `Failed to reload systemd user daemon after removing '${unitName}': ${extractExecErrorMessage(err)}`,
        );
      }
      await stopDaemon(resolvedDir);
      return { removed: true, serviceName: unitName, servicePath: unitFile };
    }

    const envFile = profileEnvPath(serviceId);
    const dropInFile = systemdInstanceDropInPath(serviceId);
    const hadAny = fs.existsSync(envFile) || fs.existsSync(dropInFile);
    if (!hadAny) {
      await stopDaemon(resolvedDir, serviceId);
      return { removed: false, serviceName: unitName, servicePath: systemdTemplateUnitPath() };
    }
    try {
      execFileSync("systemctl", ["--user", "disable", "--now", unitName], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
    } catch (err) {
      if (!isSystemdNotLoadedError(err)) {
        throw new Error(
          `Failed to disable systemd unit '${unitName}': ${extractExecErrorMessage(err)}`,
        );
      }
    }
    const prevEnvContent = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : undefined;
    const prevDropInContent = fs.existsSync(dropInFile)
      ? fs.readFileSync(dropInFile, "utf8")
      : undefined;
    const tplFile = systemdTemplateUnitPath();
    const prevTplContent = fs.existsSync(tplFile) ? fs.readFileSync(tplFile, "utf8") : undefined;

    fs.rmSync(envFile, { force: true });
    // Remove only our managed drop-in file; never recursively delete user overrides in .service.d/.
    fs.rmSync(dropInFile, { force: true });
    try {
      fs.rmdirSync(path.dirname(dropInFile));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") {
        throw err;
      }
    }
    // Remove the shared template only when no other named profile .env files remain.
    const profilesEnvDir = path.dirname(envFile);
    const remaining = fs.existsSync(profilesEnvDir)
      ? fs.readdirSync(profilesEnvDir).filter((f) => f.endsWith(".env"))
      : [];
    if (remaining.length === 0 && fs.existsSync(tplFile)) {
      fs.rmSync(tplFile, { force: true });
    }
    try {
      execFileSync("systemctl", ["--user", "daemon-reload"], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
    } catch (err) {
      if (prevEnvContent !== undefined) writeFileAtomically0600(envFile, prevEnvContent);
      if (prevDropInContent !== undefined) writeFileAtomically0600(dropInFile, prevDropInContent);
      if (prevTplContent !== undefined && !fs.existsSync(tplFile)) {
        writeFileAtomically0600(tplFile, prevTplContent);
      }
      throw new Error(
        `Failed to reload systemd user daemon after removing '${unitName}': ${extractExecErrorMessage(err)}`,
      );
    }
    await stopDaemon(resolvedDir, serviceId);
    return { removed: true, serviceName: unitName, servicePath: tplFile };
  }

  if (process.platform === "darwin") {
    const label = launchdLabel(serviceId);
    const plistFile = launchdPlistPath(serviceId);
    if (!fs.existsSync(plistFile)) {
      await stopDaemon(resolvedDir, serviceId);
      return { removed: false, serviceName: label, servicePath: plistFile };
    }
    try {
      execFileSync("launchctl", ["unload", "-w", plistFile], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
    } catch (err) {
      if (!isLaunchdNotLoadedError(err)) {
        throw new Error(`Failed to unload LaunchAgent '${label}': ${extractExecErrorMessage(err)}`);
      }
    }
    fs.rmSync(plistFile, { force: true });
    await stopDaemon(resolvedDir, serviceId);
    return { removed: true, serviceName: label, servicePath: plistFile };
  }

  await stopDaemon(resolvedDir, serviceId);
  return { removed: false };
}

/**
 * Send a JSON POST request to a running `fkd` daemon over either a Unix domain socket or HTTP URL.
 */
export async function daemonHttpPost<T = Record<string, unknown>>(
  target: { readonly socketPath?: string; readonly url?: string; readonly apiToken?: string },
  route: string,
  body: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<{ readonly status: number; readonly data: T }> {
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  };
  if (target.apiToken) {
    headers["Authorization"] = `Bearer ${target.apiToken}`;
  }

  if (target.socketPath && fs.existsSync(target.socketPath)) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: target.socketPath,
          path: route,
          method: "POST",
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
          );
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            try {
              const data = (raw ? JSON.parse(raw) : {}) as T;
              resolve({ status: res.statusCode ?? 500, data });
            } catch {
              reject(new Error(`Invalid JSON response from fkd (${res.statusCode}): ${raw}`));
            }
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Request to ${route} timed out after ${timeoutMs}ms`));
      });
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
  }

  if (!target.url) {
    throw new Error("No running fkd socketPath or url available.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${target.url.replace(/\/$/, "")}${route}`, {
      method: "POST",
      headers: headers as Record<string, string>,
      body: payload,
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}
