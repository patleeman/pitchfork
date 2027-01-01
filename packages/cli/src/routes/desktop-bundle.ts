import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { RouteContext } from "./context.js";
import { HttpApiError, sendJson } from "./context.js";

export interface DesktopBundleFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface DesktopBundleManifest {
  readonly available: boolean;
  readonly hash: string | null;
  readonly builtAt: string | null;
  readonly files: readonly DesktopBundleFileEntry[];
}

export interface DesktopBundlePublishResult {
  readonly ok: true;
  readonly available: true;
  readonly hash: string;
  readonly builtAt: string;
  readonly changed: boolean;
  readonly fileCount: number;
}

export interface DesktopBundleService {
  readonly getManifest: () => DesktopBundleManifest;
  readonly publish: () => DesktopBundlePublishResult | null;
  readonly readBundleFile: (rawEncodedTail: string) =>
    | {
        readonly ok: true;
        readonly content: Buffer;
        readonly contentType: string;
        readonly cacheControl: string;
        readonly sha256: string;
        readonly relativePath: string;
      }
    | {
        readonly ok: false;
        readonly status: number;
        readonly error: string;
      };
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
};

const MAX_BUNDLE_FILES = 10_000;
const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024;
const FILES_ROUTE_PREFIX = "/api/v1/desktop-bundle/files/";

const UNAVAILABLE_MANIFEST: DesktopBundleManifest = {
  available: false,
  hash: null,
  builtAt: null,
  files: [],
};

export function detectDefaultDesktopDistDir(): string | undefined {
  const candidate = path.resolve(import.meta.dirname, "../../../../apps/desktop/dist");
  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
    const indexPath = path.join(candidate, "index.html");
    const indexStat = fs.lstatSync(indexPath);
    if (!indexStat.isFile() || indexStat.isSymbolicLink()) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function contentTypeForPath(relPosix: string): string {
  const ext = path.extname(relPosix).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

function cacheControlForPath(relPosix: string): string {
  if (relPosix.startsWith("assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return "no-store";
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a raw URL tail after `/api/v1/desktop-bundle/files/`.
 * Rejects malformed escapes, backslashes, NUL/control chars, leading slashes,
 * and `.` / `..` segments.
 */
export function parseSafeBundleRelativePath(
  rawEncodedTail: string,
):
  | { ok: true; relPosix: string; segments: string[] }
  | { ok: false; status: number; error: string } {
  if (!rawEncodedTail) {
    return { ok: false, status: 400, error: "Bundle file path is required" };
  }
  const rawSegments = rawEncodedTail.split("/");
  const segments: string[] = [];
  for (const rawSeg of rawSegments) {
    if (!rawSeg) {
      return { ok: false, status: 400, error: "Invalid empty segment in bundle file path" };
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return { ok: false, status: 400, error: "Malformed percent-encoding in bundle file path" };
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlChar(decoded)
    ) {
      return { ok: false, status: 400, error: "Invalid bundle file path" };
    }
    segments.push(decoded);
  }
  return { ok: true, relPosix: segments.join("/"), segments };
}

function isWithinRealRoot(realRoot: string, candidateReal: string): boolean {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function resolveRegularFileNoSymlinks(
  realRoot: string,
  segments: readonly string[],
): { ok: true; filePath: string; stat: fs.Stats } | { ok: false; status: number; error: string } {
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]!);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cursor);
    } catch {
      return { ok: false, status: 404, error: "Bundle file not found" };
    }
    if (lstat.isSymbolicLink()) {
      return { ok: false, status: 403, error: "Symlinks are not permitted in desktop bundle" };
    }
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (!lstat.isFile()) {
        return { ok: false, status: 404, error: "Bundle file not found" };
      }
      if (lstat.size > MAX_SINGLE_FILE_BYTES) {
        return { ok: false, status: 413, error: "Bundle file exceeds size limit" };
      }
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(cursor);
      } catch {
        return { ok: false, status: 404, error: "Bundle file not found" };
      }
      if (!isWithinRealRoot(realRoot, realTarget)) {
        return { ok: false, status: 403, error: "Bundle path escapes dist root" };
      }
      return { ok: true, filePath: realTarget, stat: lstat };
    }
    if (!lstat.isDirectory()) {
      return { ok: false, status: 404, error: "Bundle file not found" };
    }
  }
  return { ok: false, status: 404, error: "Bundle file not found" };
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function resolveDistRoot(configuredDir?: string): { realRoot: string; dir: string } | null {
  const dir =
    configuredDir !== undefined ? path.resolve(configuredDir) : detectDefaultDesktopDistDir();
  if (!dir) return null;
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(dir);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(dir);
  } catch {
    return null;
  }
  const indexRes = resolveRegularFileNoSymlinks(realRoot, ["index.html"]);
  if (!indexRes.ok) return null;
  return { realRoot, dir };
}

export function scanDesktopBundleDir(configuredDir?: string): {
  readonly manifest: DesktopBundleManifest;
  readonly realRoot: string | null;
  readonly shaByPath: ReadonlyMap<string, string>;
} {
  const root = resolveDistRoot(configuredDir);
  if (!root) {
    return { manifest: UNAVAILABLE_MANIFEST, realRoot: null, shaByPath: new Map() };
  }

  const { realRoot } = root;
  const files: DesktopBundleFileEntry[] = [];
  const shaByPath = new Map<string, string>();
  let newestMtimeMs = 0;

  const walk = (absDir: string, relParts: readonly string[]): void => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= MAX_BUNDLE_FILES) {
        throw new Error(`Desktop bundle exceeds ${MAX_BUNDLE_FILES} files`);
      }
      if (entry.name === ".DS_Store") continue;
      if (entry.isSymbolicLink()) {
        // Never follow or expose symlinks inside dist/.
        continue;
      }
      const nextParts = [...relParts, entry.name];
      const absChild = path.join(absDir, entry.name);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(absChild);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        walk(absChild, nextParts);
        continue;
      }
      if (!lstat.isFile()) continue;
      if (lstat.size > MAX_SINGLE_FILE_BYTES) {
        throw new Error(`Desktop bundle file exceeds size limit: ${nextParts.join("/")}`);
      }
      let realChild: string;
      try {
        realChild = fs.realpathSync(absChild);
      } catch {
        continue;
      }
      if (!isWithinRealRoot(realRoot, realChild)) continue;
      const bytes = fs.readFileSync(realChild);
      const digest = sha256Hex(bytes);
      const relPosix = nextParts.join("/");
      files.push({ path: relPosix, sha256: digest, size: bytes.byteLength });
      shaByPath.set(relPosix, digest);
      if (lstat.mtimeMs > newestMtimeMs) newestMtimeMs = lstat.mtimeMs;
    }
  };

  walk(realRoot, []);

  if (!shaByPath.has("index.html")) {
    return { manifest: UNAVAILABLE_MANIFEST, realRoot: null, shaByPath: new Map() };
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const aggregateInput = files.map((f) => `${f.path}:${f.size}:${f.sha256}\n`).join("");
  const hash = sha256Hex(aggregateInput);
  const builtAt = new Date(
    newestMtimeMs > 0 ? Math.round(newestMtimeMs) : Date.now(),
  ).toISOString();

  return {
    manifest: { available: true, hash, builtAt, files },
    realRoot,
    shaByPath,
  };
}

export function createDesktopBundleService(options: {
  readonly distDir?: string | undefined;
  readonly broadcast: (event: unknown) => void;
}): DesktopBundleService {
  let cached: {
    manifest: DesktopBundleManifest;
    realRoot: string | null;
    shaByPath: ReadonlyMap<string, string>;
  } | null = null;

  const ensureScanned = () => {
    if (cached === null) {
      cached = scanDesktopBundleDir(options.distDir);
    }
    return cached;
  };

  return {
    getManifest(): DesktopBundleManifest {
      return ensureScanned().manifest;
    },

    publish(): DesktopBundlePublishResult | null {
      const previousHash = cached?.manifest.hash ?? null;
      const scanned = scanDesktopBundleDir(options.distDir);
      cached = scanned;
      if (!scanned.manifest.available || !scanned.manifest.hash || !scanned.manifest.builtAt) {
        return null;
      }
      const changed = previousHash !== scanned.manifest.hash;
      options.broadcast({
        type: "desktop_bundle_updated",
        hash: scanned.manifest.hash,
        builtAt: scanned.manifest.builtAt,
      });
      return {
        ok: true,
        available: true,
        hash: scanned.manifest.hash,
        builtAt: scanned.manifest.builtAt,
        changed,
        fileCount: scanned.manifest.files.length,
      };
    },

    readBundleFile(rawEncodedTail: string) {
      const parsed = parseSafeBundleRelativePath(rawEncodedTail);
      if (!parsed.ok) return parsed;

      const state = ensureScanned();
      if (!state.manifest.available || !state.realRoot) {
        return { ok: false, status: 404, error: "Desktop bundle is not available" };
      }

      const resolved = resolveRegularFileNoSymlinks(state.realRoot, parsed.segments);
      if (!resolved.ok) return resolved;

      const knownSha = state.shaByPath.get(parsed.relPosix);
      if (!knownSha) {
        return { ok: false, status: 404, error: "Bundle file not found in active manifest" };
      }

      const content = fs.readFileSync(resolved.filePath);
      const actualSha = sha256Hex(content);
      if (actualSha !== knownSha) {
        return {
          ok: false,
          status: 409,
          error: "Bundle file changed on disk since last publish; republish and retry",
        };
      }
      return {
        ok: true,
        content,
        contentType: contentTypeForPath(parsed.relPosix),
        cacheControl: cacheControlForPath(parsed.relPosix),
        sha256: actualSha,
        relativePath: parsed.relPosix,
      };
    },
  };
}

export async function handleDesktopBundleRoutes(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (!ctx.desktopBundle) return false;

  if (method === "GET" && pathname === "/api/v1/desktop-bundle/manifest") {
    sendJson(res, 200, ctx.desktopBundle.getManifest(), { "Cache-Control": "no-store" });
    return true;
  }

  const rawPathname = (req.url ?? pathname).split("?")[0] ?? pathname;
  if ((method === "GET" || method === "HEAD") && rawPathname.startsWith(FILES_ROUTE_PREFIX)) {
    const rawTail = rawPathname.slice(FILES_ROUTE_PREFIX.length);
    const result = ctx.desktopBundle.readBundleFile(rawTail);
    if (!result.ok) {
      throw new HttpApiError(result.status, result.error, "DESKTOP_BUNDLE_FILE_ERROR");
    }
    const headers: Record<string, string | number> = {
      "Content-Type": result.contentType,
      "Content-Length": result.content.byteLength,
      "Cache-Control": result.cacheControl,
      ETag: `"${result.sha256}"`,
      "X-Content-Type-Options": "nosniff",
    };
    res.writeHead(200, headers);
    if (method === "HEAD") {
      res.end();
    } else {
      res.end(result.content);
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/v1/desktop-bundle/publish") {
    const published = ctx.desktopBundle.publish();
    if (!published) {
      throw new HttpApiError(
        404,
        "Desktop dist directory not found or missing index.html",
        "DESKTOP_BUNDLE_UNAVAILABLE",
        { available: false },
      );
    }
    sendJson(res, 200, published, { "Cache-Control": "no-store" });
    return true;
  }

  return false;
}
