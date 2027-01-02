// Portable multi-server profile store and strictly isolated per-server token storage.
//
// In Tauri, every server's bearer token lives in macOS Keychain keyed by
// `normalizeDaemonUrl(url)`. Outside Tauri (browser dev / tests), tokens live in
// a dedicated storage map keyed strictly by server profile ID — never leaking
// Server A's token into Server B's form, test call, or storage slot.

import { isEmbedRequest } from "./embed";
import { secretDeleteToken, secretGetToken, secretSetToken } from "./native";
import { isTauri } from "./transport";

export interface SavedServerProfile {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly lastConnectedAt?: string;
  readonly lastSeenSeq?: number;
}

export interface SecretBridge {
  get(account: string): Promise<string | null>;
  set(account: string, token: string): Promise<void>;
  delete(account: string): Promise<void>;
}

const defaultSecretBridge: SecretBridge = {
  get: secretGetToken,
  set: secretSetToken,
  delete: secretDeleteToken,
};

export const SERVER_TOKENS_STORAGE_KEY = "pitchfork.desktop.serverTokens";
export const LOCAL_SERVER_ID = "local";
const LOOPBACK_DEFAULT_URL = "http://127.0.0.1:4790";

/**
 * Validates and normalizes a daemon base URL.
 * Requires a literal `http://` or `https://` scheme and non-empty host.
 * Rejects control characters, relative URLs, and non-HTTP schemes (`javascript:`, `file:`, etc.).
 * Strips userinfo, query string, fragment, and trailing slashes.
 */
export function validateServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
}

/**
 * Normalizes a daemon base URL into a stable, credential-free account/storage key.
 * Falls back to safe lowercased stripping for malformed legacy strings.
 */
export function normalizeServerUrl(raw: string): string {
  const valid = validateServerUrl(raw);
  if (valid) return valid;
  const trimmed = raw.trim();
  if (!trimmed) return LOOPBACK_DEFAULT_URL;
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return (trimmed.split(/[?#]/)[0] ?? trimmed).replace(/\/+$/, "").toLowerCase();
  }
}

const SHORT_MACHINE_SUFFIXES = [".ts.net", ".local", ".lan", ".home.arpa", ".localdomain"] as const;

const IPV4_HOSTNAME_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isLoopbackHostname(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

function isIpLiteral(host: string): boolean {
  return IPV4_HOSTNAME_RE.test(host) || host.includes(":") || host.startsWith("[");
}

function shortenHostname(rawHostname: string): string {
  const host = normalizeHostname(rawHostname);
  if (!host) return "";
  if (isLoopbackHostname(host)) return "Local";
  if (isIpLiteral(host)) return host;
  for (const suffix of SHORT_MACHINE_SUFFIXES) {
    if (host.endsWith(suffix)) {
      const firstLabel = host.split(".")[0] ?? "";
      if (firstLabel) return firstLabel;
    }
  }
  return host;
}

/**
 * Derives a concise, human-readable default display name from a server URL.
 * Shortens Tailscale MagicDNS (`*.ts.net`) and local/mDNS/LAN hostnames
 * (`*.local`, `*.lan`, `*.home.arpa`, `*.localdomain`) to their first DNS label,
 * maps loopback to `"Local"`, and preserves IPv4/IPv6 literals and public domains.
 */
export function deriveServerName(rawUrl: string): string {
  const normalized = normalizeServerUrl(rawUrl);
  try {
    const parsed = new URL(normalized);
    return shortenHostname(parsed.hostname) || normalized || "Server";
  } catch {
    return normalized || "Server";
  }
}

function hasShortMachineSuffix(host: string): boolean {
  return SHORT_MACHINE_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && Boolean(host.split(".")[0]),
  );
}

/**
 * Returns the clean display name for a saved server profile without mutating
 * explicit custom nicknames. Only shortens `profile.name` when it is blank or
 * matches a legacy auto-derived hostname/host/URL that actually shortens
 * (`*.ts.net`, `*.local`, `*.lan`, `*.home.arpa`, `*.localdomain`, or loopback).
 * Intentional custom nicknames/casing (e.g. `"BOX"`, `"Box."`, `"Box:4790"`,
 * `"Work Box"`) are preserved verbatim.
 */
export function formatServerDisplayName(profile: Pick<SavedServerProfile, "name" | "url">): string {
  const trimmedName = profile.name.trim();
  const derived = deriveServerName(profile.url);
  if (!trimmedName) return derived;

  const lowerName = normalizeHostname(trimmedName);
  const normalizedUrl = normalizeServerUrl(profile.url);
  try {
    const parsed = new URL(normalizedUrl);
    const rawHostname = normalizeHostname(parsed.hostname);
    const rawHost = parsed.host.toLowerCase();
    const rawUrlNorm = normalizeHostname(normalizedUrl);
    if (isLoopbackHostname(rawHostname)) {
      if (trimmedName === rawHostname || trimmedName === rawHost || trimmedName === rawUrlNorm) {
        return derived;
      }
      return trimmedName;
    }
    if (
      hasShortMachineSuffix(rawHostname) &&
      (lowerName === rawHostname || lowerName === rawHost || lowerName === rawUrlNorm)
    ) {
      return derived;
    }
  } catch {
    return trimmedName;
  }
  return trimmedName;
}

/** Generates a collision-resistant server profile ID. */
export function createServerId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `srv_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `srv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Creates the default local loopback server profile. */
export function createDefaultLocalProfile(url = LOOPBACK_DEFAULT_URL): SavedServerProfile {
  const normalized = validateServerUrl(url) ?? LOOPBACK_DEFAULT_URL;
  return {
    id: LOCAL_SERVER_ID,
    name: deriveServerName(normalized),
    url: normalized,
  };
}

function isValidProfileRecord(value: unknown): value is SavedServerProfile {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    v.id.trim().length > 0 &&
    typeof v.name === "string" &&
    v.name.trim().length > 0 &&
    typeof v.url === "string" &&
    validateServerUrl(v.url) !== null
  );
}

/**
 * Migrates legacy single-server `prefs` (`serverUrl`, `recentHosts`, `lastSeenSeq`)
 * into a clean, deduplicated `savedServers` list and `activeServerId` with zero data loss
 * and zero hardcoded personal hostnames.
 */
export function migrateSavedServers(
  raw: {
    savedServers?: unknown;
    activeServerId?: unknown;
    serverUrl?: unknown;
    recentHosts?: unknown;
    lastSeenSeq?: unknown;
  },
  defaultUrl = LOOPBACK_DEFAULT_URL,
): { savedServers: SavedServerProfile[]; activeServerId: string } {
  const fallbackUrl = validateServerUrl(defaultUrl) ?? LOOPBACK_DEFAULT_URL;
  const result: SavedServerProfile[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();

  const pushProfile = (profile: SavedServerProfile) => {
    const normUrl = validateServerUrl(profile.url);
    if (!normUrl || seenUrls.has(normUrl)) return;
    let id = profile.id.trim();
    if (!id || seenIds.has(id)) {
      id = createServerId();
    }
    seenUrls.add(normUrl);
    seenIds.add(id);
    result.push({
      id,
      name: profile.name.trim() || deriveServerName(normUrl),
      url: normUrl,
      ...(typeof profile.lastConnectedAt === "string" && profile.lastConnectedAt
        ? { lastConnectedAt: profile.lastConnectedAt }
        : {}),
      ...(typeof profile.lastSeenSeq === "number" && Number.isFinite(profile.lastSeenSeq)
        ? { lastSeenSeq: Math.max(0, Math.floor(profile.lastSeenSeq)) }
        : {}),
    });
  };

  const explicitSavedUrls = new Set<string>();
  if (Array.isArray(raw.savedServers)) {
    for (const item of raw.savedServers) {
      if (isValidProfileRecord(item)) {
        const norm = validateServerUrl(item.url);
        if (norm) explicitSavedUrls.add(norm);
        pushProfile(item);
      }
    }
  }

  // Migrate legacy active serverUrl if not already represented.
  const legacyUrl = typeof raw.serverUrl === "string" ? validateServerUrl(raw.serverUrl) : null;
  const effectiveActiveUrl = legacyUrl ?? fallbackUrl;
  const legacyUrlWasAdded = legacyUrl !== null && !explicitSavedUrls.has(legacyUrl);
  const legacyLastSeen =
    typeof raw.lastSeenSeq === "number" && Number.isFinite(raw.lastSeenSeq)
      ? Math.max(0, Math.floor(raw.lastSeenSeq))
      : undefined;

  if (!seenUrls.has(effectiveActiveUrl)) {
    const isLocal =
      effectiveActiveUrl === fallbackUrl || effectiveActiveUrl === LOOPBACK_DEFAULT_URL;
    pushProfile({
      id: isLocal ? LOCAL_SERVER_ID : createServerId(),
      name: deriveServerName(effectiveActiveUrl),
      url: effectiveActiveUrl,
      ...(legacyLastSeen !== undefined ? { lastSeenSeq: legacyLastSeen } : {}),
    });
  }

  // Migrate legacy recentHosts array without losing saved endpoints.
  if (Array.isArray(raw.recentHosts)) {
    for (const entry of raw.recentHosts) {
      if (typeof entry !== "string") continue;
      const norm = validateServerUrl(entry);
      if (!norm || seenUrls.has(norm)) continue;
      pushProfile({
        id: createServerId(),
        name: deriveServerName(norm),
        url: norm,
      });
    }
  }

  if (result.length === 0) {
    result.push(createDefaultLocalProfile(fallbackUrl));
  }

  const rawActiveId = typeof raw.activeServerId === "string" ? raw.activeServerId.trim() : "";
  const activeMatch =
    (legacyUrlWasAdded ? result.find((p) => p.url === effectiveActiveUrl) : undefined) ??
    result.find((p) => p.id === rawActiveId) ??
    result.find((p) => p.url === effectiveActiveUrl) ??
    result[0]!;

  return {
    savedServers: result,
    activeServerId: activeMatch.id,
  };
}

/**
 * Adds or updates a server profile in `profiles`.
 * Returns the updated list and the saved profile (rejecting invalid URLs).
 */
export function upsertServerProfile(
  profiles: readonly SavedServerProfile[],
  input: { id?: string; name: string; url: string; lastConnectedAt?: string; lastSeenSeq?: number },
): { profiles: SavedServerProfile[]; saved: SavedServerProfile } | { error: string } {
  const normalizedUrl = validateServerUrl(input.url);
  if (!normalizedUrl) {
    return { error: "Server URL must start with http:// or https:// and include a host." };
  }
  const cleanName = input.name.trim() || deriveServerName(normalizedUrl);
  const existingById = input.id ? profiles.find((p) => p.id === input.id) : undefined;
  const duplicateByUrl = profiles.find((p) => p.url === normalizedUrl && p.id !== existingById?.id);
  if (duplicateByUrl) {
    // Update the matching profile instead of duplicating the same URL.
    const saved: SavedServerProfile = {
      ...duplicateByUrl,
      name: cleanName,
      url: normalizedUrl,
      ...(input.lastConnectedAt !== undefined ? { lastConnectedAt: input.lastConnectedAt } : {}),
      ...(input.lastSeenSeq !== undefined ? { lastSeenSeq: input.lastSeenSeq } : {}),
    };
    return {
      profiles: profiles.map((p) => (p.id === duplicateByUrl.id ? saved : p)),
      saved,
    };
  }
  if (existingById) {
    const saved: SavedServerProfile = {
      ...existingById,
      name: cleanName,
      url: normalizedUrl,
      ...(input.lastConnectedAt !== undefined ? { lastConnectedAt: input.lastConnectedAt } : {}),
      ...(input.lastSeenSeq !== undefined ? { lastSeenSeq: input.lastSeenSeq } : {}),
    };
    return {
      profiles: profiles.map((p) => (p.id === existingById.id ? saved : p)),
      saved,
    };
  }
  const saved: SavedServerProfile = {
    id: input.id?.trim() || createServerId(),
    name: cleanName,
    url: normalizedUrl,
    ...(input.lastConnectedAt !== undefined ? { lastConnectedAt: input.lastConnectedAt } : {}),
    ...(input.lastSeenSeq !== undefined ? { lastSeenSeq: input.lastSeenSeq } : {}),
  };
  return {
    profiles: [...profiles, saved],
    saved,
  };
}

/** Removes a server profile by ID and returns a safe next active server ID. */
export function removeServerProfile(
  profiles: readonly SavedServerProfile[],
  activeServerId: string,
  removeId: string,
  fallbackUrl = LOOPBACK_DEFAULT_URL,
): {
  profiles: SavedServerProfile[];
  activeServerId: string;
  removed: SavedServerProfile | null;
  activeChanged: boolean;
} {
  const removed = profiles.find((p) => p.id === removeId) ?? null;
  if (!removed) {
    return {
      profiles: [...profiles],
      activeServerId,
      removed: null,
      activeChanged: false,
    };
  }
  const remaining = profiles.filter((p) => p.id !== removeId);
  const finalList = remaining.length > 0 ? remaining : [createDefaultLocalProfile(fallbackUrl)];
  const activeChanged = activeServerId === removeId;
  const nextActiveId = activeChanged ? finalList[0]!.id : activeServerId;
  return {
    profiles: finalList,
    activeServerId: nextActiveId,
    removed,
    activeChanged,
  };
}

/** Updates `lastSeenSeq` and optionally `lastConnectedAt` for one profile. */
export function touchServerProfile(
  profiles: readonly SavedServerProfile[],
  id: string,
  patch: { lastSeenSeq?: number; lastConnectedAt?: string },
): SavedServerProfile[] {
  return profiles.map((p) => {
    if (p.id !== id) return p;
    return {
      ...p,
      ...(patch.lastSeenSeq !== undefined
        ? { lastSeenSeq: Math.max(0, Math.floor(patch.lastSeenSeq)) }
        : {}),
      ...(patch.lastConnectedAt !== undefined ? { lastConnectedAt: patch.lastConnectedAt } : {}),
    };
  });
}

// ----- isolated per-server credential storage --------------------------------

function readBrowserTokenMap(): Record<string, string> {
  if (isEmbedRequest()) return {};
  try {
    const raw = localStorage.getItem(SERVER_TOKENS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeBrowserTokenMap(map: Record<string, string>): void {
  if (isEmbedRequest()) return;
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(SERVER_TOKENS_STORAGE_KEY);
    } else {
      localStorage.setItem(SERVER_TOKENS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Storage may be unavailable in private browsing contexts.
  }
}

export interface ServerSecretOptions {
  tauriRuntime?: boolean;
  bridge?: SecretBridge;
}

/** Loads ONLY the bearer token belonging to `(profileId, url)`. Never falls back to another server. */
export async function loadServerToken(
  profileId: string,
  url: string,
  options: ServerSecretOptions = {},
): Promise<string> {
  if (isEmbedRequest()) return "";
  const tauriRuntime = options.tauriRuntime ?? isTauri();
  if (tauriRuntime) {
    const bridge = options.bridge ?? defaultSecretBridge;
    const account = normalizeServerUrl(url);
    try {
      return (await bridge.get(account))?.trim() ?? "";
    } catch {
      return "";
    }
  }
  const map = readBrowserTokenMap();
  return map[profileId] ?? "";
}

/** Stores or clears the bearer token strictly for `(profileId, url)`. Never logs the token. */
export async function saveServerToken(
  profileId: string,
  url: string,
  token: string,
  options: ServerSecretOptions = {},
): Promise<void> {
  if (isEmbedRequest()) return;
  const cleanToken = token.trim();
  const tauriRuntime = options.tauriRuntime ?? isTauri();
  if (tauriRuntime) {
    const bridge = options.bridge ?? defaultSecretBridge;
    const account = normalizeServerUrl(url);
    if (cleanToken) {
      await bridge.set(account, cleanToken);
    } else {
      await bridge.delete(account);
    }
    return;
  }
  const map = readBrowserTokenMap();
  if (cleanToken) {
    map[profileId] = cleanToken;
  } else {
    delete map[profileId];
  }
  writeBrowserTokenMap(map);
}

/**
 * Scrubs the bearer token slot for `(profileId, url)` completely.
 * Propagates Tauri Keychain deletion errors so callers never report false success
 * when a credential remains stored.
 */
export async function deleteServerToken(
  profileId: string,
  url: string,
  options: ServerSecretOptions = {},
): Promise<void> {
  if (isEmbedRequest()) return;
  const tauriRuntime = options.tauriRuntime ?? isTauri();
  if (tauriRuntime) {
    const bridge = options.bridge ?? defaultSecretBridge;
    const account = normalizeServerUrl(url);
    await bridge.delete(account);
    return;
  }
  const map = readBrowserTokenMap();
  if (profileId in map) {
    delete map[profileId];
    writeBrowserTokenMap(map);
  }
}

/**
 * Migrates any legacy single `token` from browser prefs into the isolated
 * per-server token map under `activeServerId` once, leaving zero plaintext token
 * inside `pitchfork.desktop.prefs`.
 */
export function migrateBrowserLegacyToken(activeServerId: string, legacyToken: string): void {
  if (isEmbedRequest()) return;
  const clean = legacyToken.trim();
  if (!clean) return;
  const map = readBrowserTokenMap();
  if (!map[activeServerId]) {
    map[activeServerId] = clean;
    writeBrowserTokenMap(map);
  }
}
