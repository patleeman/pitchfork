import { AlertCircle, ArrowUpRight, ChevronRight } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  activeTurnsForOwner,
  api,
  data,
  stepIntoBranch,
  subscribeThreadEvents,
  turnsStore,
} from "../../lib/app";
import { formatReflectionMarkdown } from "../../lib/core";
import {
  computeWorkerStats,
  formatThreadDuration,
  getChildThreads,
  splitAssignmentPrompt,
} from "../../lib/format";
import { cleanAssistantStreamingText, parseNextDirective } from "../../lib/next-directive";
import { useStore } from "../../lib/store";
import {
  extractMcpInnerToolName,
  formatToolCallDisplay,
  summarizeToolRun,
  type ToolEntityLookup,
} from "../../lib/tool-format";
import type { SegmentRecord, ThreadEvent, ThreadRecord } from "../../lib/types";
import { cn } from "../ui/utils";
import { MarkdownBody, TOOL_CATEGORY_ICONS, useToolEntityLookup } from "./shared";
import { canonicalToolBareName, ToolTreeNodeRow } from "./ToolTree";

export type WorkerPeekItem =
  | { kind: "message"; key: string; seq: number; actor: string; text: string }
  | {
      kind: "tool";
      key: string;
      seq: number;
      callId: string;
      tool: string;
      input: unknown;
      status: "pending" | "success" | "error";
      summary?: string;
      output?: string;
      threadId?: string;
      role?: string;
      wikiPath?: string;
      gitCommit?: string;
      proposalId?: string;
    }
  | { kind: "error"; key: string; seq: number; message: string }
  | { kind: "notice"; key: string; seq: number; label: string };

/** Projects raw ThreadEvents into compact, humanized rows for inline Worker transcript peeks. */
export function buildWorkerPeekItems(events: readonly ThreadEvent[]): WorkerPeekItem[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const items: WorkerPeekItem[] = [];
  const toolIdxByCallId = new Map<string, number>();

  for (const event of sorted) {
    switch (event.kind) {
      case "message":
        if (event.text.trim()) {
          items.push({
            kind: "message",
            key: `wk-${event.seq}`,
            seq: event.seq,
            actor: event.actor,
            text: event.text,
          });
        }
        break;
      case "tool_call": {
        const idx = items.length;
        toolIdxByCallId.set(event.callId, idx);
        items.push({
          kind: "tool",
          key: `wk-${event.seq}`,
          seq: event.seq,
          callId: event.callId,
          tool: event.tool,
          input: event.input,
          status: "pending",
        });
        break;
      }
      case "tool_result": {
        const existingIdx = toolIdxByCallId.get(event.callId);
        const existing = existingIdx !== undefined ? items[existingIdx] : undefined;
        const linkage = {
          ...(event.threadId ? { threadId: event.threadId } : {}),
          ...(event.wikiPath ? { wikiPath: event.wikiPath } : {}),
          ...(event.gitCommit ? { gitCommit: event.gitCommit } : {}),
          ...(event.proposalId ? { proposalId: event.proposalId } : {}),
        };
        if (existingIdx !== undefined && existing && existing.kind === "tool") {
          items[existingIdx] = {
            ...existing,
            status: event.ok ? "success" : "error",
            summary: event.summary,
            ...(event.output !== undefined ? { output: event.output } : {}),
            ...linkage,
          };
        } else {
          items.push({
            kind: "tool",
            key: `wk-${event.seq}`,
            seq: event.seq,
            callId: event.callId,
            tool: event.tool,
            input: undefined,
            status: event.ok ? "success" : "error",
            summary: event.summary,
            ...(event.output !== undefined ? { output: event.output } : {}),
            ...linkage,
          });
        }
        break;
      }
      case "thread_fork": {
        const wantedTitle = event.title.trim().toLowerCase();
        let exactIdx: number | undefined;
        let titleIdx: number | undefined;
        let firstUnmatchedIdx: number | undefined;
        for (let i = 0; i < items.length; i++) {
          const cur = items[i];
          if (cur?.kind !== "tool") continue;
          if (canonicalToolBareName(cur.tool, cur.input, cur.summary) !== "thread_fork") continue;
          if (cur.threadId === event.childId) {
            exactIdx = i;
            break;
          }
          if (!cur.threadId) {
            if (firstUnmatchedIdx === undefined) firstUnmatchedIdx = i;
            if (
              titleIdx === undefined &&
              wantedTitle &&
              cur.input &&
              typeof cur.input === "object" &&
              String((cur.input as Record<string, unknown>)["title"] ?? "")
                .trim()
                .toLowerCase() === wantedTitle
            ) {
              titleIdx = i;
            }
          }
        }
        const matchedIdx = exactIdx ?? titleIdx ?? firstUnmatchedIdx;
        if (matchedIdx !== undefined) {
          const cur = items[matchedIdx] as Extract<WorkerPeekItem, { kind: "tool" }>;
          items[matchedIdx] = {
            ...cur,
            threadId: event.childId,
            role: cur.role ?? event.role,
          };
        } else {
          items.push({
            kind: "tool",
            key: `wk-${event.seq}`,
            seq: event.seq,
            callId: `fork-${event.childId}`,
            tool: "thread_fork",
            input: { title: event.title, role: event.role },
            status: "success",
            threadId: event.childId,
            role: event.role,
          });
        }
        break;
      }
      case "error":
        items.push({
          kind: "error",
          key: `wk-${event.seq}`,
          seq: event.seq,
          message: event.message,
        });
        break;
      case "thread_land":
        items.push({
          kind: "notice",
          key: `wk-${event.seq}`,
          seq: event.seq,
          label: event.summary ? `Landed: ${event.summary}` : "Landed child thread",
        });
        break;
      case "thread_discard":
        items.push({
          kind: "notice",
          key: `wk-${event.seq}`,
          seq: event.seq,
          label: event.reason ? `Discarded: ${event.reason}` : "Discarded child thread",
        });
        break;
      default:
        break;
    }
  }

  return items;
}

/** Formats canonical worker statuses into a calm 1-line strip label and semantic tone. */
export function formatWorkerStripStatus(status: string): {
  label: string;
  dotClass: string;
  labelClass: string;
} {
  switch (status) {
    case "active":
    case "running":
      return {
        label: "Running",
        dotClass: "bg-[var(--pf-green)] pf-live-dot",
        labelClass: "text-[var(--pf-green)]",
      };
    case "ready_to_land":
      return {
        label: "Ready",
        dotClass: "bg-[var(--pf-amber)]",
        labelClass: "text-sem-warning",
      };
    case "landed":
      return {
        label: "Landed",
        dotClass: "bg-sem-success opacity-90",
        labelClass: "text-sem-success",
      };
    case "failed":
      return {
        label: "Failed",
        dotClass: "bg-sem-danger",
        labelClass: "text-sem-danger",
      };
    case "discarded":
      return {
        label: "Discarded",
        dotClass: "bg-subtle-foreground/80",
        labelClass: "text-muted-foreground",
      };
    case "waiting":
    case "waiting_approval":
    case "waiting_human":
    case "waiting_children":
      return {
        label: "Waiting",
        dotClass: "bg-[var(--pf-amber)]/80",
        labelClass: "text-muted-foreground",
      };
    case "interrupted":
      return {
        label: "Interrupted",
        dotClass: "bg-subtle-foreground",
        labelClass: "text-muted-foreground",
      };
    default:
      return {
        label: status.replace(/_/g, " ").trim() || "Worker",
        dotClass: "bg-subtle-foreground",
        labelClass: "text-subtle-foreground",
      };
  }
}

export type WorkerPeekDisplayItem =
  | WorkerPeekItem
  | {
      kind: "tool_group";
      key: string;
      tools: Extract<WorkerPeekItem, { kind: "tool" }>[];
    };

/** Returns true when a scroll container is within `threshold` px of the bottom edge. */
export function isNearScrollBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = 32,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** Groups runs of 2+ consecutive settled tools into calm collapsible summaries. */
export function groupWorkerPeekItems(items: readonly WorkerPeekItem[]): WorkerPeekDisplayItem[] {
  const out: WorkerPeekDisplayItem[] = [];
  let i = 0;
  while (i < items.length) {
    const cur = items[i] as WorkerPeekItem;
    if (cur.kind !== "tool" || cur.status !== "success") {
      out.push(cur);
      i += 1;
      continue;
    }
    const run: Extract<WorkerPeekItem, { kind: "tool" }>[] = [cur];
    let j = i + 1;
    while (j < items.length) {
      const next = items[j];
      if (!next || next.kind !== "tool" || next.status !== "success") break;
      run.push(next);
      j += 1;
    }
    if (run.length >= 2) {
      out.push({
        kind: "tool_group",
        key: `wktgrp-${run[0]?.key ?? i}`,
        tools: run,
      });
    } else {
      out.push(cur);
    }
    i = j;
  }
  return out;
}

export const WorkerAssignmentPromptDisclosure = memo(function WorkerAssignmentPromptDisclosure({
  text,
}: {
  text: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mb-2 border-b border-border-seam/50 pb-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-subtle-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-150 ease-out",
            open && "rotate-90",
          )}
          aria-hidden="true"
        />
        <span>Assignment prompt</span>
      </button>
      {open ? (
        <div className="mt-1.5 min-w-0 text-[12px] leading-relaxed text-muted-foreground">
          <MarkdownBody text={text} />
        </div>
      ) : null}
    </div>
  );
});

const WorkerPeekToolGroupRow = memo(function WorkerPeekToolGroupRow({
  tools,
  lookup,
}: {
  tools: readonly Extract<WorkerPeekItem, { kind: "tool" }>[];
  lookup: ToolEntityLookup;
}) {
  const [open, setOpen] = useState(false);
  const summary = useMemo(
    () =>
      summarizeToolRun(
        tools.map((t) => ({
          tool: extractMcpInnerToolName(t.input, t.summary) ?? t.tool,
          ok: t.status !== "error",
        })),
      ),
    [tools],
  );

  return (
    <div className="w-full min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        className="flex w-full min-w-0 cursor-pointer items-center gap-1.5 py-0.5 text-left text-[11.5px] leading-4 text-subtle-foreground transition-colors hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-subtle-foreground/75 transition-transform duration-150 ease-out",
            open && "rotate-90",
          )}
          aria-hidden="true"
        />
        <span className="min-w-0 truncate font-medium">{summary}</span>
      </button>
      {open ? (
        <div className="mt-0.5 flex flex-col gap-0.5 pl-4">
          {tools.map((tool) => (
            <WorkerPeekToolLine key={tool.key} item={tool} lookup={lookup} />
          ))}
        </div>
      ) : null}
    </div>
  );
});

const WorkerPeekToolLine = memo(function WorkerPeekToolLine({
  item,
  lookup,
}: {
  item: Extract<WorkerPeekItem, { kind: "tool" }>;
  lookup: ToolEntityLookup;
}) {
  const display = useMemo(
    () =>
      formatToolCallDisplay(
        {
          name: item.tool,
          summary: item.summary,
          input: item.input,
          output: item.output,
          status: item.status,
        },
        lookup,
      ),
    [item.tool, item.summary, item.input, item.output, item.status, lookup],
  );
  const Icon = TOOL_CATEGORY_ICONS[display.category];
  const isError = item.status === "error";
  const isPending = item.status === "pending";
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-1.5 py-0.5 text-[11.5px] leading-4",
        isError ? "text-destructive-text" : "text-subtle-foreground",
      )}
    >
      <Icon
        className={cn(
          "size-3 shrink-0",
          isError
            ? "text-destructive-text"
            : isPending
              ? "text-foreground/80"
              : "text-subtle-foreground/80",
        )}
        strokeWidth={1.65}
      />
      <span className="shrink-0">{display.verb}</span>
      {display.subject ? (
        <span className="min-w-0 truncate font-medium text-foreground/85">{display.subject}</span>
      ) : null}
      {display.detail ? (
        <span
          className={cn(
            "min-w-0 truncate",
            isError ? "text-destructive-text/90" : "text-subtle-foreground/80",
          )}
        >
          {display.detail}
        </span>
      ) : null}
      {isPending ? (
        <span className="ml-auto shrink-0 text-[10.5px] opacity-75">running</span>
      ) : null}
      {isError ? (
        <span className="ml-auto shrink-0 text-[10.5px] text-destructive-text">failed</span>
      ) : null}
    </div>
  );
});

/**
 * Compact inline live Worker transcript peek. Mounts only when a Worker strip is
 * expanded, fetches events lazily via `api().thread(threadId, "full", 120)`, and
 * refreshes on live thread updates without polling when collapsed.
 */
/** Quiet 1-line recessed row for a nested child sub-worker (peek toggle or tab open). */
export const SubWorkerRow = memo(function SubWorkerRow({
  child,
  onOpenTab,
  onTogglePeek,
}: {
  child: ThreadRecord;
  onOpenTab: () => void;
  onTogglePeek?: () => void;
}) {
  const status = formatWorkerStripStatus(child.status);
  const role = (child.role ?? "").trim();
  const roleLabel = role ? role.charAt(0).toUpperCase() + role.slice(1) : "Worker";
  const duration = formatThreadDuration(child);
  return (
    <div
      data-sub-worker-row={child.id}
      className="flex items-center gap-2 rounded-md px-2 py-1 transition-colors hover:bg-state-hover"
      title={child.title}
    >
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        onClick={() => (onTogglePeek ? onTogglePeek() : onOpenTab())}
      >
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", status.dotClass)}
        />
        <span className="shrink-0 text-[11px] text-subtle-foreground">
          {status.label} · {roleLabel}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-foreground">
          {child.title}
        </span>
        {duration ? (
          <span className="shrink-0 text-[11px] text-subtle-foreground tabular-nums">
            {duration}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        data-open-worker-tab=""
        className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[11px] font-medium text-sem-info hover:underline"
        onClick={(e) => {
          e.stopPropagation();
          onOpenTab();
        }}
        title={`Open ${child.title} in Tab`}
      >
        <span>Open in Tab</span>
        <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.8} />
      </button>
    </div>
  );
});

export const WorkerTranscriptPeek = memo(function WorkerTranscriptPeek({
  threadId,
  goal,
  fallbackSummary,
  onOpenTab,
  depth = 0,
}: {
  threadId: string;
  goal?: string;
  fallbackSummary?: string;
  onOpenTab: () => void;
  depth?: number;
}) {
  const storeThread = useStore(data, (s) => s.threads[threadId]);
  const modelsCatalog = useStore(data, (s) => s.models);
  const ownerUsage = useStore(data, (s) => s.status?.usage?.[threadId]);
  const forkEntry = useStore(data, (s) =>
    s.ledger.find((e) => e.kind === "thread_fork" && e.threadId === threadId),
  );
  const liveTurn = useStore(turnsStore, (s) => activeTurnsForOwner(s.turns, threadId)[0]);
  const childThreads = useStore(data, (s) => getChildThreads(Object.values(s.threads), threadId));
  const lookup = useToolEntityLookup();

  const [fetchedThread, setFetchedThread] = useState<ThreadRecord | undefined>(undefined);
  const [segments, setSegments] = useState<SegmentRecord[]>([]);
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [showJumpLatest, setShowJumpLatest] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const reqGenRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thread = storeThread ?? fetchedThread;
  const threadUpdatedAt = thread?.updatedAt ?? "";

  const fetchEvents = useCallback(
    async (silent: boolean) => {
      const gen = ++reqGenRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const detail = await api().thread(threadId, "full", 120);
        if (gen !== reqGenRef.current) return;
        if (detail.thread) setFetchedThread(detail.thread);
        if (Array.isArray(detail.segments)) setSegments(detail.segments);
        setEvents((prev) => {
          const bySeq = new Map<number, ThreadEvent>();
          for (const ev of prev) bySeq.set(ev.seq, ev);
          for (const ev of detail.events) bySeq.set(ev.seq, ev);
          return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        });
        setError(null);
      } catch (err) {
        if (gen !== reqGenRef.current) return;
        if (!silent) {
          setError(err instanceof Error ? err.message : "Unable to load worker transcript");
        }
      } finally {
        if (gen === reqGenRef.current) setLoading(false);
      }
    },
    [threadId],
  );

  useEffect(() => {
    setEvents([]);
    setSegments([]);
    setFetchedThread(undefined);
    setPinnedToBottom(true);
    setShowJumpLatest(false);
    void fetchEvents(false);

    const scheduleRefresh = () => {
      if (timerRef.current !== null) return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void fetchEvents(true);
      }, 250);
    };

    const unsubscribe = subscribeThreadEvents(threadId, scheduleRefresh);
    return () => {
      unsubscribe();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      reqGenRef.current += 1;
    };
  }, [fetchEvents, threadId]);

  const liveSignature = liveTurn
    ? `${liveTurn.turnId}:${liveTurn.tools.length}:${liveTurn.text.length}`
    : "";
  const didMountRef = useRef(false);
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    if (!threadUpdatedAt && !liveSignature) return;
    void fetchEvents(true);
  }, [threadUpdatedAt, liveSignature, fetchEvents]);

  const placedChildIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of events) {
      if (ev.kind === "thread_fork") ids.add(ev.childId);
      else if (ev.kind === "tool_result" && ev.threadId) ids.add(ev.threadId);
    }
    return ids;
  }, [events]);
  const unplacedChildThreads = useMemo(
    () => childThreads.filter((c) => !placedChildIds.has(c.id)),
    [childThreads, placedChildIds],
  );
  const peekVisitedIds = useMemo(() => new Set([threadId]), [threadId]);

  const rawItems = useMemo(() => buildWorkerPeekItems(events), [events]);
  const { assignmentPrompt, streamItems } = useMemo(
    () => splitAssignmentPrompt(rawItems),
    [rawItems],
  );
  const combinedStreamItems = useMemo(() => {
    if (!liveTurn?.tools.length) return streamItems;
    const existingCallIds = new Set<string>();
    for (const item of rawItems) {
      if (item.kind === "tool") existingCallIds.add(item.callId);
    }
    const liveTools: Extract<WorkerPeekItem, { kind: "tool" }>[] = [];
    for (const tool of liveTurn.tools) {
      if (existingCallIds.has(tool.callId)) continue;
      liveTools.push({
        kind: "tool",
        key: `live-${tool.callId}`,
        seq: Number.MAX_SAFE_INTEGER,
        callId: tool.callId,
        tool: tool.tool,
        input: tool.input,
        status: tool.status,
        summary: tool.summary,
      });
    }
    return liveTools.length ? [...streamItems, ...liveTools] : streamItems;
  }, [streamItems, rawItems, liveTurn?.tools]);
  const displayItems = useMemo(
    () => groupWorkerPeekItems(combinedStreamItems),
    [combinedStreamItems],
  );

  const displayGoal = (thread?.goal || goal || "").trim();
  const stats = useMemo(
    () =>
      computeWorkerStats(thread, segments, events, {
        models: modelsCatalog,
        ownerUsage,
        forkEntry:
          forkEntry && forkEntry.kind === "thread_fork"
            ? { provider: forkEntry.provider, model: forkEntry.model, host: forkEntry.host }
            : undefined,
      }),
    [thread, segments, events, modelsCatalog, ownerUsage, forkEntry],
  );
  const hasLiveContent = Boolean(
    liveTurn && (liveTurn.tools.length > 0 || liveTurn.text.trim().length > 0),
  );
  const liveCleanText = useMemo(
    () => (liveTurn?.text ? cleanAssistantStreamingText(liveTurn.text) : ""),
    [liveTurn?.text],
  );
  const showEmpty =
    !loading && !error && !assignmentPrompt && displayItems.length === 0 && !hasLiveContent;
  const showWaiting =
    !loading && !error && Boolean(assignmentPrompt) && displayItems.length === 0 && !hasLiveContent;

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = isNearScrollBottom(el.scrollHeight, el.scrollTop, el.clientHeight);
    setPinnedToBottom(nearBottom);
    setShowJumpLatest(!nearBottom);
  }, []);

  const handleJumpLatest = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    setPinnedToBottom(true);
    setShowJumpLatest(false);
  }, []);

  const scrollVersion = `${loading ? 0 : 1}:${events.length}:${displayItems.length}:${liveTurn?.tools.length ?? 0}:${liveCleanText.length}`;
  useLayoutEffect(() => {
    void scrollVersion;
    if (loading || !pinnedToBottom) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollVersion, loading, pinnedToBottom]);

  return (
    <div data-worker-peek={threadId} className="pf-worker-peek text-xs">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="pf-worker-peek-scroll max-h-[460px] overflow-y-auto"
      >
        {displayGoal ? (
          <div
            className={cn(
              "truncate text-[11.5px] leading-relaxed text-muted-foreground",
              stats.parts.length > 0 ? "mb-1" : "mb-2 border-b border-border-seam/60 pb-1.5",
            )}
            title={displayGoal}
          >
            {displayGoal}
          </div>
        ) : null}

        {stats.parts.length > 0 ? (
          <div
            data-worker-stats=""
            className="mb-2 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 border-b border-border-seam/60 pb-1.5 text-[11.5px] text-subtle-foreground tabular-nums"
          >
            {stats.parts.map((part, idx) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: ordered metadata fragments
              <span key={`${idx}-${part}`} className="inline-flex items-center gap-1.5">
                {idx > 0 ? (
                  <span aria-hidden="true" className="opacity-45">
                    ·
                  </span>
                ) : null}
                <span>{part}</span>
              </span>
            ))}
          </div>
        ) : null}

        {!loading && assignmentPrompt && assignmentPrompt.kind === "message" ? (
          <WorkerAssignmentPromptDisclosure text={assignmentPrompt.text} />
        ) : null}

        {loading ? (
          <div className="py-2 text-[11.5px] text-subtle-foreground">
            Loading worker transcript…
          </div>
        ) : null}

        {!loading && error ? (
          <div className="py-1.5 text-[11.5px] text-destructive-text">{error}</div>
        ) : null}

        {showEmpty ? (
          <div className="py-1.5 text-[11.5px] leading-relaxed text-subtle-foreground break-words">
            {fallbackSummary?.trim() ? (
              <MarkdownBody
                text={
                  formatReflectionMarkdown(fallbackSummary.trim(), { maxLength: 16_000 }) ??
                  fallbackSummary.trim()
                }
              />
            ) : (
              "No transcript events yet."
            )}
          </div>
        ) : null}

        {showWaiting ? (
          <div className="py-1.5 text-[11.5px] leading-relaxed text-subtle-foreground break-words">
            {fallbackSummary?.trim() ? (
              <MarkdownBody
                text={
                  formatReflectionMarkdown(fallbackSummary.trim(), { maxLength: 16_000 }) ??
                  fallbackSummary.trim()
                }
              />
            ) : (
              "Waiting for worker activity…"
            )}
          </div>
        ) : null}

        {!loading && (displayItems.length > 0 || Boolean(liveCleanText)) ? (
          <div className="flex flex-col gap-1.5">
            {displayItems.map((ev) => {
              if (ev.kind === "tool_group") {
                return <WorkerPeekToolGroupRow key={ev.key} tools={ev.tools} lookup={lookup} />;
              }
              if (ev.kind === "tool") {
                return (
                  <ToolTreeNodeRow
                    key={ev.key}
                    node={{
                      id: ev.key,
                      name: ev.tool,
                      input: ev.input,
                      status: ev.status,
                      summary: ev.summary,
                      output: ev.output,
                      ...(ev.threadId ? { threadId: ev.threadId } : {}),
                      ...(ev.role ? { role: ev.role } : {}),
                      ...(ev.wikiPath ? { wikiPath: ev.wikiPath } : {}),
                      ...(ev.gitCommit ? { gitCommit: ev.gitCommit } : {}),
                      ...(ev.proposalId ? { proposalId: ev.proposalId } : {}),
                    }}
                    depth={depth + 1}
                    visitedIds={peekVisitedIds}
                  />
                );
              }
              if (ev.kind === "error") {
                return (
                  <div
                    key={ev.key}
                    className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-destructive-text"
                  >
                    <AlertCircle className="mt-0.5 size-3 shrink-0" strokeWidth={1.7} />
                    <span className="break-words">{ev.message}</span>
                  </div>
                );
              }
              if (ev.kind === "notice") {
                return (
                  <div key={ev.key} className="text-[11px] leading-relaxed text-subtle-foreground">
                    {ev.label}
                  </div>
                );
              }
              const isAssistant = ev.actor === "assistant";
              if (!isAssistant) {
                return (
                  <div
                    key={ev.key}
                    className="rounded bg-background/55 px-2 py-1 text-[11.5px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words"
                  >
                    {ev.text}
                  </div>
                );
              }
              const reflectionMd = formatReflectionMarkdown(ev.text, { maxLength: 16_000 });
              const parsed = reflectionMd ? null : parseNextDirective(ev.text);
              return (
                <div key={ev.key} className="min-w-0 text-foreground/90 break-words">
                  <MarkdownBody text={reflectionMd ?? (parsed?.cleanMarkdown || ev.text)} />
                </div>
              );
            })}

            {liveCleanText ? (
              <div className="min-w-0 text-foreground/90">
                <MarkdownBody text={liveCleanText} streaming />
              </div>
            ) : null}

            {unplacedChildThreads.length > 0 ? (
              <div
                data-unplaced-sub-workers=""
                className="mt-1 flex flex-col gap-0.5 border-t border-border-seam/50 pt-1"
              >
                {unplacedChildThreads.map((child) => (
                  <ToolTreeNodeRow
                    key={child.id}
                    node={{
                      id: `unplaced-${child.id}`,
                      name: "thread_fork",
                      label: child.title,
                      threadId: child.id,
                      role: child.role,
                      status: "success",
                    }}
                    depth={depth + 1}
                    visitedIds={peekVisitedIds}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="mt-2 flex items-center justify-end border-t border-border-seam/60 pt-1.5">
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-sem-info hover:underline"
            onClick={(e) => {
              e.stopPropagation();
              onOpenTab();
            }}
          >
            <span>Open in Tab</span>
            <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.8} />
          </button>
        </div>
      </div>

      {showJumpLatest ? (
        <button
          type="button"
          className="absolute right-3 bottom-3 z-10 inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-border bg-popover/95 px-2.5 text-[11px] font-medium text-foreground shadow-sm backdrop-blur-sm transition-colors hover:bg-state-hover"
          onClick={(e) => {
            e.stopPropagation();
            handleJumpLatest();
          }}
          title="Jump to latest"
          aria-label="Jump to latest"
        >
          <span>↓ Latest</span>
        </button>
      ) : null}
    </div>
  );
});
