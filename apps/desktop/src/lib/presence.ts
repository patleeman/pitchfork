// Lightweight client presence tracker and proactive Hybrid `::next` pill store.
// Kept in its own store so keystrokes and idle resets never re-render the Main transcript.

import { api, notify } from "./app";
import { createStore } from "./store";
import type {
  ClientActivityReport,
  ClientPresenceReport,
  ClientPresenceResponse,
  ProactiveMonologuePill,
  ProactivePillDismissReason,
} from "./types";

export const DEFAULT_PRESENCE_INTERVAL_MS = 18_000;
export const TYPING_COOLDOWN_MS = 4_000;
const POINTER_MOVE_THROTTLE_MS = 1_000;
const ACTIVITY_THROTTLE_MS = 3_000;
const CLIENT_ID = "pitchfork-desktop";

export interface AttentionState {
  pill: ProactiveMonologuePill | null;
  presentAndIdle: boolean;
  isTyping: boolean;
  isDictating: boolean;
  actingId: string | null;
}

export const attentionStore = createStore<AttentionState>({
  pill: null,
  presentAndIdle: false,
  isTyping: false,
  isDictating: false,
  actingId: null,
});

let pillGeneration = 0;
const inFlightPillIds = new Set<string>();
const settledPillIds = new Set<string>();

export function getProactivePillGeneration(): number {
  return pillGeneration;
}

export function resetAttentionState(): void {
  pillGeneration += 1;
  inFlightPillIds.clear();
  settledPillIds.clear();
  clearTypingTimers();
  attentionStore.set({
    pill: null,
    presentAndIdle: false,
    isTyping: false,
    isDictating: false,
    actingId: null,
  });
}

export function setProactivePill(
  pill: ProactiveMonologuePill | null,
  presentAndIdle?: boolean,
  expectedGeneration?: number,
): void {
  if (expectedGeneration !== undefined && expectedGeneration !== pillGeneration) {
    // Drop stale async poll/presence responses so they never resurrect dismissed pills
    // or clobber newer WS updates.
    return;
  }
  if (pill && (inFlightPillIds.has(pill.id) || settledPillIds.has(pill.id))) {
    if (presentAndIdle !== undefined) {
      attentionStore.set({ presentAndIdle });
    }
    return;
  }
  const prev = attentionStore.get().pill;
  const pillChanged =
    (prev?.id ?? null) !== (pill?.id ?? null) ||
    (prev?.status ?? null) !== (pill?.status ?? null) ||
    (prev?.surfacedAt ?? null) !== (pill?.surfacedAt ?? null);
  if (expectedGeneration === undefined || pillChanged) {
    pillGeneration += 1;
  }
  attentionStore.set((s) => ({
    pill,
    ...(presentAndIdle !== undefined ? { presentAndIdle } : {}),
    ...(s.actingId && (!pill || pill.id !== s.actingId) ? { actingId: null } : {}),
  }));
}

export async function actOnProactivePill(
  pill: ProactiveMonologuePill,
  action: "act" | "dismiss" | ProactivePillDismissReason,
  onAccepted?: (prompt: string) => void,
): Promise<boolean> {
  const prevPill = attentionStore.get().pill;
  const actionGen = ++pillGeneration;
  inFlightPillIds.add(pill.id);
  attentionStore.set({ pill: null, actingId: pill.id });
  try {
    await api().actProactiveAttention({
      id: pill.id,
      action,
      reason:
        action === "not_relevant"
          ? "not_relevant"
          : action === "act" || action === "acted"
            ? "acted"
            : "not_now",
    });
    inFlightPillIds.delete(pill.id);
    settledPillIds.add(pill.id);
    attentionStore.set((s) => (s.actingId === pill.id ? { actingId: null } : s));
    if ((action === "act" || action === "acted") && onAccepted) {
      onAccepted(pill.prompt);
    }
    return true;
  } catch (err) {
    inFlightPillIds.delete(pill.id);
    // Roll back visibility only if no newer pill or action arrived while in flight.
    attentionStore.set((s) => ({
      ...(s.pill === null && pillGeneration === actionGen ? { pill: prevPill } : {}),
      ...(s.actingId === pill.id ? { actingId: null } : {}),
    }));
    notify(err instanceof Error ? err.message : "Could not update proactive suggestion", "error");
    return false;
  }
}

let typingTimer: ReturnType<typeof setTimeout> | null = null;
let lastActivitySendAt = 0;

function sendTypingActivity(state: ClientActivityReport["state"]): void {
  if (typeof api !== "function") return;
  try {
    void api()
      .postClientActivity({
        clientId: CLIENT_ID,
        state,
        surface: "composer",
      })
      .catch(() => {
        // Presence/activity heartbeats are best-effort.
      });
  } catch (err) {
    // Client not initialized yet in isolated unit tests.
    console.debug("sendTypingActivity skipped:", err);
  }
}

/**
 * Records recent composer input activity. Keeps `attentionStore.isTyping` true
 * for `TYPING_COOLDOWN_MS` after the last keystroke and notifies the daemon
 * (throttled) so proactive pill surfacing pauses while composing.
 */
export function recordComposerTyping(active: boolean, nowMs = Date.now()): void {
  if (typingTimer) {
    clearTimeout(typingTimer);
    typingTimer = null;
  }
  const prev = attentionStore.get().isTyping;
  if (!active) {
    if (prev) {
      attentionStore.set({ isTyping: false });
      if (!attentionStore.get().isDictating) {
        lastActivitySendAt = nowMs;
        sendTypingActivity("idle");
      }
    }
    return;
  }
  if (!prev) {
    attentionStore.set({ isTyping: true });
  }
  if (!prev || nowMs - lastActivitySendAt >= ACTIVITY_THROTTLE_MS) {
    lastActivitySendAt = nowMs;
    sendTypingActivity("typing");
  }
  typingTimer = setTimeout(() => {
    typingTimer = null;
    if (attentionStore.get().isTyping) {
      attentionStore.set({ isTyping: false });
      if (!attentionStore.get().isDictating) {
        lastActivitySendAt = Date.now();
        sendTypingActivity("idle");
      }
    }
  }, TYPING_COOLDOWN_MS);
}

export function recordComposerDictating(active: boolean, nowMs = Date.now()): void {
  const prev = attentionStore.get().isDictating;
  if (prev === active) return;
  attentionStore.set({ isDictating: active });
  if (active) {
    lastActivitySendAt = nowMs;
    sendTypingActivity("typing");
  } else if (!attentionStore.get().isTyping) {
    lastActivitySendAt = nowMs;
    sendTypingActivity("idle");
  }
}

/** Resets typing/dictating timers (useful for unmount cleanup and unit tests). */
export function clearTypingTimers(): void {
  if (typingTimer) {
    clearTimeout(typingTimer);
    typingTimer = null;
  }
  lastActivitySendAt = 0;
}

export interface PresenceSnapshotInput {
  visibilityState: string;
  hasFocus: boolean;
  lastActivityMs: number;
  nowMs: number;
}

export function computePresenceSnapshot(input: PresenceSnapshotInput): ClientPresenceReport {
  const appFocused = input.visibilityState === "visible" && input.hasFocus;
  const clientIdleMs = Math.max(0, Math.round(input.nowMs - input.lastActivityMs));
  return {
    appFocused,
    clientIdleMs,
    at: new Date(input.nowMs).toISOString(),
  };
}

export interface PresenceTrackerOptions {
  sendPresence: (body: ClientPresenceReport) => Promise<ClientPresenceResponse | null | undefined>;
  captureGeneration?: () => number;
  onPresenceResponse?: (res: ClientPresenceResponse, generation?: number) => void;
  intervalMs?: number;
  now?: () => number;
  win?: Pick<Window, "addEventListener" | "removeEventListener">;
  doc?: Pick<Document, "visibilityState" | "hasFocus" | "addEventListener" | "removeEventListener">;
}

/**
 * Starts lightweight presence heartbeats (immediate send, focus/blur transitions,
 * and periodic interval) and returns an unsubscribe cleanup function.
 */
export function startPresenceTracker(opts: PresenceTrackerOptions): () => void {
  const now = opts.now ?? (() => Date.now());
  const win = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  const doc = opts.doc ?? (typeof document !== "undefined" ? document : undefined);
  if (!win || !doc) return () => {};

  const intervalMs = opts.intervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS;
  let stopped = false;
  let lastActivityMs = now();
  let lastPointerMoveAt = 0;
  let inFlight = false;
  let pendingFlush = false;

  const markActivity = () => {
    lastActivityMs = now();
  };

  const handlePointerMove = () => {
    const t = now();
    if (t - lastPointerMoveAt < POINTER_MOVE_THROTTLE_MS) return;
    lastPointerMoveAt = t;
    lastActivityMs = t;
  };

  const flush = () => {
    if (stopped) return;
    if (inFlight) {
      pendingFlush = true;
      return;
    }
    const body = computePresenceSnapshot({
      visibilityState: doc.visibilityState,
      hasFocus: typeof doc.hasFocus === "function" ? doc.hasFocus() : true,
      lastActivityMs,
      nowMs: now(),
    });
    inFlight = true;
    pendingFlush = false;
    const reqGen = opts.captureGeneration?.();
    let promise: Promise<ClientPresenceResponse | null | undefined>;
    try {
      promise = Promise.resolve(opts.sendPresence(body));
    } catch {
      inFlight = false;
      return;
    }
    void promise
      .then((res) => {
        if (stopped || !res) return;
        opts.onPresenceResponse?.(res, reqGen);
      })
      .catch(() => {
        // Never flood errors while offline or reconnecting.
      })
      .finally(() => {
        inFlight = false;
        if (pendingFlush && !stopped) {
          pendingFlush = false;
          flush();
        }
      });
  };

  const handleFocus = () => {
    markActivity();
    flush();
  };

  const handleBlur = () => {
    flush();
  };

  const handleVisibility = () => {
    if (doc.visibilityState === "visible") markActivity();
    flush();
  };

  win.addEventListener("pointerdown", markActivity, { passive: true });
  win.addEventListener("pointermove", handlePointerMove, { passive: true });
  win.addEventListener("keydown", markActivity, { passive: true });
  win.addEventListener("scroll", markActivity, { passive: true, capture: true });
  win.addEventListener("focus", handleFocus);
  win.addEventListener("blur", handleBlur);
  doc.addEventListener("visibilitychange", handleVisibility);

  flush();
  const timer = setInterval(flush, intervalMs);

  return () => {
    stopped = true;
    clearInterval(timer);
    win.removeEventListener("pointerdown", markActivity);
    win.removeEventListener("pointermove", handlePointerMove);
    win.removeEventListener("keydown", markActivity);
    win.removeEventListener("scroll", markActivity, true);
    win.removeEventListener("focus", handleFocus);
    win.removeEventListener("blur", handleBlur);
    doc.removeEventListener("visibilitychange", handleVisibility);
  };
}
