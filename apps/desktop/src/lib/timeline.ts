// Turns ledger entries and thread events into the items the chat renders.
// Pure functions, unit tested.

import { hasInlineSerializedQuotes } from "./composer-pills";
import {
  humanWikiLabel,
  isMonologueOrigin,
  isMonologueTitleFallback,
  isMonologueWikiCommit,
} from "./core";
import { clockTime, dayLabel, plainTruncate } from "./format";
import { isStrictlySilentAssistantMessage, stripSilentDirectives } from "./next-directive";
import { normalizeTopicFilters } from "./topics";

export { isStrictlySilentAssistantMessage };

import type {
  ApprovalRecord,
  LedgerEntry,
  LedgerTag,
  MonologueNoticeMeta,
  ThreadEvent,
  ThreadRecord,
  Topic,
} from "./types";

interface Base {
  key: string;
  seq?: number;
  at: string;
  /** Precomputed local clock string (e.g. "2:14 PM") so row renders never invoke Intl. */
  timeLabel?: string;
}

/** Compact tool call attached to a ledger message entry (mirrors core CompactToolCall). */
export interface LedgerToolCall {
  name: string;
  label?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  /** Spawned child thread ID when this tool call invoked `thread_fork`. */
  threadId?: string;
  /** Committed or proposed wiki node path when this tool call invoked `wiki_propose`. */
  wikiPath?: string;
  /** Git commit SHA when this tool call invoked `wiki_propose` and committed. */
  gitCommit?: string;
  /** Proposal ID when this tool call created a pending wiki proposal. */
  proposalId?: string;
  /** Role of the forked thread when merged from a ledger `thread_fork`. */
  role?: string;
  /** Merged outcome when a `thread_land` or `thread_discard` follows in the same turn span. */
  outcome?: "landed" | "discarded";
  outcomeSummary?: string;
}

/** Extra message fields the daemon hydrates but the desktop LedgerEntry type omits. */
interface MessageTraceFields {
  toolCalls?: readonly LedgerToolCall[];
  traceRef?: string;
}

export interface MessageContextMeta {
  entryId?: string;
  replyToEntryId?: string;
  replyToSeq?: number;
  quotedText?: string;
  replyPreview?: string;
  /** True when an assistant reply is concurrent or interleaved out of order. */
  concurrentReply?: boolean;
  topicId?: string;
  topicTitle?: string;
  showTopicPill?: boolean;
  tag?: LedgerTag;
}

export interface MonologueActivityEntry {
  key: string;
  kind: "wake" | "job" | "wiki";
  title: string;
  status?: string;
  threadId?: string;
  wikiPaths?: readonly string[];
  at: string;
  timeLabel?: string;
  active?: boolean;
}

export type ActivityGroupEntry =
  | ItemOf<"worker">
  | ItemOf<"land">
  | ItemOf<"discard">
  | ItemOf<"wiki">
  | (Base & {
      type: "monologue";
      entries: readonly MonologueActivityEntry[];
      active: boolean;
      runCount: number;
      timeRangeLabel: string;
    });

export type ActivityDotTone = "running" | "ready" | "failed" | "neutral";

export interface ActivityGroupSummary {
  readonly summaryText: string;
  readonly dotTone: ActivityDotTone;
  readonly totalCount: number;
  readonly runningCount: number;
  readonly readyCount: number;
  readonly failedCount: number;
  readonly landedCount: number;
  readonly discardedCount: number;
  readonly wikiCount: number;
  readonly monologueRunCount: number;
  readonly monologueJobCount: number;
  readonly monologueWikiCount: number;
  readonly monologueActive: boolean;
  readonly monologueRunningJobs: number;
  readonly hasMonologue: boolean;
  readonly timeRangeLabel: string;
}

export const ACTIVITY_LIVE_GRACE_MS = 8_000;

export function formatTimeRange(startLabel: string, endLabel: string): string {
  if (startLabel && endLabel && startLabel !== endLabel) return `${startLabel}–${endLabel}`;
  return endLabel || startLabel;
}

function isLiveThreadStatus(status: string | undefined): boolean {
  return (
    status === "active" ||
    status === "waiting_children" ||
    status === "waiting_approval" ||
    status === "waiting_human"
  );
}

/** Computes concise single-line summary copy and dot tone for an Activity Drawer. */
export function summarizeActivityGroup(
  entries: readonly ActivityGroupEntry[],
  threads?: Readonly<Record<string, { status?: string; sealedAt?: string }>>,
  timeRangeFallback = "",
): ActivityGroupSummary {
  let runningCount = 0;
  let readyCount = 0;
  let failedCount = 0;
  let landedCount = 0;
  let discardedCount = 0;
  let wikiCount = 0;
  let monologueRunCount = 0;
  let monologueJobCount = 0;
  let monologueWikiCount = 0;
  let monologueActive = false;
  let monologueRunningJobs = 0;
  let hasMonologue = false;
  let firstTime = "";
  let lastTime = "";

  for (const entry of entries) {
    const startT =
      entry.type === "monologue"
        ? entry.entries[0]?.timeLabel || entry.timeLabel || ""
        : entry.timeLabel || "";
    const endT =
      entry.type === "worker" && entry.outcomeTimeLabel
        ? entry.outcomeTimeLabel
        : entry.type === "monologue"
          ? entry.entries[entry.entries.length - 1]?.timeLabel || entry.timeLabel || ""
          : startT;
    if (!firstTime && startT) firstTime = startT;
    if (endT) lastTime = endT;

    switch (entry.type) {
      case "worker": {
        const liveThr = threads?.[entry.threadId];
        const status = entry.outcome ?? liveThr?.status ?? "active";
        if (status === "landed") landedCount += 1;
        else if (status === "discarded") discardedCount += 1;
        else if (status === "failed") failedCount += 1;
        else if (
          status === "ready_to_land" ||
          status === "waiting_approval" ||
          status === "waiting_human"
        ) {
          readyCount += 1;
        } else {
          runningCount += 1;
        }
        break;
      }
      case "land":
        landedCount += 1;
        break;
      case "discard":
        discardedCount += 1;
        break;
      case "wiki":
        wikiCount += 1;
        break;
      case "monologue": {
        hasMonologue = true;
        monologueRunCount += entry.runCount;
        for (const m of entry.entries) {
          if (m.kind === "job") monologueJobCount += 1;
          else if (m.kind === "wiki") monologueWikiCount += 1;
          const thr = m.threadId ? threads?.[m.threadId] : undefined;
          const isActive = thr
            ? !thr.sealedAt && isLiveThreadStatus(thr.status)
            : Boolean(m.active);
          if (isActive) {
            monologueActive = true;
            const isRunningJob = thr
              ? thr.status === "active" || thr.status === "waiting_children"
              : Boolean(m.active);
            if (m.kind === "job" && isRunningJob) monologueRunningJobs += 1;
          }
        }
        break;
      }
    }
  }

  const nonMonoCount =
    runningCount + readyCount + failedCount + landedCount + discardedCount + wikiCount;
  const monologueItemCount = monologueRunCount + monologueJobCount + monologueWikiCount;
  const totalCount =
    nonMonoCount + (hasMonologue ? Math.max(1, monologueItemCount > 0 ? 1 : 0) : 0);

  let dotTone: ActivityDotTone = "neutral";
  if (runningCount > 0 || monologueActive) dotTone = "running";
  else if (failedCount > 0) dotTone = "failed";
  else if (readyCount > 0) dotTone = "ready";

  const timeRangeLabel = formatTimeRange(firstTime, lastTime) || timeRangeFallback;

  // Monologue-only drawer keeps the calm "Internal monologue" phrasing.
  if (hasMonologue && nonMonoCount === 0) {
    const parts: string[] = ["Internal monologue"];
    if (monologueActive) {
      parts.push(
        monologueRunningJobs > 0
          ? `Running ${monologueRunningJobs} ${monologueRunningJobs === 1 ? "job" : "jobs"}`
          : "Running",
      );
    } else {
      const nonWakeCount = monologueJobCount + monologueWikiCount;
      if (monologueRunCount > 1 || (monologueRunCount === 1 && nonWakeCount > 0)) {
        parts.push(`${monologueRunCount} ${monologueRunCount === 1 ? "run" : "runs"}`);
      }
      if (nonWakeCount > 0) {
        parts.push(`${nonWakeCount} ${nonWakeCount === 1 ? "update" : "updates"}`);
      }
    }
    return {
      summaryText: parts.join(" · "),
      dotTone,
      totalCount: entries.length,
      runningCount,
      readyCount,
      failedCount,
      landedCount,
      discardedCount,
      wikiCount,
      monologueRunCount,
      monologueJobCount,
      monologueWikiCount,
      monologueActive,
      monologueRunningJobs,
      hasMonologue,
      timeRangeLabel,
    };
  }

  const parts: string[] = [];
  if (runningCount > 0) parts.push(`${runningCount} running`);
  if (readyCount > 0) parts.push(`${readyCount} ready`);
  if (failedCount > 0) parts.push(`${failedCount} failed`);
  if (landedCount > 0) parts.push(`${landedCount} landed`);
  if (discardedCount > 0) parts.push(`${discardedCount} discarded`);
  if (wikiCount > 0) parts.push(`${wikiCount} wiki`);
  if (hasMonologue) parts.push("Monologue");

  let summaryText = "";
  if (parts.length <= 2) {
    const expandedParts = parts.map((p) => {
      if (p === "1 wiki") return "1 wiki update";
      if (/^\d+ wiki$/.test(p)) return `${p} updates`;
      return p;
    });
    summaryText = expandedParts.join(" · ");
  } else {
    const displayTotal = Math.max(totalCount, nonMonoCount + (hasMonologue ? 1 : 0));
    summaryText = `${displayTotal} ${displayTotal === 1 ? "update" : "updates"} · ${parts.join(", ")}`;
  }

  return {
    summaryText,
    dotTone,
    totalCount,
    runningCount,
    readyCount,
    failedCount,
    landedCount,
    discardedCount,
    wikiCount,
    monologueRunCount,
    monologueJobCount,
    monologueWikiCount,
    monologueActive,
    monologueRunningJobs,
    hasMonologue,
    timeRangeLabel,
  };
}

export interface ActivityGraceState {
  prevLiveKeys: Set<string>;
  seenKeys: Set<string>;
  finishedAtMsByKey: Record<string, number>;
}

/**
 * Advances Activity Drawer grace tracking across entry/thread updates:
 * - clears stored finish timestamps when an entry becomes live again
 * - overwrites finish timestamps on EVERY live-to-settled transition
 * - flags newly appended settled entries so `nowMs` refreshes before grace checks
 */
export function advanceActivityGraceState(
  state: ActivityGraceState,
  entries: readonly ActivityGroupEntry[],
  threads: Readonly<Record<string, { status?: string; sealedAt?: string }>>,
  nowMs: number,
): { dirty: boolean; nextState: ActivityGraceState } {
  const currentlyLive = new Set<string>();
  const currentKeys = new Set<string>();
  const nextFinished = { ...state.finishedAtMsByKey };
  let dirty = false;

  for (const entry of entries) {
    currentKeys.add(entry.key);
    let isLive = false;
    if (entry.type === "worker") {
      const thr = threads[entry.threadId];
      const status = entry.outcome ?? thr?.status;
      isLive = !entry.outcome && (status === "active" || status === "waiting_children");
    } else if (entry.type === "monologue") {
      isLive = entry.entries.some((m) => {
        const thr = m.threadId ? threads[m.threadId] : undefined;
        if (thr) {
          return !thr.sealedAt && (thr.status === "active" || thr.status === "waiting_children");
        }
        return Boolean(m.active);
      });
    }
    if (isLive) {
      currentlyLive.add(entry.key);
      if (entry.key in nextFinished) {
        delete nextFinished[entry.key];
        dirty = true;
      }
    } else if (state.prevLiveKeys.has(entry.key)) {
      nextFinished[entry.key] = nowMs;
      dirty = true;
    } else if (!state.seenKeys.has(entry.key)) {
      dirty = true;
    }
  }

  return {
    dirty,
    nextState: {
      prevLiveKeys: currentlyLive,
      seenKeys: currentKeys,
      finishedAtMsByKey: nextFinished,
    },
  };
}

export interface ActivityDrawerVisibilityInput {
  readonly manualExpanded: boolean | null;
  readonly entries: readonly ActivityGroupEntry[];
  readonly threads?: Readonly<Record<string, { status?: string; sealedAt?: string }>>;
  readonly finishedAtMsByKey?: Readonly<Record<string, number>>;
  readonly nowMs: number;
  readonly graceMs?: number;
  readonly maxPreview?: number;
}

export interface ActivityDrawerVisibility {
  readonly mode: "expanded" | "live_preview" | "collapsed";
  readonly previewKeys: readonly string[];
  readonly nextGraceExpiryMs: number | null;
}

/**
 * Determines whether an Activity Drawer shows all rows (manual expand), a brief
 * borderless live preview (while running or within the ~8s grace window), or
 * collapses into one quiet single-line row.
 */
export function resolveActivityDrawerVisibility(
  input: ActivityDrawerVisibilityInput,
): ActivityDrawerVisibility {
  const {
    manualExpanded,
    entries,
    threads,
    finishedAtMsByKey = {},
    nowMs,
    graceMs = ACTIVITY_LIVE_GRACE_MS,
    maxPreview = 2,
  } = input;

  if (manualExpanded === true) {
    return { mode: "expanded", previewKeys: [], nextGraceExpiryMs: null };
  }
  if (manualExpanded === false) {
    return { mode: "collapsed", previewKeys: [], nextGraceExpiryMs: null };
  }

  const liveKeys: string[] = [];
  const graceKeys: string[] = [];
  let nextGraceExpiryMs: number | null = null;

  for (const entry of entries) {
    let isLive = false;
    if (entry.type === "worker") {
      const thr = threads?.[entry.threadId];
      const status = entry.outcome ?? thr?.status;
      isLive = !entry.outcome && (status === "active" || status === "waiting_children");
    } else if (entry.type === "monologue") {
      isLive = entry.entries.some((m) => {
        const thr = m.threadId ? threads?.[m.threadId] : undefined;
        if (thr) {
          return !thr.sealedAt && (thr.status === "active" || thr.status === "waiting_children");
        }
        return Boolean(m.active);
      });
    }

    if (isLive) {
      liveKeys.push(entry.key);
      continue;
    }

    const explicitFinish = finishedAtMsByKey[entry.key];
    const tsIso = entry.type === "worker" && entry.outcomeAt ? entry.outcomeAt : entry.at;
    const entryMs = explicitFinish ?? Date.parse(tsIso);
    if (Number.isFinite(entryMs) && nowMs >= entryMs && nowMs - entryMs < graceMs) {
      graceKeys.push(entry.key);
      const expiry = entryMs + graceMs;
      if (nextGraceExpiryMs === null || expiry < nextGraceExpiryMs) {
        nextGraceExpiryMs = expiry;
      }
    }
  }

  const combined = [...liveKeys, ...graceKeys];
  if (combined.length === 0) {
    return { mode: "collapsed", previewKeys: [], nextGraceExpiryMs };
  }

  // Keep the most recent active/just-streamed rows (preserving chronological order).
  const pickedSet = new Set(combined.slice(-maxPreview));
  const previewKeys = entries.filter((e) => pickedSet.has(e.key)).map((e) => e.key);
  return {
    mode: "live_preview",
    previewKeys,
    nextGraceExpiryMs,
  };
}

export type TimelineItem =
  | (Base & { type: "day"; label: string })
  | (Base & {
      type: "unread";
      label: string;
      count: number;
      afterSeq: number;
      fromServerWatermark?: boolean;
    })
  | (Base & { type: "chapter"; topic: Topic })
  | (Base & {
      type: "quiet_update";
      entryId: string;
      text: string;
      actor?: string;
      topicId?: string;
      topicTitle?: string;
    })
  | (Base & {
      type: "attention_anchor";
      attentionId: string;
      attentionKind: "decision" | "notice" | "approval" | "secret";
      status: "opened" | "resolved" | "expired" | "cancelled";
      urgent?: boolean;
      summary: string;
      resolution?: string;
    })
  | (Base & {
      type: "seam";
      seamKey: string;
      count: number;
      topicNames: string;
      expanded: boolean;
    })
  | (Base &
      MessageContextMeta & {
        type: "user";
        text: string;
        actor?: string;
        attachmentBlobs?: string[];
      })
  | (Base &
      MessageContextMeta & {
        type: "assistant";
        text: string;
        model?: string;
        provider?: string;
        toolCalls?: readonly LedgerToolCall[];
        traceRef?: string;
      })
  | (Base & {
      type: "worker";
      threadId: string;
      title: string;
      goal: string;
      role: string;
      provider?: string;
      model?: string;
      /** Merged lifecycle outcome when a later `thread_land` or `thread_discard` follows. */
      outcome?: "landed" | "discarded";
      outcomeSummary?: string;
      outcomeAt?: string;
      outcomeSeq?: number;
      outcomeTimeLabel?: string;
    })
  | (Base & { type: "branch"; threadId: string; title: string; goal: string })
  | (Base & { type: "land"; threadId: string; title: string; summary: string })
  | (Base & { type: "discard"; threadId: string; title: string; reason: string })
  | (Base & {
      type: "approval";
      approvalId: string;
      source: string;
      summary: string;
      status: string;
      decision?: string;
    })
  | (Base & { type: "wiki"; paths: string[]; commit: string; proposalId?: string })
  | (Base & {
      type: "activity_group";
      entries: readonly ActivityGroupEntry[];
      active: boolean;
      hasNonMonologue: boolean;
      runCount: number;
      timeRangeLabel: string;
    })
  | (Base & { type: "session"; provider: string; model?: string; reason: string })
  | (Base & { type: "thinking"; text: string; live?: boolean })
  | (Base & {
      type: "tool";
      callId: string;
      tool: string;
      input: unknown;
      status: "pending" | "success" | "error";
      summary?: string;
      output?: string;
    })
  | (Base & { type: "error"; message: string });

export type ItemOf<T extends TimelineItem["type"]> = Extract<TimelineItem, { type: T }>;

export interface ThreadMeta {
  title: string;
  role?: string;
  interactive?: boolean;
  origin?: string;
  status?: string;
  sealedAt?: string;
}

export interface MainTimelineInput {
  ledger: readonly LedgerEntry[];
  threads: Readonly<Record<string, ThreadRecord | ThreadMeta>>;
  topics?: readonly Topic[];
  topicFilter?: string | null;
  topicFilters?: readonly string[];
  ledgerTags?: Readonly<Record<number, LedgerTag>>;
  /** When true (and topicFilter is active), collapse unrelated runs into clickable 1-line seams. */
  collapseSeams?: boolean;
  expandedSeams?: Readonly<Record<string, boolean>>;
  lastSeenSeq?: number;
  /** Server-persisted away watermark seq (undefined = older daemon; null = explicitly caught up). */
  sinceYouLeftSeq?: number | null;
  now?: Date;
}

export interface DayAnchor {
  key: string;
  label: string;
  at: string;
  count: number;
}

export type FindScope = "all" | "messages" | "workers" | "pages";

const IDLE_GAP_MS = 30 * 60_000;

function cleanAssistantDisplayText(text: string): string {
  const stripped = stripSilentDirectives(text);
  return stripped.length > 0 ? stripped : text;
}

/** The [start, end) ledger window a topic covers: its anchor up to the next topic's anchor. */
export function topicWindows(topics: readonly Topic[]): Map<string, [number, number]> {
  const anchored = topics
    .filter((t) => typeof t.ledgerSeq === "number")
    .sort((a, b) => (a.ledgerSeq ?? 0) - (b.ledgerSeq ?? 0));
  const out = new Map<string, [number, number]>();
  anchored.forEach((topic, index) => {
    const next = anchored[index + 1]?.ledgerSeq ?? Number.POSITIVE_INFINITY;
    out.set(topic.id, [topic.ledgerSeq ?? 0, next]);
  });
  return out;
}

function threadIdOf(entry: LedgerEntry): string | undefined {
  return "threadId" in entry ? entry.threadId : undefined;
}

function isAscendingSeq<T extends { seq: number }>(list: readonly T[]): boolean {
  for (let i = 1; i < list.length; i++) {
    if ((list[i]?.seq ?? 0) < (list[i - 1]?.seq ?? 0)) return false;
  }
  return true;
}

function previewForEntry(entry: LedgerEntry | undefined): string | undefined {
  if (!entry) return undefined;
  if (entry.kind === "message") {
    const raw = entry.role === "assistant" ? cleanAssistantDisplayText(entry.text) : entry.text;
    return plainTruncate(raw, 96);
  }
  if (entry.kind === "thread_fork") return entry.title;
  if (entry.kind === "thread_land") return plainTruncate(entry.summary, 96);
  if (entry.kind === "approval") return plainTruncate(entry.summary, 96);
  if (entry.kind === "wiki_commit") return entry.paths.join(", ");
  return undefined;
}

/** Candidate live turn or finalized assistant entry checked for interleaving. */
export type InterleavedReplyCandidate =
  | {
      kind?: undefined;
      concurrentFork?: boolean;
      replyToEntryId?: string;
    }
  | (Extract<LedgerEntry, { kind: "message" }> & { role: "assistant" });

export interface InterleavedReplyInfo {
  interleaved: boolean;
  replyToEntryId?: string;
  replyToSeq?: number;
  snippet?: string;
}

function replyTargetIdOf(candidate: InterleavedReplyCandidate): string | undefined {
  if (candidate.replyToEntryId) return candidate.replyToEntryId;
  if ("refs" in candidate && Array.isArray(candidate.refs)) {
    return candidate.refs.find((r) => r.relation === "replies_to")?.target;
  }
  return undefined;
}

/**
 * Determines whether a live turn or finalized assistant reply is concurrent /
 * interleaved (i.e. explicitly flagged `concurrentFork`, or replying to a human
 * entry that is NOT the immediately preceding message entry).
 */
export function resolveInterleavedReply(
  candidate: InterleavedReplyCandidate,
  entries: readonly LedgerEntry[],
): InterleavedReplyInfo {
  const replyToEntryId = replyTargetIdOf(candidate);
  const explicitConcurrent = candidate.concurrentFork === true;
  const target = replyToEntryId
    ? entries.find((e) => e.id === replyToEntryId && e.kind === "message" && e.role === "human")
    : undefined;
  const snippet = target && target.kind === "message" ? plainTruncate(target.text, 88) : undefined;
  const base = {
    ...(replyToEntryId ? { replyToEntryId } : {}),
    ...(target ? { replyToSeq: target.seq } : {}),
    ...(snippet ? { snippet } : {}),
  };

  if (explicitConcurrent) {
    return { interleaved: true, ...base };
  }
  if (!replyToEntryId || !target) {
    return { interleaved: false };
  }

  const ordered = isAscendingSeq(entries) ? entries : [...entries].sort((a, b) => a.seq - b.seq);
  const targetIdx = ordered.findIndex((e) => e.id === target.id);
  if (targetIdx < 0) return { interleaved: false };

  const selfIdx =
    "seq" in candidate && typeof candidate.seq === "number"
      ? ordered.findIndex((e) => e.seq === candidate.seq)
      : ordered.length;
  const endIdx = selfIdx >= 0 ? selfIdx : ordered.length;

  for (let i = targetIdx + 1; i < endIdx; i++) {
    const between = ordered[i];
    if (between?.kind === "message") {
      return { interleaved: true, ...base };
    }
  }
  return { interleaved: false };
}

/** Convenience boolean wrapper around `resolveInterleavedReply`. */
export function isInterleavedReply(
  candidate: InterleavedReplyCandidate,
  entries: readonly LedgerEntry[],
): boolean {
  return resolveInterleavedReply(candidate, entries).interleaved;
}

export interface LiveTurnTopicCandidate {
  readonly turnId: string;
  readonly ownerId: string;
  readonly replyToEntryId?: string;
  readonly topicIds?: readonly string[];
}

export interface LiveTurnTopicFilterContext {
  readonly topicFilters: readonly string[];
  readonly ledger: readonly LedgerEntry[];
  readonly ledgerTags: Record<number, LedgerTag>;
}

/**
 * Compact attribution key for `useStore(turnsStore, ...)` selectors so Transcript
 * and Composer only recompute visible live turns when turn IDs, topicIds, or
 * replyToEntryId change — never on 60Hz text/thinking deltas.
 */
export function liveTurnAttributionKey(turns: readonly LiveTurnTopicCandidate[]): string {
  return turns
    .map((t) => {
      const topicPart = t.topicIds?.length ? t.topicIds.join(",") : "";
      return `${t.turnId}\x1e${t.replyToEntryId ?? ""}\x1e${topicPart}`;
    })
    .join("\x1f");
}

/**
 * Resolves the Project/Topic IDs attributed to an in-flight Main turn.
 * Precedence:
 * 1. Explicit `ledgerTags[entry.seq]` for `replyToEntryId` when present:
 *    - If undone or `topicId` is null/empty (explicitly untagged), returns `[]`
 *      without falling back to stale `entry.topicId` or `turn.topicIds`.
 *    - Otherwise returns `[tag.topicId]`.
 * 2. Direct `entry.topicId` on the `replyToEntryId` ledger entry.
 * 3. Server-emitted `turn.topicIds` (covers single-topic worker/reconciler wakeups
 *    and optimistic sends before ledger tags arrive).
 */
export function resolveLiveTurnTopicIds(
  turn: LiveTurnTopicCandidate,
  context: Pick<LiveTurnTopicFilterContext, "ledger" | "ledgerTags">,
): string[] {
  if (turn.replyToEntryId) {
    const entry = context.ledger.find((e) => e.id === turn.replyToEntryId);
    if (entry) {
      const tag = context.ledgerTags[entry.seq];
      if (tag) {
        if (tag.undone || !tag.topicId) return [];
        return [tag.topicId];
      }
      if (entry.kind === "message" && entry.topicId) {
        return [entry.topicId];
      }
    }
  }

  if (turn.topicIds && turn.topicIds.length > 0) {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const raw of turn.topicIds) {
      const clean = raw.trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      unique.push(clean);
    }
    if (unique.length > 0) return unique;
  }

  return [];
}

/**
 * Filters in-flight Main turns to the active Project/Topic filters.
 * Unfiltered Main (`topicFilters.length === 0`) returns all turns unchanged.
 */
export function filterLiveTurnsForTopics<T extends LiveTurnTopicCandidate>(
  turns: readonly T[],
  context: LiveTurnTopicFilterContext,
): T[] {
  const activeFilterIds = normalizeTopicFilters(context.topicFilters);
  if (activeFilterIds.length === 0) return [...turns];
  const filterSet = new Set(activeFilterIds);
  return turns.filter((turn) => {
    const resolved = resolveLiveTurnTopicIds(turn, context);
    return resolved.some((id) => filterSet.has(id));
  });
}

function stripTimelineToolPrefix(rawName: string): string {
  let name = rawName.trim();
  if (name.startsWith("default_api:")) name = name.slice("default_api:".length);
  name = name.replace(/^mcp__[^_]+__/, "");
  name = name.replace(/^mcp_([A-Za-z0-9-]+)_\1_/, "");
  name = name.replace(/^mcp_[A-Za-z0-9-]+_/, "");
  return name;
}

function classifyCompactToolKind(tool: LedgerToolCall): "thread_fork" | "wiki_propose" | null {
  const raw = tool.name;
  if (raw === "thread_fork") return "thread_fork";
  if (raw === "wiki_propose") return "wiki_propose";
  const bare = stripTimelineToolPrefix(raw);
  if (bare === "thread_fork") return "thread_fork";
  if (bare === "wiki_propose") return "wiki_propose";
  if (bare === "call_mcp_tool" && tool.label) {
    const lbl = stripTimelineToolPrefix(tool.label);
    if (lbl === "thread_fork" || tool.label.includes("thread_fork")) return "thread_fork";
    if (lbl === "wiki_propose" || tool.label.includes("wiki_propose")) return "wiki_propose";
  }
  return null;
}

/**
 * Absorbs pre-reply `worker` and `wiki` side-effect entries from `activityBuffer` into
 * the assistant message's ordered `toolCalls` so Desktop renders ONE inline nested tool
 * tree per turn with zero duplicate top-level Wiki/worker strips.
 */
function absorbActivityBufferIntoToolCalls(
  toolCalls: readonly LedgerToolCall[] | undefined,
  buffer: readonly ActivityGroupEntry[],
  threads: Readonly<Record<string, ThreadMeta>>,
): {
  mergedTools: LedgerToolCall[];
  remaining: ActivityGroupEntry[];
  absorbedCount: number;
  absorbedThreadIds: string[];
} {
  if (!toolCalls?.length || !buffer.length) {
    return {
      mergedTools: toolCalls ? (toolCalls as LedgerToolCall[]) : [],
      remaining: buffer as ActivityGroupEntry[],
      absorbedCount: 0,
      absorbedThreadIds: [],
    };
  }

  let workerIndices: number[] | null = null;
  let wikiIndices: number[] | null = null;
  for (let i = 0; i < buffer.length; i++) {
    const t = buffer[i]!.type;
    if (t === "worker") {
      if (workerIndices === null) workerIndices = [i];
      else workerIndices.push(i);
    } else if (t === "wiki") {
      if (wikiIndices === null) wikiIndices = [i];
      else wikiIndices.push(i);
    }
  }
  if (!workerIndices && !wikiIndices) {
    return {
      mergedTools: toolCalls as LedgerToolCall[],
      remaining: buffer as ActivityGroupEntry[],
      absorbedCount: 0,
      absorbedThreadIds: [],
    };
  }

  let mergedTools: LedgerToolCall[] | null = null;
  const ensureMutableSlot = (ti: number): LedgerToolCall => {
    if (mergedTools === null) mergedTools = toolCalls.slice() as LedgerToolCall[];
    const current = mergedTools[ti]!;
    if (current === toolCalls[ti]) {
      const cloned = { ...current };
      mergedTools[ti] = cloned;
      return cloned;
    }
    return current;
  };
  const useBitmask = buffer.length <= 31;
  let absorbedMask = 0;
  let absorbedSet: Set<number> | null = null;
  let absorbedCount = 0;
  const isAbsorbed = (idx: number): boolean =>
    useBitmask ? (absorbedMask & (1 << idx)) !== 0 : absorbedSet !== null && absorbedSet.has(idx);
  const markAbsorbed = (idx: number): void => {
    if (useBitmask) absorbedMask |= 1 << idx;
    else {
      if (absorbedSet === null) absorbedSet = new Set<number>();
      absorbedSet.add(idx);
    }
    absorbedCount += 1;
  };
  let absorbedThreadIds: string[] | null = null;

  for (let ti = 0; ti < toolCalls.length; ti++) {
    const tc = toolCalls[ti]!;
    // Never link or steal buffered entries for failed tool invocations.
    if (!tc.ok) continue;
    const kind = classifyCompactToolKind(tc);
    if (kind === "thread_fork" && workerIndices) {
      let matchIdx: number | undefined;
      if (tc.threadId) {
        // Explicit threadId: NEVER fall back to fuzzy title matching if not found.
        for (let k = 0; k < workerIndices.length; k++) {
          const idx = workerIndices[k]!;
          if (!isAbsorbed(idx) && (buffer[idx] as ItemOf<"worker">).threadId === tc.threadId) {
            matchIdx = idx;
            break;
          }
        }
      } else {
        const lbl = tc.label ? tc.label.replace(/\s+/g, " ").trim().toLowerCase() : "";
        const sum = tc.summary ? tc.summary.replace(/\s+/g, " ").trim().toLowerCase() : "";
        if (lbl || sum) {
          for (let k = 0; k < workerIndices.length; k++) {
            const idx = workerIndices[k]!;
            if (isAbsorbed(idx)) continue;
            const w = buffer[idx] as ItemOf<"worker">;
            const rawWt = w.title || threads[w.threadId]?.title || "";
            const wt = rawWt ? rawWt.replace(/\s+/g, " ").trim().toLowerCase() : "";
            if (!wt) continue;
            if ((lbl && (lbl === wt || lbl.includes(wt))) || (sum && sum.includes(wt))) {
              matchIdx = idx;
              break;
            }
          }
        }
        if (matchIdx === undefined) {
          let only: number | undefined;
          let count = 0;
          for (let k = 0; k < workerIndices.length; k++) {
            const idx = workerIndices[k]!;
            if (!isAbsorbed(idx)) {
              only = idx;
              count += 1;
              if (count > 1) break;
            }
          }
          if (count === 1) matchIdx = only;
        }
      }
      if (matchIdx !== undefined) {
        const w = buffer[matchIdx] as ItemOf<"worker">;
        const target = ensureMutableSlot(ti);
        markAbsorbed(matchIdx);
        if (absorbedThreadIds === null) absorbedThreadIds = [w.threadId];
        else absorbedThreadIds.push(w.threadId);
        target.threadId = target.threadId ?? w.threadId;
        target.role = target.role ?? w.role ?? threads[w.threadId]?.role;
        if (!target.label && w.title) target.label = w.title;
        if (w.outcome) target.outcome = w.outcome;
        if (w.outcomeSummary) target.outcomeSummary = w.outcomeSummary;
      }
      continue;
    }

    if (kind === "wiki_propose" && wikiIndices) {
      let matchIdx: number | undefined;
      if (tc.gitCommit || tc.proposalId) {
        for (let k = 0; k < wikiIndices.length; k++) {
          const idx = wikiIndices[k]!;
          if (isAbsorbed(idx)) continue;
          const wk = buffer[idx] as ItemOf<"wiki">;
          if (
            (tc.gitCommit && wk.commit === tc.gitCommit) ||
            (tc.proposalId && wk.proposalId === tc.proposalId)
          ) {
            matchIdx = idx;
            break;
          }
        }
      } else if (tc.wikiPath) {
        for (let k = 0; k < wikiIndices.length; k++) {
          const idx = wikiIndices[k]!;
          if (!isAbsorbed(idx) && (buffer[idx] as ItemOf<"wiki">).paths.includes(tc.wikiPath)) {
            matchIdx = idx;
            break;
          }
        }
      } else {
        const lbl = tc.label ? tc.label.replace(/\s+/g, " ").trim().toLowerCase() : "";
        const sum = tc.summary ? tc.summary.replace(/\s+/g, " ").trim().toLowerCase() : "";
        if (lbl || sum) {
          for (let k = 0; k < wikiIndices.length; k++) {
            const idx = wikiIndices[k]!;
            if (isAbsorbed(idx)) continue;
            const wk = buffer[idx] as ItemOf<"wiki">;
            if (
              wk.paths.some((p) => {
                const np = p.trim().toLowerCase();
                return np && (lbl === np || lbl.includes(np) || sum.includes(np));
              })
            ) {
              matchIdx = idx;
              break;
            }
          }
        }
        if (matchIdx === undefined) {
          let only: number | undefined;
          let count = 0;
          for (let k = 0; k < wikiIndices.length; k++) {
            const idx = wikiIndices[k]!;
            if (!isAbsorbed(idx)) {
              only = idx;
              count += 1;
              if (count > 1) break;
            }
          }
          if (count === 1) matchIdx = only;
        }
      }
      if (matchIdx !== undefined) {
        const wk = buffer[matchIdx] as ItemOf<"wiki">;
        const target = ensureMutableSlot(ti);
        markAbsorbed(matchIdx);
        target.wikiPath = target.wikiPath ?? wk.paths[0];
        target.gitCommit = target.gitCommit ?? wk.commit;
        if (wk.proposalId && !target.proposalId) target.proposalId = wk.proposalId;
      }
    }
  }

  // Second pass: only deduplicate remaining buffer entries when an unabsorbed entry matches an explicit commit/threadId
  // (or commitless wikiPath). Avoid allocating Sets unless there are actually remaining items.
  if (absorbedCount < buffer.length) {
    const activeTools = mergedTools ?? toolCalls;
    let linkedThreadIds: Set<string> | null = null;
    let linkedCommits: Set<string> | null = null;
    let linkedCommitlessWikiPaths: Set<string> | null = null;
    for (let i = 0; i < activeTools.length; i++) {
      const t = activeTools[i]!;
      if (!t.ok) continue;
      if (t.threadId) {
        if (!linkedThreadIds) linkedThreadIds = new Set();
        linkedThreadIds.add(t.threadId);
      }
      if (t.gitCommit) {
        if (!linkedCommits) linkedCommits = new Set();
        linkedCommits.add(t.gitCommit);
      } else if (t.wikiPath) {
        if (!linkedCommitlessWikiPaths) linkedCommitlessWikiPaths = new Set();
        linkedCommitlessWikiPaths.add(t.wikiPath);
      }
    }
    if (linkedThreadIds || linkedCommits || linkedCommitlessWikiPaths) {
      for (let i = 0; i < buffer.length; i++) {
        if (isAbsorbed(i)) continue;
        const item = buffer[i]!;
        if (item.type === "worker" && linkedThreadIds?.has(item.threadId)) {
          markAbsorbed(i);
          if (absorbedThreadIds === null) absorbedThreadIds = [item.threadId];
          else absorbedThreadIds.push(item.threadId);
        } else if (
          item.type === "wiki" &&
          (linkedCommits?.has(item.commit) ||
            (item.paths.length === 1 && linkedCommitlessWikiPaths?.has(item.paths[0]!)))
        ) {
          markAbsorbed(i);
        }
      }
    }
  }

  if (absorbedCount === 0) {
    return {
      mergedTools: toolCalls as LedgerToolCall[],
      remaining: buffer as ActivityGroupEntry[],
      absorbedCount: 0,
      absorbedThreadIds: [],
    };
  }
  return {
    mergedTools: mergedTools ?? (toolCalls as LedgerToolCall[]),
    remaining: absorbedCount === buffer.length ? [] : buffer.filter((_, i) => !isAbsorbed(i)),
    absorbedCount,
    absorbedThreadIds: absorbedThreadIds ?? [],
  };
}

/**
 * Strips trailing worker/wiki timeline items whose threadId or wiki commit/path
 * is already rendered inline by an active live turn's unified tool tree.
 * Exact commits/threadIds match anywhere; path-only matches apply strictly to the
 * trailing operational span so older historical wiki commits are never hidden.
 */
export function filterItemsCoveredByLiveTurns(
  items: readonly TimelineItem[],
  liveThreadIds: ReadonlySet<string>,
  liveWikiPaths: ReadonlySet<string>,
  liveWikiCommits: ReadonlySet<string>,
  threads?: Readonly<Record<string, ThreadMeta>>,
): TimelineItem[] {
  if (!liveThreadIds.size && !liveWikiPaths.size && !liveWikiCommits.size) {
    return items as TimelineItem[];
  }
  // Identify the trailing span start (after the last conversation message/boundary).
  let trailingStart = items.length;
  for (let i = items.length - 1; i >= 0; i--) {
    const t = items[i]?.type;
    if (
      t === "worker" ||
      t === "wiki" ||
      t === "activity_group" ||
      t === "land" ||
      t === "discard"
    ) {
      trailingStart = i;
    } else {
      break;
    }
  }

  const isCoveredEntry = (entry: ActivityGroupEntry, allowPathOnly: boolean): boolean => {
    if (entry.type === "worker") return liveThreadIds.has(entry.threadId);
    if (entry.type === "wiki") {
      if (liveWikiCommits.has(entry.commit)) return true;
      return (
        allowPathOnly && entry.paths.length > 0 && entry.paths.every((p) => liveWikiPaths.has(p))
      );
    }
    return false;
  };
  const out: TimelineItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const inTrailingSpan = i >= trailingStart;
    if (item.type === "worker" && liveThreadIds.has(item.threadId)) continue;
    if (
      item.type === "wiki" &&
      (liveWikiCommits.has(item.commit) ||
        (inTrailingSpan && item.paths.length > 0 && item.paths.every((p) => liveWikiPaths.has(p))))
    ) {
      continue;
    }
    if (item.type === "activity_group") {
      const remaining = item.entries.filter((e) => !isCoveredEntry(e, inTrailingSpan));
      if (remaining.length === item.entries.length) {
        out.push(item);
      } else if (remaining.length > 0) {
        const hasNonMonologue = remaining.some((e) => e.type !== "monologue");
        let active = false;
        for (const e of remaining) {
          if (e.type === "monologue" && e.active) active = true;
          else if (e.type === "worker" && !e.outcome) {
            const st = threads?.[e.threadId]?.status;
            if (st === "active" || st === "waiting_children") active = true;
          }
        }
        out.push({ ...item, entries: remaining, hasNonMonologue, active });
      }
      continue;
    }
    out.push(item);
  }
  return out;
}

export function buildMainTimeline(input: MainTimelineInput): TimelineItem[] {
  const {
    ledger,
    threads,
    topics = [],
    topicFilter = null,
    topicFilters,
    ledgerTags = {},
    collapseSeams = false,
    expandedSeams = {},
    lastSeenSeq,
    sinceYouLeftSeq,
    now = new Date(),
  } = input;

  // Fast path: skip copying + O(N log N) sorting when ledger is already ordered by seq.
  const ordered = isAscendingSeq(ledger) ? ledger : [...ledger].sort((a, b) => a.seq - b.seq);

  const windows = topicWindows(topics);
  const sortedWindows = [...windows.entries()]
    .map(([id, [start, end]]) => ({ id, start, end }))
    .filter((w) => Number.isFinite(w.end))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const findTopicIdInWindows = (seq: number): string | undefined => {
    let lo = 0;
    let hi = sortedWindows.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const win = sortedWindows[mid]!;
      if (seq < win.start) {
        hi = mid - 1;
      } else if (seq >= win.end) {
        lo = mid + 1;
      } else {
        return win.id;
      }
    }
    return undefined;
  };
  const topicById = new Map<string, Topic>(topics.map((t) => [t.id, t]));
  const threadToTopic = new Map<string, Topic>();
  for (const t of topics) {
    for (const tid of t.threadIds) threadToTopic.set(tid, t);
  }

  // Single combined pass over `ordered` to index entries, reviewers, origins, approvals, and attention pairs.
  const reviewerThreadIds = new Set<string>();
  const forkOriginByThreadId = new Map<string, string>();
  const attentionFirst = new Map<string, Extract<LedgerEntry, { kind: "attention" }>>();
  const attentionFinal = new Map<string, Extract<LedgerEntry, { kind: "attention" }>>();
  const approvalFinal = new Map<string, Extract<LedgerEntry, { kind: "approval" }>>();
  const entryById = new Map<string, LedgerEntry>();
  const threadLifecycleEntries: Extract<
    LedgerEntry,
    { kind: "thread_fork" | "thread_land" | "thread_discard" }
  >[] = [];

  for (let i = 0; i < ordered.length; i++) {
    const entry = ordered[i]!;
    entryById.set(entry.id, entry);
    switch (entry.kind) {
      case "thread_fork": {
        if (entry.role === "reviewer") reviewerThreadIds.add(entry.threadId);
        const entryOrigin = entry.origin?.trim();
        if (entryOrigin && !forkOriginByThreadId.has(entry.threadId)) {
          forkOriginByThreadId.set(entry.threadId, entryOrigin);
        }
        threadLifecycleEntries.push(entry);
        break;
      }
      case "thread_land":
      case "thread_discard":
        threadLifecycleEntries.push(entry);
        break;
      case "attention":
        if (!attentionFirst.has(entry.attentionId)) attentionFirst.set(entry.attentionId, entry);
        attentionFinal.set(entry.attentionId, entry);
        break;
      case "approval":
        approvalFinal.set(entry.approvalId, entry);
        break;
      default:
        break;
    }
  }
  for (const tid in threads) {
    if (threads[tid]?.role === "reviewer") reviewerThreadIds.add(tid);
  }
  const isReviewerEntry = (entry: LedgerEntry): boolean => {
    switch (entry.kind) {
      case "thread_fork":
        return entry.role === "reviewer" || reviewerThreadIds.has(entry.threadId);
      case "thread_land":
      case "thread_discard":
        return reviewerThreadIds.has(entry.threadId);
      default:
        return false;
    }
  };

  // Build Monologue thread ID set once from thread records + collected lifecycle entries.
  const isLegacyForkMonologue = (entry: Extract<LedgerEntry, { kind: "thread_fork" }>): boolean => {
    const entryOrigin = entry.origin?.trim();
    if (entryOrigin) return isMonologueOrigin(entryOrigin);
    const thr = threads[entry.threadId];
    const thrOrigin = thr?.origin?.trim();
    if (thrOrigin) return isMonologueOrigin(thrOrigin);
    return isMonologueTitleFallback(entry.title ?? thr?.title);
  };
  const monologueThreadIds = new Set<string>();
  const monologueWakeIds = new Set<string>();
  const sealedMonologueIds = new Set<string>();
  for (const tid in threads) {
    if (reviewerThreadIds.has(tid)) continue;
    const thr = threads[tid]!;
    const effectiveOrigin = thr.origin?.trim() || forkOriginByThreadId.get(tid) || "";
    const isMono = effectiveOrigin
      ? isMonologueOrigin(effectiveOrigin)
      : isMonologueTitleFallback(thr.title);
    if (isMono) {
      monologueThreadIds.add(tid);
      if (
        effectiveOrigin === "monologue" ||
        (!effectiveOrigin && isMonologueTitleFallback(thr.title))
      ) {
        monologueWakeIds.add(tid);
      }
      if (
        ("sealedAt" in thr && thr.sealedAt) ||
        ("status" in thr &&
          (thr.status === "landed" ||
            thr.status === "discarded" ||
            thr.status === "failed" ||
            thr.status === "interrupted"))
      ) {
        sealedMonologueIds.add(tid);
      }
    }
  }
  for (let i = 0; i < threadLifecycleEntries.length; i++) {
    const entry = threadLifecycleEntries[i]!;
    if (entry.kind === "thread_fork") {
      if (reviewerThreadIds.has(entry.threadId)) continue;
      if (isLegacyForkMonologue(entry)) {
        monologueThreadIds.add(entry.threadId);
        const entryOrigin = entry.origin?.trim();
        const thrOrigin = threads[entry.threadId]?.origin?.trim();
        const resolvedOrigin = entryOrigin || thrOrigin;
        if (
          resolvedOrigin === "monologue" ||
          (!resolvedOrigin && isMonologueTitleFallback(entry.title))
        ) {
          monologueWakeIds.add(entry.threadId);
        }
      }
    } else if (monologueThreadIds.has(entry.threadId)) {
      sealedMonologueIds.add(entry.threadId);
    }
  }
  const isMonologueEntry = (entry: LedgerEntry): boolean => {
    switch (entry.kind) {
      case "thread_fork":
        return monologueThreadIds.has(entry.threadId) || isLegacyForkMonologue(entry);
      case "thread_land":
      case "thread_discard":
        return monologueThreadIds.has(entry.threadId);
      case "wiki_commit":
        return isMonologueWikiCommit(entry, monologueThreadIds, { mode: "strict" });
      default:
        return false;
    }
  };
  const isSilentEntry = (entry: LedgerEntry): boolean =>
    entry.kind === "message" &&
    entry.role === "assistant" &&
    isStrictlySilentAssistantMessage(entry.text);
  const activeFilterIds = normalizeTopicFilters(
    topicFilters && topicFilters.length > 0 ? topicFilters : topicFilter,
  );
  const matchedFilters = activeFilterIds
    .map((id) => topicById.get(id))
    .filter((t): t is Topic => Boolean(t));
  const hasTopicFilter = matchedFilters.length > 0;
  const useSeams = hasTopicFilter && collapseSeams;
  const visibleOrdered =
    hasTopicFilter || useSeams
      ? ordered.filter(
          (entry) => !isReviewerEntry(entry) && !isMonologueEntry(entry) && !isSilentEntry(entry),
        )
      : ordered;
  const forkedMonologueIds = new Set<string>();
  let activityBuffer: ActivityGroupEntry[] = [];
  let monoBuffer: MonologueActivityEntry[] = [];
  let monoBufferByThread = new Map<string, MonologueActivityEntry>();
  let monoBufferStartSeq = 0;
  let monoBufferStartAt = "";
  let monoBufferEndAt = "";
  let monoBufferStartLabel = "";
  let monoBufferEndLabel = "";

  const flushMonologueBuffer = () => {
    if (monoBuffer.length === 0) return;
    const first = monoBuffer[0]!;
    const last = monoBuffer[monoBuffer.length - 1]!;
    const runCount = monoBuffer.filter((e) => e.kind === "wake").length;
    const active = monoBuffer.some((e) => e.active === true);
    const timeRangeLabel = formatTimeRange(monoBufferStartLabel, monoBufferEndLabel);
    activityBuffer.push({
      type: "monologue",
      key: `mono-${monoBufferStartSeq}`,
      seq: monoBufferStartSeq,
      at: monoBufferEndAt || last.at || monoBufferStartAt || first.at,
      timeLabel: monoBufferEndLabel || last.timeLabel || first.timeLabel,
      entries: monoBuffer,
      active,
      runCount,
      timeRangeLabel,
    });
    monoBuffer = [];
    monoBufferByThread = new Map();
    monoBufferStartSeq = 0;
    monoBufferStartAt = "";
    monoBufferEndAt = "";
    monoBufferStartLabel = "";
    monoBufferEndLabel = "";
  };

  const flushActivityBuffer = () => {
    flushMonologueBuffer();
    if (activityBuffer.length === 0) return;
    const hasMonologue = activityBuffer.some((e) => e.type === "monologue");
    if (activityBuffer.length === 1 && !hasMonologue) {
      const sole = activityBuffer[0]!;
      if (sole.type !== "monologue") items.push(sole);
      activityBuffer = [];
      return;
    }
    const first = activityBuffer[0]!;
    const last = activityBuffer[activityBuffer.length - 1]!;
    const firstSeq = first.seq ?? 0;
    const startLabel = first.timeLabel ?? "";
    const endLabel =
      last.type === "worker" && last.outcomeTimeLabel
        ? last.outcomeTimeLabel
        : (last.timeLabel ?? startLabel);
    const timeRangeLabel = formatTimeRange(startLabel, endLabel);
    const hasNonMonologue = activityBuffer.some((e) => e.type !== "monologue");
    let runCount = 0;
    let active = false;
    for (const entry of activityBuffer) {
      if (entry.type === "monologue") {
        runCount += entry.runCount;
        if (entry.active) active = true;
      } else if (entry.type === "worker") {
        const thr = threads[entry.threadId];
        const status = entry.outcome ?? (thr && "status" in thr ? thr.status : undefined);
        if (!entry.outcome && (status === "active" || status === "waiting_children")) {
          active = true;
        }
      }
    }
    items.push({
      type: "activity_group",
      key: hasNonMonologue ? `act-${firstSeq}` : first.key,
      seq: firstSeq,
      at: last.type === "worker" && last.outcomeAt ? last.outcomeAt : last.at || first.at,
      timeLabel: endLabel,
      entries: activityBuffer,
      active,
      hasNonMonologue,
      runCount,
      timeRangeLabel,
    });
    activityBuffer = [];
  };

  const bufferMonologueEntry = (entry: LedgerEntry) => {
    const tLabel = clockTime(entry.createdAt);
    const isoPrefix = entry.createdAt.slice(0, 10);
    if (isoPrefix !== lastDayIsoPrefix) {
      flushActivityBuffer();
      lastDayIsoPrefix = isoPrefix;
      const day = dayLabel(entry.createdAt, now);
      if (day && day !== lastDay) {
        items.push({ type: "day", key: `day-${entry.seq}`, at: entry.createdAt, label: day });
        lastDay = day;
      }
    }

    const recordSpan = () => {
      if (monoBuffer.length === 0) {
        monoBufferStartSeq = entry.seq;
        monoBufferStartAt = entry.createdAt;
        monoBufferStartLabel = tLabel;
      }
      monoBufferEndAt = entry.createdAt;
      monoBufferEndLabel = tLabel;
    };

    if (entry.kind === "thread_fork") {
      forkedMonologueIds.add(entry.threadId);
      const thr = threads[entry.threadId];
      const thrStatus = thr && "status" in thr ? thr.status : undefined;
      const isWake = monologueWakeIds.has(entry.threadId);
      const isActive =
        !sealedMonologueIds.has(entry.threadId) &&
        (thrStatus === "active" ||
          thrStatus === "waiting_children" ||
          thrStatus === "waiting_approval" ||
          thrStatus === "waiting_human");
      recordSpan();
      const item: MonologueActivityEntry = {
        key: `mono-e-${entry.seq}`,
        kind: isWake ? "wake" : "job",
        title: entry.title,
        ...(thrStatus ? { status: thrStatus } : {}),
        threadId: entry.threadId,
        at: entry.createdAt,
        timeLabel: tLabel,
        active: isActive,
      };
      monoBuffer.push(item);
      monoBufferByThread.set(entry.threadId, item);
      return;
    }

    if (entry.kind === "thread_land" || entry.kind === "thread_discard") {
      const existing = monoBufferByThread.get(entry.threadId);
      if (existing) {
        existing.status = entry.kind === "thread_land" ? "landed" : "discarded";
        existing.active = false;
        monoBufferEndAt = entry.createdAt;
        monoBufferEndLabel = tLabel;
        return;
      }
      // If the fork was already shown in an earlier run, don't emit a second noisy trailing line.
      if (forkedMonologueIds.has(entry.threadId)) return;
      recordSpan();
      const thr = threads[entry.threadId];
      monoBuffer.push({
        key: `mono-e-${entry.seq}`,
        kind: monologueWakeIds.has(entry.threadId) ? "wake" : "job",
        title: thr?.title ?? "Monologue task",
        status: entry.kind === "thread_land" ? "landed" : "discarded",
        threadId: entry.threadId,
        at: entry.createdAt,
        timeLabel: tLabel,
        active: false,
      });
      return;
    }

    if (entry.kind === "wiki_commit") {
      recordSpan();
      const labels = entry.paths.map((p) => humanWikiLabel(p)).join(", ");
      monoBuffer.push({
        key: `mono-e-${entry.seq}`,
        kind: "wiki",
        title: labels ? `Updated ${labels}` : "Updated monologue notes",
        wikiPaths: entry.paths,
        at: entry.createdAt,
        timeLabel: tLabel,
        active: false,
      });
    }
  };

  const resolveTopic = (entry: LedgerEntry): Topic | undefined => {
    const tag = ledgerTags[entry.seq];
    if (tag) {
      if (tag.undone || !tag.topicId) return undefined;
      return topicById.get(tag.topicId);
    }
    if (entry.kind === "message" && entry.topicId) {
      return topicById.get(entry.topicId);
    }
    const tid = threadIdOf(entry);
    if (tid) {
      const byThread = threadToTopic.get(tid);
      if (byThread) return byThread;
    }
    if (entry.kind === "message") {
      const replyRef = entry.refs.find((r) => r.relation === "replies_to");
      const target = replyRef ? entryById.get(replyRef.target) : undefined;
      if (target) {
        const targetTag = ledgerTags[target.seq];
        if (targetTag) {
          if (targetTag.undone || !targetTag.topicId) return undefined;
          return topicById.get(targetTag.topicId);
        }
        if (target.kind === "message" && target.topicId) {
          return topicById.get(target.topicId);
        }
      }
    }
    const winTopicId = findTopicIdInWindows(entry.seq);
    return winTopicId ? topicById.get(winTopicId) : undefined;
  };

  const filterIdSet = new Set(matchedFilters.map((t) => t.id));
  // Only bounded legacy windows [start, end) are eligible as a fallback for
  // older untagged messages; open-ended [ledgerSeq, Infinity) windows never
  // capture newly arrived untagged messages into the most-recently-anchored topic.
  const filterWindows = matchedFilters
    .map((t) => windows.get(t.id))
    .filter((w): w is [number, number] => Boolean(w) && Number.isFinite(w![1]))
    .sort((a, b) => a[0] - b[0]);
  const inFilterWindow = (seq: number): boolean => {
    let lo = 0;
    let hi = filterWindows.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const win = filterWindows[mid]!;
      if (seq < win[0]) {
        hi = mid - 1;
      } else if (seq >= win[1]) {
        lo = mid + 1;
      } else {
        return true;
      }
    }
    return false;
  };
  const filterThreadSet = new Set<string>();
  for (const t of matchedFilters) {
    for (const tid of t.threadIds) filterThreadSet.add(tid);
  }
  const inFilter = (entry: LedgerEntry): boolean => {
    if (!hasTopicFilter) return true;
    // Explicit ledger tag always takes precedence — undone or cleared tags fail closed
    // without falling back to stale entry.topicId, threadId, or coarse seq windows.
    const tag = ledgerTags[entry.seq];
    if (tag) {
      if (tag.undone || !tag.topicId) return false;
      return filterIdSet.has(tag.topicId);
    }
    // Direct Project topicId (e.g. Monologue notices, scoped sends, attention anchors, and quiet updates) is authoritative.
    if (entry.kind === "message" && entry.monologueNotice?.topicId) {
      return filterIdSet.has(entry.monologueNotice.topicId);
    }
    if (entry.kind === "attention" && entry.topicId) {
      return filterIdSet.has(entry.topicId);
    }
    if (entry.kind === "message" && entry.topicId) {
      return filterIdSet.has(entry.topicId);
    }
    const tid = threadIdOf(entry);
    if (tid) {
      if (filterThreadSet.has(tid)) return true;
      if (threadToTopic.has(tid)) return false;
    }
    // Never leak untagged Monologue notices, quiet updates, attention anchors, approvals, or wiki commits via coarse seq windows.
    if (
      entry.kind === "approval" ||
      entry.kind === "attention" ||
      entry.kind === "wiki_commit" ||
      (entry.kind === "message" &&
        (entry.visibility === "quiet" || entry.quiet === true || Boolean(entry.monologueNotice)))
    ) {
      return false;
    }
    return inFilterWindow(entry.seq);
  };

  /**
   * Returns true when an entry is explicitly assigned to a different Project
   * or explicitly cleared/undone, so `replies_to` pairing never drags it across Projects.
   */
  const cannotPullAcrossTopic = (candidate: LedgerEntry): boolean => {
    const tag = ledgerTags[candidate.seq];
    if (tag) {
      if (tag.undone || !tag.topicId) return true;
      return !filterIdSet.has(tag.topicId);
    }
    if (candidate.kind === "message" && candidate.topicId) {
      return !filterIdSet.has(candidate.topicId);
    }
    const tid = threadIdOf(candidate);
    if (tid && threadToTopic.has(tid) && !filterThreadSet.has(tid)) {
      return true;
    }
    return false;
  };

  /**
   * Topic Zoom never splits a human question from its untagged assistant reply
   * (or vice versa), while never pulling in messages tagged to another Project
   * or explicitly undone/untagged, and without any blanket cross-project time grace.
   */
  const selectFilteredEntries = (): readonly LedgerEntry[] => {
    if (!hasTopicFilter) return visibleOrdered;
    const keep = new Set<LedgerEntry>();
    for (const entry of visibleOrdered) {
      if (inFilter(entry)) keep.add(entry);
    }
    const repliesByTarget = new Map<string, LedgerEntry[]>();
    for (const entry of visibleOrdered) {
      if (entry.kind !== "message") continue;
      const ref = entry.refs.find((r) => r.relation === "replies_to");
      if (!ref) continue;
      const list = repliesByTarget.get(ref.target);
      if (list) list.push(entry);
      else repliesByTarget.set(ref.target, [entry]);
    }
    for (const entry of visibleOrdered) {
      if (!keep.has(entry) || entry.kind !== "message") continue;
      if (entry.role === "assistant") {
        const ref = entry.refs.find((r) => r.relation === "replies_to");
        const target = ref ? entryById.get(ref.target) : undefined;
        if (
          target &&
          target.kind === "message" &&
          target.role === "human" &&
          !cannotPullAcrossTopic(target)
        ) {
          keep.add(target);
        }
      } else {
        for (const reply of repliesByTarget.get(entry.id) ?? []) {
          if (
            reply.kind === "message" &&
            reply.role === "assistant" &&
            !cannotPullAcrossTopic(reply)
          ) {
            keep.add(reply);
          }
        }
      }
    }
    return visibleOrdered.filter((entry) => keep.has(entry));
  };

  // Chapters open at the first entry at or after each topic anchor.
  const chapterQueue = topics
    .filter((t) => typeof t.ledgerSeq === "number")
    .sort((a, b) => (a.ledgerSeq ?? 0) - (b.ledgerSeq ?? 0));
  let chapterIdx = 0;

  // Compute unread boundary index in `filteredEntries`:
  // - When `sinceYouLeftSeq` is a number, use the persisted server watermark verbatim.
  // - When `sinceYouLeftSeq === null`, the server reports caught up (suppress divider).
  // - When `sinceYouLeftSeq === undefined` (older daemon), fall back to local `lastSeenSeq` / idle gap.
  const filteredEntries = hasTopicFilter ? selectFilteredEntries() : visibleOrdered;
  const keepSet = useSeams ? new Set<LedgerEntry>(filteredEntries) : null;
  const iterEntries: readonly LedgerEntry[] = useSeams ? visibleOrdered : filteredEntries;
  let unreadBoundarySeq: number | null = null;
  let unreadCount = 0;
  let unreadAfterSeq = 0;
  let unreadFromServer = false;

  if (!hasTopicFilter && filteredEntries.length > 0) {
    if (typeof sinceYouLeftSeq === "number") {
      const firstUnseenIdx = filteredEntries.findIndex((e) => e.seq > sinceYouLeftSeq);
      if (firstUnseenIdx >= 0) {
        unreadBoundarySeq = filteredEntries[firstUnseenIdx]?.seq ?? null;
        unreadCount = filteredEntries.length - firstUnseenIdx;
        unreadAfterSeq = sinceYouLeftSeq;
        unreadFromServer = true;
      }
    } else if (sinceYouLeftSeq === undefined && filteredEntries.length > 1) {
      if (lastSeenSeq !== undefined && lastSeenSeq > 0) {
        const firstUnseenIdx = filteredEntries.findIndex((e) => e.seq > lastSeenSeq);
        if (firstUnseenIdx > 0) {
          unreadBoundarySeq = filteredEntries[firstUnseenIdx]?.seq ?? null;
          unreadCount = filteredEntries.length - firstUnseenIdx;
          unreadAfterSeq = lastSeenSeq;
        }
      } else if (lastSeenSeq === undefined) {
        // Fallback: detect most recent >30m idle gap near the tail when no lastSeenSeq is provided.
        const lastEntry = filteredEntries[filteredEntries.length - 1];
        let curMs = lastEntry ? Date.parse(lastEntry.createdAt) : Number.NaN;
        for (let i = filteredEntries.length - 1; i >= 1; i--) {
          const cur = filteredEntries[i];
          const prev = filteredEntries[i - 1];
          if (!cur || !prev) continue;
          const prevMs = Date.parse(prev.createdAt);
          if (curMs - prevMs > IDLE_GAP_MS) {
            unreadBoundarySeq = cur.seq;
            unreadCount = filteredEntries.length - i;
            unreadAfterSeq = prev.seq;
            break;
          }
          curMs = prevMs;
        }
      }
    }
  }

  const items: TimelineItem[] = [];
  const seenApprovals = new Set<string>();
  const workerByThreadId = new Map<string, ItemOf<"worker">>();
  let lastDayIsoPrefix = "";
  let lastDay = "";
  let lastMessageTopicId: string | undefined;
  let unreadInserted = false;
  // Adjacency tracking for smart reply tethers: an assistant reply stays quiet
  // only when its `replies_to` target is the immediately preceding visible message.
  let lastMessageEntryId: string | undefined;
  let nonMessageSinceLastMessage = false;

  let hiddenRun: LedgerEntry[] = [];
  const flushHiddenRun = (nextAnchorAt: string) => {
    if (!hiddenRun.length) return;
    const first = hiddenRun[0] as LedgerEntry;
    const last = hiddenRun[hiddenRun.length - 1] as LedgerEntry;
    const seamKey = `seam:${first.seq}-${last.seq}`;
    const isExpanded = expandedSeams[seamKey] === true;
    const names: string[] = [];
    const seenNames = new Set<string>();
    for (const h of hiddenRun) {
      const t = resolveTopic(h);
      if (t && !seenNames.has(t.title)) {
        seenNames.add(t.title);
        names.push(t.title);
        if (names.length >= 3) break;
      }
    }
    const topicNames = names.join(", ");
    items.push({
      type: "seam",
      key: seamKey,
      seamKey,
      seq: first.seq,
      at: first.createdAt || nextAnchorAt,
      count: hiddenRun.length,
      topicNames,
      expanded: isExpanded,
    });
    const toEmit = isExpanded ? hiddenRun : [];
    hiddenRun = [];
    for (const h of toEmit) {
      emitEntry(h);
    }
  };

  const emitEntry = (entry: LedgerEntry) => {
    if (entry.kind !== "message") nonMessageSinceLastMessage = true;

    const isOperationalEntry =
      entry.kind === "wiki_commit" ||
      (entry.kind === "thread_fork" && !threads[entry.threadId]?.interactive) ||
      entry.kind === "thread_land" ||
      entry.kind === "thread_discard";

    const chapterPending =
      chapterIdx < chapterQueue.length && (chapterQueue[chapterIdx]?.ledgerSeq ?? 0) <= entry.seq;
    const dayChanging = lastDayIsoPrefix === "" || !entry.createdAt.startsWith(lastDayIsoPrefix);
    const isoPrefix = dayChanging ? entry.createdAt.slice(0, 10) : lastDayIsoPrefix;
    const unreadPending =
      !unreadInserted && unreadBoundarySeq !== null && entry.seq >= unreadBoundarySeq;

    let mergedAssistantTools: LedgerToolCall[] | undefined;
    if (
      activityBuffer.length > 0 &&
      !chapterPending &&
      !dayChanging &&
      !unreadPending &&
      entry.kind === "message" &&
      entry.role === "assistant" &&
      !entry.monologueNotice &&
      entry.visibility !== "quiet" &&
      entry.quiet !== true &&
      ledgerTags[entry.seq]?.reason !== "quiet_update"
    ) {
      const trace = entry as LedgerEntry & MessageTraceFields;
      if (trace.toolCalls?.length) {
        const absorbed = absorbActivityBufferIntoToolCalls(
          trace.toolCalls,
          activityBuffer,
          threads,
        );
        if (absorbed.absorbedCount > 0) {
          mergedAssistantTools = absorbed.mergedTools;
          activityBuffer = absorbed.remaining;
          // Remove absorbed worker IDs so later thread_land/thread_discard events
          // emit their own visible rows instead of mutating an orphaned item.
          for (const tid of absorbed.absorbedThreadIds) {
            workerByThreadId.delete(tid);
          }
        }
      }
    }

    if (chapterPending || dayChanging || unreadPending || !isOperationalEntry) {
      flushActivityBuffer();
    } else if (isOperationalEntry) {
      // Collapse adjacent monologue entries before appending a non-monologue operational item.
      flushMonologueBuffer();
    }

    while (
      chapterIdx < chapterQueue.length &&
      (chapterQueue[chapterIdx]?.ledgerSeq ?? 0) <= entry.seq
    ) {
      const topic = chapterQueue[chapterIdx++] as Topic;
      if (!hasTopicFilter || filterIdSet.has(topic.id)) {
        items.push({
          type: "chapter",
          key: `ch-${topic.id}`,
          at: entry.createdAt,
          topic,
          seq: entry.seq,
        });
      }
    }

    // Fast day boundary check: only compute dayLabel when date prefix changes.
    if (isoPrefix !== lastDayIsoPrefix) {
      lastDayIsoPrefix = isoPrefix;
      const day = dayLabel(entry.createdAt, now);
      if (day && day !== lastDay) {
        items.push({ type: "day", key: `day-${entry.seq}`, at: entry.createdAt, label: day });
        lastDay = day;
      }
    }

    if (!unreadInserted && unreadBoundarySeq !== null && entry.seq >= unreadBoundarySeq) {
      unreadInserted = true;
      items.push({
        type: "unread",
        key: "unread-boundary",
        at: entry.createdAt,
        seq: entry.seq,
        label: unreadFromServer ? "New since you left" : "Unread",
        count: unreadCount,
        afterSeq: unreadAfterSeq,
        ...(unreadFromServer ? { fromServerWatermark: true } : {}),
      });
    }

    const baseKey = `e-${entry.seq}`;
    const baseTimeLabel = clockTime(entry.createdAt);

    switch (entry.kind) {
      case "message": {
        const tag = ledgerTags[entry.seq];
        const topic = resolveTopic(entry);
        if (entry.monologueNotice) {
          items.push({
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "attention_anchor",
            attentionId: entry.monologueNotice.noticeId,
            attentionKind: "notice",
            status: "resolved",
            ...(entry.monologueNotice.tier === 3 || entry.monologueNotice.severity === "urgent"
              ? { urgent: true }
              : {}),
            summary: entry.monologueNotice.title,
            resolution:
              entry.monologueNotice.kind === "loop_halted"
                ? "Halted"
                : entry.monologueNotice.kind === "deadline"
                  ? "Deadline"
                  : "Logged",
          });
          break;
        }
        const isQuietUpdate =
          entry.visibility === "quiet" || entry.quiet === true || tag?.reason === "quiet_update";
        if (isQuietUpdate) {
          items.push({
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "quiet_update",
            entryId: entry.id,
            text: entry.text,
            actor: entry.actor,
            ...(topic
              ? { topicId: topic.id, topicTitle: topic.title }
              : !tag && entry.topicId
                ? { topicId: entry.topicId }
                : {}),
          });
          break;
        }
        const isHuman = entry.role === "human";
        const replyTargetId =
          entry.replyToEntryId ?? entry.refs.find((r) => r.relation === "replies_to")?.target;
        const replyTarget = replyTargetId ? entryById.get(replyTargetId) : undefined;
        // fkd attaches an automatic `replies_to` ref on every assistant turn; stay quiet
        // when the target is the immediately preceding visible message. Surface a tether
        // for explicit quotedText, deliberate human replies, or assistant replies whose
        // target is separated by a worker status update or another message.
        const adjacentToTarget =
          Boolean(replyTargetId) &&
          replyTargetId === lastMessageEntryId &&
          !nonMessageSinceLastMessage;
        const interleavedAssistant =
          !isHuman &&
          (entry.concurrentFork === true ||
            (Boolean(replyTargetId) &&
              replyTarget?.kind === "message" &&
              replyTarget.role === "human" &&
              replyTargetId !== lastMessageEntryId));
        const inlineQuotes = isHuman && hasInlineSerializedQuotes(entry.text);
        const showReplyTether =
          !inlineQuotes &&
          (Boolean(entry.quotedText) ||
            interleavedAssistant ||
            (isHuman ? Boolean(replyTargetId) : Boolean(replyTargetId) && !adjacentToTarget));
        const replyPreview = showReplyTether
          ? entry.quotedText ||
            (interleavedAssistant && replyTarget?.kind === "message"
              ? plainTruncate(replyTarget.text, 88)
              : previewForEntry(replyTarget))
          : undefined;
        const hasRoutingChip = Boolean(tag && !tag.undone && tag.routing === "auto_fork");
        const isTopicClusterStart = Boolean(topic && topic.id !== lastMessageTopicId);
        const isExplicitTag = Boolean(tag && !tag.undone && tag.topicId);
        if (topic) lastMessageTopicId = topic.id;

        if (isHuman) {
          const item: ItemOf<"user"> = {
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "user",
            entryId: entry.id,
            text: entry.text,
          };
          if (showReplyTether && replyTargetId) item.replyToEntryId = replyTargetId;
          if (showReplyTether && replyTarget) item.replyToSeq = replyTarget.seq;
          if (entry.quotedText) item.quotedText = entry.quotedText;
          if (replyPreview) item.replyPreview = replyPreview;
          if (topic) {
            item.topicId = topic.id;
            item.topicTitle = topic.title;
            if (isTopicClusterStart || isExplicitTag || hasRoutingChip) item.showTopicPill = true;
          }
          if (tag) item.tag = tag;
          if (entry.attachmentBlobs?.length) item.attachmentBlobs = entry.attachmentBlobs;
          items.push(item);
        } else {
          const trace = entry as LedgerEntry & MessageTraceFields;
          const rawTools = mergedAssistantTools ?? trace.toolCalls;
          // Never leak internal `role === "reviewer"` tool calls into Main Chat or counts.
          let finalToolCalls: readonly LedgerToolCall[] | undefined;
          if (rawTools?.length) {
            let dropped = false;
            for (let ti = 0; ti < rawTools.length; ti++) {
              const tc = rawTools[ti]!;
              if (tc.role === "reviewer" || (tc.threadId && reviewerThreadIds.has(tc.threadId))) {
                dropped = true;
                break;
              }
            }
            finalToolCalls = dropped
              ? rawTools.filter(
                  (tc) =>
                    tc.role !== "reviewer" && !(tc.threadId && reviewerThreadIds.has(tc.threadId)),
                )
              : rawTools;
          }
          const item: ItemOf<"assistant"> = {
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "assistant",
            entryId: entry.id,
            text: cleanAssistantDisplayText(entry.text),
          };
          if (showReplyTether && replyTargetId) item.replyToEntryId = replyTargetId;
          if (showReplyTether && replyTarget) item.replyToSeq = replyTarget.seq;
          if (entry.quotedText) item.quotedText = entry.quotedText;
          if (replyPreview) item.replyPreview = replyPreview;
          if (interleavedAssistant) item.concurrentReply = true;
          if (topic) {
            item.topicId = topic.id;
            item.topicTitle = topic.title;
            if (isTopicClusterStart || isExplicitTag || hasRoutingChip) item.showTopicPill = true;
          }
          if (tag) item.tag = tag;
          if (entry.model) item.model = entry.model;
          if (entry.provider) item.provider = entry.provider;
          if (finalToolCalls?.length) item.toolCalls = finalToolCalls;
          if (trace.traceRef) item.traceRef = trace.traceRef;
          items.push(item);
        }
        lastMessageEntryId = entry.id;
        nonMessageSinceLastMessage = false;
        break;
      }
      case "thread_fork": {
        const thread = threads[entry.threadId];
        if (thread?.interactive)
          items.push({
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "branch",
            threadId: entry.threadId,
            title: entry.title,
            goal: entry.goal,
          });
        else {
          const workerItem: ItemOf<"worker"> = {
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "worker",
            threadId: entry.threadId,
            title: entry.title,
            goal: entry.goal,
            role: entry.role,
            provider: entry.provider,
          };
          if (entry.model) workerItem.model = entry.model;
          workerByThreadId.set(entry.threadId, workerItem);
          activityBuffer.push(workerItem);
        }
        break;
      }
      case "thread_land": {
        const existing = workerByThreadId.get(entry.threadId);
        if (existing) {
          existing.outcome = "landed";
          existing.outcomeSummary = entry.summary;
          existing.outcomeAt = entry.createdAt;
          existing.outcomeSeq = entry.seq;
          existing.outcomeTimeLabel = baseTimeLabel;
        } else {
          activityBuffer.push({
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "land",
            threadId: entry.threadId,
            title: threads[entry.threadId]?.title ?? entry.threadId,
            summary: entry.summary,
          });
        }
        break;
      }
      case "thread_discard": {
        const existing = workerByThreadId.get(entry.threadId);
        if (existing) {
          existing.outcome = "discarded";
          existing.outcomeSummary = entry.reason;
          existing.outcomeAt = entry.createdAt;
          existing.outcomeSeq = entry.seq;
          existing.outcomeTimeLabel = baseTimeLabel;
        } else {
          activityBuffer.push({
            key: baseKey,
            seq: entry.seq,
            at: entry.createdAt,
            timeLabel: baseTimeLabel,
            type: "discard",
            threadId: entry.threadId,
            title: threads[entry.threadId]?.title ?? entry.threadId,
            reason: entry.reason,
          });
        }
        break;
      }
      case "approval": {
        if (seenApprovals.has(entry.approvalId)) break;
        seenApprovals.add(entry.approvalId);
        const final = approvalFinal.get(entry.approvalId) ?? entry;
        const item: ItemOf<"approval"> = {
          key: baseKey,
          seq: entry.seq,
          at: entry.createdAt,
          timeLabel: baseTimeLabel,
          type: "approval",
          approvalId: entry.approvalId,
          source: entry.source,
          summary: entry.summary,
          status: final.status,
        };
        if (final.decision) item.decision = final.decision;
        items.push(item);
        break;
      }
      case "attention": {
        const first = attentionFirst.get(entry.attentionId);
        if (!first || first.seq !== entry.seq) break; // one anchor per item, at original creation event
        const final = attentionFinal.get(entry.attentionId) ?? entry;
        const item: ItemOf<"attention_anchor"> = {
          key: baseKey,
          seq: entry.seq,
          at: entry.createdAt,
          timeLabel: baseTimeLabel,
          type: "attention_anchor",
          attentionId: entry.attentionId,
          attentionKind: first.attentionKind,
          status: final.status,
          summary: final.summary || first.summary,
        };
        if (final.urgent ?? first.urgent) item.urgent = true;
        if (final.resolution) item.resolution = final.resolution;
        items.push(item);
        break;
      }
      case "wiki_commit": {
        const item: ItemOf<"wiki"> = {
          key: baseKey,
          seq: entry.seq,
          at: entry.createdAt,
          timeLabel: baseTimeLabel,
          type: "wiki",
          paths: entry.paths,
          commit: entry.gitCommit,
        };
        if (entry.proposalId) item.proposalId = entry.proposalId;
        activityBuffer.push(item);
        break;
      }
      case "segment_sealed": {
        const item: ItemOf<"session"> = {
          key: baseKey,
          seq: entry.seq,
          at: entry.createdAt,
          timeLabel: baseTimeLabel,
          type: "session",
          provider: entry.provider,
          reason: entry.reason,
        };
        if (entry.model) item.model = entry.model;
        items.push(item);
        break;
      }
      default:
        break;
    }
  };

  if (useSeams && keepSet) {
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i] as LedgerEntry;
      if (isReviewerEntry(entry) || isSilentEntry(entry)) continue;
      if (isMonologueEntry(entry)) {
        if (!hasTopicFilter) bufferMonologueEntry(entry);
        continue;
      }
      if (keepSet.has(entry)) {
        if (hiddenRun.length > 0) {
          flushActivityBuffer();
          flushHiddenRun(entry.createdAt);
        }
        emitEntry(entry);
      } else {
        flushActivityBuffer();
        hiddenRun.push(entry);
      }
    }
    flushActivityBuffer();
    flushHiddenRun(iterEntries[iterEntries.length - 1]?.createdAt ?? now.toISOString());
  } else if (!hasTopicFilter) {
    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i] as LedgerEntry;
      if (isReviewerEntry(entry) || isSilentEntry(entry)) continue;
      if (isMonologueEntry(entry)) {
        bufferMonologueEntry(entry);
        continue;
      }
      emitEntry(entry);
    }
    flushActivityBuffer();
  } else {
    for (let i = 0; i < iterEntries.length; i++) {
      emitEntry(iterEntries[i] as LedgerEntry);
    }
    flushActivityBuffer();
  }
  return items;
}

/** A Branch transcript from its thread log, merging tool calls with their results. */
export function buildThreadTimeline(
  events: readonly ThreadEvent[],
  now = new Date(),
): TimelineItem[] {
  const items: TimelineItem[] = [];
  const tools = new Map<string, ItemOf<"tool">>();
  const workerByThreadId = new Map<string, ItemOf<"worker">>();
  let lastDayIsoPrefix = "";
  let lastDay = "";
  const ordered = isAscendingSeq(events) ? events : [...events].sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < ordered.length; i++) {
    const event = ordered[i] as ThreadEvent;
    const isoPrefix = event.ts.slice(0, 10);
    if (isoPrefix !== lastDayIsoPrefix) {
      lastDayIsoPrefix = isoPrefix;
      const day = dayLabel(event.ts, now);
      if (day && day !== lastDay) {
        items.push({ type: "day", key: `tday-${event.seq}`, at: event.ts, label: day });
        lastDay = day;
      }
    }
    const base: Base = {
      key: `t-${event.seq}`,
      seq: event.seq,
      at: event.ts,
      timeLabel: clockTime(event.ts),
    };
    switch (event.kind) {
      case "message":
        if (event.actor === "assistant")
          items.push({ ...base, type: "assistant", text: cleanAssistantDisplayText(event.text) });
        else if (event.actor !== "system")
          items.push({ ...base, type: "user", text: event.text, actor: event.actor });
        break;
      case "thinking":
        items.push({ ...base, type: "thinking", text: event.text });
        break;
      case "tool_call": {
        const item: ItemOf<"tool"> = {
          ...base,
          type: "tool",
          callId: event.callId,
          tool: event.tool,
          input: event.input,
          status: "pending",
        };
        tools.set(event.callId, item);
        items.push(item);
        break;
      }
      case "tool_result": {
        const call = tools.get(event.callId);
        const patch = {
          status: event.ok ? ("success" as const) : ("error" as const),
          summary: event.summary,
          ...(event.output !== undefined ? { output: event.output } : {}),
        };
        if (call) Object.assign(call, patch);
        else
          items.push({
            ...base,
            type: "tool",
            callId: event.callId,
            tool: event.tool,
            input: undefined,
            ...patch,
          });
        break;
      }
      case "thread_fork": {
        const workerItem: ItemOf<"worker"> = {
          ...base,
          type: "worker",
          threadId: event.childId,
          title: event.title,
          goal: event.goal,
          role: event.role,
        };
        workerByThreadId.set(event.childId, workerItem);
        items.push(workerItem);
        break;
      }
      case "thread_land": {
        const existing = workerByThreadId.get(event.childId);
        if (existing) {
          existing.outcome = "landed";
          existing.outcomeSummary = event.summary;
          existing.outcomeAt = event.ts;
          existing.outcomeSeq = event.seq;
          existing.outcomeTimeLabel = base.timeLabel;
        } else {
          items.push({
            ...base,
            type: "land",
            threadId: event.childId,
            title: event.childId,
            summary: event.summary,
          });
        }
        break;
      }
      case "approval":
        items.push({
          ...base,
          type: "approval",
          approvalId: event.approvalId,
          source: "provider",
          summary: event.summary,
          status: event.status,
        });
        break;
      case "error":
        items.push({ ...base, type: "error", message: event.message });
        break;
      default:
        break;
    }
  }
  return items;
}

/** Extracts ordered day dividers from a timeline for the sticky day pill & date picker. */
export function extractDayAnchors(items: readonly TimelineItem[]): DayAnchor[] {
  const anchors: DayAnchor[] = [];
  let current: DayAnchor | null = null;
  for (const item of items) {
    if (item.type === "day") {
      current = { key: item.key, label: item.label, at: item.at, count: 0 };
      anchors.push(current);
    } else if (
      current &&
      item.type !== "chapter" &&
      item.type !== "unread" &&
      item.type !== "thinking" &&
      item.type !== "tool"
    ) {
      current.count += 1;
    }
  }
  return anchors;
}

/** Inline Cmd+F matcher over loaded timeline items with scope filtering. */
export function searchTimelineItems(
  items: readonly TimelineItem[],
  query: string,
  scope: FindScope = "all",
): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const matches: string[] = [];
  for (const item of items) {
    if (item.type === "day" || item.type === "chapter" || item.type === "unread") continue;
    if (scope === "messages" && item.type !== "user" && item.type !== "assistant") continue;
    if (
      scope === "workers" &&
      item.type !== "worker" &&
      item.type !== "branch" &&
      item.type !== "land" &&
      item.type !== "discard" &&
      !(
        item.type === "activity_group" &&
        item.entries.some((e) => e.type === "worker" || e.type === "land" || e.type === "discard")
      )
    ) {
      continue;
    }
    if (scope === "pages") {
      const hasPageOrWiki =
        item.type === "wiki" ||
        (item.type === "activity_group" && item.entries.some((e) => e.type === "wiki")) ||
        ((item.type === "user" || item.type === "assistant") &&
          extractArtifacts(item.text, 8).length > 0);
      if (!hasPageOrWiki) continue;
    }

    let haystack = "";
    switch (item.type) {
      case "user":
      case "assistant":
        haystack = `${item.text} ${item.quotedText ?? ""} ${item.topicTitle ?? ""}`;
        break;
      case "worker":
        haystack = `${item.title} ${item.goal} ${item.outcomeSummary ?? ""}`;
        break;
      case "branch":
        haystack = `${item.title} ${item.goal}`;
        break;
      case "land":
        haystack = `${item.title} ${item.summary}`;
        break;
      case "discard":
        haystack = `${item.title} ${item.reason}`;
        break;
      case "approval":
        haystack = `${item.summary} ${item.decision ?? ""}`;
        break;
      case "wiki":
        haystack = `${item.paths.join(" ")} ${item.commit}`;
        break;
      case "activity_group": {
        const scopedEntries =
          scope === "workers"
            ? item.entries.filter(
                (sub) => sub.type === "worker" || sub.type === "land" || sub.type === "discard",
              )
            : scope === "pages"
              ? item.entries.filter((sub) => sub.type === "wiki")
              : item.entries;
        haystack = scopedEntries
          .map((sub) => {
            switch (sub.type) {
              case "worker":
                return `${sub.title} ${sub.goal} ${sub.outcomeSummary ?? ""}`;
              case "land":
                return `${sub.title} ${sub.summary}`;
              case "discard":
                return `${sub.title} ${sub.reason}`;
              case "wiki":
                return `${sub.paths.join(" ")} ${sub.commit}`;
              case "monologue":
                return `monologue ${sub.entries.map((e) => e.title).join(" ")}`;
              default:
                return "";
            }
          })
          .join(" ");
        break;
      }
      case "tool":
        haystack = `${item.tool} ${item.summary ?? ""}`;
        break;
      case "error":
        haystack = item.message;
        break;
      default:
        break;
    }
    if (haystack.toLowerCase().includes(q)) {
      matches.push(item.key);
    }
  }
  return matches;
}

// ----- artifacts ----------------------------------------------------------------

export type ArtifactRef =
  { kind: "page"; id: string } | { kind: "design"; id: string } | { kind: "wiki"; path: string };

export function extractArtifacts(text: string, max = 4): ArtifactRef[] {
  const out: ArtifactRef[] = [];
  const seen = new Set<string>();
  const push = (ref: ArtifactRef, key: string) => {
    if (seen.has(key) || out.length >= max) return;
    seen.add(key);
    out.push(ref);
  };
  for (const m of text.matchAll(/\b(pg_[A-Za-z0-9_-]{6,})\b/g))
    push({ kind: "page", id: m[1] as string }, m[1] as string);
  for (const m of text.matchAll(/\b(dsn_[A-Za-z0-9_-]{4,})\b/g))
    push({ kind: "design", id: m[1] as string }, m[1] as string);
  for (const m of text.matchAll(
    /(?<![\w/.])(\/(?:root|projects|domains|skills|roles)(?:\/[\w.-]+)*\.md)\b/g,
  ))
    push({ kind: "wiki", path: m[1] as string }, m[1] as string);
  return out;
}

/** Pending approvals keyed by id, for quick lookup while rendering. */
export function approvalIndex(approvals: readonly ApprovalRecord[]): Map<string, ApprovalRecord> {
  return new Map(approvals.map((a) => [a.id, a]));
}
