import { ArrowLeft, ArrowRight, PanelLeft, PanelRight } from "lucide-react";
import {
  type ComponentType,
  lazy,
  memo,
  type PointerEvent as ReactPointerEvent,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { BenchHeader } from "./components/BenchHeader";
import { CommandPalette } from "./components/CommandPalette";
import { Composer } from "./components/Composer";
import { EaLeftRail } from "./components/EaLeftRail";
import { FirstStartConnectView } from "./components/FirstStartConnectView";
import { MainLedgerView } from "./components/MainLedgerView";
import { ActiveProjectHeaderStrip } from "./components/ProjectHeaderStrip";
import { SceneBackdrop } from "./components/SceneBackdrop";
import { MainTitlebar } from "./components/Titlebar";
import { Transcript } from "./components/Transcript";
import { captureCurrentReloadSnapshot, UpdateReadyPill } from "./components/UpdateReadyPill";
import { TooltipProvider } from "./components/ui/tooltip";
import { cn } from "./components/ui/utils";
import {
  api,
  closeTab,
  connect,
  data,
  designsCacheStore,
  destroyTourPlayer,
  findCachedDesignById,
  findCachedPageById,
  focusProject,
  forkBranch,
  goBack,
  goForward,
  interruptTurn,
  jumpToSeq,
  navStore,
  notify,
  openArtifact,
  openFileLink,
  openSettings,
  openTab,
  openThreadTab,
  openWiki,
  pagesCacheStore,
  pauseTour,
  playTour,
  replayTour,
  selectTourBeat,
  setFindOpen,
  setMainSurface,
  setMainViewMode,
  setTourStateListener,
  swapBenchSide,
  type Tab,
  type TabKind,
  type TabProps,
  toggleBench,
  toggleFull,
  turnsStore,
  ui,
} from "./lib/app";
import {
  documentFindStore,
  inferFindPaneFromTarget,
  MAIN_WIKI_FIND_KEY,
  openDocumentFind,
  requestChatFindFocus,
  resolveFindTarget,
  setActiveFindPane,
} from "./lib/document-find";
import {
  canRunEmbedScenario,
  type EmbedScenario,
  isEmbedRequest,
  mountEmbedBridge,
  wantsTourMode,
} from "./lib/embed";
import {
  type EntityPillKind,
  hydrateEntityPillsInElement,
  resolveEntityPillFromLookup,
} from "./lib/entity-pills";
import { setDefaultEntityResolver } from "./lib/markdown";
import { handleExternalLinkClick, openExternalUrl } from "./lib/native";
import {
  attentionStore,
  getProactivePillGeneration,
  setProactivePill,
  startPresenceTracker,
} from "./lib/presence";
import { useStore } from "./lib/store";
import { applyTheme, themeInfo } from "./lib/themes";
import { isTauri } from "./lib/transport";
import {
  canAutoReloadBundle,
  confirmBootedDesktopBundle,
  consumeReloadUiState,
  hasFocusedEditableElement,
  hasUnsentComposerDraft,
  reloadIntoDesktopBundle,
  startDesktopBundleIdleWatcher,
} from "./lib/ui-bundle";
import {
  resolvePaneWidths,
  resolveRailVisibility,
  shouldDismissDrawerOnEscape,
  useIsNarrowViewport,
} from "./lib/viewport";
import { mountWorkbenchBridge } from "./lib/workbench-bridge";
import { setThemeDataBridge } from "./theme/data-client";

// Code-split secondary surfaces so Vite emits dedicated chunks with zero ineffective imports.
const LibraryView = lazy(() =>
  import("./tabs/LibraryTab").then((m) => ({ default: m.LibraryView })),
);
const WikiView = lazy(() => import("./tabs/WikiTab").then((m) => ({ default: m.WikiView })));

const SurfaceChromeBar = memo(function SurfaceChromeBar({
  title,
  showRailToggle = false,
  railOpen = false,
  onToggleRail,
}: {
  title: string;
  showRailToggle?: boolean;
  railOpen?: boolean;
  onToggleRail?: () => void;
}) {
  const { canGoBack, canGoForward } = useStore(navStore, (s) => s);
  const bench = useStore(ui, (s) => s.bench);
  return (
    <header
      className={cn(
        "flex shrink-0 select-none items-center gap-1.5 border-b border-border-seam bg-surface-scrim",
        showRailToggle ? "min-h-[52px] px-1.5" : "h-[40px] px-3",
      )}
      data-tauri-drag-region
    >
      {showRailToggle ? (
        <button
          type="button"
          data-mobile-rail-toggle=""
          aria-label="Toggle navigation"
          aria-expanded={railOpen}
          onClick={onToggleRail}
          className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <PanelLeft className="size-4" strokeWidth={1.7} />
        </button>
      ) : (
        <>
          <button
            type="button"
            aria-label="Back"
            disabled={!canGoBack}
            onClick={goBack}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:cursor-default disabled:opacity-35"
          >
            <ArrowLeft className="size-3.5" strokeWidth={1.7} />
          </button>
          <button
            type="button"
            aria-label="Forward"
            disabled={!canGoForward}
            onClick={goForward}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:cursor-default disabled:opacity-35"
          >
            <ArrowRight className="size-3.5" strokeWidth={1.7} />
          </button>
        </>
      )}
      <span className="truncate px-1 text-[13px] font-semibold tracking-tight text-heading-ink">
        {title}
      </span>
      <div className="min-w-4 flex-1 self-stretch" data-tauri-drag-region />
      <button
        type="button"
        aria-label="Toggle Workbench"
        title="Toggle Workbench"
        onClick={toggleBench}
        className={cn(
          "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground",
          showRailToggle ? "size-11" : "size-7",
          bench !== "closed" && "bg-state-active text-foreground",
        )}
      >
        <PanelRight className="size-3.5" strokeWidth={1.7} />
      </button>
    </header>
  );
});

// Workbench tabs are code-split: TipTap/ProseMirror, the Design canvas and the rest load
// on first open, keeping the cold-start bundle to the shell, transcript and composer.
const TAB_LOADERS: Record<TabKind, () => Promise<{ default: ComponentType<TabProps> }>> = {
  newtab: () => import("./tabs/NewTabPage"),
  library: () => import("./tabs/LibraryTab"),
  page: () => import("./tabs/PageTab"),
  design: () => import("./tabs/DesignTab"),
  wiki: () => import("./tabs/WikiTab"),
  file: () => import("./tabs/FileTab"),
  browser: () => import("./tabs/BrowserTab"),
  settings: () => import("./tabs/SettingsTab"),
  ext_view: () => import("./tabs/ExtensionViewTab"),
  ext_panel: () => import("./tabs/ExtensionPanelTab"),
  thread: () =>
    import("./tabs/ThreadTab").then((m) => ({
      default: function ThreadTabPane({ tab, active }: TabProps) {
        return <m.ThreadTab threadId={tab.ref ?? ""} active={active} />;
      },
    })),
};

const TAB_COMPONENTS = Object.fromEntries(
  Object.entries(TAB_LOADERS).map(([kind, load]) => [kind, lazy(load)]),
) as unknown as Record<TabKind, ComponentType<TabProps>>;

/** Warms a tab chunk (e.g. on menu hover) so the first open paints without a fallback flash. */
export function preloadTab(kind: TabKind): void {
  void TAB_LOADERS[kind]?.();
}

const TabPane = memo(function TabPane({ tab, active }: TabProps) {
  const Component = TAB_COMPONENTS[tab.kind];
  return (
    <div
      className={cn("absolute inset-0 flex flex-col", !active && "hidden")}
      data-active={active ? "1" : "0"}
      hidden={!active}
    >
      <Suspense fallback={<div className="flex-1 bg-background" aria-hidden="true" />}>
        <Component tab={tab} active={active} />
      </Suspense>
    </div>
  );
});

function handleMenuCommand(id: string) {
  switch (id) {
    case "new_tab":
      openTab("newtab");
      break;
    case "fork_branch":
      void forkBranch();
      break;
    case "close_tab":
      closeTab();
      break;
    case "toggle_workbench":
      toggleBench();
      break;
    case "swap_workbench":
      swapBenchSide();
      break;
    case "expand_workbench":
      toggleFull();
      break;
    case "command_palette":
      ui.set((s) => ({ palette: !s.palette }));
      break;
    case "open_library":
      setMainSurface("library");
      break;
    case "open_wiki":
      setMainSurface("wiki");
      break;
    case "open_settings":
      openSettings();
      break;
    case "interrupt":
      void interruptTurn();
      break;
    default:
      break;
  }
}

function BenchBody() {
  const tabs = useStore(ui, (s) => s.tabs);
  const activeTabId = useStore(ui, (s) => s.activeTab);
  const benchOpen = useStore(ui, (s) => s.bench !== "closed");
  return (
    <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
      {tabs.map((tab: Tab) => (
        <TabPane key={tab.id} tab={tab} active={benchOpen && tab.id === activeTabId} />
      ))}
    </div>
  );
}

function NoticeToast() {
  const notice = useStore(data, (s) => s.notice);
  const bench = useStore(ui, (s) => s.bench);
  const side = useStore(ui, (s) => s.side);
  if (!notice) return null;
  const anchorLeft = side === "left" && bench !== "closed";
  return (
    <div
      key={notice.id}
      className={cn(
        "pf-toast-in fixed bottom-4 z-50 max-w-sm rounded-lg border px-3 py-2 text-xs shadow-lg",
        anchorLeft ? "left-3.5" : "right-3.5",
        notice.tone === "error"
          ? "border-surface-destructive-border bg-popover text-destructive-text"
          : "border-border bg-popover text-popover-foreground",
      )}
      role={notice.tone === "error" ? "alert" : "status"}
      aria-live="polite"
    >
      {notice.text}
    </div>
  );
}

export function App() {
  const bench = useStore(ui, (s) => s.bench);
  const side = useStore(ui, (s) => s.side);
  const theme = useStore(ui, (s) => s.theme);
  const themePreview = useStore(ui, (s) => s.themePreview);
  const appearanceMode = useStore(ui, (s) => s.appearance?.mode);
  const mainSurface = useStore(ui, (s) => s.mainSurface);
  const mainViewMode = useStore(ui, (s) => s.mainViewMode);

  // Draggable SecondaryPanelLayout width percentage (30% - 75%)
  const [benchPct, setBenchPct] = useState<number | null>(null);
  const isNarrow = useIsNarrowViewport();
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const connMode = useStore(data, (s) => s.mode);
  const [resizing, setResizing] = useState(false);
  const workspaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const activeId = themePreview?.themeId ?? theme;
    const activeMode = themePreview?.appearance?.mode ?? appearanceMode;
    applyTheme(activeId, activeMode);
  }, [theme, themePreview, appearanceMode]);

  useEffect(() => {
    if (!isEmbedRequest()) return;

    const runScenario = async (scenario: EmbedScenario, opts?: { autoplay?: boolean }) => {
      if (!canRunEmbedScenario(scenario, wantsTourMode())) return;
      switch (scenario) {
        case "main":
          setMainSurface("main");
          setMainViewMode("chat");
          break;
        case "fork-worker":
          setMainSurface("main");
          setMainViewMode("chat");
          await forkBranch(
            "Audit the live workspace and report a concise integration summary.",
            "Live worker audit",
            "worker",
          );
          break;
        case "page":
          setMainSurface("main");
          setMainViewMode("chat");
          openArtifact("page", "pg_desktop_spec", "Desktop Workbench Spec");
          break;
        case "design":
          setMainSurface("main");
          setMainViewMode("chat");
          openArtifact("design", "dsn_workbench_v2", "Desktop Shell Studies");
          break;
        case "wiki":
          setMainSurface("wiki");
          break;
        case "attention":
          setMainSurface("main");
          setMainViewMode("chat");
          {
            const state = data.get();
            const approval = state.approvals.find((item) => item.status === "pending");
            const approvalEntry = approval
              ? state.ledger.find(
                  (entry) => entry.kind === "approval" && entry.approvalId === approval.id,
                )
              : undefined;
            if (approval && approvalEntry) jumpToSeq(approvalEntry.seq, "Needs your review");
            else if (state.proposals[0]) openWiki(state.proposals[0].path);
          }
          break;
        case "tour-fork":
          selectTourBeat("tour-fork", { autoplay: opts?.autoplay ?? false });
          break;
        case "tour-wiki":
          selectTourBeat("tour-wiki", { autoplay: opts?.autoplay ?? false });
          break;
        case "tour-monologue":
          selectTourBeat("tour-monologue", { autoplay: opts?.autoplay ?? false });
          break;
      }
    };

    const bridge = mountEmbedBridge({
      getTheme: () => ui.get().theme,
      onTheme: (theme) => {
        const mode = themeInfo(theme).mode;
        applyTheme(theme, mode);
        ui.set((s) => ({
          theme,
          appearance: s.appearance ? { ...s.appearance, mode } : null,
          themePreview: null,
        }));
      },
      onScenario: runScenario,
      onTourPlay: (beat) => {
        if (!wantsTourMode()) return;
        playTour(beat);
      },
      onTourPause: () => {
        if (!wantsTourMode()) return;
        pauseTour();
      },
      onTourReplay: (beat) => {
        if (!wantsTourMode()) return;
        replayTour(beat);
      },
    });
    if (wantsTourMode()) {
      setTourStateListener(
        (next) => {
          bridge.notifyTourState({
            beat: next.beat,
            status: next.status,
            activeWorkers: next.activeWorkers,
            stepLabel: next.stepLabel,
            beatProgress: next.beatProgress,
          });
        },
        (pct) => setBenchPct(pct),
      );
    }
    let unsubData = () => {};
    const onData = () => {
      if (!data.get().status) return;
      unsubData();
      bridge.notifyReady();
    };
    unsubData = data.subscribe(onData);
    onData();
    return () => {
      if (wantsTourMode()) {
        setTourStateListener(null);
        destroyTourPlayer();
      }
      unsubData();
      bridge.destroy();
    };
  }, []);

  useEffect(() => {
    setThemeDataBridge({
      loadWeather: (tz) => api().themeWeather(tz),
      searchCities: (q) => api().themeWeatherSearch(q),
      setWeatherCity: (city) => api().themeWeatherSetCity(city),
      loadSky: (tz) => api().themeSky(tz),
      setSkyOptions: (patch) => api().themeSkySetOptions(patch),
    });
    return () => setThemeDataBridge(null);
  }, []);

  useEffect(() => {
    const resolveEntity = (kind: EntityPillKind, id: string) => {
      const state = data.get();
      return resolveEntityPillFromLookup(kind, id, {
        threads: state.threads,
        pages: pagesCacheStore.get().byId,
        designs: designsCacheStore.get().byId,
        topics: state.topics,
      });
    };
    setDefaultEntityResolver(resolveEntity);

    let prevThreads = data.get().threads;
    let prevTopics = data.get().topics;
    let prevPages = pagesCacheStore.get().byId;
    let prevDesigns = designsCacheStore.get().byId;
    const dirtyEntityIds = new Set<string>();
    let hydrateRaf: number | null = null;

    const flushEntityHydrate = () => {
      hydrateRaf = null;
      if (dirtyEntityIds.size === 0) return;
      const root = workspaceRef.current;
      const batch = new Set(dirtyEntityIds);
      dirtyEntityIds.clear();
      if (!root) return;
      hydrateEntityPillsInElement(root, resolveEntity, batch);
    };

    const enqueueHydrate = () => {
      if (dirtyEntityIds.size === 0 || hydrateRaf !== null) return;
      hydrateRaf = requestAnimationFrame(flushEntityHydrate);
    };

    const collectRecordDiff = <T,>(
      prev: Readonly<Record<string, T>>,
      next: Readonly<Record<string, T>>,
    ) => {
      for (const id of Object.keys(next)) {
        if (prev[id] !== next[id]) dirtyEntityIds.add(id);
      }
      for (const id of Object.keys(prev)) {
        if (!(id in next)) dirtyEntityIds.add(id);
      }
    };

    const onDataEntities = () => {
      const state = data.get();
      if (state.threads !== prevThreads) {
        collectRecordDiff(prevThreads, state.threads);
        prevThreads = state.threads;
      }
      if (state.topics !== prevTopics) {
        const prevById = new Map(prevTopics.map((t) => [t.id, t]));
        const nextById = new Map(state.topics.map((t) => [t.id, t]));
        for (const [id, topic] of nextById) {
          if (prevById.get(id)?.title !== topic.title) dirtyEntityIds.add(id);
        }
        for (const id of prevById.keys()) {
          if (!nextById.has(id)) dirtyEntityIds.add(id);
        }
        prevTopics = state.topics;
      }
      enqueueHydrate();
    };

    const onPagesEntities = () => {
      const next = pagesCacheStore.get().byId;
      if (next !== prevPages) {
        collectRecordDiff(prevPages, next);
        prevPages = next;
        enqueueHydrate();
      }
    };

    const onDesignsEntities = () => {
      const next = designsCacheStore.get().byId;
      if (next !== prevDesigns) {
        collectRecordDiff(prevDesigns, next);
        prevDesigns = next;
        enqueueHydrate();
      }
    };

    const unsubDataEntities = data.subscribe(onDataEntities);
    const unsubPagesEntities = pagesCacheStore.subscribe(onPagesEntities);
    const unsubDesignsEntities = designsCacheStore.subscribe(onDesignsEntities);

    if (isTauri()) document.documentElement.dataset.tauri = "1";
    const savedReload = consumeReloadUiState();
    if (savedReload) {
      ui.set({
        bench: savedReload.bench,
        side: savedReload.side,
        tabs: savedReload.tabs as Tab[],
        activeTab: savedReload.activeTab,
        mainSurface: savedReload.mainSurface,
        mainViewMode: savedReload.mainViewMode,
        topicFilters: savedReload.topicFilters,
        topicFilter:
          savedReload.topicFilters.length === 1 ? (savedReload.topicFilters[0] ?? null) : null,
        settingsSection: savedReload.settingsSection,
        drafts: savedReload.drafts,
      });
      if (savedReload.branchId) {
        data.set({ branchId: savedReload.branchId });
      }
    }
    void connect();
    const confirmRaf = requestAnimationFrame(() => {
      void confirmBootedDesktopBundle();
    });
    const isAutoReloadUnsafe = (isIdleNow: boolean) => {
      const attn = attentionStore.get();
      const dataState = data.get();
      const uiState = ui.get();
      const attachmentCount = Object.values(dataState.attachments).reduce(
        (sum, list) => sum + list.length,
        0,
      );
      return !canAutoReloadBundle({
        isIdle: isIdleNow,
        isTyping: attn.isTyping,
        isDictating: attn.isDictating,
        hasUnsentDraft: hasUnsentComposerDraft({
          branchId: dataState.branchId,
          attachmentCount,
          hasReplyTarget: uiState.replyTo !== null,
          reviewDraftCount: uiState.drafts.length,
        }),
        hasInputFocus: hasFocusedEditableElement(),
        hasStreamingTurn: Object.keys(turnsStore.get().turns).length > 0,
      });
    };
    const stopBundleWatcher = startDesktopBundleIdleWatcher({
      isUnsafe: isAutoReloadUnsafe,
      onAutoReload: (hash, isIdleNow) => {
        void reloadIntoDesktopBundle({
          hash,
          captureSnapshot: captureCurrentReloadSnapshot,
          shouldAbort: () => isAutoReloadUnsafe(isIdleNow()),
        }).then((res) => {
          if (!res.reloaded && res.reason === "persist_failed") {
            notify("Could not save workspace state — auto-reload skipped", "error");
          }
        });
      },
    });
    const unmountBridge = mountWorkbenchBridge();
    const stopPresence = startPresenceTracker({
      captureGeneration: getProactivePillGeneration,
      sendPresence: (body) => {
        const mode = data.get().mode;
        if (mode !== "live" && mode !== "demo") return Promise.resolve(null);
        return api().postAttentionPresence(body);
      },
      onPresenceResponse: (res, gen) => {
        setProactivePill(res.pill ?? null, res.presentAndIdle, gen);
      },
    });

    // Forward native macOS menu events from Tauri shell.
    let unlisten: (() => void) | null = null;
    let disposed = false;
    if (isTauri()) {
      void import("@tauri-apps/api/event").then(({ listen }) =>
        listen<string>("menu", (ev) => handleMenuCommand(ev.payload)).then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        }),
      );
    }

    const onTrackPane = (e: Event) => {
      const pane = inferFindPaneFromTarget(e.target);
      if (pane) setActiveFindPane(pane);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod || e.repeat) return;
      const k = e.key.toLowerCase();
      if (k === "k" && !e.shiftKey) {
        e.preventDefault();
        ui.set((s) => ({ palette: !s.palette }));
      } else if (k === "f" && !e.shiftKey) {
        const uiState = ui.get();
        const activeTab = uiState.tabs.find((t) => t.id === uiState.activeTab) ?? null;
        const target = resolveFindTarget({
          bench: uiState.bench,
          lastActivePane: documentFindStore.get().activePane,
          mainSurface: uiState.mainSurface,
          mainViewMode: uiState.mainViewMode,
          activeTab: activeTab ? { id: activeTab.id, kind: activeTab.kind } : null,
        });
        if (!target) return;
        e.preventDefault();
        if (target.kind === "chat") {
          requestChatFindFocus();
          setFindOpen(true);
        } else if (openDocumentFind(target.key)) {
          setFindOpen(false);
        }
      } else if (k === "b" && !e.shiftKey) {
        e.preventDefault();
        toggleBench();
      } else if (k === "b" && e.shiftKey) {
        e.preventDefault();
        void forkBranch();
      } else if (e.key === "\\") {
        e.preventDefault();
        swapBenchSide();
      } else if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        toggleFull();
      } else if (k === ",") {
        e.preventDefault();
        openSettings();
      } else if (k === "t" && !e.shiftKey) {
        e.preventDefault();
        openTab("newtab");
      } else if (k === "w" && !e.shiftKey) {
        if (ui.get().tabs.length > 0) {
          e.preventDefault();
          closeTab();
        }
      } else if (k === "s" && e.shiftKey) {
        e.preventDefault();
        setMainSurface("library");
      } else if (k === "w" && e.shiftKey) {
        e.preventDefault();
        setMainSurface("wiki");
      } else if (k === "l" && e.shiftKey) {
        e.preventDefault();
        setMainViewMode(ui.get().mainViewMode === "ledger" ? "chat" : "ledger");
      } else if (k === "i" && e.shiftKey) {
        e.preventDefault();
        setMainSurface("main");
      } else if (k === "t" && e.shiftKey) {
        e.preventDefault();
        setMainViewMode("ledger");
      } else if (k === ".") {
        e.preventDefault();
        void interruptTurn();
      }
    };

    const onClick = (e: MouseEvent) => {
      if (e.type === "auxclick" && e.button !== 1) return;
      const target = e.target;
      if (!(target instanceof Element)) return;
      const pageCard = target.closest<HTMLElement>(".md-page-card[data-page-id]");
      if (pageCard) {
        const pageId = pageCard.getAttribute("data-page-id");
        if (pageId) {
          e.preventDefault();
          const title =
            pageCard.getAttribute("data-page-title") || findCachedPageById(pageId)?.title;
          openArtifact("page", pageId, title || undefined);
        }
        return;
      }
      const entityPill = target.closest<HTMLElement>(
        ".md-entity-pill[data-entity-kind][data-entity-id]",
      );
      if (entityPill) {
        const kind = entityPill.getAttribute("data-entity-kind") as EntityPillKind | null;
        const entityId = entityPill.getAttribute("data-entity-id");
        if (kind && entityId) {
          e.preventDefault();
          const resolvedLabel =
            entityPill.getAttribute("data-entity-resolved") === "1"
              ? entityPill.querySelector(".md-entity-pill-label")?.textContent?.trim()
              : undefined;
          switch (kind) {
            case "thread":
              openThreadTab(entityId, resolvedLabel || data.get().threads[entityId]?.title);
              break;
            case "page":
              openArtifact("page", entityId, resolvedLabel || findCachedPageById(entityId)?.title);
              break;
            case "design":
              openArtifact(
                "design",
                entityId,
                resolvedLabel || findCachedDesignById(entityId)?.title,
              );
              break;
            case "topic": {
              focusProject(entityId);
              break;
            }
          }
        }
        return;
      }
      const anchor = target.closest("a");
      if (!anchor || anchor.hasAttribute("download") || anchor.hasAttribute("data-internal-link")) {
        return;
      }
      const fileHref = anchor.getAttribute("data-file-href");
      const href = fileHref || anchor.getAttribute("href");
      if (!href) return;
      handleExternalLinkClick(
        {
          href,
          defaultPrevented: e.defaultPrevented,
          button: e.button,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          preventDefault: () => e.preventDefault(),
        },
        {
          openExternal: (url) => {
            void openExternalUrl(url).catch((err) =>
              notify(err instanceof Error ? err.message : String(err), "error"),
            );
          },
          openInBrowser: (url) => {
            let title: string | undefined;
            try {
              title = new URL(url).host || undefined;
            } catch {
              title = undefined;
            }
            openTab("browser", url, title);
          },
          openFileLink: (parsed) => openFileLink(parsed),
          onCopyFilePath: (filePath) => {
            if (navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(filePath).catch(() => undefined);
              notify("Copied path");
            } else {
              notify(`Path: ${filePath}`);
            }
          },
          onBlocked: (reason) => notify(reason, "error"),
        },
      );
    };

    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onTrackPane, true);
    document.addEventListener("pointerdown", onTrackPane, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("auxclick", onClick, true);
    return () => {
      disposed = true;
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onTrackPane, true);
      document.removeEventListener("pointerdown", onTrackPane, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("auxclick", onClick, true);
      unlisten?.();
      cancelAnimationFrame(confirmRaf);
      stopBundleWatcher();
      stopPresence();
      unmountBridge();
      if (hydrateRaf !== null) cancelAnimationFrame(hydrateRaf);
      unsubDataEntities();
      unsubPagesEntities();
      unsubDesignsEntities();
      setDefaultEntityResolver(null);
    };
  }, []);

  const startResize = useCallback(
    (e: ReactPointerEvent<HTMLButtonElement>) => {
      e.preventDefault();
      const container = workspaceRef.current;
      if (!container) return;
      setResizing(true);
      const rect = container.getBoundingClientRect();
      const onMove = (ev: PointerEvent) => {
        if (rect.width <= 0) return;
        const pct =
          side === "right"
            ? ((rect.right - ev.clientX) / rect.width) * 100
            : ((ev.clientX - rect.left) / rect.width) * 100;
        setBenchPct(Math.max(28, Math.min(72, pct)));
      };
      const onUp = () => {
        setResizing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [side],
  );

  const effectiveBenchPct = benchPct ?? (side === "left" ? 58 : 50);
  const benchOpen = bench !== "closed";
  const isFull = bench === "full";
  const railState = resolveRailVisibility(isNarrow, mobileRailOpen, isFull);
  const drawerActive = railState.mode === "overlay";
  const { mainWidth, benchWidth, hideMainForBench, showResizer } = resolvePaneWidths(
    isNarrow,
    benchOpen,
    isFull,
    effectiveBenchPct,
  );
  const closeMobileRail = useCallback(() => setMobileRailOpen(false), []);
  const toggleMobileRail = useCallback(() => setMobileRailOpen((o) => !o), []);
  const prevDrawerActiveRef = useRef(false);

  // Restore focus to Toggle navigation button when the mobile overlay drawer closes.
  useEffect(() => {
    if (prevDrawerActiveRef.current && !drawerActive && isNarrow && !isFull) {
      requestAnimationFrame(() => {
        document.querySelector<HTMLButtonElement>("[data-mobile-rail-toggle]")?.focus();
      });
    }
    prevDrawerActiveRef.current = drawerActive;
  }, [drawerActive, isNarrow, isFull]);

  // Close the mobile overlay drawer on Escape (unless a nested control already handled Escape).
  useEffect(() => {
    if (!drawerActive) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (shouldDismissDrawerOnEscape(e)) {
        e.preventDefault();
        setMobileRailOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerActive]);

  // Collapse stale mobile rail state if the user widens back to desktop.
  useEffect(() => {
    if (!isNarrow && mobileRailOpen) setMobileRailOpen(false);
  }, [isNarrow, mobileRailOpen]);

  return (
    <TooltipProvider delayDuration={350}>
      <SceneBackdrop />
      <div
        className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground"
        data-pf-shell=""
        data-embed={isEmbedRequest() ? "1" : undefined}
        data-tour={wantsTourMode() ? "1" : undefined}
        data-conn-mode={connMode}
        data-bench={bench}
        data-side={side}
        data-narrow={isNarrow ? "1" : undefined}
      >
        <div
          ref={workspaceRef}
          className="relative flex min-h-0 flex-1 flex-row overflow-hidden"
          data-pf-workspace=""
          data-bench={bench}
          data-side={side}
        >
          {connMode === "disconnected" && !isEmbedRequest() ? (
            <FirstStartConnectView />
          ) : (
            <>
              {railState.mode === "inline" && <EaLeftRail />}
              {railState.showBackdrop && (
                <button
                  type="button"
                  aria-label="Close navigation backdrop"
                  tabIndex={-1}
                  onClick={closeMobileRail}
                  className="fixed inset-0 z-30 border-0 bg-black/55 p-0"
                />
              )}
              {drawerActive && (
                <EaLeftRail overlay onNavigate={closeMobileRail} onClose={closeMobileRail} />
              )}
              <div
                data-pf-panes=""
                className={cn(
                  "relative flex min-h-0 min-w-0 flex-1 overflow-hidden",
                  side === "left" ? "flex-row-reverse" : "flex-row",
                )}
                aria-hidden={drawerActive || undefined}
                inert={drawerActive || undefined}
              >
                <section
                  data-pf-main=""
                  className={cn(
                    "flex min-h-0 min-w-0 flex-col overflow-hidden bg-background",
                    !resizing && "transition-[width,opacity] duration-200 ease-out",
                    hideMainForBench && "pointer-events-none opacity-0",
                  )}
                  style={{ width: mainWidth }}
                  aria-label={
                    mainSurface === "library"
                      ? "Library"
                      : mainSurface === "wiki"
                        ? "Wiki"
                        : mainViewMode === "ledger"
                          ? "Main ledger"
                          : "Main conversation"
                  }
                  aria-hidden={hideMainForBench}
                  inert={hideMainForBench || undefined}
                >
                  {mainSurface === "library" ? (
                    <>
                      <SurfaceChromeBar
                        title="Library"
                        showRailToggle={isNarrow}
                        railOpen={mobileRailOpen}
                        onToggleRail={toggleMobileRail}
                      />
                      <Suspense
                        fallback={<div className="flex-1 bg-background" aria-hidden="true" />}
                      >
                        <LibraryView />
                      </Suspense>
                    </>
                  ) : mainSurface === "wiki" ? (
                    <>
                      <SurfaceChromeBar
                        title="Wiki"
                        showRailToggle={isNarrow}
                        railOpen={mobileRailOpen}
                        onToggleRail={toggleMobileRail}
                      />
                      <Suspense
                        fallback={<div className="flex-1 bg-background" aria-hidden="true" />}
                      >
                        <WikiView findTargetKey={MAIN_WIKI_FIND_KEY} active={!hideMainForBench} />
                      </Suspense>
                    </>
                  ) : (
                    <>
                      <MainTitlebar
                        showRailToggle={isNarrow}
                        railOpen={mobileRailOpen}
                        onToggleRail={toggleMobileRail}
                      />
                      <ActiveProjectHeaderStrip />
                      {mainViewMode === "ledger" && <MainLedgerView />}
                      <div
                        className={cn(
                          "flex min-h-0 flex-1 flex-col overflow-hidden",
                          mainViewMode === "ledger" && "hidden",
                        )}
                        aria-hidden={mainViewMode === "ledger"}
                      >
                        <Transcript />
                        <Composer />
                      </div>
                    </>
                  )}
                </section>

                {bench === "docked" && showResizer && (
                  <button
                    type="button"
                    data-pf-resizer=""
                    aria-label="Resize Workbench"
                    onPointerDown={startResize}
                    onDoubleClick={() => setBenchPct(null)}
                    title="Drag to resize Workbench (double-click to reset)"
                    className={cn(
                      "group relative z-20 w-px shrink-0 cursor-col-resize border-0 bg-border-seam p-0 transition-colors hover:bg-foreground/30 focus-visible:bg-foreground/40",
                      resizing && "bg-foreground/40",
                    )}
                  >
                    <span className="absolute inset-y-0 -left-1.5 -right-1.5" aria-hidden="true" />
                  </button>
                )}

                <section
                  data-pf-bench=""
                  className={cn(
                    "bench-pane flex min-h-0 min-w-0 flex-col overflow-hidden bg-background",
                    !resizing && "transition-[width,opacity] duration-200 ease-out",
                    !benchOpen && "pointer-events-none opacity-0",
                  )}
                  style={{ width: benchWidth }}
                  aria-label="Workbench"
                  aria-hidden={!benchOpen}
                  inert={!benchOpen || undefined}
                >
                  <BenchHeader />
                  <BenchBody />
                </section>
              </div>
            </>
          )}
        </div>

        <CommandPalette />
        {isFull && <UpdateReadyPill floating />}
        <NoticeToast />
      </div>
    </TooltipProvider>
  );
}
