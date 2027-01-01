import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  EyeOff,
  FileText,
  LayoutGrid,
  MessageSquare,
  Search,
} from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import {
  data,
  designsCacheStore,
  effectiveTopicFilters,
  jumpToSeq,
  openArtifact,
  openThreadTab,
  openWiki,
  pagesCacheStore,
  setMainViewMode,
  ui,
} from "../lib/app";
import {
  coalesceWikiCommits,
  computeLedgerSummaryHash,
  extractSummaryBullets,
  humanWikiLabel,
  isMonologueOrigin,
  isMonologueTitleFallback,
  isMonologueWikiCommit,
  type LedgerItemSummary,
  type LedgerSummarySourceInput,
  resolveReviewerHostThread,
  summarizeLedgerItemDeterministic,
} from "../lib/core";
import { ledgerFullTimestamp, ledgerTimestamp, relativeTime } from "../lib/format";
import { useStore } from "../lib/store";
import {
  type DesignSummary,
  type LedgerEntry,
  type PageSummary,
  RUNNING_STATUSES,
  type ThreadRecord,
  type Topic,
} from "../lib/types";
import { ActionButton, Row, StatusDot, Text, UnderlineTabs } from "../ui";

export type LedgerFilter = "all" | "active" | "decisions" | "monologue";

export interface LedgerFilterOptions {
  hideMonologue?: boolean;
}

export interface LedgerStatusMeta {
  label: string;
  tone: "success" | "warning" | "info" | "muted" | "danger";
  tooltip?: string;
}

export interface LedgerEventDisplay {
  headline: string;
  preview: string;
}

const LEDGER_VISIBLE_STEP = 80;

const FILTER_TABS = [
  { id: "all", label: "All" },
  { id: "active", label: "Active" },
  { id: "decisions", label: "Decisions" },
  { id: "monologue", label: "Monologue" },
] as const;

const LEDGER_GRID_COLS =
  "grid-cols-[14px_92px_84px_minmax(0,1fr)] @[680px]:grid-cols-[14px_118px_98px_116px_minmax(0,1fr)] @[1020px]:grid-cols-[14px_122px_102px_144px_minmax(0,1fr)]";

const GENERIC_THREAD_SUMMARIES = new Set([
  "working",
  "running",
  "completed",
  "ready to land",
  "discarded",
  "failed",
  "paused",
  "interrupted",
  "waiting for approval",
  "waiting for your input",
  "waiting on child workers",
]);

const GENERIC_APPROVAL_SUMMARIES = new Set(["waiting for your decision", "approval needed"]);

const BRACKET_TAG_RE = /^\[([a-z0-9][a-z0-9._:/-]{0,48})\]\s+([\s\S]+)$/i;

export interface WorkTreeChildItem {
  id: string;
  title: string;
  summary: string;
  bullets: string[];
  recap?: string;
  tone: "success" | "warning" | "info" | "muted";
  timestamp: string;
  threadId?: string;
  role: string;
  status: string;
  discarded: boolean;
  isReview: boolean;
  isMonologue?: boolean;
}

export interface WorkTreeWikiPage {
  path: string;
  label: string;
}

export interface WorkTreeItem {
  id: string;
  section: "active" | "today" | "yesterday" | "earlier";
  title: string;
  summary: string;
  bullets: string[];
  recap?: string;
  rawDetail?: string;
  statusLabel?: string;
  rollupLabel?: string;
  tone: "success" | "warning" | "info" | "muted";
  isMonologue?: boolean;
  isReview?: boolean;
  projectLabel?: string;
  timestamp: string;
  timestampMs: number;
  kind: "thread" | "approval" | "quiet" | "wiki";
  ledgerSeq?: number;
  threadId?: string;
  haystack: string;
  children: WorkTreeChildItem[];
  discardedChildren: WorkTreeChildItem[];
  wikiPages: WorkTreeWikiPage[];
  pageIds: string[];
  designIds: string[];
}

function dayBucketFromMs(
  ms: number,
  startTodayMs: number,
  startYesterdayMs: number,
): "today" | "yesterday" | "earlier" {
  if (!Number.isFinite(ms)) return "today";
  if (ms >= startTodayMs) return "today";
  if (ms >= startYesterdayMs) return "yesterday";
  return "earlier";
}

function normalizeForCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function isTruncatedText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.endsWith("…") || trimmed.endsWith("...");
}

function startOfLocalDayMs(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function msUntilNextLocalMidnight(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 1).getTime();
  return Math.max(1_000, next - nowMs);
}

function cleanInlineText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Maps a work item into a single aligned `STATUS` column cell (dot + concise label). */
export function resolveLedgerStatusMeta(item: WorkTreeItem): LedgerStatusMeta {
  if (item.kind === "approval") {
    return { label: "Decision", tone: "warning", tooltip: "Waiting for your decision" };
  }
  if (item.statusLabel === "Failed") {
    return {
      label: "Failed",
      tone: "danger",
      ...(item.isMonologue ? { tooltip: "Failed · Monologue" } : {}),
    };
  }
  if (item.statusLabel === "Needs approval") {
    return {
      label: "Approval",
      tone: "warning",
      ...(item.isMonologue ? { tooltip: "Needs approval · Monologue" } : {}),
    };
  }
  if (item.statusLabel === "Needs input") {
    return {
      label: "Input",
      tone: "warning",
      ...(item.isMonologue ? { tooltip: "Needs input · Monologue" } : {}),
    };
  }
  if (item.statusLabel === "Ready to land") {
    return {
      label: "Ready",
      tone: "warning",
      ...(item.isMonologue ? { tooltip: "Ready to land · Monologue" } : {}),
    };
  }
  if (item.isMonologue) {
    if (item.section === "active") {
      return { label: "Monologue", tone: "success", tooltip: "Running · Monologue" };
    }
    if (item.statusLabel === "Discarded") {
      return { label: "Monologue", tone: "muted", tooltip: "Discarded · Monologue" };
    }
    if (item.kind === "wiki") {
      return { label: "Monologue", tone: "muted", tooltip: "Wiki update · Monologue" };
    }
    return { label: "Monologue", tone: "info", tooltip: "Internal monologue" };
  }
  if (item.isReview) {
    return { label: "Review", tone: item.tone, tooltip: "Review thread" };
  }
  if (item.kind === "wiki") {
    return { label: "Wiki", tone: "muted", tooltip: "Wiki update" };
  }
  if (item.section === "active") {
    return { label: "Running", tone: "success", tooltip: "Running" };
  }
  if (item.statusLabel === "Discarded") {
    return { label: "Discarded", tone: "muted", tooltip: "Discarded" };
  }
  if (item.kind === "quiet") {
    return { label: "Update", tone: "info", tooltip: "Quiet update" };
  }
  return { label: "Landed", tone: "info", tooltip: "Completed" };
}

function stripTrailingPeriod(text: string): string {
  return text.replace(/\.$/, "").trim();
}

function isRedundantPreview(
  candidate: string,
  headline: string,
  kind: WorkTreeItem["kind"],
): boolean {
  const normCand = normalizeForCompare(candidate);
  if (!normCand) return true;
  if (kind === "thread" && GENERIC_THREAD_SUMMARIES.has(normCand)) return true;
  if (kind === "approval" && GENERIC_APPROVAL_SUMMARIES.has(normCand)) return true;
  const normHead = normalizeForCompare(headline);
  if (!normHead) return false;
  if (normCand === normHead) return true;
  // Only apply prefix suppression when the shorter string is genuinely truncated (ends with ellipsis).
  if (isTruncatedText(headline) && normHead.length >= 24 && normCand.startsWith(normHead)) {
    return true;
  }
  if (isTruncatedText(candidate) && normCand.length >= 24 && normHead.startsWith(normCand)) {
    return true;
  }
  return false;
}

/**
 * Extracts a concise, non-redundant headline + inline content preview so users
 * see what happened on every row without clicking to expand.
 */
export function resolveLedgerEventDisplay(item: WorkTreeItem): LedgerEventDisplay {
  const baseTitle = cleanInlineText(item.title) || "Event";
  const summaryClean = cleanInlineText(item.summary || "");

  // When STATUS already reads "Monologue", avoid repeating "Internal monologue" verbatim
  // on every row — surface the bracketed check tag (e.g. "chief-of-staff") or real outcome instead.
  if (item.isMonologue && isMonologueTitleFallback(baseTitle)) {
    const tagMatch = summaryClean ? BRACKET_TAG_RE.exec(summaryClean) : null;
    if (tagMatch?.[1] && tagMatch[2]) {
      return {
        headline: tagMatch[1],
        preview: cleanInlineText(tagMatch[2]),
      };
    }
    if (summaryClean && !isRedundantPreview(summaryClean, baseTitle, item.kind)) {
      return { headline: stripTrailingPeriod(summaryClean), preview: "" };
    }
    const bulletFallback = cleanInlineText(item.bullets[0] || item.recap || "");
    if (bulletFallback && !isRedundantPreview(bulletFallback, baseTitle, item.kind)) {
      return { headline: stripTrailingPeriod(bulletFallback), preview: "" };
    }
  }

  const candidates: string[] = [];
  if (summaryClean) candidates.push(summaryClean);
  if (item.bullets[0]) candidates.push(cleanInlineText(item.bullets[0]));
  if (item.recap) candidates.push(cleanInlineText(item.recap));
  if (item.kind === "wiki" && item.wikiPages.length > 0) {
    const labels = item.wikiPages.map((p) => p.label);
    const shown = labels.slice(0, 4).join(", ");
    candidates.push(labels.length > 4 ? `${shown} +${labels.length - 4} more` : shown);
  }
  if (item.kind === "approval" && item.rawDetail) {
    candidates.push(cleanInlineText(item.rawDetail));
  }

  for (const cand of candidates) {
    if (!isRedundantPreview(cand, baseTitle, item.kind)) {
      return { headline: baseTitle, preview: cand };
    }
  }

  return { headline: baseTitle, preview: "" };
}

function threadDotTone(
  status: string,
  sealedAt?: string,
): "success" | "warning" | "info" | "muted" {
  if (!sealedAt && RUNNING_STATUSES.includes(status as ThreadRecord["status"])) return "success";
  if (status === "failed") return "warning";
  if (status === "ready_to_land") return "warning";
  if (status === "landed") return "info";
  return "muted";
}

const DETERMINISTIC_CACHE_MAX = 1_024;
const deterministicSummaryCache = new Map<string, LedgerItemSummary>();

function getCachedDeterministicSummary(
  input: LedgerSummarySourceInput,
  nowIso: string,
): LedgerItemSummary {
  const cacheKey = `${input.key}\0${input.kind}\0${input.title ?? ""}\0${input.goal ?? ""}\0${input.outcome ?? ""}\0${input.status ?? ""}\0${input.role ?? ""}\0${input.body ?? ""}`;
  const hit = deterministicSummaryCache.get(cacheKey);
  if (hit) return hit;
  const computed = summarizeLedgerItemDeterministic(input, nowIso);
  if (deterministicSummaryCache.size >= DETERMINISTIC_CACHE_MAX) {
    const oldest = deterministicSummaryCache.keys().next().value;
    if (oldest !== undefined) deterministicSummaryCache.delete(oldest);
  }
  deterministicSummaryCache.set(cacheKey, computed);
  return computed;
}

function resolveItemSummary(
  input: LedgerSummarySourceInput,
  serverSummaries: Readonly<Record<string, LedgerItemSummary>>,
  hasServerSummaries: boolean,
  nowIso: string,
): LedgerItemSummary {
  if (hasServerSummaries) {
    const cached = serverSummaries[input.key];
    if (cached && cached.sourceHash === computeLedgerSummaryHash(input)) {
      return cached;
    }
  }
  return getCachedDeterministicSummary(input, nowIso);
}

function wouldCreateCycle(
  childId: string,
  hostId: string,
  parentByAttachedId: ReadonlyMap<string, string>,
): boolean {
  const visited = new Set<string>([childId]);
  let cur: string | undefined = hostId;
  while (cur) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = parentByAttachedId.get(cur);
  }
  return false;
}

function buildRollupLabel(
  activeChildren: readonly WorkTreeChildItem[],
  discardedChildren: readonly WorkTreeChildItem[],
): string | undefined {
  const reviews = activeChildren.filter((c) => c.isReview).length;
  const workers = activeChildren.length - reviews;
  const parts: string[] = [];
  if (workers > 0) parts.push(`${workers} ${workers === 1 ? "worker" : "workers"}`);
  if (reviews > 0) parts.push(`${reviews} ${reviews === 1 ? "review" : "reviews"}`);
  if (discardedChildren.length > 0) {
    parts.push(`${discardedChildren.length} prior`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

const PAGE_ID_REF_RE = /\b(pg_[A-Za-z0-9_-]{4,})\b/g;
const DESIGN_ID_REF_RE = /\b(dsn_[A-Za-z0-9_-]{4,})\b/g;

function indexArtifactsByThread(
  records: Readonly<Record<string, { id: string; threadId?: string; rootThreadId?: string }>>,
): Map<string, string[]> {
  const byThread = new Map<string, string[]>();
  const add = (owner: string | undefined, id: string): void => {
    if (!owner || owner === "main") return;
    let list = byThread.get(owner);
    if (!list) {
      list = [];
      byThread.set(owner, list);
    }
    if (!list.includes(id)) list.push(id);
  };
  for (const rec of Object.values(records)) {
    add(rec.threadId, rec.id);
    add(rec.rootThreadId, rec.id);
  }
  return byThread;
}

function collectExplicitArtifactIds(
  texts: readonly (string | undefined)[],
  refs: readonly { target: string }[] | undefined,
  pagesById: Readonly<Record<string, unknown>>,
  designsById: Readonly<Record<string, unknown>>,
  pageOut: Set<string>,
  designOut: Set<string>,
  hasPages: boolean,
  hasDesigns: boolean,
): void {
  if (!hasPages && !hasDesigns) return;
  if (refs) {
    for (const ref of refs) {
      if (hasPages && ref.target.startsWith("pg_") && ref.target in pagesById) {
        pageOut.add(ref.target);
      } else if (hasDesigns && ref.target.startsWith("dsn_") && ref.target in designsById) {
        designOut.add(ref.target);
      }
    }
  }
  for (const text of texts) {
    if (!text) continue;
    if (hasPages && text.includes("pg_")) {
      PAGE_ID_REF_RE.lastIndex = 0;
      let m = PAGE_ID_REF_RE.exec(text);
      while (m !== null) {
        const id = m[1]!;
        if (id in pagesById) pageOut.add(id);
        m = PAGE_ID_REF_RE.exec(text);
      }
    }
    if (hasDesigns && text.includes("dsn_")) {
      DESIGN_ID_REF_RE.lastIndex = 0;
      let m = DESIGN_ID_REF_RE.exec(text);
      while (m !== null) {
        const id = m[1]!;
        if (id in designsById) designOut.add(id);
        m = DESIGN_ID_REF_RE.exec(text);
      }
    }
  }
}

function resolveThreadArtifacts(
  thread: ThreadRecord,
  children: readonly ThreadRecord[],
  pagesByThread: ReadonlyMap<string, string[]>,
  designsByThread: ReadonlyMap<string, string[]>,
  pagesById: Readonly<Record<string, unknown>>,
  designsById: Readonly<Record<string, unknown>>,
  hasPages: boolean,
  hasDesigns: boolean,
): { pageIds: string[]; designIds: string[] } {
  if (!hasPages && !hasDesigns) return { pageIds: [], designIds: [] };
  const pageSet = new Set<string>();
  const designSet = new Set<string>();
  const addForThread = (tid: string): void => {
    const pList = pagesByThread.get(tid);
    if (pList) for (const pid of pList) pageSet.add(pid);
    const dList = designsByThread.get(tid);
    if (dList) for (const did of dList) designSet.add(did);
  };
  addForThread(thread.id);
  for (const child of children) addForThread(child.id);

  const texts: (string | undefined)[] = [
    thread.goal,
    thread.landSummary,
    thread.verification?.notes,
    ...children.flatMap((c) => [c.goal, c.landSummary, c.verification?.notes]),
  ];
  collectExplicitArtifactIds(
    texts,
    undefined,
    pagesById,
    designsById,
    pageSet,
    designSet,
    hasPages,
    hasDesigns,
  );
  return {
    pageIds: [...pageSet],
    designIds: [...designSet],
  };
}

/** Builds the grouped, summarized work tree once (decoupled from search query filtering). */
export function buildMainLedgerTreeBase(
  threads: Readonly<Record<string, ThreadRecord>>,
  ledger: readonly LedgerEntry[],
  topics: readonly Topic[],
  topicFilters: readonly string[],
  nowMs = Date.now(),
  serverSummaries: Readonly<Record<string, LedgerItemSummary>> = {},
  pagesById: Readonly<
    Record<string, Pick<PageSummary, "id" | "title" | "threadId" | "rootThreadId">>
  > = {},
  designsById: Readonly<
    Record<string, Pick<DesignSummary, "id" | "title" | "threadId" | "rootThreadId">>
  > = {},
): WorkTreeItem[] {
  const nowIso = new Date(nowMs).toISOString();
  const nowDate = new Date(nowMs);
  const startTodayMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const startYesterdayMs = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  ).getTime();

  const filterSet = new Set(topicFilters);
  const hasFilter = filterSet.size > 0;
  const topicById = new Map(topics.map((t) => [t.id, t]));
  const topicByThread = new Map<string, Topic>();
  const topicIdByThread = new Map<string, string>();
  for (const t of topics) {
    for (const tid of t.threadIds) {
      topicByThread.set(tid, t);
      topicIdByThread.set(tid, t.id);
    }
  }

  // Collapse approval lifecycle pairs and sealed thread events so stale records never stay active.
  const resolvedApprovalIds = new Set<string>();
  const sealedThreadIds = new Map<string, "landed" | "discarded">();
  for (const entry of ledger) {
    if (entry.kind === "approval" && entry.status !== "requested") {
      resolvedApprovalIds.add(entry.approvalId);
    } else if (entry.kind === "thread_land") {
      sealedThreadIds.set(entry.threadId, "landed");
    } else if (entry.kind === "thread_discard") {
      sealedThreadIds.set(entry.threadId, "discarded");
    }
  }

  const hasServerSummaries = Object.keys(serverSummaries).length > 0;
  const hasPages = Object.keys(pagesById).length > 0;
  const hasDesigns = Object.keys(designsById).length > 0;
  const pagesByThread = hasPages ? indexArtifactsByThread(pagesById) : new Map<string, string[]>();
  const designsByThread = hasDesigns
    ? indexArtifactsByThread(designsById)
    : new Map<string, string[]>();
  const allThreads = Object.values(threads);
  const forkOriginByThreadId = new Map<string, string>();
  for (const entry of ledger) {
    if (entry.kind === "thread_fork") {
      const entryOrigin = entry.origin?.trim();
      if (entryOrigin && !forkOriginByThreadId.has(entry.threadId)) {
        forkOriginByThreadId.set(entry.threadId, entryOrigin);
      }
    }
  }
  const monologueThreadIds = new Set<string>();
  for (const thr of allThreads) {
    const effectiveOrigin = thr.origin?.trim() || forkOriginByThreadId.get(thr.id) || "";
    const isMono = effectiveOrigin
      ? isMonologueOrigin(effectiveOrigin)
      : isMonologueTitleFallback(thr.title);
    if (isMono) monologueThreadIds.add(thr.id);
  }
  for (const entry of ledger) {
    if (entry.kind === "thread_fork") {
      const entryOrigin = entry.origin?.trim();
      const thrOrigin = threads[entry.threadId]?.origin?.trim();
      const resolvedOrigin = entryOrigin || thrOrigin;
      if (
        isMonologueOrigin(resolvedOrigin) ||
        (!resolvedOrigin && isMonologueTitleFallback(entry.title))
      ) {
        monologueThreadIds.add(entry.threadId);
      }
    }
  }
  const knownThreadIds = new Set<string>();
  const threadsById = new Map<string, ThreadRecord>();
  const topLevelCandidates: ThreadRecord[] = [];
  const threadTimeMs = new Map<string, number>();
  for (const thr of allThreads) {
    knownThreadIds.add(thr.id);
    threadsById.set(thr.id, thr);
    if (thr.parentId === "main") topLevelCandidates.push(thr);
    threadTimeMs.set(thr.id, Date.parse(thr.updatedAt || thr.createdAt) || 0);
  }
  const childrenByHost = new Map<string, ThreadRecord[]>();
  const attachedReviewerIds = new Set<string>();
  const parentByAttachedId = new Map<string, string>();

  for (const thr of allThreads) {
    if (thr.parentId !== "main" && knownThreadIds.has(thr.parentId)) {
      if (!wouldCreateCycle(thr.id, thr.parentId, parentByAttachedId)) {
        parentByAttachedId.set(thr.id, thr.parentId);
        const list = childrenByHost.get(thr.parentId) ?? [];
        list.push(thr);
        childrenByHost.set(thr.parentId, list);
      }
      continue;
    }
    if (thr.parentId === "main" && thr.role === "reviewer") {
      const hostId = resolveReviewerHostThread(
        thr,
        topLevelCandidates,
        knownThreadIds,
        topicIdByThread,
        parentByAttachedId,
        threadsById,
      );
      if (hostId && !wouldCreateCycle(thr.id, hostId, parentByAttachedId)) {
        parentByAttachedId.set(thr.id, hostId);
        attachedReviewerIds.add(thr.id);
        const list = childrenByHost.get(hostId) ?? [];
        list.push(thr);
        childrenByHost.set(hostId, list);
      }
    }
  }

  const items: WorkTreeItem[] = [];

  for (const thr of topLevelCandidates) {
    if (attachedReviewerIds.has(thr.id)) continue;
    const topic = topicByThread.get(thr.id);
    if (hasFilter && (!topic || !filterSet.has(topic.id))) continue;

    const ledgerSeal = sealedThreadIds.get(thr.id);
    const effectiveStatus = ledgerSeal ?? thr.status;
    const isSealed = Boolean(thr.sealedAt) || Boolean(ledgerSeal);
    const isRunning =
      !isSealed && RUNNING_STATUSES.includes(effectiveStatus as ThreadRecord["status"]);
    const isReadyToLand = !isSealed && effectiveStatus === "ready_to_land";

    const timestamp = thr.updatedAt || thr.createdAt;
    const timestampMs = threadTimeMs.get(thr.id) ?? 0;

    const rawChildren = (childrenByHost.get(thr.id) ?? []).slice().sort((a, b) => {
      return (threadTimeMs.get(b.id) ?? 0) - (threadTimeMs.get(a.id) ?? 0);
    });

    const activeChildren: WorkTreeChildItem[] = [];
    const discardedChildren: WorkTreeChildItem[] = [];
    for (const child of rawChildren) {
      const childSeal = sealedThreadIds.get(child.id);
      const childStatus = childSeal ?? child.status;
      const childSum = resolveItemSummary(
        {
          key: `thr:${child.id}`,
          kind: "thread",
          title: child.title,
          goal: child.goal,
          ...(child.landSummary ? { outcome: child.landSummary } : {}),
          status: childStatus,
          role: child.role,
        },
        serverSummaries,
        hasServerSummaries,
        nowIso,
      );
      const mapped: WorkTreeChildItem = {
        id: child.id,
        title: childSum.headline,
        summary: childSum.summary,
        bullets: extractSummaryBullets(childSum),
        ...(childSum.recap ? { recap: childSum.recap } : {}),
        tone: threadDotTone(childStatus, child.sealedAt || childSeal),
        timestamp: relativeTime(child.updatedAt || child.createdAt),
        threadId: child.id,
        role: child.role,
        status: childStatus,
        discarded: childStatus === "discarded",
        isReview: child.role === "reviewer",
        ...(monologueThreadIds.has(child.id) ? { isMonologue: true } : {}),
      };
      if (mapped.discarded) discardedChildren.push(mapped);
      else activeChildren.push(mapped);
    }

    const thrSummary = resolveItemSummary(
      {
        key: `thr:${thr.id}`,
        kind: "thread",
        title: thr.title,
        goal: thr.goal,
        ...(thr.landSummary ? { outcome: thr.landSummary } : {}),
        status: effectiveStatus,
        role: thr.role,
      },
      serverSummaries,
      hasServerSummaries,
      nowIso,
    );
    const thrBullets = extractSummaryBullets(thrSummary);
    const threadArtifacts = resolveThreadArtifacts(
      thr,
      rawChildren,
      pagesByThread,
      designsByThread,
      pagesById,
      designsById,
      hasPages,
      hasDesigns,
    );

    const rawDetail =
      thr.landSummary && thr.landSummary !== thrSummary.recap ? thr.landSummary : undefined;
    const rollupLabel = buildRollupLabel(activeChildren, discardedChildren);
    const statusLabel = isReadyToLand
      ? "Ready to land"
      : effectiveStatus === "waiting_approval"
        ? "Needs approval"
        : effectiveStatus === "waiting_human"
          ? "Needs input"
          : effectiveStatus === "failed"
            ? "Failed"
            : effectiveStatus === "discarded"
              ? "Discarded"
              : undefined;

    const isMonoThread = monologueThreadIds.has(thr.id);
    const isReviewItem = thr.role === "reviewer";
    items.push({
      id: `thr:${thr.id}`,
      section:
        isRunning || isReadyToLand
          ? "active"
          : dayBucketFromMs(timestampMs, startTodayMs, startYesterdayMs),
      title: thrSummary.headline,
      summary: thrSummary.summary,
      bullets: thrBullets,
      ...(thrSummary.recap ? { recap: thrSummary.recap } : {}),
      ...(rawDetail ? { rawDetail } : {}),
      ...(statusLabel ? { statusLabel } : {}),
      ...(rollupLabel ? { rollupLabel } : {}),
      tone: threadDotTone(effectiveStatus, isSealed ? thr.sealedAt || "sealed" : undefined),
      ...(isMonoThread ? { isMonologue: true } : {}),
      ...(isReviewItem ? { isReview: true } : {}),
      projectLabel: topic?.title,
      timestamp,
      timestampMs,
      kind: "thread",
      threadId: thr.id,
      haystack: [
        thrSummary.headline,
        thrSummary.summary,
        ...thrBullets,
        thr.title,
        topic?.title ?? "",
        isMonoThread ? "monologue" : "",
        isReviewItem ? "review" : "",
        ...activeChildren.map(
          (c) =>
            `${c.title} ${c.summary} ${c.isMonologue ? "monologue" : ""} ${c.isReview ? "review" : ""}`,
        ),
        ...discardedChildren.map(
          (c) =>
            `${c.title} ${c.summary} ${c.isMonologue ? "monologue" : ""} ${c.isReview ? "review" : ""}`,
        ),
      ]
        .join(" ")
        .toLowerCase(),
      children: activeChildren,
      discardedChildren,
      wikiPages: [],
      pageIds: threadArtifacts.pageIds,
      designIds: threadArtifacts.designIds,
    });
  }

  const wikiCommits: {
    id: string;
    seq: number;
    createdAt: string;
    paths: readonly string[];
    gitCommit?: string;
    sourceEntries?: readonly string[];
  }[] = [];
  const monologueWikiCommits: {
    id: string;
    seq: number;
    createdAt: string;
    paths: readonly string[];
    gitCommit?: string;
    sourceEntries?: readonly string[];
  }[] = [];

  for (const entry of ledger) {
    if (entry.kind === "approval") {
      if (entry.status !== "requested" || resolvedApprovalIds.has(entry.approvalId)) continue;
      const topic = topicByThread.get(entry.threadId);
      if (hasFilter && (!topic || !filterSet.has(topic.id))) continue;
      const timestampMs = Date.parse(entry.createdAt) || 0;
      const apprSummary = resolveItemSummary(
        {
          key: `appr:${entry.approvalId}`,
          kind: "approval",
          title: entry.summary,
          status: entry.status,
        },
        serverSummaries,
        hasServerSummaries,
        nowIso,
      );
      const apprBullets = extractSummaryBullets(apprSummary);
      const apprPageSet = new Set<string>();
      const apprDesignSet = new Set<string>();
      collectExplicitArtifactIds(
        [entry.summary],
        entry.refs,
        pagesById,
        designsById,
        apprPageSet,
        apprDesignSet,
        hasPages,
        hasDesigns,
      );
      items.push({
        id: `appr:${entry.approvalId}`,
        section: "active",
        title: apprSummary.headline,
        summary: apprSummary.summary,
        bullets: apprBullets,
        ...(apprSummary.recap ? { recap: apprSummary.recap } : {}),
        ...(entry.summary &&
        entry.summary !== apprSummary.headline &&
        entry.summary !== apprSummary.recap
          ? { rawDetail: entry.summary }
          : {}),
        statusLabel: "Needs review",
        tone: "warning",
        projectLabel: topic?.title,
        timestamp: entry.createdAt,
        timestampMs,
        kind: "approval",
        ledgerSeq: entry.seq,
        ...(entry.threadId !== "main" ? { threadId: entry.threadId } : {}),
        haystack: [
          apprSummary.headline,
          apprSummary.summary,
          ...apprBullets,
          apprSummary.recap ?? "",
          topic?.title ?? "",
        ]
          .join(" ")
          .toLowerCase(),
        children: [],
        discardedChildren: [],
        wikiPages: [],
        pageIds: [...apprPageSet],
        designIds: [...apprDesignSet],
      });
    } else if (entry.kind === "message" && (entry.visibility === "quiet" || entry.quiet)) {
      const topic = entry.topicId ? topicById.get(entry.topicId) : undefined;
      if (hasFilter && (!topic || !filterSet.has(topic.id))) continue;
      const timestampMs = Date.parse(entry.createdAt) || 0;
      const quietSummary = resolveItemSummary(
        {
          key: `quiet:${entry.id}`,
          kind: "quiet",
          body: entry.text,
        },
        serverSummaries,
        hasServerSummaries,
        nowIso,
      );
      const quietBullets = extractSummaryBullets(quietSummary);
      const quietPageSet = new Set<string>();
      const quietDesignSet = new Set<string>();
      collectExplicitArtifactIds(
        [entry.text],
        entry.refs,
        pagesById,
        designsById,
        quietPageSet,
        quietDesignSet,
        hasPages,
        hasDesigns,
      );
      const hasProactivePill =
        "proactivePill" in entry && Boolean((entry as { proactivePill?: unknown }).proactivePill);
      const isMonoQuiet =
        isMonologueTitleFallback(quietSummary.headline) ||
        monologueThreadIds.has(entry.actor) ||
        hasProactivePill;
      items.push({
        id: `quiet:${entry.id}`,
        section: dayBucketFromMs(timestampMs, startTodayMs, startYesterdayMs),
        title: quietSummary.headline,
        summary: quietSummary.summary,
        bullets: quietBullets,
        ...(quietSummary.recap ? { recap: quietSummary.recap } : {}),
        ...(entry.text && entry.text.length > quietSummary.summary.length + 24
          ? { rawDetail: entry.text }
          : {}),
        tone: "info",
        ...(isMonoQuiet ? { isMonologue: true } : {}),
        projectLabel: topic?.title,
        timestamp: entry.createdAt,
        timestampMs,
        kind: "quiet",
        ledgerSeq: entry.seq,
        haystack: [
          quietSummary.headline,
          quietSummary.summary,
          ...quietBullets,
          quietSummary.recap ?? "",
          topic?.title ?? "",
          isMonoQuiet ? "monologue" : "",
        ]
          .join(" ")
          .toLowerCase(),
        children: [],
        discardedChildren: [],
        wikiPages: [],
        pageIds: [...quietPageSet],
        designIds: [...quietDesignSet],
      });
    } else if (entry.kind === "wiki_commit") {
      // Skip untagged wiki commits when filtering to a single Project so unrelated updates never leak.
      if (hasFilter) continue;
      const targetBucket = isMonologueWikiCommit(entry, monologueThreadIds, { mode: "any" })
        ? monologueWikiCommits
        : wikiCommits;
      targetBucket.push({
        id: entry.id,
        seq: entry.seq,
        createdAt: entry.createdAt,
        paths: entry.paths,
        gitCommit: entry.gitCommit,
        ...(entry.sourceEntries ? { sourceEntries: entry.sourceEntries } : {}),
      });
    }
  }

  for (const [isMonoGroup, bucket] of [
    [false, wikiCommits],
    [true, monologueWikiCommits],
  ] as const) {
    for (const grp of coalesceWikiCommits(bucket)) {
      const timestampMs = Date.parse(grp.latestAt) || 0;
      const wikiPages = grp.paths.map((p) => ({ path: p, label: humanWikiLabel(p) }));
      items.push({
        id: `${isMonoGroup ? "mono:" : ""}${grp.key}`,
        section: dayBucketFromMs(timestampMs, startTodayMs, startYesterdayMs),
        title: grp.headline,
        summary: grp.summary,
        bullets: [],
        tone: "muted",
        ...(isMonoGroup ? { isMonologue: true } : {}),
        timestamp: grp.latestAt,
        timestampMs,
        kind: "wiki",
        ledgerSeq: grp.latestSeq,
        haystack: [grp.headline, grp.summary, ...grp.labels, isMonoGroup ? "monologue" : ""]
          .join(" ")
          .toLowerCase(),
        children: [],
        discardedChildren: [],
        wikiPages,
        pageIds: [],
        designIds: [],
      });
    }
  }

  items.sort((a, b) => b.timestampMs - a.timestampMs);
  return items;
}

export function buildMainLedgerTree(
  threads: Readonly<Record<string, ThreadRecord>>,
  ledger: readonly LedgerEntry[],
  topics: readonly Topic[],
  topicFilters: readonly string[],
  filter: LedgerFilter,
  query: string,
  serverSummaries: Readonly<Record<string, LedgerItemSummary>> = {},
  nowMs = Date.now(),
  pagesById: Readonly<
    Record<string, Pick<PageSummary, "id" | "title" | "threadId" | "rootThreadId">>
  > = {},
  designsById: Readonly<
    Record<string, Pick<DesignSummary, "id" | "title" | "threadId" | "rootThreadId">>
  > = {},
  options?: LedgerFilterOptions,
): WorkTreeItem[] {
  const base = buildMainLedgerTreeBase(
    threads,
    ledger,
    topics,
    topicFilters,
    nowMs,
    serverSummaries,
    pagesById,
    designsById,
  );
  return filterMainLedgerTree(base, filter, query, options);
}

export function filterMainLedgerTree(
  items: readonly WorkTreeItem[],
  filter: LedgerFilter,
  query: string,
  options?: LedgerFilterOptions,
): WorkTreeItem[] {
  const q = query.trim().toLowerCase();
  const hideMonologue = Boolean(options?.hideMonologue) && filter !== "monologue";
  return items.filter((item) => {
    if (filter === "active" && item.section !== "active") return false;
    if (filter === "decisions" && item.kind !== "approval") return false;
    if (filter === "monologue" && !item.isMonologue) return false;
    if (hideMonologue && item.isMonologue) return false;
    if (!q) return true;
    return item.haystack.includes(q);
  });
}

function ChildThreadRow({ child }: { child: WorkTreeChildItem }) {
  return (
    <button
      type="button"
      onClick={() => {
        if (child.threadId) openThreadTab(child.threadId, child.title);
      }}
      className="flex w-full cursor-pointer items-center gap-2 rounded-[5px] px-1.5 py-1.5 text-left text-[12.5px] transition-colors hover:bg-state-hover"
    >
      <StatusDot tone={child.tone} />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{child.title}</span>
      {child.isMonologue && (
        <span className="shrink-0 rounded-[4px] border border-border-seam bg-surface-recessed/70 px-1.5 py-px text-[10.5px] font-medium text-muted-foreground">
          Monologue
        </span>
      )}
      {child.discarded && (
        <span className="shrink-0 text-[11px] text-subtle-foreground">Prior round</span>
      )}
      {child.isReview && (
        <span className="shrink-0 rounded-[4px] border border-border-seam bg-surface-recessed/70 px-1.5 py-px text-[10.5px] font-medium text-muted-foreground">
          Review
        </span>
      )}
      <span className="w-9 shrink-0 text-right text-[11px] text-subtle-foreground tabular-nums">
        {child.timestamp}
      </span>
    </button>
  );
}

const LedgerWorkRow = memo(function LedgerWorkRow({
  item,
  open,
  pageTitles,
  designTitles,
  onToggle,
}: {
  item: WorkTreeItem;
  open: boolean;
  pageTitles: Readonly<Record<string, { title: string }>>;
  designTitles: Readonly<Record<string, { title: string }>>;
  onToggle: (id: string) => void;
}) {
  const [showPrior, setShowPrior] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const statusMeta = resolveLedgerStatusMeta(item);
  const { headline, preview } = resolveLedgerEventDisplay(item);
  const fullTs = ledgerFullTimestamp(item.timestamp);
  const relTs = relativeTime(item.timestamp);
  const wideTs = ledgerTimestamp(item.timestamp);
  const compactTs = ledgerTimestamp(item.timestamp, { compact: true });
  const isQuietKind = item.kind === "wiki" || (item.isMonologue && item.kind === "quiet");

  return (
    <div className="border-b border-border-seam/70">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(item.id)}
        className={`grid w-full cursor-pointer items-center gap-x-2.5 px-4 py-2 text-left transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring @[680px]:gap-x-3 @[680px]:px-5 ${LEDGER_GRID_COLS}`}
      >
        <span className="flex items-center justify-center text-subtle-foreground">
          {open ? (
            <ChevronDown className="size-3.5 shrink-0" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0" />
          )}
        </span>

        <time
          dateTime={item.timestamp}
          title={fullTs ? `${fullTs} (${relTs})` : relTs}
          className="whitespace-nowrap font-mono text-[11.5px] leading-none text-muted-foreground tabular-nums"
        >
          <span className="hidden @[680px]:inline">{wideTs}</span>
          <span className="@[680px]:hidden">{compactTs}</span>
        </time>

        <span
          title={statusMeta.tooltip}
          className="flex min-w-0 items-center gap-1.5 whitespace-nowrap"
        >
          <StatusDot tone={statusMeta.tone} />
          <span className="truncate text-[11.5px] font-medium text-muted-foreground">
            {statusMeta.label}
          </span>
        </span>

        <span
          title={item.projectLabel}
          className="hidden min-w-0 truncate text-[11.5px] text-subtle-foreground @[680px]:block"
        >
          {item.projectLabel ?? ""}
        </span>

        <span className="flex min-w-0 items-baseline gap-2.5 overflow-hidden">
          <span className="flex min-w-0 flex-1 items-baseline overflow-hidden">
            <span
              className={
                preview
                  ? isQuietKind
                    ? "max-w-[65%] shrink-0 truncate text-[13px] leading-[1.35] font-medium text-foreground"
                    : "max-w-[65%] shrink-0 truncate text-[13px] leading-[1.35] font-semibold text-heading-ink"
                  : isQuietKind
                    ? "min-w-0 truncate text-[13px] leading-[1.35] font-medium text-foreground"
                    : "min-w-0 truncate text-[13px] leading-[1.35] font-semibold text-heading-ink"
              }
            >
              {headline}
            </span>
            {preview && !open && (
              <span className="min-w-0 flex-1 truncate text-[13px] leading-[1.35] font-normal text-muted-foreground">
                <span aria-hidden="true" className="mx-1.5 text-subtle-foreground">
                  —
                </span>
                {preview}
              </span>
            )}
          </span>
          {item.rollupLabel && (
            <span className="hidden shrink-0 whitespace-nowrap text-[11px] text-subtle-foreground tabular-nums @[900px]:inline">
              {item.rollupLabel}
            </span>
          )}
        </span>
      </button>

      {open && (
        <div className="pr-4 pb-3 pl-[38px] @[680px]:pr-5 @[680px]:pl-[414px] @[1020px]:pl-[450px]">
          <div className="mb-2 flex flex-wrap items-center gap-y-1 text-[11.5px] text-subtle-foreground">
            <span className="font-mono tabular-nums">{fullTs || item.timestamp}</span>
            {relTs && (
              <>
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span className="tabular-nums">
                  {relTs === "now" ? "just now" : `${relTs} ago`}
                </span>
              </>
            )}
            {item.projectLabel && (
              <>
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span>{item.projectLabel}</span>
              </>
            )}
            {item.isMonologue && statusMeta.label !== "Monologue" && (
              <>
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span>Monologue</span>
              </>
            )}
            {item.isReview && statusMeta.label !== "Review" && (
              <>
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span>Review</span>
              </>
            )}
            {item.rollupLabel && (
              <span className="inline-flex items-center @[900px]:hidden">
                <span aria-hidden="true" className="mx-1.5">
                  ·
                </span>
                <span className="tabular-nums">{item.rollupLabel}</span>
              </span>
            )}
          </div>

          {item.bullets.length > 0 && (
            <ul className="mb-3 max-w-[78ch] space-y-1.5">
              {item.bullets.map((bullet) => (
                <li key={`${item.id}:${bullet}`} className="flex items-start gap-2.5">
                  <span
                    aria-hidden="true"
                    className="mt-[0.58em] size-1 shrink-0 rounded-full bg-subtle-foreground"
                  />
                  <Text variant="body" tone="default" className="min-w-0 flex-1">
                    {bullet}
                  </Text>
                </li>
              ))}
            </ul>
          )}

          {item.wikiPages.length > 0 && (
            <div className="mb-2.5 border-l border-border-seam pl-3">
              {item.wikiPages.map((page) => (
                <button
                  key={page.path}
                  type="button"
                  onClick={() => openWiki(page.path)}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[5px] px-1.5 py-1 text-left text-[12.5px] text-foreground transition-colors hover:bg-state-hover"
                >
                  <FileText className="size-3 shrink-0 text-subtle-foreground" />
                  <span className="truncate font-medium">{page.label}</span>
                </button>
              ))}
            </div>
          )}

          {(item.children.length > 0 || item.discardedChildren.length > 0) && (
            <div className="mb-2.5 border-l border-border-seam pl-3">
              {item.children.map((child) => (
                <ChildThreadRow key={child.id} child={child} />
              ))}
              {item.discardedChildren.length > 0 && (
                <div className={item.children.length > 0 ? "mt-1 pt-1" : ""}>
                  <button
                    type="button"
                    aria-expanded={showPrior}
                    onClick={() => setShowPrior((v) => !v)}
                    className="flex cursor-pointer items-center gap-1.5 rounded-[5px] px-1.5 py-1 text-[11.5px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                  >
                    {showPrior ? (
                      <ChevronDown className="size-3 shrink-0" />
                    ) : (
                      <ChevronRight className="size-3 shrink-0" />
                    )}
                    <span>
                      {showPrior ? "Hide" : "Show"} {item.discardedChildren.length}{" "}
                      {item.discardedChildren.length === 1 ? "earlier round" : "earlier rounds"}
                    </span>
                  </button>
                  {showPrior && (
                    <div className="mt-0.5 pl-2">
                      {item.discardedChildren.map((child) => (
                        <ChildThreadRow key={child.id} child={child} />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {showRaw && item.rawDetail && (
            <pre className="mb-2.5 overflow-x-auto rounded-[6px] border border-border-seam bg-surface-recessed/70 p-2.5 font-mono text-[11.5px] leading-[1.45] whitespace-pre-wrap text-muted-foreground">
              {item.rawDetail}
            </pre>
          )}

          <Row justify="between" gap="sm" wrap>
            <Row gap="xs" wrap>
              {item.pageIds.map((pid) => {
                const label = pageTitles[pid]?.title || "Untitled page";
                return (
                  <ActionButton
                    key={pid}
                    variant="secondary"
                    size="xs"
                    onClick={() => openArtifact("page", pid, label)}
                  >
                    <FileText className="size-3" />
                    <span className="max-w-[180px] truncate">{label}</span>
                  </ActionButton>
                );
              })}
              {item.designIds.map((did) => {
                const label = designTitles[did]?.title || "Untitled design";
                return (
                  <ActionButton
                    key={did}
                    variant="secondary"
                    size="xs"
                    onClick={() => openArtifact("design", did, label)}
                  >
                    <LayoutGrid className="size-3" />
                    <span className="max-w-[180px] truncate">{label}</span>
                  </ActionButton>
                );
              })}
            </Row>
            <Row gap="xs">
              {item.rawDetail && (
                <ActionButton variant="ghost" size="xs" onClick={() => setShowRaw((v) => !v)}>
                  <span>{showRaw ? "Hide raw details" : "Raw details"}</span>
                </ActionButton>
              )}
              {item.threadId && (
                <ActionButton
                  variant="secondary"
                  size="xs"
                  onClick={() => openThreadTab(item.threadId!, item.title)}
                >
                  <span>Open Worker</span>
                </ActionButton>
              )}
              {!item.isMonologue && !item.isReview && (
                <ActionButton
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    setMainViewMode("chat");
                    if (item.ledgerSeq !== undefined) jumpToSeq(item.ledgerSeq);
                  }}
                >
                  <MessageSquare className="size-3" />
                  <span>{item.kind === "approval" ? "Review in Chat" : "Open in Chat"}</span>
                </ActionButton>
              )}
            </Row>
          </Row>
        </div>
      )}
    </div>
  );
});

export function MainLedgerView() {
  const threads = useStore(data, (s) => s.threads);
  const ledger = useStore(data, (s) => s.ledger);
  const topics = useStore(data, (s) => s.topics);
  const ledgerSummaries = useStore(data, (s) => s.ledgerSummaries);
  const topicFilters = useStore(ui, (s) => effectiveTopicFilters(s));
  const pageTitles = useStore(pagesCacheStore, (s) => s.byId);
  const designTitles = useStore(designsCacheStore, (s) => s.byId);

  const [filter, setFilter] = useState<LedgerFilter>("all");
  const [hideMonologue, setHideMonologue] = useState(false);
  const [query, setQuery] = useState("");
  const [visibleLimit, setVisibleLimit] = useState(LEDGER_VISIBLE_STEP);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dayAnchorMs, setDayAnchorMs] = useState(() => startOfLocalDayMs(Date.now()));

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleNext = () => {
      timer = setTimeout(() => {
        setDayAnchorMs(startOfLocalDayMs(Date.now()));
        scheduleNext();
      }, msUntilNextLocalMidnight());
    };
    scheduleNext();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, []);

  const baseItems = useMemo(
    () =>
      buildMainLedgerTreeBase(
        threads,
        ledger,
        topics,
        topicFilters,
        Math.max(dayAnchorMs, Date.now()),
        ledgerSummaries,
        pageTitles,
        designTitles,
      ),
    [threads, ledger, topics, topicFilters, ledgerSummaries, pageTitles, designTitles, dayAnchorMs],
  );

  const items = useMemo(
    () => filterMainLedgerTree(baseItems, filter, query, { hideMonologue }),
    [baseItems, filter, query, hideMonologue],
  );

  const visibleItems = useMemo(() => items.slice(0, visibleLimit), [items, visibleLimit]);
  const hasMore = items.length > visibleItems.length;

  const grouped = useMemo(() => {
    const active = visibleItems.filter((i) => i.section === "active");
    const today = visibleItems.filter((i) => i.section === "today");
    const yesterday = visibleItems.filter((i) => i.section === "yesterday");
    const earlier = visibleItems.filter((i) => i.section === "earlier");
    return [
      { key: "active", label: "Active Now", items: active },
      { key: "today", label: "Earlier Today", items: today },
      { key: "yesterday", label: "Yesterday", items: yesterday },
      { key: "earlier", label: "Earlier", items: earlier },
    ].filter((g) => g.items.length > 0);
  }, [visibleItems]);

  const toggleRow = (id: string) => setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

  return (
    <div className="@container flex min-h-0 flex-1 flex-col bg-background" data-main-ledger-view="">
      <div className="shrink-0 border-b border-border-seam/70 px-4 py-2 @[680px]:px-5">
        <Row justify="between" gap="md" className="w-full">
          <UnderlineTabs
            ariaLabel="Ledger filter"
            items={FILTER_TABS}
            value={filter}
            onChange={(next) => {
              setFilter(next);
              setVisibleLimit(LEDGER_VISIBLE_STEP);
            }}
          />
          <Row gap="sm" className="shrink-0">
            {filter !== "monologue" && (
              <button
                type="button"
                aria-label="Hide monologue"
                title="Hide monologue"
                aria-pressed={hideMonologue}
                onClick={() => {
                  setHideMonologue((v) => !v);
                  setVisibleLimit(LEDGER_VISIBLE_STEP);
                }}
                className={
                  hideMonologue
                    ? "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] border border-border bg-state-active px-2.5 text-[11.5px] font-medium whitespace-nowrap text-heading-ink transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    : "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[6px] border border-border-seam bg-transparent px-2.5 text-[11.5px] font-medium whitespace-nowrap text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                }
              >
                <EyeOff className="size-3 shrink-0" strokeWidth={1.75} />
                <span className="hidden @[640px]:inline">Hide monologue</span>
              </button>
            )}
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground"
                strokeWidth={1.75}
              />
              <input
                type="search"
                aria-label="Filter ledger"
                placeholder="Filter ledger…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setVisibleLimit(LEDGER_VISIBLE_STEP);
                }}
                className="h-7 w-40 rounded-[6px] border border-border-seam bg-surface-recessed/70 pr-2.5 pl-8 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:bg-background focus:outline-none @[680px]:w-56"
              />
            </div>
          </Row>
        </Row>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={`sticky top-0 z-10 grid items-center gap-x-2.5 border-b border-border-seam bg-background/95 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-subtle-foreground backdrop-blur-sm @[680px]:gap-x-3 @[680px]:px-5 ${LEDGER_GRID_COLS}`}
        >
          <span />
          <span className="flex items-center gap-1">
            <span>Date</span>
            <ArrowDown aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
          </span>
          <span>Status</span>
          <span className="hidden @[680px]:block">Project</span>
          <span className="flex items-center justify-between gap-2">
            <span>Event</span>
            <span
              aria-live="polite"
              className="font-normal normal-case tracking-normal tabular-nums"
            >
              {items.length} {items.length === 1 ? "event" : "events"}
            </span>
          </span>
        </div>

        {grouped.length === 0 ? (
          <Text variant="muted" tone="subtle" className="block py-12 text-center">
            No matching ledger events.
          </Text>
        ) : (
          <div>
            {grouped.map((group) => (
              <section key={group.key}>
                <div className="border-b border-border-seam/70 bg-surface-recessed/40 px-4 py-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-subtle-foreground @[680px]:px-5">
                  {group.label}
                </div>
                <div>
                  {group.items.map((item) => (
                    <LedgerWorkRow
                      key={item.id}
                      item={item}
                      open={Boolean(expanded[item.id])}
                      pageTitles={pageTitles}
                      designTitles={designTitles}
                      onToggle={toggleRow}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}
        {hasMore && (
          <div className="flex justify-center py-4">
            <ActionButton
              variant="secondary"
              size="sm"
              onClick={() => setVisibleLimit((n) => n + LEDGER_VISIBLE_STEP)}
            >
              Show more ({items.length - visibleItems.length} remaining)
            </ActionButton>
          </div>
        )}
      </div>
    </div>
  );
}
