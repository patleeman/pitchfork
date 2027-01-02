import {
  ArrowDownUp,
  BookOpen,
  ChevronDown,
  ChevronRight,
  LayoutGrid,
  MessageSquare,
  Plus,
  RefreshCw,
  Settings,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  createProject,
  data,
  effectiveTopicFilters,
  focusProject,
  openSettings,
  openThreadTab,
  setMainSurface,
  ui,
} from "../lib/app";
import { isEmbedRequest, wantsTourMode } from "../lib/embed";
import { relativeTime } from "../lib/format";
import { useStore } from "../lib/store";
import { TOUR_WORKER_IDS } from "../lib/tour-fixture";
import { tourState } from "../lib/tour-player";
import { ACTIVE_STATUSES, type ThreadRecord, type Topic } from "../lib/types";
import { handleNestedFormEscape, nextDrawerTrapTarget } from "../lib/viewport";
import { ActionButton, Row, Text } from "../ui";
import {
  formatHostTooltip,
  hostStatusCue,
  hostStatusTone,
  ServerSwitcherPopover,
} from "./ServerSwitcherPopover";
import { ThemePopoverTrigger } from "./ThemePopover";
import { UpdateReadyPill } from "./UpdateReadyPill";
import { cn } from "./ui/utils";

export { formatHostTooltip, hostStatusCue, hostStatusTone };

export type ProjectSortMode = "priority" | "recent";

/** True when a Project has autonomous delegated ownership (`ownershipMode === "delegated"`). */
export function isDelegatedProject(topic: Topic): boolean {
  const status = (topic.status || "active").toLowerCase();
  if (status === "done" || status === "dropped" || status === "parked" || status === "archived") {
    return false;
  }
  return topic.ownershipMode === "delegated";
}

/** Most recent activity ISO timestamp across a Project and its linked threads. */
export function latestProjectActivityIso(
  topic: Topic,
  threads: Readonly<Record<string, ThreadRecord>>,
): string | null {
  let bestIso: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  const consider = (iso?: string | null) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return;
    if (ms > bestMs) {
      bestMs = ms;
      bestIso = iso;
    }
  };
  consider(topic.lastTouchedAt);
  consider(topic.updatedAt);
  for (const tid of topic.threadIds) {
    const thr = threads[tid];
    if (!thr) continue;
    consider(thr.updatedAt);
    consider(thr.sealedAt);
    consider(thr.createdAt);
  }
  return bestIso;
}

/** Format cadence interval (minutes) as a short plain-English label. */
export function formatCadenceShort(minutes?: number | null): string {
  if (!minutes || minutes <= 0) return "";
  if (minutes % 1440 === 0) {
    const d = minutes / 1440;
    return d === 1 ? "1d" : `${d}d`;
  }
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** Concise second-line status blurb for a Project row in the left rail. */
export function projectRowBlurb(
  topic: Topic,
  threads: Readonly<Record<string, ThreadRecord>>,
  monologueEnabled?: boolean | null,
): { text: string; tone: "default" | "warning" | "muted" } {
  const status = (topic.status || "active").toLowerCase();
  if (status === "parked") {
    return { text: topic.summary?.trim() || "Put aside", tone: "muted" };
  }
  if (status === "done" || status === "dropped" || status === "archived") {
    return {
      text: topic.summary?.trim() || (status === "done" ? "Done" : "Archived"),
      tone: "muted",
    };
  }

  const ds = topic.delegationState;
  const runningCount = topic.threadIds.reduce((acc, tid) => {
    const thr = threads[tid];
    if (!thr || thr.interactive || thr.sealedAt || thr.role === "reviewer") return acc;
    return ACTIVE_STATUSES.includes(thr.status) ? acc + 1 : acc;
  }, 0);

  if (ds === "waiting_on_you") {
    return { text: topic.nextAction?.trim() || "Waiting on you", tone: "warning" };
  }
  if (ds === "stalled") {
    return { text: topic.nextAction?.trim() || "Stalled", tone: "warning" };
  }
  if (topic.ownershipMode === "delegated") {
    if (monologueEnabled === false) {
      return { text: "Monologue paused", tone: "warning" };
    }
    if (topic.nextAction?.trim()) return { text: topic.nextAction.trim(), tone: "default" };
    const cadence = formatCadenceShort(topic.checkIntervalMinutes);
    if (cadence) return { text: `Running, next update in ${cadence}`, tone: "default" };
    return { text: topic.summary?.trim() || "Delegated", tone: "default" };
  }
  if (runningCount > 0 && !topic.nextAction?.trim()) {
    return {
      text: `${runningCount} ${runningCount === 1 ? "worker" : "workers"} running`,
      tone: "default",
    };
  }
  return {
    text: topic.nextAction?.trim() || topic.summary?.trim() || "Active",
    tone: "default",
  };
}

/** Sorts Projects into active, parked (at bottom of Projects), and older (done/dropped). */
export function partitionAndSortProjects(
  topics: readonly Topic[],
  threads: Readonly<Record<string, ThreadRecord>>,
  sortMode: ProjectSortMode,
): { active: Topic[]; parked: Topic[]; older: Topic[] } {
  const active: Topic[] = [];
  const parked: Topic[] = [];
  const older: Topic[] = [];

  for (const topic of topics) {
    const status = (topic.status || "active").toLowerCase();
    if (status === "done" || status === "dropped" || status === "archived") {
      older.push(topic);
    } else if (status === "parked") {
      parked.push(topic);
    } else {
      active.push(topic);
    }
  }

  const compare = (a: Topic, b: Topic) => {
    if (sortMode === "priority") {
      const pa = a.priority ?? 0;
      const pb = b.priority ?? 0;
      if (pb !== pa) return pb - pa;
      const wa = a.delegationState === "waiting_on_you" ? 1 : 0;
      const wb = b.delegationState === "waiting_on_you" ? 1 : 0;
      if (wb !== wa) return wb - wa;
    }
    const ta = Date.parse(latestProjectActivityIso(a, threads) ?? "") || 0;
    const tb = Date.parse(latestProjectActivityIso(b, threads) ?? "") || 0;
    if (tb !== ta) return tb - ta;
    return a.title.localeCompare(b.title);
  };

  active.sort(compare);
  parked.sort(compare);
  older.sort(compare);
  return { active, parked, older };
}

const InlineNewProjectForm = memo(function InlineNewProjectForm({
  onClose,
}: {
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [delegated, setDelegated] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = title.trim();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      const ok = await createProject({
        title: clean,
        ownershipMode: delegated ? "delegated" : "pairing",
      });
      if (ok) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => {
        handleNestedFormEscape(e, onClose);
      }}
      className="mx-2 my-1.5 rounded-[7px] border border-border-seam bg-surface-raised p-2"
    >
      <input
        ref={inputRef}
        type="text"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder="Project name…"
        aria-label="New project name"
        className="h-7 w-full rounded-[5px] border border-border-seam bg-background px-2 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
      />
      <Row justify="between" className="mt-2">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none">
          <input
            type="checkbox"
            checked={delegated}
            onChange={(e) => setDelegated(e.target.checked)}
            className="size-3 accent-[var(--sem-info)]"
          />
          <span>Delegated</span>
        </label>
        <Row gap="xs">
          <ActionButton variant="ghost" size="xs" onClick={onClose} aria-label="Cancel new project">
            <X className="size-3" />
          </ActionButton>
          <ActionButton
            type="submit"
            variant="primary"
            size="xs"
            disabled={!title.trim() || submitting}
          >
            Create
          </ActionButton>
        </Row>
      </Row>
    </form>
  );
});

export interface EaLeftRailProps {
  /** Renders as a dismissible slide-over drawer on narrow viewports. */
  overlay?: boolean;
  /** Called after navigating so a mobile overlay drawer closes cleanly. */
  onNavigate?: () => void;
  /** Called when the mobile drawer close button is clicked. */
  onClose?: () => void;
}

export function EaLeftRail({ overlay = false, onNavigate, onClose }: EaLeftRailProps = {}) {
  const mainSurface = useStore(ui, (s) => s.mainSurface);
  const topicFilters = useStore(ui, (s) => effectiveTopicFilters(s));
  const activeProjectId = topicFilters.length === 1 ? (topicFilters[0] ?? null) : null;

  const topics = useStore(data, (s) => s.topics);
  const threads = useStore(data, (s) => s.threads);
  const monologueEnabled = useStore(data, (s) => s.monologueEnabled);
  const providerUpdateCount = useStore(data, (s) => s.providerUpdateCount);
  const tourMode = wantsTourMode();
  const tourReducedMotion = useStore(tourState, (s) => s.reducedMotion);
  const tourAgents = useMemo(() => {
    if (!tourMode) return [];
    const orderedIds = [TOUR_WORKER_IDS.promo, TOUR_WORKER_IDS.copy, TOUR_WORKER_IDS.webhook];
    return orderedIds.map((id) => threads[id]).filter((t): t is ThreadRecord => Boolean(t));
  }, [tourMode, threads]);

  const [sortMode, setSortMode] = useState<ProjectSortMode>("priority");
  const [creatingProject, setCreatingProject] = useState(false);
  const [olderOpen, setOlderOpen] = useState(false);

  const { active, parked, older } = useMemo(
    () => partitionAndSortProjects(topics, threads, sortMode),
    [topics, threads, sortMode],
  );

  const renderProjectRow = (topic: Topic, muted = false) => {
    const selected = mainSurface === "main" && activeProjectId === topic.id;
    const delegated = isDelegatedProject(topic);
    const hasUnreadQuiet = (topic.unreadQuietCount ?? 0) > 0;
    const iso = latestProjectActivityIso(topic, threads);
    const rel = iso ? relativeTime(iso) : "";
    const blurb = projectRowBlurb(topic, threads, monologueEnabled);

    return (
      <button
        key={topic.id}
        type="button"
        data-project-row={topic.id}
        aria-current={selected ? "true" : undefined}
        onClick={() => {
          focusProject(topic.id);
          onNavigate?.();
        }}
        className={cn(
          "flex w-full cursor-pointer flex-col gap-0.5 rounded-[7px] px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          selected ? "bg-state-active text-heading-ink" : "hover:bg-state-hover",
        )}
      >
        <span className="flex w-full items-center gap-1.5">
          {delegated && (
            <RefreshCw
              className={cn(
                "size-3 shrink-0",
                selected ? "text-foreground/85" : "text-subtle-foreground",
              )}
              strokeWidth={1.75}
              aria-label="Delegated project"
            />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-[12.5px] font-medium",
              selected ? "text-heading-ink" : muted ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {topic.title}
          </span>
          {hasUnreadQuiet && (
            <span
              data-unread-quiet-dot={topic.id}
              className="size-1.5 shrink-0 rounded-full bg-[var(--sem-info)]"
              role="img"
              aria-label="Unread quiet updates"
              title={`${topic.unreadQuietCount} unread quiet ${topic.unreadQuietCount === 1 ? "update" : "updates"}`}
            />
          )}
          {rel && (
            <span
              className={cn(
                "shrink-0 text-[11px] tabular-nums",
                selected ? "text-foreground/80" : "text-subtle-foreground",
              )}
            >
              {rel}
            </span>
          )}
        </span>
        <span
          className={cn(
            "truncate text-[11.5px]",
            blurb.tone === "warning"
              ? "text-[var(--sem-warning)]"
              : selected
                ? "text-foreground/80"
                : blurb.tone === "muted"
                  ? "text-muted-foreground"
                  : "text-subtle-foreground",
          )}
        >
          {blurb.text}
        </span>
      </button>
    );
  };

  const railRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const newProjectBtnRef = useRef<HTMLButtonElement>(null);
  const closeCreatingProject = () => {
    setCreatingProject(false);
    requestAnimationFrame(() => newProjectBtnRef.current?.focus());
  };

  useEffect(() => {
    if (!overlay) return;
    closeBtnRef.current?.focus();
    const drawer = railRef.current;
    if (!drawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const focusable = Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.offsetParent !== null && !el.hasAttribute("inert"));
      if (focusable.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const target = nextDrawerTrapTarget(
        focusable,
        active,
        e.shiftKey,
        Boolean(active && drawer.contains(active)),
      );
      if (target) {
        e.preventDefault();
        target.focus();
      }
    };
    drawer.addEventListener("keydown", onKeyDown);
    return () => drawer.removeEventListener("keydown", onKeyDown);
  }, [overlay]);

  const railContent = (
    <>
      {/* Top traffic-light spacer on macOS Tauri; compact inset in ?embed=1 or overlay */}
      {overlay ? (
        <div className="flex min-h-[48px] shrink-0 items-center justify-between border-b border-border-seam pl-3 pr-1.5">
          <span className="text-[12.5px] font-semibold tracking-tight text-heading-ink">
            Navigation
          </span>
          <button
            ref={closeBtnRef}
            type="button"
            aria-label="Close navigation"
            onClick={onClose}
            className="inline-flex size-11 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        </div>
      ) : isEmbedRequest() ? (
        <div className="h-2 shrink-0" />
      ) : (
        <div className="h-[38px] shrink-0" data-tauri-drag-region />
      )}

      {/* Top 3 calm nav links */}
      <nav aria-label="Workspace sections" className="flex flex-col gap-0.5 px-2 pb-2">
        <button
          type="button"
          data-nav-item="main"
          aria-current={mainSurface === "main" && !activeProjectId ? "page" : undefined}
          onClick={() => {
            focusProject(null);
            onNavigate?.();
          }}
          className={cn(
            "flex w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            overlay ? "min-h-11" : "h-8",
            mainSurface === "main" && !activeProjectId
              ? "bg-state-active font-medium text-heading-ink"
              : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <MessageSquare className="size-3.5 shrink-0" strokeWidth={1.7} />
          <span>Main</span>
        </button>

        <button
          type="button"
          data-nav-item="library"
          aria-current={mainSurface === "library" ? "page" : undefined}
          onClick={() => {
            setMainSurface("library");
            onNavigate?.();
          }}
          className={cn(
            "flex w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            overlay ? "min-h-11" : "h-8",
            mainSurface === "library"
              ? "bg-state-active font-medium text-heading-ink"
              : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <LayoutGrid className="size-3.5 shrink-0" strokeWidth={1.7} />
          <span>Library</span>
        </button>

        <button
          type="button"
          data-nav-item="wiki"
          aria-current={mainSurface === "wiki" ? "page" : undefined}
          onClick={() => {
            setMainSurface("wiki");
            onNavigate?.();
          }}
          className={cn(
            "flex w-full cursor-pointer items-center gap-2.5 rounded-[7px] px-2.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            overlay ? "min-h-11" : "h-8",
            mainSurface === "wiki"
              ? "bg-state-active font-medium text-heading-ink"
              : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
          )}
        >
          <BookOpen className="size-3.5 shrink-0" strokeWidth={1.7} />
          <span>Wiki</span>
        </button>
      </nav>

      <div className="mx-3 border-t border-border-seam" />

      {/* Live simulated agents list (strictly visible in ?embed=1&tour=1) */}
      {tourMode && tourAgents.length > 0 && (
        <>
          <div className="shrink-0 px-2 pt-2 pb-1" data-tour-agents-section="">
            <div className="flex items-center justify-between px-1 pb-0.5">
              <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-subtle-foreground">
                Agents
              </span>
              <span className="text-[10px] text-subtle-foreground tabular-nums">
                {tourAgents.filter((a) => a.status === "active").length} active
              </span>
            </div>
            <div className="flex flex-col gap-px">
              {tourAgents.map((agent) => {
                const isActive = agent.status === "active";
                const statusLabel = isActive
                  ? "Working…"
                  : agent.status === "landed"
                    ? "Merged"
                    : agent.status.replace(/_/g, " ");
                return (
                  <button
                    key={agent.id}
                    type="button"
                    data-tour-agent-row={agent.id}
                    data-tour-agent-status={agent.status}
                    onClick={() => {
                      openThreadTab(agent.id);
                      onNavigate?.();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1 text-left transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        isActive
                          ? cn("bg-[var(--pf-green)]", !tourReducedMotion && "pf-live-dot")
                          : "bg-subtle-foreground/45",
                      )}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 leading-tight">
                      <span className="block truncate text-[12px] font-medium text-foreground">
                        {agent.title}
                      </span>
                      <span
                        className={cn(
                          "block truncate text-[10.5px]",
                          isActive ? "text-[var(--pf-green)]" : "text-subtle-foreground",
                        )}
                      >
                        {statusLabel}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="mx-3 border-t border-border-seam" />
        </>
      )}

      {/* Curated Projects list */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between px-3 pt-2.5 pb-1">
          <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-subtle-foreground">
            Projects
          </span>
          <Row gap="xs">
            <button
              type="button"
              data-project-sort-toggle=""
              onClick={() => setSortMode((m) => (m === "priority" ? "recent" : "priority"))}
              title={`Sort by ${sortMode === "priority" ? "Recent" : "Priority"}`}
              className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-[4px] px-1 text-[10.5px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              <ArrowDownUp className="size-2.5" strokeWidth={1.75} />
              <span>{sortMode === "priority" ? "Priority" : "Recent"}</span>
            </button>
            <button
              ref={newProjectBtnRef}
              type="button"
              data-new-project-btn=""
              onClick={() => setCreatingProject((v) => !v)}
              aria-label="New Project"
              title="New Project"
              className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[4px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              <Plus className="size-3.5" strokeWidth={1.75} />
            </button>
          </Row>
        </div>

        {creatingProject && <InlineNewProjectForm onClose={closeCreatingProject} />}

        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-3">
          {active.map((t) => renderProjectRow(t, false))}
          {parked.length > 0 && (
            <div className="mt-1 flex flex-col gap-0.5">
              {parked.map((t) => renderProjectRow(t, true))}
            </div>
          )}

          {active.length === 0 && parked.length === 0 && !creatingProject && (
            <Text variant="micro" tone="subtle" className="px-2.5 py-2">
              No active projects yet.
            </Text>
          )}

          {older.length > 0 && (
            <div className="mt-1.5">
              <button
                type="button"
                aria-expanded={olderOpen}
                onClick={() => setOlderOpen((v) => !v)}
                className="flex w-full cursor-pointer items-center gap-1 rounded-[6px] px-2 py-1 text-[11.5px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
              >
                {olderOpen ? (
                  <ChevronDown className="size-3 shrink-0" />
                ) : (
                  <ChevronRight className="size-3 shrink-0" />
                )}
                <span>Older Projects</span>
              </button>
              {olderOpen && (
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {older.map((t) => renderProjectRow(t, true))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Quiet hot-update reload pill (only visible once a new bundle is verified) */}
      <div className="px-2 pb-1.5 empty:hidden">
        <UpdateReadyPill />
      </div>

      {/* Bottom footer */}
      <div
        data-rail-footer=""
        className="flex min-w-0 flex-col gap-0.5 border-t border-border-seam px-2 py-1.5"
      >
        <ServerSwitcherPopover />

        <Row justify="between" gap="xs" className="min-w-0">
          <button
            type="button"
            data-settings-nav-btn=""
            aria-label={
              providerUpdateCount > 0
                ? `Settings (${providerUpdateCount} provider ${providerUpdateCount === 1 ? "update" : "updates"} available)`
                : "Settings"
            }
            title={
              providerUpdateCount > 0
                ? `${providerUpdateCount} provider ${providerUpdateCount === 1 ? "update" : "updates"} available`
                : "Settings"
            }
            onClick={() => {
              openSettings(providerUpdateCount > 0 ? "providers" : undefined);
              onNavigate?.();
            }}
            className="inline-flex h-7 min-w-0 cursor-pointer items-center gap-2 rounded-[6px] px-2 text-[12px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <Settings className="size-3.5 shrink-0" strokeWidth={1.7} />
            <span className="truncate">Settings</span>
            {providerUpdateCount > 0 && (
              <span
                data-provider-update-dot=""
                className="size-1.5 shrink-0 rounded-full bg-[var(--sem-info)]"
                role="img"
                aria-label={`${providerUpdateCount} provider ${providerUpdateCount === 1 ? "update" : "updates"} available`}
              />
            )}
          </button>

          <ThemePopoverTrigger />
        </Row>
      </div>
    </>
  );

  if (overlay) {
    return (
      <div
        ref={(el) => {
          railRef.current = el;
        }}
        data-pf-rail=""
        data-rail-overlay="1"
        role="dialog"
        aria-modal="true"
        aria-label="Primary navigation"
        className="fixed inset-y-0 left-0 z-40 flex h-full w-[264px] max-w-[82vw] shrink-0 flex-col overflow-hidden border-r border-border-seam bg-sidebar shadow-2xl select-none"
      >
        {railContent}
      </div>
    );
  }

  return (
    <aside
      ref={(el) => {
        railRef.current = el;
      }}
      data-pf-rail=""
      aria-label="Primary navigation"
      className="flex h-full w-[224px] shrink-0 flex-col overflow-hidden border-r border-border-seam bg-sidebar select-none"
    >
      {railContent}
    </aside>
  );
}
