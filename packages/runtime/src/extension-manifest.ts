import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionThemePack, PitchforkExtensionManifest } from "@pitchfork/core";
import {
  compareSemver,
  getHostPitchforkVersion,
  type ValidatedSkillFile,
  validateConfigSchemaDefinition,
  validateExtensionIcons,
  validateExtensionSkills,
  validateExtensionThemes,
} from "./extension-assets.js";
import type { ExtensionHost, PitchforkExtension } from "./extensions.js";

/** Canonical capabilities plus accepted short aliases (normalized at load time). */
export const CAPABILITY_ALIASES: Readonly<Record<string, string>> = {
  tools: "tools:mcp",
  hooks: "hooks:runtime",
  attention: "attention:write",
  sqlite: "sqlite:local",
  settings: "settings:own",
  // Short alias `routes` intentionally maps ONLY to private routes; `routes:public` must be explicit.
  routes: "routes:private",
  services: "services:background",
  providers: "providers:register",
  decision: "decision:register",
  ui: "ui:web-panel",
  network: "network:outbound",
  secrets: "secrets:request",
};

export const KNOWN_CAPABILITIES = new Set<string>([
  "tools:mcp",
  "hooks:runtime",
  "attention:write",
  "sqlite:local",
  "settings:own",
  "routes:private",
  "routes:public",
  "services:background",
  "providers:register",
  "decision:register",
  "ai:register",
  "ui:web-panel",
  "ui:slots",
  "themes:register",
  "network:outbound",
  "secrets:request",
  "rpc:cross-ext",
  "resources:read",
  "threads:read",
  "projects:read",
  "wiki:read",
  "files:read",
  "files:write",
  ...Object.keys(CAPABILITY_ALIASES),
]);

export const STRICT_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_VIEW_KINDS = new Set(["list_detail", "table", "markdown", "kv"]);

export function canonicalizeCapability(cap: string): string {
  return CAPABILITY_ALIASES[cap] ?? cap;
}

export class ManifestError extends Error {}

export function isValidExtensionId(id: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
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

/** Recursively reject prototype-pollution keys anywhere in parsed JSON or objects. */
export function assertNoPrototypePollution(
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
      throw new ManifestError(`forbidden key '${key}' at ${jsonPath}.${key}`);
    }
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc && "value" in desc) {
      assertNoPrototypePollution(desc.value, `${jsonPath}.${key}`, seen);
    }
  }
}

function safeJson(text: string, label = "pitchfork.json"): unknown {
  if (text.includes("\0")) throw new ManifestError(`${label} contains NUL bytes`);
  try {
    return JSON.parse(text);
  } catch {
    throw new ManifestError(`${label} is not valid JSON`);
  }
}

function assertCleanNonEmptyString(
  obj: Record<string, unknown>,
  key: string,
  ctx: string,
  errors: string[],
): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim() === "" || hasControlChars(v)) {
    errors.push(`${ctx}: missing or invalid '${key}'`);
    return "";
  }
  return v;
}

function assertUniqueId(seen: Set<string>, value: string, ctx: string, errors: string[]): void {
  if (!value) return;
  if (seen.has(value)) {
    errors.push(`${ctx}: duplicate id '${value}'`);
    return;
  }
  seen.add(value);
}

/** Validate a relative extension path lexically (no filesystem access). */
export function validateRelativeExtensionPath(rel: string): void {
  if (typeof rel !== "string" || rel.trim() === "") {
    throw new ManifestError(`invalid relative path: '${String(rel)}'`);
  }
  if (hasControlChars(rel)) {
    throw new ManifestError(`control or NUL byte not allowed in path: '${rel}'`);
  }
  if (rel.includes("\\")) {
    throw new ManifestError(`backslash not allowed in path: '${rel}'`);
  }
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    throw new ManifestError(`absolute path not allowed: '${rel}'`);
  }
  const segments = rel.split("/");
  if (segments.some((s) => s === "..")) {
    throw new ManifestError(`path escapes extension directory: '${rel}'`);
  }
  const normalized = path.posix.normalize(rel);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new ManifestError(`path escapes extension directory: '${rel}'`);
  }
}

/**
 * Parse + validate a `pitchfork.json` document (string or already-parsed object).
 * Rejects prototype-pollution keys, invalid semver, malformed contribution descriptors,
 * and duplicate contribution IDs.
 */
export function parsePitchforkManifest(input: string | unknown): PitchforkExtensionManifest {
  const raw: unknown = typeof input === "string" ? safeJson(input) : input;
  assertNoPrototypePollution(raw);
  if (!isRecord(raw)) throw new ManifestError("pitchfork.json must be a JSON object");
  const errors: string[] = [];
  const str = (k: string): string => {
    const v = raw[k];
    if (typeof v !== "string" || v.trim() === "" || hasControlChars(v)) {
      errors.push(`missing or invalid '${k}'`);
      return "";
    }
    return v;
  };
  const id = str("id");
  const name = str("name");
  const version = str("version");
  const description = str("description");
  if (id && !isValidExtensionId(id)) errors.push(`invalid id '${id}'`);
  if (version && !STRICT_SEMVER_RE.test(version)) {
    errors.push(`invalid semver version '${version}'`);
  }
  if (
    raw.minPitchforkVersion !== undefined &&
    (typeof raw.minPitchforkVersion !== "string" || !STRICT_SEMVER_RE.test(raw.minPitchforkVersion))
  ) {
    errors.push("invalid minPitchforkVersion");
  }
  const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities : [];
  if (raw.capabilities !== undefined && !Array.isArray(raw.capabilities)) {
    errors.push("capabilities must be an array");
  }
  for (const cap of capabilities) {
    if (typeof cap !== "string" || !KNOWN_CAPABILITIES.has(cap)) {
      errors.push(`unknown capability '${String(cap)}'`);
    }
  }
  if (raw.entry !== undefined) {
    if (typeof raw.entry !== "string" || raw.entry.trim() === "" || hasControlChars(raw.entry)) {
      errors.push("entry must be a non-empty string");
    } else {
      try {
        validateRelativeExtensionPath(raw.entry);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  const contributes = isRecord(raw.contributes) ? raw.contributes : undefined;
  if (raw.contributes !== undefined && !contributes) errors.push("contributes must be an object");
  if (contributes) {
    for (const k of [
      "commands",
      "views",
      "panels",
      "workbenchTabs",
      "slots",
      "hooks",
      "providers",
      "decisionProviders",
    ] as const) {
      if (contributes[k] !== undefined && !Array.isArray(contributes[k])) {
        errors.push(`contributes.${k} must be an array`);
      }
    }
    const cmdNames = new Set<string>();
    for (const [i, c] of ((contributes.commands as unknown[] | undefined) ?? []).entries()) {
      const ctx = `contributes.commands[${i}]`;
      if (!isRecord(c)) {
        errors.push(`${ctx}: must be an object`);
        continue;
      }
      const cmdName = assertCleanNonEmptyString(c, "name", ctx, errors);
      if (cmdName && /\s/.test(cmdName)) errors.push(`${ctx}: invalid command name '${cmdName}'`);
      assertCleanNonEmptyString(c, "description", ctx, errors);
      if (c.usage !== undefined && (typeof c.usage !== "string" || hasControlChars(c.usage))) {
        errors.push(`${ctx}: invalid 'usage'`);
      }
      assertUniqueId(cmdNames, cmdName, "contributes.commands", errors);
    }
    const viewIds = new Set<string>();
    for (const [i, v] of ((contributes.views as unknown[] | undefined) ?? []).entries()) {
      const ctx = `contributes.views[${i}]`;
      if (!isRecord(v)) {
        errors.push(`${ctx}: must be an object`);
        continue;
      }
      const viewId = assertCleanNonEmptyString(v, "id", ctx, errors);
      assertCleanNonEmptyString(v, "title", ctx, errors);
      assertCleanNonEmptyString(v, "description", ctx, errors);
      if (typeof v.kind !== "string" || !VALID_VIEW_KINDS.has(v.kind)) {
        errors.push(`${ctx}: invalid view kind '${String(v.kind)}'`);
      }
      assertUniqueId(viewIds, viewId, "contributes.views", errors);
    }
    const panelIds = new Set<string>();
    for (const [i, p] of ((contributes.panels as unknown[] | undefined) ?? []).entries()) {
      const ctx = `contributes.panels[${i}]`;
      if (!isRecord(p)) {
        errors.push(`${ctx}: must be an object`);
        continue;
      }
      const panelId = assertCleanNonEmptyString(p, "id", ctx, errors);
      assertCleanNonEmptyString(p, "title", ctx, errors);
      const asset = assertCleanNonEmptyString(p, "asset", ctx, errors);
      if (asset) {
        try {
          validateRelativeExtensionPath(asset);
        } catch (err) {
          errors.push(`${ctx}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (
        p.fallbackViewId !== undefined &&
        (typeof p.fallbackViewId !== "string" ||
          p.fallbackViewId.trim() === "" ||
          hasControlChars(p.fallbackViewId))
      ) {
        errors.push(`${ctx}: invalid 'fallbackViewId'`);
      }
      if (
        p.description !== undefined &&
        (typeof p.description !== "string" || hasControlChars(p.description))
      ) {
        errors.push(`${ctx}: invalid 'description'`);
      }
      assertUniqueId(panelIds, panelId, "contributes.panels", errors);
    }
    const tabIds = new Set<string>();
    for (const [i, t] of ((contributes.workbenchTabs as unknown[] | undefined) ?? []).entries()) {
      const ctx = `contributes.workbenchTabs[${i}]`;
      if (!isRecord(t)) {
        errors.push(`${ctx}: must be an object`);
        continue;
      }
      const tabId = assertCleanNonEmptyString(t, "id", ctx, errors);
      assertCleanNonEmptyString(t, "title", ctx, errors);
      if (t.tier !== undefined && t.tier !== "declarative" && t.tier !== "web-panel") {
        errors.push(`${ctx}: invalid tier '${String(t.tier)}'`);
      }
      assertUniqueId(tabIds, tabId, "contributes.workbenchTabs", errors);
    }
    for (const key of ["slots", "hooks", "providers", "decisionProviders"] as const) {
      const list = contributes[key] as unknown[] | undefined;
      if (!Array.isArray(list)) continue;
      const seen = new Set<string>();
      for (const [i, entry] of list.entries()) {
        if (typeof entry !== "string" || entry.trim() === "" || hasControlChars(entry)) {
          errors.push(`contributes.${key}[${i}]: must be a non-empty string`);
          continue;
        }
        assertUniqueId(seen, entry, `contributes.${key}`, errors);
      }
    }
  }
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills)) {
      errors.push("skills must be an array");
    } else {
      const seen = new Set<string>();
      for (const [i, s] of raw.skills.entries()) {
        if (typeof s !== "string" || s.trim() === "" || hasControlChars(s)) {
          errors.push(`skills[${i}]: must be a non-empty string`);
          continue;
        }
        assertUniqueId(seen, s, "skills", errors);
      }
    }
  }
  if (raw.icons !== undefined) {
    if (!isRecord(raw.icons)) {
      errors.push("icons must be an object");
    } else {
      for (const [iconKey, iconPath] of Object.entries(raw.icons)) {
        if (typeof iconPath !== "string" || iconPath.trim() === "" || hasControlChars(iconPath)) {
          errors.push(`icons.${iconKey}: must be a non-empty string`);
          continue;
        }
        try {
          validateRelativeExtensionPath(iconPath);
        } catch (err) {
          errors.push(`icons.${iconKey}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }
  if (raw.themes !== undefined) {
    if (!Array.isArray(raw.themes)) {
      errors.push("themes must be an array");
    } else {
      const themeIds = new Set<string>();
      for (const [i, t] of raw.themes.entries()) {
        const ctx = `themes[${i}]`;
        if (!isRecord(t)) {
          errors.push(`${ctx}: must be an object`);
          continue;
        }
        const themeId = assertCleanNonEmptyString(t, "id", ctx, errors);
        assertCleanNonEmptyString(t, "name", ctx, errors);
        const tokens = assertCleanNonEmptyString(t, "tokens", ctx, errors);
        if (tokens) {
          try {
            validateRelativeExtensionPath(tokens);
          } catch (err) {
            errors.push(`${ctx}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        assertUniqueId(themeIds, themeId, "themes", errors);
      }
    }
  }
  if (raw.configSchema !== undefined) {
    if (!isRecord(raw.configSchema)) {
      errors.push("configSchema must be an object");
    } else {
      try {
        validateConfigSchemaDefinition(raw.configSchema);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (raw.marketplace !== undefined && !isRecord(raw.marketplace)) {
    errors.push("marketplace must be an object");
  }
  if (errors.length) throw new ManifestError(`Invalid pitchfork.json: ${errors.join("; ")}`);
  const manifest = {
    id,
    name,
    version,
    description,
    ...(typeof raw.minPitchforkVersion === "string"
      ? { minPitchforkVersion: raw.minPitchforkVersion }
      : {}),
    ...(typeof raw.entry === "string" ? { entry: raw.entry } : {}),
    ...(Array.isArray(raw.capabilities) ? { capabilities: raw.capabilities as string[] } : {}),
    ...(contributes
      ? { contributes: contributes as unknown as PitchforkExtensionManifest["contributes"] }
      : {}),
    ...(Array.isArray(raw.skills) ? { skills: raw.skills as string[] } : {}),
    ...(isRecord(raw.icons) ? { icons: raw.icons as Record<string, string> } : {}),
    ...(Array.isArray(raw.themes)
      ? { themes: raw.themes as PitchforkExtensionManifest["themes"] }
      : {}),
    ...(isRecord(raw.configSchema) ? { configSchema: raw.configSchema } : {}),
    ...(isRecord(raw.marketplace)
      ? { marketplace: raw.marketplace as PitchforkExtensionManifest["marketplace"] }
      : {}),
  } as PitchforkExtensionManifest;
  return manifest;
}

/**
 * Resolve `rel` strictly inside `baseDir` using BOTH lexical checks and real
 * filesystem canonicalization (`fs.realpathSync`). Rejects absolute paths, `..`,
 * backslashes, NUL/control bytes, missing/dangling symlinks, and escaping symlinks.
 */
export function resolveWithinExtensionDir(baseDir: string, rel: string): string {
  validateRelativeExtensionPath(rel);
  let realBase: string;
  try {
    realBase = fs.realpathSync(baseDir);
  } catch {
    throw new ManifestError(
      `extension directory does not exist or cannot be resolved: '${baseDir}'`,
    );
  }
  const candidate = path.resolve(realBase, rel);
  const lexicalRel = path.relative(realBase, candidate);
  if (
    lexicalRel === "" ||
    lexicalRel === ".." ||
    lexicalRel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(lexicalRel)
  ) {
    throw new ManifestError(`path escapes extension directory: '${rel}'`);
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new ManifestError(`path does not exist or is a dangling symlink: '${rel}'`);
  }
  const relative = path.relative(realBase, realTarget);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new ManifestError(`path escapes extension directory via symlink: '${rel}'`);
  }
  return realTarget;
}

export function validateManifestPaths(manifest: PitchforkExtensionManifest, dir: string): void {
  if (manifest.entry) resolveWithinExtensionDir(dir, manifest.entry);
  for (const p of manifest.contributes?.panels ?? []) resolveWithinExtensionDir(dir, p.asset);
  for (const s of manifest.skills ?? []) resolveWithinExtensionDir(dir, s);
  for (const t of manifest.themes ?? []) resolveWithinExtensionDir(dir, t.tokens);
  for (const iconPath of Object.values(manifest.icons ?? {})) {
    resolveWithinExtensionDir(dir, iconPath);
  }
}

export interface ExtensionRegistryEntry {
  readonly id: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly approved?: boolean;
  readonly approvedCapabilities?: readonly string[];
  readonly approvedHash?: string;
  readonly source?: string;
}

const APPROVED_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_DIGEST_FILES = 500;
const MAX_DIGEST_TOTAL_BYTES = 20 * 1024 * 1024;
let manifestReloadCounter = 0;

function collectExtensionDigestFiles(
  realRoot: string,
): readonly { readonly relPath: string; readonly absPath: string; readonly size: number }[] {
  const files: { relPath: string; absPath: string; size: number }[] = [];
  let totalBytes = 0;

  const walk = (currentDir: string, relPrefix: string): void => {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const absPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        // Reject symlinks escaping the extension directory.
        resolveWithinExtensionDir(realRoot, relPath);
        continue;
      }
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        const st = fs.statSync(absPath);
        totalBytes += st.size;
        files.push({ relPath, absPath, size: st.size });
        if (files.length > MAX_DIGEST_FILES) {
          throw new ManifestError(
            `extension exceeds maximum file count for approval digest (${MAX_DIGEST_FILES})`,
          );
        }
        if (totalBytes > MAX_DIGEST_TOTAL_BYTES) {
          throw new ManifestError(
            `extension exceeds maximum total size for approval digest (${MAX_DIGEST_TOTAL_BYTES} bytes)`,
          );
        }
      }
    }
  };

  walk(realRoot, "");
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

/**
 * Compute a deterministic SHA-256 fingerprint across `pitchfork.json`, the resolved entry module,
 * and all local code/config files (including hidden sibling modules, skipping only `.git` and `node_modules`)
 * so mutating any imported helper invalidates prior approval.
 */
export function computeExtensionDigest(dir: string, manifest?: PitchforkExtensionManifest): string {
  const realRoot = fs.realpathSync(dir);
  const realManifest = resolveWithinExtensionDir(realRoot, "pitchfork.json");
  if (!fs.statSync(realManifest).isFile()) {
    throw new ManifestError(`pitchfork.json must be a regular file in '${dir}'`);
  }
  const manifestBytes = fs.readFileSync(realManifest);
  const parsed = manifest ?? parsePitchforkManifest(manifestBytes.toString("utf8"));
  const entryRel = parsed.entry ?? "index.js";
  const realEntry = resolveWithinExtensionDir(realRoot, entryRel);
  if (!fs.statSync(realEntry).isFile()) {
    throw new ManifestError(`entry must be a regular file: ${entryRel}`);
  }
  const files = collectExtensionDigestFiles(realRoot);
  const hash = crypto.createHash("sha256");
  hash.update("pitchfork-ext-v2\0");
  hash.update(parsed.id);
  hash.update("\0");
  hash.update(parsed.version);
  hash.update("\0");
  for (const file of files) {
    const bytes = fs.readFileSync(file.absPath);
    hash.update(file.relPath);
    hash.update("\0");
    hash.update(String(bytes.byteLength));
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function validateRegistryEntry(raw: unknown, index: number): ExtensionRegistryEntry {
  if (!isRecord(raw)) {
    throw new ManifestError(`registry.json: extensions[${index}] must be an object`);
  }
  if (typeof raw.id !== "string" || !isValidExtensionId(raw.id)) {
    throw new ManifestError(`registry.json: extensions[${index}] has invalid 'id'`);
  }
  if (typeof raw.version !== "string" || !STRICT_SEMVER_RE.test(raw.version)) {
    throw new ManifestError(`registry.json: extensions[${index}] has invalid 'version'`);
  }
  if (typeof raw.enabled !== "boolean") {
    throw new ManifestError(`registry.json: extensions[${index}] has invalid 'enabled'`);
  }
  if (raw.approved !== undefined && typeof raw.approved !== "boolean") {
    throw new ManifestError(`registry.json: extensions[${index}] has invalid 'approved'`);
  }
  if (raw.approvedCapabilities !== undefined) {
    if (
      !Array.isArray(raw.approvedCapabilities) ||
      raw.approvedCapabilities.some((c) => typeof c !== "string" || !KNOWN_CAPABILITIES.has(c))
    ) {
      throw new ManifestError(
        `registry.json: extensions[${index}] has invalid 'approvedCapabilities'`,
      );
    }
  }
  if (
    raw.approvedHash !== undefined &&
    (typeof raw.approvedHash !== "string" || !APPROVED_HASH_RE.test(raw.approvedHash))
  ) {
    throw new ManifestError(`registry.json: extensions[${index}] has invalid 'approvedHash'`);
  }
  if (raw.source !== undefined && typeof raw.source !== "string") {
    throw new ManifestError(`registry.json: extensions[${index}] has invalid 'source'`);
  }
  return {
    id: raw.id,
    version: raw.version,
    enabled: raw.enabled,
    ...(raw.approved !== undefined ? { approved: raw.approved } : {}),
    ...(raw.approvedCapabilities !== undefined
      ? { approvedCapabilities: raw.approvedCapabilities as string[] }
      : {}),
    ...(raw.approvedHash !== undefined ? { approvedHash: raw.approvedHash } : {}),
    ...(raw.source !== undefined ? { source: raw.source } : {}),
  };
}

function assertUniqueRegistryIds(entries: readonly ExtensionRegistryEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      throw new ManifestError(`registry.json: duplicate extension id '${entry.id}'`);
    }
    seen.add(entry.id);
  }
}

/**
 * Read and strictly validate `<extensionsDir>/registry.json`.
 * Returns `[]` ONLY when `registry.json` does not exist; throws `ManifestError`
 * (fail-closed) when the file is corrupt, unreadable, has duplicate IDs, or fails schema validation.
 */
export function readRegistryFromDir(extensionsDir: string): ExtensionRegistryEntry[] {
  const file = path.join(extensionsDir, "registry.json");
  if (!fs.existsSync(file)) return [];
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new ManifestError(
      `failed to read registry.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const parsed = safeJson(text, "registry.json");
  assertNoPrototypePollution(parsed);
  if (!isRecord(parsed) || !Array.isArray(parsed.extensions)) {
    throw new ManifestError("registry.json must be an object with an 'extensions' array");
  }
  const entries = parsed.extensions.map((entry, idx) => validateRegistryEntry(entry, idx));
  assertUniqueRegistryIds(entries);
  return entries;
}

export function readRegistry(dataDir: string): ExtensionRegistryEntry[] {
  return readRegistryFromDir(path.join(dataDir, "extensions"));
}

/** Atomically persist `<dataDir>/extensions/registry.json` via same-dir temp file + rename. */
export function writeExtensionRegistry(
  dataDir: string,
  entries: readonly ExtensionRegistryEntry[],
): void {
  const dir = path.join(dataDir, "extensions");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "registry.json");
  const validated = entries.map((entry, idx) => validateRegistryEntry(entry, idx));
  assertUniqueRegistryIds(validated);
  const payload = JSON.stringify({ extensions: validated }, null, 2) + "\n";
  const tmp = path.join(
    dir,
    `.registry.json.tmp.${process.pid}.${Date.now()}.${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

export function setRegistryEnabled(dataDir: string, entry: ExtensionRegistryEntry): void {
  const existing = readRegistry(dataDir).filter((e) => e.id !== entry.id);
  writeExtensionRegistry(dataDir, [...existing, entry]);
}

export interface LoadExternalResult {
  readonly loaded: readonly string[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
  readonly errors: readonly { readonly entry: string; readonly error: string }[];
}

interface ContributionIndex {
  readonly commands: Map<string, string>;
  readonly views: Map<string, string>;
  readonly panels: Map<string, string>;
  readonly providers: Map<string, string>;
  readonly decisionProviders: Map<string, string>;
}

function buildContributionIndex(host: ExtensionHost, excludeId?: string): ContributionIndex {
  const idx: ContributionIndex = {
    commands: new Map(),
    views: new Map(),
    panels: new Map(),
    providers: new Map(),
    decisionProviders: new Map(),
  };
  for (const contrib of host.listContributions()) {
    if (excludeId && contrib.extensionId === excludeId) continue;
    for (const c of contrib.commands) idx.commands.set(c.name, contrib.extensionId);
    for (const v of contrib.views) idx.views.set(v.id, contrib.extensionId);
    for (const p of contrib.panels) idx.panels.set(p.id, contrib.extensionId);
    for (const pId of contrib.providers ?? []) idx.providers.set(pId, contrib.extensionId);
    for (const dp of contrib.decisionProviders) {
      idx.decisionProviders.set(dp.id, contrib.extensionId);
    }
  }
  return idx;
}

function checkManifestContributionConflicts(
  manifest: PitchforkExtensionManifest,
  idx: ContributionIndex,
): void {
  for (const c of manifest.contributes?.commands ?? []) {
    const owner = idx.commands.get(c.name);
    if (owner && owner !== manifest.id) {
      throw new ManifestError(`command '${c.name}' conflicts with extension '${owner}'`);
    }
  }
  for (const v of manifest.contributes?.views ?? []) {
    const owner = idx.views.get(v.id);
    if (owner && owner !== manifest.id) {
      throw new ManifestError(`view '${v.id}' conflicts with extension '${owner}'`);
    }
  }
  for (const p of manifest.contributes?.panels ?? []) {
    const owner = idx.panels.get(p.id);
    if (owner && owner !== manifest.id) {
      throw new ManifestError(`panel '${p.id}' conflicts with extension '${owner}'`);
    }
  }
  for (const pId of manifest.contributes?.providers ?? []) {
    const owner = idx.providers.get(pId);
    if (owner && owner !== manifest.id) {
      throw new ManifestError(`provider '${pId}' conflicts with extension '${owner}'`);
    }
  }
  for (const dpId of manifest.contributes?.decisionProviders ?? []) {
    const owner = idx.decisionProviders.get(dpId);
    if (owner && owner !== manifest.id) {
      throw new ManifestError(`decisionProvider '${dpId}' conflicts with extension '${owner}'`);
    }
  }
}

function recordManifestContributions(
  manifest: PitchforkExtensionManifest,
  idx: ContributionIndex,
): void {
  for (const c of manifest.contributes?.commands ?? []) idx.commands.set(c.name, manifest.id);
  for (const v of manifest.contributes?.views ?? []) idx.views.set(v.id, manifest.id);
  for (const p of manifest.contributes?.panels ?? []) idx.panels.set(p.id, manifest.id);
  for (const pId of manifest.contributes?.providers ?? []) idx.providers.set(pId, manifest.id);
  for (const dpId of manifest.contributes?.decisionProviders ?? []) {
    idx.decisionProviders.set(dpId, manifest.id);
  }
}

export interface PreparedManifestExtension {
  readonly status: "ready";
  readonly id: string;
  readonly manifest: PitchforkExtensionManifest;
  readonly extension: PitchforkExtension;
  readonly extensionDir: string;
  readonly capabilities: readonly string[];
  readonly contributionIndex: ContributionIndex;
  readonly validatedSkillFiles: readonly ValidatedSkillFile[];
  readonly validatedIcons: ReadonlyMap<string, Buffer>;
  readonly validatedThemes: readonly ExtensionThemePack[];
}

export async function prepareManifestExtensionDir(
  host: ExtensionHost,
  dir: string,
  registry: readonly ExtensionRegistryEntry[],
  options: {
    readonly autoApprove?: boolean;
    readonly contributionIndex?: ContributionIndex;
    readonly replacingId?: string;
    readonly hostVersion?: string;
  } = {},
): Promise<
  | PreparedManifestExtension
  | { readonly status: "skipped"; readonly id: string; readonly reason: string }
> {
  const manifestFile = path.join(dir, "pitchfork.json");
  const realManifest = resolveWithinExtensionDir(dir, "pitchfork.json");
  if (!fs.statSync(realManifest).isFile()) {
    throw new ManifestError(`pitchfork.json must be a regular file in '${manifestFile}'`);
  }
  const manifest = parsePitchforkManifest(fs.readFileSync(realManifest, "utf8"));

  // Enforce minPitchforkVersion strictly BEFORE any import().
  if (manifest.minPitchforkVersion) {
    const hostVersion = options.hostVersion ?? getHostPitchforkVersion();
    if (compareSemver(hostVersion, manifest.minPitchforkVersion) < 0) {
      throw new ManifestError(
        `extension '${manifest.id}' requires Pitchfork >= ${manifest.minPitchforkVersion} (current host: ${hostVersion})`,
      );
    }
  }

  // Fail closed on registry disabled / unapproved / capability escalation BEFORE any import().
  const reg = registry.find((e) => e.id === manifest.id);
  if (reg && reg.enabled === false) {
    return { status: "skipped", id: manifest.id, reason: "disabled" };
  }
  if (reg && reg.approved !== true) {
    return { status: "skipped", id: manifest.id, reason: "unapproved" };
  }
  const requestedCaps = manifest.capabilities ?? [];
  const approvedCaps = reg
    ? (reg.approvedCapabilities ?? [])
    : options.autoApprove === true
      ? requestedCaps
      : null;
  if (approvedCaps === null) {
    return { status: "skipped", id: manifest.id, reason: "unapproved" };
  }
  const approvedCanonical = new Set(approvedCaps.map(canonicalizeCapability));
  const escalated = requestedCaps.filter((c) => !approvedCanonical.has(canonicalizeCapability(c)));
  if (escalated.length > 0) {
    throw new Error(`capability escalation paused for '${manifest.id}': ${escalated.join(", ")}`);
  }

  // Refuse already-loaded (or pending) extension IDs strictly BEFORE import() (unless replacing).
  if (host.has(manifest.id) && options.replacingId !== manifest.id) {
    throw new Error(`Extension already loaded: ${manifest.id}`);
  }

  // Validate all manifest paths + entry containment strictly BEFORE import().
  validateManifestPaths(manifest, dir);
  const entryRel = manifest.entry ?? "index.js";
  const entryFile = resolveWithinExtensionDir(dir, entryRel);
  if (!fs.statSync(entryFile).isFile()) {
    throw new ManifestError(`entry must be a regular file: ${entryRel}`);
  }

  // Verify approval is bound to both version AND content digest (manifest + entry module).
  if (reg) {
    if (reg.version !== manifest.version) {
      throw new Error(
        `approval invalidated for '${manifest.id}': approved version ${reg.version} != manifest version ${manifest.version}`,
      );
    }
    const actualDigest = computeExtensionDigest(dir, manifest);
    if (!reg.approvedHash || reg.approvedHash !== actualDigest) {
      throw new Error(
        `approval invalidated for '${manifest.id}': extension content hash mismatch (re-approve required)`,
      );
    }
  }

  // Check cross-extension contribution conflicts BEFORE import().
  const idx = options.contributionIndex ?? buildContributionIndex(host, options.replacingId);
  checkManifestContributionConflicts(manifest, idx);

  // Validate bundled skills (vetted + O_NOFOLLOW), icons (SVG reject-only sanitizer),
  // and themes (OKLCH/Hex + WCAG 4.5:1 contrast floor + `themes:register` capability) BEFORE import().
  const realDir = fs.realpathSync(dir);
  const canonicalCaps = new Set(requestedCaps.map(canonicalizeCapability));
  const validatedSkillFiles =
    manifest.skills && manifest.skills.length > 0
      ? validateExtensionSkills(realDir, manifest.skills).skillFiles
      : [];
  const validatedIcons = manifest.icons
    ? validateExtensionIcons(realDir, manifest.icons)
    : new Map<string, Buffer>();
  let validatedThemes: ExtensionThemePack[] = [];
  if (manifest.themes && manifest.themes.length > 0) {
    if (!canonicalCaps.has("themes:register")) {
      throw new ManifestError(
        `extension '${manifest.id}' declares themes without 'themes:register' capability`,
      );
    }
    validatedThemes = validateExtensionThemes(realDir, manifest.id, manifest.themes);
  }

  // Only after every check passes may the module be imported and executed.
  const cacheBust = `?reload=${Date.now()}-${++manifestReloadCounter}`;
  const mod = (await import(`${pathToFileURL(entryFile).href}${cacheBust}`)) as {
    default?: PitchforkExtension;
    extension?: PitchforkExtension;
  };
  const ext = mod.default ?? mod.extension;
  if (!ext || ext.id !== manifest.id || typeof ext.setup !== "function") {
    throw new Error(`module must export a PitchforkExtension with id '${manifest.id}'`);
  }

  return {
    status: "ready",
    id: manifest.id,
    manifest,
    extension: ext,
    extensionDir: realDir,
    capabilities: requestedCaps,
    contributionIndex: idx,
    validatedSkillFiles,
    validatedIcons,
    validatedThemes,
  };
}

export async function loadManifestExtensionDir(
  host: ExtensionHost,
  dir: string,
  registry: readonly ExtensionRegistryEntry[],
  options: {
    readonly autoApprove?: boolean;
    readonly contributionIndex?: ContributionIndex;
    readonly hostVersion?: string;
  } = {},
): Promise<{
  readonly status: "loaded" | "skipped";
  readonly id: string;
  readonly reason?: string;
}> {
  const prepared = await prepareManifestExtensionDir(host, dir, registry, options);
  if (prepared.status === "skipped") {
    return prepared;
  }
  await host.register(prepared.extension, {
    source: "user",
    trusted: false,
    extensionDir: prepared.extensionDir,
    capabilities: prepared.capabilities,
    ...(prepared.manifest.configSchema ? { configSchema: prepared.manifest.configSchema } : {}),
    ...(prepared.validatedSkillFiles.length > 0
      ? { bundledSkillFiles: prepared.validatedSkillFiles }
      : {}),
    ...(prepared.validatedIcons.size > 0 ? { bundledIcons: prepared.validatedIcons } : {}),
    ...(prepared.validatedThemes.length > 0 ? { bundledThemes: prepared.validatedThemes } : {}),
  });
  recordManifestContributions(prepared.manifest, prepared.contributionIndex);
  return { status: "loaded", id: prepared.id };
}

export async function loadExternalExtensions(
  host: ExtensionHost,
  options: {
    readonly dataDir: string;
    readonly manifestPaths?: readonly string[];
    readonly autoApprove?: boolean;
  },
): Promise<LoadExternalResult> {
  const loaded: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const errors: { entry: string; error: string }[] = [];
  let registry: ExtensionRegistryEntry[];
  try {
    registry = readRegistry(options.dataDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[extensions] refusing to load external extensions: ${msg}`);
    errors.push({ entry: "registry.json", error: msg });
    return { loaded, skipped, errors };
  }
  const dirs: string[] = [];
  if (options.manifestPaths) {
    for (const mp of options.manifestPaths) dirs.push(path.dirname(path.resolve(mp)));
  } else {
    const root = path.join(options.dataDir, "extensions");
    if (fs.existsSync(root)) {
      for (const e of fs
        .readdirSync(root, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const candidateDir = path.join(root, e.name);
        if (e.isDirectory() && fs.existsSync(path.join(candidateDir, "pitchfork.json"))) {
          dirs.push(candidateDir);
        }
      }
    }
  }
  const contributionIndex = buildContributionIndex(host);
  for (const dir of dirs) {
    const label = path.basename(dir);
    try {
      const outcome = await loadManifestExtensionDir(host, dir, registry, {
        ...(options.autoApprove !== undefined ? { autoApprove: options.autoApprove } : {}),
        contributionIndex,
      });
      if (outcome.status === "skipped") {
        skipped.push({ id: outcome.id, reason: outcome.reason ?? "skipped" });
      } else {
        loaded.push(outcome.id);
      }
    } catch (err) {
      errors.push({ entry: label, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { loaded, skipped, errors };
}
