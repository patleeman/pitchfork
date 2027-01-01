import { defaultAppearance, normalizeAppearance } from "../../theme/appearance";
import { themeOptionsChanged } from "../../theme/options";
import { getThemePackage } from "../../theme/registry";
import {
  ADD_COMPOSER_PILL_EVENT,
  type AddPillEventDetail,
  type ComposerPillData,
} from "../composer-pills";
import { parseForkRefSeq } from "../format";
import { browserClose, parseFileTabRef } from "../native";
import { NavHistory, type NavSnapshot } from "../nav-history";
import type { AppearancePrefs, BenchSide, ReactionsPrefs, ThemeId } from "../prefs";
import { createStore } from "../store";
import { applyTheme, normalizeThemeId } from "../themes";
import { normalizeTopicFilters, toggleTopicFilterId } from "../topics";
import { ACTIVE_STATUSES, type ThreadRecord } from "../types";
import { stepIntoBranch, stepOut } from "./mutations";
import {
  data,
  effectiveTopicFilters,
  getPrefsRef,
  notify,
  type ReplyTarget,
  type Tab,
  type TabKind,
  type UiState,
  ui,
  updatePrefs,
} from "./state";

export const navStore = createStore<{ canGoBack: boolean; canGoForward: boolean }>({
  canGoBack: false,
  canGoForward: false,
});

function syncNavStore(): void {
  const next = { canGoBack: navHistory.canGoBack, canGoForward: navHistory.canGoForward };
  if (
    next.canGoBack !== navStore.get().canGoBack ||
    next.canGoForward !== navStore.get().canGoForward
  ) {
    navStore.set(next);
  }
}

/** Captures the user's current "place": branch, Topic filter and active Workbench tab. */
function currentNavSnapshot(): NavSnapshot {
  const state = ui.get();
  const activeTab = state.tabs.find((t) => t.id === state.activeTab) ?? null;
  const filters = effectiveTopicFilters(state);
  return {
    branchId: data.get().branchId,
    topicFilter: filters.length === 1 ? (filters[0] ?? null) : null,
    topicFilters: filters,
    activeTabId: state.activeTab,
    activeTabKind: activeTab?.kind ?? null,
    activeArtifactId: activeTab?.ref ?? null,
    activeWikiPath: activeTab?.kind === "wiki" ? (activeTab.ref ?? null) : null,
  };
}

export const navHistory = new NavHistory(currentNavSnapshot());

/** Records every user navigation transition from the data and ui stores. */
function recordNav(): void {
  if (navHistory.push(currentNavSnapshot())) syncNavStore();
}

data.subscribe(recordNav);
ui.subscribe(recordNav);

function applyNavSnapshot(snap: NavSnapshot): void {
  navHistory.runReplay(() => {
    if (data.get().branchId !== snap.branchId) {
      if (snap.branchId) stepIntoBranch(snap.branchId);
      else stepOut();
    }
    const nextFilters = normalizeTopicFilters(snap.topicFilters ?? snap.topicFilter);
    const curFilters = effectiveTopicFilters(ui.get());
    if (
      nextFilters.length !== curFilters.length ||
      nextFilters.some((id, i) => id !== curFilters[i])
    ) {
      ui.set({
        topicFilters: nextFilters,
        topicFilter: nextFilters.length === 1 ? (nextFilters[0] ?? null) : null,
      });
    }
    let activeTabId = snap.activeTabId;
    if (activeTabId && !ui.get().tabs.some((t) => t.id === activeTabId)) {
      // The tab was closed since this place was recorded; recreate it from kind + ref.
      const kind = snap.activeTabKind as TabKind | null;
      if (kind) {
        const title =
          kind === "wiki" && snap.activeWikiPath
            ? (snap.activeWikiPath.split("/").filter(Boolean).pop() ?? snap.activeWikiPath)
            : kind === "file" && snap.activeArtifactId
              ? ((parseFileTabRef(snap.activeArtifactId)?.path ?? snap.activeArtifactId)
                  .split("/")
                  .filter(Boolean)
                  .pop() ?? snap.activeArtifactId)
              : undefined;
        openTab(kind, snap.activeArtifactId ?? undefined, title);
        activeTabId = ui.get().activeTab;
      }
    }
    if (activeTabId && ui.get().activeTab !== activeTabId) {
      setActiveTab(activeTabId);
    }
  });
  syncNavStore();
}

export function goBack(): void {
  const snap = navHistory.back();
  if (!snap) return;
  applyNavSnapshot(snap);
}

export function goForward(): void {
  const snap = navHistory.forward();
  if (!snap) return;
  applyNavSnapshot(snap);
}

// ⌘[ / ⌘] (Ctrl on Linux) walk the navigation history globally.
function onNavHistoryKeydown(e: KeyboardEvent): void {
  if (!(e.metaKey || e.ctrlKey) || e.repeat || e.altKey || e.shiftKey) return;
  if (e.key === "[" || e.code === "BracketLeft") {
    e.preventDefault();
    goBack();
  } else if (e.key === "]" || e.code === "BracketRight") {
    e.preventDefault();
    goForward();
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("keydown", onNavHistoryKeydown);
}

/** Registers or clears a floating popover/menu so native child webviews hide cleanly underneath. */

const SINGLETONS: readonly TabKind[] = ["settings", "wiki", "library"];
const ALWAYS_SYSTEM_SLOT_KINDS: readonly TabKind[] = ["wiki", "library", "browser", "settings"];
const TAB_TITLES: Record<TabKind, string> = {
  newtab: "New Tab",
  library: "Library",
  page: "Page",
  design: "Design",
  wiki: "Wiki",
  file: "File",
  browser: "Browser",
  settings: "Settings",
  thread: "Thread",
  ext_view: "Extension View",
  ext_panel: "Extension Panel",
};

/** Returns true for reusable system/reference views (Wiki, Library, Browser, Settings). */
export function isSystemSlotKind(kind: TabKind, _ref?: string): boolean {
  return ALWAYS_SYSTEM_SLOT_KINDS.includes(kind);
}

/** Pure helper returning updated tabs + activeTab when swapping a single reusable system surface slot. */
export function applySystemSurfaceSlot(
  tabs: readonly Tab[],
  kind: TabKind,
  ref?: string,
  title?: string,
): { tabs: Tab[]; activeTab: string; closedBrowserId?: string } {
  const nextTitle = title ?? TAB_TITLES[kind];

  // Reuse an explicit systemSlot tab first, or adopt an existing un-pinned matching system tab.
  const existingSlot =
    tabs.find((t) => t.systemSlot) ??
    tabs.find((t) => t.kind === kind && isSystemSlotKind(t.kind, t.ref));

  if (existingSlot) {
    const closedBrowserId =
      existingSlot.kind === "browser" && kind !== "browser" ? existingSlot.id : undefined;
    const replacement: Tab = {
      id: existingSlot.id,
      kind,
      title: nextTitle,
      ...(ref !== undefined ? { ref } : {}),
      systemSlot: true,
    };
    const nextTabs = tabs
      .filter((t) => t.id === existingSlot.id || !t.systemSlot)
      .map((t) => (t.id === existingSlot.id ? replacement : t));
    return { tabs: nextTabs, activeTab: existingSlot.id, closedBrowserId };
  }

  const id = `tab${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const tab: Tab = {
    id,
    kind,
    title: nextTitle,
    ...(ref !== undefined ? { ref } : {}),
    systemSlot: true,
  };
  return { tabs: [...tabs, tab], activeTab: id };
}

/** Opens or swaps the single reusable system/reference Workbench slot tab. */
export function openSystemSurface(kind: TabKind, ref?: string, title?: string): void {
  const state = ui.get();
  const result = applySystemSurfaceSlot(state.tabs, kind, ref, title);
  if (result.closedBrowserId) {
    void browserClose(result.closedBrowserId).catch(() => undefined);
  }
  const nextBench = state.bench === "closed" ? ("docked" as const) : state.bench;
  ui.set({ tabs: result.tabs, activeTab: result.activeTab, bench: nextBench });
}

const FINISHED_WORKER_STATUSES = new Set<string>(["landed", "discarded", "failed"]);

/** Returns true when a thread tab represents a finished/sealed autonomous Worker. */
export function isFinishedWorkerTab(
  tab: Tab,
  threads: Readonly<Record<string, ThreadRecord>>,
): boolean {
  if (tab.kind !== "thread" || !tab.ref) return false;
  const thread = threads[tab.ref];
  if (!thread || thread.interactive) return false;
  return Boolean(thread.sealedAt) || FINISHED_WORKER_STATUSES.has(thread.status);
}

/** Closes all finished Worker tabs cleanly and falls back to Status when the active tab closes. */
export function closeFinishedWorkers(): number {
  const state = ui.get();
  const threads = data.get().threads;
  const closingIds = new Set(
    state.tabs.filter((t) => isFinishedWorkerTab(t, threads)).map((t) => t.id),
  );
  if (closingIds.size === 0) return 0;
  const nextTabs = state.tabs.filter((t) => !closingIds.has(t.id));
  const nextActive =
    state.activeTab && closingIds.has(state.activeTab)
      ? (nextTabs[0]?.id ?? null)
      : state.activeTab;
  ui.set({ tabs: nextTabs, activeTab: nextActive });
  notify(`Closed ${closingIds.size} finished Worker ${closingIds.size === 1 ? "tab" : "tabs"}`);
  return closingIds.size;
}

function jumpToThreadFork(threadId: string): void {
  const thread = data.get().threads[threadId];
  const forkSeq = parseForkRefSeq(thread?.forkRef);
  if (forkSeq !== null) {
    jumpToSeq(forkSeq, thread?.title ?? threadId);
  }
}

/** Pre-fills Main's composer with a draft reference and focuses it. */
export function draftMainComposer(text: string, opts?: { preserveTrailingSpace?: boolean }): void {
  if (!text.trim() || typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("pitchfork:draft-composer", {
      detail: { text, preserveTrailingSpace: Boolean(opts?.preserveTrailingSpace) },
    }),
  );
}

/** Opens (or focuses) a Branch or Worker as a Workbench `ThreadTab`, keeping Main
 * permanently anchored in the primary chat pane and scrolling Main to its fork point.
 */
export function openThreadTab(
  threadId: string,
  title?: string,
  options?: { syncFork?: boolean },
): void {
  const thread = data.get().threads[threadId];
  const tabTitle = thread?.title ?? title ?? threadId;
  const state = ui.get();
  const existing = state.tabs.find((t) => t.kind === "thread" && t.ref === threadId);
  let tabs = state.tabs;
  let id: string;
  if (existing) {
    id = existing.id;
    if (tabTitle && existing.title !== tabTitle) {
      tabs = tabs.map((t) => (t.id === id ? { ...t, title: tabTitle } : t));
    }
  } else {
    id = `tab${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    tabs = [...tabs, { id, kind: "thread", title: tabTitle, ref: threadId }];
  }
  const nextBench = state.bench === "closed" ? ("docked" as const) : state.bench;
  ui.set({ tabs, activeTab: id, bench: nextBench });
  if (options?.syncFork !== false) {
    jumpToThreadFork(threadId);
  }
}

/** Switches the active Workbench tab and syncs Main to the fork point for `thread` tabs. */
export function setActiveTab(tabId: string): void {
  const state = ui.get();
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target) return;
  const nextBench = state.bench === "closed" ? ("docked" as const) : state.bench;
  ui.set({ activeTab: tabId, bench: nextBench });
  if (target.kind === "thread" && target.ref) {
    jumpToThreadFork(target.ref);
  }
}

export function openTab(kind: TabKind, ref?: string, title?: string): void {
  const state = ui.get();
  const existing = state.tabs.find((t) => {
    if (t.kind !== kind) return false;
    if (SINGLETONS.includes(kind)) return true;
    if (kind === "newtab") return true;
    if (ref !== undefined && t.ref === ref) return true;
    return false;
  });
  let tabs = state.tabs;
  let id: string;
  if (existing) {
    id = existing.id;
    tabs = tabs.map((t) =>
      t.id === id
        ? { ...t, ...(ref !== undefined ? { ref } : {}), ...(title ? { title } : {}) }
        : t,
    );
  } else {
    id = `tab${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const tab: Tab = {
      id,
      kind,
      title: title ?? TAB_TITLES[kind],
      ...(ref !== undefined ? { ref } : {}),
    };
    tabs = [...tabs, tab];
  }
  const nextBench = state.bench === "closed" ? ("docked" as const) : state.bench;
  ui.set({ tabs, activeTab: id, bench: nextBench });
}

/** Replaces a tab (typically a New Tab page) in-place so blank tabs never accumulate. */
export function replaceTab(tabId: string, kind: TabKind, ref?: string, title?: string): void {
  const state = ui.get();
  const duplicate = state.tabs.find((t) => {
    if (t.id === tabId || t.kind !== kind) return false;
    if (SINGLETONS.includes(kind)) return true;
    if (ref !== undefined && t.ref === ref) return true;
    return false;
  });
  const nextBench = state.bench === "closed" ? ("docked" as const) : state.bench;
  if (duplicate) {
    const tabs = state.tabs
      .filter((t) => t.id !== tabId)
      .map((t) =>
        t.id === duplicate.id
          ? { ...t, ...(ref !== undefined ? { ref } : {}), ...(title ? { title } : {}) }
          : t,
      );
    ui.set({ tabs, activeTab: duplicate.id, bench: nextBench });
    return;
  }
  const exists = state.tabs.some((t) => t.id === tabId);
  if (!exists) {
    openTab(kind, ref, title);
    return;
  }
  const tabs = state.tabs.map((t) =>
    t.id === tabId
      ? {
          id: tabId,
          kind,
          title: title ?? TAB_TITLES[kind],
          ...(ref !== undefined ? { ref } : {}),
        }
      : t,
  );
  ui.set({ tabs, activeTab: tabId, bench: nextBench });
}

export function clearTabRef(id: string, title?: string): void {
  ui.set((s) => ({
    tabs: s.tabs.map((t) => {
      if (t.id !== id) return t;
      const { ref: _dropped, ...rest } = t;
      return { ...rest, title: title ?? TAB_TITLES[t.kind] };
    }),
  }));
}

export function retitleTab(id: string, title: string, ref?: string) {
  ui.set((s) => ({
    tabs: s.tabs.map((t) =>
      t.id === id ? { ...t, title, ...(ref !== undefined ? { ref } : {}) } : t,
    ),
  }));
}

export function closeTab(id?: string): void {
  const state = ui.get();
  const target = id ?? state.activeTab;
  if (!target) return;
  const index = state.tabs.findIndex((t) => t.id === target);
  if (index < 0) return;
  const closing = state.tabs[index];
  if (closing?.kind === "browser") {
    void browserClose(closing.id).catch(() => undefined);
  }
  const tabs = state.tabs.filter((t) => t.id !== target);
  const nextActive =
    state.activeTab === target
      ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null)
      : state.activeTab;
  if (tabs.length === 0) {
    // Closing the last tab never closes the Workbench: keep the pane open and
    // land on one fresh New Tab. Only explicit toggles close the pane.
    ui.set({ tabs, activeTab: null });
    openTab("newtab");
    return;
  }
  ui.set({ tabs, activeTab: nextActive });
}

export function toggleBench(): void {
  const state = ui.get();
  if (state.bench === "closed") {
    if (!state.tabs.length) openTab("newtab");
    else ui.set({ bench: "docked" });
  } else {
    ui.set({ bench: "closed" });
  }
}

export function swapBenchSide(): void {
  const side: BenchSide = ui.get().side === "right" ? "left" : "right";
  updatePrefs({ benchSide: side });
  ui.set((s) => ({
    side,
    bench: s.bench === "closed" ? (s.tabs.length ? "docked" : "closed") : "docked",
  }));
}

export function setBenchSide(side: BenchSide): void {
  updatePrefs({ benchSide: side });
  if (ui.get().side !== side) ui.set({ side });
}

export function toggleFull(): void {
  const state = ui.get();
  if (!state.tabs.length) openTab("newtab");
  ui.set((s) => ({ bench: s.bench === "full" ? "docked" : "full" }));
}

export function openSettings(section?: string): void {
  openSystemSurface("settings");
  ui.set({ settingsSection: section ?? null });
}

export function setTheme(theme: ThemeId, modeOverride?: "dark" | "light"): void {
  const nextId = normalizeThemeId(theme);
  const pkg = getThemePackage(nextId);
  const prevApp = ui.get().appearance;
  const nextMode =
    modeOverride && pkg?.variants[modeOverride]
      ? modeOverride
      : prevApp?.mode && pkg?.variants[prevApp.mode]
        ? prevApp.mode
        : undefined;
  const baseApp = pkg ? defaultAppearance(pkg, nextMode) : null;
  const nextApp: AppearancePrefs | null = baseApp
    ? {
        ...(nextMode ? { mode: nextMode } : {}),
        intensity: baseApp.intensity,
        glass: baseApp.glass,
        motion: baseApp.motion,
        effects: prevApp?.effects ? { ...prevApp.effects } : { ...baseApp.effects },
        ...(prevApp?.sceneOptions ? { sceneOptions: prevApp.sceneOptions } : {}),
      }
    : null;
  applyTheme(nextId, nextApp?.mode);
  updatePrefs({ theme: nextId, ...(nextApp ? { appearance: nextApp } : {}) });
  ui.set({ theme: nextId, appearance: nextApp, themePreview: null });
}

export function setThemeAppearance(patch: Partial<AppearancePrefs>): void {
  const state = ui.get();
  const nextId = normalizeThemeId(state.theme);
  const pkg = getThemePackage(nextId);
  const merged = pkg
    ? normalizeAppearance(nextId, { ...(state.appearance ?? {}), ...patch })
    : { ...(state.appearance ?? {}), ...patch };
  const nextApp: AppearancePrefs = {
    ...(merged.mode ? { mode: merged.mode } : {}),
    intensity: merged.intensity,
    glass: merged.glass,
    motion: merged.motion,
    ...(merged.effects ? { effects: merged.effects } : {}),
    ...((patch.sceneOptions ?? state.appearance?.sceneOptions)
      ? { sceneOptions: patch.sceneOptions ?? state.appearance?.sceneOptions }
      : {}),
  };
  applyTheme(nextId, nextApp.mode);
  updatePrefs({ appearance: nextApp });
  ui.set({ appearance: nextApp, themePreview: null });
}

export function setThemePreview(
  preview: { themeId: ThemeId; appearance?: AppearancePrefs } | null,
): void {
  ui.set({ themePreview: preview });
  if (preview) {
    applyTheme(preview.themeId, preview.appearance?.mode);
  } else {
    const cur = ui.get();
    applyTheme(cur.theme, cur.appearance?.mode);
  }
}

export function resetThemeAppearance(): void {
  const state = ui.get();
  const nextId = normalizeThemeId(state.theme);
  const pkg = getThemePackage(nextId);
  if (!pkg) return;
  const fresh = defaultAppearance(pkg, state.appearance?.mode);
  const nextApp: AppearancePrefs = {
    ...(fresh.mode ? { mode: fresh.mode } : {}),
    intensity: fresh.intensity,
    glass: fresh.glass,
    motion: fresh.motion,
    effects: { ...fresh.effects },
    ...(state.appearance?.sceneOptions ? { sceneOptions: state.appearance.sceneOptions } : {}),
  };
  applyTheme(nextId, nextApp.mode);
  updatePrefs({ appearance: nextApp });
  ui.set({ appearance: nextApp, themePreview: null });
}

export function setThemeSceneOption(themeId: string, optionId: string, value: string): void {
  const prev = ui.get().appearance;
  const prevOptions = prev?.sceneOptions ?? {};
  const nextOptions = {
    ...prevOptions,
    [themeId]: {
      ...(prevOptions[themeId] ?? {}),
      [optionId]: value,
    },
  };
  const nextApp: AppearancePrefs = {
    ...(prev ?? {}),
    sceneOptions: nextOptions,
  };
  updatePrefs({ appearance: nextApp });
  ui.set({ appearance: nextApp });
  themeOptionsChanged(themeId);
}

export function setReactionsPrefs(patch: Partial<ReactionsPrefs>): void {
  const next: ReactionsPrefs = { ...ui.get().reactions, ...patch };
  updatePrefs({ reactions: next });
  ui.set({ reactions: next });
}

/** Inserts an inline quote or emoji-response pill directly into the active composer input area. */
export function addComposerPill(pill: Omit<ComposerPillData, "id"> & { id?: string }): void {
  if (typeof window === "undefined") return;
  const detail: AddPillEventDetail = { pill };
  window.dispatchEvent(new CustomEvent<AddPillEventDetail>(ADD_COMPOSER_PILL_EVENT, { detail }));
}

let jumpNonceCounter = 0;

export function jumpTo(key: string, originLabel?: string): void {
  jumpNonceCounter += 1;
  ui.set({
    jump: {
      key,
      nonce: jumpNonceCounter,
      ...(originLabel ? { originLabel } : {}),
    },
  });
}

export function clearJump(nonce?: number): void {
  const cur = ui.get().jump;
  if (!cur) return;
  if (nonce !== undefined && cur.nonce !== nonce) return;
  ui.set({ jump: null });
}

export function jumpToSeq(seq: number, originLabel?: string): void {
  stepOut();
  if (effectiveTopicFilters(ui.get()).length > 0) setTopicFilter(null);
  jumpTo(`e-${seq}`, originLabel);
}

export function setReplyTo(target: ReplyTarget | null): void {
  ui.set({ replyTo: target });
}

export function clearReplyTo(): void {
  ui.set({ replyTo: null });
}

export function setFindOpen(open: boolean): void {
  ui.set({ findOpen: open });
}

export function setTopicFilters(ids: readonly string[]): void {
  const clean = normalizeTopicFilters(ids);
  ui.set({
    topicFilters: clean,
    topicFilter: clean.length === 1 ? (clean[0] ?? null) : null,
  });
}

export function setTopicFilter(id: string | null): void {
  setTopicFilters(id ? [id] : []);
}

export function toggleTopicFilter(id: string): void {
  const next = toggleTopicFilterId(effectiveTopicFilters(ui.get()), id);
  setTopicFilters(next);
}

export function openArtifact(kind: "page" | "design" | "wiki", ref: string, title?: string): void {
  openTab(kind, ref, title ?? (kind === "wiki" ? (ref.split("/").pop() ?? ref) : undefined));
}

/** Opens (or focuses) the Wiki tab on one page; records a navigation history entry. */
export function openWiki(path: string): void {
  openTab("wiki", path, path.split("/").filter(Boolean).pop() ?? path);
}

/** Opens the Wiki tab and auto-expands the pending Wiki Cull review banner. */
export function openWikiCullReview(batchId: string): void {
  data.set({ pendingWikiCullBatchId: batchId || "__active__" });
  openTab("wiki", "/root.md", "Wiki");
}

/** Opens a Tier-A declarative extension view inside a Workbench tab. */
export function openExtensionView(extId: string, viewId: string, title?: string): void {
  openTab("ext_view", `${extId}/${viewId}`, title ?? viewId);
}

/** Opens a Tier-B sandboxed extension web panel inside a Workbench tab. */
export function openExtensionPanel(extId: string, panelId: string, title?: string): void {
  openTab("ext_panel", `${extId}/${panelId}`, title ?? panelId);
}
