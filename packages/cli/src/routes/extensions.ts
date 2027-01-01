import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { ExtensionWebPanelDescriptor } from "@pitchfork/core";
import type { ExtensionHost, PitchforkRuntime } from "@pitchfork/runtime";
import {
  isValidExtensionId,
  KNOWN_CAPABILITIES,
  loadExternalExtensions,
  loadManifestExtensionDir,
  ManifestError,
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
} from "../extensions-cli.js";
import type { SettingsStore } from "../settings.js";
import { HttpApiError, readJsonBody, sendJson } from "./context.js";

export const PANEL_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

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
    const disc = discoveredById.get(m.id);
    const contrib = contribById.get(m.id);
    const source = disc ? "user" : "builtin";
    const panels: readonly ExtensionWebPanelDescriptor[] = contrib?.panels ?? [];
    const decisionProviders = (contrib?.decisionProviders ?? []).map((dp) => ({
      id: dp.id,
      displayName: dp.displayName,
      description: dp.description,
    }));
    const routes = contrib?.routes ?? [];
    const loadError = ctx.externalLoadErrors.get(m.id) ?? disc?.error;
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
      source,
      loaded: true,
      enabled: disc ? disc.enabled : true,
      approved: disc ? disc.approved : true,
      capabilities: disc?.capabilities ?? [],
      approvedCapabilities: disc?.approvedCapabilities ?? [],
      escalatedCapabilities: disc?.escalatedCapabilities ?? [],
      status: disc && disc.escalatedCapabilities.length > 0 ? "escalation" : "loaded",
      ...(loadError !== undefined ? { loadError } : {}),
    });
  }

  for (const disc of discovery.discovered) {
    if (seen.has(disc.id)) continue;
    const loadError = ctx.externalLoadErrors.get(disc.id) ?? disc.error;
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
    const result = await runSerializedExtensionMutation(ctx.extensions, async () => {
      const extensionsDir = path.join(path.resolve(ctx.dataDir), "extensions");
      try {
        fs.lstatSync(extensionsDir);
        resolveExtensionsRootStrict(ctx.dataDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.externalLoadErrors.set("extensions", msg);
          throw new HttpApiError(403, msg);
        }
      }
      const unloaded: string[] = [];
      for (const id of Array.from(ctx.loadedUserExtensionIds).reverse()) {
        if (await ctx.extensions.unload(id)) {
          unloaded.push(id);
        }
      }
      ctx.loadedUserExtensionIds.clear();
      ctx.externalLoadErrors.clear();
      const reloaded = await loadExternalExtensions(ctx.extensions, { dataDir: ctx.dataDir });
      for (const id of reloaded.loaded) {
        ctx.loadedUserExtensionIds.add(id);
      }
      for (const err of reloaded.errors) {
        ctx.externalLoadErrors.set(err.entry, err.error);
      }
      ctx.runtime.emitExtensionUpdated("*");
      refreshSettingsSchema(ctx.settings);
      return {
        loaded: reloaded.loaded,
        unloaded,
        skipped: reloaded.skipped,
        errors: reloaded.errors,
      };
    });
    sendJson(res, 200, result);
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
    const extId = decodeURIComponent(enableMatch[1]!);
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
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
      await ctx.extensions.unload(extId);
      ctx.loadedUserExtensionIds.delete(extId);
      try {
        const resLoad = await loadManifestExtensionDir(ctx.extensions, extDir, registry);
        const loaded = resLoad.status === "loaded";
        if (loaded) ctx.loadedUserExtensionIds.add(extId);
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
            loaded,
            ...(resLoad.reason !== undefined ? { reason: resLoad.reason } : {}),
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
    const extId = decodeURIComponent(disableMatch[1]!);
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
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
      const unloaded = await ctx.extensions.unload(extId);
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
    const extId = decodeURIComponent(approveMatch[1]!);
    if (!isValidExtensionId(extId)) {
      throw new HttpApiError(400, `Invalid extension id '${extId}'`);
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
        await ctx.extensions.unload(extId);
        ctx.loadedUserExtensionIds.delete(extId);
        try {
          const resLoad = await loadManifestExtensionDir(ctx.extensions, extDir, registry);
          loaded = resLoad.status === "loaded";
          if (loaded) ctx.loadedUserExtensionIds.add(extId);
          ctx.externalLoadErrors.delete(extId);
        } catch (err) {
          loadError = err instanceof Error ? err.message : String(err);
          ctx.externalLoadErrors.set(extId, loadError);
        }
      }
      ctx.runtime.emitExtensionUpdated(extId);
      refreshSettingsSchema(ctx.settings);
      return {
        status: loadError ? 409 : 200,
        body: {
          ok: !loadError,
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

  return false;
}
