import { MoreHorizontal } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  data,
  effectiveTopicFilters,
  enableMonologue,
  mergeProjects,
  refreshMonologueStatus,
  setOverlayOpen,
  ui,
  updateProject,
} from "../lib/app";
import { useStore } from "../lib/store";
import type { Topic } from "../lib/types";
import { Row, Stack, Surface, Text } from "../ui";
import { cn } from "./ui/utils";

export const DEFAULT_DELEGATED_CADENCE_MINUTES = 360;

export function formatLastCheckedLabel(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "Not checked yet";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Not checked yet";
  const diffMin = Math.max(0, Math.floor((nowMs - ms) / 60_000));
  if (diffMin < 1) return "Last checked just now";
  if (diffMin < 60) return `Last checked ${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Last checked ${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `Last checked ${diffDays}d ago`;
}

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "parked", label: "Parked" },
  { value: "done", label: "Done" },
  { value: "dropped", label: "Archived" },
] as const;

const CADENCE_OPTIONS = [
  { value: 60, label: "Every 1h" },
  { value: 180, label: "Every 3h" },
  { value: 360, label: "Every 6h" },
  { value: 720, label: "Every 12h" },
  { value: 1440, label: "Daily" },
] as const;

const PRIORITY_OPTIONS = [
  { value: 2, label: "High" },
  { value: 0, label: "Normal" },
  { value: -1, label: "Low" },
] as const;

const MergeMenuList = memo(function MergeMenuList({
  currentId,
  onSelect,
}: {
  currentId: string;
  onSelect: (targetId: string) => void;
}) {
  const topics = useStore(data, (s) => s.topics);
  const [filter, setFilter] = useState("");
  const targets = useMemo(
    () => topics.filter((t) => t.id !== currentId && t.status !== "done" && t.status !== "dropped"),
    [topics, currentId],
  );
  const visibleTargets = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return targets;
    return targets.filter((t) => t.title.toLowerCase().includes(q));
  }, [targets, filter]);

  if (targets.length === 0) return null;
  return (
    <>
      <div className="my-1 border-t border-border-seam" />
      <div className="px-2.5 py-1 text-[10.5px] font-medium text-subtle-foreground">
        Merge into…
      </div>
      {(targets.length > 8 || filter.length > 0) && (
        <div className="px-2 pb-1">
          <input
            type="search"
            aria-label="Filter merge targets"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter projects…"
            className="h-7 w-full rounded-[5px] border border-border-seam bg-background px-2 text-[11.5px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
          />
        </div>
      )}
      <div data-merge-menu-list="" className="max-h-56 overflow-y-auto overscroll-contain">
        {visibleTargets.length === 0 ? (
          <div className="px-2.5 py-1.5 text-[11.5px] text-subtle-foreground">
            No matching projects
          </div>
        ) : (
          visibleTargets.map((target) => (
            <button
              key={target.id}
              type="button"
              role="menuitem"
              onClick={() => onSelect(target.id)}
              className="flex w-full cursor-pointer items-center truncate rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              {target.title}
            </button>
          ))
        )}
      </div>
    </>
  );
});

export function ProjectHeaderStrip({ topic }: { topic: Topic }) {
  const [goalDraft, setGoalDraft] = useState(topic.standingBar ?? "");
  const [menuOpen, setMenuOpen] = useState(false);
  const monologueEnabled = useStore(data, (s) => s.monologueEnabled);
  const [enablingMonologue, setEnablingMonologue] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const isDelegated = topic.ownershipMode === "delegated";

  useEffect(() => {
    // topic.id is a trigger only: switching projects must reset the draft
    // even when the standing bar text is unchanged.
    void topic.id;
    setGoalDraft(topic.standingBar ?? "");
  }, [topic.id, topic.standingBar]);

  useEffect(() => {
    void topic.id;
    if (!isDelegated) return;
    void refreshMonologueStatus();
  }, [isDelegated, topic.id]);

  const handleEnableMonologue = useCallback(async () => {
    if (enablingMonologue) return;
    setEnablingMonologue(true);
    try {
      await enableMonologue();
    } finally {
      setEnablingMonologue(false);
    }
  }, [enablingMonologue]);

  useEffect(() => {
    setOverlayOpen("project-actions-menu", menuOpen);
    if (!menuOpen) return () => setOverlayOpen("project-actions-menu", false);
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      setOverlayOpen("project-actions-menu", false);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const currentStatus = (topic.status || "active").toLowerCase();
  const currentCadence = topic.checkIntervalMinutes ?? DEFAULT_DELEGATED_CADENCE_MINUTES;
  const currentPriority = (topic.priority ?? 0) >= 2 ? 2 : (topic.priority ?? 0) <= -1 ? -1 : 0;
  const isInactiveDelegated =
    isDelegated && (currentStatus === "parked" || currentStatus === "queued");
  const isMonologuePaused = isDelegated && currentStatus === "active" && monologueEnabled === false;

  const commitGoal = () => {
    const clean = goalDraft.trim();
    const prev = (topic.standingBar ?? "").trim();
    if (clean === prev) return;
    void updateProject(topic.id, { standingBar: clean || null });
  };

  return (
    <Surface
      level="raised"
      bordered="bottom"
      className="shrink-0 px-6 py-2.5"
      data-project-header-strip={topic.id}
    >
      <Stack gap="xs" className="mx-auto max-w-[760px]">
        <Row justify="between" gap="sm" align="start" className="flex-nowrap">
          <Row gap="sm" wrap className="min-w-0 flex-1">
            <select
              aria-label="Project status"
              value={
                STATUS_OPTIONS.some((o) => o.value === currentStatus) ? currentStatus : "active"
              }
              onChange={(e) => void updateProject(topic.id, { status: e.target.value })}
              className="h-7 cursor-pointer rounded-[6px] border border-border-seam bg-background px-2 text-[12px] font-medium text-foreground focus:border-input focus:outline-none"
            >
              {STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              role="switch"
              aria-checked={isDelegated}
              data-delegated-toggle=""
              onClick={() =>
                void updateProject(topic.id, {
                  ownershipMode: isDelegated ? "pairing" : "delegated",
                })
              }
              className={cn(
                "inline-flex h-7 cursor-pointer items-center gap-2 rounded-[6px] border px-2.5 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                isDelegated
                  ? "border-[var(--sem-info-border)] bg-[var(--sem-info-surface)] text-heading-ink"
                  : "border-border-seam bg-background text-muted-foreground hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "relative inline-flex h-3.5 w-6 items-center rounded-full transition-colors",
                  isDelegated ? "bg-[var(--sem-info)]" : "bg-muted",
                )}
              >
                <span
                  className={cn(
                    "inline-block size-2.5 rounded-full bg-background transition-transform",
                    isDelegated ? "translate-x-3" : "translate-x-0.5",
                  )}
                />
              </span>
              <span>Delegated</span>
            </button>

            {isDelegated && (
              <Row gap="xs">
                <Text variant="micro" tone="subtle">
                  Cadence
                </Text>
                <select
                  aria-label="Check cadence"
                  value={currentCadence}
                  onChange={(e) =>
                    void updateProject(topic.id, { checkIntervalMinutes: Number(e.target.value) })
                  }
                  className="h-7 cursor-pointer rounded-[6px] border border-border-seam bg-background px-2 text-[12px] text-foreground focus:border-input focus:outline-none"
                >
                  {CADENCE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </Row>
            )}

            <Row gap="xs">
              <Text variant="micro" tone="subtle">
                Priority
              </Text>
              <select
                aria-label="Project priority"
                value={currentPriority}
                onChange={(e) => void updateProject(topic.id, { priority: Number(e.target.value) })}
                className="h-7 cursor-pointer rounded-[6px] border border-border-seam bg-background px-2 text-[12px] text-foreground focus:border-input focus:outline-none"
              >
                {PRIORITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </Row>

            {isMonologuePaused && (
              <Row gap="xs" align="center" className="shrink-0" data-monologue-paused="">
                <Text variant="micro" tone="warning" className="whitespace-nowrap">
                  Monologue paused
                </Text>
                <button
                  type="button"
                  disabled={enablingMonologue}
                  onClick={() => void handleEnableMonologue()}
                  className="inline-flex h-6 cursor-pointer items-center whitespace-nowrap rounded-[5px] border border-[var(--sem-warning-border)] bg-[var(--sem-warning-surface)] px-2 text-[11px] font-medium text-[var(--sem-warning)] transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
                >
                  {enablingMonologue ? "Enabling…" : "Enable Monologue"}
                </button>
              </Row>
            )}

            {isInactiveDelegated && (
              <Text variant="micro" tone="subtle" data-delegated-inactive="">
                Paused while {currentStatus}
              </Text>
            )}

            {isDelegated && !isMonologuePaused && !isInactiveDelegated && (
              <Text
                variant="micro"
                tone="subtle"
                className="tabular-nums"
                data-last-checked=""
                title={topic.lastReconciledAt ?? undefined}
              >
                {formatLastCheckedLabel(topic.lastReconciledAt)}
              </Text>
            )}
          </Row>

          <div className="relative" ref={menuRef}>
            <button
              type="button"
              aria-label="Project actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[6px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              <MoreHorizontal className="size-4" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-8 z-40 w-48 rounded-[8px] border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void updateProject(topic.id, { status: "dropped" });
                  }}
                  className="flex w-full cursor-pointer items-center rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-foreground hover:bg-state-hover"
                >
                  Archive project
                </button>
                <MergeMenuList
                  currentId={topic.id}
                  onSelect={(targetId) => {
                    setMenuOpen(false);
                    void mergeProjects(topic.id, targetId);
                  }}
                />
              </div>
            )}
          </div>
        </Row>

        <Row gap="sm" align="center">
          <Text variant="micro" tone="subtle" className="shrink-0">
            Standing goal
          </Text>
          <input
            type="text"
            aria-label="Standing goal"
            value={goalDraft}
            onChange={(e) => setGoalDraft(e.target.value)}
            onBlur={commitGoal}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.currentTarget.blur();
              } else if (e.key === "Escape") {
                setGoalDraft(topic.standingBar ?? "");
                e.currentTarget.blur();
              }
            }}
            placeholder={
              isDelegated
                ? "Describe what healthy or done looks like…"
                : "Optional goal for this project…"
            }
            className="h-6 min-w-0 flex-1 rounded-[4px] bg-transparent px-1.5 text-[12.5px] text-foreground placeholder:text-subtle-foreground transition-colors hover:bg-state-hover focus:bg-background focus:outline-none focus:ring-1 focus:ring-border"
          />
        </Row>
      </Stack>
    </Surface>
  );
}

/**
 * Isolated subscriber so `App` never subscribes to `data.topics` or re-renders
 * the entire shell whenever a Project updates or quiet count clears.
 */
export const ActiveProjectHeaderStrip = memo(function ActiveProjectHeaderStrip() {
  const mainSurface = useStore(ui, (s) => s.mainSurface);
  const branchId = useStore(data, (s) => s.branchId);
  const topicId = useStore(ui, (s) => {
    const ids = effectiveTopicFilters(s);
    return ids.length === 1 ? (ids[0] ?? null) : null;
  });
  const activeTopic = useStore(data, (s) =>
    topicId ? (s.topics.find((t) => t.id === topicId) ?? null) : null,
  );
  if (mainSurface !== "main" || branchId || !activeTopic) return null;
  return <ProjectHeaderStrip topic={activeTopic} />;
});
