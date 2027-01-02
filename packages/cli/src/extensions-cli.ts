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
      if (approved && reg) {
        if (reg.version !== manifest.version) {
          digestMismatch = true;
          error = `approval invalidated: approved version ${reg.version} != manifest version ${manifest.version}`;
        } else {
          const actualDigest = computeExtensionDigest(full, manifest);
          if (!reg.approvedHash || reg.approvedHash !== actualDigest) {
            digestMismatch = true;
            error = "approval invalidated: extension content hash mismatch (re-approve required)";
          }
        }
        if (digestMismatch) {
          approved = false;
        }
      }
      if (!registryOk) {
        status = "error";
        error = registryError;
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

export async function confirmCapabilitiesIfInteractive(
  id: string,
  capabilities: readonly string[],
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const capsLabel = capabilities.length > 0 ? capabilities.join(", ") : "(none)";
    const answer = await rl.question(
      `Approve extension '${id}' with capabilities [${capsLabel}]? [y/N] `,
    );
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

export function installLocalExtension(options: {
  readonly dataDir: string;
  readonly sourceDir: string;
  readonly approve: boolean;
  readonly writeRegistry?: (dataDir: string, entries: readonly ExtensionRegistryEntry[]) => void;
}): {
  readonly id: string;
  readonly manifest: PitchforkExtensionManifest;
  readonly installedDir: string;
  readonly entry: ExtensionRegistryEntry;
} {
  const resolvedSource = path.resolve(options.sourceDir);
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

  const realExtRoot = resolveExtensionsRootStrict(options.dataDir, { create: true });
  // Validate registry.json strictly BEFORE mutating anything on disk.
  const existingRegistry = readRegistry(options.dataDir);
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
  let movedOldToBackup = false;
  let movedNewToTarget = false;

  try {
    copyDirectorySafely(realSourceDir, stagingDir, realSourceDir);
    // Re-validate manifest & every referenced path inside staging directory.
    loadManifestFromInstalledDir(stagingDir, manifest.id);

    if (isPresentOrSymlink(targetDir)) {
      fs.renameSync(targetDir, backupDir);
      movedOldToBackup = true;
    }
    fs.renameSync(stagingDir, targetDir);
    movedNewToTarget = true;

    const requestedCaps = [...(manifest.capabilities ?? [])];
    const approvedHash = options.approve ? computeExtensionDigest(targetDir, manifest) : undefined;
    const entry: ExtensionRegistryEntry = {
      id: manifest.id,
      version: manifest.version,
      enabled: true,
      approved: options.approve,
      approvedCapabilities: options.approve ? requestedCaps : [],
      ...(approvedHash !== undefined ? { approvedHash } : {}),
      source: "local",
    };
    const nextRegistry = [...existingRegistry.filter((e) => e.id !== manifest.id), entry];
    const persist = options.writeRegistry ?? writeExtensionRegistry;
    persist(options.dataDir, nextRegistry);

    if (movedOldToBackup) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      movedOldToBackup = false;
    }
    return { id: manifest.id, manifest, installedDir: targetDir, entry };
  } catch (err) {
    if (movedNewToTarget && isPresentOrSymlink(targetDir)) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch {
        // ignore rollback cleanup errors
      }
    }
    if (isPresentOrSymlink(stagingDir)) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
    if (movedOldToBackup && !isPresentOrSymlink(targetDir) && isPresentOrSymlink(backupDir)) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {
        // ignore rollback errors
      }
    }
    throw err;
  }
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

export function initExtensionScaffold(options: {
  readonly id: string;
  readonly targetDir?: string;
}): { readonly id: string; readonly dir: string; readonly files: readonly string[] } {
  const id = options.id.trim().toLowerCase();
  if (!isValidExtensionId(id)) {
    throw new ManifestError(
      `Invalid extension id '${options.id}' (must be lowercase alphanumeric/kebab, 1-48 chars)`,
    );
  }
  const dir = path.resolve(options.targetDir ?? id);
  const manifestPath = path.join(dir, "pitchfork.json");
  const entryPath = path.join(dir, "index.mjs");
  const pkgPath = path.join(dir, "package.json");
  if (fs.existsSync(manifestPath) || fs.existsSync(entryPath)) {
    throw new ManifestError(`Extension files already exist in '${dir}'`);
  }
  fs.mkdirSync(dir, { recursive: true });

  const displayName = id.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const manifest: PitchforkExtensionManifest = {
    id,
    name: displayName,
    version: "0.1.0",
    description: `Custom Pitchfork extension (${id}).`,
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
  description: ${JSON.stringify(manifest.description)},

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

  const pkgSource = `${JSON.stringify(
    {
      name: `pitchfork-ext-${id}`,
      version: "0.1.0",
      private: true,
      type: "module",
      main: "./index.mjs",
    },
    null,
    2,
  )}\n`;

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(entryPath, entrySource, "utf8");
  fs.writeFileSync(pkgPath, pkgSource, "utf8");
  return { id, dir, files: [manifestPath, entryPath, pkgPath] };
}
