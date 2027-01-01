// Persistent desktop preferences (theme, daemon connection, Workbench side).
// Inside Tauri (Pitchfork.app), bearer tokens are stored in macOS Keychain and
// NEVER persisted to localStorage.

import { isEmbedRequest } from "./embed";
import { secretDeleteToken, secretGetToken, secretSetToken } from "./native";
import { DEFAULT_REACTIONS_PREFS, normalizeReactionsPrefs, type ReactionsPrefs } from "./reactions";
import {
  LOCAL_SERVER_ID,
  loadServerToken,
  migrateBrowserLegacyToken,
  migrateSavedServers,
  normalizeServerUrl,
  type SavedServerProfile,
  type SecretBridge,
  saveServerToken,
} from "./servers";
import { isTauri } from "./transport";

export type { ReactionsPrefs, SavedServerProfile, SecretBridge };

export type SolidThemeId = "mineral" | "mist" | "cobalt" | "spruce" | "alabaster";
export type SceneThemeId =
  | "miami-1985"
  | "event-horizon"
  | "grid"
  | "kyoto-garden"
  | "forest"
  | "aurora-fjord"
  | "tonights-sky"
  | "data-city"
  | "deep-sea";
export type ThemeId = SolidThemeId | SceneThemeId;
export type BenchSide = "right" | "left";

export interface AppearancePrefs {
  mode?: "dark" | "light";
  intensity?: number;
  glass?: number;
  motion?: number;
  effects?: {
    workers: boolean;
    finished: boolean;
    needsYou: boolean;
    error: boolean;
  };
  sceneOptions?: Record<string, Record<string, string>>;
}

export interface Prefs {
  theme: ThemeId;
  appearance?: AppearancePrefs;
  serverUrl: string;
  token: string;
  savedServers: SavedServerProfile[];
  activeServerId: string;
  benchSide: BenchSide;
  defaultProvider: string;
  defaultModel: string;
  lastSeenSeq: number;
  recentHosts: string[];
  reactions: ReactionsPrefs;
}

export const PREFS_STORAGE_KEY = "pitchfork.desktop.prefs";

/**
 * The default daemon URL. Builds can supply an optional `VITE_FKD_URL`
 * environment override; otherwise defaults to local loopback.
 */
export const LOOPBACK_URL = "http://127.0.0.1:4790";
export const DEFAULT_URL: string =
  (import.meta.env?.VITE_FKD_URL as string | undefined)?.trim() || LOOPBACK_URL;

export const DEFAULT_PREFS: Prefs = {
  theme: "mineral",
  serverUrl: DEFAULT_URL,
  token: "",
  savedServers: [{ id: LOCAL_SERVER_ID, name: "Local", url: DEFAULT_URL }],
  activeServerId: LOCAL_SERVER_ID,
  benchSide: "right",
  defaultProvider: "",
  defaultModel: "",
  lastSeenSeq: 0,
  recentHosts: [],
  reactions: { ...DEFAULT_REACTIONS_PREFS },
};

/**
 * Normalizes a daemon base URL into a stable, credential-free account/storage key.
 * Strips whitespace, trailing slashes, query/fragment, and any accidental userinfo.
 */
export function normalizeDaemonUrl(raw: string): string {
  return normalizeServerUrl(raw);
}

const defaultSecretBridge: SecretBridge = {
  get: secretGetToken,
  set: secretSetToken,
  delete: secretDeleteToken,
};

function readRawPrefs(): Partial<Prefs> {
  if (isEmbedRequest()) return {};
  try {
    return JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) ?? "{}") as Partial<Prefs>;
  } catch {
    return {};
  }
}

export function loadPrefs(tauriRuntime = isTauri()): Prefs {
  if (isEmbedRequest()) {
    return {
      ...DEFAULT_PREFS,
      savedServers: [{ id: LOCAL_SERVER_ID, name: "Local", url: DEFAULT_URL }],
      activeServerId: LOCAL_SERVER_ID,
      reactions: { ...DEFAULT_REACTIONS_PREFS },
    };
  }
  const raw = readRawPrefs();
  const recentHosts = Array.isArray(raw.recentHosts)
    ? raw.recentHosts.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    : [];
  const { savedServers, activeServerId } = migrateSavedServers(
    {
      savedServers: raw.savedServers,
      activeServerId: raw.activeServerId,
      serverUrl: raw.serverUrl,
      recentHosts,
      lastSeenSeq: raw.lastSeenSeq,
    },
    DEFAULT_URL,
  );
  const activeProfile = savedServers.find((p) => p.id === activeServerId) ?? savedServers[0]!;
  const merged: Prefs = {
    ...DEFAULT_PREFS,
    ...raw,
    savedServers,
    activeServerId,
    serverUrl: activeProfile.url,
    recentHosts,
    reactions: normalizeReactionsPrefs(raw.reactions),
  };
  // Never surface a plaintext localStorage token directly when running in Tauri;
  // hydratePrefsToken() migrates any legacy plaintext value into Keychain and scrubs it.
  if (tauriRuntime) {
    return { ...merged, token: "" };
  }
  // In browser mode, migrate any legacy single token into the isolated per-server map
  // and immediately scrub the duplicate plaintext copy from `pitchfork.desktop.prefs`.
  if (typeof raw.token === "string" && raw.token.trim().length > 0) {
    migrateBrowserLegacyToken(activeServerId, raw.token);
    savePrefs({ ...merged, token: "" }, false);
  }
  return { ...merged, token: "" };
}

export function addRecentHost(recentHosts: readonly string[], rawUrl: string): string[] {
  const normalized = normalizeDaemonUrl(rawUrl);
  if (!normalized || normalized === LOOPBACK_URL) return [...recentHosts];
  return [normalized, ...recentHosts.filter((u) => normalizeDaemonUrl(u) !== normalized)].slice(
    0,
    5,
  );
}

/**
 * Persists desktop preferences. Bearer tokens are NEVER stored inside
 * `pitchfork.desktop.prefs` — they live strictly in macOS Keychain (Tauri)
 * or the isolated per-profile `pitchfork.desktop.serverTokens` map (browser).
 */
export function savePrefs(prefs: Prefs, _tauriRuntime = isTauri()): void {
  if (isEmbedRequest()) return;
  try {
    const toStore: Prefs = { ...prefs, token: "" };
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(toStore));
  } catch {
    // Storage can be unavailable in private contexts; prefs then last for the session.
  }
}

/**
 * Loads the bearer token for `serverUrl`. Inside Tauri, migrates any legacy plaintext
 * `token` from `localStorage` into macOS Keychain and scrubs it from `localStorage`.
 * In browser mode, reads strictly from the isolated per-profile token map.
 */
export async function hydratePrefsToken(
  prefs: Prefs,
  options: { tauriRuntime?: boolean; bridge?: SecretBridge } = {},
): Promise<string> {
  const tauriRuntime = options.tauriRuntime ?? isTauri();
  if (isEmbedRequest()) return "";
  if (!tauriRuntime) {
    const raw = readRawPrefs();
    const legacyToken = typeof raw.token === "string" ? raw.token.trim() : "";
    if (legacyToken) {
      migrateBrowserLegacyToken(prefs.activeServerId, legacyToken);
      savePrefs({ ...prefs, token: "" }, false);
    }
    return loadServerToken(prefs.activeServerId, prefs.serverUrl, {
      tauriRuntime: false,
    });
  }

  const bridge = options.bridge ?? defaultSecretBridge;
  const account = normalizeDaemonUrl(prefs.serverUrl);
  const raw = readRawPrefs();
  const legacyToken = typeof raw.token === "string" ? raw.token.trim() : "";

  let keychainToken = "";
  try {
    keychainToken = (await bridge.get(account))?.trim() ?? "";
  } catch {
    keychainToken = "";
  }

  if (legacyToken) {
    if (!keychainToken) {
      try {
        await bridge.set(account, legacyToken);
        keychainToken = legacyToken;
        // Scrub legacy plaintext token from localStorage once Keychain has it.
        savePrefs({ ...prefs, token: "" }, true);
      } catch {
        // Keep in-memory token for this session without losing access; do not scrub if write failed.
        return legacyToken;
      }
    } else {
      // Keychain already holds a token; scrub the stale plaintext copy from localStorage.
      savePrefs({ ...prefs, token: "" }, true);
    }
  } else if (typeof raw.token === "string" && raw.token.length > 0) {
    savePrefs({ ...prefs, token: "" }, true);
  }

  return keychainToken;
}

/**
 * Persists a bearer token for `serverUrl`. Inside Tauri, writes to macOS Keychain
 * (or deletes when empty) and guarantees no token is written to `localStorage`.
 * In browser mode, writes strictly to the isolated per-server token map keyed by profile ID.
 */
export async function saveConnectionSecrets(
  prefs: Prefs,
  serverUrl: string,
  token: string,
  options: { tauriRuntime?: boolean; bridge?: SecretBridge; profileId?: string } = {},
): Promise<Prefs> {
  const tauriRuntime = options.tauriRuntime ?? isTauri();
  const nextUrl = serverUrl.trim() || LOOPBACK_URL;
  const nextToken = token.trim();
  const profileId = options.profileId ?? prefs.activeServerId;
  const nextPrefs: Prefs = { ...prefs, serverUrl: nextUrl, token: nextToken };

  if (tauriRuntime) {
    const bridge = options.bridge ?? defaultSecretBridge;
    const account = normalizeDaemonUrl(nextUrl);
    if (nextToken) {
      await bridge.set(account, nextToken);
    } else {
      await bridge.delete(account);
    }
    savePrefs({ ...nextPrefs, token: "" }, true);
    return nextPrefs;
  }

  await saveServerToken(profileId, nextUrl, nextToken, { tauriRuntime: false });
  savePrefs({ ...nextPrefs, token: "" }, false);
  return nextPrefs;
}
