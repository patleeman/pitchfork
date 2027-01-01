import { beforeEach, describe, expect, it, vi } from "vitest";
import { draftDocKeyForOwner, draftKeyForOwner, threadDraftKey } from "../src/lib/composer-draft";
import {
  canAutoReloadBundle,
  consumeReloadUiState,
  dismissDesktopBundleUpdate,
  getManualReloadRisk,
  hasUnsentComposerDraft,
  RELOAD_STATE_STORAGE_KEY,
  type ReloadUiSnapshot,
  reloadIntoDesktopBundle,
  resetUiBundleState,
  saveReloadUiState,
  startDesktopBundleIdleWatcher,
  uiBundleStore,
} from "../src/lib/ui-bundle";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

beforeEach(() => {
  resetUiBundleState();
});

describe("ui-bundle reload safety guards", () => {
  it("allows auto-reload only when idle with zero active drafting/dictation/streaming", () => {
    expect(
      canAutoReloadBundle({
        isIdle: true,
        isTyping: false,
        isDictating: false,
        hasUnsentDraft: false,
        hasInputFocus: false,
        hasStreamingTurn: false,
      }),
    ).toBe(true);

    expect(
      canAutoReloadBundle({
        isIdle: false,
        isTyping: false,
        isDictating: false,
        hasUnsentDraft: false,
        hasInputFocus: false,
        hasStreamingTurn: false,
      }),
    ).toBe(false);
    expect(
      canAutoReloadBundle({
        isIdle: true,
        isTyping: true,
        isDictating: false,
        hasUnsentDraft: false,
        hasInputFocus: false,
        hasStreamingTurn: false,
      }),
    ).toBe(false);
    expect(
      canAutoReloadBundle({
        isIdle: true,
        isTyping: false,
        isDictating: true,
        hasUnsentDraft: false,
        hasInputFocus: false,
        hasStreamingTurn: false,
      }),
    ).toBe(false);
    expect(
      canAutoReloadBundle({
        isIdle: true,
        isTyping: false,
        isDictating: false,
        hasUnsentDraft: true,
        hasInputFocus: false,
        hasStreamingTurn: false,
      }),
    ).toBe(false);
    expect(
      canAutoReloadBundle({
        isIdle: true,
        isTyping: false,
        isDictating: false,
        hasUnsentDraft: false,
        hasInputFocus: true,
        hasStreamingTurn: false,
      }),
    ).toBe(false);
    expect(
      canAutoReloadBundle({
        isIdle: true,
        isTyping: false,
        isDictating: false,
        hasUnsentDraft: false,
        hasInputFocus: false,
        hasStreamingTurn: true,
      }),
    ).toBe(false);
  });

  it("detects unsent composer text, pills, thread drafts, attachments, and reply targets", () => {
    const storage = createMemoryStorage();
    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(false);

    storage.setItem(draftKeyForOwner("main"), "draft text");
    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(true);

    storage.removeItem(draftKeyForOwner("main"));
    storage.setItem(draftDocKeyForOwner("main"), '[{"type":"pill"}]');
    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(true);

    // Empty serialized pill array does not block reload.
    storage.setItem(draftDocKeyForOwner("main"), "[]");
    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(false);

    storage.setItem(threadDraftKey("thr_123"), "branch draft");
    expect(
      hasUnsentComposerDraft({
        branchId: "thr_123",
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(true);

    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 1,
        hasReplyTarget: false,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(true);

    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: true,
        reviewDraftCount: 0,
        storage,
      }),
    ).toBe(true);

    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 2,
        storage,
      }),
    ).toBe(true);
  });

  it("saves, consumes once, and clears Workbench/tab state across reload", async () => {
    const storage = createMemoryStorage();
    const snapshot: ReloadUiSnapshot = {
      bench: "docked",
      side: "left",
      tabs: [{ id: "tab_1", kind: "wiki", title: "Root", ref: "/root.md" }],
      activeTab: "tab_1",
      mainSurface: "main",
      mainViewMode: "ledger",
      topicFilters: ["top_1"],
      branchId: "thr_abc",
      settingsSection: "daemon",
      drafts: [],
    };

    saveReloadUiState(snapshot, storage);
    expect(storage.getItem(RELOAD_STATE_STORAGE_KEY)).toBeTruthy();

    const restored = consumeReloadUiState(storage);
    expect(restored).toEqual(snapshot);
    // Consumed once so normal fresh launches start clean.
    expect(consumeReloadUiState(storage)).toBeNull();

    const applyFn = vi.fn(async () => undefined);
    const reloadFn = vi.fn();
    const res = await reloadIntoDesktopBundle({
      hash: "a".repeat(64),
      captureSnapshot: () => snapshot,
      applyFn,
      reloadFn,
      storage,
    });
    expect(res).toEqual({ reloaded: true });
    expect(applyFn).toHaveBeenCalledWith("a".repeat(64));
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(consumeReloadUiState(storage)).toEqual(snapshot);
  });

  it("aborts reload on snapshot persist failure and on post-apply activity race", async () => {
    const snapshot: ReloadUiSnapshot = {
      bench: "closed",
      side: "right",
      tabs: [],
      activeTab: null,
      mainSurface: "main",
      mainViewMode: "chat",
      topicFilters: [],
      branchId: null,
      settingsSection: null,
      drafts: [],
    };
    const throwingStorage = {
      ...createMemoryStorage(),
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    const applyFn1 = vi.fn(async () => undefined);
    const reloadFn1 = vi.fn();
    const persistFail = await reloadIntoDesktopBundle({
      hash: "b".repeat(64),
      captureSnapshot: () => snapshot,
      applyFn: applyFn1,
      reloadFn: reloadFn1,
      storage: throwingStorage,
    });
    expect(persistFail).toEqual({ reloaded: false, reason: "persist_failed" });
    expect(applyFn1).not.toHaveBeenCalled();
    expect(reloadFn1).not.toHaveBeenCalled();

    // Simulate user starting to dictate/type while async apply() is running.
    let becameUnsafe = false;
    const storage = createMemoryStorage();
    const cancelApplyFn = vi.fn(async () => undefined);
    const reloadFn2 = vi.fn();
    const raceAbort = await reloadIntoDesktopBundle({
      hash: "c".repeat(64),
      captureSnapshot: () => snapshot,
      applyFn: async () => {
        becameUnsafe = true;
      },
      cancelApplyFn,
      reloadFn: reloadFn2,
      shouldAbort: () => becameUnsafe,
      storage,
    });
    expect(raceAbort).toEqual({ reloaded: false, reason: "aborted_unsafe" });
    expect(cancelApplyFn).toHaveBeenCalledWith("c".repeat(64));
    expect(reloadFn2).not.toHaveBeenCalled();
  });

  it("flags manual reload risk for active dictation and unsent attachments", () => {
    expect(getManualReloadRisk({ isDictating: false, attachmentCount: 0 })).toBeNull();
    expect(getManualReloadRisk({ isDictating: true, attachmentCount: 0 })).toContain("dictation");
    expect(getManualReloadRisk({ isDictating: false, attachmentCount: 1 })).toContain(
      "1 unsent attachment",
    );
    expect(getManualReloadRisk({ isDictating: true, attachmentCount: 2 })).toContain(
      "Dictation and unsent attachments",
    );
  });

  it("tracks dismissed hash cleanly in uiBundleStore", () => {
    const h1 = "1".repeat(64);
    uiBundleStore.set({ status: "ready", readyHash: h1, dismissedHash: null });
    dismissDesktopBundleUpdate(h1);
    expect(uiBundleStore.get().dismissedHash).toBe(h1);
  });

  it("reads live idle state after async activation and aborts on pointer/key activity", async () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000;
      const listeners = new Map<string, Set<() => void>>();
      const fakeWin = {
        addEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(fn as () => void);
        },
        removeEventListener(type: string, fn: EventListenerOrEventListenerObject) {
          listeners.get(type)?.delete(fn as () => void);
        },
      };
      const emit = (type: string) => {
        for (const fn of listeners.get(type) ?? []) fn();
      };

      const hash = "d".repeat(64);
      uiBundleStore.set({ status: "ready", readyHash: hash, dismissedHash: null });

      let autoReloadPromise: Promise<unknown> | null = null;
      const cancelApplyFn = vi.fn(async () => undefined);
      const reloadFn = vi.fn();
      const storage = createMemoryStorage();
      const stop = startDesktopBundleIdleWatcher({
        win: fakeWin,
        now: () => nowMs,
        idleMs: 1_000,
        pollMs: 250,
        isUnsafe: (isIdleNow) => !isIdleNow,
        onAutoReload: (targetHash, isIdleNow) => {
          autoReloadPromise = reloadIntoDesktopBundle({
            hash: targetHash,
            captureSnapshot: () => ({
              bench: "closed",
              side: "right",
              tabs: [],
              activeTab: null,
              mainSurface: "main",
              mainViewMode: "chat",
              topicFilters: [],
              branchId: null,
              settingsSection: null,
              drafts: [],
            }),
            applyFn: async () => {
              // User presses a key while async activation is running.
              nowMs += 50;
              emit("keydown");
            },
            cancelApplyFn,
            reloadFn,
            shouldAbort: () => !isIdleNow(),
            storage,
          });
        },
      });

      nowMs += 1_200;
      await vi.advanceTimersByTimeAsync(250);
      expect(autoReloadPromise).not.toBeNull();
      const result = await autoReloadPromise;
      expect(result).toEqual({ reloaded: false, reason: "aborted_unsafe" });
      expect(cancelApplyFn).toHaveBeenCalledWith(hash);
      expect(reloadFn).not.toHaveBeenCalled();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts manual reload if dictation or attachments appear during activation", async () => {
    let isDictating = false;
    let attachmentCount = 0;
    const cancelApplyFn = vi.fn(async () => undefined);
    const reloadFn = vi.fn();
    const res = await reloadIntoDesktopBundle({
      hash: "e".repeat(64),
      captureSnapshot: () => ({
        bench: "closed",
        side: "right",
        tabs: [],
        activeTab: null,
        mainSurface: "main",
        mainViewMode: "chat",
        topicFilters: [],
        branchId: null,
        settingsSection: null,
        drafts: [],
      }),
      applyFn: async () => {
        isDictating = true;
        attachmentCount = 1;
      },
      cancelApplyFn,
      reloadFn,
      shouldAbort: () => getManualReloadRisk({ isDictating, attachmentCount }) !== null,
      storage: createMemoryStorage(),
    });
    expect(res).toEqual({ reloaded: false, reason: "aborted_unsafe" });
    expect(cancelApplyFn).toHaveBeenCalledWith("e".repeat(64));
    expect(reloadFn).not.toHaveBeenCalled();
  });
});
