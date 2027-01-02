import { ArrowUpRight, BookOpen, ChevronRight } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  activeTurnsForOwner,
  api,
  data,
  openWiki,
  stepIntoBranch,
  subscribeThreadEvents,
  turnsStore,
} from "../../lib/app";
import { humanWikiLabel } from "../../lib/core";
import { formatThreadDuration, shortSha } from "../../lib/format";
import { useStore } from "../../lib/store";
import type { LedgerToolCall } from "../../lib/timeline";
import {
  extractMcpInnerToolName,
  formatToolCallDisplay,
  stripToolPrefixes,
  summarizeToolRun,
} from "../../lib/tool-format";
import type { ActiveTurnTool, ThreadEvent, ThreadRecord } from "../../lib/types";
import { ActivityMotion } from "../ui/activity-motion";
import { cn } from "../ui/utils";
import { TOOL_CATEGORY_ICONS, useToolEntityLookup } from "./shared";
import { ToolCallDetailBlock } from "./ToolRows";
import { formatWorkerStripStatus } from "./WorkerTranscriptPeek";

export const MAX_TOOL_TREE_DEPTH = 4;

/** Minimal normalized node shared by settled turns, live turns, and nested child threads. */
export interface ToolTreeNodeData {
  readonly id: string;
  readonly name: string;
  readonly label?: string;
  readonly summary?: string;
  readonly input?: unknown;
  readonly output?: string;
  readonly status: "pending" | "success" | "error";
  readonly durationMs?: number;
  /** Spawned child thread ID for `thread_fork` nodes. */
  readonly threadId?: string;
  /** Role of the forked thread (`supervisor`, `worker`, etc.). */
  readonly role?: string;
  /** Merged outcome when a `thread_land` or `thread_discard` was recorded in the same span. */
  readonly outcome?: "landed" | "discarded";
  readonly outcomeSummary?: string;
  /** Committed or proposed wiki node path for `wiki_propose` / `wiki_commit` nodes. */
  readonly wikiPath?: string;
  readonly gitCommit?: string;
  readonly proposalId?: string;
}

export function isThreadStatusLive(status: string | undefined): boolean {
  return (
    status === "active" ||
    status === "waiting_children" ||
    status === "waiting_approval" ||
    status === "waiting_human"
  );
}

export function canonicalToolBareName(name: string, input?: unknown, label?: string): string {
  const bare = stripToolPrefixes(name);
  if (bare !== "call_mcp_tool") return bare;
  return extractMcpInnerToolName(input, label) ?? bare;
}

function parseNestedToolArgsObject(input: unknown): Record<string, unknown> | null {
  const parseRec = (val: unknown): Record<string, unknown> | null => {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!trimmed.startsWith("{")) return null;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return val && typeof val === "object" && !Array.isArray(val)
      ? (val as Record<string, unknown>)
      : null;
  };
  const rec = parseRec(input);
  if (!rec) return null;
  return parseRec(rec["Arguments"] ?? rec["arguments"]) ?? rec;
}

function readToolInputTitle(input: unknown): string {
  const nested = parseNestedToolArgsObject(input);
  if (nested && typeof nested["title"] === "string") {
    return nested["title"].trim().toLowerCase();
  }
  if (typeof input === "string") {
    const m = /"title"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(input);
    if (m?.[1]) return m[1].trim().toLowerCase();
  }
  return "";
}

function readToolInputRole(input: unknown): string {
  const nested = parseNestedToolArgsObject(input);
  if (nested && typeof nested["role"] === "string") {
    return nested["role"].trim().toLowerCase();
  }
  if (typeof input === "string") {
    const m = /"role"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(input);
    if (m?.[1]) return m[1].trim().toLowerCase();
  }
  return "";
}

/** Returns true when a tool node spawns or references an internal `role === "reviewer"` thread. */
export function isReviewerToolNode(
  node: ToolTreeNodeData,
  threads: Readonly<Record<string, ThreadRecord | undefined>>,
): boolean {
  if (canonicalToolBareName(node.name, node.input, node.label) !== "thread_fork") return false;
  if (node.role === "reviewer" || readToolInputRole(node.input) === "reviewer") return true;
  const tid = extractInlineThreadId(node);
  return Boolean(tid && threads[tid]?.role === "reviewer");
}

function resolveStatusDotClass(status: string, isPendingTool: boolean): string {
  if (isPendingTool || status === "active" || status === "running") {
    return "bg-[var(--pf-green)] pf-live-dot";
  }
  if (status === "failed" || status === "error") return "bg-sem-danger";
  if (
    status === "ready_to_land" ||
    status === "waiting_approval" ||
    status === "waiting_human" ||
    status === "waiting_children"
  ) {
    return "bg-[var(--pf-amber)]";
  }
  if (status === "landed" || status === "success") return "bg-sem-success opacity-85";
  return "bg-subtle-foreground/75";
}

function extractInlineThreadId(node: ToolTreeNodeData): string | undefined {
  if (node.threadId?.startsWith("thr_")) return node.threadId;
  for (const raw of [node.output, node.summary, node.label]) {
    if (typeof raw !== "string") continue;
    const match = /\b(thr_[0-9A-Za-z_-]{6,})\b/.exec(raw);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function extractInlineWikiPath(node: ToolTreeNodeData): string | undefined {
  if (node.wikiPath?.startsWith("/")) return node.wikiPath;
  if (node.input && typeof node.input === "object" && !Array.isArray(node.input)) {
    const rawPath = (node.input as Record<string, unknown>)["path"];
    if (typeof rawPath === "string" && rawPath.trim().startsWith("/")) return rawPath.trim();
  }
  for (const raw of [node.label, node.summary]) {
    if (typeof raw === "string" && raw.trim().startsWith("/")) {
      return raw.trim().split(/\s+/)[0];
    }
  }
  return undefined;
}

export function nodesFromLedgerToolCalls(
  seq: number,
  tools: readonly LedgerToolCall[],
): ToolTreeNodeData[] {
  return tools.map((t, idx) => ({
    id: `l-${seq}-${idx}-${t.threadId ?? t.gitCommit ?? t.wikiPath ?? t.name}`,
    name: t.name,
    ...(t.label !== undefined ? { label: t.label } : {}),
    ...(t.summary !== undefined ? { summary: t.summary } : {}),
    status: t.ok ? "success" : "error",
    ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
    ...(t.threadId ? { threadId: t.threadId } : {}),
    ...(t.role ? { role: t.role } : {}),
    ...(t.outcome ? { outcome: t.outcome } : {}),
    ...(t.outcomeSummary ? { outcomeSummary: t.outcomeSummary } : {}),
    ...(t.wikiPath ? { wikiPath: t.wikiPath } : {}),
    ...(t.gitCommit ? { gitCommit: t.gitCommit } : {}),
    ...(t.proposalId ? { proposalId: t.proposalId } : {}),
  }));
}

interface DetailedTraceApiTool {
  name: string;
  label?: string;
  args?: unknown;
  output?: string;
  summary?: string;
  ok: boolean;
  durationMs?: number;
  threadId?: string;
  wikiPath?: string;
  gitCommit?: string;
  proposalId?: string;
}

export function nodesFromTraceApiTools(
  seq: number,
  tools: readonly DetailedTraceApiTool[],
): ToolTreeNodeData[] {
  return tools.map((t, idx) => ({
    id: `tr-${seq}-${idx}-${t.threadId ?? t.gitCommit ?? t.wikiPath ?? t.name}`,
    name: t.name,
    ...(t.label !== undefined ? { label: t.label } : {}),
    ...(t.args !== undefined ? { input: t.args } : {}),
    ...(t.output !== undefined ? { output: t.output } : {}),
    ...(t.summary !== undefined ? { summary: t.summary } : {}),
    status: t.ok ? "success" : "error",
    ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
    ...(t.threadId ? { threadId: t.threadId } : {}),
    ...(t.wikiPath ? { wikiPath: t.wikiPath } : {}),
    ...(t.gitCommit ? { gitCommit: t.gitCommit } : {}),
    ...(t.proposalId ? { proposalId: t.proposalId } : {}),
  }));
}

export function nodesFromActiveTurnTools(tools: readonly ActiveTurnTool[]): ToolTreeNodeData[] {
  return tools.map((t) => ({
    id: `live-${t.callId}`,
    name: t.tool,
    ...(t.input !== undefined ? { input: t.input } : {}),
    ...(t.output !== undefined ? { output: t.output } : {}),
    ...(t.summary !== undefined ? { summary: t.summary } : {}),
    status: t.status,
    ...(t.threadId ? { threadId: t.threadId } : {}),
    ...(t.wikiPath ? { wikiPath: t.wikiPath } : {}),
    ...(t.gitCommit ? { gitCommit: t.gitCommit } : {}),
    ...(t.proposalId ? { proposalId: t.proposalId } : {}),
  }));
}

/**
 * Builds ordered inline tree nodes from a child thread's event stream, pairing
 * `tool_call`/`tool_result` with inline `thread_fork` events so sub-agents render
 * at the exact step they were spawned rather than in a detached header box.
 */
export function nodesFromThreadEvents(
  events: readonly ThreadEvent[],
  liveTools: readonly ActiveTurnTool[] = [],
): ToolTreeNodeData[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const nodes: ToolTreeNodeData[] = [];
  const toolIdxByCallId = new Map<string, number>();
  const forkIdxByChildId = new Map<string, number>();
  const existingCallIds = new Set<string>();

  for (const ev of ordered) {
    if (ev.kind === "tool_call") {
      existingCallIds.add(ev.callId);
      const idx = nodes.length;
      toolIdxByCallId.set(ev.callId, idx);
      nodes.push({
        id: `te-${ev.seq}-${ev.callId}`,
        name: ev.tool,
        input: ev.input,
        status: "pending",
      });
      continue;
    }
    if (ev.kind === "tool_result") {
      existingCallIds.add(ev.callId);
      const idx = toolIdxByCallId.get(ev.callId);
      const patch = {
        status: ev.ok ? ("success" as const) : ("error" as const),
        summary: ev.summary,
        ...(ev.output !== undefined ? { output: ev.output } : {}),
        ...(ev.threadId ? { threadId: ev.threadId } : {}),
        ...(ev.wikiPath ? { wikiPath: ev.wikiPath } : {}),
        ...(ev.gitCommit ? { gitCommit: ev.gitCommit } : {}),
        ...(ev.proposalId ? { proposalId: ev.proposalId } : {}),
      };
      if (idx !== undefined && nodes[idx]) {
        nodes[idx] = { ...nodes[idx]!, ...patch };
        if (ev.threadId) forkIdxByChildId.set(ev.threadId, idx);
      } else {
        const newIdx = nodes.length;
        nodes.push({
          id: `te-${ev.seq}-${ev.callId}`,
          name: ev.tool,
          ...patch,
        });
        if (ev.threadId) forkIdxByChildId.set(ev.threadId, newIdx);
      }
      continue;
    }
    if (ev.kind === "thread_fork") {
      // Forward match: exact threadId -> input title -> oldest unmatched `thread_fork` call.
      const wantedTitle = ev.title.trim().toLowerCase();
      let exactIdx: number | undefined;
      let titleIdx: number | undefined;
      let firstUnmatchedIdx: number | undefined;
      for (let i = 0; i < nodes.length; i++) {
        const candidate = nodes[i]!;
        if (
          canonicalToolBareName(candidate.name, candidate.input, candidate.label) !== "thread_fork"
        ) {
          continue;
        }
        if (candidate.threadId === ev.childId) {
          exactIdx = i;
          break;
        }
        if (!candidate.threadId) {
          if (firstUnmatchedIdx === undefined) firstUnmatchedIdx = i;
          if (
            titleIdx === undefined &&
            wantedTitle &&
            readToolInputTitle(candidate.input) === wantedTitle
          ) {
            titleIdx = i;
          }
        }
      }
      const matchedIdx = exactIdx ?? titleIdx ?? firstUnmatchedIdx;
      if (matchedIdx !== undefined && nodes[matchedIdx]) {
        const cur = nodes[matchedIdx]!;
        nodes[matchedIdx] = {
          ...cur,
          threadId: ev.childId,
          role: cur.role ?? ev.role,
          label: cur.label ?? ev.title,
        };
        forkIdxByChildId.set(ev.childId, matchedIdx);
      } else {
        const idx = nodes.length;
        forkIdxByChildId.set(ev.childId, idx);
        nodes.push({
          id: `tf-${ev.seq}-${ev.childId}`,
          name: "thread_fork",
          label: ev.title,
          threadId: ev.childId,
          role: ev.role,
          status: "success",
        });
      }
      continue;
    }
    if (ev.kind === "thread_land") {
      const idx = forkIdxByChildId.get(ev.childId);
      if (idx !== undefined && nodes[idx]) {
        nodes[idx] = { ...nodes[idx]!, outcome: "landed", outcomeSummary: ev.summary };
      }
      continue;
    }
    if (ev.kind === "thread_discard") {
      const idx = forkIdxByChildId.get(ev.childId);
      if (idx !== undefined && nodes[idx]) {
        nodes[idx] = { ...nodes[idx]!, outcome: "discarded", outcomeSummary: ev.reason };
      }
    }
  }

  for (const lt of liveTools) {
    if (existingCallIds.has(lt.callId)) continue;
    nodes.push({
      id: `live-${lt.callId}`,
      name: lt.tool,
      ...(lt.input !== undefined ? { input: lt.input } : {}),
      ...(lt.output !== undefined ? { output: lt.output } : {}),
      ...(lt.summary !== undefined ? { summary: lt.summary } : {}),
      status: lt.status,
      ...(lt.threadId ? { threadId: lt.threadId } : {}),
      ...(lt.wikiPath ? { wikiPath: lt.wikiPath } : {}),
      ...(lt.gitCommit ? { gitCommit: lt.gitCommit } : {}),
      ...(lt.proposalId ? { proposalId: lt.proposalId } : {}),
    });
  }

  return nodes;
}

/** Summarizes a list of tool nodes with live descendant awareness and supervisor wording. */
export function summarizeToolTreeNodes(
  nodes: readonly ToolTreeNodeData[],
  threads: Readonly<Record<string, ThreadRecord | undefined>>,
): { text: string; anyRunning: boolean; anyFailed: boolean } {
  let anyRunning = false;
  let anyFailed = false;
  let supervisorCount = 0;

  const entries = nodes.map((n) => {
    const bare = canonicalToolBareName(n.name, n.input, n.label);
    const tid = bare === "thread_fork" ? extractInlineThreadId(n) : undefined;
    const thr = tid ? threads[tid] : undefined;
    const effectiveRole =
      n.role ??
      thr?.role ??
      (n.input && typeof n.input === "object" && !Array.isArray(n.input)
        ? String((n.input as Record<string, unknown>)["role"] ?? "")
        : "");
    if (bare === "thread_fork" && effectiveRole === "supervisor") {
      supervisorCount += 1;
    }
    const status = n.outcome ?? thr?.status;
    if (n.status === "pending" || (status && isThreadStatusLive(status))) {
      anyRunning = true;
    }
    if (n.status === "error" || status === "failed") {
      anyFailed = true;
    }
    return {
      name: n.name,
      label: n.label,
      summary: n.summary,
      ok: n.status !== "error",
      durationMs: n.durationMs,
    };
  });

  let text = nodes.length > 0 ? summarizeToolRun(entries) : "Ran tools";
  if (supervisorCount > 0) {
    text =
      supervisorCount === 1
        ? text.replace(/\bstarted 1 worker\b/i, (m) =>
            m[0] === "S" ? "Started 1 supervisor" : "started 1 supervisor",
          )
        : text.replace(new RegExp(`\\bstarted ${supervisorCount} workers\\b`, "i"), (m) =>
            m[0] === "S"
              ? `Started ${supervisorCount} supervisors`
              : `started ${supervisorCount} supervisors`,
          );
  }
  if (anyRunning && !/\brunning\b/i.test(text)) {
    text = `${text} · Running`;
  } else if (anyFailed && !/\bfailed\b/i.test(text)) {
    text = `${text} · Failed`;
  }
  return { text, anyRunning, anyFailed };
}

/** Lazy inline loader for an expanded child thread's own tool tree. */
const NestedThreadChildren = memo(function NestedThreadChildren({
  threadId,
  depth,
  visitedIds,
  hideReviewers = false,
}: {
  threadId: string;
  depth: number;
  visitedIds: ReadonlySet<string>;
  hideReviewers?: boolean;
}) {
  const storeThread = useStore(data, (s) => s.threads[threadId]);
  const liveTurn = useStore(turnsStore, (s) => activeTurnsForOwner(s.turns, threadId)[0]);
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqGenRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchThread = useCallback(
    async (silent: boolean) => {
      const gen = ++reqGenRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const detail = await api().thread(threadId, "full", 120);
        if (gen !== reqGenRef.current) return;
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
          setError(err instanceof Error ? err.message : "Could not load agent trace");
        }
      } finally {
        if (gen === reqGenRef.current) setLoading(false);
      }
    },
    [threadId],
  );

  useEffect(() => {
    setEvents([]);
    void fetchThread(false);
    const schedule = () => {
      if (timerRef.current !== null) return;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void fetchThread(true);
      }, 250);
    };
    const unsubscribe = subscribeThreadEvents(threadId, schedule);
    return () => {
      unsubscribe();
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      reqGenRef.current += 1;
    };
  }, [fetchThread, threadId]);

  const rawNodes = useMemo(
    () => nodesFromThreadEvents(events, liveTurn?.tools ?? []),
    [events, liveTurn?.tools],
  );
  const childReviewerKey = useStore(data, (s) => {
    if (!hideReviewers) return "";
    return rawNodes
      .map((n) => {
        const tid = extractInlineThreadId(n);
        return tid && s.threads[tid]?.role === "reviewer" ? tid : "";
      })
      .filter(Boolean)
      .join(",");
  });
  const nodes = useMemo(() => {
    if (!hideReviewers) return rawNodes;
    void childReviewerKey;
    const threads = data.get().threads;
    return rawNodes.filter((n) => !isReviewerToolNode(n, threads));
  }, [hideReviewers, rawNodes, childReviewerKey]);

  const nextVisited = useMemo(() => {
    const next = new Set(visitedIds);
    next.add(threadId);
    return next;
  }, [visitedIds, threadId]);

  const landSummary = storeThread?.landSummary?.trim();
  const isLive = isThreadStatusLive(storeThread?.status);

  return (
    <div
      data-tool-tree-children={threadId}
      className="mt-0.5 ml-2.5 flex flex-col gap-0.5 border-l border-border-seam/70 pl-2.5"
    >
      {loading && nodes.length === 0 ? (
        <div className="py-0.5 text-[11.5px] text-subtle-foreground">Loading trace…</div>
      ) : null}
      {!loading && error && nodes.length === 0 ? (
        <div className="py-0.5 text-[11.5px] text-destructive-text">{error}</div>
      ) : null}
      {nodes.map((child) => (
        <ToolTreeNodeRow
          key={child.id}
          node={child}
          depth={depth + 1}
          visitedIds={nextVisited}
          defaultExpandLive={isLive}
          hideReviewers={hideReviewers}
        />
      ))}
      {!loading && !error && nodes.length === 0 ? (
        <div className="py-0.5 text-[11.5px] text-subtle-foreground">
          {landSummary || (isLive ? "Starting…" : "No tool events recorded.")}
        </div>
      ) : null}
    </div>
  );
});

export const ToolTreeNodeRow = memo(function ToolTreeNodeRow({
  node,
  depth,
  visitedIds,
  defaultExpandLive = false,
  hideReviewers = false,
}: {
  node: ToolTreeNodeData;
  depth: number;
  visitedIds: ReadonlySet<string>;
  defaultExpandLive?: boolean;
  hideReviewers?: boolean;
}) {
  const lookup = useToolEntityLookup();
  const bare = canonicalToolBareName(node.name, node.input, node.label);
  const isAgentFork = bare === "thread_fork";
  const isWikiEdit = bare === "wiki_propose" || bare === "wiki_commit";
  const threadId = isAgentFork ? extractInlineThreadId(node) : undefined;
  const wikiPath = isWikiEdit ? extractInlineWikiPath(node) : undefined;

  const thread = useStore(data, (s) => (threadId ? s.threads[threadId] : undefined));
  const isCycle = Boolean(threadId && visitedIds.has(threadId));
  const canExpandAgent = Boolean(threadId && !isCycle && depth < MAX_TOOL_TREE_DEPTH);

  const effectiveStatus = isAgentFork
    ? (node.outcome ?? thread?.status ?? (node.status === "error" ? "failed" : "active"))
    : node.status === "error"
      ? "error"
      : node.status === "pending"
        ? "pending"
        : "success";
  const isLiveAgent = isAgentFork && isThreadStatusLive(effectiveStatus);
  const isPendingTool = !isAgentFork && node.status === "pending";
  const hasDetail = node.input !== undefined || Boolean(node.output);

  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? (defaultExpandLive && isLiveAgent && canExpandAgent);

  const display = useMemo(
    () =>
      formatToolCallDisplay(
        {
          name: node.name,
          label: node.label,
          summary: node.summary,
          input: node.input,
          output: node.output,
          ok: node.status !== "error",
          status: node.status,
          durationMs: node.durationMs,
        },
        lookup,
      ),
    [node, lookup],
  );

  const effectiveRole =
    node.role ??
    thread?.role ??
    (node.input && typeof node.input === "object" && !Array.isArray(node.input)
      ? String((node.input as Record<string, unknown>)["role"] ?? "")
      : "");

  const verb = isAgentFork
    ? effectiveRole === "supervisor"
      ? "Started supervisor"
      : "Started worker"
    : isWikiEdit
      ? "Updated wiki"
      : display.verb;

  const subject = isAgentFork
    ? (thread?.title ?? display.subject ?? node.label ?? "Sub-agent")
    : isWikiEdit
      ? wikiPath
        ? humanWikiLabel(wikiPath)
        : display.subject
      : display.subject;

  const showDetail =
    !isAgentFork && display.detail && display.detail.trim().length > 0 ? display.detail : undefined;
  const Icon = isWikiEdit ? BookOpen : TOOL_CATEGORY_ICONS[display.category];
  const agentMeta = isAgentFork ? formatWorkerStripStatus(effectiveStatus) : null;
  const durationText = isAgentFork ? formatThreadDuration(thread) : "";
  const isError = effectiveStatus === "error" || effectiveStatus === "failed";

  if (isAgentFork) {
    return (
      <div
        data-tool-tree-node="agent"
        data-tool-tree-thread={threadId}
        data-worker-status={effectiveStatus}
        className="min-w-0"
      >
        <div className="group/ttrow flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-[5px] px-1.5 py-0.5 text-[12px] leading-5 transition-colors hover:bg-state-hover/65">
          {canExpandAgent ? (
            <button
              type="button"
              data-tool-tree-toggle="agent"
              aria-expanded={open}
              onClick={() => setManualOpen(!open)}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
            >
              <ChevronRight
                className={cn(
                  "size-3 shrink-0 text-subtle-foreground transition-transform duration-150 ease-out",
                  open && "rotate-90",
                )}
              />
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  resolveStatusDotClass(effectiveStatus, false),
                )}
              />
              <span className="shrink-0 text-subtle-foreground">{verb}</span>
              <span className="min-w-0 truncate font-medium text-foreground">{subject}</span>
              {agentMeta ? (
                <span className={cn("shrink-0 text-[11px] font-medium", agentMeta.labelClass)}>
                  {isLiveAgent ? (
                    <ActivityMotion motion="shine" active>
                      {agentMeta.label}
                    </ActivityMotion>
                  ) : (
                    agentMeta.label
                  )}
                </span>
              ) : null}
              {durationText ? (
                <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
                  {durationText}
                </span>
              ) : null}
            </button>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="size-3 shrink-0" aria-hidden="true" />
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  resolveStatusDotClass(effectiveStatus, false),
                )}
              />
              <span className="shrink-0 text-subtle-foreground">{verb}</span>
              <span className="min-w-0 truncate font-medium text-foreground">{subject}</span>
              {agentMeta ? (
                <span className={cn("shrink-0 text-[11px] font-medium", agentMeta.labelClass)}>
                  {agentMeta.label}
                </span>
              ) : null}
              {isCycle ? (
                <span className="shrink-0 text-[11px] text-subtle-foreground">(cycle)</span>
              ) : null}
            </div>
          )}
          {threadId ? (
            <button
              type="button"
              data-open-worker-tab=""
              onClick={(e) => {
                e.stopPropagation();
                stepIntoBranch(threadId);
              }}
              title="Open in Tab"
              className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-[11px] font-medium text-sem-info hover:underline"
            >
              <span>Open in Tab</span>
              <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.8} />
            </button>
          ) : null}
        </div>
        {open && threadId && canExpandAgent ? (
          <NestedThreadChildren
            threadId={threadId}
            depth={depth}
            visitedIds={visitedIds}
            hideReviewers={hideReviewers}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div data-tool-tree-node={isWikiEdit ? "wiki" : "tool"} className="min-w-0">
      <div
        className={cn(
          "flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-[5px] px-1.5 py-0.5 text-[12px] leading-5 transition-colors hover:bg-state-hover/55",
          isError ? "text-destructive-text" : "text-subtle-foreground",
        )}
      >
        <span className="size-3 shrink-0" aria-hidden="true" />
        <Icon
          className={cn(
            "size-3 shrink-0",
            isError
              ? "text-destructive-text"
              : isWikiEdit
                ? "text-sem-info/90"
                : isPendingTool
                  ? "text-foreground"
                  : "text-subtle-foreground",
          )}
          strokeWidth={1.65}
        />
        {hasDetail ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setManualOpen(!open)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
          >
            <span className="shrink-0 text-subtle-foreground">
              {isPendingTool ? (
                <ActivityMotion motion="shine" active>
                  {verb}
                </ActivityMotion>
              ) : (
                verb
              )}
            </span>
            {subject ? (
              <span
                className="min-w-0 truncate font-medium text-foreground/90"
                title={
                  wikiPath
                    ? node.gitCommit
                      ? `${wikiPath} · ${shortSha(node.gitCommit)}`
                      : wikiPath
                    : subject
                }
              >
                {subject}
              </span>
            ) : null}
            {showDetail ? (
              <span
                className={cn(
                  "min-w-0 truncate text-[11.5px]",
                  isError ? "text-destructive-text/90" : "text-subtle-foreground",
                )}
              >
                {showDetail}
              </span>
            ) : null}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="shrink-0 text-subtle-foreground">{verb}</span>
            {subject ? (
              <span
                className="min-w-0 truncate font-medium text-foreground/90"
                title={
                  wikiPath
                    ? node.gitCommit
                      ? `${wikiPath} · ${shortSha(node.gitCommit)}`
                      : wikiPath
                    : subject
                }
              >
                {subject}
              </span>
            ) : null}
            {showDetail ? (
              <span
                className={cn(
                  "min-w-0 truncate text-[11.5px]",
                  isError ? "text-destructive-text/90" : "text-subtle-foreground",
                )}
              >
                {showDetail}
              </span>
            ) : null}
          </div>
        )}
        {isPendingTool ? (
          <span className="shrink-0 text-[11px] font-medium text-[var(--pf-green)]">Running</span>
        ) : isError ? (
          <span className="shrink-0 text-[11px] font-medium text-destructive-text">Failed</span>
        ) : null}
        {isWikiEdit && wikiPath ? (
          <button
            type="button"
            data-wiki-inline-open=""
            onClick={(e) => {
              e.stopPropagation();
              openWiki(wikiPath);
            }}
            title={`Open ${wikiPath} in Wiki`}
            className="shrink-0 cursor-pointer text-[11px] font-medium text-sem-info hover:underline"
          >
            Open
          </button>
        ) : null}
        {hasDetail ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? "Collapse tool details" : "Expand tool details"}
            onClick={() => setManualOpen(!open)}
            className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground/75 hover:text-foreground"
          >
            <ChevronRight
              className={cn(
                "size-3 transition-transform duration-150 ease-out",
                open && "rotate-90",
              )}
            />
          </button>
        ) : null}
      </div>
      {open && hasDetail ? (
        <div className="ml-5 pt-1 pb-1">
          <ToolCallDetailBlock toolName={node.name} input={node.input} output={node.output} />
        </div>
      ) : null}
    </div>
  );
});

/**
 * Unified inline collapsible ToolTree for Main turns (settled & live).
 * Always visible as a single calm summary line directly above Main's reply —
 * collapsed by default when settled, auto-expanded for active branches when live.
 */
export const TurnToolTree = memo(function TurnToolTree({
  seq,
  toolCalls,
  traceRef,
  liveNodes,
  timeLabel,
  hideReviewers = true,
}: {
  seq?: number;
  toolCalls?: readonly LedgerToolCall[];
  traceRef?: string;
  liveNodes?: readonly ToolTreeNodeData[];
  timeLabel?: string;
  hideReviewers?: boolean;
}) {
  const serverKey = useStore(data, (s) => `${s.mode}:${s.baseUrl}:${s.host}`);
  const traceScopeKey = `${serverKey}\0${seq ?? ""}`;
  const isLiveTurn = Boolean(liveNodes);
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [loadedTools, setLoadedTools] = useState<readonly DetailedTraceApiTool[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const reqGenRef = useRef(0);
  const loadedScopeRef = useRef<string>(traceScopeKey);

  if (loadedScopeRef.current !== traceScopeKey) {
    loadedScopeRef.current = traceScopeKey;
    reqGenRef.current += 1;
    if (loadedTools !== null) setLoadedTools(null);
    if (loading) setLoading(false);
    if (failed) setFailed(false);
  }

  useEffect(() => {
    return () => {
      reqGenRef.current += 1;
    };
  }, []);

  const baseNodes = useMemo<ToolTreeNodeData[]>(() => {
    if (liveNodes) return [...liveNodes];
    if (toolCalls?.length) return nodesFromLedgerToolCalls(seq ?? 0, toolCalls);
    if (loadedTools?.length) return nodesFromTraceApiTools(seq ?? 0, loadedTools);
    return [];
  }, [liveNodes, toolCalls, loadedTools, seq]);

  // Scope store subscription strictly to threadIds referenced by this tree's nodes
  // so unrelated thread updates never re-render every visible collapsed turn.
  const referencedThreadKey = useStore(data, (s) => {
    const parts: string[] = [];
    for (const n of baseNodes) {
      const tid = extractInlineThreadId(n);
      if (!tid) continue;
      const t = s.threads[tid];
      parts.push(`${tid}:${t?.role ?? ""}:${t?.status ?? ""}:${t?.sealedAt ?? ""}`);
    }
    return parts.join("|");
  });

  const resolvedNodes = useMemo(() => {
    void referencedThreadKey;
    const threads = data.get().threads;
    if (!hideReviewers) return baseNodes;
    return baseNodes.filter((n) => !isReviewerToolNode(n, threads));
  }, [baseNodes, hideReviewers, referencedThreadKey]);

  const summary = useMemo(() => {
    void referencedThreadKey;
    return summarizeToolTreeNodes(resolvedNodes, data.get().threads);
  }, [resolvedNodes, referencedThreadKey]);

  const defaultOpen = isLiveTurn || summary.anyRunning;
  const open = manualOpen ?? defaultOpen;

  const toggle = () => {
    const next = !open;
    setManualOpen(next);
    if (
      next &&
      !isLiveTurn &&
      !toolCalls?.length &&
      traceRef &&
      seq !== undefined &&
      !loadedTools &&
      !loading &&
      !failed
    ) {
      const gen = ++reqGenRef.current;
      const expectedScope = traceScopeKey;
      setLoading(true);
      api()
        .get<{ tools?: readonly DetailedTraceApiTool[] }>(`/api/v1/ledger/${seq}/trace`)
        .then((res) => {
          if (gen !== reqGenRef.current || loadedScopeRef.current !== expectedScope) return;
          const liveData = data.get();
          const currentScope = `${liveData.mode}:${liveData.baseUrl}:${liveData.host}\0${seq ?? ""}`;
          if (currentScope !== expectedScope) return;
          setLoadedTools(res.tools ?? []);
        })
        .catch(() => {
          if (gen !== reqGenRef.current || loadedScopeRef.current !== expectedScope) return;
          setFailed(true);
        })
        .finally(() => {
          if (gen === reqGenRef.current) setLoading(false);
        });
    }
  };

  const emptyVisited = useMemo(() => new Set<string>(), []);
  if (!isLiveTurn && resolvedNodes.length === 0 && !traceRef) return null;
  if (isLiveTurn && resolvedNodes.length === 0) return null;

  const dotClass = summary.anyRunning
    ? "bg-[var(--pf-green)] pf-live-dot"
    : summary.anyFailed
      ? "bg-sem-danger"
      : "bg-subtle-foreground/65";

  return (
    <div
      data-tool-tree=""
      data-tool-tree-state={open ? "expanded" : "collapsed"}
      data-tool-tree-live={isLiveTurn || summary.anyRunning ? "true" : undefined}
      className="mb-1.5"
    >
      <button
        type="button"
        data-tool-tree-toggle="turn"
        aria-expanded={open}
        onClick={toggle}
        className="group/tt -ml-1 flex w-full max-w-full cursor-pointer items-center gap-2 rounded-[6px] px-1 py-0.5 text-left text-[12px] leading-5 text-muted-foreground transition-colors hover:bg-state-hover/70 hover:text-foreground"
      >
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-subtle-foreground transition-transform duration-150 ease-out",
            open && "rotate-90",
          )}
        />
        <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
        <span className="min-w-0 truncate font-medium">
          {summary.anyRunning ? (
            <ActivityMotion motion="shine" active>
              {summary.text}
            </ActivityMotion>
          ) : (
            summary.text
          )}
        </span>
        <span className="min-w-0 flex-1" />
        {timeLabel ? (
          <span className="shrink-0 tabular-nums text-[11px] text-subtle-foreground">
            {timeLabel}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          data-tool-tree-body=""
          className="mt-0.5 ml-1.5 flex flex-col gap-0.5 border-l border-border-seam/70 pl-2"
        >
          {loading ? (
            <div className="px-1.5 py-0.5 text-[11.5px] text-subtle-foreground">
              Loading tool trace…
            </div>
          ) : null}
          {failed && !loading ? (
            <div className="px-1.5 py-0.5 text-[11.5px] text-subtle-foreground">
              Trace unavailable
            </div>
          ) : null}
          {!loading &&
            resolvedNodes.map((node) => (
              <ToolTreeNodeRow
                key={node.id}
                node={node}
                depth={0}
                visitedIds={emptyVisited}
                defaultExpandLive={isLiveTurn || summary.anyRunning}
                hideReviewers={hideReviewers}
              />
            ))}
        </div>
      ) : null}
    </div>
  );
});
