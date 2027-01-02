import {
  BookOpen,
  ChevronDown,
  Cpu,
  FileCode2,
  FileText,
  GitBranch,
  Globe,
  LayoutGrid,
  PanelRight,
  Plus,
  Puzzle,
  Search,
  Settings,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { preloadTab } from "../App";
import {
  closeFinishedWorkers,
  closeTab,
  data,
  isFinishedWorkerTab,
  openTab,
  setActiveTab,
  setOverlayOpen,
  type Tab,
  type TabKind,
  ui,
} from "../lib/app";
import { isInteractiveBranch } from "../lib/format";
import { useStore } from "../lib/store";
import type { ThreadRecord, Topic } from "../lib/types";
import { WindowControls } from "./Titlebar";
import { cn } from "./ui/utils";

const TAB_META: Record<TabKind, { label: string; icon: typeof FileText }> = {
  newtab: { label: "New Tab", icon: Plus },
  library: { label: "Library", icon: LayoutGrid },
  page: { label: "Page", icon: FileText },
  design: { label: "Design", icon: LayoutGrid },
  wiki: { label: "Wiki", icon: BookOpen },
  file: { label: "File", icon: FileCode2 },
  browser: { label: "Browser", icon: Globe },
  settings: { label: "Settings", icon: Settings },
  ext_view: { label: "Extension", icon: Puzzle },
  ext_panel: { label: "Web Panel", icon: PanelRight },
  thread: { label: "Thread", icon: Cpu },
};

export interface SwitcherTabGroup {
  topicId: string | null;
  label: string;
  tabs: { tab: Tab; status: "running" | "done" | "open" }[];
}

function resolveTabTopic(
  tab: Tab,
  topics: readonly Topic[],
): { topicId: string | null; label: string } {
  if (tab.kind === "thread" && tab.ref) {
    const hit = topics.find((t) => t.threadIds.includes(tab.ref as string));
    if (hit) return { topicId: hit.id, label: hit.title };
  }
  if (tab.kind === "design" && tab.ref) {
    const hit = topics.find((t) => t.designIds?.includes(tab.ref as string));
    if (hit) return { topicId: hit.id, label: hit.title };
  }
  if (tab.kind === "page" && tab.ref) {
    const hit = topics.find((t) => t.pageIds.includes(tab.ref as string));
    if (hit) return { topicId: hit.id, label: hit.title };
  }
  return { topicId: null, label: "General" };
}

function resolveTabRunState(
  tab: Tab,
  threads: Readonly<Record<string, ThreadRecord>>,
): "running" | "done" | "open" {
  if (tab.kind !== "thread" || !tab.ref) return "open";
  const thread = threads[tab.ref];
  if (!thread) return "open";
  if (
    isFinishedWorkerTab(tab, threads) ||
    thread.status === "landed" ||
    thread.status === "discarded" ||
    thread.status === "failed"
  ) {
    return "done";
  }
  return "running";
}

/** Filters open work tabs by search query (title or topic label). */
export function filterSwitcherTabs(
  tabs: readonly Tab[],
  query: string,
  topics: readonly Topic[],
): Tab[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tabs];
  return tabs.filter((tab) => {
    if (tab.title.toLowerCase().includes(q)) return true;
    const topic = resolveTabTopic(tab, topics);
    return topic.label.toLowerCase().includes(q);
  });
}

/** Groups non-system work tabs by Project for the searchable `N ▾` switcher. */
export function groupOpenTabsByTopic(
  tabs: readonly Tab[],
  topics: readonly Topic[],
  threads: Readonly<Record<string, ThreadRecord>>,
): SwitcherTabGroup[] {
  const groups: SwitcherTabGroup[] = [];
  const byKey = new Map<string, SwitcherTabGroup>();

  for (const tab of tabs) {
    if (tab.systemSlot) continue;
    const resolved = resolveTabTopic(tab, topics);
    const key = resolved.topicId ?? "__general__";
    let group = byKey.get(key);
    if (!group) {
      group = { topicId: resolved.topicId, label: resolved.label, tabs: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.tabs.push({ tab, status: resolveTabRunState(tab, threads) });
  }

  // Keep untagged General bucket at the bottom.
  groups.sort((a, b) => {
    if (a.topicId === null && b.topicId !== null) return 1;
    if (a.topicId !== null && b.topicId === null) return -1;
    return 0;
  });
  return groups;
}

export function BenchHeader() {
  const stripRef = useRef<HTMLDivElement>(null);
  const switcherRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherQuery, setSwitcherQuery] = useState("");

  const tabs = useStore(ui, (s) => s.tabs);
  const activeTab = useStore(ui, (s) => s.activeTab);
  const bench = useStore(ui, (s) => s.bench);
  const side = useStore(ui, (s) => s.side);
  const drafts = useStore(ui, (s) => s.drafts);
  const threads = useStore(data, (s) => s.threads);
  const topics = useStore(data, (s) => s.topics);

  const showWinControls = bench === "full" || (bench === "docked" && side === "right");
  const ownsLeftEdge = bench === "full";

  const scrollableTabs = tabs;
  const systemSlotTab = useMemo(() => tabs.find((t) => t.systemSlot) ?? null, [tabs]);
  const totalTabCount = tabs.length;
  const finishedWorkerCount = useMemo(
    () => tabs.filter((t) => isFinishedWorkerTab(t, threads)).length,
    [tabs, threads],
  );

  const filteredWorkGroups = useMemo(() => {
    if (!switcherOpen) return [];
    const matching = filterSwitcherTabs(scrollableTabs, switcherQuery, topics);
    return groupOpenTabsByTopic(matching, topics, threads);
  }, [switcherOpen, scrollableTabs, switcherQuery, topics, threads]);

  const showSystemInSwitcher = useMemo(() => {
    if (!systemSlotTab) return false;
    const q = switcherQuery.trim().toLowerCase();
    return !q || systemSlotTab.title.toLowerCase().includes(q);
  }, [systemSlotTab, switcherQuery]);

  useEffect(() => {
    setOverlayOpen("bench-tab-switcher", switcherOpen);
    if (switcherOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    } else {
      setSwitcherQuery("");
    }
    return () => setOverlayOpen("bench-tab-switcher", false);
  }, [switcherOpen]);

  useEffect(() => {
    if (!switcherOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (switcherRef.current && !switcherRef.current.contains(target)) {
        setSwitcherOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSwitcherOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [switcherOpen]);

  useEffect(() => {
    if (!activeTab || !stripRef.current) return;
    const el = stripRef.current.querySelector<HTMLElement>('[aria-selected="true"]');
    el?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [activeTab]);

  const hasDraftFor = (kind: TabKind, ref?: string) => {
    if (kind !== "page" && kind !== "design") return false;
    return drafts.some((d) => d.artifactKind === kind && (!ref || d.artifactId === ref));
  };

  return (
    <header
      className={cn(
        "relative flex h-[40px] shrink-0 select-none items-end gap-1 border-b border-border-seam bg-sidebar px-2.5",
        ownsLeftEdge && "pf-traffic-inset",
      )}
      data-tauri-drag-region
    >
      {/* Scrollable work + system tabs + '+' grouped right next to the last tab */}
      <div className="flex min-w-0 items-end">
        <div
          className="no-scrollbar flex min-w-0 items-end gap-0.5 overflow-x-auto overflow-y-hidden"
          ref={stripRef}
          role="tablist"
          aria-label="Workbench tabs"
        >
          {scrollableTabs.map((tab) => {
            const thread = tab.kind === "thread" && tab.ref ? threads[tab.ref] : undefined;
            const isBranch = tab.kind === "thread" && isInteractiveBranch(thread);
            const runState = resolveTabRunState(tab, threads);
            const Icon =
              tab.kind === "thread" ? (isBranch ? GitBranch : Cpu) : TAB_META[tab.kind].icon;
            const active = tab.id === activeTab;
            const hasDraft = hasDraftFor(tab.kind, tab.ref);

            return (
              <div
                key={tab.id}
                role="tab"
                data-tab-pill=""
                data-system-slot={tab.systemSlot ? "1" : undefined}
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                title={tab.title}
                onAuxClick={(event) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  event.stopPropagation();
                  closeTab(tab.id);
                }}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setActiveTab(tab.id);
                  }
                }}
                className={cn("group/tab-pill pf-mac-tab", active && "pf-mac-tab-active")}
              >
                {tab.kind === "thread" && !isBranch ? (
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      runState === "running"
                        ? "pf-live-dot bg-[var(--pf-green)]"
                        : "bg-subtle-foreground/45",
                    )}
                    aria-hidden="true"
                  />
                ) : (
                  <span
                    className={cn(
                      "inline-flex size-3.5 shrink-0 items-center justify-center",
                      active ? "text-foreground" : "text-subtle-foreground",
                    )}
                  >
                    <Icon className="size-3" strokeWidth={1.65} />
                  </span>
                )}
                <span data-tab-pill-title="" className="min-w-0 max-w-[144px] truncate">
                  {tab.title}
                </span>
                {hasDraft && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-[var(--pf-amber)]"
                    title="Unsent review draft"
                  />
                )}
                <button
                  type="button"
                  data-tab-pill-close=""
                  aria-label={`Close ${tab.title}`}
                  title="Close tab"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.id);
                  }}
                  className={cn(
                    "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-subtle-foreground transition-opacity hover:bg-state-hover hover:text-foreground focus-visible:opacity-100",
                    active
                      ? "opacity-70 hover:opacity-100"
                      : "w-0 overflow-hidden opacity-0 group-hover/tab-pill:w-4 group-hover/tab-pill:opacity-70 hover:opacity-100",
                  )}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
        </div>

        {/* '+' New Tab button grouped right next to the last tab */}
        <div className="mb-[3px] ml-0.5 shrink-0">
          <button
            type="button"
            data-new-tab-btn=""
            aria-label="New Tab"
            title="New Tab"
            onMouseEnter={() => preloadTab("newtab")}
            onClick={() => {
              setSwitcherOpen(false);
              openTab("newtab");
            }}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <Plus className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div className="min-w-3 flex-1 self-stretch" data-tauri-drag-region />

      {/* Right: Searchable N ▾ Topic-grouped tab switcher + Window Controls */}
      <div className="mb-[3px] flex shrink-0 items-center gap-1">
        <div className="relative" ref={switcherRef}>
          <button
            type="button"
            data-tab-switcher-btn=""
            aria-label={`Open tabs (${totalTabCount})`}
            aria-haspopup="menu"
            aria-expanded={switcherOpen}
            title="Search & manage open tabs"
            onClick={() => {
              setSwitcherOpen((o) => !o);
            }}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[12px] tabular-nums text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground",
              switcherOpen && "bg-state-active text-foreground",
            )}
          >
            <span>{totalTabCount}</span>
            <ChevronDown className="size-3" strokeWidth={1.75} />
          </button>

          {switcherOpen && (
            <div
              role="menu"
              aria-label="Open tabs switcher"
              className="absolute right-0 top-[calc(100%+6px)] z-50 w-[332px] rounded-[11px] border border-border bg-popover p-1.5 text-popover-foreground shadow-xl"
            >
              <div className="mb-1 flex items-center gap-2 rounded-[7px] bg-surface-recessed px-2.5 py-1.5">
                <Search className="size-3.5 shrink-0 text-subtle-foreground" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={switcherQuery}
                  onChange={(e) => setSwitcherQuery(e.target.value)}
                  placeholder="Filter open tabs…"
                  aria-label="Filter open tabs"
                  className="min-w-0 flex-1 bg-transparent text-[12.5px] text-foreground placeholder:text-subtle-foreground focus:outline-none"
                />
                {switcherQuery && (
                  <button
                    type="button"
                    aria-label="Clear tab filter"
                    className="cursor-pointer text-subtle-foreground hover:text-foreground"
                    onClick={() => setSwitcherQuery("")}
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>

              <div className="max-h-[320px] overflow-y-auto">
                {filteredWorkGroups.map((group) => (
                  <div key={group.topicId ?? "__general__"} className="mt-1">
                    <div className="px-2.5 pt-1.5 pb-0.5 text-[10.5px] font-semibold uppercase tracking-wider text-subtle-foreground">
                      {group.topicId ? `# ${group.label}` : "General"}
                    </div>
                    {group.tabs.map(({ tab, status }) => {
                      const active = tab.id === activeTab;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setSwitcherOpen(false);
                            setActiveTab(tab.id);
                          }}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 text-left transition-colors hover:bg-state-hover",
                            active && "bg-state-active",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                status === "running"
                                  ? "bg-[var(--pf-green)]"
                                  : "bg-subtle-foreground/45",
                              )}
                            />
                            <span className="truncate text-[12.5px] text-foreground">
                              {tab.title}
                            </span>
                          </span>
                          <span
                            className={cn(
                              "shrink-0 text-[11px]",
                              status === "running"
                                ? "font-medium text-[var(--pf-green)]"
                                : "text-subtle-foreground",
                            )}
                          >
                            {status === "running" ? "running" : status === "done" ? "done" : "open"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}

                {showSystemInSwitcher && systemSlotTab && (
                  <>
                    <div className="my-1 h-px bg-border-seam" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setSwitcherOpen(false);
                        setActiveTab(systemSlotTab.id);
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 text-left transition-colors hover:bg-state-hover",
                        systemSlotTab.id === activeTab && "bg-state-active",
                      )}
                    >
                      <span className="truncate text-[12.5px] text-foreground">
                        {systemSlotTab.title}
                      </span>
                      <span className="shrink-0 text-[11px] text-subtle-foreground">system</span>
                    </button>
                  </>
                )}

                {filteredWorkGroups.length === 0 && !showSystemInSwitcher && (
                  <div className="px-2.5 py-3 text-center text-[12px] text-subtle-foreground">
                    No matching tabs
                  </div>
                )}
              </div>

              <div className="my-1 h-px bg-border-seam" />
              <button
                type="button"
                role="menuitem"
                data-close-finished-workers=""
                disabled={finishedWorkerCount === 0}
                onClick={() => {
                  closeFinishedWorkers();
                  setSwitcherOpen(false);
                }}
                className="flex w-full cursor-pointer items-center justify-between rounded-[7px] px-2.5 py-1.5 text-[12px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:cursor-default disabled:opacity-40"
              >
                <span>Close finished Workers</span>
                <span className="tabular-nums">{finishedWorkerCount}</span>
              </button>
            </div>
          )}
        </div>

        {showWinControls && <WindowControls />}
      </div>
    </header>
  );
}
