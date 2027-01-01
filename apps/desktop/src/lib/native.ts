// Native Tauri v2 bridge for embedded multi-webview Browser tabs and macOS Keychain.
// All functions degrade cleanly outside Tauri (vite preview, browser dev, unit tests).

import { isTauri } from "./transport";

export type BrowserAction = "back" | "forward" | "reload" | "open_external";

export interface BrowserEvent {
  tabId: string;
  url: string;
  state: "loading" | "loaded";
}

export interface BrowserSyncPayload {
  tabId: string;
  url?: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/**
 * Validates that a Browser URL uses strictly `http://` or `https://` with a non-empty host.
 * Bare host inputs (e.g. `127.0.0.1:5173`) default to `http://`. Rejects `file:`,
 * `javascript:`, `data:`, `tauri:`, `about:`, `blob:`, and control characters.
 */
export function validateBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  const isHostPort = /^[a-zA-Z0-9.-]+:\d{1,5}(?:[/?#]|$)/.test(trimmed);
  const hasExplicitScheme = !isHostPort && /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed);
  const candidate = hasExplicitScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export async function browserSync(payload: BrowserSyncPayload): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("browser_sync", {
    tabId: payload.tabId,
    url: payload.url ?? null,
    x: payload.x,
    y: payload.y,
    width: payload.width,
    height: payload.height,
    visible: payload.visible,
  });
}

export async function browserNavigate(tabId: string, rawUrl: string): Promise<string> {
  const url = validateBrowserUrl(rawUrl);
  if (!url) throw new Error("Only http:// and https:// URLs are allowed in Browser");
  if (!isTauri()) return url;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("browser_navigate", { tabId, url });
  return url;
}

export async function browserAction(tabId: string, action: BrowserAction): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("browser_action", { tabId, action });
}

export async function browserClose(tabId: string): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("browser_close", { tabId });
}

export interface BrowserScreenshotPayload {
  pngBase64: string;
  width: number;
  height: number;
}

export async function browserEvalJs(tabId: string, script: string): Promise<unknown> {
  if (!isTauri()) {
    throw new Error("Browser JS evaluation requires Pitchfork Desktop (Tauri).");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<unknown>("browser_eval_js", { tabId, script });
}

export async function browserScreenshot(tabId: string): Promise<BrowserScreenshotPayload> {
  if (!isTauri()) {
    throw new Error("Browser screenshot capture requires Pitchfork Desktop (Tauri).");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<BrowserScreenshotPayload>("browser_screenshot", { tabId });
}

export type ComposerScreenshotMode = "window" | "screen";

export interface ComposerScreenshotResult {
  cancelled: boolean;
  filename?: string;
  mimeType?: string;
  bytesBase64?: string;
}

/** Captures a native macOS window or full-screen PNG via Tauri. */
export async function captureComposerScreenshot(
  mode: ComposerScreenshotMode,
): Promise<ComposerScreenshotResult> {
  if (!isTauri()) {
    throw new Error("Native screenshot capture requires Pitchfork Desktop (Tauri).");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ComposerScreenshotResult>("capture_composer_screenshot", { mode });
}

/** Decodes a base64 screenshot payload into a browser File for the attachment pipeline. */
export function base64PngToFile(
  bytesBase64: string,
  filename: string,
  mimeType = "image/png",
): File {
  const binary = atob(bytesBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], filename, { type: mimeType });
}

export async function listenBrowserEvents(
  handler: (event: BrowserEvent) => void,
): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen } = await import("@tauri-apps/api/event");
  return listen<BrowserEvent>("browser_event", (ev) => {
    if (ev.payload && typeof ev.payload.tabId === "string") {
      handler(ev.payload);
    }
  });
}

// ----- file links ------------------------------------------------------------

export interface ParsedFileHref {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

function parseLineHash(hash: string): { lineStart?: number; lineEnd?: number } {
  const trimmed = hash.trim();
  if (!trimmed) return {};
  const match = /^#L(\d+)(?:-L?(\d+))?$/i.exec(trimmed);
  if (!match) return {};
  const start = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isFinite(start) || start < 1) return {};
  if (!match[2]) return { lineStart: start };
  const end = Number.parseInt(match[2], 10);
  if (!Number.isFinite(end) || end < 1) return { lineStart: start };
  if (end < start) return { lineStart: end, lineEnd: start };
  return end === start ? { lineStart: start } : { lineStart: start, lineEnd: end };
}

/**
 * Parses a `file://` URL (including `file://localhost/...`, `%20`-encoded spaces,
 * and `#L123` / `#L123-L145` line fragments) into a decoded absolute path + line range.
 * Returns `null` for non-file schemes, remote hosts, malformed escapes, or control chars.
 */
export function parseFileHref(raw: string): ParsedFileHref | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^file:\/\//i.test(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "file:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host && host !== "localhost") return null;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }

  if (!decodedPath || decodedPath === "/" || !decodedPath.startsWith("/")) return null;
  for (let i = 0; i < decodedPath.length; i++) {
    const code = decodedPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }

  const lines = parseLineHash(parsed.hash);
  return {
    path: decodedPath,
    ...(lines.lineStart !== undefined ? { lineStart: lines.lineStart } : {}),
    ...(lines.lineEnd !== undefined ? { lineEnd: lines.lineEnd } : {}),
  };
}

/** Encodes a parsed file link into a compact Workbench tab ref (`<path>` or `<path>#L10-L20`). */
export function formatFileTabRef(parsed: ParsedFileHref): string {
  if (parsed.lineStart === undefined) return parsed.path;
  if (parsed.lineEnd !== undefined && parsed.lineEnd !== parsed.lineStart) {
    return `${parsed.path}#L${parsed.lineStart}-L${parsed.lineEnd}`;
  }
  return `${parsed.path}#L${parsed.lineStart}`;
}

/** Parses a Workbench File tab ref (either a `file://` URL or `<path>[#L10[-L20]]`). */
export function parseFileTabRef(ref: string): ParsedFileHref | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (/^file:\/\//i.test(trimmed)) return parseFileHref(trimmed);
  const hashIdx = trimmed.lastIndexOf("#");
  if (hashIdx > 0) {
    const candidateHash = trimmed.slice(hashIdx);
    const lines = parseLineHash(candidateHash);
    if (lines.lineStart !== undefined) {
      const pathPart = trimmed.slice(0, hashIdx);
      if (!pathPart) return null;
      return {
        path: pathPart,
        lineStart: lines.lineStart,
        ...(lines.lineEnd !== undefined ? { lineEnd: lines.lineEnd } : {}),
      };
    }
  }
  return { path: trimmed };
}

// ----- external links --------------------------------------------------------

export type ExternalLinkResult =
  | { kind: "external"; url: string; protocol: "http:" | "https:" | "mailto:" }
  | { kind: "internal" }
  | { kind: "blocked"; reason: string };

/**
 * Classifies an anchor `href` for safe opening from chat, Pages, Wiki, or Status.
 * Allows `http:`, `https:`, and `mailto:` externally while keeping hash/same-origin
 * links internal and blocking `file:`, `javascript:`, `vbscript:`, and `data:`.
 */
export function classifyExternalLink(
  rawHref: string,
  options: { baseUrl?: string; appOrigin?: string } = {},
): ExternalLinkResult {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#")) return { kind: "internal" };
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { kind: "blocked", reason: "Invalid link: contains control characters" };
    }
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("file:")) {
    return { kind: "blocked", reason: "Local file links cannot open directly in Pitchfork" };
  }
  if (
    lower.startsWith("javascript:") ||
    lower.startsWith("vbscript:") ||
    lower.startsWith("data:")
  ) {
    return { kind: "blocked", reason: "Unsafe link scheme blocked" };
  }

  let parsed: URL;
  try {
    const fallbackBase =
      options.baseUrl ??
      (typeof window !== "undefined" && window.location?.href
        ? window.location.href
        : "http://localhost/");
    parsed = new URL(trimmed, fallbackBase);
  } catch {
    return { kind: "blocked", reason: "Malformed link URL" };
  }

  if (parsed.protocol === "mailto:") {
    const recipient = parsed.pathname.trim();
    if (!recipient) return { kind: "blocked", reason: "Empty mailto link" };
    return { kind: "external", url: parsed.toString(), protocol: "mailto:" };
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname) return { kind: "blocked", reason: "Link is missing a host" };
    const appOrigin =
      options.appOrigin ??
      (typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : undefined);
    if (appOrigin && appOrigin !== "null" && parsed.origin === appOrigin) {
      return { kind: "internal" };
    }
    return { kind: "external", url: parsed.toString(), protocol: parsed.protocol };
  }

  return { kind: "internal" };
}

export async function openExternalUrl(rawUrl: string): Promise<void> {
  const classified = classifyExternalLink(rawUrl);
  if (classified.kind !== "external") {
    throw new Error(classified.kind === "blocked" ? classified.reason : "Not an external URL");
  }
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_external_url", { url: classified.url });
    return;
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    window.open(classified.url, "_blank", "noopener,noreferrer");
  }
}

export interface LinkClickLike {
  href: string;
  defaultPrevented: boolean;
  button: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  preventDefault(): void;
}

export interface LinkClickHandlers {
  baseUrl?: string;
  appOrigin?: string;
  isTauriRuntime?: boolean;
  openExternal?: (url: string) => void | Promise<void>;
  openInBrowser?: (url: string) => void;
  openFileLink?: (parsed: ParsedFileHref, rawHref: string) => void;
  onCopyFilePath?: (path: string, parsed: ParsedFileHref) => void;
  windowOpen?: (url: string, target: string, features: string) => unknown;
  onBlocked?: (reason: string, rawHref: string) => void;
}

/**
 * Pure delegated click handler for `<a>` links. Returns true if the click was handled
 * (prevented default), false if it should proceed normally.
 *
 * - Normal left-click on `file://` opens in the built-in File tab (or native Page/Wiki/Design) when `openFileLink` is provided.
 * - `Cmd`/`Ctrl`/`Alt`-click on `file://` copies the decoded file path via `onCopyFilePath`.
 * - Normal left-click on `http:` / `https:` opens in the built-in Browser tab (if `openInBrowser` is provided).
 * - `Cmd`/`Ctrl`/`Shift`/`Alt`-click or middle-click (`button === 1`) opens in the OS default browser.
 * - `mailto:` always opens externally.
 */
export function handleExternalLinkClick(
  event: LinkClickLike,
  handlers: LinkClickHandlers = {},
): boolean {
  if (event.defaultPrevented || (event.button !== 0 && event.button !== 1)) return false;

  if (
    /^file:/i.test(event.href.trim()) &&
    (typeof handlers.openFileLink === "function" || typeof handlers.onCopyFilePath === "function")
  ) {
    const parsedFile = parseFileHref(event.href);
    if (parsedFile) {
      event.preventDefault();
      const copyModifier = Boolean(event.metaKey || event.ctrlKey || event.altKey);
      if (copyModifier) {
        handlers.onCopyFilePath?.(parsedFile.path, parsedFile);
        return true;
      }
      if (event.button === 0 && typeof handlers.openFileLink === "function") {
        handlers.openFileLink(parsedFile, event.href);
        return true;
      }
      if (event.button === 1 && typeof handlers.onCopyFilePath === "function") {
        handlers.onCopyFilePath(parsedFile.path, parsedFile);
        return true;
      }
      return true;
    }
  }

  const result = classifyExternalLink(event.href, {
    baseUrl: handlers.baseUrl,
    appOrigin: handlers.appOrigin,
  });
  if (result.kind === "internal") return false;
  if (result.kind === "blocked") {
    event.preventDefault();
    handlers.onBlocked?.(result.reason, event.href);
    return true;
  }

  event.preventDefault();
  const forceExternal =
    result.protocol === "mailto:" ||
    event.button === 1 ||
    Boolean(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

  if (!forceExternal && typeof handlers.openInBrowser === "function") {
    handlers.openInBrowser(result.url);
    return true;
  }

  if (handlers.openExternal) {
    void handlers.openExternal(result.url);
    return true;
  }

  const tauri = handlers.isTauriRuntime ?? isTauri();
  if (tauri) {
    void openExternalUrl(result.url);
  } else {
    const winOpen =
      handlers.windowOpen ??
      (typeof window !== "undefined" && typeof window.open === "function"
        ? (u: string, t: string, f: string) => window.open(u, t, f)
        : undefined);
    winOpen?.(result.url, "_blank", "noopener,noreferrer");
  }
  return true;
}

// ----- macOS Keychain credential IPC -----------------------------------------

export async function secretGetToken(account: string): Promise<string | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("secret_get_token", { account });
}

export async function secretSetToken(account: string, token: string): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("secret_set_token", { account, token });
}

export async function secretDeleteToken(account: string): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("secret_delete_token", { account });
}

// ----- hot-swappable UI bundle IPC -------------------------------------------

export interface NativeBundleState {
  activeHash: string | null;
  stagedHash: string | null;
  previousHash: string | null;
  builtAt: string | null;
  usingCached: boolean;
  confirmed: boolean;
}

export interface NativeBundleSyncResult {
  status: "unavailable" | "blacklisted" | "up_to_date" | "ready" | "stale";
  hash?: string;
  activeHash?: string;
  builtAt?: string;
  downloadedFiles: number;
  reusedFiles: number;
}

export async function syncDesktopBundle(
  serverUrl: string,
  token: string,
): Promise<NativeBundleSyncResult | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleSyncResult>("sync_desktop_bundle", { serverUrl, token });
}

export async function applyDesktopBundle(hash: string): Promise<NativeBundleState | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleState>("apply_desktop_bundle", { hash });
}

export async function cancelDesktopBundleApply(hash: string): Promise<NativeBundleState | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleState>("cancel_desktop_bundle_apply", { hash });
}

export async function confirmDesktopBundleReady(hash?: string): Promise<NativeBundleState | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleState>("confirm_desktop_bundle_ready", { hash: hash ?? null });
}

export async function getDesktopBundleState(): Promise<NativeBundleState | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleState>("get_desktop_bundle_state");
}

export async function clearStagedDesktopBundle(): Promise<NativeBundleState | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleState>("clear_staged_ui_bundle");
}

export async function rollbackDesktopBundle(): Promise<NativeBundleState | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<NativeBundleState>("rollback_desktop_bundle");
}
