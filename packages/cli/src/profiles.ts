import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { GitWikiStore } from "@pitchfork/wiki";
import {
  DEFAULT_DAEMON_PORT,
  defaultDataDir,
  defaultProfilesDir,
  isLoopbackHost,
} from "./config.js";
import {
  ensureDaemonInstance,
  ensureDaemonRunning,
  getDaemonStatus,
  installDaemonService,
  isDefaultDataDir,
  prepareIsolatedHome,
  readDaemonInstance,
  stopDaemon,
  uninstallDaemonService,
  verifyDaemonInstanceId,
} from "./daemon-control.js";
import {
  addServerProfile,
  type BaseWikiMeta,
  defaultServersFile,
  inferProfileKind,
  isValidProfileAccent,
  isValidServerId,
  PROFILE_ACCENTS,
  type ProfileAccent,
  type ProfileIsolation,
  readServersConfig,
  removeServerProfile,
  resolveActiveServer,
  resolveServerProfile,
  type ServerProfile,
  type ServersConfig,
  ServersConfigError,
  slugifyServerId,
  useServerProfile,
  validateServerUrl,
  writeProfileTokenFile,
} from "./servers-store.js";
import { SettingsStore } from "./settings.js";

const DEFAULT_BASE_WIKI_EXCLUDED_ROOTS = new Set(["monologue", "projects"]);
const MAX_PORT_SCAN = 200;

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileError";
  }
}

export function isolationNotice(isolation: ProfileIsolation): string {
  switch (isolation) {
    case "same-user":
      return "Isolation: same-user — shares your OS user, SSH keys, and CLI logins. For NDA/client work, run on a separate OS user, container, or VM and connect as remote.";
    case "isolated-env":
    case "isolated-home":
      return `Isolation: ${isolation} — uses a dedicated HOME and XDG_* inside the profile data dir (still same OS UID, not an adversarial boundary).`;
    case "separate-user":
      return "Isolation: separate-user — separate OS user boundary.";
    case "remote-host":
      return "Isolation: remote-host — remote daemon boundary over authenticated HTTP/HTTPS.";
  }
}

function assertNoSymlinkAncestors(rawPath: string, label: string): void {
  const resolved = path.resolve(rawPath);
  const root = path.parse(resolved).root;
  const parts = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let cur = root;
  if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) {
    throw new ProfileError(`Refusing to traverse symlink '${cur}' in ${label}`);
  }
  for (const part of parts) {
    cur = path.join(cur, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Remaining components do not exist yet.
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new ProfileError(`Refusing to traverse symlink '${cur}' in ${label}`);
    }
  }
}

function isPathSameOrAncestor(maybeAncestor: string, target: string): boolean {
  const rel = path.relative(maybeAncestor, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function realpathOrResolved(p: string): string {
  const resolved = path.resolve(p);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

function assertSafeDirectoryPath(rawPath: string, label: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new ProfileError(`Invalid ${label}: must be a non-empty path`);
  }
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new ProfileError(`Invalid ${label}: contains control characters`);
    }
  }
  if (rawPath.split(/[\\/]/).includes("..")) {
    throw new ProfileError(`Invalid ${label}: must not contain '..' traversal`);
  }
  const resolved = path.resolve(rawPath);
  assertNoSymlinkAncestors(resolved, label);
  const root = path.parse(resolved).root;
  const home = realpathOrResolved(os.homedir());
  const tmp = realpathOrResolved(os.tmpdir());
  const profilesRoot = realpathOrResolved(defaultProfilesDir());
  const defaultDir = realpathOrResolved(defaultDataDir());
  if (
    resolved === root ||
    isPathSameOrAncestor(resolved, home) ||
    isPathSameOrAncestor(resolved, tmp) ||
    isPathSameOrAncestor(resolved, defaultDir) ||
    resolved === profilesRoot
  ) {
    throw new ProfileError(`Refusing to use '${resolved}' as ${label}`);
  }
  if (fs.existsSync(resolved)) {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new ProfileError(`Refusing to use symlink '${resolved}' as ${label}`);
    }
    if (!stat.isDirectory()) {
      throw new ProfileError(`Expected directory at '${resolved}' for ${label}`);
    }
    const real = fs.realpathSync(resolved);
    if (
      real === root ||
      isPathSameOrAncestor(real, home) ||
      isPathSameOrAncestor(real, tmp) ||
      isPathSameOrAncestor(real, defaultDir) ||
      real === profilesRoot
    ) {
      throw new ProfileError(`Refusing to use '${real}' as ${label}`);
    }
  }
  return resolved;
}

function assertSafeProfileDataDirForDelete(rawPath: string): string {
  const candidate = assertSafeDirectoryPath(rawPath, "profile data dir");
  const profilesRoot = path.resolve(defaultProfilesDir());
  assertNoSymlinkAncestors(profilesRoot, "profiles root");
  const realProfilesRoot = realpathOrResolved(profilesRoot);
  const realDefault = realpathOrResolved(defaultDataDir());
  const realHome = realpathOrResolved(os.homedir());
  const realTmp = realpathOrResolved(os.tmpdir());
  const realCandidate = realpathOrResolved(candidate);

  if (
    realCandidate === realProfilesRoot ||
    !isStrictlyInside(realProfilesRoot, realCandidate) ||
    isPathSameOrAncestor(realCandidate, realDefault) ||
    isPathSameOrAncestor(realCandidate, realHome) ||
    isPathSameOrAncestor(realCandidate, realTmp)
  ) {
    throw new ProfileError(
      `Refusing to delete '${realCandidate}': must be strictly inside '${realProfilesRoot}' and never equal to or an ancestor of the default data dir or home directory.`,
    );
  }
  return candidate;
}

export function resolveProfileDataDir(profileId: string, customDataDir?: string): string {
  if (!isValidServerId(profileId)) {
    throw new ProfileError(`Invalid profile id '${profileId}'`);
  }
  if (customDataDir !== undefined) {
    const resolved = assertSafeDirectoryPath(customDataDir, "profile data dir");
    if (isDefaultDataDir(resolved)) {
      throw new ProfileError(
        `Refusing to bind a new profile to the default data directory '${resolved}'`,
      );
    }
    return resolved;
  }
  const profilesRoot = path.resolve(defaultProfilesDir());
  assertNoSymlinkAncestors(profilesRoot, "profiles root");
  const candidate = path.resolve(profilesRoot, profileId);
  assertNoSymlinkAncestors(candidate, "profile data dir");
  if (!isStrictlyInside(profilesRoot, candidate)) {
    throw new ProfileError(`Invalid profile data dir derived from id '${profileId}'`);
  }
  if (fs.existsSync(candidate)) {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new ProfileError(`Refusing to use symlinked profile data dir '${candidate}'`);
    }
    if (!stat.isDirectory()) {
      throw new ProfileError(`Profile data dir path is not a directory: '${candidate}'`);
    }
  }
  return candidate;
}

export function usedPortsFromConfig(config: ServersConfig): Set<number> {
  const ports = new Set<number>([DEFAULT_DAEMON_PORT]);
  for (const s of config.servers) {
    if (!URL.canParse(s.url)) continue;
    const parsed = new URL(s.url);
    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
        ports.add(portNum);
      }
    } else {
      ports.add(parsed.protocol === "https:" ? 443 : 80);
    }
  }
  return ports;
}

export function isTcpPortFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function allocateProfilePort(
  options: {
    readonly host?: string;
    readonly reservedPorts?: ReadonlySet<number>;
    readonly startPort?: number;
    readonly maxAttempts?: number;
  } = {},
): Promise<number> {
  const host = options.host ?? "127.0.0.1";
  const startPort = options.startPort ?? DEFAULT_DAEMON_PORT + 1;
  const maxAttempts = options.maxAttempts ?? MAX_PORT_SCAN;
  const reserved = options.reservedPorts ?? new Set<number>([DEFAULT_DAEMON_PORT]);
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidate = startPort + offset;
    if (candidate > 65535) break;
    if (candidate === DEFAULT_DAEMON_PORT || reserved.has(candidate)) continue;
    if (await isTcpPortFree(candidate, host)) {
      return candidate;
    }
  }
  throw new ProfileError(
    `Could not find a free TCP port starting at ${startPort} (scanned ${maxAttempts} ports)`,
  );
}

function normalizeWikiAllowPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) {
    throw new ProfileError(`Invalid base wiki path '${raw}'`);
  }
  const clean = trimmed.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = clean.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes("..") || segments.includes(".")) {
    throw new ProfileError(`Invalid base wiki path '${raw}'`);
  }
  return `/${segments.join("/")}`;
}

function isAllowedBaseWikiRelPath(relPosix: string, allowedPaths?: readonly string[]): boolean {
  const segments = relPosix.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes("..") || segments.includes(".git")) {
    return false;
  }
  const normalized = `/${segments.join("/")}`;
  if (allowedPaths && allowedPaths.length > 0) {
    return allowedPaths.some((allow) => normalized === allow || normalized.startsWith(`${allow}/`));
  }
  const top = segments[0]!.toLowerCase();
  return !DEFAULT_BASE_WIKI_EXCLUDED_ROOTS.has(top);
}

function collectMarkdownFilesSafe(
  rootDir: string,
  currentDir: string,
  allowedPaths: readonly string[] | undefined,
  out: { readonly relPosix: string; readonly absPath: string }[],
): void {
  const entries = fs.readdirSync(currentDir);
  for (const entry of entries) {
    if (entry === ".git") continue;
    const abs = path.join(currentDir, entry);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new ProfileError(`Refusing to copy symlink from base wiki: '${abs}'`);
    }
    const relPosix = path.relative(rootDir, abs).split(path.sep).join("/");
    if (stat.isDirectory()) {
      if (!allowedPaths || allowedPaths.length === 0) {
        const top = relPosix.split("/")[0]?.toLowerCase() ?? "";
        if (DEFAULT_BASE_WIKI_EXCLUDED_ROOTS.has(top)) continue;
      }
      collectMarkdownFilesSafe(rootDir, abs, allowedPaths, out);
      continue;
    }
    if (!stat.isFile() || !entry.endsWith(".md")) continue;
    if (isAllowedBaseWikiRelPath(relPosix, allowedPaths)) {
      out.push({ relPosix, absPath: abs });
    }
  }
}

/**
 * One-way seeds a profile's wiki from a local directory/repo without configuring
 * any Git remote. Rejects symlinks, traversal, and excludes `/monologue/` and
 * `/projects/` unless explicitly allowlisted via `allowedPaths`.
 */
export function seedBaseWikiOneWay(
  source: string,
  targetWikiDir: string,
  allowedPaths?: readonly string[],
): BaseWikiMeta {
  const trimmedSource = source.trim();
  if (!trimmedSource) {
    throw new ProfileError("Base wiki source must not be empty");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmedSource)) {
    throw new ProfileError(
      "Remote URL base wiki seeding is not enabled in Phase 1; pass a local directory path instead.",
    );
  }
  const sourceDir = path.resolve(trimmedSource);
  let sourceStat: fs.Stats;
  try {
    sourceStat = fs.lstatSync(sourceDir);
  } catch (err) {
    throw new ProfileError(
      `Base wiki source could not be read: '${sourceDir}' (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (sourceStat.isSymbolicLink()) {
    throw new ProfileError(`Base wiki source must not be a symlink: '${sourceDir}'`);
  }
  if (!sourceStat.isDirectory()) {
    throw new ProfileError(`Base wiki source must be a directory: '${sourceDir}'`);
  }

  const normalizedPaths = allowedPaths?.map(normalizeWikiAllowPath);
  const files: { readonly relPosix: string; readonly absPath: string }[] = [];
  collectMarkdownFilesSafe(sourceDir, sourceDir, normalizedPaths, files);

  let commit: string | undefined;
  if (fs.existsSync(path.join(sourceDir, ".git"))) {
    try {
      const head = execFileSync("git", ["-C", sourceDir, "rev-parse", "--short=12", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      }).trim();
      if (/^[0-9a-fA-F]{7,64}$/.test(head)) {
        commit = head;
      }
    } catch (err) {
      process.stderr.write(
        `fk: could not read base wiki git HEAD (${err instanceof Error ? err.message : String(err)})\n`,
      );
    }
  }

  // Ensure every component of the target wiki dir is free of symlinks before seeding.
  const resolvedWikiDir = path.resolve(targetWikiDir);
  assertNoSymlinkAncestors(resolvedWikiDir, "target wiki dir");

  // Ensure the target wiki git repo exists cleanly with zero remotes.
  new GitWikiStore(resolvedWikiDir);

  const copiedRelPaths: string[] = [];
  for (const file of files) {
    const segments = file.relPosix.split("/");
    const dest = path.resolve(resolvedWikiDir, ...segments);
    if (!isStrictlyInside(resolvedWikiDir, dest)) {
      throw new ProfileError(`Refusing to write base wiki path outside target: '${file.relPosix}'`);
    }
    // Check every directory component and create missing directories safely without following symlinks.
    let curDir = resolvedWikiDir;
    for (let i = 0; i < segments.length - 1; i++) {
      curDir = path.join(curDir, segments[i]!);
      try {
        const stat = fs.lstatSync(curDir);
        if (stat.isSymbolicLink()) {
          throw new ProfileError(`Refusing to traverse symlink in target wiki: '${curDir}'`);
        }
        if (!stat.isDirectory()) {
          throw new ProfileError(`Expected directory in target wiki: '${curDir}'`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          fs.mkdirSync(curDir, { mode: 0o700 });
        } else {
          throw err;
        }
      }
    }
    // Reject existing or dangling symlinks at destination.
    try {
      const destStat = fs.lstatSync(dest);
      if (destStat.isSymbolicLink()) {
        throw new ProfileError(`Refusing to overwrite symlink in target wiki: '${dest}'`);
      }
      if (!destStat.isFile()) {
        throw new ProfileError(`Refusing to overwrite non-file in target wiki: '${dest}'`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
    fs.copyFileSync(file.absPath, dest);
    copiedRelPaths.push(file.relPosix);
  }

  // Strip any configured Git remotes so the seeded wiki is strictly one-way.
  const listRemotes = (): string[] =>
    execFileSync("git", ["-C", resolvedWikiDir, "remote"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  for (const remote of listRemotes()) {
    execFileSync("git", ["-C", resolvedWikiDir, "remote", "remove", remote], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
  }
  const remainingRemotes = listRemotes();
  if (remainingRemotes.length > 0) {
    throw new ProfileError(
      `Seeded wiki still has Git remote(s) configured: ${remainingRemotes.join(", ")}`,
    );
  }

  if (copiedRelPaths.length > 0) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Pitchfork Profile Seed",
      GIT_AUTHOR_EMAIL: "profile@pitchfork.local",
      GIT_COMMITTER_NAME: "Pitchfork Profile Seed",
      GIT_COMMITTER_EMAIL: "profile@pitchfork.local",
    };
    execFileSync("git", ["-C", resolvedWikiDir, "add", "--", ...copiedRelPaths], {
      env,
      stdio: "ignore",
      timeout: 10_000,
    });
    const status = execFileSync("git", ["-C", resolvedWikiDir, "status", "--porcelain"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    if (status.length > 0) {
      const msg = commit
        ? `bootstrap: seed from base wiki ${commit}`
        : "bootstrap: seed from base wiki";
      execFileSync("git", ["-C", resolvedWikiDir, "commit", "-m", msg], {
        env,
        stdio: "ignore",
        timeout: 10_000,
      });
    }
  }

  return {
    source: sourceDir,
    ...(normalizedPaths && normalizedPaths.length > 0 ? { paths: normalizedPaths } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

export interface CreateLocalProfileOptions {
  readonly name: string;
  readonly id?: string;
  readonly accent?: ProfileAccent;
  readonly host?: string;
  readonly port?: number;
  readonly dataDir?: string;
  readonly defaultCwd?: string;
  readonly provider?: string;
  readonly isolation?: "same-user" | "isolated-env" | "isolated-home";
  readonly baseWiki?: string;
  readonly baseWikiPaths?: readonly string[];
  readonly noService?: boolean;
  readonly noStart?: boolean;
  readonly noToken?: boolean;
  readonly setActive?: boolean;
  readonly serversFile?: string;
}

export interface CreateProfileResult {
  readonly profile: ServerProfile;
  readonly config: ServersConfig;
  readonly filePath: string;
  readonly started: boolean;
  readonly serviceInstalled: boolean;
  readonly notice: string;
}

export async function createLocalProfile(
  options: CreateLocalProfileOptions,
): Promise<CreateProfileResult> {
  const serversPath = defaultServersFile(options.serversFile);
  const existing = readServersConfig(serversPath);
  const name = options.name.trim();
  if (!name) {
    throw new ProfileError("Profile name is required");
  }
  const id = options.id !== undefined ? options.id.trim() : slugifyServerId(name);
  if (!isValidServerId(id)) {
    throw new ProfileError(`Invalid profile id '${id}'`);
  }
  if (existing.servers.some((s) => s.id === id)) {
    throw new ProfileError(`Profile with id '${id}' already exists`);
  }
  if (existing.servers.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    throw new ProfileError(`Profile with name '${name}' already exists`);
  }
  if (options.accent !== undefined && !isValidProfileAccent(options.accent)) {
    throw new ProfileError(
      `Invalid accent '${options.accent}' (expected ${PROFILE_ACCENTS.join(" | ")})`,
    );
  }

  const host = (options.host ?? "127.0.0.1").trim();
  if (!isLoopbackHost(host) && options.noToken) {
    throw new ProfileError(
      "Refusing to create a non-loopback profile without a bearer token; remove --no-token or bind to 127.0.0.1.",
    );
  }

  const reservedPorts = usedPortsFromConfig(existing);
  const port =
    options.port !== undefined
      ? options.port
      : await allocateProfilePort({
          host: isLoopbackHost(host) ? host : "127.0.0.1",
          reservedPorts,
        });
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ProfileError(`Invalid port '${options.port}' (must be 1..65535)`);
  }

  const dataDir = resolveProfileDataDir(id, options.dataDir);
  const isolation: ProfileIsolation = options.isolation ?? "same-user";
  const isIsolatedHome = isolation === "isolated-env" || isolation === "isolated-home";
  const defaultCwd =
    options.defaultCwd !== undefined
      ? assertSafeDirectoryPath(options.defaultCwd, "defaultCwd")
      : undefined;

  const createdDataDir = !fs.existsSync(dataDir);
  let createdTokenFile: string | undefined;
  let installedService = false;
  let started = false;

  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (isIsolatedHome) {
      prepareIsolatedHome(dataDir);
    }

    const settingsStore = new SettingsStore(dataDir);
    settingsStore.update({
      daemon: { host, port },
      ...(defaultCwd !== undefined ? { runtime: { defaultCwd } } : {}),
    });

    const instance = ensureDaemonInstance(dataDir);

    let baseWikiMeta: BaseWikiMeta | undefined;
    if (options.baseWiki !== undefined) {
      baseWikiMeta = seedBaseWikiOneWay(
        options.baseWiki,
        path.join(dataDir, "wiki"),
        options.baseWikiPaths,
      );
    }

    if (!options.noToken) {
      const secret = crypto.randomBytes(32).toString("base64url");
      createdTokenFile = writeProfileTokenFile(serversPath, id, secret);
    }

    let serviceName: string | undefined;
    if (!options.noStart) {
      if (!options.noService) {
        const svc = await installDaemonService({
          dataDir,
          profileId: id,
          host,
          port,
          ...(options.provider !== undefined ? { defaultProvider: options.provider } : {}),
          ...(createdTokenFile !== undefined ? { tokenFile: createdTokenFile } : {}),
          ...(isIsolatedHome ? { isolatedHome: true } : {}),
        });
        installedService = true;
        started = true;
        serviceName = svc.serviceName;
      } else {
        await ensureDaemonRunning({
          dataDir,
          profileId: id,
          host,
          port,
          ...(options.provider !== undefined ? { defaultProvider: options.provider } : {}),
          ...(createdTokenFile !== undefined ? { tokenFile: createdTokenFile } : {}),
          ...(isIsolatedHome ? { isolatedHome: true } : {}),
        });
        started = true;
      }
    }

    const urlHost = host === "0.0.0.0" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
    const url = validateServerUrl(`http://${urlHost}:${port}`);
    const saved = addServerProfile(
      {
        id,
        name,
        url,
        kind: "local",
        isolation,
        dataDir,
        instanceId: instance.instanceId,
        ...(options.accent !== undefined ? { accent: options.accent } : {}),
        ...(createdTokenFile !== undefined ? { tokenFile: createdTokenFile } : {}),
        ...(serviceName !== undefined ? { service: serviceName } : {}),
        ...(defaultCwd !== undefined ? { defaultCwd } : {}),
        ...(baseWikiMeta !== undefined ? { baseWiki: baseWikiMeta } : {}),
        ...(options.setActive ? { setActive: true } : {}),
      },
      serversPath,
    );

    return {
      profile: saved.profile,
      config: saved.config,
      filePath: saved.filePath,
      started,
      serviceInstalled: installedService,
      notice: isolationNotice(isolation),
    };
  } catch (err) {
    const warnRollback = (step: string, rollbackErr: unknown) => {
      process.stderr.write(
        `fk: rollback '${step}' failed: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}\n`,
      );
    };
    if (installedService) {
      try {
        await uninstallDaemonService(dataDir, id);
      } catch (rollbackErr) {
        warnRollback("uninstall service", rollbackErr);
      }
    } else if (started) {
      try {
        await stopDaemon(dataDir, id);
      } catch (rollbackErr) {
        warnRollback("stop daemon", rollbackErr);
      }
    }
    if (createdTokenFile) {
      fs.rmSync(createdTokenFile, { force: true });
    }
    if (createdDataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    throw err;
  }
}

export interface CreateRemoteProfileOptions {
  readonly name: string;
  readonly url: string;
  readonly id?: string;
  readonly accent?: ProfileAccent;
  readonly tokenFile?: string;
  readonly tokenEnv?: string;
  readonly setActive?: boolean;
  readonly serversFile?: string;
}

export function createRemoteProfile(options: CreateRemoteProfileOptions): CreateProfileResult {
  if (options.tokenFile && options.tokenEnv) {
    throw new ProfileError("Specify either --token-file or --token-env, not both");
  }
  if (options.accent !== undefined && !isValidProfileAccent(options.accent)) {
    throw new ProfileError(
      `Invalid accent '${options.accent}' (expected ${PROFILE_ACCENTS.join(" | ")})`,
    );
  }
  const saved = addServerProfile(
    {
      name: options.name,
      url: options.url,
      kind: "remote",
      isolation: "remote-host",
      ...(options.id !== undefined ? { id: options.id } : {}),
      ...(options.accent !== undefined ? { accent: options.accent } : {}),
      ...(options.tokenFile !== undefined ? { tokenFile: options.tokenFile } : {}),
      ...(options.tokenEnv !== undefined ? { tokenEnv: options.tokenEnv } : {}),
      ...(options.setActive ? { setActive: true } : {}),
    },
    options.serversFile,
  );
  return {
    profile: saved.profile,
    config: saved.config,
    filePath: saved.filePath,
    started: false,
    serviceInstalled: false,
    notice: isolationNotice("remote-host"),
  };
}

function isPathManagedTokenFile(
  serversFilePath: string,
  profileId: string,
  tokenFile: string,
): boolean {
  const expected = path.resolve(
    path.dirname(path.resolve(serversFilePath)),
    "tokens",
    `${profileId}.token`,
  );
  return path.resolve(tokenFile) === expected;
}

export async function removeProfile(
  nameOrId: string,
  options: {
    readonly deleteData?: boolean;
    readonly serversFile?: string;
  } = {},
): Promise<{
  readonly removed: ServerProfile;
  readonly config: ServersConfig;
  readonly filePath: string;
  readonly deletedDataDir?: string;
  readonly serviceRemoved: boolean;
}> {
  const serversPath = defaultServersFile(options.serversFile);
  const existing = readServersConfig(serversPath);
  const profile = resolveServerProfile(existing, nameOrId);
  if (!profile) {
    throw new ProfileError(`Profile '${nameOrId}' not found`);
  }

  const kind = inferProfileKind(profile);
  const isDefault = profile.dataDir ? isDefaultDataDir(profile.dataDir) : false;

  if (options.deleteData) {
    if (kind === "remote" || !profile.dataDir) {
      throw new ProfileError(
        `Profile '${profile.name}' is a remote profile and has no local dataDir to delete.`,
      );
    }
    if (profile.id === "default" || isDefault) {
      throw new ProfileError(
        `Refusing to delete the default Pitchfork data directory '${profile.dataDir}'.`,
      );
    }
    const candidate = assertSafeProfileDataDirForDelete(profile.dataDir);
    if (fs.existsSync(candidate)) {
      if (profile.instanceId) {
        const inst = readDaemonInstance(candidate);
        if (inst && inst.instanceId !== profile.instanceId) {
          throw new ProfileError(
            `Refusing to delete '${candidate}': instance.json (${inst.instanceId}) does not match profile instanceId (${profile.instanceId}).`,
          );
        }
      }
    }
  }

  let serviceRemoved = false;
  if (kind === "local" && profile.dataDir && !isDefault) {
    const uninstalled = await uninstallDaemonService(profile.dataDir, profile.id);
    serviceRemoved = uninstalled.removed;
  }

  const res = removeServerProfile(profile.id, serversPath);

  if (profile.tokenFile && isPathManagedTokenFile(serversPath, profile.id, profile.tokenFile)) {
    try {
      const stat = fs.lstatSync(profile.tokenFile);
      if (!stat.isSymbolicLink() && stat.isFile()) {
        fs.rmSync(profile.tokenFile, { force: true });
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }

  let deletedDataDir: string | undefined;
  if (options.deleteData && profile.dataDir) {
    const target = assertSafeProfileDataDirForDelete(profile.dataDir);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      deletedDataDir = target;
    }
  }

  return {
    removed: res.removed,
    config: res.config,
    filePath: res.filePath,
    ...(deletedDataDir !== undefined ? { deletedDataDir } : {}),
    serviceRemoved,
  };
}

function parseProfileSubArgs(
  args: readonly string[],
  defaultJson: boolean,
): {
  readonly sub: string;
  readonly positional: readonly string[];
  readonly flags: {
    readonly json: boolean;
    readonly use: boolean;
    readonly noService: boolean;
    readonly noStart: boolean;
    readonly noToken: boolean;
    readonly isolatedEnv: boolean;
    readonly deleteData: boolean;
    readonly id?: string;
    readonly url?: string;
    readonly accent?: string;
    readonly host?: string;
    readonly port?: number;
    readonly dataDir?: string;
    readonly defaultCwd?: string;
    readonly provider?: string;
    readonly tokenFile?: string;
    readonly tokenEnv?: string;
    readonly baseWiki?: string;
    readonly baseWikiPaths?: readonly string[];
  };
} {
  let sub: string | undefined;
  const positional: string[] = [];
  let json = defaultJson;
  let use = false;
  let noService = false;
  let noStart = false;
  let noToken = false;
  let isolatedEnv = false;
  let deleteData = false;
  let id: string | undefined;
  let url: string | undefined;
  let accent: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let dataDir: string | undefined;
  let defaultCwd: string | undefined;
  let provider: string | undefined;
  let tokenFile: string | undefined;
  let tokenEnv: string | undefined;
  let baseWiki: string | undefined;
  const baseWikiPaths: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--use") use = true;
    else if (a === "--no-service") noService = true;
    else if (a === "--no-start") noStart = true;
    else if (a === "--no-token") noToken = true;
    else if (a === "--isolated-env" || a === "--isolated-home") isolatedEnv = true;
    else if (a === "--delete-data" || a === "--purge") deleteData = true;
    else if (a === "--id" && args[i + 1]) id = args[++i]!;
    else if (a.startsWith("--id=")) id = a.slice("--id=".length);
    else if (a === "--url" && args[i + 1]) url = args[++i]!;
    else if (a.startsWith("--url=")) url = a.slice("--url=".length);
    else if (a === "--accent" && args[i + 1]) accent = args[++i]!;
    else if (a.startsWith("--accent=")) accent = a.slice("--accent=".length);
    else if (a === "--host" && args[i + 1]) host = args[++i]!;
    else if (a.startsWith("--host=")) host = a.slice("--host=".length);
    else if (a === "--port" && args[i + 1]) port = Number(args[++i]!);
    else if (a.startsWith("--port=")) port = Number(a.slice("--port=".length));
    else if (a === "--data-dir" && args[i + 1]) dataDir = args[++i]!;
    else if (a.startsWith("--data-dir=")) dataDir = a.slice("--data-dir=".length);
    else if (a === "--default-cwd" && args[i + 1]) defaultCwd = args[++i]!;
    else if (a.startsWith("--default-cwd=")) defaultCwd = a.slice("--default-cwd=".length);
    else if (a === "--provider" && args[i + 1]) provider = args[++i]!;
    else if (a.startsWith("--provider=")) provider = a.slice("--provider=".length);
    else if (a === "--token-file" && args[i + 1]) tokenFile = args[++i]!;
    else if (a.startsWith("--token-file=")) tokenFile = a.slice("--token-file=".length);
    else if (a === "--token-env" && args[i + 1]) tokenEnv = args[++i]!;
    else if (a.startsWith("--token-env=")) tokenEnv = a.slice("--token-env=".length);
    else if (a === "--base-wiki" && args[i + 1]) baseWiki = args[++i]!;
    else if (a.startsWith("--base-wiki=")) baseWiki = a.slice("--base-wiki=".length);
    else if (a === "--base-wiki-paths" && args[i + 1]) {
      baseWikiPaths.push(
        ...args[++i]!.split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a.startsWith("--base-wiki-paths=")) {
      baseWikiPaths.push(
        ...a
          .slice("--base-wiki-paths=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (!sub) sub = a;
    else positional.push(a);
  }

  return {
    sub: sub ?? "list",
    positional,
    flags: {
      json,
      use,
      noService,
      noStart,
      noToken,
      isolatedEnv,
      deleteData,
      ...(id !== undefined ? { id } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(accent !== undefined ? { accent } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(tokenFile !== undefined ? { tokenFile } : {}),
      ...(tokenEnv !== undefined ? { tokenEnv } : {}),
      ...(baseWiki !== undefined ? { baseWiki } : {}),
      ...(baseWikiPaths.length > 0 ? { baseWikiPaths } : {}),
    },
  };
}

export async function handleProfileCommand(
  args: readonly string[],
  options: { readonly json?: boolean; readonly serversFile?: string } = {},
): Promise<void> {
  const { sub, positional, flags } = parseProfileSubArgs(args, Boolean(options.json));
  const serversFile = options.serversFile;

  if (sub === "list") {
    const config = readServersConfig(serversFile);
    const filePath = defaultServersFile(serversFile);
    const entries = await Promise.all(
      config.servers.map(async (s) => {
        const kind = inferProfileKind(s);
        let running: boolean | undefined;
        if (kind === "local" && s.dataDir) {
          const st = await getDaemonStatus(s.dataDir, s.id);
          running = st.running;
        }
        return {
          ...s,
          kind,
          active: config.active === s.id,
          ...(running !== undefined ? { running } : {}),
        };
      }),
    );
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ filePath, active: config.active, profiles: entries }, null, 2)}\n`,
      );
      return;
    }
    if (entries.length === 0) {
      process.stdout.write(`No profiles configured (${filePath}).\n`);
      return;
    }
    for (const p of entries) {
      const marker = p.active ? "*" : " ";
      const accent = p.accent ?? "-";
      const iso = p.isolation ?? (p.kind === "remote" ? "remote-host" : "same-user");
      const state = p.kind === "remote" ? "remote" : p.running ? "running" : "stopped";
      process.stdout.write(
        `${marker} ${p.id}  ${p.name}  [${p.kind}/${state}]  accent=${accent}  iso=${iso}  ${p.url}\n`,
      );
    }
    return;
  }

  if (sub === "create" || sub === "add-remote") {
    const name = positional[0];
    const remoteUrl = sub === "add-remote" ? positional[1] : flags.url;
    if (!name || (sub === "add-remote" && !remoteUrl)) {
      throw new ProfileError(
        sub === "add-remote"
          ? "Usage: fk profile add-remote <name> <url> [--id <id>] [--accent <color>] [--token-file <path> | --token-env <var>] [--use]"
          : "Usage: fk profile create <name> [--url <url>] [--id <id>] [--accent <color>] [--port <n>] [--data-dir <dir>] [--default-cwd <dir>] [--isolated-env] [--base-wiki <path>] [--no-service] [--no-start] [--no-token] [--use]",
      );
    }
    if (flags.accent !== undefined && !isValidProfileAccent(flags.accent)) {
      throw new ProfileError(
        `Invalid accent '${flags.accent}' (expected ${PROFILE_ACCENTS.join(" | ")})`,
      );
    }
    const result = remoteUrl
      ? createRemoteProfile({
          name,
          url: remoteUrl,
          ...(flags.id !== undefined ? { id: flags.id } : {}),
          ...(flags.accent !== undefined ? { accent: flags.accent as ProfileAccent } : {}),
          ...(flags.tokenFile !== undefined ? { tokenFile: flags.tokenFile } : {}),
          ...(flags.tokenEnv !== undefined ? { tokenEnv: flags.tokenEnv } : {}),
          setActive: flags.use,
          ...(serversFile !== undefined ? { serversFile } : {}),
        })
      : await createLocalProfile({
          name,
          ...(flags.id !== undefined ? { id: flags.id } : {}),
          ...(flags.accent !== undefined ? { accent: flags.accent as ProfileAccent } : {}),
          ...(flags.host !== undefined ? { host: flags.host } : {}),
          ...(flags.port !== undefined ? { port: flags.port } : {}),
          ...(flags.dataDir !== undefined ? { dataDir: flags.dataDir } : {}),
          ...(flags.defaultCwd !== undefined ? { defaultCwd: flags.defaultCwd } : {}),
          ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
          ...(flags.isolatedEnv ? { isolation: "isolated-env" } : {}),
          ...(flags.baseWiki !== undefined ? { baseWiki: flags.baseWiki } : {}),
          ...(flags.baseWikiPaths !== undefined ? { baseWikiPaths: flags.baseWikiPaths } : {}),
          noService: flags.noService,
          noStart: flags.noStart,
          noToken: flags.noToken,
          setActive: flags.use,
          ...(serversFile !== undefined ? { serversFile } : {}),
        });

    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            profile: result.profile,
            active: result.config.active,
            started: result.started,
            serviceInstalled: result.serviceInstalled,
            notice: result.notice,
            filePath: result.filePath,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(
        `Created profile '${result.profile.name}' (${result.profile.id}) -> ${result.profile.url}${result.config.active === result.profile.id ? " [active]" : ""}\n${result.notice}\n`,
      );
    }
    return;
  }

  if (sub === "use") {
    const nameOrId = positional[0];
    if (!nameOrId) {
      throw new ProfileError("Usage: fk profile use <name-or-id>");
    }
    const res = useServerProfile(nameOrId, serversFile);
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, active: res.config.active, profile: res.profile, filePath: res.filePath }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(
        `Active profile set to '${res.profile.name}' (${res.profile.id}) -> ${res.profile.url}\n`,
      );
    }
    return;
  }

  if (sub === "start" || sub === "stop" || sub === "restart") {
    const nameOrId = positional[0];
    if (!nameOrId) {
      throw new ProfileError(`Usage: fk profile ${sub} <name-or-id>`);
    }
    const config = readServersConfig(serversFile);
    const profile = resolveServerProfile(config, nameOrId);
    if (!profile) {
      throw new ProfileError(`Profile '${nameOrId}' not found`);
    }
    if (inferProfileKind(profile) === "remote" || !profile.dataDir) {
      throw new ProfileError(`Profile '${profile.name}' is remote and cannot be ${sub}ed locally.`);
    }
    if (sub === "stop") {
      const res = await stopDaemon(profile.dataDir, profile.id);
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({ ok: true, profile: profile.id, ...res }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(
          res.stopped
            ? `Stopped profile '${profile.name}' (${profile.id})${res.pid ? ` (pid ${res.pid})` : ""}.\n`
            : `Profile '${profile.name}' (${profile.id}) is not running.\n`,
        );
      }
      return;
    }
    if (sub === "restart") {
      await stopDaemon(profile.dataDir, profile.id);
    }
    const isolatedHome =
      profile.isolation === "isolated-env" || profile.isolation === "isolated-home";
    const started = await ensureDaemonRunning({
      dataDir: profile.dataDir,
      profileId: profile.id,
      ...(profile.tokenFile !== undefined ? { tokenFile: profile.tokenFile } : {}),
      ...(isolatedHome ? { isolatedHome: true } : {}),
    });
    if (
      profile.instanceId &&
      started.health.instanceId &&
      started.health.instanceId !== profile.instanceId
    ) {
      throw new ProfileError(
        `Instance ID mismatch for profile '${profile.name}': expected ${profile.instanceId}, got ${started.health.instanceId}`,
      );
    }
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            profile: profile.id,
            startedByCall: started.startedByCall,
            pid: started.record.pid,
            url: started.record.url,
            instanceId: started.health.instanceId ?? started.record.instanceId,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(
        `${started.startedByCall ? "Started" : "Already running"} profile '${profile.name}' (${profile.id}) at ${started.record.url} (pid ${started.record.pid})\n`,
      );
    }
    return;
  }

  if (sub === "status") {
    const config = readServersConfig(serversFile);
    const nameOrId = positional[0];
    const profile = nameOrId ? resolveServerProfile(config, nameOrId) : resolveActiveServer(config);
    if (nameOrId && !profile) {
      throw new ProfileError(`Profile '${nameOrId}' not found`);
    }
    if (!profile) {
      const st = await getDaemonStatus(defaultDataDir());
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
      } else {
        process.stdout.write(
          `default daemon: ${st.running ? "running" : "stopped"}\ndata dir:       ${st.dataDir}\ninstance id:    ${st.instanceId ?? "-"}\n`,
        );
      }
      return;
    }

    const kind = inferProfileKind(profile);
    if (kind === "local" && profile.dataDir) {
      const st = await getDaemonStatus(profile.dataDir, profile.id);
      const check = await verifyDaemonInstanceId(
        st.daemon
          ? {
              ...(st.daemon.socketPath !== undefined ? { socketPath: st.daemon.socketPath } : {}),
              url: st.daemon.url,
            }
          : profile.url,
        profile.instanceId,
      );
      const payload = {
        ...st,
        profile: {
          id: profile.id,
          name: profile.name,
          kind,
          url: profile.url,
          accent: profile.accent,
          isolation: profile.isolation ?? "same-user",
          expectedInstanceId: profile.instanceId,
        },
        instanceMismatch: check.mismatch,
        actualInstanceId: check.actualInstanceId ?? st.instanceId,
      };
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        process.stdout.write(
          [
            `profile:     ${profile.name} (${profile.id})`,
            `kind:        ${kind} (${profile.isolation ?? "same-user"})`,
            `status:      ${st.running ? "running" : "stopped"}`,
            `url:         ${profile.url}`,
            `data dir:    ${st.dataDir}`,
            `service:     ${st.serviceInstalled ? (st.serviceActive ? "installed (active)" : "installed (inactive)") : "not installed"}${st.serviceName ? ` (${st.serviceName})` : ""}`,
            `instance id: ${payload.actualInstanceId ?? "-"}${check.mismatch ? ` [MISMATCH: expected ${profile.instanceId}]` : ""}`,
          ].join("\n") + "\n",
        );
      }
      if (check.mismatch) {
        process.exitCode = 1;
      }
      return;
    }

    const check = await verifyDaemonInstanceId(profile.url, profile.instanceId, 2000);
    const payload = {
      running: check.reachable,
      profile: {
        id: profile.id,
        name: profile.name,
        kind,
        url: profile.url,
        accent: profile.accent,
        isolation: profile.isolation ?? "remote-host",
        expectedInstanceId: profile.instanceId,
      },
      instanceMismatch: check.mismatch,
      actualInstanceId: check.actualInstanceId,
      ...(check.health ? { health: check.health } : {}),
    };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `profile:     ${profile.name} (${profile.id})`,
          `kind:        ${kind} (${profile.isolation ?? "remote-host"})`,
          `status:      ${check.reachable ? "reachable" : "unreachable"}`,
          `url:         ${profile.url}`,
          `instance id: ${check.actualInstanceId ?? "-"}${check.mismatch ? ` [MISMATCH: expected ${profile.instanceId}]` : ""}`,
        ].join("\n") + "\n",
      );
    }
    if (check.mismatch) {
      process.exitCode = 1;
    }
    return;
  }

  if (sub === "remove" || sub === "rm") {
    const nameOrId = positional[0];
    if (!nameOrId) {
      throw new ProfileError("Usage: fk profile remove <name-or-id> [--delete-data]");
    }
    const res = await removeProfile(nameOrId, {
      deleteData: flags.deleteData,
      ...(serversFile !== undefined ? { serversFile } : {}),
    });
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            removed: res.removed,
            active: res.config.active,
            serviceRemoved: res.serviceRemoved,
            ...(res.deletedDataDir !== undefined ? { deletedDataDir: res.deletedDataDir } : {}),
            filePath: res.filePath,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(
        `Removed profile '${res.removed.name}' (${res.removed.id})${res.deletedDataDir ? ` and deleted data at ${res.deletedDataDir}` : ""}\n`,
      );
    }
    return;
  }

  throw new ProfileError(
    "Usage: fk profile list | create <name> [...] | add-remote <name> <url> [...] | use <name-or-id> | start <name-or-id> | stop <name-or-id> | restart <name-or-id> | status [name-or-id] | remove <name-or-id> [--delete-data]",
  );
}

export { ServersConfigError };
