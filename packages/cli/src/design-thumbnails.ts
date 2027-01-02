import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import path from "node:path";
import {
  type DesignScreen,
  type DesignSummary,
  type DesignViewport,
  isDesignId,
} from "@pitchfork/core";
import { atomicWrite } from "./pages-files.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_CAPTURE_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 500;
const MIN_CAPTURE_WIDTH = 320;
const MAX_CAPTURE_WIDTH = 1920;
const MIN_CAPTURE_HEIGHT = 200;
const MAX_CAPTURE_HEIGHT = 1600;
export const THUMBNAIL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

export interface DesignThumbnailTarget {
  readonly screenId: string;
  readonly htmlRev: string;
  readonly viewport: DesignViewport;
}

export interface DesignThumbnailMeta {
  readonly designId: string;
  readonly screenId: string;
  readonly htmlRev: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly thumbnailRev: string;
  readonly fileName: string;
  readonly contentType: "image/png";
  readonly byteSize: number;
  readonly updatedAt: string;
}

export interface DesignThumbnailRenderInput {
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly signal: AbortSignal;
}

export type DesignThumbnailRenderer = (input: DesignThumbnailRenderInput) => Promise<Buffer>;

export interface DesignThumbnailServiceOptions {
  readonly dataDir: string;
  readonly readScreenHtml: (designId: string, screenId: string) => Promise<string>;
  readonly onUpdated: (designId: string) => void;
  readonly renderer?: DesignThumbnailRenderer | null;
  readonly concurrency?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: (message: string) => void;
}

interface PendingJob {
  readonly designId: string;
  readonly target: DesignThumbnailTarget;
  readonly thumbnailRev: string;
}

function clampViewport(viewport: DesignViewport): { width: number; height: number } {
  const rawW = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1280;
  const rawH = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 800;
  return {
    width: Math.min(MAX_CAPTURE_WIDTH, Math.max(MIN_CAPTURE_WIDTH, Math.round(rawW))),
    height: Math.min(MAX_CAPTURE_HEIGHT, Math.max(MIN_CAPTURE_HEIGHT, Math.round(rawH))),
  };
}

/**
 * Picks the deterministic cover screen for a design board (most recently updated
 * screen, matching the inline DesignEmbedCard preview rule).
 */
export function pickCoverScreen(screens: readonly DesignScreen[]): DesignScreen | undefined {
  if (screens.length === 0) return undefined;
  let latest = screens[screens.length - 1] ?? screens[0];
  let latestTime = latest ? Date.parse(latest.updatedAt || "") : Number.NaN;
  for (const screen of screens) {
    const ts = Date.parse(screen.updatedAt || "");
    if (Number.isFinite(ts) && (!Number.isFinite(latestTime) || ts >= latestTime)) {
      if (Number.isFinite(latestTime) && ts === latestTime && latest && screen.id < latest.id) {
        continue;
      }
      latest = screen;
      latestTime = ts;
    }
  }
  return latest;
}

export function computeThumbnailRev(
  screen: Pick<DesignScreen, "id" | "htmlRev" | "viewport">,
): string {
  const vp = clampViewport(screen.viewport);
  return createHash("sha256")
    .update(`${screen.id}\0${screen.htmlRev}\0${vp.width}x${vp.height}`)
    .digest("hex")
    .slice(0, 16);
}

export function buildThumbnailUrl(designId: string, thumbnailRev: string): string {
  return `/api/v1/designs/${encodeURIComponent(designId)}/thumbnail?v=${encodeURIComponent(thumbnailRev)}`;
}

export function isPngBuffer(buf: Buffer): boolean {
  return buf.byteLength >= PNG_SIGNATURE.byteLength && buf.subarray(0, 8).equals(PNG_SIGNATURE);
}

/**
 * Strips meta refresh, competing CSP tags, and base tags, then injects a strict
 * zero-network, zero-script CSP meta tag before any authored markup.
 */
export function sanitizeHtmlForThumbnail(rawHtml: string): string {
  const cleaned = rawHtml
    .replace(/<base\b[^>]*>/gi, "")
    .replace(
      /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"(?:refresh|content-security-policy)"|'(?:refresh|content-security-policy)'|(?:refresh|content-security-policy))[^>]*>/gi,
      "",
    );
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${THUMBNAIL_CSP.replace(/"/g, "&quot;")}">`;
  const leadingHead =
    /^(\s*(?:<!doctype\s+[^>]*>\s*)?(?:<html(?:\s[^>]*)?>\s*)?<head(?:\s[^>]*)?>)/i;
  const leadingHtml = /^(\s*(?:<!doctype\s+[^>]*>\s*)?<html(?:\s[^>]*)?>)/i;
  const leadingDoctype = /^(\s*<!doctype\s+[^>]*>\s*)/i;
  if (leadingHead.test(cleaned)) {
    return cleaned.replace(leadingHead, `$1${metaTag}`);
  }
  if (leadingHtml.test(cleaned)) {
    return cleaned.replace(leadingHtml, `$1<head>${metaTag}</head>`);
  }
  if (leadingDoctype.test(cleaned)) {
    return cleaned.replace(leadingDoctype, `$1<head>${metaTag}</head>`);
  }
  return `${metaTag}\n${cleaned}`;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function scanPlaywrightCache(cacheRoot: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cacheRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const dirs = entries
    .filter(
      (e) =>
        e.isDirectory() &&
        (e.name.startsWith("chromium-") || e.name.startsWith("chromium_headless_shell-")),
    )
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

  const relCandidates = [
    path.join("chrome-linux64", "chrome"),
    path.join("chrome-linux", "chrome"),
    path.join("chrome-headless-shell-linux64", "chrome-headless-shell"),
    path.join("chrome-linux", "headless_shell"),
    path.join("chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"),
    path.join("chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
    path.join(
      "chrome-mac-arm64",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    ),
    path.join(
      "chrome-mac",
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    ),
    path.join("chrome-win", "chrome.exe"),
    path.join("chrome-win64", "chrome.exe"),
  ];

  for (const dir of dirs) {
    for (const rel of relCandidates) {
      const candidate = path.join(cacheRoot, dir, rel);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Discovers a local Chromium-compatible binary generically via env override,
 * PATH, standard OS install locations, and Playwright's cache directory.
 */
export function findChromiumBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const disabledFlag = env["PITCHFORK_DESIGN_THUMBNAILS"]?.trim().toLowerCase();
  if (disabledFlag === "0" || disabledFlag === "false" || disabledFlag === "off") {
    return null;
  }

  for (const key of ["PITCHFORK_CHROMIUM_PATH", "CHROME_PATH"] as const) {
    const raw = env[key]?.trim();
    if (!raw) continue;
    if (raw.toLowerCase() === "none" || raw.toLowerCase() === "off") return null;
    if (isExecutableFile(raw)) return raw;
    return null;
  }

  const binNames =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe", "chromium.exe"]
      : ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"];

  const pathDirs = (env["PATH"] ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const standardPaths =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "linux"
        ? [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
          ]
        : [];
  for (const candidate of standardPaths) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = os.homedir();
  const playwrightCaches = [
    env["PLAYWRIGHT_BROWSERS_PATH"]?.trim(),
    path.join(home, ".cache", "ms-playwright"),
    path.join(home, "Library", "Caches", "ms-playwright"),
  ].filter((p): p is string => Boolean(p && p !== "0"));
  for (const cacheRoot of playwrightCaches) {
    const found = scanPlaywrightCache(cacheRoot);
    if (found) return found;
  }

  return null;
}

export async function captureHtmlToPng(input: {
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly chromiumPath: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<Buffer> {
  if (input.signal?.aborted) {
    throw new Error("Design thumbnail capture aborted");
  }
  const { width, height } = clampViewport({ width: input.width, height: input.height });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-design-thumb-"));
  const outPath = path.join(tempDir, "thumb.png");
  const profileDir = path.join(tempDir, "profile");
  const capturePath = `/${randomBytes(16).toString("hex")}`;
  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? "").split("?")[0];
    if (req.method !== "GET" || reqPath !== capturePath) {
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": THUMBNAIL_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
    res.end(sanitizeHtmlForThumbnail(input.html));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (input.signal?.aborted) {
      throw new Error("Design thumbnail capture aborted");
    }
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind ephemeral capture server");
    }
    const port = addr.port;
    const captureUrl = `http://127.0.0.1:${port}${capturePath}`;

    await new Promise<void>((resolve, reject) => {
      // Ubuntu 24.04 CI runners block Chromium's unprivileged user-namespace
      // sandbox via AppArmor ("No usable sandbox!"). Only this headless,
      // zero-network, zero-script capture path may drop the sandbox, and only
      // in CI or when explicitly opted in via PITCHFORK_CHROMIUM_NO_SANDBOX=1.
      const captureEnv = input.env ?? process.env;
      const noSandbox =
        captureEnv["CI"] === "true" || captureEnv["PITCHFORK_CHROMIUM_NO_SANDBOX"] === "1";
      const args = [
        "--headless=new",
        ...(noSandbox ? ["--no-sandbox", "--disable-setuid-sandbox"] : []),
        "--disable-gpu",
        "--disable-background-networking",
        "--disable-default-apps",
        "--disable-extensions",
        "--disable-sync",
        "--no-first-run",
        "--metrics-recording-only",
        "--hide-scrollbars",
        "--disable-dev-shm-usage",
        "--proxy-server=http://127.0.0.1:1",
        `--proxy-bypass-list=127.0.0.1:${port}`,
        `--user-data-dir=${profileDir}`,
        `--window-size=${width},${height}`,
        `--screenshot=${outPath}`,
        captureUrl,
      ];
      const child = spawn(input.chromiumPath, args, { stdio: ["ignore", "ignore", "pipe"] });
      let settled = false;
      let killReason: Error | null = null;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      let stderr = "";

      child.stderr?.on("data", (chunk: Buffer) => {
        const remaining = 4096 - stderr.length;
        if (remaining > 0) stderr += chunk.toString("utf8").slice(0, remaining);
      });

      const terminateChild = (reason: Error) => {
        if (killReason) return;
        killReason = reason;
        try {
          child.kill("SIGTERM");
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code && code !== "ESRCH") {
            console.warn(`[designs] Failed to SIGTERM headless Chromium: ${code}`);
          }
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch (err) {
              const code = (err as NodeJS.ErrnoException | undefined)?.code;
              if (code && code !== "ESRCH") {
                console.warn(`[designs] Failed to SIGKILL headless Chromium: ${code}`);
              }
            }
          }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      };

      const onAbort = () => terminateChild(new Error("Design thumbnail capture aborted"));
      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        input.signal?.removeEventListener("abort", onAbort);
      };

      timeoutTimer = setTimeout(
        () => terminateChild(new Error("Headless Chromium screenshot timed out")),
        input.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS,
      );
      timeoutTimer.unref?.();

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      child.once("close", (code, sig) => {
        if (settled) return;
        settled = true;
        cleanup();
        const trimmedStderr = stderr.trim();
        if (killReason) {
          reject(trimmedStderr ? new Error(`${killReason.message}: ${trimmedStderr}`) : killReason);
        } else if (code !== 0) {
          reject(
            new Error(
              `Headless Chromium exited with ${code !== null ? `code ${code}` : `signal ${String(sig)}`}${trimmedStderr ? `: ${trimmedStderr}` : ""}`,
            ),
          );
        } else {
          resolve();
        }
      });
    });

    if (!fs.existsSync(outPath)) {
      throw new Error("Headless Chromium did not write a screenshot");
    }
    const png = fs.readFileSync(outPath);
    if (!isPngBuffer(png)) {
      throw new Error("Captured thumbnail is not a valid PNG");
    }
    return png;
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (err) {
      // Best-effort cleanup of isolated temp capture directory.
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && code !== "ENOENT") {
        console.warn(`[designs] Failed to clean temp thumbnail dir: ${code}`);
      }
    }
  }
}

function checkSafeThumbFile(root: string, fileName: string): string {
  if (
    !fileName ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("/") ||
    fileName.includes("\\")
  ) {
    throw new Error(`Unsafe thumbnail file name: ${fileName}`);
  }
  const rootStat = fs.lstatSync(root, { throwIfNoEntry: false });
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink())) {
    throw new Error("Unsafe thumbnails directory");
  }
  const full = path.join(root, fileName);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error("Unsafe thumbnail symlink");
  }
  if (stat?.isFile() && stat.nlink > 1) {
    throw new Error("Unsafe thumbnail hardlink");
  }
  return full;
}

function revisionPngFileName(designId: string, thumbnailRev: string): string {
  return `${designId}.${thumbnailRev}.png`;
}

function isValidThumbnailMeta(raw: unknown, expectedDesignId: string): raw is DesignThumbnailMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  const vp = rec["viewport"] as Record<string, unknown> | undefined;
  const thumbnailRev = rec["thumbnailRev"];
  const fileName = rec["fileName"];
  if (typeof thumbnailRev !== "string" || !/^[a-f0-9]{8,64}$/i.test(thumbnailRev)) return false;
  if (fileName !== revisionPngFileName(expectedDesignId, thumbnailRev)) return false;
  return (
    rec["designId"] === expectedDesignId &&
    typeof rec["screenId"] === "string" &&
    rec["screenId"].length > 0 &&
    typeof rec["htmlRev"] === "string" &&
    rec["htmlRev"].length > 0 &&
    rec["contentType"] === "image/png" &&
    typeof rec["byteSize"] === "number" &&
    Number.isFinite(rec["byteSize"]) &&
    rec["byteSize"] > 0 &&
    typeof rec["updatedAt"] === "string" &&
    Boolean(vp) &&
    typeof vp?.["width"] === "number" &&
    typeof vp?.["height"] === "number"
  );
}

/**
 * Manages asynchronous headless Design thumbnail capture, atomic persistence
 * under `<dataDir>/ext/designs/thumbnails/` (outside the Git-backed `designs/`
 * repo), bounded concurrency, stale-job cancellation, and non-blocking backfill.
 */
export class DesignThumbnailService {
  readonly dir: string;
  private readonly readScreenHtml: (designId: string, screenId: string) => Promise<string>;
  private readonly onUpdated: (designId: string) => void;
  private readonly concurrency: number;
  private readonly logger: (message: string) => void;
  private readonly renderer: DesignThumbnailRenderer | null;
  private readonly queue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private readonly desired = new Map<string, PendingJob>();
  private readonly activeDesigns = new Set<string>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly metaCache = new Map<string, DesignThumbnailMeta | null>();
  private activeCount = 0;
  private stopped = false;
  private loggedUnavailable = false;
  private idleWaiters: Array<() => void> = [];

  constructor(options: DesignThumbnailServiceOptions) {
    this.dir = path.resolve(options.dataDir, "ext", "designs", "thumbnails");
    this.readScreenHtml = options.readScreenHtml;
    this.onUpdated = options.onUpdated;
    this.concurrency = Math.max(
      1,
      Math.min(4, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)),
    );
    this.logger = options.logger ?? ((msg) => console.warn(msg));
    if (options.renderer !== undefined) {
      this.renderer = options.renderer;
    } else {
      const chromiumPath = findChromiumBinary(options.env ?? process.env);
      const captureEnv = options.env ?? process.env;
      this.renderer = chromiumPath
        ? (input) => captureHtmlToPng({ ...input, chromiumPath, env: captureEnv })
        : null;
    }
  }

  get available(): boolean {
    return this.renderer !== null;
  }

  private pngPathForFile(designId: string, fileName: string): string {
    if (!isDesignId(designId)) throw new Error(`Invalid design id: ${designId}`);
    return checkSafeThumbFile(this.dir, fileName);
  }

  private metaPath(designId: string): string {
    if (!isDesignId(designId)) throw new Error(`Invalid design id: ${designId}`);
    return checkSafeThumbFile(this.dir, `${designId}.json`);
  }

  getMeta(designId: string): DesignThumbnailMeta | undefined {
    if (!isDesignId(designId)) return undefined;
    if (this.metaCache.has(designId)) {
      const cached = this.metaCache.get(designId);
      return cached ?? undefined;
    }
    try {
      const mPath = this.metaPath(designId);
      if (!fs.existsSync(mPath)) {
        this.metaCache.set(designId, null);
        return undefined;
      }
      const parsed = JSON.parse(fs.readFileSync(mPath, "utf8")) as unknown;
      if (!isValidThumbnailMeta(parsed, designId)) {
        this.metaCache.set(designId, null);
        return undefined;
      }
      const pPath = this.pngPathForFile(designId, parsed.fileName);
      if (!fs.existsSync(pPath)) {
        this.metaCache.set(designId, null);
        return undefined;
      }
      this.metaCache.set(designId, parsed);
      return parsed;
    } catch {
      this.metaCache.set(designId, null);
      return undefined;
    }
  }

  readThumbnail(designId: string): { buffer: Buffer; meta: DesignThumbnailMeta } | null {
    if (!isDesignId(designId)) return null;
    const meta = this.getMeta(designId);
    if (!meta) return null;
    try {
      const pPath = this.pngPathForFile(designId, meta.fileName);
      if (!fs.existsSync(pPath)) {
        this.metaCache.set(designId, null);
        return null;
      }
      const buffer = fs.readFileSync(pPath);
      if (!isPngBuffer(buffer)) return null;
      return { buffer, meta };
    } catch {
      return null;
    }
  }

  remove(designId: string, emit = true): boolean {
    if (!isDesignId(designId)) return false;
    this.desired.delete(designId);
    this.abortControllers.get(designId)?.abort();
    const existingMeta = this.getMeta(designId);
    const hadMeta = existingMeta !== undefined;
    let removed = hadMeta;
    try {
      const files = new Set<string>([this.metaPath(designId)]);
      if (existingMeta) {
        files.add(this.pngPathForFile(designId, existingMeta.fileName));
      }
      files.add(this.pngPathForFile(designId, `${designId}.png`));
      for (const filePath of files) {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
          removed = true;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger(`[designs] Failed to remove thumbnail for ${designId}: ${msg}`);
    }
    this.metaCache.set(designId, null);
    if (removed && emit) {
      this.onUpdated(designId);
    }
    return removed;
  }

  schedule(designId: string, target: DesignThumbnailTarget): void {
    if (this.stopped || !isDesignId(designId)) return;
    if (!this.renderer) {
      if (!this.loggedUnavailable) {
        this.loggedUnavailable = true;
        this.logger(
          "[designs] Headless Chromium not found; skipping automatic design thumbnail capture.",
        );
      }
      return;
    }
    const viewport = clampViewport(target.viewport);
    const thumbnailRev = computeThumbnailRev({
      id: target.screenId,
      htmlRev: target.htmlRev,
      viewport,
    });
    const existing = this.getMeta(designId);
    const currentDesired = this.desired.get(designId);
    if (existing?.thumbnailRev === thumbnailRev) {
      if (currentDesired) {
        this.desired.delete(designId);
        this.abortControllers.get(designId)?.abort();
      }
      return;
    }
    if (currentDesired?.thumbnailRev === thumbnailRev) {
      return;
    }
    const normalizedTarget: DesignThumbnailTarget = {
      screenId: target.screenId,
      htmlRev: target.htmlRev,
      viewport,
    };
    this.desired.set(designId, { designId, target: normalizedTarget, thumbnailRev });
    if (!this.activeDesigns.has(designId) && !this.queuedSet.has(designId)) {
      this.queuedSet.add(designId);
      this.queue.push(designId);
    }
    this.pump();
  }

  backfill(designs: readonly Pick<DesignSummary, "id" | "screens">[]): void {
    if (this.stopped || designs.length === 0) return;
    for (const design of designs) {
      const cover = pickCoverScreen(design.screens);
      if (!cover) continue;
      this.schedule(design.id, {
        screenId: cover.id,
        htmlRev: cover.htmlRev,
        viewport: cover.viewport,
      });
    }
  }

  private pump(): void {
    if (this.stopped || !this.renderer) {
      this.resolveIdleIfDone();
      return;
    }
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      const designId = this.queue.shift()!;
      this.queuedSet.delete(designId);
      const job = this.desired.get(designId);
      if (!job) continue;
      this.activeDesigns.add(designId);
      this.activeCount += 1;
      void this.runJob(job);
    }
    this.resolveIdleIfDone();
  }

  private resolveIdleIfDone(): void {
    if (this.activeCount === 0 && this.queue.length === 0 && this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
      for (const resolve of waiters) resolve();
    }
  }

  private async runJob(job: PendingJob): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(job.designId, controller);
    try {
      const renderer = this.renderer;
      if (!renderer || this.stopped) return;
      const current = this.desired.get(job.designId);
      if (!current || current.thumbnailRev !== job.thumbnailRev) return;

      const html = await this.readScreenHtml(job.designId, job.target.screenId);
      if (this.stopped || controller.signal.aborted) return;
      const afterRead = this.desired.get(job.designId);
      if (!afterRead || afterRead.thumbnailRev !== job.thumbnailRev) return;

      const png = await renderer({
        html,
        width: job.target.viewport.width,
        height: job.target.viewport.height,
        signal: controller.signal,
      });
      if (this.stopped || controller.signal.aborted) return;
      const afterRender = this.desired.get(job.designId);
      if (!afterRender || afterRender.thumbnailRev !== job.thumbnailRev) return;
      if (!isPngBuffer(png)) {
        throw new Error("Thumbnail renderer returned invalid PNG bytes");
      }

      fs.mkdirSync(this.dir, { recursive: true });
      const prevMeta = this.getMeta(job.designId);
      const fileName = revisionPngFileName(job.designId, job.thumbnailRev);
      const meta: DesignThumbnailMeta = {
        designId: job.designId,
        screenId: job.target.screenId,
        htmlRev: job.target.htmlRev,
        viewport: {
          width: job.target.viewport.width,
          height: job.target.viewport.height,
        },
        thumbnailRev: job.thumbnailRev,
        fileName,
        contentType: "image/png",
        byteSize: png.byteLength,
        updatedAt: new Date().toISOString(),
      };
      // Write revision-scoped PNG atomically first, then swap metadata JSON so an
      // interruption between writes can never pair new PNG bytes with an old ETag.
      atomicWrite(this.pngPathForFile(job.designId, fileName), png);
      atomicWrite(this.metaPath(job.designId), `${JSON.stringify(meta, null, 2)}\n`);
      this.metaCache.set(job.designId, meta);
      this.desired.delete(job.designId);
      if (prevMeta && prevMeta.fileName !== fileName) {
        try {
          fs.rmSync(this.pngPathForFile(job.designId, prevMeta.fileName), { force: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code && code !== "ENOENT") {
            this.logger(
              `[designs] Failed to remove superseded thumbnail ${prevMeta.fileName}: ${code}`,
            );
          }
        }
      }
      this.onUpdated(job.designId);
    } catch (err) {
      if (!this.stopped && !controller.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger(`[designs] Failed to capture thumbnail for ${job.designId}: ${msg}`);
      }
      // Drop the failed revision so we don't spin; a subsequent write/backfill can retry.
      const current = this.desired.get(job.designId);
      if (current?.thumbnailRev === job.thumbnailRev) {
        this.desired.delete(job.designId);
      }
    } finally {
      this.abortControllers.delete(job.designId);
      this.activeDesigns.delete(job.designId);
      this.activeCount -= 1;
      // If a newer revision arrived while this capture ran, re-enqueue immediately.
      if (!this.stopped && this.desired.has(job.designId) && !this.queuedSet.has(job.designId)) {
        this.queuedSet.add(job.designId);
        this.queue.push(job.designId);
      }
      this.pump();
      this.resolveIdleIfDone();
    }
  }

  waitForIdle(): Promise<void> {
    if (this.activeCount === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.queue.length = 0;
    this.queuedSet.clear();
    this.desired.clear();
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    if (this.activeCount === 0) {
      this.resolveIdleIfDone();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.waitForIdle(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
