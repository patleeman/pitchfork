// Client-side Status Board derivation & Topic filtering.
// Mirrors the locked `GET /api/v1/status-board` contract so older daemons
// (404 fallback) and demo mode share the exact same 4-section Status view.

import { matchesTopicFilters, normalizeTopicFilters } from "./topics";
import {
  ACTIVE_STATUSES,
  type ApprovalRecord,
  type InboxSnapshot,
  type LedgerEntry,
  type LedgerTag,
  normalizeRequest,
  type StatusBoardItem,
  type StatusBoardResponse,
  type TaskRecord,
  type ThreadRecord,
  type Topic,
  type TriageMode,
  type WikiProposalRecord,
} from "./types";

export interface DeriveStatusBoardInput {
  approvals: readonly ApprovalRecord[];
  proposals: readonly WikiProposalRecord[];
  inbox?: InboxSnapshot | null;
  threads: readonly ThreadRecord[] | Readonly<Record<string, ThreadRecord>>;
  tasks: readonly TaskRecord[];
  topics: readonly Topic[];
  ledger?: readonly LedgerEntry[];
  ledgerTags?: Readonly<Record<number, LedgerTag>>;
  settings?: Record<string, unknown> | null;
}

const BURST_WINDOW_MS = 120_000;
const RECENTLY_DONE_LIMIT = 14;

function parseTriageMode(settings?: Record<string, unknown> | null): TriageMode {
  const triage = settings?.triage;
  if (triage && typeof triage === "object") {
    const mode = (triage as Record<string, unknown>).mode;
    if (mode === "off" || mode === "tag_only" || mode === "auto_fork") return mode;
  }
  return "tag_only";
}

function parseForkSeq(forkRef?: string): number | undefined {
  if (!forkRef) return undefined;
  const match = /^seq:(\d+)$/.exec(forkRef.trim());
  return match ? Number(match[1]) : undefined;
}

function resolveTopicForThread(
  threadId: string | undefined,
  ledgerSeq: number | undefined,
  topics: readonly Topic[],
  topicById: ReadonlyMap<string, Topic>,
  ledgerTags: Readonly<Record<number, LedgerTag>>,
): Topic | undefined {
  if (ledgerSeq !== undefined) {
    const tag = ledgerTags[ledgerSeq];
    if (tag && !tag.undone && tag.topicId) {
      const hit = topicById.get(tag.topicId);
      if (hit) return hit;
    }
  }
  if (threadId) {
    for (const topic of topics) {
      if (topic.threadIds.includes(threadId)) return topic;
    }
  }
  return undefined;
}

function resolveTopicForWikiPath(
  wikiPath: string | null | undefined,
  topics: readonly Topic[],
  threads: readonly ThreadRecord[],
): Topic | undefined {
  if (!wikiPath) return undefined;
  for (const thread of threads) {
    if (thread.wikiPaths.includes(wikiPath)) {
      const hit = topics.find((t) => t.threadIds.includes(thread.id));
      if (hit) return hit;
    }
  }
  return undefined;
}

function byUpdatedDesc(a: StatusBoardItem, b: StatusBoardItem): number {
  return Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt);
}

/**
 * Rolls up settled parallel sibling workers (same parentId, forked within BURST_WINDOW_MS)
 * into a single collapsible `kind: "burst"` parent row once >= 2 siblings have settled.
 */
function rollupWorkerBursts(
  settledWorkers: readonly { thread: ThreadRecord; item: StatusBoardItem }[],
): StatusBoardItem[] {
  if (settledWorkers.length <= 1) return settledWorkers.map((w) => w.item);

  const sorted = [...settledWorkers].sort(
    (a, b) => Date.parse(a.thread.createdAt) - Date.parse(b.thread.createdAt),
  );

  const groups: { thread: ThreadRecord; item: StatusBoardItem }[][] = [];
  for (const entry of sorted) {
    const prevGroup = groups[groups.length - 1];
    const anchor = prevGroup?.[0];
    if (
      prevGroup &&
      anchor &&
      anchor.thread.parentId === entry.thread.parentId &&
      Math.abs(Date.parse(entry.thread.createdAt) - Date.parse(anchor.thread.createdAt)) <=
        BURST_WINDOW_MS
    ) {
      prevGroup.push(entry);
    } else {
      groups.push([entry]);
    }
  }

  const out: StatusBoardItem[] = [];
  for (const group of groups) {
    if (group.length < 2) {
      const only = group[0];
      if (only) out.push(only.item);
      continue;
    }
    const children = group.map((g) => g.item).sort(byUpdatedDesc);
    const landedCount = group.filter((g) => g.thread.status === "landed").length;
    const first = group[0] as { thread: ThreadRecord; item: StatusBoardItem };
    const latest = children[0] as StatusBoardItem;
    const topicHit = group.find((g) => g.item.topicId)?.item;
    const minSeq = group.reduce<number | undefined>((acc, g) => {
      if (g.item.ledgerSeq === undefined) return acc;
      return acc === undefined ? g.item.ledgerSeq : Math.min(acc, g.item.ledgerSeq);
    }, undefined);
    const parentLabel = topicHit?.topicTitle
      ? `${topicHit.topicTitle} workers`
      : first.thread.title.replace(/[-_]\d+$/, "").trim() || "Parallel workers";

    out.push({
      id: `burst_${first.thread.parentId}_${first.thread.id}`,
      section: "done",
      kind: "burst",
      title: `${parentLabel} · ${landedCount}/${group.length} landed`,
      subtitle: children.map((c) => c.title).join(", "),
      status: landedCount === group.length ? "landed" : "mixed",
      ...(topicHit?.topicId ? { topicId: topicHit.topicId } : {}),
      ...(topicHit?.topicTitle ? { topicTitle: topicHit.topicTitle } : {}),
      ...(minSeq !== undefined ? { ledgerSeq: minSeq } : {}),
      createdAt: first.thread.createdAt,
      updatedAt: latest.updatedAt,
      children,
    });
  }
  return out;
}

export function deriveStatusBoard(input: DeriveStatusBoardInput): StatusBoardResponse {
  const threadsList = Array.isArray(input.threads) ? input.threads : Object.values(input.threads);
  const topics = [...input.topics];
  const topicById = new Map<string, Topic>(topics.map((t) => [t.id, t]));
  const ledgerTags: Record<number, LedgerTag> = { ...(input.ledgerTags ?? {}) };

  const approvalSeqById = new Map<string, number>();
  const threadForkSeqById = new Map<string, number>();
  const threadLandSeqById = new Map<string, number>();
  for (const entry of input.ledger ?? []) {
    if (entry.kind === "approval" && !approvalSeqById.has(entry.approvalId)) {
      approvalSeqById.set(entry.approvalId, entry.seq);
    } else if (entry.kind === "thread_fork") {
      threadForkSeqById.set(entry.threadId, entry.seq);
    } else if (entry.kind === "thread_land") {
      threadLandSeqById.set(entry.threadId, entry.seq);
    }
  }

  const needsYou: StatusBoardItem[] = [];
  const running: StatusBoardItem[] = [];
  const queued: StatusBoardItem[] = [];
  const recentlyDone: StatusBoardItem[] = [];
  const settledWorkers: { thread: ThreadRecord; item: StatusBoardItem }[] = [];

  // 1. Needs you: approvals, wiki proposals, canonical extras, ready_to_land / failed / waiting threads, needs_you tasks
  for (const approval of input.approvals) {
    const req = normalizeRequest(approval, "Approval requested");
    const seq = approvalSeqById.get(approval.id);
    const topic = resolveTopicForThread(approval.threadId, seq, topics, topicById, ledgerTags);
    needsYou.push({
      id: `apr_${approval.id}`,
      section: "needs_you",
      kind: "approval",
      title: req.kind === "question" ? req.question : req.title,
      subtitle: req.detail ?? (req.kind === "approval" ? req.subject : undefined),
      status: approval.source === "ask_human" || req.kind === "question" ? "question" : "pending",
      approvalId: approval.id,
      threadId: approval.threadId,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      ...(seq !== undefined ? { ledgerSeq: seq } : {}),
      createdAt: approval.createdAt,
      updatedAt: approval.createdAt,
    });
  }

  for (const proposal of input.proposals) {
    const topic =
      resolveTopicForThread(proposal.threadId, undefined, topics, topicById, ledgerTags) ??
      resolveTopicForWikiPath(proposal.path, topics, threadsList);
    needsYou.push({
      id: `prop_${proposal.id}`,
      section: "needs_you",
      kind: "proposal",
      title: `Wiki proposal · ${proposal.path}`,
      subtitle: proposal.reason,
      status: proposal.status,
      proposalId: proposal.id,
      threadId: proposal.threadId,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      createdAt: proposal.createdAt,
      updatedAt: proposal.createdAt,
    });
  }

  for (const canonical of input.inbox?.canonicalItems ?? []) {
    if (
      canonical.sourceKind === "ask_human" ||
      canonical.sourceKind === "approval" ||
      canonical.sourceKind === "wiki_proposal"
    ) {
      continue;
    }
    const topic = resolveTopicForThread(
      canonical.ownerId,
      undefined,
      topics,
      topicById,
      ledgerTags,
    );
    needsYou.push({
      id: `inb_${canonical.id}`,
      section: "needs_you",
      kind: canonical.sourceKind.includes("review") ? "review" : "alert",
      title: canonical.title,
      ...(canonical.body ? { subtitle: canonical.body } : {}),
      status: canonical.status,
      threadId: canonical.ownerId,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      createdAt: canonical.createdAt,
      updatedAt: canonical.updatedAt,
    });
  }

  // Threads → Needs you (ready_to_land / failed / interrupted), Running, or Recently done
  for (const thread of threadsList) {
    const seq =
      threadLandSeqById.get(thread.id) ??
      threadForkSeqById.get(thread.id) ??
      parseForkSeq(thread.forkRef);
    const topic = resolveTopicForThread(thread.id, seq, topics, topicById, ledgerTags);
    const kind: StatusBoardItem["kind"] = thread.interactive ? "branch" : "worker";
    const base: Omit<StatusBoardItem, "section"> = {
      id: `thr_${thread.id}`,
      kind,
      title: thread.title,
      subtitle: thread.landSummary || thread.goal,
      status: thread.status,
      threadId: thread.id,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      ...(seq !== undefined ? { ledgerSeq: seq } : {}),
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
    };

    if (thread.status === "ready_to_land" || thread.status === "failed") {
      needsYou.push({ ...base, section: "needs_you" });
    } else if (ACTIVE_STATUSES.includes(thread.status)) {
      running.push({ ...base, section: "running" });
    } else if (thread.status === "landed" || thread.status === "discarded") {
      const doneItem: StatusBoardItem = { ...base, section: "done" };
      if (!thread.interactive) {
        settledWorkers.push({ thread, item: doneItem });
      } else {
        recentlyDone.push(doneItem);
      }
    }
  }

  // Tasks → Needs you / Running / Queued / Done
  const existingNeedsTitles = new Set(needsYou.map((n) => n.title.toLowerCase()));
  for (const task of input.tasks) {
    const topic = resolveTopicForWikiPath(task.wikiPath, topics, threadsList);
    const base: Omit<StatusBoardItem, "section"> = {
      id: `tsk_${task.id}`,
      kind: "task",
      title: task.title,
      ...(task.notes ? { subtitle: task.notes } : {}),
      status: task.held ? "held" : task.state,
      taskId: task.id,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    };
    if (task.state === "needs_you") {
      if (!existingNeedsTitles.has(task.title.toLowerCase())) {
        needsYou.push({ ...base, section: "needs_you" });
      }
    } else if (task.state === "in_progress") {
      running.push({ ...base, section: "running" });
    } else if (task.state === "open") {
      queued.push({ ...base, section: "queued" });
    } else if (task.state === "done") {
      recentlyDone.push({ ...base, section: "done" });
    }
  }

  // Capture-queued ledger tags that haven't been undone and aren't already mirrored as a task
  for (const tag of Object.values(ledgerTags)) {
    if (tag.routing !== "capture_queued" || tag.undone) continue;
    const entry = (input.ledger ?? []).find((e) => e.seq === tag.ledgerSeq);
    const text =
      entry && entry.kind === "message" ? entry.text : (tag.reason ?? `Entry #${tag.ledgerSeq}`);
    const alreadyQueued = queued.some((q) => q.ledgerSeq === tag.ledgerSeq);
    if (alreadyQueued) continue;
    const topic = tag.topicId ? topicById.get(tag.topicId) : undefined;
    queued.push({
      id: `qtag_${tag.ledgerSeq}`,
      section: "queued",
      kind: "task",
      title: text.length > 96 ? `${text.slice(0, 95).trimEnd()}…` : text,
      subtitle: tag.reason || "Auto-captured from Main",
      status: "captured",
      ledgerSeq: tag.ledgerSeq,
      ...(topic ? { topicId: topic.id, topicTitle: topic.title } : {}),
      createdAt: entry?.createdAt ?? tag.updatedAt,
      updatedAt: tag.updatedAt,
    });
  }

  const rolledUpWorkers = rollupWorkerBursts(settledWorkers);
  const allDone = [...rolledUpWorkers, ...recentlyDone]
    .sort(byUpdatedDesc)
    .slice(0, RECENTLY_DONE_LIMIT);

  return {
    needsYou: needsYou.sort(byUpdatedDesc),
    running: running.sort(byUpdatedDesc),
    queued: queued.sort(byUpdatedDesc),
    recentlyDone: allDone,
    topics,
    ledgerTags,
    triageMode: parseTriageMode(input.settings),
  };
}

function matchesAnyTopic(item: StatusBoardItem, filterIds: readonly string[]): boolean {
  const ids: string[] = [];
  if (item.topicId) ids.push(item.topicId);
  for (const child of item.children ?? []) {
    if (child.topicId) ids.push(child.topicId);
  }
  return matchesTopicFilters(ids, filterIds);
}

export function filterStatusBoardByTopic(
  board: StatusBoardResponse,
  topicFilter: string | readonly string[] | null,
): StatusBoardResponse {
  const filterIds = normalizeTopicFilters(topicFilter);
  if (filterIds.length === 0) return board;
  return {
    ...board,
    needsYou: board.needsYou.filter((i) => matchesAnyTopic(i, filterIds)),
    running: board.running.filter((i) => matchesAnyTopic(i, filterIds)),
    queued: board.queued.filter((i) => matchesAnyTopic(i, filterIds)),
    recentlyDone: board.recentlyDone.filter((i) => matchesAnyTopic(i, filterIds)),
    ...(board.sinceYouLeft
      ? { sinceYouLeft: board.sinceYouLeft.filter((i) => matchesAnyTopic(i, filterIds)) }
      : {}),
  };
}

export interface PartitionedRecentlyDone {
  sinceYouLeft: StatusBoardItem[];
  earlier: StatusBoardItem[];
  sinceYouLeftAt: string | null;
}

/**
 * Splits `recentlyDone` into true `sinceYouLeft` items (strictly after the
 * server-persisted `sinceYouLeftAt` watermark) and older `earlier` history.
 * When caught up (`sinceYouLeftAt` is null/missing), `sinceYouLeft` is `[]`
 * and every item sits in `earlier`.
 */
export function partitionRecentlyDone(
  board: Pick<StatusBoardResponse, "recentlyDone" | "sinceYouLeft" | "sinceYouLeftAt">,
): PartitionedRecentlyDone {
  const sinceYouLeftAt = board.sinceYouLeftAt ?? null;
  if (!sinceYouLeftAt) {
    return {
      sinceYouLeft: [],
      earlier: [...board.recentlyDone],
      sinceYouLeftAt: null,
    };
  }
  const watermarkMs = Date.parse(sinceYouLeftAt);
  const sinceYouLeftIds = board.sinceYouLeft ? new Set(board.sinceYouLeft.map((i) => i.id)) : null;

  const sinceYouLeft: StatusBoardItem[] = [];
  const earlier: StatusBoardItem[] = [];
  for (const item of board.recentlyDone) {
    const isNew =
      sinceYouLeftIds !== null
        ? sinceYouLeftIds.has(item.id)
        : Number.isFinite(watermarkMs) && Date.parse(item.updatedAt) > watermarkMs;
    if (isNew) sinceYouLeft.push(item);
    else earlier.push(item);
  }
  return { sinceYouLeft, earlier, sinceYouLeftAt };
}

/**
 * Returns the 0-based index of the first visible entry strictly after
 * `sinceYouLeftSeq`, or `-1` when caught up or no unread entry exists.
 */
export function findUnreadDividerEntryIndex(
  entries: readonly { seq: number }[],
  sinceYouLeftSeq: number | null | undefined,
): number {
  if (sinceYouLeftSeq == null) return -1;
  return entries.findIndex((e) => e.seq > sinceYouLeftSeq);
}

export function countStatusBoardByTopic(board: StatusBoardResponse): Map<string, number> {
  const counts = new Map<string, number>();
  const all = [...board.needsYou, ...board.running, ...board.queued, ...board.recentlyDone];
  for (const item of all) {
    const ids = new Set<string>();
    if (item.topicId) ids.add(item.topicId);
    for (const child of item.children ?? []) {
      if (child.topicId) ids.add(child.topicId);
    }
    for (const id of ids) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

export interface TopicScopeStat {
  need: number;
  run: number;
  done: number;
  lastTouchedAt: string | null;
}

function newestIso(a: string | null, b: string | undefined): string | null {
  if (!b) return a;
  if (!a) return b;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * Computes live need / run / done counts and latest activity timestamp per Topic
 * plus aggregate totals for the global Topic Scope breadcrumb popover.
 */
export function computeTopicScopeStats(board: StatusBoardResponse): {
  all: TopicScopeStat;
  byTopic: Map<string, TopicScopeStat>;
} {
  const all: TopicScopeStat = {
    need: board.needsYou.length,
    run: board.running.length,
    done: board.recentlyDone.length,
    lastTouchedAt: null,
  };
  const byTopic = new Map<string, TopicScopeStat>();

  const getOrInit = (topicId: string): TopicScopeStat => {
    let stat = byTopic.get(topicId);
    if (!stat) {
      stat = { need: 0, run: 0, done: 0, lastTouchedAt: null };
      byTopic.set(topicId, stat);
    }
    return stat;
  };

  for (const t of board.topics) {
    const stat = getOrInit(t.id);
    const ts = t.lastTouchedAt ?? t.updatedAt;
    stat.lastTouchedAt = newestIso(stat.lastTouchedAt, ts);
    all.lastTouchedAt = newestIso(all.lastTouchedAt, ts);
  }

  const recordSection = (items: readonly StatusBoardItem[], field: "need" | "run" | "done") => {
    for (const item of items) {
      const ts = item.updatedAt || item.createdAt;
      all.lastTouchedAt = newestIso(all.lastTouchedAt, ts);
      const ids = new Set<string>();
      if (item.topicId) ids.add(item.topicId);
      for (const child of item.children ?? []) {
        if (child.topicId) ids.add(child.topicId);
      }
      for (const id of ids) {
        const stat = getOrInit(id);
        stat[field] += 1;
        stat.lastTouchedAt = newestIso(stat.lastTouchedAt, ts);
      }
    }
  };

  recordSection(board.needsYou, "need");
  recordSection(board.running, "run");
  recordSection(board.recentlyDone, "done");

  return { all, byTopic };
}
