// Hot-swappable Desktop UI bundle sync state, idle/draft safety guards,
// and seamless Workbench/tab state preservation across live reloads.

import type { ReviewNote } from "./api";
import { draftDocKeyForOwner, draftKeyForOwner, readDraft, threadDraftKey } from "./composer-draft";
import { isEmbedRequest } from "./embed";
import {
  applyDesktopBundle,
  cancelDesktopBundleApply,
  clearStagedDesktopBundle,
  confirmDesktopBundleReady,
  getDesktopBundleState,
  syncDesktopBundle,
} from "./native";
import type { BenchSide } from "./prefs";
import { createStore } from "./store";
import { isTauri } from "./transport";

export const RELOAD_STATE_STORAGE_KEY = "pitchfork.desktop.reload-state";
export const AUTO_RELOAD_IDLE_MS = 60_000;

export type UiBundleStatus = "idle" | "syncing" | "ready" | "error";

export interface UiBundleState {
  status: UiBundleStatus;
  activeHash: string | null;
  readyHash: string | null;
  builtAt: string | null;
  dismissedHash: string | null;
  usingCached: boolean;
  error: string | null;
}

export const uiBundleStore = createStore<UiBundleState>({
  status: "idle",
  activeHash: null,
  readyHash: null,
  builtAt: null,
  dismissedHash: null,
  usingCached: false,
  error: null,
});

export interface ReloadUiSnapshot {
  bench: "closed" | "docked" | "full";
  side: BenchSide;
  tabs: { id: string; kind: string; title: string; ref?: string; systemSlot?: boolean }[];
  activeTab: string | null;
  mainSurface: "main" | "library" | "wiki";
  mainViewMode: "chat" | "ledger";
  topicFilters: string[];
  branchId: string | null;
  settingsSection: string | null;
  drafts: ReviewNote[];
}

export interface AutoReloadGuardInput {
  isIdle: boolean;
  isTyping: boolean;
  isDictating: boolean;
  hasUnsentDraft: boolean;
  hasInputFocus: boolean;
  hasStreamingTurn: boolean;
}

/** Pure safety gate: auto-reload only when the user is genuinely idle with zero unsent work. */
export function canAutoReloadBundle(input: AutoReloadGuardInput): boolean {
  return (
    input.isIdle &&
    !input.isTyping &&
    !input.isDictating &&
    !input.hasUnsentDraft &&
    !input.hasInputFocus &&
    !input.hasStreamingTurn
  );
}

/** Returns true when any Main or active thread composer holds unsent text, pills, or attachments. */
export function hasUnsentComposerDraft(options: {
  branchId: string | null;
  attachmentCount: number;
  hasReplyTarget: boolean;
  reviewDraftCount: number;
  storage?: Storage | null;
}): boolean {
  if (options.attachmentCount > 0 || options.hasReplyTarget || options.reviewDraftCount > 0) {
    return true;
  }
  const storage =
    options.storage !== undefined
      ? options.storage
      : isEmbedRequest() || typeof localStorage === "undefined"
        ? null
        : localStorage;
  if (!storage) return false;
  const checks = [
    readDraft(draftKeyForOwner("main"), storage),
    readDraft(draftDocKeyForOwner("main"), storage),
    ...(options.branchId ? [readDraft(threadDraftKey(options.branchId), storage)] : []),
  ];
  return checks.some((raw) => raw.trim().length > 0 && raw.trim() !== "[]");
}

function safeSessionStorage(): Storage | null {
  if (isEmbedRequest()) return null;
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Returns a human-readable warning when a manual reload would lose volatile work. */
export function getManualReloadRisk(options: {
  isDictating: boolean;
  attachmentCount: number;
}): string | null {
  if (options.isDictating && options.attachmentCount > 0) {
    return "Dictation and unsent attachments will be cleared";
  }
  if (options.isDictating) {
    return "Active dictation will stop";
  }
  if (options.attachmentCount > 0) {
    return options.attachmentCount === 1
      ? "1 unsent attachment will be cleared"
      : `${options.attachmentCount} unsent attachments will be cleared`;
  }
  return null;
}

export function saveReloadUiState(
  snapshot: ReloadUiSnapshot,
  storage: Storage | null = safeSessionStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(RELOAD_STATE_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch (err) {
    console.debug("saveReloadUiState failed:", err);
    return false;
  }
}

export function consumeReloadUiState(
  storage: Storage | null = safeSessionStorage(),
): ReloadUiSnapshot | null {
  try {
    const raw = storage?.getItem(RELOAD_STATE_STORAGE_KEY);
    if (!raw) return null;
    storage?.removeItem(RELOAD_STATE_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<ReloadUiSnapshot>;
    if (!parsed || typeof parsed !== "object") return null;
    const bench =
      parsed.bench === "docked" || parsed.bench === "full" || parsed.bench === "closed"
        ? parsed.bench
        : "closed";
    const side: BenchSide = parsed.side === "left" ? "left" : "right";
    const mainSurface =
      parsed.mainSurface === "library" || parsed.mainSurface === "wiki"
        ? parsed.mainSurface
        : "main";
    const mainViewMode = parsed.mainViewMode === "ledger" ? "ledger" : "chat";
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs.filter(
          (t): t is ReloadUiSnapshot["tabs"][number] =>
            Boolean(t) &&
            typeof t.id === "string" &&
            typeof t.kind === "string" &&
            typeof t.title === "string",
        )
      : [];
    const topicFilters = Array.isArray(parsed.topicFilters)
      ? parsed.topicFilters.filter((id): id is string => typeof id === "string")
      : [];
    return {
      bench,
      side,
      tabs,
      activeTab: typeof parsed.activeTab === "string" ? parsed.activeTab : null,
      mainSurface,
      mainViewMode,
      topicFilters,
      branchId: typeof parsed.branchId === "string" ? parsed.branchId : null,
      settingsSection: typeof parsed.settingsSection === "string" ? parsed.settingsSection : null,
      drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
    };
  } catch {
    try {
      storage?.removeItem(RELOAD_STATE_STORAGE_KEY);
    } catch (err) {
      console.debug("consumeReloadUiState cleanup skipped:", err);
    }
    return null;
  }
}

export function dismissDesktopBundleUpdate(hash?: string): void {
  const cur = uiBundleStore.get();
  const target = hash ?? cur.readyHash;
  if (!target) return;
  uiBundleStore.set({ dismissedHash: target });
}

export interface SyncDesktopBundleOptions {
  onError?: (message: string) => void;
}

/** Identifies concrete transient transport errors that should log quietly without popping a toast. */
export function isTransientBundleSyncError(message: string): boolean {
  return /timed?\s*out|timeout|connection\s+(?:refused|reset|failed|aborted|closed)|unexpected\s+eof|broken\s+pipe|dns\s+(?:error|failed|lookup|resolution)|failed\s+to\s+lookup\s+address|could\s+not\s+resolve\s+host|no\s+such\s+host|\beai_again\b|\benotfound\b|network\s+is\s+unreachable|host\s+is\s+unreachable|failed\s+to\s+fetch|transport\s+error/i.test(
    message,
  );
}

interface PendingSyncEntry {
  serverUrl: string;
  token: string;
  gen: number;
  expectedHash?: string;
  clearStagedBeforeSync: boolean;
  requiredClearSeq: number;
  onError?: (message: string) => void;
}

let activeSyncToken: object | null = null;
let inFlightKey: string | null = null;
let pendingSync: PendingSyncEntry | null = null;
let lastServerRef: {
  serverUrl: string;
  token: string;
  onError?: (message: string) => void;
} | null = null;
let lastLoggedError: string | null = null;
let lastNotifiedError: string | null = null;
let nativeClearChain: Promise<void> = Promise.resolve();
let activeClearCount = 0;
let clearSeq = 0;
let lastClearError: { seq: number; message: string } | null = null;
// Monotonically increasing across resets and server switches so stale promises never mutate state.
let syncServerGen = 0;

function enqueueClearStagedBundle(): number {
  const seq = ++clearSeq;
  const runClear = async () => {
    try {
      await clearStagedDesktopBundle();
      if (lastClearError && lastClearError.seq <= seq) {
        lastClearError = null;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastClearError = { seq, message };
      console.warn("[ui-bundle] Failed to clear staged UI bundle:", message);
    } finally {
      activeClearCount = Math.max(0, activeClearCount - 1);
    }
  };
  const wasIdle = activeClearCount === 0;
  activeClearCount += 1;
  const next = wasIdle ? runClear() : nativeClearChain.then(runClear);
  nativeClearChain = next;
  return seq;
}

export function resetUiBundleState(): void {
  const hadPriorState =
    lastServerRef !== null ||
    activeSyncToken !== null ||
    activeClearCount > 0 ||
    lastClearError !== null ||
    uiBundleStore.get().readyHash !== null;
  syncServerGen += 1;
  pendingSync = null;
  lastServerRef = null;
  lastLoggedError = null;
  lastNotifiedError = null;
  // Keep `activeSyncToken` held while any native sync promise is still in flight so
  // the next sync queues behind it instead of launching overlapping native calls.
  uiBundleStore.set({
    status: "idle",
    activeHash: null,
    readyHash: null,
    builtAt: null,
    dismissedHash: null,
    usingCached: false,
    error: null,
  });
  if (hadPriorState && isTauri()) {
    enqueueClearStagedBundle();
  } else {
    lastClearError = null;
  }
}

export async function confirmBootedDesktopBundle(): Promise<void> {
  if (!isTauri()) return;
  try {
    const state = await getDesktopBundleState();
    if (!state) return;
    uiBundleStore.set({
      activeHash: state.activeHash,
      usingCached: state.usingCached,
      ...(state.stagedHash && state.stagedHash !== state.activeHash
        ? { status: "ready" as const, readyHash: state.stagedHash, builtAt: state.builtAt }
        : {}),
    });
    if (state.usingCached && state.activeHash && !state.confirmed) {
      await confirmDesktopBundleReady(state.activeHash);
    }
  } catch (err) {
    console.debug("confirmBootedDesktopBundle skipped:", err);
  }
}

export async function syncDesktopBundleFromServer(
  serverUrl: string,
  token: string,
  expectedHash?: string,
  options?: SyncDesktopBundleOptions,
): Promise<void> {
  return startDesktopBundleSync(serverUrl, token, expectedHash, options, false, 0);
}

async function startDesktopBundleSync(
  serverUrl: string,
  token: string,
  expectedHash: string | undefined,
  options: SyncDesktopBundleOptions | undefined,
  forceClearStaged: boolean,
  inheritedClearSeq: number,
): Promise<void> {
  const serverChanged =
    lastServerRef !== null &&
    (lastServerRef.serverUrl !== serverUrl || lastServerRef.token !== token);
  const onError = serverChanged ? options?.onError : (options?.onError ?? lastServerRef?.onError);
  let requiredClearSeq = inheritedClearSeq;
  if (serverChanged) {
    syncServerGen += 1;
    pendingSync = null;
    lastLoggedError = null;
    lastNotifiedError = null;
    uiBundleStore.set({
      readyHash: null,
      dismissedHash: null,
      error: null,
    });
    if (isTauri()) {
      requiredClearSeq = enqueueClearStagedBundle();
    }
  } else if (!forceClearStaged && activeClearCount === 0 && lastClearError !== null && isTauri()) {
    requiredClearSeq = enqueueClearStagedBundle();
  }
  const reqGen = syncServerGen;
  lastServerRef = { serverUrl, token, ...(onError ? { onError } : {}) };
  if (!isTauri()) return;
  const cur = uiBundleStore.get();
  if (
    !serverChanged &&
    expectedHash &&
    (expectedHash === cur.activeHash || expectedHash === cur.readyHash)
  ) {
    return;
  }
  const key = expectedHash ?? "__poll__";
  const shouldClearStaged =
    forceClearStaged || serverChanged || requiredClearSeq > 0 || activeClearCount > 0;
  if (activeSyncToken !== null) {
    // Always queue/coalesce polls (!expectedHash), server switches, and distinct target hashes.
    if (serverChanged || !expectedHash || expectedHash !== inFlightKey) {
      pendingSync = {
        serverUrl,
        token,
        gen: reqGen,
        ...(expectedHash ? { expectedHash } : {}),
        clearStagedBeforeSync: shouldClearStaged || Boolean(pendingSync?.clearStagedBeforeSync),
        requiredClearSeq: Math.max(requiredClearSeq, pendingSync?.requiredClearSeq ?? 0),
        ...(onError ? { onError } : {}),
      };
    }
    return;
  }
  const tokenObj = {};
  activeSyncToken = tokenObj;
  inFlightKey = key;
  uiBundleStore.set({ status: "syncing", error: null });
  try {
    // Drain the full FIFO clear chain so rapid A->B->C switches and stacked resets
    // always finish clearing before the latest server starts syncing.
    while (activeClearCount > 0) {
      await nativeClearChain;
    }
    if (reqGen !== syncServerGen) return;
    if (shouldClearStaged && lastClearError !== null) {
      throw new Error(`Failed to clear staged UI bundle: ${lastClearError.message}`);
    }
    const res = await syncDesktopBundle(serverUrl, token);
    if (reqGen !== syncServerGen) return;
    const latest = uiBundleStore.get();
    if (!res) {
      uiBundleStore.set({ status: latest.readyHash ? "ready" : "idle" });
      return;
    }
    if (res.status === "stale") {
      uiBundleStore.set({ status: latest.readyHash ? "ready" : "idle" });
      return;
    }
    lastLoggedError = null;
    lastNotifiedError = null;
    if (res.status === "ready" && res.hash) {
      uiBundleStore.set({
        status: "ready",
        readyHash: res.hash,
        activeHash: res.activeHash ?? latest.activeHash,
        builtAt: res.builtAt ?? null,
        error: null,
        ...(latest.dismissedHash && latest.dismissedHash !== res.hash
          ? { dismissedHash: null }
          : {}),
      });
    } else if (res.status === "up_to_date") {
      uiBundleStore.set({
        status: "idle",
        activeHash: res.activeHash ?? res.hash ?? latest.activeHash,
        readyHash: null,
        error: null,
      });
    } else {
      uiBundleStore.set({
        status: latest.readyHash ? "ready" : "idle",
        error: null,
      });
    }
  } catch (err) {
    if (reqGen !== syncServerGen) return;
    const latest = uiBundleStore.get();
    const message = err instanceof Error ? err.message : String(err);
    uiBundleStore.set({
      status: latest.readyHash ? "ready" : "error",
      error: message,
    });
    if (lastLoggedError !== message) {
      lastLoggedError = message;
      console.warn("[ui-bundle] Failed to sync UI bundle:", message);
    }
    if (!isTransientBundleSyncError(message) && lastNotifiedError !== message) {
      lastNotifiedError = message;
      onError?.(message);
    }
  } finally {
    if (activeSyncToken === tokenObj) {
      const queued = pendingSync;
      pendingSync = null;
      activeSyncToken = null;
      inFlightKey = null;
      if (queued && queued.gen === syncServerGen) {
        const next = uiBundleStore.get();
        const sameServer =
          lastServerRef?.serverUrl === queued.serverUrl && lastServerRef?.token === queued.token;
        const alreadyLoaded =
          sameServer &&
          Boolean(queued.expectedHash) &&
          (queued.expectedHash === next.activeHash || queued.expectedHash === next.readyHash);
        if (!alreadyLoaded) {
          void startDesktopBundleSync(
            queued.serverUrl,
            queued.token,
            queued.expectedHash,
            queued.onError ? { onError: queued.onError } : undefined,
            queued.clearStagedBeforeSync,
            queued.requiredClearSeq,
          );
        }
      }
    }
  }
}

export function handleDesktopBundleUpdated(hash: string, builtAt?: string | null): void {
  if (!hash) return;
  const cur = uiBundleStore.get();
  if (hash === cur.activeHash || hash === cur.readyHash) return;
  if (lastServerRef) {
    void syncDesktopBundleFromServer(
      lastServerRef.serverUrl,
      lastServerRef.token,
      hash,
      lastServerRef.onError ? { onError: lastServerRef.onError } : undefined,
    );
    return;
  }
  if (isTauri()) {
    uiBundleStore.set({ builtAt: builtAt ?? null });
  }
}

export interface ReloadBundleResult {
  reloaded: boolean;
  reason?: "persist_failed" | "aborted_unsafe";
}

export async function reloadIntoDesktopBundle(options: {
  hash: string;
  captureSnapshot: () => ReloadUiSnapshot;
  applyFn?: (hash: string) => Promise<unknown>;
  cancelApplyFn?: (hash: string) => Promise<unknown>;
  reloadFn?: () => void;
  shouldAbort?: () => boolean;
  storage?: Storage | null;
}): Promise<ReloadBundleResult> {
  if (options.shouldAbort?.()) {
    return { reloaded: false, reason: "aborted_unsafe" };
  }
  const persisted = saveReloadUiState(options.captureSnapshot(), options.storage);
  if (!persisted) {
    return { reloaded: false, reason: "persist_failed" };
  }
  const apply = options.applyFn ?? applyDesktopBundle;
  const cancelApply = options.cancelApplyFn ?? cancelDesktopBundleApply;
  if (isTauri() || options.applyFn) {
    await apply(options.hash);
  }
  // Re-check activity/dictation/attachments after async activation before reloading.
  if (options.shouldAbort?.()) {
    if (isTauri() || options.cancelApplyFn) {
      try {
        await cancelApply(options.hash);
      } catch (err) {
        console.debug("cancelApply after abort failed:", err);
      }
    }
    return { reloaded: false, reason: "aborted_unsafe" };
  }
  const reload =
    options.reloadFn ??
    (() => {
      if (typeof window !== "undefined") window.location.reload();
    });
  reload();
  return { reloaded: true };
}

export function hasFocusedEditableElement(): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return false;
  const tag = active.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return active.isContentEditable || active.getAttribute("contenteditable") === "true";
}

export function startDesktopBundleIdleWatcher(opts: {
  isUnsafe: (isIdleNow: boolean) => boolean;
  onAutoReload: (hash: string, isIdleNow: () => boolean) => void;
  idleMs?: number;
  pollMs?: number;
  now?: () => number;
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
}): () => void {
  const win = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  if (!win) return () => undefined;
  const now = opts.now ?? (() => Date.now());
  const idleMs = opts.idleMs ?? AUTO_RELOAD_IDLE_MS;
  const pollMs = opts.pollMs ?? 5_000;
  let lastActiveAt = now();
  let firedForHash: string | null = null;

  const isIdleNow = () => now() - lastActiveAt >= idleMs;

  const touch = () => {
    lastActiveAt = now();
  };

  win.addEventListener("pointerdown", touch, { passive: true });
  win.addEventListener("pointermove", touch, { passive: true });
  win.addEventListener("keydown", touch, { passive: true });
  win.addEventListener("scroll", touch, { passive: true, capture: true });

  const timer = setInterval(() => {
    const state = uiBundleStore.get();
    if (state.status !== "ready" || !state.readyHash) return;
    if (state.dismissedHash === state.readyHash) return;
    if (firedForHash === state.readyHash) return;
    if (!isIdleNow()) return;
    if (opts.isUnsafe(true)) return;
    firedForHash = state.readyHash;
    opts.onAutoReload(state.readyHash, isIdleNow);
  }, pollMs);

  return () => {
    clearInterval(timer);
    win.removeEventListener("pointerdown", touch);
    win.removeEventListener("pointermove", touch);
    win.removeEventListener("keydown", touch);
    win.removeEventListener("scroll", touch, true);
  };
}
