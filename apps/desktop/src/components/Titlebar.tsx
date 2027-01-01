import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  GitBranch,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRight,
  Plus,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  data,
  effectiveStatusBoard,
  effectiveTopicFilters,
  forkBranch,
  goBack,
  goForward,
  navStore,
  setMainSurface,
  setMainViewMode,
  setOverlayOpen,
  setTopicFilter,
  stepIntoBranch,
  stepOut,
  swapBenchSide,
  toggleBench,
  toggleFull,
  toggleTopicFilter,
  ui,
} from "../lib/app";
import { relativeTime } from "../lib/format";
import { computeTopicScopeStats } from "../lib/status-board";
import { useStore } from "../lib/store";
import { formatTopicFiltersLabel } from "../lib/topics";
import type { ThreadRecord } from "../lib/types";
import { SegmentedControl } from "../ui";
import { useIsNarrowViewport } from "../lib/viewport";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { cn } from "./ui/utils";

function HeaderIconButton({
  label,
  active = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-pressed={active}
          onClick={onClick}
          className={cn(
            "size-7 text-muted-foreground hover:bg-state-hover hover:text-foreground",
            active && "bg-state-active text-foreground",
          )}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function NavArrowButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-disabled={disabled}
          onClick={() => {
            if (!disabled) onClick();
          }}
          className={cn(
            "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors",
            disabled
              ? "cursor-default opacity-35"
              : "cursor-pointer hover:bg-state-hover hover:text-foreground",
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

export function WindowControls() {
  const bench = useStore(ui, (s) => s.bench);
  const side = useStore(ui, (s) => s.side);
  const isNarrow = useIsNarrowViewport();
  const benchOpen = bench !== "closed";

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      {benchOpen && !isNarrow && (
        <>
          <HeaderIconButton
            label={`Swap Workbench to ${side === "right" ? "Left" : "Right"}`}
            onClick={swapBenchSide}
          >
            <ArrowLeftRight className="size-3.5" strokeWidth={1.7} />
          </HeaderIconButton>
          <HeaderIconButton
            label={bench === "full" ? "Restore Split View" : "Expand Workbench"}
            active={bench === "full"}
            onClick={toggleFull}
          >
            {bench === "full" ? (
              <Minimize2 className="size-3.5" strokeWidth={1.7} />
            ) : (
              <Maximize2 className="size-3.5" strokeWidth={1.7} />
            )}
          </HeaderIconButton>
        </>
      )}
      <HeaderIconButton
        label={benchOpen ? "Close Workbench" : "Open Workbench"}
        active={benchOpen}
        onClick={toggleBench}
      >
        <PanelRight className="size-3.5" strokeWidth={1.7} />
      </HeaderIconButton>
    </div>
  );
}

export interface MainTitlebarProps {
  showRailToggle?: boolean;
  railOpen?: boolean;
  onToggleRail?: () => void;
}

export function MainTitlebar({
  showRailToggle = false,
  railOpen = false,
  onToggleRail,
}: MainTitlebarProps = {}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [forkInput, setForkInput] = useState("");
  const popRef = useRef<HTMLDivElement>(null);
  const scopeRef = useRef<HTMLDivElement>(null);

  const branchId = useStore(data, (s) => s.branchId);
  const currentBranch = useStore(data, (s) =>
    s.branchId ? (s.threads[s.branchId] ?? null) : null,
  );
  const threads = useStore(data, (s) => (menuOpen ? s.threads : null));
  const topics = useStore(data, (s) => s.topics);
  const topicFiltersKey = useStore(ui, (s) => effectiveTopicFilters(s).join("\0"));
  const topicFilters = useMemo(
    () => (topicFiltersKey ? topicFiltersKey.split("\0") : []),
    [topicFiltersKey],
  );
  const topicFilterSet = useMemo(() => new Set(topicFilters), [topicFilters]);
  const board = useStore(data, (s) => (scopeOpen ? effectiveStatusBoard(s) : null));
  const bench = useStore(ui, (s) => s.bench);
  const side = useStore(ui, (s) => s.side);
  const mainViewMode = useStore(ui, (s) => s.mainViewMode);
  const { canGoBack, canGoForward } = useStore(navStore, (s) => s);

  const showWinControls = bench === "closed" || (bench === "docked" && side === "left");
  const ownsLeftEdge = false;

  const activeScopeTopic = useMemo(
    () =>
      topicFilters.length === 1 ? (topics.find((t) => t.id === topicFilters[0]) ?? null) : null,
    [topicFilters, topics],
  );
  const scopeBreadcrumbLabel = useMemo(
    () =>
      activeScopeTopic ? activeScopeTopic.title : formatTopicFiltersLabel(topicFilters, topics),
    [activeScopeTopic, topicFilters, topics],
  );
  const scopeStats = useMemo(
    () => (scopeOpen && board ? computeTopicScopeStats(board) : null),
    [scopeOpen, board],
  );
  const activeTopics = useMemo(
    () => topics.filter((t) => t.status !== "done" && t.status !== "archived"),
    [topics],
  );

  useEffect(() => {
    setOverlayOpen("jump-menu", menuOpen);
    return () => setOverlayOpen("jump-menu", false);
  }, [menuOpen]);

  useEffect(() => {
    setOverlayOpen("topic-scope", scopeOpen);
    return () => setOverlayOpen("topic-scope", false);
  }, [scopeOpen]);

  useEffect(() => {
    if (!menuOpen && !scopeOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuOpen && popRef.current && !popRef.current.contains(target)) setMenuOpen(false);
      if (scopeOpen && scopeRef.current && !scopeRef.current.contains(target)) setScopeOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setScopeOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, scopeOpen]);

  const { rootBranches, rootWorkers, childrenMap } = useMemo(() => {
    if (!menuOpen || !threads) {
      return {
        rootBranches: [] as ThreadRecord[],
        rootWorkers: [] as ThreadRecord[],
        childrenMap: new Map<string, ThreadRecord[]>(),
      };
    }
    const branches: ThreadRecord[] = [];
    const workers: ThreadRecord[] = [];
    const map = new Map<string, ThreadRecord[]>();
    for (const t of Object.values(threads)) {
      if (t.parentId === "main") {
        if (t.interactive) branches.push(t);
        else workers.push(t);
      } else {
        const list = map.get(t.parentId);
        if (list) list.push(t);
        else map.set(t.parentId, [t]);
      }
    }
    return { rootBranches: branches, rootWorkers: workers, childrenMap: map };
  }, [menuOpen, threads]);

  const submitFork = async () => {
    const label = forkInput.trim();
    setMenuOpen(false);
    setForkInput("");
    await forkBranch(label || undefined, label || "New branch");
  };

  return (
    <header
      className={cn(
        "relative flex shrink-0 select-none items-center gap-1.5 border-b border-border-seam bg-surface-scrim",
        showRailToggle ? "min-h-[52px] px-1.5" : "h-[40px] px-3",
        ownsLeftEdge && "pf-traffic-inset",
      )}
      data-tauri-drag-region
    >
      <div className="relative flex min-w-0 shrink items-center gap-0.5" ref={popRef}>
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
            <NavArrowButton label="Back" disabled={!canGoBack} onClick={goBack}>
              <ArrowLeft className="size-3.5" strokeWidth={1.7} />
            </NavArrowButton>
            <NavArrowButton label="Forward" disabled={!canGoForward} onClick={goForward}>
              <ArrowRight className="size-3.5" strokeWidth={1.7} />
            </NavArrowButton>
          </>
        )}
        <button
          type="button"
          className={cn(
            "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md text-[13px] font-semibold tracking-tight whitespace-nowrap text-heading-ink transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            showRailToggle ? "min-h-11 min-w-11 justify-center px-2.5" : "h-7 px-1.5",
            menuOpen && "bg-state-active",
          )}
          onClick={() => {
            setMainSurface("main");
            setScopeOpen(false);
            setMenuOpen((o) => !o);
          }}
          aria-expanded={menuOpen}
          title="Switch between Main, Branches, and Workers"
        >
          <span>Main</span>
        </button>

        {!currentBranch && topicFilters.length > 0 && (
          <div className="relative flex min-w-0 items-center" ref={scopeRef}>
            <span
              className="px-1 text-[13px] text-subtle-foreground/45 select-none"
              aria-hidden="true"
            >
              /
            </span>
            <button
              type="button"
              data-topic-scope-trigger=""
              className={cn(
                "inline-flex h-7 max-w-[260px] cursor-pointer items-center gap-1 rounded-md px-2 text-[13px] font-normal text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                scopeOpen && "bg-state-active text-foreground",
                topicFilters.length > 0 && "font-medium text-foreground",
              )}
              onClick={() => {
                setMenuOpen(false);
                setScopeOpen((o) => !o);
              }}
              aria-haspopup="menu"
              aria-expanded={scopeOpen}
              title="Filter Main, Status, and Composer by one or more Topics"
            >
              <span className="truncate">{scopeBreadcrumbLabel}</span>
              <ChevronDown
                className={cn(
                  "size-3 shrink-0 text-subtle-foreground transition-transform duration-150",
                  scopeOpen && "rotate-180",
                )}
                strokeWidth={1.75}
              />
            </button>

            {scopeOpen && (
              <div
                role="menu"
                aria-label="Topic scope"
                className="absolute left-0 top-[calc(100%+6px)] z-50 w-[332px] rounded-[11px] border border-border bg-popover p-1.5 text-popover-foreground shadow-xl"
              >
                <div className="px-2.5 pt-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wider text-subtle-foreground">
                  Filter scope
                </div>
                <button
                  type="button"
                  role="menuitem"
                  className={cn(
                    "flex w-full cursor-pointer items-center justify-between gap-3 rounded-[7px] px-2.5 py-2 text-left transition-colors hover:bg-state-hover",
                    topicFilters.length === 0 && "bg-state-active",
                  )}
                  onClick={() => {
                    setTopicFilter(null);
                    setScopeOpen(false);
                  }}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] font-medium text-foreground">
                        All Topics
                      </span>
                      {scopeStats?.all.lastTouchedAt && (
                        <span className="block text-[11px] text-subtle-foreground">
                          Updated {relativeTime(scopeStats.all.lastTouchedAt)}
                        </span>
                      )}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
                    {(scopeStats?.all.need ?? 0) > 0 && (
                      <span className="font-semibold text-[var(--pf-amber)]">
                        {scopeStats?.all.need} need
                      </span>
                    )}
                    {(scopeStats?.all.need ?? 0) > 0 && (scopeStats?.all.run ?? 0) > 0 && (
                      <span className="text-subtle-foreground/45">·</span>
                    )}
                    {(scopeStats?.all.run ?? 0) > 0 && (
                      <span className="font-medium text-[var(--pf-green)]">
                        {scopeStats?.all.run} run
                      </span>
                    )}
                    {topicFilters.length === 0 && <Check className="size-3 text-foreground" />}
                  </div>
                </button>

                {activeTopics.length > 0 && (
                  <>
                    <div className="my-1 h-px bg-border-seam" />
                    <div className="max-h-[300px] overflow-y-auto">
                      {activeTopics.map((topic) => {
                        const stat = scopeStats?.byTopic.get(topic.id);
                        const needCount = stat?.need ?? 0;
                        const runCount = stat?.run ?? 0;
                        const lastAt =
                          stat?.lastTouchedAt ?? topic.lastTouchedAt ?? topic.updatedAt ?? "";
                        const selected = topicFilterSet.has(topic.id);
                        return (
                          <div
                            key={topic.id}
                            className={cn(
                              "group/topic-row flex w-full items-center gap-1 rounded-[7px] pr-1.5 transition-colors hover:bg-state-hover",
                              selected && "bg-state-active",
                            )}
                          >
                            <button
                              type="button"
                              role="menuitem"
                              className="flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-2.5 px-2.5 py-2 text-left"
                              onClick={() => {
                                setTopicFilter(topic.id);
                                setScopeOpen(false);
                              }}
                            >
                              <div className="flex min-w-0 flex-1 items-start gap-2">
                                <span
                                  className="mt-0.5 shrink-0 font-mono text-[12px] text-subtle-foreground"
                                  aria-hidden="true"
                                >
                                  #
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate text-[12.5px] font-medium text-foreground">
                                    {topic.title}
                                  </span>
                                  {lastAt && (
                                    <span className="block text-[11px] text-subtle-foreground tabular-nums">
                                      Updated {relativeTime(lastAt)}
                                    </span>
                                  )}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
                                {needCount > 0 && (
                                  <span className="font-semibold text-[var(--pf-amber)]">
                                    {needCount} need
                                  </span>
                                )}
                                {needCount > 0 && runCount > 0 && (
                                  <span className="text-subtle-foreground/45">·</span>
                                )}
                                {runCount > 0 && (
                                  <span className="font-medium text-[var(--pf-green)]">
                                    {runCount} run
                                  </span>
                                )}
                                {needCount === 0 && runCount === 0 && lastAt && (
                                  <span className="text-subtle-foreground">
                                    {relativeTime(lastAt)}
                                  </span>
                                )}
                              </div>
                            </button>
                            <button
                              type="button"
                              aria-label={
                                selected
                                  ? `Remove ${topic.title} from watch list`
                                  : `Also watch ${topic.title}`
                              }
                              aria-pressed={selected}
                              title={
                                selected ? "Remove from watched Topics" : "Add to watched Topics"
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleTopicFilter(topic.id);
                              }}
                              className={cn(
                                "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors hover:bg-background/70 hover:text-foreground",
                                selected
                                  ? "text-foreground"
                                  : "opacity-45 group-hover/topic-row:opacity-100",
                              )}
                            >
                              {selected ? (
                                <Check className="size-3" strokeWidth={2.2} />
                              ) : (
                                <Plus className="size-3" strokeWidth={2} />
                              )}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className="my-1 h-px bg-border-seam" />
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                  onClick={() => {
                    setScopeOpen(false);
                    setTopicFilter(null);
                  }}
                >
                  <span>Clear project filter</span>
                  <ExternalLink className="size-3 shrink-0 text-subtle-foreground" />
                </button>
              </div>
            )}
          </div>
        )}

        {currentBranch && (
          <>
            <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground/70" />
            <button
              type="button"
              className="inline-flex h-7 max-w-[220px] cursor-pointer items-center gap-1.5 rounded-md bg-surface-recessed px-2 text-xs font-medium text-foreground transition-colors hover:bg-state-hover"
              onClick={() => setMenuOpen((o) => !o)}
              title={currentBranch.goal}
            >
              <GitBranch className="size-3 shrink-0 text-timeline-accent" strokeWidth={1.75} />
              <span className="truncate">{currentBranch.title}</span>
            </button>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={stepOut}
              title="Return to Main"
              aria-label="Return to Main"
            >
              <X className="size-3.5" />
            </Button>
          </>
        )}

        {menuOpen && (
          <div className="absolute left-0 top-[calc(100%+6px)] z-50 w-[310px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
            <div className="max-h-[380px] overflow-y-auto">
              <div className="px-2 py-1.5 text-[11px] font-medium text-subtle-foreground">
                Trunk &amp; Branches
              </div>
              <button
                type="button"
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover",
                  !branchId && "bg-state-active font-medium text-foreground",
                )}
                onClick={() => {
                  stepOut();
                  setMenuOpen(false);
                }}
              >
                <span className="font-semibold text-foreground">Main</span>
                <span className="ml-auto text-[11px] text-subtle-foreground">trunk</span>
              </button>

              {rootBranches.map((br) => {
                const kids = childrenMap.get(br.id) ?? [];
                return (
                  <div key={br.id}>
                    <button
                      type="button"
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 pl-4 text-left text-xs transition-colors hover:bg-state-hover",
                        branchId === br.id
                          ? "bg-state-active font-medium text-foreground"
                          : "text-foreground",
                      )}
                      onClick={() => {
                        stepIntoBranch(br.id);
                        setMenuOpen(false);
                      }}
                    >
                      <GitBranch className="size-3.5 shrink-0 text-timeline-accent" />
                      <span className="min-w-0 flex-1 truncate">{br.title}</span>
                      <span className="shrink-0 text-[11px] text-subtle-foreground">
                        {br.status}
                      </span>
                    </button>
                    {kids.map((w) => (
                      <button
                        key={w.id}
                        type="button"
                        className="flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 pl-7 text-left text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                        onClick={() => {
                          stepIntoBranch(w.id);
                          setMenuOpen(false);
                        }}
                      >
                        <Cpu className="size-3 shrink-0 text-success-foreground" />
                        <span className="min-w-0 flex-1 truncate">{w.title}</span>
                        <span className="shrink-0 text-[11px] text-subtle-foreground">
                          {w.status.replace(/_/g, " ")}
                        </span>
                      </button>
                    ))}
                  </div>
                );
              })}

              {rootWorkers.length > 0 && (
                <>
                  <div className="mt-1 px-2 py-1.5 text-[11px] font-medium text-subtle-foreground">
                    Workers
                  </div>
                  {rootWorkers.slice(0, 6).map((w) => (
                    <button
                      key={w.id}
                      type="button"
                      className="flex w-full cursor-pointer items-center gap-2 rounded-md py-1.5 pr-2 pl-4 text-left text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                      onClick={() => {
                        stepIntoBranch(w.id);
                        setMenuOpen(false);
                      }}
                    >
                      <Cpu className="size-3 shrink-0 text-subtle-foreground" />
                      <span className="min-w-0 flex-1 truncate">{w.title}</span>
                      <span className="shrink-0 text-[11px] text-subtle-foreground">
                        {w.status.replace(/_/g, " ")}
                      </span>
                    </button>
                  ))}
                </>
              )}

              <div className="my-1.5 h-px bg-border-seam" />
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitFork();
                }}
                className="flex items-center gap-1.5 px-1 pb-0.5"
              >
                <input
                  className="h-7 min-w-0 flex-1 rounded-md border border-border bg-surface-recessed px-2 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  placeholder="Branch title or focus…"
                  value={forkInput}
                  onChange={(e) => setForkInput(e.target.value)}
                />
                <Button type="submit" size="sm" className="h-7 px-2.5">
                  <Plus className="size-3" />
                  <span>Fork</span>
                </Button>
              </form>
            </div>
          </div>
        )}
      </div>

      <div className="min-w-2 flex-1 self-stretch" data-tauri-drag-region />

      {!currentBranch && (
        <SegmentedControl
          ariaLabel="Main view mode"
          value={mainViewMode}
          onChange={setMainViewMode}
          items={[
            { id: "chat", label: "Chat", title: "Conversation stream" },
            { id: "ledger", label: "Ledger", title: "Zoomed-out work tree" },
          ]}
          className="mr-1 shrink-0"
        />
      )}

      {showWinControls && <WindowControls />}
    </header>
  );
}
