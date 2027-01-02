import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import type { PitchforkExtensionManifest } from "@pitchfork/core";
import {
  canonicalizeCapability,
  computeExtensionDigest,
  type ExtensionRegistryEntry,
  isValidExtensionId,
  KNOWN_CAPABILITIES,
  ManifestError,
  parsePitchforkManifest,
  readRegistry,
  readRegistryFromDir,
  resolveWithinExtensionDir,
  validateManifestPaths,
  writeExtensionRegistry,
} from "@pitchfork/runtime";

export interface DiscoveredExtensionRecord {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly source: "user";
  readonly dir: string;
  readonly enabled: boolean;
  readonly approved: boolean;
  readonly capabilities: readonly string[];
  readonly approvedCapabilities: readonly string[];
  readonly escalatedCapabilities: readonly string[];
  readonly approvedHash?: string;
  readonly manifestHash?: string;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly status: "ready" | "disabled" | "unapproved" | "escalation" | "error";
  readonly error?: string;
}

export interface DoctorIssue {
  readonly severity: "error" | "warn";
  readonly code: string;
  readonly extensionId?: string;
  readonly message: string;
}

export interface ExtensionDoctorReport {
  readonly ok: boolean;
  readonly extensionsDir: string;
  readonly registryOk: boolean;
  readonly registryError?: string;
  readonly issues: readonly DoctorIssue[];
  readonly extensions: readonly DiscoveredExtensionRecord[];
}

export function computeEscalatedCapabilities(
  requested: readonly string[],
  approved: readonly string[],
): string[] {
  const approvedCanonical = new Set(approved.map(canonicalizeCapability));
  return requested.filter((c) => !approvedCanonical.has(canonicalizeCapability(c)));
}

function isInsideRealDir(realBase: string, realTarget: string): boolean {
  const rel = path.relative(realBase, realTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isPresentOrSymlink(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ensures `<dataDir>/extensions` is not a symlink and resolves strictly inside `realpath(dataDir)`.
 * Returns the canonical extensions root path (when present) or throws `ManifestError`.
 */
export function resolveExtensionsRootStrict(
  dataDir: string,
  options: { readonly create?: boolean } = {},
): string {
  const resolvedDataDir = path.resolve(dataDir);
  if (options.create) {
    fs.mkdirSync(resolvedDataDir, { recursive: true });
  }
  const extensionsDir = path.join(resolvedDataDir, "extensions");
  if (!isPresentOrSymlink(extensionsDir)) {
    if (!options.create) {
      throw new ManifestError(`Extensions directory does not exist: '${extensionsDir}'`);
    }
    fs.mkdirSync(extensionsDir, { recursive: true });
  }
  const rootLstat = fs.lstatSync(extensionsDir);
  if (rootLstat.isSymbolicLink()) {
    throw new ManifestError(
      `Refusing to use symlinked extensions root directory: '${extensionsDir}'`,
    );
  }
  if (!rootLstat.isDirectory()) {
    throw new ManifestError(`Extensions root is not a directory: '${extensionsDir}'`);
  }
  const realDataDir = fs.realpathSync(resolvedDataDir);
  const realRoot = fs.realpathSync(extensionsDir);
  if (path.relative(realDataDir, realRoot) !== "extensions") {
    throw new ManifestError(`Extensions root escapes data directory: '${extensionsDir}'`);
  }
  return realRoot;
}

/** Rejects ANY symlink inside `dir`, verifying every entry stays contained as a regular file or directory. */
function findSymlinksInTree(rootDir: string, realRoot: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const lstat = fs.lstatSync(full);
      const rel = path.relative(realRoot, full);
      if (lstat.isSymbolicLink()) {
        found.push(rel);
        continue;
      }
      if (lstat.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(rootDir);
  return found;
}

function copyDirectorySafely(srcDir: string, dstDir: string, realSrcRoot: string): void {
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o755 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const lstat = fs.lstatSync(srcPath);
    if (lstat.isSymbolicLink()) {
      const rel = path.relative(realSrcRoot, srcPath);
      throw new ManifestError(`refusing to install symlink inside extension directory: '${rel}'`);
    }
    if (lstat.isDirectory()) {
      copyDirectorySafely(srcPath, dstPath, realSrcRoot);
    } else if (lstat.isFile()) {
      const realSrcFile = fs.realpathSync(srcPath);
      if (!isInsideRealDir(realSrcRoot, realSrcFile)) {
        throw new ManifestError(
          `source file escapes extension directory: '${path.relative(realSrcRoot, srcPath)}'`,
        );
      }
      fs.copyFileSync(realSrcFile, dstPath);
      const mode = lstat.mode & 0o777;
      fs.chmodSync(dstPath, mode & ~0o022);
    } else {
      throw new ManifestError(
        `refusing to install non-regular file '${path.relative(realSrcRoot, srcPath)}'`,
      );
    }
  }
}

export function loadManifestFromInstalledDir(
  extDir: string,
  expectedId?: string,
): PitchforkExtensionManifest {
  const realExtDir = fs.realpathSync(extDir);
  const manifestPath = resolveWithinExtensionDir(realExtDir, "pitchfork.json");
  if (!fs.statSync(manifestPath).isFile()) {
    throw new ManifestError(`pitchfork.json must be a regular file in '${extDir}'`);
  }
  const manifest = parsePitchforkManifest(fs.readFileSync(manifestPath, "utf8"));
  if (expectedId && manifest.id !== expectedId) {
    throw new ManifestError(
      `manifest id '${manifest.id}' does not match extension directory '${expectedId}'`,
    );
  }
  validateManifestPaths(manifest, realExtDir);
  return manifest;
}

export function discoverInstalledExtensions(dataDir: string): {
  readonly extensionsDir: string;
  readonly registry: readonly ExtensionRegistryEntry[];
  readonly registryOk: boolean;
  readonly registryError?: string;
  readonly discovered: readonly DiscoveredExtensionRecord[];
} {
  const extensionsDir = path.join(path.resolve(dataDir), "extensions");
  const discovered: DiscoveredExtensionRecord[] = [];
  if (!isPresentOrSymlink(extensionsDir)) {
    return {
      extensionsDir,
      registry: [],
      registryOk: true,
      discovered,
    };
  }

  let realRoot: string;
  try {
    realRoot = resolveExtensionsRootStrict(dataDir);
  } catch (err) {
    return {
      extensionsDir,
      registry: [],
      registryOk: false,
      registryError: err instanceof Error ? err.message : String(err),
      discovered,
    };
  }

  let registry: ExtensionRegistryEntry[] = [];
  let registryOk = true;
  let registryError: string | undefined;

  try {
    registry = readRegistry(dataDir);
  } catch (err) {
    registryOk = false;
    registryError = err instanceof Error ? err.message : String(err);
  }

  const entries = fs
    .readdirSync(realRoot, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (
      entry.name.startsWith(".") ||
      entry.name.startsWith("_") ||
      entry.name === "registry.json"
    ) {
      continue;
    }
    const full = path.join(realRoot, entry.name);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      discovered.push({
        id: entry.name,
        name: entry.name,
        version: "0.0.0",
        description: "",
        source: "user",
        dir: full,
        enabled: false,
        approved: false,
        capabilities: [],
        approvedCapabilities: [],
        escalatedCapabilities: [],
        status: "error",
        error: `symlink extension entry not allowed: '${entry.name}'`,
      });
      continue;
    }
    if (!lstat.isDirectory()) continue;

    const reg = registry.find((r) => r.id === entry.name);
    try {
      const manifest = loadManifestFromInstalledDir(full, entry.name);
      const requested = manifest.capabilities ?? [];
      const approvedCaps = reg?.approvedCapabilities ?? [];
      const escalated =
        reg?.approved === true ? computeEscalatedCapabilities(requested, approvedCaps) : [];
      const enabled = registryOk ? (reg?.enabled ?? true) : false;
      let approved = registryOk && reg?.approved === true;
      let status: DiscoveredExtensionRecord["status"] = "ready";
      let error: string | undefined;
      let digestMismatch = false;
      let manifestHash: string | undefined;
      let digestFailed = false;
      try {
        manifestHash = computeExtensionDigest(full, manifest);
      } catch {
        // Record failure without leaking raw host filesystem paths into API responses.
        digestFailed = true;
      }
      if (approved && reg) {
        if (reg.version !== manifest.version) {
          digestMismatch = true;
          error = `approval invalidated: approved version ${reg.version} != manifest version ${manifest.version}`;
        } else if (!reg.approvedHash || !manifestHash || reg.approvedHash !== manifestHash) {
          digestMismatch = true;
          error = digestFailed
            ? "approval invalidated: manifest digest verification failed (re-approve required)"
            : "approval invalidated: extension content hash mismatch (re-approve required)";
        }
        if (digestMismatch) {
          approved = false;
        }
      }
      if (!registryOk) {
        status = "error";
        error = registryError;
      } else if (digestFailed) {
        approved = false;
        status = "error";
        error = error ?? "manifest digest verification failed";
      } else if (!enabled) {
        status = "disabled";
      } else if (!approved) {
        status = "unapproved";
      } else if (escalated.length > 0) {
        status = "escalation";
        error = `capability escalation paused: ${escalated.join(", ")}`;
      }
      discovered.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
        source: "user",
        dir: full,
        enabled,
        approved,
        capabilities: requested,
        approvedCapabilities: approvedCaps,
        escalatedCapabilities: escalated,
        ...(reg?.approvedHash !== undefined ? { approvedHash: reg.approvedHash } : {}),
        ...(manifestHash !== undefined ? { manifestHash } : {}),
        ...(manifest.configSchema !== undefined ? { configSchema: manifest.configSchema } : {}),
        status,
        ...(error !== undefined ? { error } : {}),
      });
    } catch (err) {
      discovered.push({
        id: entry.name,
        name: entry.name,
        version: reg?.version ?? "0.0.0",
        description: "",
        source: "user",
        dir: full,
        enabled: reg?.enabled ?? false,
        approved: reg?.approved === true,
        capabilities: [],
        approvedCapabilities: reg?.approvedCapabilities ?? [],
        escalatedCapabilities: [],
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    extensionsDir,
    registry,
    registryOk,
    ...(registryError !== undefined ? { registryError } : {}),
    discovered,
  };
}

export type ExtensionScaffoldTemplate = "tool" | "view" | "provider" | "full";

export const VALID_SCAFFOLD_TEMPLATES: readonly ExtensionScaffoldTemplate[] = [
  "tool",
  "view",
  "provider",
  "full",
];

const SENSITIVE_CAPABILITIES = new Set([
  "routes:public",
  "network:outbound",
  "secrets:request",
  "hooks:runtime",
  "providers:register",
  "tools:mcp",
  "rpc:cross-ext",
  "files:write",
]);

const RESERVED_EXTENSION_IDS = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

function isForbiddenTerminalCodePoint(code: number): boolean {
  return (
    (code >= 0x0000 && code <= 0x001f) ||
    (code >= 0x007f && code <= 0x009f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * Strip ANSI/OSC terminal escapes and visibly escape C0, C1, and Unicode bidi/formatting
 * controls so untrusted manifest fields cannot spoof terminal output.
 */
export function sanitizeTerminalText(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    // Strip OSC sequences: ESC ] ... (BEL | ST | ESC \) or C1 OSC (0x9d) ... (BEL | ST | ESC \).
    if ((code === 0x1b && raw.charCodeAt(i + 1) === 0x5d) || code === 0x9d) {
      i += code === 0x1b ? 2 : 1;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        if (c === 0x07 || c === 0x9c) {
          i += 1;
          break;
        }
        if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    // Strip CSI sequences: ESC [ ... final-byte or C1 CSI (0x9b) ... final-byte.
    if ((code === 0x1b && raw.charCodeAt(i + 1) === 0x5b) || code === 0x9b) {
      i += code === 0x1b ? 2 : 1;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) {
          i += 1;
          break;
        }
        if (c < 0x20 || c > 0x3f) {
          break;
        }
        i += 1;
      }
      continue;
    }
    if (isForbiddenTerminalCodePoint(code)) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      i += 1;
      continue;
    }
    out += raw[i]!;
    i += 1;
  }
  return out;
}

function assertNoSymlinkFileOrDir(filePath: string, expectedKind: "file" | "directory"): void {
  if (!isPresentOrSymlink(filePath)) return;
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink()) {
    throw new ManifestError(`Refusing to follow symlink at '${filePath}'`);
  }
  if (expectedKind === "directory" && !st.isDirectory()) {
    throw new ManifestError(`Target path is not a regular directory: '${filePath}'`);
  }
  if (expectedKind === "file" && !st.isFile()) {
    throw new ManifestError(`Target path is not a regular file: '${filePath}'`);
  }
}

function writeFileNoFollow(filePath: string, content: string): void {
  assertNoSymlinkFileOrDir(filePath, "file");
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow;
  const fd = fs.openSync(filePath, flags, 0o644);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export interface ExtensionReviewSummary {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly entry: string;
  readonly digest: string;
  readonly digestPrefix: string;
  readonly capabilities: readonly string[];
  readonly sensitiveCapabilities: readonly string[];
  readonly commands: readonly string[];
  readonly views: readonly string[];
  readonly panels: readonly string[];
  readonly hooks: readonly string[];
  readonly providers: readonly string[];
  readonly decisionProviders: readonly string[];
  readonly slots: readonly string[];
  readonly workbenchTabs: readonly string[];
  readonly themes: readonly string[];
}

export function buildExtensionReviewSummary(
  manifest: PitchforkExtensionManifest,
  dir: string,
  precomputedDigest?: string,
): ExtensionReviewSummary {
  const digest = precomputedDigest ?? computeExtensionDigest(dir, manifest);
  const digestPrefix = digest.startsWith("sha256:") ? digest.slice(0, 19) : digest.slice(0, 12);
  const capabilities = [...(manifest.capabilities ?? [])];
  const sensitiveCapabilities = capabilities.filter((cap) =>
    SENSITIVE_CAPABILITIES.has(canonicalizeCapability(cap)),
  );
  const contributes = manifest.contributes;
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    entry: manifest.entry ?? "index.js",
    digest,
    digestPrefix,
    capabilities,
    sensitiveCapabilities,
    commands: (contributes?.commands ?? []).map((c) => c.name),
    views: (contributes?.views ?? []).map((v) => v.id),
    panels: (contributes?.panels ?? []).map((p) => p.id),
    hooks: [...(contributes?.hooks ?? [])],
    providers: [...(contributes?.providers ?? [])],
    decisionProviders: [...(contributes?.decisionProviders ?? [])],
    slots: [...(contributes?.slots ?? [])],
    workbenchTabs: (contributes?.workbenchTabs ?? []).map((t) => t.id),
    themes: (manifest.themes ?? []).map((t) => t.id),
  };
}

export function formatExtensionReviewCard(review: ExtensionReviewSummary): string {
  const clean = sanitizeTerminalText;
  const lines: string[] = [
    "Permission & Capability Review",
    `  ID:           ${clean(review.id)}`,
    `  Version:      ${clean(review.version)}`,
    `  Entry:        ${clean(review.entry)}`,
    `  SHA-256:      ${clean(review.digestPrefix)}...`,
    `  Capabilities: ${review.capabilities.length > 0 ? review.capabilities.map(clean).join(", ") : "(none)"}`,
  ];
  const addList = (label: string, items: readonly string[]) => {
    if (items.length > 0) {
      lines.push(`  ${label.padEnd(13)} ${items.map(clean).join(", ")}`);
    }
  };
  addList("Commands:", review.commands);
  addList("Views:", review.views);
  addList("Panels:", review.panels);
  addList("Hooks:", review.hooks);
  addList("Providers:", review.providers);
  addList("Decision:", review.decisionProviders);
  addList("Tabs:", review.workbenchTabs);
  addList("Slots:", review.slots);
  addList("Themes:", review.themes);
  if (review.capabilities.some((c) => canonicalizeCapability(c) === "tools:mcp")) {
    lines.push("  Tools:        declared via setup(api) (MCP access enabled when approved)");
  }
  if (review.capabilities.some((c) => canonicalizeCapability(c) === "routes:public")) {
    lines.push("  Routes:       may expose unauthenticated public HTTP routes under /ext/");
  } else if (review.capabilities.some((c) => canonicalizeCapability(c) === "routes:private")) {
    lines.push("  Routes:       private authenticated HTTP routes under /ext/");
  }
  if (review.sensitiveCapabilities.length > 0) {
    lines.push(
      `  Note:         requests sensitive capability(s): ${review.sensitiveCapabilities.map(clean).join(", ")}`,
    );
  }
  return lines.join("\n");
}

export async function confirmCapabilitiesIfInteractive(
  idOrReview: string | ExtensionReviewSummary,
  capabilities: readonly string[] = [],
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    let promptText: string;
    if (typeof idOrReview === "string") {
      const capsLabel =
        capabilities.length > 0 ? capabilities.map(sanitizeTerminalText).join(", ") : "(none)";
      promptText = `Approve and enable extension '${sanitizeTerminalText(idOrReview)}' with capabilities [${capsLabel}]? [y/N] `;
    } else {
      process.stdout.write(`${formatExtensionReviewCard(idOrReview)}\n\n`);
      promptText = "Approve and enable this extension now? [y/N] ";
    }
    const answer = await rl.question(promptText);
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

interface StagedExtensionInstall {
  readonly manifest: PitchforkExtensionManifest;
  readonly realExtRoot: string;
  readonly targetDir: string;
  readonly stagingDir: string;
  readonly backupDir: string;
  readonly digest: string;
  readonly review: ExtensionReviewSummary;
}

export interface InstallLocalExtensionResult {
  readonly id: string;
  readonly manifest: PitchforkExtensionManifest;
  readonly installedDir: string;
  readonly entry: ExtensionRegistryEntry;
  readonly digest: string;
  readonly review: ExtensionReviewSummary;
}

function removeDirBestEffort(dir: string): void {
  if (!isPresentOrSymlink(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (cleanupErr) {
    if ((cleanupErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      console.warn(
        `[extensions] Failed to remove temp dir '${dir}': ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
      );
    }
  }
}

function stageExtensionForInstall(dataDir: string, sourceDir: string): StagedExtensionInstall {
  const resolvedSource = path.resolve(sourceDir);
  if (!fs.existsSync(resolvedSource)) {
    throw new ManifestError(`Extension source directory does not exist: '${resolvedSource}'`);
  }
  const sourceLstat = fs.lstatSync(resolvedSource);
  if (!sourceLstat.isDirectory() && !sourceLstat.isSymbolicLink()) {
    throw new ManifestError(`Extension source path is not a directory: '${resolvedSource}'`);
  }
  const realSourceDir = fs.realpathSync(resolvedSource);
  if (!fs.statSync(realSourceDir).isDirectory()) {
    throw new ManifestError(`Extension source path is not a directory: '${resolvedSource}'`);
  }

  const manifest = loadManifestFromInstalledDir(realSourceDir);
  if (!isValidExtensionId(manifest.id)) {
    throw new ManifestError(`Invalid extension id '${manifest.id}'`);
  }

  const realExtRoot = resolveExtensionsRootStrict(dataDir, { create: true });
  // Validate registry.json strictly BEFORE mutating anything on disk.
  readRegistry(dataDir);
  const targetDir = path.join(realExtRoot, manifest.id);
  if (!isInsideRealDir(realExtRoot, targetDir)) {
    throw new ManifestError(`Target extension directory escapes extensions root: '${manifest.id}'`);
  }
  if (isPresentOrSymlink(targetDir)) {
    const targetLstat = fs.lstatSync(targetDir);
    if (targetLstat.isSymbolicLink()) {
      throw new ManifestError(
        `Refusing to overwrite symlink at '${targetDir}'; remove it manually first`,
      );
    }
    if (!targetLstat.isDirectory()) {
      throw new ManifestError(`Refusing to overwrite non-directory at '${targetDir}'`);
    }
  }

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomUUID()}`;
  const stagingDir = path.join(realExtRoot, `.install.tmp.${suffix}`);
  const backupDir = path.join(realExtRoot, `.backup.tmp.${suffix}`);

  try {
    copyDirectorySafely(realSourceDir, stagingDir, realSourceDir);
    // Re-validate manifest & every referenced path inside staging directory.
    const stagedManifest = loadManifestFromInstalledDir(stagingDir, manifest.id);
    const digest = computeExtensionDigest(stagingDir, stagedManifest);
    const review = buildExtensionReviewSummary(stagedManifest, stagingDir, digest);
    return {
      manifest: stagedManifest,
      realExtRoot,
      targetDir,
      stagingDir,
      backupDir,
      digest,
      review,
    };
  } catch (err) {
    removeDirBestEffort(stagingDir);
    throw err;
  }
}

function commitStagedExtension(
  staged: StagedExtensionInstall,
  options: {
    readonly dataDir: string;
    readonly approve: boolean;
    readonly expectedApprovedHash?: string;
    readonly writeRegistry?: (dataDir: string, entries: readonly ExtensionRegistryEntry[]) => void;
  },
): InstallLocalExtensionResult {
  let movedOldToBackup = false;
  let movedNewToTarget = false;
  try {
    const verifiedManifest = loadManifestFromInstalledDir(staged.stagingDir, staged.manifest.id);
    const verifiedDigest = computeExtensionDigest(staged.stagingDir, verifiedManifest);
    if (verifiedDigest !== staged.digest) {
      throw new ManifestError(
        `Approval aborted: staged extension content changed during install (expected ${staged.digest}, got ${verifiedDigest})`,
      );
    }
    if (options.approve && options.expectedApprovedHash !== undefined) {
      if (verifiedDigest !== options.expectedApprovedHash) {
        throw new ManifestError(
          `Approval aborted: extension content digest changed after review (expected ${options.expectedApprovedHash}, got ${verifiedDigest})`,
        );
      }
    }

    // Re-read and re-validate registry.json right before committing so concurrent writes
    // (approve/disable/install of other extensions) made during confirmation are preserved.
    resolveExtensionsRootStrict(options.dataDir);
    const latestRegistry = readRegistry(options.dataDir);

    if (isPresentOrSymlink(staged.targetDir)) {
      const targetLstat = fs.lstatSync(staged.targetDir);
      if (targetLstat.isSymbolicLink() || !targetLstat.isDirectory()) {
        throw new ManifestError(`Refusing to overwrite invalid target at '${staged.targetDir}'`);
      }
      fs.renameSync(staged.targetDir, staged.backupDir);
      movedOldToBackup = true;
    }
    fs.renameSync(staged.stagingDir, staged.targetDir);
    movedNewToTarget = true;

    const requestedCaps = [...(verifiedManifest.capabilities ?? [])];
    const review = buildExtensionReviewSummary(verifiedManifest, staged.targetDir, verifiedDigest);
    const entry: ExtensionRegistryEntry = {
      id: verifiedManifest.id,
      version: verifiedManifest.version,
      enabled: true,
      approved: options.approve,
      approvedCapabilities: options.approve ? requestedCaps : [],
      ...(options.approve ? { approvedHash: verifiedDigest } : {}),
      source: "local",
    };
    const nextRegistry = [...latestRegistry.filter((e) => e.id !== verifiedManifest.id), entry];
    const persist = options.writeRegistry ?? writeExtensionRegistry;
    persist(options.dataDir, nextRegistry);

    if (movedOldToBackup) {
      fs.rmSync(staged.backupDir, { recursive: true, force: true });
      movedOldToBackup = false;
    }
    return {
      id: verifiedManifest.id,
      manifest: verifiedManifest,
      installedDir: staged.targetDir,
      entry,
      digest: verifiedDigest,
      review,
    };
  } catch (err) {
    if (movedNewToTarget) {
      removeDirBestEffort(staged.targetDir);
    }
    removeDirBestEffort(staged.stagingDir);
    if (
      movedOldToBackup &&
      !isPresentOrSymlink(staged.targetDir) &&
      isPresentOrSymlink(staged.backupDir)
    ) {
      try {
        fs.renameSync(staged.backupDir, staged.targetDir);
      } catch (rollbackErr) {
        console.warn(
          `[extensions] Failed to roll back '${staged.backupDir}' to '${staged.targetDir}': ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        );
      }
    }
    throw err;
  }
}

export function installLocalExtension(options: {
  readonly dataDir: string;
  readonly sourceDir: string;
  readonly approve: boolean;
  readonly expectedApprovedHash?: string;
  readonly writeRegistry?: (dataDir: string, entries: readonly ExtensionRegistryEntry[]) => void;
}): InstallLocalExtensionResult {
  const staged = stageExtensionForInstall(options.dataDir, options.sourceDir);
  return commitStagedExtension(staged, {
    dataDir: options.dataDir,
    approve: options.approve,
    ...(options.expectedApprovedHash !== undefined
      ? { expectedApprovedHash: options.expectedApprovedHash }
      : {}),
    ...(options.writeRegistry !== undefined ? { writeRegistry: options.writeRegistry } : {}),
  });
}

/**
 * Stages and validates the extension into a private temp directory BEFORE calling `confirmApprove`,
 * binding approval strictly to the immutable staged content digest to prevent source-dir TOCTOU swaps.
 */
export async function installLocalExtensionWithReview(options: {
  readonly dataDir: string;
  readonly sourceDir: string;
  readonly approve: boolean;
  readonly confirmApprove?: (
    review: ExtensionReviewSummary,
    stagedDir: string,
  ) => Promise<boolean> | boolean;
  readonly writeRegistry?: (dataDir: string, entries: readonly ExtensionRegistryEntry[]) => void;
}): Promise<InstallLocalExtensionResult> {
  const staged = stageExtensionForInstall(options.dataDir, options.sourceDir);
  let approve = options.approve;
  let expectedApprovedHash: string | undefined;
  try {
    if (!approve && options.confirmApprove) {
      approve = await options.confirmApprove(staged.review, staged.stagingDir);
      if (approve) {
        expectedApprovedHash = staged.digest;
      }
    }
  } catch (err) {
    removeDirBestEffort(staged.stagingDir);
    throw err;
  }
  return commitStagedExtension(staged, {
    dataDir: options.dataDir,
    approve,
    ...(expectedApprovedHash !== undefined ? { expectedApprovedHash } : {}),
    ...(options.writeRegistry !== undefined ? { writeRegistry: options.writeRegistry } : {}),
  });
}

export function setInstalledExtensionEnabled(
  dataDir: string,
  id: string,
  enabled: boolean,
): ExtensionRegistryEntry {
  if (!isValidExtensionId(id)) {
    throw new ManifestError(`Invalid extension id '${id}'`);
  }
  const realRoot = resolveExtensionsRootStrict(dataDir);
  const existing = readRegistry(dataDir);
  const current = existing.find((e) => e.id === id);
  const extDir = path.join(realRoot, id);
  let version = current?.version;
  if (!version && isPresentOrSymlink(extDir)) {
    const lstat = fs.lstatSync(extDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      throw new ManifestError(`Extension directory '${id}' is invalid or a symlink`);
    }
    version = loadManifestFromInstalledDir(extDir, id).version;
  }
  if (!version) {
    throw new ManifestError(`Extension '${id}' is not installed`);
  }
  const nextEntry: ExtensionRegistryEntry = {
    id,
    version,
    enabled,
    approved: current?.approved === true,
    approvedCapabilities: current?.approvedCapabilities ?? [],
    ...(current?.approvedHash !== undefined && current.version === version
      ? { approvedHash: current.approvedHash }
      : {}),
    ...(current?.source !== undefined ? { source: current.source } : {}),
  };
  writeExtensionRegistry(dataDir, [...existing.filter((e) => e.id !== id), nextEntry]);
  return nextEntry;
}

export function approveInstalledExtension(
  dataDir: string,
  id: string,
  capabilitiesOverride?: readonly string[],
): {
  readonly entry: ExtensionRegistryEntry;
  readonly manifest: PitchforkExtensionManifest;
  readonly escalatedCapabilities: readonly string[];
} {
  if (!isValidExtensionId(id)) {
    throw new ManifestError(`Invalid extension id '${id}'`);
  }
  const extensionsDir = path.join(path.resolve(dataDir), "extensions");
  if (!isPresentOrSymlink(extensionsDir)) {
    throw new ManifestError(`Extension '${id}' is not installed`);
  }
  const realRoot = resolveExtensionsRootStrict(dataDir);
  const existing = readRegistry(dataDir);
  const extDir = path.join(realRoot, id);
  if (!fs.existsSync(extDir)) {
    throw new ManifestError(`Extension '${id}' is not installed`);
  }
  const lstat = fs.lstatSync(extDir);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new ManifestError(`Extension directory '${id}' is invalid or a symlink`);
  }
  const manifest = loadManifestFromInstalledDir(extDir, id);
  const requested = manifest.capabilities ?? [];
  if (capabilitiesOverride !== undefined) {
    const unknown = capabilitiesOverride.filter(
      (c) => typeof c !== "string" || !KNOWN_CAPABILITIES.has(c),
    );
    if (unknown.length > 0) {
      throw new ManifestError(`Unknown capability name(s): ${unknown.join(", ")}`);
    }
  }
  const approvedCapabilities = [...(capabilitiesOverride ?? requested)];
  const escalatedCapabilities = computeEscalatedCapabilities(requested, approvedCapabilities);
  const approvedHash = computeExtensionDigest(extDir, manifest);
  const current = existing.find((e) => e.id === id);
  const nextEntry: ExtensionRegistryEntry = {
    id,
    version: manifest.version,
    enabled: current?.enabled ?? true,
    approved: true,
    approvedCapabilities,
    approvedHash,
    ...(current?.source !== undefined ? { source: current.source } : { source: "local" }),
  };
  writeExtensionRegistry(dataDir, [...existing.filter((e) => e.id !== id), nextEntry]);
  return { entry: nextEntry, manifest, escalatedCapabilities };
}

export function uninstallExtension(
  dataDir: string,
  id: string,
): { readonly removedDir: boolean; readonly removedRegistry: boolean } {
  if (!isValidExtensionId(id)) {
    throw new ManifestError(`Invalid extension id '${id}'`);
  }
  const extensionsDir = path.join(path.resolve(dataDir), "extensions");
  if (!isPresentOrSymlink(extensionsDir)) {
    throw new ManifestError(`Extension '${id}' is not installed`);
  }
  const realRoot = resolveExtensionsRootStrict(dataDir);
  const existing = readRegistryFromDir(realRoot);
  const hadRegistry = existing.some((e) => e.id === id);
  let removedDir = false;

  const target = path.join(realRoot, id);
  if (isPresentOrSymlink(target)) {
    const lstat = fs.lstatSync(target);
    if (lstat.isSymbolicLink()) {
      fs.unlinkSync(target);
      removedDir = true;
    } else {
      const realTarget = fs.realpathSync(target);
      if (!isInsideRealDir(realRoot, realTarget) || path.relative(realRoot, realTarget) !== id) {
        throw new ManifestError(`Refusing to uninstall path outside extensions root: '${id}'`);
      }
      fs.rmSync(realTarget, { recursive: true, force: true });
      removedDir = true;
    }
  }

  if (hadRegistry) {
    writeExtensionRegistry(
      dataDir,
      existing.filter((e) => e.id !== id),
    );
  }
  if (!removedDir && !hadRegistry) {
    throw new ManifestError(`Extension '${id}' is not installed`);
  }
  return { removedDir, removedRegistry: hadRegistry };
}

export function runExtensionDoctor(dataDir: string): ExtensionDoctorReport {
  const state = discoverInstalledExtensions(dataDir);
  const issues: DoctorIssue[] = [];

  if (!state.registryOk) {
    const errMsg = state.registryError ?? "registry.json is corrupt or invalid";
    const isSymlink = /symlink|escapes/i.test(errMsg);
    issues.push({
      severity: "error",
      code: isSymlink ? "symlink_escape" : "corrupt_registry",
      message: errMsg,
    });
  }

  const seenDirs = new Set<string>();
  for (const ext of state.discovered) {
    seenDirs.add(ext.id);
    if (ext.status === "error" && ext.error) {
      const isSymlink = ext.error.toLowerCase().includes("symlink");
      issues.push({
        severity: "error",
        code: isSymlink ? "symlink_escape" : "invalid_manifest",
        extensionId: ext.id,
        message: ext.error,
      });
      continue;
    }
    if (fs.existsSync(ext.dir)) {
      const lstat = fs.lstatSync(ext.dir);
      if (!lstat.isSymbolicLink() && lstat.isDirectory()) {
        const realDir = fs.realpathSync(ext.dir);
        for (const sym of findSymlinksInTree(realDir, realDir)) {
          issues.push({
            severity: "error",
            code: "symlink_escape",
            extensionId: ext.id,
            message: `symlink found inside extension directory: '${sym}'`,
          });
        }
      }
    }
    const reg = state.registry.find((r) => r.id === ext.id);
    if (reg && reg.version !== ext.version) {
      issues.push({
        severity: "warn",
        code: "version_mismatch",
        extensionId: ext.id,
        message: `registry version (${reg.version}) does not match manifest version (${ext.version})`,
      });
    }
    if (ext.status === "unapproved") {
      issues.push({
        severity: "warn",
        code: "unapproved",
        extensionId: ext.id,
        message: `extension '${ext.id}' is not approved; run 'fk ext approve ${ext.id}' to allow loading`,
      });
    } else if (ext.status === "disabled") {
      issues.push({
        severity: "warn",
        code: "disabled",
        extensionId: ext.id,
        message: `extension '${ext.id}' is disabled`,
      });
    } else if (ext.status === "escalation") {
      issues.push({
        severity: "error",
        code: "capability_escalation",
        extensionId: ext.id,
        message: `capability escalation paused: ${ext.escalatedCapabilities.join(", ")}`,
      });
    }
  }

  for (const reg of state.registry) {
    if (!seenDirs.has(reg.id)) {
      issues.push({
        severity: "warn",
        code: "missing_dir",
        extensionId: reg.id,
        message: `registry entry '${reg.id}' has no installed directory`,
      });
    }
  }

  const ok = issues.every((i) => i.severity !== "error");
  return {
    ok,
    extensionsDir: state.extensionsDir,
    registryOk: state.registryOk,
    ...(state.registryError !== undefined ? { registryError: state.registryError } : {}),
    issues,
    extensions: state.discovered,
  };
}

function buildScaffoldFiles(
  id: string,
  displayName: string,
  template: ExtensionScaffoldTemplate,
): {
  readonly manifest: PitchforkExtensionManifest;
  readonly entrySource: string;
  readonly testSource: string;
  readonly readmeSource: string;
} {
  const toolName = `${id.replace(/-/g, "_")}_greet`;
  const description = `Custom Pitchfork extension (${id}).`;

  const commonReadme = `# ${displayName}

${description}

Template: \`${template}\`

## Test locally

\`\`\`sh
node --test
\`\`\`

For TypeScript or bundled packages, import \`createFakeExtensionApi\` from \`@pitchfork/sdk/testing\` to verify registrations without starting a daemon.

## Install, approve, and reload

\`\`\`sh
fk ext install .
fk ext approve ${id}
fk ext enable ${id}
fk ext reload
fk ext doctor
\`\`\`

Pitchfork keeps newly installed extensions unapproved until you review the Permission & Capability Review Card and run \`fk ext approve ${id}\`. Any file edit inside the installed extension directory invalidates its SHA-256 approval hash until you re-approve it.
`;

  if (template === "tool") {
    const manifest: PitchforkExtensionManifest = {
      id,
      name: displayName,
      version: "0.1.0",
      description,
      entry: "index.mjs",
      capabilities: ["tools:mcp"],
    };
    const entrySource = `/** @type {import("@pitchfork/sdk").ExtensionDefinition} */
export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(displayName)},
  version: "0.1.0",
  description: ${JSON.stringify(description)},

  setup(api) {
    api.registerTool(
      {
        name: ${JSON.stringify(toolName)},
        description: "Return a greeting message from ${id}.",
        supervisorOnly: false,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Optional name to greet." },
          },
          additionalProperties: false,
        },
      },
      async (_claims, args) => {
        const raw = typeof args?.name === "string" ? args.name.trim() : "";
        const target = raw || "world";
        return { ok: true, message: \`Hello, \${target} from ${id}!\` };
      },
    );
  },
};
`;
    const testSource = `import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ext from "../index.mjs";

test("registers and runs ${toolName}", async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../pitchfork.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, ${JSON.stringify(id)});
  assert.deepEqual(manifest.capabilities, ["tools:mcp"]);
  assert.equal(ext.id, manifest.id);

  const tools = new Map();
  await ext.setup({
    extensionId: ext.id,
    dataDir: "/tmp/${id}",
    registerTool(def, handler) {
      assert.equal(typeof def.supervisorOnly, "boolean");
      tools.set(def.name, { def, handler });
    },
  });

  const entry = tools.get(${JSON.stringify(toolName)});
  assert.ok(entry, "expected tool ${toolName} to be registered");
  const result = await entry.handler({ role: "worker" }, { name: "Pitchfork" });
  assert.deepEqual(result, { ok: true, message: "Hello, Pitchfork from ${id}!" });
});
`;
    return { manifest, entrySource, testSource, readmeSource: commonReadme };
  }

  if (template === "provider") {
    const manifest: PitchforkExtensionManifest = {
      id,
      name: displayName,
      version: "0.1.0",
      description,
      entry: "index.mjs",
      capabilities: ["decision:register"],
      contributes: {
        decisionProviders: [id],
      },
    };
    const entrySource = `/**
 * Deterministic decision model provider.
 * @type {import("@pitchfork/sdk").DecisionModelProvider}
 */
const decisionProvider = {
  id: ${JSON.stringify(id)},
  displayName: ${JSON.stringify(displayName)},
  description: ${JSON.stringify(`Decision provider for ${id}.`)},
  capabilities: {
    nativeSystemOne: false,
    supportsBatchQuestions: true,
    supportsJsonSchema: false,
    supportsLocal: true,
  },
  defaultModel: "${id}-1",
  async decide(request) {
    const answers = {};
    for (const [key, question] of Object.entries(request.questions ?? {})) {
      if (question.type === "noul") {
        answers[key] = { type: "noul", noul: 1, confidence: 1 };
      } else if (question.type === "choice") {
        const keys = Object.keys(question.criteria ?? {});
        const choice = keys[0] ?? "default";
        const probabilities = {};
        for (const k of keys) probabilities[k] = k === choice ? 1 : 0;
        answers[key] = { type: "choice", choice, confidence: 1, probabilities };
      } else if (question.type === "score") {
        const count = (question.criteria ?? []).length;
        const score = count > 0 ? count - 1 : 0;
        const probabilities = {};
        for (let i = 0; i < count; i++) probabilities[String(i)] = i === score ? 1 : 0;
        answers[key] = { type: "score", score, confidence: 1, probabilities };
      } else {
        answers[key] = { type: "json", value: { ok: true, provider: ${JSON.stringify(id)} } };
      }
    }
    return {
      providerId: ${JSON.stringify(id)},
      model: "${id}-1",
      answers,
      latencyMs: 0,
      backend: "rule",
    };
  },
  async health() {
    return { ok: true, latencyMs: 0, model: "${id}-1", backend: "rule" };
  },
};

/** @type {import("@pitchfork/sdk").ExtensionDefinition} */
export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(displayName)},
  version: "0.1.0",
  description: ${JSON.stringify(description)},

  setup(api) {
    api.registerDecisionProvider(decisionProvider);
  },
};
`;
    const testSource = `import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ext from "../index.mjs";

test("registers and runs decision provider ${id}", async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../pitchfork.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, ${JSON.stringify(id)});
  assert.deepEqual(manifest.capabilities, ["decision:register"]);

  const providers = [];
  await ext.setup({
    extensionId: ext.id,
    dataDir: "/tmp/${id}",
    registerDecisionProvider(provider) {
      providers.push(provider);
      return { dispose() {} };
    },
  });

  assert.equal(providers.length, 1);
  assert.equal(providers[0].capabilities.supportsJsonSchema, false);
  const health = await providers[0].health({});
  assert.equal(health.ok, true);
  const response = await providers[0].decide(
    {
      purpose: "custom",
      state: "ok",
      questions: {
        allow: { type: "noul", instructions: "Allow request?" },
        route: {
          type: "choice",
          instructions: "Pick route",
          criteria: { fast: "Low latency", thorough: "Deep check" },
        },
        risk: { type: "score", instructions: "Score risk", criteria: ["low", "high"] },
        meta: { type: "json", instructions: "Return metadata", schema: { type: "object" } },
      },
    },
    {},
  );
  assert.equal(response.providerId, ${JSON.stringify(id)});
  assert.equal(response.answers.allow.type, "noul");
  assert.equal(response.answers.allow.noul, 1);
  assert.equal(response.answers.route.type, "choice");
  assert.equal(response.answers.route.choice, "fast");
  assert.deepEqual(response.answers.route.probabilities, { fast: 1, thorough: 0 });
  assert.equal(response.answers.risk.type, "score");
  assert.equal(response.answers.risk.score, 1);
  assert.deepEqual(response.answers.risk.probabilities, { 0: 0, 1: 1 });
  assert.equal(response.answers.meta.type, "json");
  assert.deepEqual(response.answers.meta.value, { ok: true, provider: ${JSON.stringify(id)} });
});
`;
    return { manifest, entrySource, testSource, readmeSource: commonReadme };
  }

  if (template === "full") {
    const manifest: PitchforkExtensionManifest = {
      id,
      name: displayName,
      version: "0.1.0",
      description,
      entry: "index.mjs",
      capabilities: ["tools:mcp", "ui:slots", "decision:register", "settings:own"],
      contributes: {
        views: [
          {
            id: "main",
            title: displayName,
            description: `Status view for ${id}`,
            kind: "kv",
          },
        ],
        commands: [
          {
            name: id,
            description: `Run ${id} command`,
          },
        ],
        decisionProviders: [id],
        settings: true,
      },
    };
    const entrySource = `/** @type {import("@pitchfork/sdk").ExtensionDefinition} */
export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(displayName)},
  version: "0.1.0",
  description: ${JSON.stringify(description)},

  setup(api) {
    api.settings.define(
      [
        {
          key: "greeting",
          label: "Greeting",
          type: "string",
          default: "Hello",
          description: "Prefix returned by ${toolName}.",
        },
      ],
      ${JSON.stringify(`${displayName} settings`)},
    );

    api.registerTool(
      {
        name: ${JSON.stringify(toolName)},
        description: "Return a greeting using configured extension settings.",
        supervisorOnly: false,
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          additionalProperties: false,
        },
      },
      async (_claims, args) => {
        const cfg = api.settings.get();
        const prefix = typeof cfg.greeting === "string" ? cfg.greeting : "Hello";
        const target = typeof args?.name === "string" && args.name.trim() ? args.name.trim() : "world";
        return { ok: true, message: \`\${prefix}, \${target}!\` };
      },
    );

    api.registerView(
      {
        id: "main",
        title: ${JSON.stringify(displayName)},
        description: ${JSON.stringify(`Status view for ${id}`)},
        kind: "kv",
      },
      () => ({
        kind: "kv",
        title: ${JSON.stringify(displayName)},
        entries: [
          { key: "Extension", value: ${JSON.stringify(id)} },
          { key: "Greeting", value: String(api.settings.get().greeting ?? "Hello") },
        ],
      }),
    );

    api.registerCommand(
      { name: ${JSON.stringify(id)}, description: ${JSON.stringify(`Run ${id} command`)} },
      (args) => ({
        ok: true,
        output: args.length > 0 ? \`${id}: \${args.join(" ")}\` : "${id} ready",
      }),
    );

    api.registerDecisionProvider({
      id: ${JSON.stringify(id)},
      displayName: ${JSON.stringify(displayName)},
      description: ${JSON.stringify(`Decision provider for ${id}.`)},
      capabilities: {
        nativeSystemOne: false,
        supportsBatchQuestions: true,
        supportsJsonSchema: false,
        supportsLocal: true,
      },
      defaultModel: "${id}-1",
      async decide(request) {
        const answers = {};
        for (const [key, question] of Object.entries(request.questions ?? {})) {
          if (question.type === "noul") {
            answers[key] = { type: "noul", noul: 1, confidence: 1 };
          } else if (question.type === "choice") {
            const keys = Object.keys(question.criteria ?? {});
            const choice = keys[0] ?? "default";
            const probabilities = {};
            for (const k of keys) probabilities[k] = k === choice ? 1 : 0;
            answers[key] = { type: "choice", choice, confidence: 1, probabilities };
          } else if (question.type === "score") {
            const count = (question.criteria ?? []).length;
            const score = count > 0 ? count - 1 : 0;
            const probabilities = {};
            for (let i = 0; i < count; i++) probabilities[String(i)] = i === score ? 1 : 0;
            answers[key] = { type: "score", score, confidence: 1, probabilities };
          } else {
            answers[key] = { type: "json", value: { ok: true, provider: ${JSON.stringify(id)} } };
          }
        }
        return {
          providerId: ${JSON.stringify(id)},
          model: "${id}-1",
          answers,
          latencyMs: 0,
          backend: "rule",
        };
      },
      async health() {
        return { ok: true, latencyMs: 0, model: "${id}-1", backend: "rule" };
      },
    });
  },
};
`;
    const testSource = `import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ext from "../index.mjs";

test("registers full template surfaces for ${id}", async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../pitchfork.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, ${JSON.stringify(id)});

  const tools = new Map();
  const views = new Map();
  const commands = new Map();
  const providers = [];
  let values = { greeting: "Hello" };

  await ext.setup({
    extensionId: ext.id,
    dataDir: "/tmp/${id}",
    settings: {
      define() {},
      get() {
        return values;
      },
      update(patch) {
        values = { ...values, ...patch };
        return values;
      },
      onChange() {
        return () => {};
      },
    },
    registerTool(def, handler) {
      tools.set(def.name, handler);
    },
    registerView(def, render) {
      views.set(def.id, render);
    },
    registerCommand(def, handler) {
      commands.set(def.name, handler);
    },
    registerDecisionProvider(provider) {
      providers.push(provider);
      return { dispose() {} };
    },
  });

  assert.equal(tools.has(${JSON.stringify(toolName)}), true);
  assert.equal(views.has("main"), true);
  assert.equal(commands.has(${JSON.stringify(id)}), true);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].capabilities.supportsJsonSchema, false);
  const decision = await providers[0].decide(
    {
      purpose: "custom",
      state: "ok",
      questions: {
        allow: { type: "noul", instructions: "Allow?" },
        route: {
          type: "choice",
          instructions: "Pick route",
          criteria: { a: "First", b: "Second" },
        },
        risk: { type: "score", instructions: "Risk", criteria: ["low", "high"] },
        meta: { type: "json", instructions: "Meta", schema: { type: "object" } },
      },
    },
    {},
  );
  assert.equal(decision.answers.allow.type, "noul");
  assert.equal(decision.answers.route.type, "choice");
  assert.equal(decision.answers.route.choice, "a");
  assert.deepEqual(decision.answers.route.probabilities, { a: 1, b: 0 });
  assert.equal(decision.answers.risk.type, "score");
  assert.equal(decision.answers.risk.score, 1);
  assert.deepEqual(decision.answers.risk.probabilities, { 0: 0, 1: 1 });
  assert.equal(decision.answers.meta.type, "json");
  assert.deepEqual(await tools.get(${JSON.stringify(toolName)})({ role: "worker" }, { name: "Ada" }), {
    ok: true,
    message: "Hello, Ada!",
  });
});
`;
    return { manifest, entrySource, testSource, readmeSource: commonReadme };
  }

  // Default "view" template (keeps backwards compatibility with `fk ext init`).
  const manifest: PitchforkExtensionManifest = {
    id,
    name: displayName,
    version: "0.1.0",
    description,
    entry: "index.mjs",
    capabilities: ["ui:slots"],
    contributes: {
      views: [
        {
          id: "main",
          title: displayName,
          description: `Status view for ${id}`,
          kind: "kv",
        },
      ],
      commands: [
        {
          name: id,
          description: `Run ${id} command`,
        },
      ],
    },
  };
  const entrySource = `/** @type {import("@pitchfork/sdk").ExtensionDefinition} */
export default {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(displayName)},
  version: "0.1.0",
  description: ${JSON.stringify(description)},

  setup(api) {
    api.registerView(
      {
        id: "main",
        title: ${JSON.stringify(displayName)},
        description: ${JSON.stringify(`Status view for ${id}`)},
        kind: "kv",
      },
      () => ({
        kind: "kv",
        title: ${JSON.stringify(displayName)},
        entries: [{ key: "Extension", value: ${JSON.stringify(id)} }],
      }),
    );

    api.registerCommand(
      { name: ${JSON.stringify(id)}, description: ${JSON.stringify(`Run ${id} command`)} },
      (args) => ({
        ok: true,
        output: args.length > 0 ? \`${id}: \${args.join(" ")}\` : "${id} ready",
      }),
    );
  },
};
`;
  const testSource = `import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ext from "../index.mjs";

test("registers view and command for ${id}", async () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../pitchfork.json", import.meta.url), "utf8"));
  assert.equal(manifest.id, ${JSON.stringify(id)});
  assert.deepEqual(manifest.capabilities, ["ui:slots"]);

  const views = new Map();
  const commands = new Map();
  await ext.setup({
    extensionId: ext.id,
    dataDir: "/tmp/${id}",
    registerView(def, render) {
      views.set(def.id, render);
    },
    registerCommand(def, handler) {
      commands.set(def.name, handler);
    },
  });

  const payload = await views.get("main")();
  assert.equal(payload.kind, "kv");
  const result = await commands.get(${JSON.stringify(id)})(["ping"]);
  assert.deepEqual(result, { ok: true, output: "${id}: ping" });
});
`;
  return { manifest, entrySource, testSource, readmeSource: commonReadme };
}

export function initExtensionScaffold(options: {
  readonly id: string;
  readonly targetDir?: string;
  readonly template?: ExtensionScaffoldTemplate;
  readonly force?: boolean;
}): {
  readonly id: string;
  readonly dir: string;
  readonly template: ExtensionScaffoldTemplate;
  readonly files: readonly string[];
} {
  if (RESERVED_EXTENSION_IDS.has(options.id)) {
    throw new ManifestError(
      `Invalid extension id '${options.id}' (reserved JavaScript or OS device name)`,
    );
  }
  if (!isValidExtensionId(options.id)) {
    throw new ManifestError(
      `Invalid extension id '${options.id}' (must be lowercase alphanumeric/kebab, 1-48 chars, no spaces or path separators)`,
    );
  }
  const template: ExtensionScaffoldTemplate = options.template ?? "view";
  if (!VALID_SCAFFOLD_TEMPLATES.includes(template)) {
    throw new ManifestError(
      `Invalid template '${String(options.template)}' (expected one of: ${VALID_SCAFFOLD_TEMPLATES.join(", ")})`,
    );
  }
  const id = options.id;
  const dir = path.resolve(options.targetDir ?? id);
  assertNoSymlinkFileOrDir(dir, "directory");
  if (isPresentOrSymlink(dir)) {
    if (fs.readdirSync(dir).length > 0 && !options.force) {
      throw new ManifestError(
        `Target directory is not empty: '${dir}' (pass --force to overwrite)`,
      );
    }
  }
  const testDir = path.join(dir, "test");
  const manifestPath = path.join(dir, "pitchfork.json");
  const entryPath = path.join(dir, "index.mjs");
  const pkgPath = path.join(dir, "package.json");
  const readmePath = path.join(dir, "README.md");
  const testPath = path.join(testDir, "extension.test.mjs");

  // Validate every destination path before creating directories or writing files (even with --force).
  assertNoSymlinkFileOrDir(testDir, "directory");
  for (const dest of [manifestPath, entryPath, pkgPath, readmePath, testPath]) {
    assertNoSymlinkFileOrDir(dest, "file");
  }

  fs.mkdirSync(testDir, { recursive: true });
  const realDir = fs.realpathSync(dir);
  const realTestDir = fs.realpathSync(testDir);
  if (!isInsideRealDir(realDir, realTestDir) || path.relative(realDir, realTestDir) !== "test") {
    throw new ManifestError(`Refusing to write outside scaffold target directory: '${testDir}'`);
  }

  const displayName = id.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const { manifest, entrySource, testSource, readmeSource } = buildScaffoldFiles(
    id,
    displayName,
    template,
  );

  const pkgSource = `${JSON.stringify(
    {
      name: `pitchfork-ext-${id}`,
      version: "0.1.0",
      private: true,
      type: "module",
      main: "./index.mjs",
      scripts: {
        test: "node --test",
      },
    },
    null,
    2,
  )}\n`;

  writeFileNoFollow(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileNoFollow(entryPath, entrySource);
  writeFileNoFollow(pkgPath, pkgSource);
  writeFileNoFollow(readmePath, readmeSource);
  writeFileNoFollow(testPath, testSource);
  return { id, dir, template, files: [manifestPath, entryPath, pkgPath, readmePath, testPath] };
}
