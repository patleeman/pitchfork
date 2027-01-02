import {
  AlertCircle,
  ArrowDown,
  ArrowUpRight,
  BookOpen,
  Calendar,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Paperclip,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  activeTurnsForOwner,
  addComposerPill,
  api,
  applyWikiCullBatch,
  clearJump,
  closeBranch,
  data,
  dismissWikiCullBatch,
  effectiveTopicFilters,
  forkBranch,
  jumpTo,
  loadMoreBranchEvents,
  loadOlderHistory,
  markCaughtUp,
  markSeen,
  notify,
  openArtifact,
  openWiki,
  openWikiCullReview,
  resolveApproval,
  setFindOpen,
  setMainViewMode,
  setOverlayOpen,
  setTopicFilter,
  stepIntoBranch,
  toggleSeam,
  turnsStore,
  ui,
} from "../lib/app";
import { attentionKindLabel } from "../lib/attention";
import { type JumpBackEntry, pushBackstack } from "../lib/backstack";
import { hasInlineSerializedQuotes, parseUserMessageParts } from "../lib/composer-pills";
import { isDocumentFindOpen } from "../lib/document-find";
import { wantsTourMode } from "../lib/embed";
import {
  clockTime,
  countSubWorkers,
  formatSubWorkerCount,
  formatThreadDuration,
  modelLabel,
  plainTruncate,
  shortSha,
} from "../lib/format";
import { parseNextDirective } from "../lib/next-directive";
import { resolveLatestBtwKey, resolveTranscriptMessageMeta } from "../lib/next-tray";
import { type EmojiReactionItem, parseEmojiReactions } from "../lib/reactions";
import { useStore } from "../lib/store";
import {
  ACTIVITY_LIVE_GRACE_MS,
  type ActivityGraceState,
  type ActivityGroupEntry,
  advanceActivityGraceState,
  approvalIndex,
  buildMainTimeline,
  buildThreadTimeline,
  extractDayAnchors,
  filterItemsCoveredByLiveTurns,
  filterLiveTurnsForTopics,
  type ItemOf,
  liveTurnAttributionKey,
  resolveActivityDrawerVisibility,
  summarizeActivityGroup,
  type TimelineItem,
} from "../lib/timeline";
import { formatTopicFiltersLabel } from "../lib/topics";
import {
  clampScrollTop,
  computeCoverageAdjustment,
  computeTopAnchorDelta,
  computeVirtualWindow,
  DEFAULT_OVERSCAN,
  decideStickyBottom,
  type ScrollMetrics,
  shouldHandleJump,
} from "../lib/transcript-scroll";
import { type ApprovalRecord, normalizeRequest, type ThreadRecord, type Topic } from "../lib/types";
import { countVisualDirectiveOccurrences } from "../lib/visual-directive";
import { formatShortWikiName, resolveWikiCullApproval, stripCullBatchIds } from "../lib/wiki-cull";
import { StatusDot } from "../ui";
import { DiffBox } from "./DiffBox";
import { EmptyLedgerWelcome } from "./EmptyLedgerWelcome";
import { InlineFindBar } from "./transcript/InlineFindBar";
import { LiveTurnRow } from "./transcript/LiveTurnRow";
import { SelectionQuoteToolbar, useSelectionQuote } from "./transcript/SelectionQuoteToolbar";
import {
  AssistantMessageContent,
  ConcurrentReplyAnchor,
  draftComposerText,
  focusComposerInput,
  MarkdownBody,
  MessageActions,
  type MessageTopicMetaConfig,
  QuotedTether,
  UserMessageBody,
} from "./transcript/shared";
import { ThinkingRow, ToolGroupRow, ToolRow } from "./transcript/ToolRows";
import { ToolTreeNodeRow, TurnToolTree } from "./transcript/ToolTree";
import {
  buildWorkerPeekItems,
  formatWorkerStripStatus,
  groupWorkerPeekItems,
  isNearScrollBottom,
  SubWorkerRow,
  WorkerAssignmentPromptDisclosure,
  type WorkerPeekDisplayItem,
  type WorkerPeekItem,
  WorkerTranscriptPeek,
} from "./transcript/WorkerTranscriptPeek";
import { ActivityMotion } from "./ui/activity-motion";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { cn } from "./ui/utils";

export {
  buildWorkerPeekItems,
  draftComposerText,
  formatWorkerStripStatus,
  groupWorkerPeekItems,
  isNearScrollBottom,
  SubWorkerRow,
  WorkerAssignmentPromptDisclosure,
  type WorkerPeekDisplayItem,
  type WorkerPeekItem,
  WorkerTranscriptPeek,
};

// ----- Cadence tool-sequence grouping (keeps consecutive settled tools calm) ---------

type DisplayItem =
  | TimelineItem
  | {
      type: "tool_group";
      key: string;
      at: string;
      tools: ItemOf<"tool">[];
    };

function groupTimelineItems(items: readonly TimelineItem[]): DisplayItem[] {
  const out: DisplayItem[] = [];
  let i = 0;
  while (i < items.length) {
    const cur = items[i] as TimelineItem;
    if (cur.type !== "tool") {
      out.push(cur);
      i += 1;
      continue;
    }
    const run: ItemOf<"tool">[] = [cur];
    let j = i + 1;
    while (j < items.length) {
      const next = items[j];
      if (next?.type !== "tool") break;
      run.push(next);
      j += 1;
    }
    const hasLiveOrError = run.some((t) => t.status === "pending" || t.status === "error");
    if (run.length >= 3 && !hasLiveOrError) {
      out.push({
        type: "tool_group",
        key: `tgrp-${run[0]?.key ?? i}`,
        at: run[0]?.at ?? cur.at,
        tools: run,
      });
    } else {
      for (const t of run) out.push(t);
    }
    i = j;
  }
  return out;
}

// ----- Height cache & estimation for variable-height virtualization -----------------

const HEIGHT_CACHE_MAX = 20_000;
const measuredHeights = new Map<string, number>();

function heightKey(widthBucket: number, key: string): string {
  return `${widthBucket}:${key}`;
}

function quantizeWidth(width: number): number {
  return Math.max(240, Math.round(width / 8) * 8);
}

function recordHeight(widthBucket: number, key: string, height: number): boolean {
  const cacheKey = heightKey(widthBucket, key);
  const rounded = Math.max(20, Math.round(height));
  const prev = measuredHeights.get(cacheKey);
  if (prev !== undefined && Math.abs(prev - rounded) <= 1) return false;
  if (!measuredHeights.has(cacheKey) && measuredHeights.size >= HEIGHT_CACHE_MAX) {
    const first = measuredHeights.keys().next().value;
    if (first !== undefined) measuredHeights.delete(first);
  }
  measuredHeights.set(cacheKey, rounded);
  return true;
}

function estimateHeight(item: DisplayItem, widthBucket: number): number {
  const cached = measuredHeights.get(heightKey(widthBucket, item.key));
  if (cached !== undefined) return cached;
  const charsPerLine = Math.max(28, Math.floor((widthBucket - 80) / 8.5));
  switch (item.type) {
    case "seam":
      return 38;
    case "day":
      return 38;
    case "unread":
      return 36;
    case "chapter":
      return 34;
    case "quiet_update":
      return 36;
    case "attention_anchor":
      return 40;
    case "activity_group":
      return 32;
    case "user": {
      let inlineExtra = 0;
      if (hasInlineSerializedQuotes(item.text)) {
        for (const part of parseUserMessageParts(item.text)) {
          if (part.type === "quote") {
            inlineExtra += 46 + (part.emojiReaction ? 22 : 0);
          } else if (part.type === "reaction") {
            inlineExtra += 32;
          }
        }
      }
      const extra =
        (item.quotedText || item.replyToEntryId ? 34 : 0) +
        inlineExtra +
        (item.attachmentBlobs?.length ? 168 : 0);
      return Math.min(
        960,
        62 + extra + Math.ceil(item.text.length / Math.max(24, charsPerLine - 8)) * 21,
      );
    }
    case "assistant": {
      const fences = item.text.includes("```") ? 130 : 0;
      const hasDesignOrHtml =
        item.text.includes("::design{") ||
        (/`{3,}|~{3,}/.test(item.text) && /html-(?:embed|preview)/i.test(item.text));
      const visualCount = countVisualDirectiveOccurrences(item.text);
      const embeds = (hasDesignOrHtml ? 420 : 0) + visualCount * 340;
      const extra =
        (item.concurrentReply || item.quotedText || item.replyToEntryId ? 34 : 0) +
        (item.toolCalls?.length || item.traceRef ? 30 : 0);
      return Math.min(
        visualCount > 0 ? Math.max(1560, 68 + extra + embeds + 240) : 1360,
        68 + extra + Math.ceil(item.text.length / charsPerLine) * 22 + fences + embeds,
      );
    }
    case "worker":
    case "branch":
    case "discard":
    case "land":
    case "wiki":
    case "error":
      return 46;
    case "approval":
      return item.status === "resolved" ? 40 : 124;
    case "session":
    case "thinking":
    case "tool":
    case "tool_group":
      return 36;
    default:
      return 52;
  }
}

function findDisplayIndex(items: readonly DisplayItem[], key: string): number {
  return items.findIndex((it) =>
    it.type === "tool_group"
      ? it.key === key || it.tools.some((t) => t.key === key)
      : it.key === key,
  );
}

function findMountedRow(
  mountedRows: ReadonlySet<HTMLDivElement>,
  key: string,
): HTMLDivElement | null {
  for (const rowEl of mountedRows) {
    if (rowEl.dataset.vkey === key) return rowEl;
  }
  return null;
}

function captureTopAnchor(
  el: HTMLDivElement,
  mountedRows: ReadonlySet<HTMLDivElement>,
): { key: string; offsetTop: number } | null {
  const elRect = el.getBoundingClientRect();
  let best: { key: string; offsetTop: number } | null = null;
  for (const rowEl of mountedRows) {
    const key = rowEl.dataset.vkey;
    if (!key) continue;
    const rect = rowEl.getBoundingClientRect();
    const rowTop = rect.top - elRect.top;
    const rowBot = rect.bottom - elRect.top;
    if (rowBot > 0 && rowTop <= elRect.height) {
      if (!best || rowTop < best.offsetTop) {
        best = { key, offsetTop: rowTop };
      }
    }
  }
  return best;
}

function readScrollMetrics(el: HTMLDivElement): ScrollMetrics {
  return {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    clientWidth: el.clientWidth,
  };
}

const expandedWorkerCards = new Map<string, boolean>();
const workerCardListeners = new Set<() => void>();

export function toggleWorkerCard(threadId: string, fallbackOpen: boolean) {
  const next = !(expandedWorkerCards.get(threadId) ?? fallbackOpen);
  expandedWorkerCards.set(threadId, next);
  for (const listener of workerCardListeners) listener();
}

export function resetExpandedWorkerCards() {
  expandedWorkerCards.clear();
  for (const listener of workerCardListeners) listener();
}

function useWorkerCardOpen(threadId: string, fallbackOpen: boolean): boolean {
  const subscribe = useCallback((onStoreChange: () => void) => {
    workerCardListeners.add(onStoreChange);
    return () => {
      workerCardListeners.delete(onStoreChange);
    };
  }, []);
  const getSnapshot = useCallback(
    () => expandedWorkerCards.get(threadId) ?? fallbackOpen,
    [threadId, fallbackOpen],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function shortBlobLabel(hash: string): string {
  const raw = hash.startsWith("sha256:") ? hash.slice("sha256:".length) : hash;
  return raw.length > 14 ? `${raw.slice(0, 12)}…` : raw;
}

const ImageLightbox = memo(function ImageLightbox({
  url,
  alt,
  onClose,
}: {
  url: string;
  alt: string;
  onClose: () => void;
}) {
  useEffect(() => {
    setOverlayOpen("image-lightbox", true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      setOverlayOpen("image-lightbox", false);
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="pf-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Image attachment preview"
      data-image-lightbox=""
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close image preview"
        title="Close (Esc)"
        className="fixed top-5 right-5 inline-flex size-9 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-black/60 text-white transition-colors hover:bg-black/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
      >
        <X className="size-4" strokeWidth={2} />
      </button>
      <img
        src={url}
        alt={alt}
        className="max-h-[88vh] max-w-[92vw] rounded-lg border border-white/15 object-contain shadow-2xl"
      />
    </div>,
    document.body,
  );
});

type BlobEntryState =
  | { status: "loading" }
  | { status: "ready"; url: string; contentType: string }
  | { status: "error" };

export const AttachmentStrip = memo(function AttachmentStrip({
  hashes,
  alignment = "end",
}: {
  hashes: readonly string[];
  alignment?: "start" | "end";
}) {
  const [entries, setEntries] = useState<Record<string, BlobEntryState>>({});
  const [lightbox, setLightbox] = useState<{ url: string; alt: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const client = api();
    for (const hash of hashes) {
      if (!hash) continue;
      setEntries((prev) => (prev[hash] ? prev : { ...prev, [hash]: { status: "loading" } }));
      void client
        .fetchBlobObjectUrl(hash)
        .then((res) => {
          if (cancelled) return;
          setEntries((prev) => ({
            ...prev,
            [hash]: { status: "ready", url: res.url, contentType: res.contentType },
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setEntries((prev) => ({ ...prev, [hash]: { status: "error" } }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [hashes]);

  if (hashes.length === 0) return null;

  return (
    <>
      <div
        data-attachment-strip=""
        className={cn(
          "mb-1.5 flex max-w-[74%] flex-wrap gap-2",
          alignment === "end" ? "justify-end" : "justify-start",
        )}
      >
        {hashes.map((hash) => {
          const state = entries[hash] ?? { status: "loading" };
          const label = shortBlobLabel(hash);
          if (state.status === "loading") {
            return (
              <div
                key={hash}
                role="status"
                data-attachment-loading=""
                aria-label={`Loading attachment ${label}`}
                className="h-28 w-40 animate-pulse rounded-lg border border-white/12 bg-surface-recessed"
              />
            );
          }
          if (state.status === "ready" && state.contentType.toLowerCase().startsWith("image/")) {
            return (
              <button
                key={hash}
                type="button"
                data-attachment-thumb=""
                onClick={() => setLightbox({ url: state.url, alt: `Attachment ${label}` })}
                title="Click to zoom image"
                aria-label={`Zoom attachment ${label}`}
                className="group/thumb relative block cursor-zoom-in overflow-hidden rounded-lg border border-white/15 bg-black/20 transition-transform hover:brightness-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <img
                  src={state.url}
                  alt={`Attachment ${label}`}
                  loading="lazy"
                  className="block max-h-48 max-w-[260px] rounded-lg object-cover"
                />
              </button>
            );
          }
          return (
            <div
              key={hash}
              data-attachment-file=""
              title={hash}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-seam bg-surface-recessed px-2.5 text-[11.5px] text-muted-foreground"
            >
              <Paperclip className="size-3 shrink-0 text-subtle-foreground" strokeWidth={1.7} />
              {state.status === "ready" ? (
                <a
                  href={state.url}
                  download={label}
                  className="font-mono hover:text-foreground hover:underline"
                >
                  {label}
                </a>
              ) : (
                <span className="font-mono">{label}</span>
              )}
            </div>
          );
        })}
      </div>
      {lightbox && (
        <ImageLightbox url={lightbox.url} alt={lightbox.alt} onClose={() => setLightbox(null)} />
      )}
    </>
  );
});

const BranchCard = memo(function BranchCard({
  item,
  timeText,
  isPulsing,
}: {
  item: ItemOf<"branch">;
  timeText: string;
  isPulsing: boolean;
}) {
  const br = useStore(data, (s) => s.threads[item.threadId]);
  const [open, setOpen] = useState(false);
  const status = br?.status ?? "active";
  const detail = br?.goal || item.goal;
  const hasDetail = Boolean(detail && detail.trim().length > 0);
  const dotClass =
    status === "active"
      ? "bg-[var(--pf-green)]"
      : status === "landed"
        ? "bg-sem-success"
        : status === "ready_to_land"
          ? "bg-[var(--pf-amber)]"
          : status === "failed"
            ? "bg-sem-danger"
            : "bg-subtle-foreground";
  const labelClass =
    status === "active"
      ? "text-muted-foreground"
      : status === "landed"
        ? "text-sem-success"
        : status === "ready_to_land"
          ? "text-[var(--pf-amber)]"
          : status === "failed"
            ? "text-sem-danger"
            : "text-subtle-foreground";
  return (
    <div
      data-item-key={item.key}
      data-activity-strip="branch"
      data-expanded={hasDetail && open ? "true" : "false"}
      className={cn("pf-activity-strip my-0.5", isPulsing && "bb-search-flash")}
    >
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 text-left",
            hasDetail ? "cursor-pointer" : "cursor-default",
          )}
          aria-expanded={hasDetail ? open : undefined}
          onClick={() => {
            if (hasDetail) setOpen((v) => !v);
          }}
        >
          <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
          <span className={cn("w-[68px] shrink-0 text-[11.5px] font-medium", labelClass)}>
            {status === "active" ? "Branch" : status.replace(/_/g, " ")}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {br?.title ?? item.title}
          </span>
        </button>
        <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">{timeText}</span>
        <button
          type="button"
          className="w-[82px] shrink-0 cursor-pointer text-right text-[11.5px] font-medium text-sem-info hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            stepIntoBranch(item.threadId);
          }}
          title="Open Branch in Workbench"
        >
          Open
        </button>
        {hasDetail && (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? "Collapse branch details" : "Expand branch details"}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:text-foreground"
          >
            <ChevronRight
              className={cn(
                "size-3 transition-transform duration-150 ease-out",
                open && "rotate-90",
              )}
            />
          </button>
        )}
      </div>
      {open && hasDetail && (
        <p className="m-0 mt-1.5 border-t border-border-seam/60 pt-1.5 pl-3.5 text-[12px] leading-relaxed text-muted-foreground break-words">
          {detail}
        </p>
      )}
    </div>
  );
});

export const WorkerCard = memo(function WorkerCard({
  item,
  timeText,
  isPulsing,
}: {
  item: ItemOf<"worker">;
  timeText: string;
  isPulsing: boolean;
}) {
  const thread = useStore(data, (s) => s.threads[item.threadId]);
  const childCount = useStore(data, (s) =>
    countSubWorkers(Object.values(s.threads), item.threadId),
  );
  const status = item.outcome ?? thread?.status ?? "active";
  const open = useWorkerCardOpen(item.key, false);
  const meta = formatWorkerStripStatus(status);
  const title = thread?.title ?? item.title;
  const openInTab = useCallback(() => stepIntoBranch(item.threadId), [item.threadId]);
  const showDuration =
    status === "ready_to_land" ||
    status === "landed" ||
    status === "discarded" ||
    status === "failed" ||
    Boolean(thread?.sealedAt);
  const durationText = showDuration ? formatThreadDuration(thread) : "";
  const effectiveTimeText = item.outcomeTimeLabel || timeText;
  const timeDisplay =
    durationText && effectiveTimeText
      ? `${durationText} · ${effectiveTimeText}`
      : durationText || effectiveTimeText;

  const isAttention =
    status === "ready_to_land" ||
    status === "waiting_approval" ||
    status === "waiting_human" ||
    status === "failed";
  const isRunning = status === "active" || status === "waiting_children";
  return (
    <div
      className={cn("pf-activity-strip my-0.5 transition-colors", isPulsing && "bb-search-flash")}
      data-item-key={item.key}
      data-activity-strip="worker"
      data-worker-status={status}
      data-worker-attention={isAttention ? "true" : undefined}
      data-expanded={open ? "true" : "false"}
    >
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          aria-expanded={open}
          onClick={() => toggleWorkerCard(item.key, false)}
        >
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", meta.dotClass)}
          />
          <span className={cn("w-[68px] shrink-0 text-[11.5px] font-medium", meta.labelClass)}>
            {isRunning ? (
              <ActivityMotion motion="shine" active>
                {meta.label}
              </ActivityMotion>
            ) : (
              meta.label
            )}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
          {childCount > 0 ? (
            <span className="shrink-0 text-[11px] text-subtle-foreground">
              {formatSubWorkerCount(childCount)}
            </span>
          ) : null}
          {timeDisplay ? (
            <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
              {timeDisplay}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          data-open-worker-tab=""
          className="inline-flex w-[82px] shrink-0 cursor-pointer items-center justify-end gap-0.5 text-[11.5px] font-medium text-sem-info hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            openInTab();
          }}
          title="Open Worker in Tab"
        >
          <span>Open in Tab</span>
          <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.8} />
        </button>
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Collapse worker transcript" : "Expand worker transcript"}
          onClick={() => toggleWorkerCard(item.key, false)}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight
            className={cn("size-3 transition-transform duration-150 ease-out", open && "rotate-90")}
          />
        </button>
      </div>
      {open && (
        <WorkerTranscriptPeek
          threadId={item.threadId}
          goal={thread?.goal || item.goal}
          fallbackSummary={item.outcomeSummary ?? thread?.landSummary}
          onOpenTab={openInTab}
        />
      )}
    </div>
  );
});

export const LandedRow = memo(function LandedRow({
  item,
  timeText,
  isPulsing,
}: {
  item: ItemOf<"land">;
  timeText: string;
  isPulsing: boolean;
}) {
  const thread = useStore(data, (s) => s.threads[item.threadId]);
  const childCount = useStore(data, (s) =>
    countSubWorkers(Object.values(s.threads), item.threadId),
  );
  const open = useWorkerCardOpen(item.key, false);
  const meta = formatWorkerStripStatus("landed");
  const openInTab = useCallback(() => stepIntoBranch(item.threadId), [item.threadId]);
  const durationText = formatThreadDuration(thread);
  const timeDisplay =
    durationText && timeText ? `${durationText} · ${timeText}` : durationText || timeText;
  return (
    <div
      data-item-key={item.key}
      data-activity-strip="land"
      data-worker-status="landed"
      data-expanded={open ? "true" : "false"}
      className={cn("pf-activity-strip my-0.5", isPulsing && "bb-search-flash")}
    >
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          aria-expanded={open}
          onClick={() => toggleWorkerCard(item.key, false)}
        >
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", meta.dotClass)}
          />
          <span className={cn("w-[68px] shrink-0 text-[11.5px] font-medium", meta.labelClass)}>
            {meta.label}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{item.title}</span>
          {childCount > 0 ? (
            <span className="shrink-0 text-[11px] text-subtle-foreground">
              {formatSubWorkerCount(childCount)}
            </span>
          ) : null}
          {timeDisplay ? (
            <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
              {timeDisplay}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          data-open-worker-tab=""
          className="inline-flex w-[82px] shrink-0 cursor-pointer items-center justify-end gap-0.5 text-[11.5px] font-medium text-sem-info hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            openInTab();
          }}
          title="Open Worker in Tab"
        >
          <span>Open in Tab</span>
          <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.8} />
        </button>
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Collapse worker transcript" : "Expand worker transcript"}
          onClick={() => toggleWorkerCard(item.key, false)}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight
            className={cn("size-3 transition-transform duration-150 ease-out", open && "rotate-90")}
          />
        </button>
      </div>
      {open && (
        <WorkerTranscriptPeek
          threadId={item.threadId}
          fallbackSummary={item.summary}
          onOpenTab={openInTab}
        />
      )}
    </div>
  );
});

const DiscardedRow = memo(function DiscardedRow({
  item,
  timeText,
  isPulsing,
}: {
  item: ItemOf<"discard">;
  timeText: string;
  isPulsing: boolean;
}) {
  const thread = useStore(data, (s) => s.threads[item.threadId]);
  const childCount = useStore(data, (s) =>
    countSubWorkers(Object.values(s.threads), item.threadId),
  );
  const open = useWorkerCardOpen(item.key, false);
  const meta = formatWorkerStripStatus("discarded");
  const openInTab = useCallback(() => stepIntoBranch(item.threadId), [item.threadId]);
  const durationText = formatThreadDuration(thread);
  const timeDisplay =
    durationText && timeText ? `${durationText} · ${timeText}` : durationText || timeText;
  return (
    <div
      data-item-key={item.key}
      data-activity-strip="discard"
      data-worker-status="discarded"
      data-expanded={open ? "true" : "false"}
      className={cn("pf-activity-strip my-0.5", isPulsing && "bb-search-flash")}
    >
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          aria-expanded={open}
          onClick={() => toggleWorkerCard(item.key, false)}
        >
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", meta.dotClass)}
          />
          <span className={cn("w-[68px] shrink-0 text-[11.5px] font-medium", meta.labelClass)}>
            {meta.label}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground/85">
            {item.title}
          </span>
          {childCount > 0 ? (
            <span className="shrink-0 text-[11px] text-subtle-foreground">
              {formatSubWorkerCount(childCount)}
            </span>
          ) : null}
          {timeDisplay ? (
            <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
              {timeDisplay}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          data-open-worker-tab=""
          className="inline-flex w-[82px] shrink-0 cursor-pointer items-center justify-end gap-0.5 text-[11.5px] font-medium text-sem-info hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            openInTab();
          }}
          title="Open Worker in Tab"
        >
          <span>Open in Tab</span>
          <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.8} />
        </button>
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Collapse worker transcript" : "Expand worker transcript"}
          onClick={() => toggleWorkerCard(item.key, false)}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight
            className={cn("size-3 transition-transform duration-150 ease-out", open && "rotate-90")}
          />
        </button>
      </div>
      {open && (
        <WorkerTranscriptPeek
          threadId={item.threadId}
          fallbackSummary={item.reason}
          onOpenTab={openInTab}
        />
      )}
    </div>
  );
});

const MonologueEntryRows = memo(function MonologueEntryRows({
  entry,
}: {
  entry: Extract<ActivityGroupEntry, { type: "monologue" }>;
}) {
  const [open, setOpen] = useState(false);
  const jobCount = entry.entries.filter((e) => e.kind === "job").length;
  const wikiCount = entry.entries.filter((e) => e.kind === "wiki").length;
  const parts: string[] = [];
  if (entry.active) {
    parts.push("Running");
  } else if (entry.runCount > 1) {
    parts.push(`${entry.runCount} background runs`);
  } else {
    parts.push("Background check");
  }
  const extraCount = jobCount + wikiCount;
  if (extraCount > 0) {
    parts.push(`${extraCount} ${extraCount === 1 ? "note" : "notes"}`);
  }
  const label = parts.join(" · ");
  return (
    <div data-monologue-summary="" className="my-0.5">
      <div className="pf-activity-strip flex items-center gap-2 text-xs">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              entry.active ? "bg-sem-success animate-pulse" : "bg-subtle-foreground/70",
            )}
          />
          <span className="w-[68px] shrink-0 text-[11.5px] font-medium text-muted-foreground">
            Monologue
          </span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{label}</span>
          {entry.timeRangeLabel ? (
            <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
              {entry.timeRangeLabel}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="shrink-0 w-[82px] cursor-pointer text-right text-[11.5px] font-medium text-sem-info hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            setMainViewMode("ledger");
          }}
        >
          Ledger
        </button>
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Collapse monologue details" : "Expand monologue details"}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight
            className={cn("size-3 transition-transform duration-150 ease-out", open && "rotate-90")}
          />
        </button>
      </div>
      {open && (
        <div className="mt-0.5 space-y-0.5 pl-6 pb-1">
          {entry.entries.map((sub) => (
            <div
              key={sub.key}
              className="flex items-center gap-2 rounded-[5px] px-2 py-0.5 text-[11.5px] text-muted-foreground"
            >
              <span className="min-w-0 flex-1 truncate">{sub.title}</span>
              {sub.timeLabel ? (
                <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
                  {sub.timeLabel}
                </span>
              ) : null}
              {sub.threadId ? (
                <button
                  type="button"
                  className="shrink-0 cursor-pointer text-[11px] font-medium text-sem-info hover:underline"
                  onClick={() => stepIntoBranch(sub.threadId!)}
                >
                  Open
                </button>
              ) : sub.wikiPaths?.[0] ? (
                <button
                  type="button"
                  className="shrink-0 cursor-pointer text-[11px] font-medium text-sem-info hover:underline"
                  onClick={() => openWiki(sub.wikiPaths![0]!)}
                >
                  Open
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

const expandedActivityGroups = new Map<string, boolean>();
const activityGroupListeners = new Set<() => void>();

export function toggleActivityGroup(key: string, currentExpanded: boolean) {
  expandedActivityGroups.set(key, !currentExpanded);
  for (const listener of activityGroupListeners) listener();
}

export function resetExpandedActivityGroups() {
  expandedActivityGroups.clear();
  for (const listener of activityGroupListeners) listener();
}

function useActivityGroupManualState(key: string): boolean | null {
  const subscribe = useCallback((onStoreChange: () => void) => {
    activityGroupListeners.add(onStoreChange);
    return () => {
      activityGroupListeners.delete(onStoreChange);
    };
  }, []);
  const getSnapshot = useCallback(() => expandedActivityGroups.get(key) ?? null, [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const EMPTY_VISITED_IDS = new Set<string>();

function renderActivityEntry(entry: ActivityGroupEntry, isPulsing: boolean) {
  const timeText = entry.timeLabel ?? clockTime(entry.at);
  switch (entry.type) {
    case "worker":
      return (
        <ToolTreeNodeRow
          key={entry.key}
          node={{
            id: entry.key,
            name: "thread_fork",
            label: entry.title,
            threadId: entry.threadId,
            role: entry.role,
            ...(entry.outcome ? { outcome: entry.outcome } : {}),
            ...(entry.outcomeSummary ? { outcomeSummary: entry.outcomeSummary } : {}),
            status: "success",
          }}
          depth={0}
          visitedIds={EMPTY_VISITED_IDS}
          hideReviewers
        />
      );
    case "land":
      return <LandedRow key={entry.key} item={entry} timeText={timeText} isPulsing={isPulsing} />;
    case "discard":
      return (
        <DiscardedRow key={entry.key} item={entry} timeText={timeText} isPulsing={isPulsing} />
      );
    case "wiki":
      return (
        <ToolTreeNodeRow
          key={entry.key}
          node={{
            id: entry.key,
            name: "wiki_commit",
            label: entry.paths.join(", "),
            ...(entry.paths[0] ? { wikiPath: entry.paths[0] } : {}),
            gitCommit: entry.commit,
            ...(entry.proposalId ? { proposalId: entry.proposalId } : {}),
            status: "success",
          }}
          depth={0}
          visitedIds={EMPTY_VISITED_IDS}
          hideReviewers
        />
      );
    case "monologue":
      return <MonologueEntryRows key={entry.key} entry={entry} />;
  }
}

export const ActivityGroupRow = memo(function ActivityGroupRow({
  item,
  isPulsing,
  graceMs = ACTIVITY_LIVE_GRACE_MS,
}: {
  item: ItemOf<"activity_group">;
  isPulsing: boolean;
  graceMs?: number;
}) {
  const threads = useStore(data, (s) => s.threads);
  const manualExpanded = useActivityGroupManualState(item.key);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [finishVer, setFinishVer] = useState(0);
  const graceStateRef = useRef<ActivityGraceState>({
    prevLiveKeys: new Set(),
    seenKeys: new Set(),
    finishedAtMsByKey: {},
  });

  // Track active->settled transitions (including repeated transitions) AND
  // newly appended settled entries so grace windows always run against a fresh clock.
  useEffect(() => {
    const now = Date.now();
    const { dirty, nextState } = advanceActivityGraceState(
      graceStateRef.current,
      item.entries,
      threads,
      now,
    );
    graceStateRef.current = nextState;
    if (dirty) {
      setNowMs(now);
      setFinishVer((v) => v + 1);
    }
  }, [item.entries, threads]);

  const summary = useMemo(
    () => summarizeActivityGroup(item.entries, threads, item.timeRangeLabel),
    [item.entries, threads, item.timeRangeLabel],
  );

  const visibility = useMemo(() => {
    void finishVer;
    return resolveActivityDrawerVisibility({
      manualExpanded,
      entries: item.entries,
      threads,
      finishedAtMsByKey: graceStateRef.current.finishedAtMsByKey,
      nowMs,
      graceMs,
    });
  }, [manualExpanded, item.entries, threads, nowMs, finishVer, graceMs]);

  // Schedule a single one-shot timer to auto-collapse once the grace window ends.
  useEffect(() => {
    if (visibility.mode !== "live_preview" || visibility.nextGraceExpiryMs === null) return;
    const delay = Math.max(0, visibility.nextGraceExpiryMs - Date.now() + 20);
    const timer = setTimeout(() => {
      setNowMs(Date.now());
    }, delay);
    return () => clearTimeout(timer);
  }, [visibility.mode, visibility.nextGraceExpiryMs]);

  const isExpanded = visibility.mode === "expanded";
  const isLivePreview = visibility.mode === "live_preview";
  const previewSet = useMemo(() => new Set(visibility.previewKeys), [visibility.previewKeys]);
  const visibleEntries = isExpanded
    ? item.entries
    : isLivePreview
      ? item.entries.filter((e) => previewSet.has(e.key))
      : [];

  const dotClass =
    summary.dotTone === "running"
      ? "bg-[var(--pf-green)] animate-pulse"
      : summary.dotTone === "failed"
        ? "bg-sem-danger"
        : summary.dotTone === "ready"
          ? "bg-[var(--pf-amber)]"
          : "bg-subtle-foreground/65";

  return (
    <div
      data-item-key={item.key}
      data-activity-group=""
      data-drawer-mode={visibility.mode}
      data-monologue-summary={!item.hasNonMonologue ? "" : undefined}
      className={cn("my-0.5 px-2 transition-colors", isPulsing && "bb-search-flash")}
    >
      <button
        type="button"
        data-tool-tree-toggle="turn"
        aria-expanded={isExpanded}
        onClick={() => toggleActivityGroup(item.key, isExpanded)}
        className="group/drawer -ml-1 flex w-full cursor-pointer items-center gap-2 rounded-[6px] px-1 py-0.5 text-left text-[12px] leading-5 text-muted-foreground transition-colors hover:bg-state-hover/70 hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-subtle-foreground transition-transform duration-150 ease-out",
            isExpanded && "rotate-90",
          )}
        />
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
        <span className="min-w-0 truncate font-medium">
          {summary.dotTone === "running" ? (
            <ActivityMotion motion="shine" active>
              {summary.summaryText}
            </ActivityMotion>
          ) : (
            summary.summaryText
          )}
        </span>
        <span className="min-w-0 flex-1" />
        {summary.timeRangeLabel ? (
          <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
            {summary.timeRangeLabel}
          </span>
        ) : null}
      </button>
      {visibleEntries.length > 0 && (
        <div
          data-activity-group-body={visibility.mode}
          className="mt-0.5 ml-1.5 space-y-0.5 border-l border-border-seam/70 pl-2"
        >
          {visibleEntries.map((entry) => renderActivityEntry(entry, false))}
          {isExpanded && summary.hasMonologue && (
            <div className="px-1.5 pt-0.5">
              <button
                type="button"
                className="cursor-pointer text-[11px] font-medium text-subtle-foreground hover:text-foreground hover:underline"
                onClick={() => setMainViewMode("ledger")}
              >
                View all in Ledger
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const QuietUpdateRow = memo(function QuietUpdateRow({
  item,
  timeText,
  isPulsing,
}: {
  item: Extract<DisplayItem, { type: "quiet_update" }>;
  timeText: string;
  isPulsing: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const firstLine = useMemo(() => {
    const line = item.text.split("\n")[0]?.trim() || item.text.trim();
    return line;
  }, [item.text]);

  return (
    <div
      data-quiet-update={item.entryId}
      className={cn("my-0.5 py-0.5 transition-colors", isPulsing && "bg-surface-attention/40")}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full cursor-pointer items-center gap-2 rounded-[5px] px-1.5 py-0.5 text-left text-[12px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-muted-foreground"
      >
        <span
          className="size-1.5 shrink-0 rounded-full bg-subtle-foreground/55"
          aria-hidden="true"
        />
        <span className="min-w-0 flex-1 truncate">
          {item.topicTitle && (
            <>
              <span className="font-medium text-muted-foreground">{item.topicTitle}</span>
              <span className="mx-1.5 opacity-60">·</span>
            </>
          )}
          <span>{firstLine}</span>
        </span>
        <span className="shrink-0 text-[11px] tabular-nums">{timeText}</span>
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-150",
            expanded && "rotate-90",
          )}
        />
      </button>
      {expanded && (
        <div className="mt-1.5 px-5 pb-1 text-[12.5px] leading-relaxed text-muted-foreground whitespace-pre-wrap">
          {item.text}
        </div>
      )}
    </div>
  );
});

const AttentionAnchorRow = memo(function AttentionAnchorRow({
  item,
  timeText,
  isPulsing,
}: {
  item: Extract<DisplayItem, { type: "attention_anchor" }>;
  timeText: string;
  isPulsing: boolean;
}) {
  const open = item.status === "opened";
  return (
    <div
      data-item-key={item.key}
      data-attention-anchor={item.attentionId}
      data-anchor-state={open ? "open" : "resolved"}
      className={cn(
        "my-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] border border-border-hairline bg-surface-recessed/40 px-3 py-1.5 text-[12px] text-subtle-foreground transition-colors sm:flex-nowrap",
        isPulsing && "bb-search-flash bg-surface-attention/35",
      )}
    >
      <StatusDot tone={open ? (item.urgent ? "danger" : "warning") : "muted"} />
      <span className="shrink-0 font-medium text-muted-foreground">
        {attentionKindLabel(item.attentionKind)}
      </span>
      <span className="hidden shrink-0 text-subtle-foreground sm:inline" aria-hidden="true">
        ·
      </span>
      <span className="order-3 basis-full break-words text-foreground/90 sm:order-none sm:min-w-0 sm:flex-1 sm:basis-auto sm:truncate sm:text-subtle-foreground">
        {item.summary}
      </span>
      <span className="ml-auto shrink-0 whitespace-nowrap sm:ml-0">
        {open ? (
          <>
            <span className="sm:hidden">Pending</span>
            <span className="hidden sm:inline">Waiting in queue above</span>
          </>
        ) : (
          (item.resolution ?? "Resolved")
        )}
      </span>
      <span className="shrink-0 text-[11px] tabular-nums">{timeText}</span>
    </div>
  );
});

export const ApprovalCard = memo(function ApprovalCard({
  item,
  approval,
  isPulsing,
}: {
  item: ItemOf<"approval">;
  approval: ApprovalRecord | undefined;
  isPulsing: boolean;
}) {
  const [freeText, setFreeText] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showInput, setShowInput] = useState(false);
  const [showAllProposals, setShowAllProposals] = useState(false);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const [confirmingCullApply, setConfirmingCullApply] = useState(false);
  const [cullBusy, setCullBusy] = useState(false);

  const optimistic = useStore(data, (s) => s.optimisticApprovals[item.approvalId]);
  const cullBatches = useStore(data, (s) => s.wikiCullBatches);
  const pending = Boolean(approval) && item.status !== "resolved" && !optimistic;
  const req = useMemo(() => normalizeRequest(approval, item.summary), [approval, item.summary]);
  const cullInfo = useMemo(
    () =>
      req.kind === "question"
        ? resolveWikiCullApproval(approval, req, item.summary, cullBatches)
        : null,
    [approval, req, item.summary, cullBatches],
  );

  const toggleOption = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const title = cullInfo ? cullInfo.summary : req.kind === "question" ? req.question : req.title;
  const canReply = Boolean(freeText.trim()) || selectedIds.length > 0;
  const isLongDetail = Boolean(req.detail && req.detail.length > 320);

  // In-place mutated muted audit line once settled (prevents double-submit)
  if (!pending) {
    const decisionLower = (optimistic?.decisionLabel ?? item.decision ?? "").toLowerCase();
    const isDenied = decisionLower.includes("den") || decisionLower.includes("dismiss");
    const auditLabel = optimistic
      ? `${optimistic.decisionLabel} · ${clockTime(optimistic.settledAt)}`
      : `${decisionLower.includes("dismiss") ? "Dismissed" : decisionLower.includes("appl") ? "Applied" : isDenied ? "Denied" : "Approved"} · ${item.timeLabel ?? clockTime(item.at)}`;
    return (
      <div
        className={cn(
          "my-1 flex items-center gap-2 px-1 py-1 text-xs text-subtle-foreground",
          isPulsing && "bb-search-flash",
        )}
        data-item-key={item.key}
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            isDenied ? "bg-sem-danger" : "bg-sem-success",
          )}
        />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
          {auditLabel}
        </span>
      </div>
    );
  }

  if (cullInfo) {
    const visibleProposals = showAllProposals ? cullInfo.proposals : cullInfo.proposals.slice(0, 6);
    const hiddenCount = Math.max(0, cullInfo.proposals.length - visibleProposals.length);
    const { actionCopy } = cullInfo;
    const helperText = cullInfo.hasLiveBatch
      ? actionCopy.helperNote
      : cullInfo.status !== "pending_review"
        ? "This cull batch is already resolved. Dismiss to clear this card."
        : "Live cull batch is unavailable. Review in Wiki or dismiss this card.";

    const handleApplyCull = () => {
      if (!cullInfo.hasLiveBatch) return;
      if (actionCopy.isDestructive && !confirmingCullApply) {
        setConfirmingCullApply(true);
        return;
      }
      setCullBusy(true);
      void applyWikiCullBatch(cullInfo.batchId).finally(() => {
        setCullBusy(false);
        setConfirmingCullApply(false);
      });
    };

    const handleDismissCull = () => {
      setCullBusy(true);
      const task = cullInfo.hasLiveBatch
        ? dismissWikiCullBatch(cullInfo.batchId)
        : resolveApproval(item.approvalId, {
            kind: "user_question",
            answers: ["Dismissed"],
            freeText: "Dismissed",
          }).then(() => true);
      void task.finally(() => setCullBusy(false));
    };

    return (
      <div
        className={cn(
          "my-2 rounded-[10px] border border-[var(--sem-warning-border)] bg-[var(--pf-amber-tint)] px-4 py-3 shadow-[var(--surf-need-shadow)]",
          isPulsing && "bb-search-flash",
        )}
        data-item-key={item.key}
        data-wiki-cull-card={cullInfo.batchId || "pending"}
      >
        <div className="flex items-center gap-2 text-xs">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--pf-amber)]">
            <AlertCircle className="size-3.5 shrink-0" />
            <span>Wiki cull review</span>
          </span>
          <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">
            {cullInfo.proposals.length} {cullInfo.proposals.length === 1 ? "proposal" : "proposals"}
          </span>
        </div>

        <div className="mt-1.5 text-xs font-medium leading-relaxed text-heading-ink">
          {cullInfo.summary}
        </div>

        {visibleProposals.length > 0 && (
          <div className="mt-2.5 flex flex-col gap-1.5 border-t border-[var(--sem-warning-border)] pt-2.5">
            {visibleProposals.map((prop) => (
              <div
                key={`${prop.path}:${prop.action}:${prop.targetPath ?? ""}:${prop.reason}`}
                className="flex flex-col gap-0.5 rounded-[6px] border border-border-seam bg-card px-2.5 py-1.5 text-[12px]"
              >
                <div className="flex items-center gap-2">
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                      prop.action === "delete"
                        ? "bg-sem-danger/15 text-sem-danger"
                        : prop.action === "promote"
                          ? "bg-[var(--sem-info-surface)] text-[var(--sem-info)]"
                          : "bg-[var(--pf-amber-tint)] text-[var(--sem-warning)]",
                    )}
                  >
                    {prop.action}
                  </span>
                  <button
                    type="button"
                    onClick={() => openWiki(prop.path)}
                    className="min-w-0 cursor-pointer truncate text-left font-medium text-foreground underline decoration-border underline-offset-2 hover:text-heading-ink"
                  >
                    {formatShortWikiName(prop.path)}
                  </button>
                  {prop.targetPath && (
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      → {formatShortWikiName(prop.targetPath)}
                    </span>
                  )}
                </div>
                <div className="text-[11.5px] leading-snug text-muted-foreground">
                  {stripCullBatchIds(prop.reason)}
                </div>
              </div>
            ))}
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={() => setShowAllProposals(true)}
                className="cursor-pointer self-start text-[11.5px] font-medium text-foreground underline decoration-border underline-offset-2 hover:text-heading-ink"
              >
                Show {hiddenCount} more {hiddenCount === 1 ? "proposal" : "proposals"}
              </button>
            )}
            {showAllProposals && cullInfo.proposals.length > 6 && (
              <button
                type="button"
                onClick={() => setShowAllProposals(false)}
                className="cursor-pointer self-start text-[11.5px] font-medium text-muted-foreground hover:text-foreground"
              >
                Show fewer
              </button>
            )}
          </div>
        )}

        <div className="mt-2 text-[11.5px] text-muted-foreground">{helperText}</div>

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="sm" onClick={() => openWikiCullReview(cullInfo.batchId)}>
            <BookOpen className="size-3.5" />
            Review in Wiki
          </Button>
          {cullInfo.hasLiveBatch &&
            (confirmingCullApply ? (
              <>
                <Button
                  variant="destructive-outline"
                  size="sm"
                  disabled={cullBusy}
                  onClick={handleApplyCull}
                >
                  {actionCopy.confirmLabel}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={cullBusy}
                  onClick={() => setConfirmingCullApply(false)}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <Button
                variant={actionCopy.isDestructive ? "default" : "outline"}
                size="sm"
                disabled={cullBusy}
                onClick={handleApplyCull}
              >
                {actionCopy.primaryLabel}
              </Button>
            ))}
          <Button variant="outline" size="sm" disabled={cullBusy} onClick={handleDismissCull}>
            Dismiss
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "my-2 rounded-[10px] border border-[var(--sem-warning-border)] bg-[var(--pf-amber-tint)] px-4 py-3 shadow-[var(--surf-need-shadow)]",
        isPulsing && "bb-search-flash",
      )}
      data-item-key={item.key}
    >
      <div className="flex items-center gap-2 text-xs">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--pf-amber)]">
          <AlertCircle className="size-3.5 shrink-0" />
          <span>{req.kind === "question" ? "Question from agent" : "Needs decision"}</span>
        </span>
        <span className="min-w-0 flex-1 font-medium text-heading-ink">{title}</span>
      </div>
      <div className="mt-1.5 text-xs text-foreground/90">
        {req.kind === "approval" && req.subject && (
          <div className="mb-1 font-medium text-foreground">{req.subject}</div>
        )}
        {req.detail && (
          <div className="mb-2.5">
            <div
              className={cn(
                "whitespace-pre-wrap leading-relaxed",
                isLongDetail && !detailExpanded && "line-clamp-4",
              )}
            >
              {req.detail}
            </div>
            {isLongDetail && (
              <button
                type="button"
                onClick={() => setDetailExpanded((v) => !v)}
                className="mt-1 cursor-pointer text-[11.5px] font-medium text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground"
              >
                {detailExpanded ? "Show less" : "Show more"}
              </button>
            )}
          </div>
        )}
        {req.kind === "approval" && req.input !== undefined && (
          <div className="mb-2.5">
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 py-0.5 text-[11.5px] text-subtle-foreground hover:text-foreground"
              onClick={() => setShowInput((v) => !v)}
            >
              {showInput ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              <span>Arguments</span>
            </button>
            {showInput && (
              <pre className="mt-1 overflow-x-auto rounded-md border border-border-seam bg-card p-2.5 font-mono text-[11.5px] text-foreground/85">
                {typeof req.input === "string" ? req.input : JSON.stringify(req.input, null, 2)}
              </pre>
            )}
          </div>
        )}

        {req.kind === "question" && (
          <div className="flex flex-col gap-2">
            {req.options.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {req.options.map((opt) => {
                  const checked = selectedIds.includes(opt.id);
                  return (
                    <Button
                      key={opt.id}
                      variant={req.multiSelect && checked ? "default" : "outline"}
                      size="sm"
                      title={opt.description}
                      onClick={() => {
                        if (req.multiSelect) {
                          toggleOption(opt.id);
                        } else {
                          void resolveApproval(item.approvalId, {
                            kind: "user_question",
                            answers: [opt.id],
                          });
                        }
                      }}
                    >
                      {opt.label}
                    </Button>
                  );
                })}
                {req.multiSelect && (
                  <Button
                    variant="default"
                    size="sm"
                    disabled={!canReply}
                    onClick={() => {
                      void resolveApproval(item.approvalId, {
                        kind: "user_question",
                        answers: selectedIds,
                        ...(freeText.trim() ? { freeText: freeText.trim() } : {}),
                      });
                      setSelectedIds([]);
                      setFreeText("");
                    }}
                  >
                    Submit ({selectedIds.length})
                  </Button>
                )}
              </div>
            )}
            <div className="flex items-center gap-1.5">
              <input
                className="h-7 min-w-[160px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                placeholder="Write an answer…"
                value={freeText}
                onChange={(e) => setFreeText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canReply) {
                    void resolveApproval(item.approvalId, {
                      kind: "user_question",
                      answers: selectedIds,
                      ...(freeText.trim() ? { freeText: freeText.trim() } : {}),
                    });
                    setSelectedIds([]);
                    setFreeText("");
                  }
                }}
              />
              <Button
                variant="default"
                size="sm"
                disabled={!canReply}
                onClick={() => {
                  if (!canReply) return;
                  void resolveApproval(item.approvalId, {
                    kind: "user_question",
                    answers: selectedIds,
                    ...(freeText.trim() ? { freeText: freeText.trim() } : {}),
                  });
                  setSelectedIds([]);
                  setFreeText("");
                }}
              >
                Reply
              </Button>
              {!req.blocking && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void resolveApproval(item.approvalId, {
                      kind: "user_question",
                      answers: ["Dismissed"],
                      freeText: "Dismissed",
                    })
                  }
                >
                  Dismiss
                </Button>
              )}
            </div>
          </div>
        )}

        {req.kind === "approval" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="default"
              size="sm"
              onClick={() =>
                void resolveApproval(item.approvalId, { kind: "approval", decision: "allow" })
              }
            >
              Allow
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void resolveApproval(item.approvalId, {
                  kind: "approval",
                  decision: "allow_session",
                })
              }
            >
              Allow session
            </Button>
            <Button
              variant="destructive-outline"
              size="sm"
              onClick={() =>
                void resolveApproval(item.approvalId, { kind: "approval", decision: "deny" })
              }
            >
              Deny
            </Button>
          </div>
        )}
      </div>
    </div>
  );
});

const WikiCommitRow = memo(function WikiCommitRow({
  item,
  timeText,
  isPulsing,
}: {
  item: ItemOf<"wiki">;
  timeText: string;
  isPulsing: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffText, setDiffText] = useState<string | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const proposals = useStore(data, (s) => s.proposals);

  const primaryPath = item.paths[0] ?? "/root.md";
  const formatReadableWiki = (p: string) => {
    const clean = p.replace(/^\/+/, "").replace(/\.md$/i, "");
    if (!clean || clean === "root") return "Operating Root";
    if (wantsTourMode() && p === "/projects/northstar/checkout-rules.md") {
      return "Checkout Pricing Doctrine";
    }
    const parts = clean.split("/").filter(Boolean);
    const last = parts[parts.length - 1] ?? clean;
    const base = last === "index" && parts.length > 1 ? parts[parts.length - 2]! : last;
    return base
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  };
  const primaryTitle = formatReadableWiki(primaryPath);
  const summaryTitle =
    item.paths.length > 1 ? `${primaryTitle} +${item.paths.length - 1}` : primaryTitle;

  const toggleDiff = async () => {
    if (diffOpen) {
      setDiffOpen(false);
      return;
    }
    setOpen(true);
    setDiffOpen(true);
    if (diffText !== null) return;
    const matchProp = proposals.find(
      (p) => (item.proposalId && p.id === item.proposalId) || item.paths.includes(p.path),
    );
    if (matchProp?.diffText) {
      setDiffText(matchProp.diffText);
      return;
    }
    setLoadingDiff(true);
    try {
      const node = await api().wikiNode(primaryPath);
      const previewLines = (node.raw || "").split("\n").slice(0, 14);
      setDiffText(
        `@@ commit ${shortSha(item.commit)} · ${primaryPath} @@\n${previewLines.map((l) => `+${l}`).join("\n")}`,
      );
    } catch {
      setDiffText(`@@ commit ${shortSha(item.commit)} @@\n+Updated ${item.paths.join(", ")}`);
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleUndo = () => {
    openArtifact("wiki", primaryPath);
    notify(`Opened ${primaryPath} (${shortSha(item.commit)}) in Wiki to review or revert`);
  };

  return (
    <div
      data-item-key={item.key}
      data-activity-strip="wiki"
      data-expanded={open ? "true" : "false"}
      className={cn("pf-activity-strip my-0.5", isPulsing && "bb-search-flash")}
    >
      <div className="flex items-center gap-2 text-xs">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-sem-info opacity-85"
          />
          <span
            data-wiki-strip-label=""
            className="w-[68px] shrink-0 text-[11.5px] font-medium text-muted-foreground"
          >
            Wiki
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
            {summaryTitle}
          </span>
        </button>
        <span
          data-wiki-strip-time=""
          className="shrink-0 tabular-nums text-[11px] text-subtle-foreground"
        >
          {timeText}
        </span>
        <button
          type="button"
          data-wiki-strip-open=""
          className="w-[82px] shrink-0 cursor-pointer text-right text-[11.5px] font-medium text-sem-info hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            openArtifact("wiki", primaryPath);
          }}
          title={`Open ${primaryPath} in Workbench`}
        >
          Open
        </button>
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Collapse wiki commit details" : "Expand wiki commit details"}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground transition-colors hover:text-foreground"
        >
          <ChevronRight
            className={cn("size-3 transition-transform duration-150 ease-out", open && "rotate-90")}
          />
        </button>
      </div>
      {open && (
        <div className="mt-1.5 flex flex-col gap-1.5 border-t border-border-seam/60 pt-1.5 pl-3.5 text-xs text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {item.paths.map((wp) => (
              <div key={wp} className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  className="inline-flex cursor-pointer items-center gap-1.5 transition-colors hover:text-foreground"
                  onClick={() => openArtifact("wiki", wp)}
                  title={`Open ${wp} in Workbench`}
                >
                  <BookOpen className="size-3 text-subtle-foreground" />
                  <span className="font-mono text-[11.5px]">{wp}</span>
                  <span className="font-mono text-[10.5px] text-subtle-foreground">
                    {shortSha(item.commit)}
                  </span>
                </button>
                <span className="text-subtle-foreground/40" aria-hidden="true">
                  ·
                </span>
                <button
                  type="button"
                  className={cn(
                    "cursor-pointer text-[11.5px] text-sem-info hover:underline",
                    diffOpen && "font-medium underline",
                  )}
                  onClick={() => void toggleDiff()}
                  title="Preview inline diff"
                >
                  Diff
                </button>
                <span className="text-subtle-foreground/40" aria-hidden="true">
                  ·
                </span>
                <button
                  type="button"
                  className="cursor-pointer text-[11.5px] text-subtle-foreground hover:text-foreground hover:underline"
                  onClick={handleUndo}
                  title="Undo / revert wiki commit"
                >
                  Undo
                </button>
              </div>
            ))}
          </div>
          {diffOpen && (
            <div className="max-w-full">
              {loadingDiff ? (
                <div className="rounded-md border border-border-seam bg-surface-recessed px-3 py-2 text-[11px] text-subtle-foreground">
                  Loading wiki diff…
                </div>
              ) : diffText ? (
                <DiffBox text={diffText} />
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

const TranscriptRow = memo(function TranscriptRow({
  item,
  isPulsing,
  topicFilter,
  topics,
  approval,
  inMain,
  latestSeq,
  showBtw,
  modelMeta,
  showTimeGap,
  assistantReactions,
  onJumpQuote,
}: {
  item: DisplayItem;
  isPulsing: boolean;
  topicFilter: string | null;
  topics: readonly Topic[];
  approval?: ApprovalRecord;
  inMain: boolean;
  latestSeq: number;
  showBtw?: boolean;
  modelMeta?: string;
  showTimeGap?: boolean;
  assistantReactions?: readonly EmojiReactionItem[];
  onJumpQuote: (seq: number) => void;
}) {
  if (item.type === "tool_group") {
    return (
      <div className="py-0.5">
        <ToolGroupRow tools={item.tools} />
      </div>
    );
  }

  const timeText = item.timeLabel ?? clockTime(item.at);

  switch (item.type) {
    case "seam":
      return (
        <div data-item-key={item.key} className="my-2">
          <button
            type="button"
            aria-expanded={item.expanded}
            onClick={() => toggleSeam(item.seamKey)}
            className="group flex h-[30px] w-full cursor-pointer items-center gap-2.5 rounded-[5px] px-1.5 text-left text-[12px] font-normal text-subtle-foreground transition-colors hover:bg-surface-raised hover:text-muted-foreground"
          >
            <ChevronRight
              className={cn(
                "size-3 shrink-0 opacity-80 transition-transform duration-150",
                item.expanded && "rotate-90",
              )}
              strokeWidth={1.9}
            />
            <span className="min-w-0 shrink truncate">
              {item.count} other {item.count === 1 ? "turn" : "turns"}
              {item.topicNames ? ` · ${item.topicNames}` : ""}
            </span>
            <span className="h-px min-w-6 flex-1 border-t border-dashed border-border opacity-90" />
            <span className="shrink-0 text-[11.5px] opacity-0 transition-opacity group-hover:opacity-100">
              {item.expanded ? "Hide" : "Show"}
            </span>
          </button>
        </div>
      );

    case "day":
      return (
        <div data-item-key={item.key} className="my-4 flex items-center gap-3 select-none">
          <span className="h-px flex-1 bg-border-seam" />
          <span className="text-[11px] font-medium text-subtle-foreground">{item.label}</span>
          <span className="h-px flex-1 bg-border-seam" />
        </div>
      );

    case "unread":
      if (item.fromServerWatermark) {
        return (
          <div
            data-item-key={item.key}
            data-since-you-left-divider=""
            className={cn(
              "my-3 flex items-center gap-3 select-none",
              isPulsing && "bb-search-flash",
            )}
          >
            <span className="h-px flex-1 bg-border-seam" />
            <span className="inline-flex items-center gap-2 text-[11px] font-medium text-subtle-foreground">
              <span>{item.label}</span>
              <span className="opacity-45" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                className="cursor-pointer text-[11px] text-muted-foreground transition-colors hover:text-foreground hover:underline"
                onClick={() => void markCaughtUp()}
              >
                Mark caught up
              </button>
            </span>
            <span className="h-px flex-1 bg-border-seam" />
          </div>
        );
      }
      return (
        <div
          data-item-key={item.key}
          className={cn(
            "group/unread my-3 flex items-center gap-3 select-none",
            isPulsing && "bb-search-flash",
          )}
        >
          <span className="h-px flex-1 bg-attention/45" />
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-warning-text">
            <span>{item.label}</span>
            <span className="opacity-55">·</span>
            <span className="tabular-nums">{item.count} new</span>
            <button
              type="button"
              className="ml-1 cursor-pointer rounded px-1 py-0.5 text-[10.5px] text-subtle-foreground opacity-0 transition-opacity hover:bg-state-hover hover:text-foreground group-hover/unread:opacity-100"
              onClick={() => markSeen(latestSeq)}
              title="Mark caught up"
            >
              Mark read
            </button>
          </span>
          <span className="h-px flex-1 bg-attention/45" />
        </div>
      );

    case "chapter":
      return (
        <div className="my-3 px-1">
          <button
            type="button"
            className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[11.5px] font-medium text-subtle-foreground transition-colors hover:text-foreground"
            data-item-key={item.key}
            onClick={() => setTopicFilter(topicFilter === item.topic.id ? null : item.topic.id)}
            title="Filter to this Topic"
          >
            <span className="font-mono text-[11px] opacity-80" aria-hidden="true">
              #
            </span>
            <span>{item.topic.title}</span>
          </button>
        </div>
      );

    case "user": {
      const userTopicMeta: MessageTopicMetaConfig | undefined =
        inMain && (item.showTopicPill || item.tag)
          ? {
              seq: item.seq,
              topicId: item.topicId,
              topicTitle: item.topicTitle,
              topicFilter,
              tag: item.tag,
              topics,
            }
          : undefined;
      return (
        <article
          data-item-key={item.key}
          data-msg-seq={item.seq}
          data-msg-id={item.entryId}
          className="group/message my-3 flex w-full flex-col items-end"
        >
          {showTimeGap && (
            <div className="mb-2 w-full text-center text-[11px] tabular-nums text-subtle-foreground select-none">
              {timeText}
            </div>
          )}
          {(item.quotedText || item.replyPreview) && (
            <QuotedTether
              replyToSeq={item.replyToSeq}
              preview={item.quotedText || item.replyPreview || ""}
              alignment="end"
              onJumpTarget={onJumpQuote}
            />
          )}
          {item.attachmentBlobs?.length ? (
            <AttachmentStrip hashes={item.attachmentBlobs} alignment="end" />
          ) : null}
          <div
            data-user-bubble=""
            className={cn(
              "pf-user-bubble max-w-[74%] rounded-xl px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words transition-shadow",
              isPulsing && "ring-1 ring-timeline-accent/70",
            )}
          >
            <UserMessageBody text={item.text} onJumpQuote={onJumpQuote} />
          </div>
          <MessageActions
            alignment="end"
            timeText={timeText}
            copyText={item.text}
            seq={item.seq}
            topicMeta={userTopicMeta}
            onReply={
              inMain && item.entryId
                ? () => {
                    addComposerPill({
                      kind: "quote",
                      entryId: item.entryId as string,
                      ...(item.seq !== undefined ? { seq: item.seq } : {}),
                      snippet: plainTruncate(item.text, 120),
                    });
                    focusComposerInput();
                  }
                : undefined
            }
            onFork={() => void forkBranch(item.text, item.text.slice(0, 36))}
          />
        </article>
      );
    }

    case "assistant": {
      const isConcurrent = Boolean(item.concurrentReply);
      const anchorSnippet = item.quotedText || item.replyPreview;
      const assistantTopicMeta: MessageTopicMetaConfig | undefined =
        inMain && (item.showTopicPill || item.tag)
          ? {
              seq: item.seq,
              topicId: item.topicId,
              topicTitle: item.topicTitle,
              topicFilter,
              tag: item.tag,
              topics,
            }
          : undefined;
      return (
        <article
          data-item-key={item.key}
          data-msg-seq={item.seq}
          data-msg-id={item.entryId}
          data-concurrent-reply={isConcurrent ? "1" : undefined}
          className={cn("group/message my-3 w-full px-2", isPulsing && "bb-search-flash")}
        >
          {showTimeGap && (
            <div className="mb-2 w-full text-center text-[11px] tabular-nums text-subtle-foreground select-none">
              {timeText}
            </div>
          )}
          {isConcurrent ? (
            <ConcurrentReplyAnchor
              replyToSeq={item.replyToSeq}
              snippet={anchorSnippet}
              onJumpTarget={onJumpQuote}
            />
          ) : (
            (item.quotedText || item.replyPreview) && (
              <QuotedTether
                replyToSeq={item.replyToSeq}
                preview={item.quotedText || item.replyPreview || ""}
                alignment="start"
                onJumpTarget={onJumpQuote}
              />
            )
          )}
          <AssistantMessageContent
            item={item}
            inMain={inMain}
            timeText={timeText}
            showBtw={showBtw}
            modelMeta={modelMeta}
            topicMeta={assistantTopicMeta}
            traceNode={
              (item.toolCalls?.length || item.traceRef) && item.seq !== undefined
                ? () => (
                    <TurnToolTree
                      seq={item.seq as number}
                      toolCalls={item.toolCalls}
                      traceRef={item.traceRef}
                    />
                  )
                : undefined
            }
            reactions={inMain && item.entryId ? assistantReactions : undefined}
            onReact={
              inMain && item.entryId
                ? (reaction) => {
                    addComposerPill({
                      kind: "emoji",
                      entryId: item.entryId as string,
                      ...(item.seq !== undefined ? { seq: item.seq } : {}),
                      emoji: reaction.emoji,
                      ...(reaction.label ? { label: reaction.label } : {}),
                    });
                    focusComposerInput();
                  }
                : undefined
            }
            onReply={
              inMain && item.entryId
                ? () => {
                    const cleanSnippet = parseNextDirective(item.text).cleanMarkdown || item.text;
                    addComposerPill({
                      kind: "quote",
                      entryId: item.entryId as string,
                      ...(item.seq !== undefined ? { seq: item.seq } : {}),
                      snippet: plainTruncate(cleanSnippet, 120),
                    });
                    focusComposerInput();
                  }
                : undefined
            }
            onFork={() => void forkBranch(undefined, "Branch from Main")}
          />
        </article>
      );
    }

    case "branch":
      return <BranchCard item={item} timeText={timeText} isPulsing={isPulsing} />;

    case "worker":
      return (
        <div
          data-item-key={item.key}
          data-tool-tree=""
          data-tool-tree-state="collapsed"
          className={cn("my-0.5", isPulsing && "bb-search-flash")}
        >
          <ToolTreeNodeRow
            node={{
              id: item.key,
              name: "thread_fork",
              label: item.title,
              threadId: item.threadId,
              role: item.role,
              ...(item.outcome ? { outcome: item.outcome } : {}),
              ...(item.outcomeSummary ? { outcomeSummary: item.outcomeSummary } : {}),
              status: "success",
            }}
            depth={0}
            visitedIds={EMPTY_VISITED_IDS}
            hideReviewers
          />
        </div>
      );

    case "land":
      return <LandedRow item={item} timeText={timeText} isPulsing={isPulsing} />;

    case "discard":
      return <DiscardedRow item={item} timeText={timeText} isPulsing={isPulsing} />;

    case "approval":
      return <ApprovalCard item={item} approval={approval} isPulsing={isPulsing} />;

    case "wiki":
      return (
        <div
          data-item-key={item.key}
          data-tool-tree=""
          data-tool-tree-state="collapsed"
          className={cn("my-0.5", isPulsing && "bb-search-flash")}
        >
          <ToolTreeNodeRow
            node={{
              id: item.key,
              name: "wiki_commit",
              label: item.paths.join(", "),
              ...(item.paths[0] ? { wikiPath: item.paths[0] } : {}),
              gitCommit: item.commit,
              ...(item.proposalId ? { proposalId: item.proposalId } : {}),
              status: "success",
            }}
            depth={0}
            visitedIds={EMPTY_VISITED_IDS}
            hideReviewers
          />
        </div>
      );

    case "quiet_update":
      return <QuietUpdateRow item={item} timeText={timeText} isPulsing={isPulsing} />;

    case "attention_anchor":
      return <AttentionAnchorRow item={item} timeText={timeText} isPulsing={isPulsing} />;

    case "activity_group":
      return <ActivityGroupRow item={item} isPulsing={isPulsing} />;

    case "thinking":
      return (
        <div className="py-0.5">
          <ThinkingRow text={item.text} live={item.live} />
        </div>
      );

    case "tool":
      return (
        <div className="py-0.5">
          <ToolRow item={item} />
        </div>
      );

    case "session":
      return (
        <div className="my-4 flex items-center gap-3 select-none">
          <span className="h-px flex-1 bg-border-seam" />
          <span className="text-[11px] text-subtle-foreground">
            Session sealed · {modelLabel(item.model, item.provider)} ({item.reason})
          </span>
          <span className="h-px flex-1 bg-border-seam" />
        </div>
      );

    case "error":
      return (
        <div className="my-1.5 flex items-start gap-2 overflow-hidden rounded-[10px] bg-sem-danger-surface px-3.5 py-2 text-xs text-foreground">
          <span
            aria-hidden="true"
            className="mt-1.5 size-1.5 shrink-0 rounded-full bg-sem-danger"
          />
          <span className="min-w-0 flex-1 break-words text-sem-danger">{item.message}</span>
        </div>
      );

    default:
      return null;
  }
});

// ----- Isolated LiveTurnRow (the ONLY subscriber to 60Hz turnsStore in Transcript) ----

const BranchStrip = memo(function BranchStrip({ branchId }: { branchId: string }) {
  const branch = useStore(data, (s) => s.threads[branchId]);
  if (!branch) return null;
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border-seam bg-surface-raised px-3.5 text-xs text-muted-foreground">
      <GitBranch className="size-3.5 shrink-0 text-timeline-accent" />
      <span className="min-w-0 flex-1 truncate" title={branch.goal}>
        {branch.goal || branch.title}
      </span>
      <Badge variant="success" className="shrink-0">
        {branch.status.replace(/_/g, " ")}
      </Badge>
      {branch.interactive && branch.status === "active" && (
        <Button variant="outline" size="xs" onClick={() => void closeBranch(branch.id)}>
          Close branch
        </Button>
      )}
    </div>
  );
});

const TopicZoomStrip = memo(function TopicZoomStrip({
  filterIds,
  topics,
}: {
  filterIds: readonly string[];
  topics: readonly Topic[];
  itemCount: number;
}) {
  const singleTopic =
    filterIds.length === 1 ? (topics.find((t) => t.id === filterIds[0]) ?? null) : null;
  const label = singleTopic ? singleTopic.title : formatTopicFiltersLabel(filterIds, topics);
  if (singleTopic) return null;

  return (
    <div className="flex h-10 shrink-0 items-center border-b border-border-seam bg-background px-6">
      <div className="mx-auto flex w-full max-w-[740px] min-w-0 items-center justify-between gap-3">
        <span className="truncate text-[13px] font-medium text-foreground">{label}</span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTopicFilter(null)}
            className="inline-flex h-[26px] items-center rounded-md px-2 text-[12px] font-medium whitespace-nowrap text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            Show all
          </button>
        </div>
      </div>
    </div>
  );
});

// ----- Main Virtualized Transcript --------------------------------------------------

export function Transcript() {
  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pulseKey, setPulseKey] = useState<string | null>(null);
  const [measureVer, setMeasureVer] = useState(0);
  const [dayPickerOpen, setDayPickerOpen] = useState(false);
  const [dayPillScrolling, setDayPillScrolling] = useState(false);
  const [dayPillHovered, setDayPillHovered] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [windowExpand, setWindowExpand] = useState({ start: 0, end: 0 });
  const [pendingJumpTarget, setPendingJumpTarget] = useState<{
    key: string;
    nonce: number;
    alignRatio: number;
  } | null>(null);

  const [viewport, setViewport] = useState({ scrollTop: 0, height: 800, width: 760 });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const widthBucketRef = useRef(760);

  const savedScrollRef = useRef<Map<string, { top: number; atBottom: boolean }>>(new Map());
  const atBottomRef = useRef(true);
  const lastOwnerRef = useRef<string | null>(null);
  const lastTopicFilterKeyRef = useRef<string>("");
  const lastScrollMetricsRef = useRef<ScrollMetrics | null>(null);
  const wasHiddenRef = useRef(false);
  const anchorRef = useRef<{ key: string; offsetTop: number } | null>(null);
  const pendingJumpRef = useRef<{
    key: string;
    nonce: number;
    alignRatio: number;
    passes: number;
  } | null>(null);
  const lastHandledJumpNonceRef = useRef<number | null>(null);
  const programmaticUntilRef = useRef(0);
  const programmaticTargetTopRef = useRef<number | null>(null);
  const prevOffsetsRef = useRef<Float64Array | null>(null);
  const scrollingToBottomRef = useRef(false);
  const scrollingToBottomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userScrolledUpRef = useRef(false);
  const userScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const widthAnchorRafRef = useRef<number | null>(null);
  const ownerBottomRafRef = useRef<number | null>(null);
  const coveragePassesRef = useRef<{ key: string; passes: number }>({ key: "", passes: 0 });
  const jumpBackstackRef = useRef<JumpBackEntry[]>([]);
  const dayPillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressDayPillUntilRef = useRef(0);

  const connMode = useStore(data, (s) => s.mode);
  const connHydrated = useStore(data, (s) => s.hydrated);
  const connError = useStore(data, (s) => s.connError);
  const ledger = useStore(data, (s) => s.ledger);
  const ledgerTags = useStore(data, (s) => s.ledgerTags);
  const lastSeenSeq = useStore(data, (s) => s.lastSeenSeq);
  const sinceYouLeftSeq = useStore(data, (s) =>
    s.statusBoard && "sinceYouLeftSeq" in s.statusBoard
      ? (s.statusBoard.sinceYouLeftSeq ?? null)
      : undefined,
  );
  const latestSeq = useStore(data, (s) => s.latestSeq);
  const hasMoreHistory = useStore(data, (s) => s.hasMoreHistory);
  const threadMeta = useStore(data, (s) => s.threadMeta);
  const topics = useStore(data, (s) => s.topics);
  const approvals = useStore(data, (s) => s.approvals);
  const branchId = useStore(data, (s) => s.branchId);
  const branchEvents = useStore(data, (s) => s.branchEvents);
  const branchTotalEvents = useStore(data, (s) => s.branchTotalEvents);
  const branchLoading = useStore(data, (s) => s.branchLoading);

  const topicFilter = useStore(ui, (s) => s.topicFilter);
  const topicFiltersKey = useStore(ui, (s) => effectiveTopicFilters(s).join("\0"));
  const topicFilters = useMemo(
    () => (topicFiltersKey ? topicFiltersKey.split("\0") : []),
    [topicFiltersKey],
  );
  const expandedSeams = useStore(ui, (s) => s.expandedSeams);
  const findOpen = useStore(ui, (s) => s.findOpen);
  const jump = useStore(ui, (s) => s.jump);
  const reactionsPrefs = useStore(ui, (s) => s.reactions);
  const reactionItems = useMemo(
    () => parseEmojiReactions(reactionsPrefs.emojiItems),
    [reactionsPrefs.emojiItems],
  );
  const assistantReactions = reactionsPrefs.showInAssistantBar ? reactionItems : undefined;

  const activeOwner = branchId ?? "main";
  const activeTurnMetaKey = useStore(turnsStore, (s) =>
    liveTurnAttributionKey(activeTurnsForOwner(s.turns, activeOwner)),
  );
  const liveToolCoverageKey = useStore(turnsStore, (s) => {
    if (branchId) return "";
    const turns = activeTurnsForOwner(s.turns, "main");
    const visible =
      topicFilters.length === 0
        ? turns
        : filterLiveTurnsForTopics(turns, { topicFilters, ledger, ledgerTags });
    const parts: string[] = [];
    for (const t of visible) {
      for (const tc of t.tools) {
        if (tc.threadId) parts.push(`t:${tc.threadId}`);
        // Only suppress by wikiPath when gitCommit is absent so distinct commits on the same path stay visible.
        if (tc.gitCommit) parts.push(`c:${tc.gitCommit}`);
        else if (tc.wikiPath) parts.push(`w:${tc.wikiPath}`);
      }
    }
    return parts.join("\0");
  });
  const activeTurnIds = useMemo(() => {
    void activeTurnMetaKey;
    const turns = activeTurnsForOwner(turnsStore.get().turns, activeOwner);
    if (branchId || topicFilters.length === 0) return turns.map((t) => t.turnId);
    return filterLiveTurnsForTopics(turns, {
      topicFilters,
      ledger,
      ledgerTags,
    }).map((t) => t.turnId);
  }, [activeTurnMetaKey, activeOwner, branchId, topicFilters, ledger, ledgerTags]);
  const visibleActiveTurnIdsRef = useRef<string[]>(activeTurnIds);
  visibleActiveTurnIdsRef.current = activeTurnIds;

  const rawItems = useMemo<TimelineItem[]>(() => {
    if (branchId) return buildThreadTimeline(branchEvents);
    const built = buildMainTimeline({
      ledger,
      threads: threadMeta,
      topics,
      topicFilter,
      topicFilters,
      ledgerTags,
      collapseSeams: true,
      expandedSeams,
      lastSeenSeq,
      sinceYouLeftSeq,
    });
    if (!liveToolCoverageKey) return built;
    const liveThreadIds = new Set<string>();
    const liveWikiPaths = new Set<string>();
    const liveWikiCommits = new Set<string>();
    for (const part of liveToolCoverageKey.split("\0")) {
      if (part.startsWith("t:")) liveThreadIds.add(part.slice(2));
      else if (part.startsWith("w:")) liveWikiPaths.add(part.slice(2));
      else if (part.startsWith("c:")) liveWikiCommits.add(part.slice(2));
    }
    return filterItemsCoveredByLiveTurns(
      built,
      liveThreadIds,
      liveWikiPaths,
      liveWikiCommits,
      threadMeta,
    );
  }, [
    branchId,
    branchEvents,
    ledger,
    threadMeta,
    topics,
    topicFilter,
    topicFilters,
    ledgerTags,
    expandedSeams,
    lastSeenSeq,
    sinceYouLeftSeq,
    liveToolCoverageKey,
  ]);

  const displayItems = useMemo<DisplayItem[]>(() => groupTimelineItems(rawItems), [rawItems]);
  const dayAnchors = useMemo(() => extractDayAnchors(rawItems), [rawItems]);
  const pendingApprovals = useMemo(() => approvalIndex(approvals), [approvals]);
  const latestBtwKey = useMemo(() => resolveLatestBtwKey(rawItems), [rawItems]);
  const { modelChangedKeys, timeGapKeys } = useMemo(
    () => resolveTranscriptMessageMeta(rawItems),
    [rawItems],
  );

  const { offsets, totalHeight } = useMemo(() => {
    void measureVer;
    const widthBucket = viewport.width;
    const n = displayItems.length;
    const arr = new Float64Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      arr[i] = acc;
      acc += estimateHeight(displayItems[i] as DisplayItem, widthBucket);
    }
    arr[n] = acc;
    return { offsets: arr, totalHeight: acc };
  }, [displayItems, measureVer, viewport.width]);

  const pendingJumpIdx = useMemo(() => {
    if (!pendingJumpTarget) return null;
    const idx = findDisplayIndex(displayItems, pendingJumpTarget.key);
    return idx >= 0 ? idx : null;
  }, [displayItems, pendingJumpTarget]);

  const { startIdx, endIdx, rawStartIdx, topPad, bottomPad } = useMemo(
    () =>
      computeVirtualWindow({
        count: displayItems.length,
        offsets,
        totalHeight,
        scrollTop: viewport.scrollTop,
        viewportHeight: viewport.height,
        atBottom: isAtBottom,
        overscan: DEFAULT_OVERSCAN,
        extraStart: windowExpand.start,
        extraEnd: windowExpand.end,
        requiredIndex: pendingJumpIdx,
      }),
    [
      displayItems.length,
      offsets,
      totalHeight,
      viewport.scrollTop,
      viewport.height,
      isAtBottom,
      windowExpand.start,
      windowExpand.end,
      pendingJumpIdx,
    ],
  );

  // Sticky current day label derived from rawStartIdx in O(k) without DOM queries
  const stickyDayLabel = useMemo(() => {
    if (dayAnchors.length === 0) return null;
    for (let i = Math.min(rawStartIdx, displayItems.length - 1); i >= 0; i--) {
      const it = displayItems[i];
      if (it?.type === "day") return it.label;
    }
    return dayAnchors[0]?.label ?? null;
  }, [dayAnchors, displayItems, rawStartIdx]);

  useEffect(() => {
    setOverlayOpen("day-picker", dayPickerOpen);
    return () => setOverlayOpen("day-picker", false);
  }, [dayPickerOpen]);

  const revealDayPill = useCallback(() => {
    setDayPillScrolling(true);
    if (dayPillTimerRef.current) clearTimeout(dayPillTimerRef.current);
    dayPillTimerRef.current = setTimeout(() => {
      dayPillTimerRef.current = null;
      setDayPillScrolling(false);
    }, 900);
  }, []);

  useEffect(() => {
    return () => {
      if (dayPillTimerRef.current) clearTimeout(dayPillTimerRef.current);
      if (scrollingToBottomTimerRef.current) clearTimeout(scrollingToBottomTimerRef.current);
      if (userScrollTimerRef.current) clearTimeout(userScrollTimerRef.current);
      if (widthAnchorRafRef.current !== null) cancelAnimationFrame(widthAnchorRafRef.current);
      if (ownerBottomRafRef.current !== null) cancelAnimationFrame(ownerBottomRafRef.current);
    };
  }, []);

  const cancelPendingScrollRafs = useCallback(() => {
    if (widthAnchorRafRef.current !== null) {
      cancelAnimationFrame(widthAnchorRafRef.current);
      widthAnchorRafRef.current = null;
    }
    if (ownerBottomRafRef.current !== null) {
      cancelAnimationFrame(ownerBottomRafRef.current);
      ownerBottomRafRef.current = null;
    }
  }, []);

  const clearProgrammaticScroll = useCallback(() => {
    programmaticUntilRef.current = 0;
    programmaticTargetTopRef.current = null;
  }, []);

  const setScrollTopProgrammatic = useCallback((el: HTMLDivElement, targetTop: number) => {
    const clamped = clampScrollTop(targetTop, el.scrollHeight, el.clientHeight);
    programmaticTargetTopRef.current = clamped;
    programmaticUntilRef.current = performance.now() + 90;
    suppressDayPillUntilRef.current = performance.now() + 180;
    if (Math.abs(el.scrollTop - clamped) >= 0.5) {
      el.scrollTop = clamped;
    }
    lastScrollMetricsRef.current = readScrollMetrics(el);
    return el.scrollTop;
  }, []);

  const markScrollingToBottom = useCallback(() => {
    scrollingToBottomRef.current = true;
    userScrolledUpRef.current = false;
    if (scrollingToBottomTimerRef.current) clearTimeout(scrollingToBottomTimerRef.current);
    scrollingToBottomTimerRef.current = setTimeout(() => {
      scrollingToBottomTimerRef.current = null;
      scrollingToBottomRef.current = false;
    }, 900);
  }, []);

  const markUserScrollUpIntent = useCallback(() => {
    clearProgrammaticScroll();
    scrollingToBottomRef.current = false;
    if (scrollingToBottomTimerRef.current) {
      clearTimeout(scrollingToBottomTimerRef.current);
      scrollingToBottomTimerRef.current = null;
    }
    userScrolledUpRef.current = true;
    if (userScrollTimerRef.current) clearTimeout(userScrollTimerRef.current);
    userScrollTimerRef.current = setTimeout(() => {
      userScrollTimerRef.current = null;
      userScrolledUpRef.current = false;
    }, 350);
  }, [clearProgrammaticScroll]);

  // Exit Topic Zoom / watch filter on Escape when find bar & palette are closed
  useEffect(() => {
    if (topicFilters.length === 0 || findOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (ui.get().palette || ui.get().findOpen || isDocumentFindOpen()) return;
      if (visibleActiveTurnIdsRef.current.length > 0) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      setTopicFilter(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [topicFilters.length, findOpen]);

  const pushBackOrigin = useCallback((label: string) => {
    const el = scrollRef.current;
    if (!el) return;
    const next = pushBackstack(jumpBackstackRef.current, {
      scrollTop: el.scrollTop,
      label,
      at: Date.now(),
    });
    jumpBackstackRef.current = next;
  }, []);

  const handleJumpLatest = useCallback(() => {
    const el = scrollRef.current;
    cancelPendingScrollRafs();
    jumpBackstackRef.current = [];
    pendingJumpRef.current = null;
    setPendingJumpTarget(null);
    clearJump();
    anchorRef.current = null;
    setWindowExpand((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
    atBottomRef.current = true;
    setIsAtBottom(true);
    savedScrollRef.current.set(activeOwner, {
      top: el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0,
      atBottom: true,
    });
    markScrollingToBottom();
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
    if (!branchId && latestSeq > lastSeenSeq) {
      markSeen(latestSeq);
    }
  }, [
    activeOwner,
    branchId,
    latestSeq,
    lastSeenSeq,
    cancelPendingScrollRafs,
    markScrollingToBottom,
  ]);

  const [quoteFloat, clearQuoteFloat] = useSelectionQuote(scrollRef, wrapRef, Boolean(branchId));

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onClick = (e: MouseEvent) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".md-code-copy");
      if (!btn) return;
      const raw = decodeURIComponent(btn.dataset.copy ?? "");
      void navigator.clipboard?.writeText(raw);
      btn.textContent = "Copied";
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = "Copy";
      }, 1200);
    };
    el.addEventListener("click", onClick);
    return () => el.removeEventListener("click", onClick);
  }, []);

  const mountedRowsRef = useRef<Set<HTMLDivElement>>(new Set());
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const measureRafRef = useRef<number | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let rafId: number | null = null;

    const evaluateStickyBottom = () => {
      const next = readScrollMetrics(el);
      // Never mutate sticky state, width bucket, or saved scroll while hidden (0x0).
      if (next.clientWidth <= 0 || next.clientHeight <= 0) {
        wasHiddenRef.current = true;
        return null;
      }

      const prev = lastScrollMetricsRef.current;
      const now = performance.now();
      const programmatic = now < programmaticUntilRef.current;
      const decision = decideStickyBottom({
        prev,
        next,
        wasAtBottom: atBottomRef.current,
        programmatic,
        programmaticTargetTop: programmaticTargetTopRef.current,
        scrollingToBottom: scrollingToBottomRef.current,
        userScrolledUp: userScrolledUpRef.current,
      });

      if (decision.cancelProgrammatic || !decision.atBottom) {
        clearProgrammaticScroll();
        scrollingToBottomRef.current = false;
        if (scrollingToBottomTimerRef.current) {
          clearTimeout(scrollingToBottomTimerRef.current);
          scrollingToBottomTimerRef.current = null;
        }
      }

      if (decision.shouldSnapBottom) {
        setScrollTopProgrammatic(el, el.scrollHeight);
      } else {
        lastScrollMetricsRef.current = readScrollMetrics(el);
      }

      if (decision.atBottom && el.scrollHeight - (el.scrollTop + el.clientHeight) < 8) {
        scrollingToBottomRef.current = false;
        if (scrollingToBottomTimerRef.current) {
          clearTimeout(scrollingToBottomTimerRef.current);
          scrollingToBottomTimerRef.current = null;
        }
      }

      atBottomRef.current = decision.atBottom;
      setIsAtBottom((prevAt) => (prevAt === decision.atBottom ? prevAt : decision.atBottom));
      savedScrollRef.current.set(activeOwner, {
        top: el.scrollTop,
        atBottom: decision.atBottom,
      });
      if (decision.atBottom) {
        anchorRef.current = null;
      }
      return readScrollMetrics(el);
    };

    const syncViewport = () => {
      rafId = null;
      if (el.clientWidth <= 0 || el.clientHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }

      // Restore scroll state cleanly when returning from display: none (Chat | Ledger toggle).
      if (wasHiddenRef.current) {
        wasHiddenRef.current = false;
        cancelPendingScrollRafs();
        const saved = savedScrollRef.current.get(activeOwner);
        const restoredWidth = quantizeWidth(el.clientWidth);
        widthBucketRef.current = restoredWidth;
        const restoreAtBottom = !saved || saved.atBottom || atBottomRef.current;
        if (restoreAtBottom) {
          atBottomRef.current = true;
          setIsAtBottom(true);
          const actualTop = setScrollTopProgrammatic(el, el.scrollHeight);
          setViewport({ scrollTop: actualTop, height: el.clientHeight, width: restoredWidth });
        } else {
          atBottomRef.current = false;
          setIsAtBottom(false);
          const actualTop = setScrollTopProgrammatic(el, saved.top);
          setViewport({ scrollTop: actualTop, height: el.clientHeight, width: restoredWidth });
        }
        return;
      }

      const metrics = evaluateStickyBottom();
      if (!metrics) return;
      const cw = quantizeWidth(metrics.clientWidth);
      const widthChanged = cw !== widthBucketRef.current;

      if (widthChanged) {
        cancelPendingScrollRafs();
        const wasAtBottom = atBottomRef.current;
        const capturedAnchor = wasAtBottom ? null : captureTopAnchor(el, mountedRowsRef.current);
        widthBucketRef.current = cw;
        let dirty = false;
        for (const rowEl of mountedRowsRef.current) {
          const key = rowEl.dataset.vkey;
          if (!key) continue;
          const h = rowEl.getBoundingClientRect().height;
          if (h > 0 && recordHeight(cw, key, h)) dirty = true;
        }
        if (wasAtBottom && !userScrolledUpRef.current) {
          setScrollTopProgrammatic(el, el.scrollHeight);
          atBottomRef.current = true;
          setIsAtBottom(true);
        }
        if (dirty) setMeasureVer((v) => v + 1);
        widthAnchorRafRef.current = requestAnimationFrame(() => {
          widthAnchorRafRef.current = null;
          const current = scrollRef.current;
          if (!current || current.clientWidth <= 0 || current.clientHeight <= 0) return;
          if (wasAtBottom && !userScrolledUpRef.current) {
            atBottomRef.current = true;
            setIsAtBottom(true);
            const actualTop = setScrollTopProgrammatic(current, current.scrollHeight);
            setViewport((prev) =>
              Math.abs(prev.scrollTop - actualTop) < 2 && prev.width === cw
                ? prev
                : { scrollTop: actualTop, height: current.clientHeight, width: cw },
            );
            return;
          }
          if (capturedAnchor && !pendingJumpRef.current) {
            const target = findMountedRow(mountedRowsRef.current, capturedAnchor.key);
            if (target) {
              const newTop =
                target.getBoundingClientRect().top - current.getBoundingClientRect().top;
              const delta = computeTopAnchorDelta(capturedAnchor.offsetTop, newTop);
              if (delta !== 0) {
                const actualTop = setScrollTopProgrammatic(current, current.scrollTop + delta);
                setViewport((prev) => ({
                  scrollTop: actualTop,
                  height: current.clientHeight,
                  width: prev.width,
                }));
              }
            }
          }
        });
      } else if (!atBottomRef.current && !pendingJumpRef.current) {
        anchorRef.current = captureTopAnchor(el, mountedRowsRef.current);
      }

      const actualTop = metrics.scrollTop;
      const actualHeight = metrics.clientHeight;
      setViewport((prev) =>
        !widthChanged &&
        Math.abs(prev.scrollTop - actualTop) < 4 &&
        Math.abs(prev.height - actualHeight) < 4
          ? prev
          : { scrollTop: actualTop, height: actualHeight, width: cw },
      );
    };

    const onScroll = () => {
      if (el.clientWidth <= 0 || el.clientHeight <= 0) {
        wasHiddenRef.current = true;
        return;
      }
      evaluateStickyBottom();
      if (performance.now() >= suppressDayPillUntilRef.current) {
        revealDayPill();
      }
      const isLargeJump =
        Math.abs(el.scrollTop - viewportRef.current.scrollTop) >= el.clientHeight * 0.5;
      if (!atBottomRef.current && !pendingJumpRef.current) {
        // Refresh or clear the reading anchor BEFORE any synchronous viewport
        // flush so useLayoutEffect never snaps a fast scroll back to a stale anchor.
        anchorRef.current = isLargeJump ? null : captureTopAnchor(el, mountedRowsRef.current);
      }
      // On large jumps (e.g. scrollbar thumb drag), flush the virtual window
      // synchronously so Chromium never paints a single blank frame.
      if (isLargeJump) {
        const cw = quantizeWidth(el.clientWidth);
        flushSync(() => {
          setViewport({ scrollTop: el.scrollTop, height: el.clientHeight, width: cw });
        });
      }
      if (rafId === null) rafId = requestAnimationFrame(syncViewport);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        cancelPendingScrollRafs();
        markUserScrollUpIntent();
      } else if (e.deltaY > 0) {
        userScrolledUpRef.current = false;
      }
    };

    const onPointerOrTouch = () => {
      cancelPendingScrollRafs();
      clearProgrammaticScroll();
      scrollingToBottomRef.current = false;
      if (scrollingToBottomTimerRef.current) {
        clearTimeout(scrollingToBottomTimerRef.current);
        scrollingToBottomTimerRef.current = null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "ArrowUp" ||
        e.key === "PageUp" ||
        e.key === "Home" ||
        (e.key === " " && e.shiftKey)
      ) {
        cancelPendingScrollRafs();
        markUserScrollUpIntent();
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onPointerOrTouch, { passive: true });
    el.addEventListener("pointerdown", onPointerOrTouch, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    const ro = new ResizeObserver(() => {
      if (rafId === null) rafId = requestAnimationFrame(syncViewport);
    });
    ro.observe(el);
    syncViewport();
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onPointerOrTouch);
      el.removeEventListener("pointerdown", onPointerOrTouch);
      el.removeEventListener("keydown", onKeyDown);
      ro.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [
    activeOwner,
    revealDayPill,
    cancelPendingScrollRafs,
    clearProgrammaticScroll,
    markUserScrollUpIntent,
    setScrollTopProgrammatic,
  ]);

  useEffect(() => {
    const ro = new ResizeObserver((entries) => {
      const scrollEl = scrollRef.current;
      if (!scrollEl || scrollEl.clientWidth <= 0 || scrollEl.clientHeight <= 0) return;
      const wb = widthBucketRef.current;
      let dirty = false;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.vkey;
        if (!key) continue;
        const h = entry.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
        if (h > 0 && recordHeight(wb, key, h)) dirty = true;
      }
      if (dirty && measureRafRef.current === null) {
        measureRafRef.current = requestAnimationFrame(() => {
          measureRafRef.current = null;
          setMeasureVer((v) => v + 1);
          const cur = scrollRef.current;
          if (cur && atBottomRef.current && !userScrolledUpRef.current && !pendingJumpRef.current) {
            setScrollTopProgrammatic(cur, cur.scrollHeight);
          }
        });
      }
    });
    rowObserverRef.current = ro;
    for (const el of mountedRowsRef.current) {
      ro.observe(el);
    }
    return () => {
      ro.disconnect();
      rowObserverRef.current = null;
      if (measureRafRef.current !== null) cancelAnimationFrame(measureRafRef.current);
    };
  }, [setScrollTopProgrammatic]);

  const attachRowRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    mountedRowsRef.current.add(el);
    rowObserverRef.current?.observe(el);
    return () => {
      mountedRowsRef.current.delete(el);
      rowObserverRef.current?.unobserve(el);
    };
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || displayItems.length === 0) return;
    if (el.clientWidth <= 0 || el.clientHeight <= 0) {
      wasHiddenRef.current = true;
      return;
    }

    const ownerChanged = lastOwnerRef.current !== activeOwner;
    const topicChanged = lastTopicFilterKeyRef.current !== topicFiltersKey;
    if (topicChanged) {
      lastTopicFilterKeyRef.current = topicFiltersKey;
      setWindowExpand((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
      coveragePassesRef.current = { key: "", passes: 0 };
      anchorRef.current = null;
    }

    const prevOffsets = prevOffsetsRef.current;
    prevOffsetsRef.current = offsets;

    if (ownerChanged) {
      lastOwnerRef.current = activeOwner;
      cancelPendingScrollRafs();
      pendingJumpRef.current = null;
      setPendingJumpTarget(null);
      coveragePassesRef.current = { key: "", passes: 0 };
      setWindowExpand((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
      const saved = savedScrollRef.current.get(activeOwner);
      const cw = quantizeWidth(el.clientWidth);
      widthBucketRef.current = cw;
      if (saved && !saved.atBottom) {
        atBottomRef.current = false;
        setIsAtBottom(false);
        const actualTop = setScrollTopProgrammatic(el, saved.top);
        setViewport({ scrollTop: actualTop, height: el.clientHeight, width: cw });
      } else {
        atBottomRef.current = true;
        setIsAtBottom(true);
        const actualTop = setScrollTopProgrammatic(el, el.scrollHeight);
        setViewport({ scrollTop: actualTop, height: el.clientHeight, width: cw });
        ownerBottomRafRef.current = requestAnimationFrame(() => {
          ownerBottomRafRef.current = null;
          const cur = scrollRef.current;
          if (cur && atBottomRef.current && cur.clientWidth > 0 && cur.clientHeight > 0) {
            const settledTop = setScrollTopProgrammatic(cur, cur.scrollHeight);
            setViewport((prev) =>
              Math.abs(prev.scrollTop - settledTop) < 4
                ? prev
                : { scrollTop: settledTop, height: cur.clientHeight, width: prev.width },
            );
          }
        });
      }
      return;
    }

    // One-shot jump alignment: measure actual heights of mounted rows and place
    // the exact target row at alignRatio using getBoundingClientRect().
    const pending = pendingJumpRef.current;
    if (pending) {
      const wb = widthBucketRef.current;
      let dirty = false;
      for (const rowEl of mountedRowsRef.current) {
        const key = rowEl.dataset.vkey;
        if (!key) continue;
        const h = rowEl.getBoundingClientRect().height;
        if (h > 0 && recordHeight(wb, key, h)) dirty = true;
      }
      const targetRow = findMountedRow(mountedRowsRef.current, pending.key);
      if (targetRow) {
        const elRect = el.getBoundingClientRect();
        const rowRect = targetRow.getBoundingClientRect();
        const rowTopInContent = rowRect.top - elRect.top + el.scrollTop;
        const desiredTop = rowTopInContent - el.clientHeight * pending.alignRatio;
        const actualTop = setScrollTopProgrammatic(el, desiredTop);
        setViewport((prev) =>
          Math.abs(prev.scrollTop - actualTop) < 2 && prev.height === el.clientHeight
            ? prev
            : { scrollTop: actualTop, height: el.clientHeight, width: prev.width },
        );
        anchorRef.current = captureTopAnchor(el, mountedRowsRef.current);
      }
      pending.passes += 1;
      if (dirty && pending.passes < 4) {
        setMeasureVer((v) => v + 1);
        return;
      }
      if (targetRow || pending.passes >= 4) {
        pendingJumpRef.current = null;
        setPendingJumpTarget(null);
      }
      return;
    }

    if (atBottomRef.current) {
      const actualTop = setScrollTopProgrammatic(el, el.scrollHeight);
      if (windowExpand.start !== 0 || windowExpand.end !== 0) {
        setWindowExpand({ start: 0, end: 0 });
      }
      coveragePassesRef.current = { key: "", passes: 0 };
      anchorRef.current = null;
      setViewport((prev) =>
        Math.abs(prev.scrollTop - actualTop) < 4 && prev.height === el.clientHeight
          ? prev
          : { scrollTop: actualTop, height: el.clientHeight, width: prev.width },
      );
      return;
    }

    // Reading mid-history: preserve the visible anchor row ONLY when offsets/heights
    // changed (never on pure user scroll updates, which would snap fast scrolls back).
    const offsetsChanged = prevOffsets !== null && prevOffsets !== offsets;
    if (offsetsChanged && anchorRef.current) {
      const target = findMountedRow(mountedRowsRef.current, anchorRef.current.key);
      if (target) {
        const newTop = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
        const delta = computeTopAnchorDelta(anchorRef.current.offsetTop, newTop);
        if (delta !== 0) {
          const actualTop = setScrollTopProgrammatic(el, el.scrollTop + delta);
          anchorRef.current = {
            key: anchorRef.current.key,
            offsetTop: target.getBoundingClientRect().top - el.getBoundingClientRect().top,
          };
          setViewport((prev) =>
            Math.abs(prev.scrollTop - actualTop) < 4
              ? prev
              : { scrollTop: actualTop, height: el.clientHeight, width: prev.width },
          );
        }
      }
    }

    // Closed-loop blank-viewport guard: verify mounted rows actually cover [viewTop, viewBot].
    if (mountedRowsRef.current.size > 0) {
      const elRect = el.getBoundingClientRect();
      let renderedTop = Number.POSITIVE_INFINITY;
      let renderedBot = Number.NEGATIVE_INFINITY;
      for (const rowEl of mountedRowsRef.current) {
        const r = rowEl.getBoundingClientRect();
        const topInContent = r.top - elRect.top + el.scrollTop;
        const botInContent = r.bottom - elRect.top + el.scrollTop;
        if (topInContent < renderedTop) renderedTop = topInContent;
        if (botInContent > renderedBot) renderedBot = botInContent;
      }
      const viewTop = el.scrollTop;
      const viewBot = el.scrollTop + el.clientHeight;
      const adj = computeCoverageAdjustment({
        startIdx,
        endIdx,
        count: displayItems.length,
        viewTop,
        viewBot,
        renderedTop,
        renderedBot,
      });
      const passKey = `${Math.round(viewTop / 32)}:${displayItems.length}`;
      if (adj.hasGap) {
        if (coveragePassesRef.current.key !== passKey) {
          coveragePassesRef.current = { key: passKey, passes: 0 };
        }
        if (coveragePassesRef.current.passes < 6) {
          coveragePassesRef.current.passes += 1;
          const wb = widthBucketRef.current;
          let dirty = false;
          for (const rowEl of mountedRowsRef.current) {
            const key = rowEl.dataset.vkey;
            if (!key) continue;
            const h = rowEl.getBoundingClientRect().height;
            if (h > 0 && recordHeight(wb, key, h)) dirty = true;
          }
          if (dirty) setMeasureVer((v) => v + 1);
          if (adj.expandStart > 0 || adj.expandEnd > 0) {
            setWindowExpand((prev) => ({
              start: Math.min(displayItems.length, prev.start + adj.expandStart),
              end: Math.min(displayItems.length, prev.end + adj.expandEnd),
            }));
          }
          if (adj.blank) {
            const clamped = clampScrollTop(viewTop, el.scrollHeight, el.clientHeight);
            setViewport((prev) => ({
              scrollTop: clamped,
              height: el.clientHeight,
              width: prev.width,
            }));
          }
          return;
        }
      } else {
        coveragePassesRef.current = { key: passKey, passes: 0 };
      }
    }

    anchorRef.current = captureTopAnchor(el, mountedRowsRef.current);
  }, [
    activeOwner,
    topicFiltersKey,
    displayItems.length,
    offsets,
    startIdx,
    endIdx,
    windowExpand.start,
    windowExpand.end,
    cancelPendingScrollRafs,
    setScrollTopProgrammatic,
  ]);

  const handleStreamGrow = useCallback(() => {
    const el = scrollRef.current;
    if (
      el &&
      atBottomRef.current &&
      !userScrolledUpRef.current &&
      el.clientWidth > 0 &&
      el.clientHeight > 0
    ) {
      setScrollTopProgrammatic(el, el.scrollHeight);
    }
  }, [setScrollTopProgrammatic]);

  const jumpToItemKey = useCallback(
    (key: string, originLabel?: string) => {
      const container = scrollRef.current;
      if (!container) return;
      const idx = findDisplayIndex(displayItems, key);
      if (idx < 0) return;
      // Resolve grouped tool child keys to the mounted group row key so alignment
      // and pulse highlight target the actual rendered `[data-vkey]` element.
      const targetKey = displayItems[idx]?.key ?? key;
      cancelPendingScrollRafs();
      scrollingToBottomRef.current = false;
      if (scrollingToBottomTimerRef.current) {
        clearTimeout(scrollingToBottomTimerRef.current);
        scrollingToBottomTimerRef.current = null;
      }
      if (originLabel) pushBackOrigin(originLabel);
      atBottomRef.current = false;
      setIsAtBottom(false);
      anchorRef.current = null;
      coveragePassesRef.current = { key: "", passes: 0 };
      setWindowExpand((prev) => (prev.start === 0 && prev.end === 0 ? prev : { start: 0, end: 0 }));
      const alignRatio = 0.3;
      const nonce = (pendingJumpRef.current?.nonce ?? 0) + 1;
      pendingJumpRef.current = { key: targetKey, nonce, alignRatio, passes: 0 };
      setPendingJumpTarget({ key: targetKey, nonce, alignRatio });
      // Land near the target in the upper third; useLayoutEffect refines exact pixels once mounted.
      const approxTarget = Math.max(
        0,
        (offsets[idx] ?? 0) - (container.clientHeight || 600) * alignRatio,
      );
      const clampedApprox = clampScrollTop(
        approxTarget,
        Math.max(container.scrollHeight, totalHeight),
        container.clientHeight || 800,
      );
      setScrollTopProgrammatic(container, clampedApprox);
      setViewport((prev) => ({
        scrollTop: clampedApprox,
        height: container.clientHeight || 800,
        width: prev.width,
      }));
      setPulseKey(targetKey);
    },
    [
      displayItems,
      offsets,
      totalHeight,
      pushBackOrigin,
      cancelPendingScrollRafs,
      setScrollTopProgrammatic,
    ],
  );

  useEffect(() => {
    if (!pulseKey) return;
    const timer = setTimeout(() => setPulseKey(null), 2200);
    return () => clearTimeout(timer);
  }, [pulseKey]);

  // One-shot jump consumer: handles each jump nonce at most once and clears `ui.jump`
  // so subsequent ledger appends, worker landings, quiet updates, or height updates
  // never yank the user back up to an old jump target.
  useEffect(() => {
    if (!shouldHandleJump(lastHandledJumpNonceRef.current, jump)) return;
    if (!jump || displayItems.length === 0) return;
    if (branchId && branchLoading) return;
    lastHandledJumpNonceRef.current = jump.nonce;
    clearJump(jump.nonce);
    jumpToItemKey(jump.key, jump.originLabel || "Previous spot");
  }, [jump, displayItems.length, branchId, branchLoading, jumpToItemKey]);

  const handleJumpQuote = useCallback((seq: number) => {
    jumpTo(`e-${seq}`, "Quote");
  }, []);

  const handleFindStep = useCallback(
    (key: string) => {
      jumpToItemKey(key, jumpBackstackRef.current.length === 0 ? "Find" : undefined);
    },
    [jumpToItemKey],
  );

  // Auto-clear unread once the user reaches the bottom or scrolls past the
  // unread boundary, so read messages stop surfacing in Missed.
  // Keep server-latched `sinceYouLeftSeq` dividers visible until explicit Mark caught up.
  useEffect(() => {
    if (branchId || latestSeq <= lastSeenSeq) return;
    const unreadIdx = displayItems.findIndex((it) => it.type === "unread");
    if (unreadIdx < 0) return;
    const unreadItem = displayItems[unreadIdx];
    if (unreadItem?.type === "unread" && unreadItem.fromServerWatermark) return;
    const unreadOffset = offsets[unreadIdx] ?? 0;
    if (atBottomRef.current || viewport.scrollTop > unreadOffset) {
      markSeen(latestSeq);
    }
  }, [branchId, displayItems, offsets, viewport.scrollTop, latestSeq, lastSeenSeq]);

  const visibleItems = endIdx >= startIdx ? displayItems.slice(startIdx, endIdx + 1) : [];
  const dayPillVisible = dayPillScrolling || dayPillHovered || dayPickerOpen;
  const showEmptyWelcome =
    connMode === "live" &&
    connHydrated &&
    !connError &&
    !branchId &&
    ledger.length === 0 &&
    displayItems.length === 0 &&
    activeTurnIds.length === 0 &&
    topicFilters.length === 0;

  return (
    <>
      {branchId && <BranchStrip branchId={branchId} />}
      {!branchId && topicFilters.length > 0 && (
        <TopicZoomStrip
          filterIds={topicFilters}
          topics={topics}
          itemCount={rawItems.filter((i) => i.type !== "day" && i.type !== "chapter").length}
        />
      )}
      <div ref={wrapRef} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* Scroll-triggered Floating Day Pill + Click-to-Date Picker */}
          {stickyDayLabel && !findOpen && (
            <div
              data-day-pill=""
              data-visible={dayPillVisible ? "1" : "0"}
              aria-hidden={!dayPillVisible}
              className={cn(
                "pointer-events-none absolute inset-x-0 top-0 z-20 flex justify-center pt-2.5 pb-5 transition-all duration-200 ease-out",
                dayPillVisible ? "translate-y-0 opacity-100" : "-translate-y-1 opacity-0",
              )}
            >
              <div
                aria-hidden="true"
                className="pf-day-pill-scrim pointer-events-none absolute inset-0"
              />
              <Popover open={dayPickerOpen} onOpenChange={setDayPickerOpen}>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    tabIndex={dayPillVisible ? 0 : -1}
                    onMouseEnter={() => setDayPillHovered(true)}
                    onMouseLeave={() => setDayPillHovered(false)}
                    className={cn(
                      "pf-day-pill-btn relative z-10 inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-popover px-2.5 text-[11px] font-medium text-muted-foreground shadow-sm transition-colors hover:bg-state-hover hover:text-foreground",
                      dayPillVisible ? "pointer-events-auto" : "pointer-events-none",
                    )}
                    title="Jump to date in timeline"
                  >
                    <Calendar className="size-3 text-subtle-foreground" strokeWidth={1.7} />
                    <span>{stickyDayLabel}</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent side="bottom" align="center" className="w-56 p-1">
                  <div className="px-2 py-1 text-[11px] font-medium text-subtle-foreground">
                    Jump to day
                  </div>
                  <div className="max-h-56 overflow-y-auto">
                    {dayAnchors.map((day) => (
                      <button
                        key={day.key}
                        type="button"
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-state-hover",
                          day.label === stickyDayLabel
                            ? "bg-state-active font-medium text-foreground"
                            : "text-foreground",
                        )}
                        onClick={() => {
                          setDayPickerOpen(false);
                          jumpToItemKey(day.key, stickyDayLabel || "Timeline");
                        }}
                      >
                        <span className="truncate">{day.label}</span>
                        <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
                          {day.count}
                        </span>
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            </div>
          )}

          {/* Inline Cmd+F Find-in-Chat Bar */}
          {findOpen && (
            <InlineFindBar
              items={rawItems}
              onStepMatch={handleFindStep}
              onClose={() => setFindOpen(false)}
            />
          )}

          {quoteFloat && (
            <SelectionQuoteToolbar quoteFloat={quoteFloat} onClear={clearQuoteFloat} />
          )}

          <div
            className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 pb-10 pt-10"
            ref={scrollRef}
            // Native scroll anchoring must never fight the JS topPad/bottomPad
            // recalculations when cards or tool sections expand.
            style={{ overflowAnchor: "none" }}
          >
            <div
              className={cn(
                "mx-auto flex w-full max-w-3xl flex-col",
                showEmptyWelcome ? "min-h-full pb-8" : "pb-20",
              )}
            >
              {!branchId && hasMoreHistory && (
                <div className="mb-3 flex justify-center">
                  <Button variant="outline" size="sm" onClick={() => void loadOlderHistory()}>
                    Load earlier ledger history
                  </Button>
                </div>
              )}

              {branchLoading && displayItems.length === 0 && (
                <div className="px-2 py-4 text-xs text-subtle-foreground">
                  Loading branch events…
                </div>
              )}

              {showEmptyWelcome && <EmptyLedgerWelcome />}

              {topPad > 0 && <div style={{ height: topPad }} aria-hidden="true" />}

              {visibleItems.map((item) => (
                <div
                  key={item.key}
                  data-vkey={item.key}
                  ref={attachRowRef}
                  className={cn(
                    "v-row",
                    // Subtle tint on the jumped-to row (zero colored left border).
                    pulseKey === item.key && "rounded-md bg-timeline-accent/8",
                  )}
                >
                  <TranscriptRow
                    item={item}
                    isPulsing={pulseKey === item.key}
                    topicFilter={topicFilter}
                    topics={topics}
                    inMain={!branchId}
                    latestSeq={latestSeq}
                    showBtw={item.key === latestBtwKey}
                    modelMeta={
                      item.type === "assistant" && item.model && modelChangedKeys.has(item.key)
                        ? modelLabel(item.model, item.provider)
                        : undefined
                    }
                    showTimeGap={timeGapKeys.has(item.key)}
                    assistantReactions={assistantReactions}
                    onJumpQuote={handleJumpQuote}
                    approval={
                      item.type === "approval" ? pendingApprovals.get(item.approvalId) : undefined
                    }
                  />
                </div>
              ))}

              {bottomPad > 0 && <div style={{ height: bottomPad }} aria-hidden="true" />}

              {branchId && branchTotalEvents > branchEvents.length && (
                <div className="mt-3 flex justify-center">
                  <Button variant="outline" size="sm" onClick={() => void loadMoreBranchEvents()}>
                    Load more branch events ({branchEvents.length} / {branchTotalEvents})
                  </Button>
                </div>
              )}

              {activeTurnIds.map((turnId) => (
                <LiveTurnRow
                  key={`${activeOwner}:${turnId}`}
                  ownerId={activeOwner}
                  turnId={turnId}
                  onStreamGrow={handleStreamGrow}
                  onJumpQuote={handleJumpQuote}
                />
              ))}
            </div>
          </div>

          {/* Floating Jump-to-latest button — centered with bottom clearance so it never overlaps card badges */}
          {!isAtBottom && (
            <button
              type="button"
              className="absolute bottom-3 left-1/2 z-20 inline-flex h-7 -translate-x-1/2 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-popover/95 px-3 text-xs font-medium text-foreground shadow-lg backdrop-blur-sm transition-colors hover:bg-state-hover"
              onClick={handleJumpLatest}
              title="Jump to latest"
              aria-label="Jump to latest"
            >
              <ArrowDown className="size-3" />
              <span>Jump to latest</span>
            </button>
          )}
        </div>
      </div>
    </>
  );
}
