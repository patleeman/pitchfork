import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { ExtensionWebPanelDescriptor } from "@pitchfork/core";
import { ICON_ASSET_CSP, PANEL_HTTP_CSP } from "@pitchfork/core";
import type { ExtensionHost, ExtensionRegisterOptions, PitchforkRuntime } from "@pitchfork/runtime";
import {
  isValidExtensionId,
  KNOWN_CAPABILITIES,
  ManifestError,
  type PreparedManifestExtension,
  prepareManifestExtensionDir,
  readRegistry,
  resolveWithinExtensionDir,
  validateRelativeExtensionPath,
} from "@pitchfork/runtime";
import {
  approveInstalledExtension,
  discoverInstalledExtensions,
  loadManifestFromInstalledDir,
  resolveExtensionsRootStrict,
  setInstalledExtensionEnabled,
  uninstallExtension,
} from "../extensions-cli.js";
import type { SettingsStore } from "../settings.js";
import { HttpApiError, readJsonBody, sendJson } from "./context.js";

export const PANEL_CSP = PANEL_HTTP_CSP;

export const ICON_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": ICON_ASSET_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function registerOptionsFromPrepared(
  prepared: PreparedManifestExtension,
): ExtensionRegisterOptions {
  return {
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
  };
}

const PANEL_MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

export const PANEL_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": PANEL_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const PANEL_PATH_RE = /^\/api\/v1\/extensions\/[^/]+\/panels\/[^/]+(?:\/.*)?$/;

export function isExtensionPanelPath(pathname: string, rawUrl?: string): boolean {
  if (PANEL_PATH_RE.test(pathname)) return true;
  if (!rawUrl) return false;
  const qIdx = rawUrl.indexOf("?");
  const hashIdx = rawUrl.indexOf("#");
  const endIdx =
    qIdx >= 0 && hashIdx >= 0
      ? Math.min(qIdx, hashIdx)
      : qIdx >= 0
        ? qIdx
        : hashIdx >= 0
          ? hashIdx
          : rawUrl.length;
  return PANEL_PATH_RE.test(rawUrl.slice(0, endIdx));
}

const lifecycleQueues = new WeakMap<ExtensionHost, Promise<void>>();

/** Serializes mutating extension lifecycle operations (`enable`/`disable`/`approve`/`reload`) per host. */
export async function runSerializedExtensionMutation<T>(
  host: ExtensionHost,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = lifecycleQueues.get(host) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  lifecycleQueues.set(host, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (lifecycleQueues.get(host) === tail) {
      lifecycleQueues.delete(host);
    }
  }
}

export interface ExtensionRoutesContext {
  readonly dataDir: string;
  readonly extensions: ExtensionHost;
  readonly runtime: PitchforkRuntime;
  readonly settings: SettingsStore;
  readonly externalLoadErrors: Map<string, string>;
  readonly loadedUserExtensionIds: Set<string>;
}

function sendPanelError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message }, PANEL_SECURITY_HEADERS);
}

function isInsideRealDir(realBase: string, realTarget: string): boolean {
  const rel = path.relative(realBase, realTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasUnsafeRawSubPath(rawSubPath: string): boolean {
  const lower = rawSubPath.toLowerCase();
  if (
    rawSubPath.includes("..") ||
    lower.includes("%2e") ||
    lower.includes("%2f") ||
    lower.includes("%5c") ||
    rawSubPath.includes("\\") ||
    lower.includes("%00") ||
    rawSubPath.includes("\0")
  ) {
    return true;
  }
  return false;
}

function extractRawPanelSubPath(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const qIdx = rawUrl.indexOf("?");
  const hashIdx = rawUrl.indexOf("#");
  const endIdx =
    qIdx >= 0 && hashIdx >= 0
      ? Math.min(qIdx, hashIdx)
      : qIdx >= 0
        ? qIdx
        : hashIdx >= 0
          ? hashIdx
          : rawUrl.length;
  const rawPath = rawUrl.slice(0, endIdx);
  const match = /^\/api\/v1\/extensions\/[^/]+\/panels\/[^/]+(?:\/(.*))?$/.exec(rawPath);
  return match ? (match[1] ?? "") : undefined;
}

function mimeForAsset(filePath: string): {
  readonly contentType: string;
  readonly attachment: boolean;
} {
  const ext = path.extname(filePath).toLowerCase();
  const mapped = PANEL_MIME_TYPES[ext];
  if (mapped) return { contentType: mapped, attachment: false };
  return { contentType: "application/octet-stream", attachment: true };
}

function refreshSettingsSchema(settings: SettingsStore): void {
  try {
    settings.writeJsonSchema();
  } catch {
    // non-fatal
  }
}

export function buildExtensionsSnapshot(ctx: ExtensionRoutesContext): {
  readonly extensions: readonly Record<string, unknown>[];
  readonly registryOk: boolean;
  readonly registryError?: string;
} {
  const discovery = discoverInstalledExtensions(ctx.dataDir);
  const discoveredById = new Map(discovery.discovered.map((d) => [d.id, d]));
  const contribById = new Map(ctx.extensions.listContributions().map((c) => [c.extensionId, c]));
  const loadedManifests = ctx.extensions.listManifests();
  const seen = new Set<string>();
  const out: Record<string, unknown>[] = [];

  for (const m of loadedManifests) {
    seen.add(m.id);
    const loadedSource = ctx.extensions.getSource(m.id);
    const disc = loadedSource === "builtin" ? undefined : discoveredById.get(m.id);
    const contrib = contribById.get(m.id);
    const source = loadedSource ?? (disc ? "user" : "builtin");
    const panels: readonly ExtensionWebPanelDescriptor[] = contrib?.panels ?? [];
    const decisionProviders = (contrib?.decisionProviders ?? []).map((dp) => ({
      id: dp.id,
      displayName: dp.displayName,
      description: dp.description,
    }));
    const routes = contrib?.routes ?? [];
    const icons = ctx.extensions.listIcons(m.id);
    const themes = ctx.extensions.listThemes(m.id);
    const aiServices = ctx.extensions.listAiServices(m.id);
    const hookHealth = ctx.extensions.getHookHealth(m.id)[0];
    const configSchema = ctx.extensions.getConfigSchema(m.id) ?? disc?.configSchema;
    const extStatus =
      typeof ctx.extensions.getExtensionStatus === "function"
        ? ctx.extensions.getExtensionStatus(m.id)
        : { needsConfiguration: false };
    const rpcMethods =
      typeof ctx.extensions.listRpcMethods === "function"
        ? ctx.extensions.listRpcMethods(m.id)
        : [];
    const schedules =
      typeof ctx.extensions.listSchedules === "function" ? ctx.extensions.listSchedules(m.id) : [];
    const loadError =
      disc?.status === "error" && disc.error
        ? disc.error
        : (ctx.externalLoadErrors.get(m.id) ?? disc?.error);
    const status =
      disc?.status === "error" || hookHealth?.tripped
        ? "error"
        : disc && disc.escalatedCapabilities.length > 0
          ? "escalation"
          : disc && !disc.approved
            ? "unapproved"
            : "loaded";
    out.push({
      id: m.id,
      name: m.name,
      version: m.version,
      description: m.description,
      views: m.views,
      commands: m.commands,
      tools: m.tools,
      panels,
      decisionProviders,
      routes,
      ...(icons.length > 0 ? { icons } : {}),
      ...(themes.length > 0 ? { themes } : {}),
      ...(aiServices.length > 0 ? { aiServices } : {}),
      ...(rpcMethods.length > 0 ? { rpcMethods } : {}),
      ...(schedules.length > 0 ? { schedules } : {}),
      ...(extStatus.needsConfiguration
        ? { needsConfiguration: true, configurationMessage: extStatus.message }
        : {}),
      ...(hookHealth ? { hookHealth } : {}),
      ...(configSchema ? { configSchema } : {}),
      ...(disc?.approvedHash ? { approvedHash: disc.approvedHash } : {}),
      ...(disc?.manifestHash ? { manifestHash: disc.manifestHash } : {}),
      source,
      loaded: true,
      enabled: disc ? disc.enabled : true,
      approved: disc ? disc.approved : true,
      capabilities: disc?.capabilities ?? [],
      approvedCapabilities: disc?.approvedCapabilities ?? [],
      escalatedCapabilities: disc?.escalatedCapabilities ?? [],
      status,
      ...(loadError !== undefined ? { loadError } : {}),
    });
  }

  for (const disc of discovery.discovered) {
    if (seen.has(disc.id)) continue;
    const loadError =
      disc.status === "error" && disc.error
        ? disc.error
        : (ctx.externalLoadErrors.get(disc.id) ?? disc.error);
    out.push({
      id: disc.id,
      name: disc.name,
      version: disc.version,
      description: disc.description,
      views: [],
      commands: [],
      tools: [],
      panels: [],
      decisionProviders: [],
      routes: [],
      ...(disc.configSchema ? { configSchema: disc.configSchema } : {}),
      ...(disc.approvedHash ? { approvedHash: disc.approvedHash } : {}),
      ...(disc.manifestHash ? { manifestHash: disc.manifestHash } : {}),
      source: "user",
      loaded: false,
      enabled: disc.enabled,
      approved: disc.approved,
      capabilities: disc.capabilities,
      approvedCapabilities: disc.approvedCapabilities,
      escalatedCapabilities: disc.escalatedCapabilities,
      status: disc.status === "ready" ? (loadError ? "error" : "unapproved") : disc.status,
      ...(loadError !== undefined ? { loadError } : {}),
    });
  }

  return {
    extensions: out,
    registryOk: discovery.registryOk,
    ...(discovery.registryError !== undefined ? { registryError: discovery.registryError } : {}),
  };
}

function resolveExtensionDirStrict(dataDir: string, extId: string): string {
  const extensionsDir = path.join(path.resolve(dataDir), "extensions");
  try {
    fs.lstatSync(extensionsDir);
  } catch {
    throw new HttpApiError(404, `Extension directory not found for '${extId}'`);
  }
  let realRoot: string;
  try {
    realRoot = resolveExtensionsRootStrict(dataDir);
  } catch (err) {
    throw new HttpApiError(403, err instanceof Error ? err.message : String(err));
  }
  const candidate = path.join(realRoot, extId);
  if (!fs.existsSync(candidate)) {
    throw new HttpApiError(404, `Extension directory not found for '${extId}'`);
  }
  const lstat = fs.lstatSync(candidate);
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new HttpApiError(403, `Extension directory '${extId}' must be a regular directory`);
  }
  const realExtDir = fs.realpathSync(candidate);
  if (!isInsideRealDir(realRoot, realExtDir) || path.relative(realRoot, realExtDir) !== extId) {
    throw new HttpApiError(403, `Extension directory '${extId}' escapes extensions root`);
  }
  return realExtDir;
}

function servePanelAsset(
  ctx: ExtensionRoutesContext,
  extId: string,
  panelId: string,
  rawSubPath: string | undefined,
  res: ServerResponse,
): void {
  if (!isValidExtensionId(extId)) {
    sendPanelError(res, 400, `Invalid extension id '${extId}'`);
    return;
  }
  if (rawSubPath !== undefined && hasUnsafeRawSubPath(rawSubPath)) {
    sendPanelError(res, 403, "Path traversal or unsafe encoding rejected");
    return;
  }

  const contrib = ctx.extensions.listContributions(extId)[0];
  if (!contrib) {
    sendPanelError(res, 404, `Extension not loaded: ${extId}`);
    return;
  }
  const panel = contrib.panels.find((p) => p.id === panelId);
  if (!panel) {
    sendPanelError(res, 404, `Panel '${panelId}' not found in extension '${extId}'`);
    return;
  }

  let realExtDir: string;
  try {
    realExtDir = resolveExtensionDirStrict(ctx.dataDir, extId);
  } catch (err) {
    if (err instanceof HttpApiError) {
      sendPanelError(res, err.status, err.message);
      return;
    }
    sendPanelError(res, 403, err instanceof Error ? err.message : String(err));
    return;
  }

  let relTarget: string;
  if (!rawSubPath || rawSubPath === "") {
    relTarget = panel.asset;
  } else {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSubPath);
    } catch {
      sendPanelError(res, 400, "Malformed panel asset path encoding");
      return;
    }
    if (hasUnsafeRawSubPath(decoded)) {
      sendPanelError(res, 403, "Path traversal or unsafe character rejected");
      return;
    }
    const panelDir = path.posix.dirname(panel.asset);
    relTarget = panelDir === "." ? decoded : path.posix.join(panelDir, decoded);
  }

  try {
    validateRelativeExtensionPath(relTarget);
    const resolved = resolveWithinExtensionDir(realExtDir, relTarget);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      sendPanelError(res, 403, "Panel asset must be a regular file");
      return;
    }
    const data = fs.readFileSync(resolved);
    const mime = mimeForAsset(resolved);
    const headers: Record<string, string | number> = {
      ...PANEL_SECURITY_HEADERS,
      "Content-Type": mime.contentType,
      "Content-Length": data.byteLength,
      ...(mime.attachment ? { "Content-Disposition": "attachment" } : {}),
    };
    res.writeHead(200, headers);
    res.end(data);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof ManifestError) {
      if (/does not exist|dangling/i.test(msg)) {
        sendPanelError(res, 404, msg);
        return;
      }
      if (/escape|symlink|absolute|backslash|control|nul/i.test(msg)) {
        sendPanelError(res, 403, msg);
        return;
      }
    }
    sendPanelError(res, 400, msg);
  }
}

/**
 * Handles `/api/v1/extensions*` management and Tier-B Web Panel asset routes.
 * Returns `true` when the request was handled.
 */
export async function handleExtensionManagementRoutes(
  ctx: ExtensionRoutesContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === "GET" && pathname === "/api/v1/extensions") {
    sendJson(res, 200, buildExtensionsSnapshot(ctx));
    return true;
  }

  if (method === "POST" && pathname === "/api/v1/extensions/reload") {
    const outcome = await runSerializedExtensionMutation(ctx.extensions, async () => {
      const extensionsDir = path.join(path.resolve(ctx.dataDir), "extensions");
      let rootExists = false;
      try {
        fs.lstatSync(extensionsDir);
        resolveExtensionsRootStrict(ctx.dataDir);
        rootExists = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.externalLoadErrors.set("extensions", msg);
          throw new HttpApiError(403, msg);
        }
      }

      // Phase 1: Validate registry, manifests, approval hashes, and import EVERY candidate
      // BEFORE unloading any currently running user extension.
      let registry: ReturnType<typeof readRegistry>;
      try {
        registry = readRegistry(ctx.dataDir);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.externalLoadErrors.set("registry.json", msg);
        ctx.runtime.emitExtensionUpdated("*");
        return {
          status: 409,
          body: {
            ok: false,
            loaded: [],
            unloaded: [],
            skipped: [],
            errors: [{ entry: "registry.json", error: msg }],
          },
        };
      }

      const candidateDirs: string[] = [];
      if (rootExists) {
        for (const e of fs
          .readdirSync(extensionsDir, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name))) {
          if (e.name.startsWith(".") || e.name.startsWith("_") || e.name === "registry.json") {
            continue;
          }
          const full = path.join(extensionsDir, e.name);
          if (e.isDirectory() && fs.existsSync(path.join(full, "pitchfork.json"))) {
            candidateDirs.push(full);
          }
        }
      }

      const prepared: PreparedManifestExtension[] = [];
      const skipped: { id: string; reason: string }[] = [];
      const errors: { entry: string; error: string }[] = [];
      const seenCommands = new Map<string, string>();
      const seenViews = new Map<string, string>();
      const seenPanels = new Map<string, string>();
      const seenDecisionProviders = new Map<string, string>();

      for (const contrib of ctx.extensions.listContributions()) {
        if (ctx.extensions.getSource(contrib.extensionId) === "user") continue;
        for (const c of contrib.commands) seenCommands.set(c.name, contrib.extensionId);
        for (const v of contrib.views) seenViews.set(v.id, contrib.extensionId);
        for (const p of contrib.panels) seenPanels.set(p.id, contrib.extensionId);
        for (const dp of contrib.decisionProviders) {
          seenDecisionProviders.set(dp.id, contrib.extensionId);
        }
      }

      const preparedIds = new Set<string>();
      for (const dir of candidateDirs) {
        const label = path.basename(dir);
        try {
          const outcomePrep = await prepareManifestExtensionDir(ctx.extensions, dir, registry, {
            replacingId: label,
          });
          if (outcomePrep.status === "skipped") {
            skipped.push({ id: outcomePrep.id, reason: outcomePrep.reason });
            continue;
          }
          if (
            ctx.extensions.getSource(outcomePrep.id) === "builtin" ||
            preparedIds.has(outcomePrep.id)
          ) {
            throw new Error(`Extension already loaded: ${outcomePrep.id}`);
          }
          for (const c of outcomePrep.manifest.contributes?.commands ?? []) {
            const owner = seenCommands.get(c.name);
            if (owner) {
              throw new ManifestError(`command '${c.name}' conflicts with extension '${owner}'`);
            }
          }
          for (const v of outcomePrep.manifest.contributes?.views ?? []) {
            const owner = seenViews.get(v.id);
            if (owner) {
              throw new ManifestError(`view '${v.id}' conflicts with extension '${owner}'`);
            }
          }
          for (const p of outcomePrep.manifest.contributes?.panels ?? []) {
            const owner = seenPanels.get(p.id);
            if (owner) {
              throw new ManifestError(`panel '${p.id}' conflicts with extension '${owner}'`);
            }
          }
          for (const dpId of outcomePrep.manifest.contributes?.decisionProviders ?? []) {
            const owner = seenDecisionProviders.get(dpId);
            if (owner) {
              throw new ManifestError(
                `decisionProvider '${dpId}' conflicts with extension '${owner}'`,
              );
            }
          }
          for (const c of outcomePrep.manifest.contributes?.commands ?? []) {
            seenCommands.set(c.name, outcomePrep.id);
          }
          for (const v of outcomePrep.manifest.contributes?.views ?? []) {
            seenViews.set(v.id, outcomePrep.id);
          }
          for (const p of outcomePrep.manifest.contributes?.panels ?? []) {
            seenPanels.set(p.id, outcomePrep.id);
          }
          for (const dpId of outcomePrep.manifest.contributes?.decisionProviders ?? []) {
            seenDecisionProviders.set(dpId, outcomePrep.id);
          }
          preparedIds.add(outcomePrep.id);
          prepared.push(outcomePrep);
        } catch (err) {
          errors.push({ entry: label, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (errors.length > 0) {
        // Preserve all currently running user extensions when any candidate fails validation.
        for (const err of errors) {
          ctx.externalLoadErrors.set(err.entry, err.error);
        }
        ctx.runtime.emitExtensionUpdated("*");
        return {
          status: 409,
          body: {
            ok: false,
            loaded: [],
            unloaded: [],
            skipped,
            errors,
          },
        };
      }

      // Phase 2: All candidates validated & imported cleanly; snapshot prior user extensions
      // before unloading so any Phase 2 setup/register failure rolls back cleanly.
      const previousDefs = new Map<
        string,
        NonNullable<ReturnType<ExtensionHost["getLoadedDefinition"]>>
      >();
      const unloaded: string[] = [];
      for (const id of Array.from(ctx.loadedUserExtensionIds).reverse()) {
        const snap = ctx.extensions.getLoadedDefinition(id);
        if (snap) previousDefs.set(id, snap);
        if (await ctx.extensions.unload(id)) {
          unloaded.push(id);
        }
      }
      ctx.loadedUserExtensionIds.clear();
      ctx.externalLoadErrors.clear();

      const loaded: string[] = [];
      for (const p of prepared) {
        try {
          await ctx.extensions.register(p.extension, registerOptionsFromPrepared(p));
          loaded.push(p.id);
          ctx.loadedUserExtensionIds.add(p.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push({ entry: p.id, error: msg });
          ctx.externalLoadErrors.set(p.id, msg);
          // Restore previously loaded version if one existed so failed reload never drops it.
          const prev = previousDefs.get(p.id);
          if (prev) {
            try {
              await ctx.extensions.register(prev.extension, prev.options);
              ctx.loadedUserExtensionIds.add(p.id);
              const uIdx = unloaded.indexOf(p.id);
              if (uIdx >= 0) unloaded.splice(uIdx, 1);
            } catch (rollbackErr) {
              const rollbackMsg =
                rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
              errors.push({ entry: p.id, error: `rollback failed: ${rollbackMsg}` });
              ctx.externalLoadErrors.set(p.id, `${msg}; rollback failed: ${rollbackMsg}`);
            }
          }
        }
      }
      ctx.runtime.emitExtensionUpdated("*");
      refreshSettingsSchema(ctx.settings);
      return {
        status: 200,
        body: {
          ok: errors.length === 0,
          loaded,
          unloaded,
          skipped,
          errors,
        },
      };
    });
    sendJson(res, outcome.status, outcome.body);
    return true;
  }

  // Serve pre-validated extension SVG icons with strict CSP and zero directory traversal.
  const iconMatch = /^\/api\/v1\/extensions\/([^/]+)\/icons\/([^/]+)\.svg$/.exec(pathname);
  if (iconMatch) {
    if (method !== "GET") {
      sendJson(
        res,
        405,
        { error: "Method not allowed" },
        { ...ICON_SECURITY_HEADERS, Allow: "GET" },
      );
      return true;
    }
    let extId: string;
    let iconName: string;
    try {
      extId = decodeURIComponent(iconMatch[1]!);
      iconName = decodeURIComponent(iconMatch[2]!);
    } catch {
      sendJson(res, 400, { error: "Malformed URL encoding" }, ICON_SECURITY_HEADERS);
      return true;
    }
    if (!isValidExtensionId(extId)) {
      sendJson(res, 400, { error: `Invalid extension id '${extId}'` }, ICON_SECURITY_HEADERS);
      return true;
    }
    const iconBytes = ctx.extensions.getIconAssetBytes(extId, iconName);
    if (!iconBytes) {
      sendJson(res, 404, { error: `Icon '${iconName}' not found` }, ICON_SECURITY_HEADERS);
      return true;
    }
    res.writeHead(200, {
      ...ICON_SECURITY_HEADERS,
      "Content-Type": "image/svg+xml",
      "Content-Length": iconBytes.byteLength,
    });
    res.end(iconBytes);
    return true;
  }

  // Raw traversal guard: reject unsafe encodings even before regex decoding.
  if (PANEL_PATH_RE.test(pathname)) {
    if (method !== "GET") {
      sendJson(
        res,
        405,
        { error: "Method not allowed" },
        { ...PANEL_SECURITY_HEADERS, Allow: "GET" },
      );
      return true;
    }
    const match = /^\/api\/v1\/extensions\/([^/]+)\/panels\/([^/]+)(?:\/(.*))?$/.exec(pathname)!;
    let extId: string;
    let panelId: string;
    try {
      extId = decodeURIComponent(match[1]!);
      panelId = decodeURIComponent(match[2]!);
    } catch {
      sendPanelError(res, 400, "Malformed URL encoding");
      return true;
    }
    const rawSubPath = extractRawPanelSubPath(req.url);
    servePanelAsset(ctx, extId, panelId, rawSubPath, res);
    return true;
  }

  const enableMatch = /^\/api\/v1\/extensions\/([^/]+)\/enable$/.exec(pathname);
  if (method === "POST" && enableMatch) {
    let extId: string;
    try {
      extId = decodeURIComponent(enableMatch[1]!);
    } catch {
      throw new HttpApiError(400, "Malformed extension id encoding");
    }
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
    }
    if (ctx.extensions.getSource(extId) === "builtin") {
      throw new HttpApiError(
        403,
        `Cannot mutate built-in extension '${extId}' via user extension routes; use settings.json instead`,
      );
    }
    const outcome = await runSerializedExtensionMutation(ctx.extensions, async () => {
      let extDir: string;
      try {
        extDir = resolveExtensionDirStrict(ctx.dataDir, extId);
        loadManifestFromInstalledDir(extDir, extId);
      } catch (err) {
        if (err instanceof HttpApiError) throw err;
        throw new HttpApiError(400, err instanceof Error ? err.message : String(err));
      }
      let entry: ReturnType<typeof setInstalledExtensionEnabled>;
      try {
        entry = setInstalledExtensionEnabled(ctx.dataDir, extId, true);
      } catch (err) {
        throw new HttpApiError(409, err instanceof Error ? err.message : String(err));
      }
      if (entry.approved !== true) {
        ctx.runtime.emitExtensionUpdated(extId);
        refreshSettingsSchema(ctx.settings);
        return {
          status: 409,
          body: {
            ok: false,
            id: extId,
            enabled: true,
            approved: false,
            loaded: false,
            reason: "unapproved",
          },
        };
      }
      const registry = readRegistry(ctx.dataDir);
      try {
        // Validate manifest, approval hash/version, and import candidate BEFORE unloading live extension.
        const prepared = await prepareManifestExtensionDir(ctx.extensions, extDir, registry, {
          replacingId: extId,
        });
        if (prepared.status === "skipped") {
          ctx.runtime.emitExtensionUpdated(extId);
          refreshSettingsSchema(ctx.settings);
          return {
            status: 200,
            body: {
              ok: true,
              id: extId,
              enabled: true,
              approved: true,
              loaded: false,
              reason: prepared.reason,
            },
          };
        }
        if (ctx.loadedUserExtensionIds.has(extId) || ctx.extensions.getSource(extId) === "user") {
          await ctx.extensions.unload(extId);
          ctx.loadedUserExtensionIds.delete(extId);
        }
        await ctx.extensions.register(prepared.extension, registerOptionsFromPrepared(prepared));
        ctx.loadedUserExtensionIds.add(extId);
        ctx.externalLoadErrors.delete(extId);
        ctx.runtime.emitExtensionUpdated(extId);
        refreshSettingsSchema(ctx.settings);
        return {
          status: 200,
          body: {
            ok: true,
            id: extId,
            enabled: true,
            approved: true,
            loaded: true,
          },
        };
      } catch (err) {
        const loadError = err instanceof Error ? err.message : String(err);
        ctx.externalLoadErrors.set(extId, loadError);
        ctx.runtime.emitExtensionUpdated(extId);
        refreshSettingsSchema(ctx.settings);
        return {
          status: 409,
          body: {
            ok: false,
            id: extId,
            enabled: true,
            approved: true,
            loaded: false,
            error: loadError,
          },
        };
      }
    });
    sendJson(res, outcome.status, outcome.body);
    return true;
  }

  const disableMatch = /^\/api\/v1\/extensions\/([^/]+)\/disable$/.exec(pathname);
  if (method === "POST" && disableMatch) {
    let extId: string;
    try {
      extId = decodeURIComponent(disableMatch[1]!);
    } catch {
      throw new HttpApiError(400, "Malformed extension id encoding");
    }
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
    }
    if (ctx.extensions.getSource(extId) === "builtin") {
      throw new HttpApiError(
        403,
        `Cannot mutate built-in extension '${extId}' via user extension routes; use settings.json instead`,
      );
    }
    const body = await runSerializedExtensionMutation(ctx.extensions, async () => {
      let entry: ReturnType<typeof setInstalledExtensionEnabled>;
      try {
        entry = setInstalledExtensionEnabled(ctx.dataDir, extId, false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/symlink|escapes/i.test(msg)) {
          throw new HttpApiError(403, msg);
        }
        throw new HttpApiError(/not installed/i.test(msg) ? 404 : 409, msg);
      }
      const unloaded =
        ctx.loadedUserExtensionIds.has(extId) || ctx.extensions.getSource(extId) === "user"
          ? await ctx.extensions.unload(extId)
          : false;
      ctx.loadedUserExtensionIds.delete(extId);
      ctx.externalLoadErrors.delete(extId);
      ctx.runtime.emitExtensionUpdated(extId);
      refreshSettingsSchema(ctx.settings);
      return {
        ok: true,
        id: extId,
        enabled: false,
        approved: entry.approved === true,
        unloaded,
      };
    });
    sendJson(res, 200, body);
    return true;
  }

  const approveMatch = /^\/api\/v1\/extensions\/([^/]+)\/approve$/.exec(pathname);
  if (method === "POST" && approveMatch) {
    let extId: string;
    try {
      extId = decodeURIComponent(approveMatch[1]!);
    } catch {
      throw new HttpApiError(400, "Malformed extension id encoding");
    }
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
    }
    if (ctx.extensions.getSource(extId) === "builtin") {
      throw new HttpApiError(
        403,
        `Cannot mutate built-in extension '${extId}' via user extension routes; use settings.json instead`,
      );
    }
    const body = await readJsonBody(req);
    let capabilitiesOverride: string[] | undefined;
    if (body["capabilities"] !== undefined) {
      if (
        !Array.isArray(body["capabilities"]) ||
        body["capabilities"].some((c) => typeof c !== "string" || !KNOWN_CAPABILITIES.has(c))
      ) {
        throw new HttpApiError(400, "capabilities must be an array of known capability names");
      }
      capabilitiesOverride = body["capabilities"] as string[];
    }
    const outcome = await runSerializedExtensionMutation(ctx.extensions, async () => {
      let extDir: string;
      try {
        extDir = resolveExtensionDirStrict(ctx.dataDir, extId);
      } catch (err) {
        if (err instanceof HttpApiError) throw err;
        throw new HttpApiError(400, err instanceof Error ? err.message : String(err));
      }
      let approved: ReturnType<typeof approveInstalledExtension>;
      try {
        approved = approveInstalledExtension(ctx.dataDir, extId, capabilitiesOverride);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpApiError(/not installed/i.test(msg) ? 404 : 400, msg);
      }
      let loaded = false;
      let loadError: string | undefined;
      if (approved.entry.enabled && approved.escalatedCapabilities.length === 0) {
        const registry = readRegistry(ctx.dataDir);
        try {
          // Validate candidate manifest, approval hash/version, and import BEFORE unloading live extension.
          const prepared = await prepareManifestExtensionDir(ctx.extensions, extDir, registry, {
            replacingId: extId,
          });
          if (prepared.status === "ready") {
            if (
              ctx.loadedUserExtensionIds.has(extId) ||
              ctx.extensions.getSource(extId) === "user"
            ) {
              await ctx.extensions.unload(extId);
              ctx.loadedUserExtensionIds.delete(extId);
            }
            await ctx.extensions.register(
              prepared.extension,
              registerOptionsFromPrepared(prepared),
            );
            loaded = true;
            ctx.loadedUserExtensionIds.add(extId);
            ctx.externalLoadErrors.delete(extId);
          }
        } catch (err) {
          loadError = err instanceof Error ? err.message : String(err);
          ctx.externalLoadErrors.set(extId, loadError);
        }
      }
      ctx.runtime.emitExtensionUpdated(extId);
      refreshSettingsSchema(ctx.settings);
      const hasEscalation = approved.escalatedCapabilities.length > 0;
      return {
        status: loadError || hasEscalation ? 409 : 200,
        body: {
          ok: !loadError && !hasEscalation,
          id: extId,
          enabled: approved.entry.enabled,
          approved: true,
          approvedCapabilities: approved.entry.approvedCapabilities ?? [],
          escalatedCapabilities: approved.escalatedCapabilities,
          loaded,
          ...(loadError !== undefined ? { error: loadError } : {}),
        },
      };
    });
    sendJson(res, outcome.status, outcome.body);
    return true;
  }

  const deleteMatch = /^\/api\/v1\/extensions\/([^/]+)$/.exec(pathname);
  if (method === "DELETE" && deleteMatch) {
    let extId: string;
    try {
      extId = decodeURIComponent(deleteMatch[1]!);
    } catch {
      throw new HttpApiError(400, "Malformed extension id encoding");
    }
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
    }
    const body = await runSerializedExtensionMutation(ctx.extensions, async () => {
      if (ctx.extensions.getSource(extId) === "builtin") {
        throw new HttpApiError(
          403,
          `Cannot remove built-in extension '${extId}' via user extension routes`,
        );
      }
      // Validate extensions root, registry integrity, target presence, and containment
      // BEFORE unloading any live user extension so failed deletes never drop live state.
      const extensionsDir = path.join(path.resolve(ctx.dataDir), "extensions");
      let rootExists = false;
      try {
        fs.lstatSync(extensionsDir);
        rootExists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw new HttpApiError(403, err instanceof Error ? err.message : String(err));
        }
      }
      if (!rootExists) {
        throw new HttpApiError(404, `Extension '${extId}' is not installed`);
      }
      let realRoot: string;
      let existing: ReturnType<typeof readRegistry>;
      try {
        realRoot = resolveExtensionsRootStrict(ctx.dataDir);
        existing = readRegistry(ctx.dataDir);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpApiError(/symlink|escapes|outside/i.test(msg) ? 403 : 409, msg);
      }
      const hadRegistry = existing.some((e) => e.id === extId);
      const target = path.join(realRoot, extId);
      let hasTarget = false;
      try {
        const lstat = fs.lstatSync(target);
        hasTarget = true;
        if (!lstat.isSymbolicLink()) {
          const realTarget = fs.realpathSync(target);
          if (
            !isInsideRealDir(realRoot, realTarget) ||
            path.relative(realRoot, realTarget) !== extId
          ) {
            throw new HttpApiError(
              403,
              `Refusing to uninstall path outside extensions root: '${extId}'`,
            );
          }
        }
      } catch (err) {
        if (err instanceof HttpApiError) throw err;
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw new HttpApiError(403, err instanceof Error ? err.message : String(err));
        }
      }
      if (!hasTarget && !hadRegistry) {
        throw new HttpApiError(404, `Extension '${extId}' is not installed`);
      }

      const unloaded =
        ctx.loadedUserExtensionIds.has(extId) || ctx.extensions.getSource(extId) === "user"
          ? await ctx.extensions.unload(extId)
          : false;
      let removed: ReturnType<typeof uninstallExtension>;
      try {
        removed = uninstallExtension(ctx.dataDir, extId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/symlink|escapes|outside/i.test(msg)) {
          throw new HttpApiError(403, msg);
        }
        throw new HttpApiError(/not installed/i.test(msg) ? 404 : 400, msg);
      }
      ctx.loadedUserExtensionIds.delete(extId);
      ctx.externalLoadErrors.delete(extId);
      ctx.runtime.emitExtensionUpdated(extId);
      refreshSettingsSchema(ctx.settings);
      return {
        ok: true,
        id: extId,
        unloaded,
        removedDir: removed.removedDir,
        removedRegistry: removed.removedRegistry,
      };
    });
    sendJson(res, 200, body);
    return true;
  }

  return false;
}
