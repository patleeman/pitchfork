import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9@._-]{0,127}$/;
const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/;
const BASE_WIKI_COMMIT_RE = /^[0-9a-fA-F]{7,64}$/;

export const PROFILE_KINDS = ["local", "remote"] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];

export const PROFILE_ACCENTS = [
  "slate",
  "blue",
  "teal",
  "green",
  "amber",
  "coral",
  "plum",
] as const;
export type ProfileAccent = (typeof PROFILE_ACCENTS)[number];

export const PROFILE_ISOLATIONS = [
  "same-user",
  "isolated-env",
  "isolated-home",
  "separate-user",
  "remote-host",
] as const;
export type ProfileIsolation = (typeof PROFILE_ISOLATIONS)[number];

export interface BaseWikiMeta {
  readonly source: string;
  readonly paths?: readonly string[];
  readonly commit?: string;
}

export interface ServerProfile {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly tokenFile?: string;
  readonly tokenEnv?: string;
  readonly kind?: ProfileKind;
  readonly accent?: ProfileAccent;
  readonly isolation?: ProfileIsolation;
  readonly dataDir?: string;
  readonly service?: string;
  readonly instanceId?: string;
  readonly defaultCwd?: string;
  readonly baseWiki?: BaseWikiMeta;
}

export interface ServersConfig {
  readonly active?: string;
  readonly servers: readonly ServerProfile[];
}

const KNOWN_SERVER_PROFILE_KEYS = new Set([
  "id",
  "name",
  "url",
  "token",
  "tokenFile",
  "tokenEnv",
  "kind",
  "accent",
  "isolation",
  "dataDir",
  "service",
  "instanceId",
  "defaultCwd",
  "baseWiki",
]);
const KNOWN_SERVERS_CONFIG_KEYS = new Set(["active", "servers"]);

// Preserves unknown future keys across parse -> mutate -> write round-trips
// without widening the typed TS interfaces or emitting extra properties when absent.
const preservedProfileExtras = new WeakMap<ServerProfile, Readonly<Record<string, unknown>>>();
const preservedConfigExtras = new WeakMap<ServersConfig, Readonly<Record<string, unknown>>>();

export function isValidServerId(value: string): boolean {
  return SERVER_ID_RE.test(value);
}

export function isValidProfileKind(value: string): value is ProfileKind {
  return (PROFILE_KINDS as readonly string[]).includes(value);
}

export function isValidProfileAccent(value: string): value is ProfileAccent {
  return (PROFILE_ACCENTS as readonly string[]).includes(value);
}

export function isValidProfileIsolation(value: string): value is ProfileIsolation {
  return (PROFILE_ISOLATIONS as readonly string[]).includes(value);
}

export function isValidProfileService(value: string): boolean {
  if (!SERVICE_NAME_RE.test(value)) return false;
  if (value.includes("..")) return false;
  return true;
}

export function isValidInstanceId(value: string): boolean {
  return INSTANCE_ID_RE.test(value);
}

export function isLoopbackServerUrl(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const parts = host.split(".");
  if (parts.length === 4 && parts[0] === "127") {
    return parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
  }
  return false;
}

export function inferProfileKind(profile: Pick<ServerProfile, "kind" | "url">): ProfileKind {
  if (profile.kind) return profile.kind;
  return isLoopbackServerUrl(profile.url) ? "local" : "remote";
}

export class ServersConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServersConfigError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertNoPrototypePollution(
  value: unknown,
  jsonPath = "$",
  seen = new WeakSet<object>(),
): void {
  if (typeof value !== "object" || value === null) return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPrototypePollution(value[i], `${jsonPath}[${i}]`, seen);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new ServersConfigError(`forbidden key '${key}' at ${jsonPath}.${key}`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && "value" in desc) {
      assertNoPrototypePollution(desc.value, `${jsonPath}.${key}`, seen);
    }
  }
}

/**
 * Resolves the shared multi-server profile store path used by `fk` and `fk-rex`.
 * Precedence: explicit override > `PITCHFORK_SERVERS_FILE` > `$XDG_CONFIG_HOME/pitchfork/servers.json` > `~/.config/pitchfork/servers.json`.
 */
export function defaultServersFile(override?: string): string {
  const explicit = override?.trim() || process.env["PITCHFORK_SERVERS_FILE"]?.trim();
  if (explicit) return path.resolve(explicit);
  const xdgConfig = process.env["XDG_CONFIG_HOME"]?.trim();
  const base = xdgConfig && xdgConfig.length > 0 ? xdgConfig : path.join(os.homedir(), ".config");
  return path.join(base, "pitchfork", "servers.json");
}

export function slugifyServerId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (!slug || !SERVER_ID_RE.test(slug)) {
    throw new ServersConfigError(
      `Invalid server id derived from '${name}' (must match ${SERVER_ID_RE.source})`,
    );
  }
  return slug;
}

const MAX_TOKEN_FILE_BYTES = 64 * 1024;

/** Validates and normalizes a daemon URL strictly to `http://` or `https://` without embedded credentials. */
export function validateServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new ServersConfigError(`Invalid server URL: '${raw}'`);
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new ServersConfigError(
      `Invalid server URL '${raw}': must start with http:// or https://`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ServersConfigError(`Invalid server URL: '${raw}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ServersConfigError(
      `Invalid server URL scheme '${parsed.protocol}' (only http:// and https:// are allowed)`,
    );
  }
  if (!parsed.hostname) {
    throw new ServersConfigError(`Server URL is missing hostname: '${raw}'`);
  }
  if (parsed.username || parsed.password) {
    throw new ServersConfigError(
      "Server URL must not embed credentials; use --token-file or --token-env instead",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new ServersConfigError("Server URL must not include query string or fragment");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function validateAbsolutePathField(raw: unknown, fieldName: string, index: number): string {
  if (typeof raw !== "string") {
    throw new ServersConfigError(`servers[${index}]: invalid '${fieldName}'`);
  }
  const trimmed = raw.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new ServersConfigError(`servers[${index}]: invalid '${fieldName}'`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw new ServersConfigError(`servers[${index}]: '${fieldName}' must be an absolute path`);
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new ServersConfigError(`servers[${index}]: '${fieldName}' must not contain '..'`);
  }
  return trimmed;
}

function validateBaseWiki(raw: unknown, index: number): BaseWikiMeta {
  if (!isRecord(raw)) {
    throw new ServersConfigError(`servers[${index}]: invalid 'baseWiki' (must be an object)`);
  }
  if (typeof raw["source"] !== "string") {
    throw new ServersConfigError(`servers[${index}]: 'baseWiki.source' must be a string`);
  }
  const source = raw["source"].trim();
  if (!source || hasControlChars(source)) {
    throw new ServersConfigError(`servers[${index}]: invalid 'baseWiki.source'`);
  }
  let paths: string[] | undefined;
  if (raw["paths"] !== undefined) {
    if (!Array.isArray(raw["paths"])) {
      throw new ServersConfigError(`servers[${index}]: 'baseWiki.paths' must be an array`);
    }
    paths = [];
    for (const entry of raw["paths"]) {
      if (typeof entry !== "string") {
        throw new ServersConfigError(`servers[${index}]: 'baseWiki.paths' entries must be strings`);
      }
      const p = entry.trim();
      if (!p || hasControlChars(p) || p.includes("\\")) {
        throw new ServersConfigError(
          `servers[${index}]: invalid 'baseWiki.paths' entry '${entry}'`,
        );
      }
      const segments = p.split("/").filter((s) => s.length > 0);
      if (segments.length === 0 || segments.includes("..")) {
        throw new ServersConfigError(
          `servers[${index}]: invalid 'baseWiki.paths' entry '${entry}'`,
        );
      }
      paths.push(p);
    }
  }
  let commit: string | undefined;
  if (raw["commit"] !== undefined) {
    if (typeof raw["commit"] !== "string" || !BASE_WIKI_COMMIT_RE.test(raw["commit"].trim())) {
      throw new ServersConfigError(`servers[${index}]: invalid 'baseWiki.commit'`);
    }
    commit = raw["commit"].trim();
  }
  return {
    source,
    ...(paths !== undefined ? { paths } : {}),
    ...(commit !== undefined ? { commit } : {}),
  };
}

function validateServerProfile(raw: unknown, index: number): ServerProfile {
  if (!isRecord(raw)) {
    throw new ServersConfigError(`servers[${index}] must be an object`);
  }
  if ("token" in raw && raw["token"] !== undefined) {
    throw new ServersConfigError(
      `servers[${index}]: plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv'`,
    );
  }
  const id = raw["id"];
  if (typeof id !== "string" || !SERVER_ID_RE.test(id)) {
    throw new ServersConfigError(`servers[${index}]: invalid 'id'`);
  }
  const name = raw["name"];
  if (typeof name !== "string" || name.trim() === "" || hasControlChars(name)) {
    throw new ServersConfigError(`servers[${index}]: missing or invalid 'name'`);
  }
  const urlVal = raw["url"];
  if (typeof urlVal !== "string") {
    throw new ServersConfigError(`servers[${index}]: missing or invalid 'url'`);
  }
  const url = validateServerUrl(urlVal);

  let tokenFile: string | undefined;
  if (raw["tokenFile"] !== undefined) {
    if (
      typeof raw["tokenFile"] !== "string" ||
      raw["tokenFile"].trim() === "" ||
      hasControlChars(raw["tokenFile"])
    ) {
      throw new ServersConfigError(`servers[${index}]: invalid 'tokenFile'`);
    }
    tokenFile = raw["tokenFile"].trim();
  }

  let tokenEnv: string | undefined;
  if (raw["tokenEnv"] !== undefined) {
    if (typeof raw["tokenEnv"] !== "string" || !ENV_VAR_RE.test(raw["tokenEnv"].trim())) {
      throw new ServersConfigError(`servers[${index}]: invalid 'tokenEnv'`);
    }
    tokenEnv = raw["tokenEnv"].trim();
  }

  let kind: ProfileKind | undefined;
  if (raw["kind"] !== undefined) {
    if (typeof raw["kind"] !== "string" || !isValidProfileKind(raw["kind"].trim())) {
      throw new ServersConfigError(
        `servers[${index}]: invalid 'kind' (expected ${PROFILE_KINDS.join(" | ")})`,
      );
    }
    kind = raw["kind"].trim() as ProfileKind;
  }

  let accent: ProfileAccent | undefined;
  if (raw["accent"] !== undefined) {
    if (typeof raw["accent"] !== "string" || !isValidProfileAccent(raw["accent"].trim())) {
      throw new ServersConfigError(
        `servers[${index}]: invalid 'accent' (expected ${PROFILE_ACCENTS.join(" | ")})`,
      );
    }
    accent = raw["accent"].trim() as ProfileAccent;
  }

  let isolation: ProfileIsolation | undefined;
  if (raw["isolation"] !== undefined) {
    if (typeof raw["isolation"] !== "string" || !isValidProfileIsolation(raw["isolation"].trim())) {
      throw new ServersConfigError(
        `servers[${index}]: invalid 'isolation' (expected ${PROFILE_ISOLATIONS.join(" | ")})`,
      );
    }
    isolation = raw["isolation"].trim() as ProfileIsolation;
  }

  const dataDir =
    raw["dataDir"] !== undefined
      ? validateAbsolutePathField(raw["dataDir"], "dataDir", index)
      : undefined;

  let service: string | undefined;
  if (raw["service"] !== undefined) {
    if (typeof raw["service"] !== "string" || !isValidProfileService(raw["service"].trim())) {
      throw new ServersConfigError(`servers[${index}]: invalid 'service'`);
    }
    service = raw["service"].trim();
  }

  let instanceId: string | undefined;
  if (raw["instanceId"] !== undefined) {
    if (typeof raw["instanceId"] !== "string" || !isValidInstanceId(raw["instanceId"].trim())) {
      throw new ServersConfigError(`servers[${index}]: invalid 'instanceId'`);
    }
    instanceId = raw["instanceId"].trim();
  }

  const defaultCwd =
    raw["defaultCwd"] !== undefined
      ? validateAbsolutePathField(raw["defaultCwd"], "defaultCwd", index)
      : undefined;

  const baseWiki =
    raw["baseWiki"] !== undefined ? validateBaseWiki(raw["baseWiki"], index) : undefined;

  const profile: ServerProfile = {
    id,
    name: name.trim(),
    url,
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(accent !== undefined ? { accent } : {}),
    ...(isolation !== undefined ? { isolation } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(service !== undefined ? { service } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(defaultCwd !== undefined ? { defaultCwd } : {}),
    ...(baseWiki !== undefined ? { baseWiki } : {}),
  };

  const extras: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!KNOWN_SERVER_PROFILE_KEYS.has(key)) {
      extras[key] = raw[key];
    }
  }
  const existingExtras = preservedProfileExtras.get(raw as unknown as ServerProfile);
  const mergedExtras = existingExtras ? { ...existingExtras, ...extras } : extras;
  if (Object.keys(mergedExtras).length > 0) {
    preservedProfileExtras.set(profile, mergedExtras);
  }

  return profile;
}

function validateServersConfig(raw: unknown): ServersConfig {
  assertNoPrototypePollution(raw);
  if (!isRecord(raw) || !Array.isArray(raw["servers"])) {
    throw new ServersConfigError("servers.json must be an object with a 'servers' array");
  }
  if ("token" in raw && raw["token"] !== undefined) {
    throw new ServersConfigError(
      "servers.json: top-level plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv' per profile",
    );
  }
  const servers = raw["servers"].map((entry, idx) => validateServerProfile(entry, idx));
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const s of servers) {
    if (seenIds.has(s.id)) {
      throw new ServersConfigError(`servers.json: duplicate server id '${s.id}'`);
    }
    seenIds.add(s.id);
    const lowerName = s.name.toLowerCase();
    if (seenNames.has(lowerName)) {
      throw new ServersConfigError(`servers.json: duplicate server name '${s.name}'`);
    }
    seenNames.add(lowerName);
  }
  const active = raw["active"];
  if (active !== undefined) {
    if (typeof active !== "string" || active.trim() === "" || hasControlChars(active)) {
      throw new ServersConfigError("servers.json: invalid 'active' value");
    }
    if (!seenIds.has(active)) {
      throw new ServersConfigError(
        `servers.json: active server '${active}' does not match any configured server id`,
      );
    }
  }
  const config: ServersConfig = {
    ...(active !== undefined ? { active } : {}),
    servers,
  };
  const extras: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (!KNOWN_SERVERS_CONFIG_KEYS.has(key)) {
      extras[key] = raw[key];
    }
  }
  const existingExtras = preservedConfigExtras.get(raw as unknown as ServersConfig);
  const mergedExtras = existingExtras ? { ...existingExtras, ...extras } : extras;
  if (Object.keys(mergedExtras).length > 0) {
    preservedConfigExtras.set(config, mergedExtras);
  }
  return config;
}

function serializeServersConfig(config: ServersConfig): string {
  const cfgExtras = preservedConfigExtras.get(config);
  const out: Record<string, unknown> = {
    ...(cfgExtras ?? {}),
    ...(config.active !== undefined ? { active: config.active } : {}),
    servers: config.servers.map((profile) => {
      const pExtras = preservedProfileExtras.get(profile);
      return {
        ...(pExtras ?? {}),
        ...profile,
      };
    }),
  };
  // Defense in depth: ensure no plaintext token ever reaches disk (top-level or per-profile).
  if ("token" in out && out["token"] !== undefined) {
    throw new ServersConfigError(
      "servers.json: top-level plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv' per profile",
    );
  }
  for (const s of out["servers"] as Record<string, unknown>[]) {
    if ("token" in s && s["token"] !== undefined) {
      throw new ServersConfigError(
        "servers.json: plaintext 'token' is not allowed; use 'tokenFile' or 'tokenEnv'",
      );
    }
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * Reads and strictly validates `servers.json`.
 * Returns `{ servers: [] }` ONLY when the file does not exist; throws on corrupt or invalid content.
 */
export function readServersConfig(filePath?: string): ServersConfig {
  const target = defaultServersFile(filePath);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { servers: [] };
    }
    throw new ServersConfigError(
      `Failed to read servers file '${target}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (lstat.isSymbolicLink()) {
    throw new ServersConfigError(`servers.json must not be a symlink: '${target}'`);
  }
  if (!lstat.isFile()) {
    throw new ServersConfigError(`servers.json must be a regular file: '${target}'`);
  }
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let text: string;
  let fd: number;
  try {
    fd = fs.openSync(target, openFlags);
  } catch (err) {
    throw new ServersConfigError(
      `Failed to read servers file '${target}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new ServersConfigError(`servers.json must be a regular file: '${target}'`);
    }
    text = fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (err instanceof ServersConfigError) throw err;
    throw new ServersConfigError(
      `Failed to read servers file '${target}': ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    fs.closeSync(fd);
  }
  if (text.includes("\0")) {
    throw new ServersConfigError(`servers.json contains NUL bytes: '${target}'`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ServersConfigError(`servers.json is not valid JSON: '${target}'`);
  }
  return validateServersConfig(parsed);
}

/** Atomically writes `servers.json` with `0o600` file permissions (directory created with `0o700`). */
export function writeServersConfig(config: ServersConfig, filePath?: string): string {
  const validated = validateServersConfig(config);
  const target = defaultServersFile(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(target)) {
    const existingStat = fs.lstatSync(target);
    if (existingStat.isSymbolicLink()) {
      throw new ServersConfigError(`Refusing to overwrite symlinked servers.json: '${target}'`);
    }
  }
  const payload = serializeServersConfig(validated);
  const tmp = path.join(
    dir,
    `.servers.json.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
    fs.chmodSync(target, 0o600);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
  return target;
}

/**
 * Ensures `<serversDir>/tokens` is a real `0o700` directory (never a symlink) and
 * exclusively writes a `0o600` bearer token file for `profileId`.
 */
export function writeProfileTokenFile(
  serversFilePath: string,
  profileId: string,
  token: string,
): string {
  const id = profileId.trim();
  if (!SERVER_ID_RE.test(id)) {
    throw new ServersConfigError(`Invalid profile id '${profileId}' for token file`);
  }
  const trimmed = token.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    throw new ServersConfigError("Bearer token must be non-empty without control characters");
  }
  const parent = path.dirname(path.resolve(serversFilePath));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const tokensDir = path.join(parent, "tokens");
  let tokensDirExists = false;
  try {
    const meta = fs.lstatSync(tokensDir);
    if (meta.isSymbolicLink()) {
      throw new ServersConfigError(`Refusing to use symlinked tokens directory: '${tokensDir}'`);
    }
    if (!meta.isDirectory()) {
      throw new ServersConfigError(`Tokens path is not a directory: '${tokensDir}'`);
    }
    tokensDirExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
  if (!tokensDirExists) {
    fs.mkdirSync(tokensDir, { mode: 0o700 });
  }
  fs.chmodSync(tokensDir, 0o700);

  const tokenPath = path.join(tokensDir, `${id}.token`);
  const tmpPath = path.join(tokensDir, `.${id}.token.tmp.${process.pid}.${crypto.randomUUID()}`);
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmpPath, openFlags, 0o600);
  try {
    fs.writeFileSync(fd, `${trimmed}\n`, "utf8");
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmpPath, tokenPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ServersConfigError(
        `Token file already exists; refusing to overwrite: '${tokenPath}'`,
      );
    }
    throw err;
  }
  fs.rmSync(tmpPath, { force: true });
  return tokenPath;
}

export function resolveServerProfile(
  config: ServersConfig,
  nameOrId: string,
): ServerProfile | undefined {
  const query = nameOrId.trim();
  if (!query) return undefined;
  const exactId = config.servers.find((s) => s.id === query);
  if (exactId) return exactId;
  const exactName = config.servers.find((s) => s.name === query);
  if (exactName) return exactName;
  const lower = query.toLowerCase();
  return config.servers.find((s) => s.id === lower || s.name.toLowerCase() === lower);
}

export function resolveActiveServer(config: ServersConfig): ServerProfile | undefined {
  if (!config.active) return undefined;
  return config.servers.find((s) => s.id === config.active);
}

function readTokenFileSafely(tokenFile: string, profileName: string): string {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(tokenFile);
  } catch (err) {
    throw new ServersConfigError(
      `Server '${profileName}' tokenFile '${tokenFile}' could not be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (lstat.isSymbolicLink()) {
    throw new ServersConfigError(
      `Server '${profileName}' tokenFile '${tokenFile}' must not be a symlink`,
    );
  }
  if (!lstat.isFile()) {
    throw new ServersConfigError(
      `Server '${profileName}' tokenFile '${tokenFile}' must be a regular file`,
    );
  }

  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(tokenFile, openFlags);
  } catch (err) {
    throw new ServersConfigError(
      `Server '${profileName}' tokenFile '${tokenFile}' could not be read (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new ServersConfigError(
        `Server '${profileName}' tokenFile '${tokenFile}' must be a regular file`,
      );
    }
    if (stat.size > MAX_TOKEN_FILE_BYTES) {
      throw new ServersConfigError(
        `Server '${profileName}' tokenFile '${tokenFile}' exceeds maximum size (${MAX_TOKEN_FILE_BYTES} bytes)`,
      );
    }
    const buf = Buffer.alloc(MAX_TOKEN_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buf.byteLength) {
      const read = fs.readSync(fd, buf, offset, buf.byteLength - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > MAX_TOKEN_FILE_BYTES) {
      throw new ServersConfigError(
        `Server '${profileName}' tokenFile '${tokenFile}' exceeds maximum size (${MAX_TOKEN_FILE_BYTES} bytes)`,
      );
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      throw new ServersConfigError(
        `Server '${profileName}' tokenFile '${tokenFile}' contains NUL bytes`,
      );
    }
    const raw = slice.toString("utf8").trim();
    if (!raw) {
      throw new ServersConfigError(`Server '${profileName}' tokenFile '${tokenFile}' is empty`);
    }
    return raw;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Resolves the bearer token for a server profile without ever storing secrets in `servers.json`.
 * Fails closed if an explicitly configured `tokenFile` is a symlink, non-regular file, oversized,
 * unreadable, or empty.
 */
export function resolveServerToken(profile: ServerProfile): string | undefined {
  if (profile.tokenFile) {
    return readTokenFileSafely(profile.tokenFile, profile.name);
  }
  if (profile.tokenEnv) {
    const val = process.env[profile.tokenEnv]?.trim();
    return val && val.length > 0 ? val : undefined;
  }
  return undefined;
}

export interface AddServerProfileInput {
  readonly name: string;
  readonly url: string;
  readonly id?: string;
  readonly tokenFile?: string;
  readonly tokenEnv?: string;
  readonly kind?: ProfileKind;
  readonly accent?: ProfileAccent;
  readonly isolation?: ProfileIsolation;
  readonly dataDir?: string;
  readonly service?: string;
  readonly instanceId?: string;
  readonly defaultCwd?: string;
  readonly baseWiki?: BaseWikiMeta;
  readonly setActive?: boolean;
}

export function addServerProfile(
  input: AddServerProfileInput,
  filePath?: string,
): { readonly config: ServersConfig; readonly profile: ServerProfile; readonly filePath: string } {
  const existing = readServersConfig(filePath);
  const name = input.name.trim();
  if (!name || hasControlChars(name)) {
    throw new ServersConfigError(`Invalid server name: '${input.name}'`);
  }
  const id = input.id !== undefined ? input.id.trim() : slugifyServerId(name);
  if (!SERVER_ID_RE.test(id)) {
    throw new ServersConfigError(`Invalid server id '${id}' (must match ${SERVER_ID_RE.source})`);
  }
  const url = validateServerUrl(input.url);
  if (existing.servers.some((s) => s.id === id)) {
    throw new ServersConfigError(`Server with id '${id}' already exists`);
  }
  if (existing.servers.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    throw new ServersConfigError(`Server with name '${name}' already exists`);
  }
  const profile = validateServerProfile(
    {
      id,
      name,
      url,
      ...(input.tokenFile !== undefined ? { tokenFile: input.tokenFile } : {}),
      ...(input.tokenEnv !== undefined ? { tokenEnv: input.tokenEnv } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.accent !== undefined ? { accent: input.accent } : {}),
      ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
      ...(input.service !== undefined ? { service: input.service } : {}),
      ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
      ...(input.defaultCwd !== undefined ? { defaultCwd: input.defaultCwd } : {}),
      ...(input.baseWiki !== undefined ? { baseWiki: input.baseWiki } : {}),
    },
    existing.servers.length,
  );
  const nextActive = input.setActive ? profile.id : existing.active;
  const nextConfig: ServersConfig = {
    ...(nextActive !== undefined ? { active: nextActive } : {}),
    servers: [...existing.servers, profile],
  };
  const cfgExtras = preservedConfigExtras.get(existing);
  if (cfgExtras) {
    preservedConfigExtras.set(nextConfig, cfgExtras);
  }
  const savedPath = writeServersConfig(nextConfig, filePath);
  return { config: nextConfig, profile, filePath: savedPath };
}

export function updateServerProfile(
  nameOrId: string,
  patch: Partial<Omit<ServerProfile, "id">>,
  filePath?: string,
): { readonly config: ServersConfig; readonly profile: ServerProfile; readonly filePath: string } {
  const existing = readServersConfig(filePath);
  const current = resolveServerProfile(existing, nameOrId);
  if (!current) {
    throw new ServersConfigError(`Server '${nameOrId}' not found`);
  }
  const idx = existing.servers.indexOf(current);
  const candidate: Record<string, unknown> = {
    ...current,
    ...patch,
    id: current.id,
  };
  const updated = validateServerProfile(candidate, idx);
  const curExtras = preservedProfileExtras.get(current);
  if (curExtras) {
    preservedProfileExtras.set(updated, curExtras);
  }
  const servers = existing.servers.map((s) => (s.id === current.id ? updated : s));
  const nextConfig: ServersConfig = {
    ...(existing.active !== undefined ? { active: existing.active } : {}),
    servers,
  };
  const cfgExtras = preservedConfigExtras.get(existing);
  if (cfgExtras) {
    preservedConfigExtras.set(nextConfig, cfgExtras);
  }
  const savedPath = writeServersConfig(nextConfig, filePath);
  return { config: nextConfig, profile: updated, filePath: savedPath };
}

export function useServerProfile(
  nameOrId: string,
  filePath?: string,
): { readonly config: ServersConfig; readonly profile: ServerProfile; readonly filePath: string } {
  const existing = readServersConfig(filePath);
  const profile = resolveServerProfile(existing, nameOrId);
  if (!profile) {
    throw new ServersConfigError(`Server '${nameOrId}' not found`);
  }
  const nextConfig: ServersConfig = {
    active: profile.id,
    servers: existing.servers,
  };
  const cfgExtras = preservedConfigExtras.get(existing);
  if (cfgExtras) {
    preservedConfigExtras.set(nextConfig, cfgExtras);
  }
  const savedPath = writeServersConfig(nextConfig, filePath);
  return { config: nextConfig, profile, filePath: savedPath };
}

export function removeServerProfile(
  nameOrId: string,
  filePath?: string,
): { readonly config: ServersConfig; readonly removed: ServerProfile; readonly filePath: string } {
  const existing = readServersConfig(filePath);
  const profile = resolveServerProfile(existing, nameOrId);
  if (!profile) {
    throw new ServersConfigError(`Server '${nameOrId}' not found`);
  }
  const remaining = existing.servers.filter((s) => s.id !== profile.id);
  const nextActive = existing.active === profile.id ? undefined : existing.active;
  const nextConfig: ServersConfig = {
    ...(nextActive !== undefined ? { active: nextActive } : {}),
    servers: remaining,
  };
  const cfgExtras = preservedConfigExtras.get(existing);
  if (cfgExtras) {
    preservedConfigExtras.set(nextConfig, cfgExtras);
  }
  const savedPath = writeServersConfig(nextConfig, filePath);
  return { config: nextConfig, removed: profile, filePath: savedPath };
}

export async function handleServersCommand(
  args: readonly string[],
  options: { readonly json?: boolean; readonly serversFile?: string } = {},
): Promise<void> {
  let sub: string | undefined;
  let idOverride: string | undefined;
  let tokenFile: string | undefined;
  let tokenEnv: string | undefined;
  let setActive = false;
  let json = Boolean(options.json);
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--use") setActive = true;
    else if (a === "--id" && args[i + 1]) idOverride = args[++i]!;
    else if (a.startsWith("--id=")) idOverride = a.slice("--id=".length);
    else if (a === "--token-file" && args[i + 1]) tokenFile = args[++i]!;
    else if (a.startsWith("--token-file=")) tokenFile = a.slice("--token-file=".length);
    else if (a === "--token-env" && args[i + 1]) tokenEnv = args[++i]!;
    else if (a.startsWith("--token-env=")) tokenEnv = a.slice("--token-env=".length);
    else if (!sub) sub = a;
    else positional.push(a);
  }

  const command = sub ?? "list";

  if (command === "list") {
    const config = readServersConfig(options.serversFile);
    const filePath = defaultServersFile(options.serversFile);
    if (json) {
      process.stdout.write(`${JSON.stringify({ filePath, ...config }, null, 2)}\n`);
      return;
    }
    if (config.servers.length === 0) {
      process.stdout.write(`No servers configured (${filePath}).\n`);
      return;
    }
    for (const s of config.servers) {
      const marker = config.active === s.id ? "*" : " ";
      const auth = s.tokenFile
        ? `tokenFile=${s.tokenFile}`
        : s.tokenEnv
          ? `tokenEnv=${s.tokenEnv}`
          : "no-token";
      process.stdout.write(`${marker} ${s.id}  ${s.name}  ${s.url}  (${auth})\n`);
    }
    return;
  }

  if (command === "add") {
    const [name, url] = positional;
    if (!name || !url) {
      throw new ServersConfigError(
        "Usage: fk servers add <name> <url> [--id <id>] [--token-file <path>] [--token-env <var>] [--use]",
      );
    }
    if (tokenFile && tokenEnv) {
      throw new ServersConfigError("Specify either --token-file or --token-env, not both");
    }
    const res = addServerProfile(
      {
        name,
        url,
        ...(idOverride !== undefined ? { id: idOverride } : {}),
        ...(tokenFile !== undefined ? { tokenFile } : {}),
        ...(tokenEnv !== undefined ? { tokenEnv } : {}),
        setActive,
      },
      options.serversFile,
    );
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, profile: res.profile, active: res.config.active, filePath: res.filePath }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(
        `Added server '${res.profile.name}' (${res.profile.id}) -> ${res.profile.url}${res.config.active === res.profile.id ? " [active]" : ""}\n`,
      );
    }
    return;
  }

  if (command === "use") {
    const [nameOrId] = positional;
    if (!nameOrId) {
      throw new ServersConfigError("Usage: fk servers use <name-or-id>");
    }
    const res = useServerProfile(nameOrId, options.serversFile);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, active: res.config.active, profile: res.profile, filePath: res.filePath }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(
        `Active server set to '${res.profile.name}' (${res.profile.id}) -> ${res.profile.url}\n`,
      );
    }
    return;
  }

  if (command === "remove" || command === "rm") {
    const [nameOrId] = positional;
    if (!nameOrId) {
      throw new ServersConfigError("Usage: fk servers remove <name-or-id>");
    }
    const res = removeServerProfile(nameOrId, options.serversFile);
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, removed: res.removed, active: res.config.active, filePath: res.filePath }, null, 2)}\n`,
      );
    } else {
      process.stdout.write(`Removed server '${res.removed.name}' (${res.removed.id})\n`);
    }
    return;
  }

  throw new ServersConfigError(
    "Usage: fk servers list | add <name> <url> [--token-file <path>] [--token-env <var>] [--use] | use <name-or-id> | remove <name-or-id>",
  );
}
