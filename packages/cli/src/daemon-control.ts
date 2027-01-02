import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DAEMON_PORT, defaultDataDir } from "./config.js";
import { SettingsStore } from "./settings.js";

export interface DaemonDiscoveryRecord {
  readonly pid: number;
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
  readonly dataDir: string;
  readonly discoveryPath: string;
  readonly socketPath?: string;
  readonly logPath: string;
  readonly serviceInstalled: boolean;
  readonly serviceActive: boolean;
  readonly servicePath?: string;
  readonly daemon?: DaemonDiscoveryRecord;
  readonly health?: DaemonHealthProbe;
}

const SYSTEMD_UNIT_NAME = "pitchfork.service";
const LAUNCHD_LABEL = "com.pitchfork.fkd";

export function daemonDiscoveryPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "daemon.json");
}

export function daemonLogPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "fkd.log");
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

  return { record: rec, health };
}

function systemdUnitPath(): string {
  const configHome = process.env["XDG_CONFIG_HOME"] || path.join(os.homedir(), ".config");
  return path.join(configHome, "systemd", "user", SYSTEMD_UNIT_NAME);
}

function launchdPlistPath(): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

function isDefaultDataDir(dataDir: string): boolean {
  return path.resolve(dataDir) === path.resolve(defaultDataDir());
}

export function isServiceInstalled(): {
  readonly installed: boolean;
  readonly servicePath?: string;
} {
  if (process.platform === "linux") {
    const p = systemdUnitPath();
    return { installed: fs.existsSync(p), servicePath: p };
  }
  if (process.platform === "darwin") {
    const p = launchdPlistPath();
    return { installed: fs.existsSync(p), servicePath: p };
  }
  return { installed: false };
}

export function isSystemdServiceActive(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const out = execFileSync("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME], {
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
  readonly host?: string;
  readonly port?: number;
  readonly defaultProvider?: string;
  readonly defaultModel?: string;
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
  const existing = await discoverRunningDaemon(resolvedDir);
  if (existing) {
    return { ...existing, startedByCall: false };
  }

  if (
    isDefaultDataDir(resolvedDir) &&
    process.platform === "linux" &&
    isServiceInstalled().installed
  ) {
    try {
      execFileSync("systemctl", ["--user", "start", SYSTEMD_UNIT_NAME], {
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

  try {
    const child = spawn(process.execPath, spawnArgs, {
      cwd: os.homedir(),
      env: process.env,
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

export async function stopDaemon(
  dataDir: string,
): Promise<{ readonly stopped: boolean; readonly pid?: number }> {
  const resolvedDir = path.resolve(dataDir);

  if (isDefaultDataDir(resolvedDir) && isSystemdServiceActive()) {
    const prev = readDaemonDiscovery(resolvedDir);
    execFileSync("systemctl", ["--user", "stop", SYSTEMD_UNIT_NAME], {
      stdio: "ignore",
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

  try {
    process.kill(rec.pid, "SIGKILL");
  } catch {
    // ignore
  }
  removeDaemonDiscovery(resolvedDir, rec.pid);
  return { stopped: true, pid: rec.pid };
}

export async function getDaemonStatus(dataDir: string): Promise<DaemonStatusInfo> {
  const resolvedDir = path.resolve(dataDir);
  const discovered = await discoverRunningDaemon(resolvedDir);
  const svc = isServiceInstalled();
  const svcActive = isDefaultDataDir(resolvedDir) && isSystemdServiceActive();
  const sockPath = discovered?.record.socketPath ?? daemonSocketPath(resolvedDir);
  return {
    running: discovered !== null,
    dataDir: resolvedDir,
    discoveryPath: daemonDiscoveryPath(resolvedDir),
    ...(sockPath !== undefined ? { socketPath: sockPath } : {}),
    logPath: daemonLogPath(resolvedDir),
    serviceInstalled: svc.installed,
    serviceActive: svcActive,
    ...(svc.servicePath !== undefined ? { servicePath: svc.servicePath } : {}),
    ...(discovered ? { daemon: discovered.record, health: discovered.health } : {}),
  };
}

export interface InstallServiceOptions {
  readonly dataDir: string;
  readonly host?: string;
  readonly port?: number;
  readonly defaultProvider?: string;
}

export async function installDaemonService(
  options: InstallServiceOptions,
): Promise<{ readonly servicePath: string; readonly daemon: DaemonDiscoveryRecord }> {
  const resolvedDir = path.resolve(options.dataDir);
  const { host, port } = resolveDaemonBind(resolvedDir, options.host, options.port);
  const daemonBin = resolveDaemonBinPath();
  const nodeBin = process.execPath;

  await stopDaemon(resolvedDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const localBin = path.join(os.homedir(), ".local", "bin");
  const pathParts = (process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin").split(path.delimiter);
  if (!pathParts.includes(localBin)) {
    pathParts.unshift(localBin);
  }
  const effectivePath = pathParts.join(path.delimiter);

  if (process.platform === "linux") {
    const unitFile = systemdUnitPath();
    fs.mkdirSync(path.dirname(unitFile), { recursive: true });

    const execArgs = [
      nodeBin,
      daemonBin,
      "--data-dir",
      resolvedDir,
      "--host",
      host,
      "--port",
      String(port),
      ...(options.defaultProvider ? ["--provider", options.defaultProvider] : []),
    ]
      .map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
      .join(" ");

    const unit = [
      "[Unit]",
      "Description=Pitchfork (fkd) Continuous Ledger Agent Daemon",
      "After=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `WorkingDirectory=${os.homedir()}`,
      `ExecStart=${execArgs}`,
      `Environment="PATH=${effectivePath}"`,
      `Environment="HOME=${os.homedir()}"`,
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

    fs.writeFileSync(unitFile, unit, "utf8");
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
    execFileSync("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME], {
      stdio: "inherit",
    });

    const started = await waitForDaemon(resolvedDir, 6000);
    if (!started) {
      throw new Error(`pitchfork.service started but fkd did not report healthy in ${resolvedDir}`);
    }
    return { servicePath: unitFile, daemon: started.record };
  }

  if (process.platform === "darwin") {
    const plistFile = launchdPlistPath();
    fs.mkdirSync(path.dirname(plistFile), { recursive: true });
    const args = [
      nodeBin,
      daemonBin,
      "--data-dir",
      resolvedDir,
      "--host",
      host,
      "--port",
      String(port),
      ...(options.defaultProvider ? ["--provider", options.defaultProvider] : []),
    ];
    const xmlEscape = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const plist = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<plist version="1.0">`,
      `<dict>`,
      `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
      `  <key>ProgramArguments</key>`,
      `  <array>`,
      ...args.map((a) => `    <string>${xmlEscape(a)}</string>`),
      `  </array>`,
      `  <key>EnvironmentVariables</key>`,
      `  <dict>`,
      `    <key>PATH</key><string>${xmlEscape(effectivePath)}</string>`,
      `    <key>HOME</key><string>${xmlEscape(os.homedir())}</string>`,
      `  </dict>`,
      `  <key>WorkingDirectory</key><string>${xmlEscape(os.homedir())}</string>`,
      `  <key>StandardOutPath</key><string>${xmlEscape(daemonLogPath(resolvedDir))}</string>`,
      `  <key>StandardErrorPath</key><string>${xmlEscape(daemonLogPath(resolvedDir))}</string>`,
      `  <key>RunAtLoad</key><true/>`,
      `  <key>KeepAlive</key><true/>`,
      `</dict>`,
      `</plist>`,
      "",
    ].join("\n");

    fs.writeFileSync(plistFile, plist, "utf8");
    try {
      execFileSync("launchctl", ["unload", plistFile], { stdio: "ignore" });
    } catch {
      // ignore if not loaded
    }
    execFileSync("launchctl", ["load", "-w", plistFile], { stdio: "inherit" });
    const started = await waitForDaemon(resolvedDir, 6000);
    if (!started) {
      throw new Error(`LaunchAgent loaded but fkd did not report healthy in ${resolvedDir}`);
    }
    return { servicePath: plistFile, daemon: started.record };
  }

  throw new Error(
    `Service installation is supported on Linux (systemd --user) and macOS (launchd).`,
  );
}

export async function uninstallDaemonService(
  dataDir: string,
): Promise<{ readonly removed: boolean; readonly servicePath?: string }> {
  const resolvedDir = path.resolve(dataDir);
  if (process.platform === "linux") {
    const unitFile = systemdUnitPath();
    if (!fs.existsSync(unitFile)) {
      await stopDaemon(resolvedDir);
      return { removed: false, servicePath: unitFile };
    }
    try {
      execFileSync("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME], {
        stdio: "ignore",
      });
    } catch {
      // ignore
    }
    fs.rmSync(unitFile, { force: true });
    try {
      execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    } catch {
      // ignore
    }
    await stopDaemon(resolvedDir);
    return { removed: true, servicePath: unitFile };
  }

  if (process.platform === "darwin") {
    const plistFile = launchdPlistPath();
    if (!fs.existsSync(plistFile)) {
      await stopDaemon(resolvedDir);
      return { removed: false, servicePath: plistFile };
    }
    try {
      execFileSync("launchctl", ["unload", "-w", plistFile], { stdio: "ignore" });
    } catch {
      // ignore
    }
    fs.rmSync(plistFile, { force: true });
    await stopDaemon(resolvedDir);
    return { removed: true, servicePath: plistFile };
  }

  await stopDaemon(resolvedDir);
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
