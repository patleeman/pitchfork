// Workbench tab for inspecting autonomous Workers/Supervisors (read-only) or
// continuing interactive human-created Branches while Main stays anchored.

import {
  AlertCircle,
  ArrowUp,
  BookOpen,
  ChevronRight,
  Cpu,
  FileDiff,
  FileText,
  GitBranch,
  Hash,
  LayoutGrid,
  Loader2,
  MessageSquare,
  Search,
  Sparkles,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { appendComposerDraft, readDraft, threadDraftKey, writeDraft } from "../components/Composer";
import { NextCard } from "../components/NextCard";
import { canonicalToolBareName, ToolTreeNodeRow } from "../components/transcript/ToolTree";
import { CadenceDisclosureRow } from "../components/ui/activity-row";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/utils";
import {
  activeTurnsForOwner,
  api,
  data,
  designsCacheStore,
  discardWorker,
  draftMainComposer,
  jumpToSeq,
  landWorker,
  notify,
  openArtifact,
  pagesCacheStore,
  sendMessage,
  setTopicFilter,
  steerWorker,
  stepIntoBranch,
  turnsStore,
} from "../lib/app";
import { formatReflectionMarkdown } from "../lib/core";
import { wantsTourMode } from "../lib/embed";
import {
  clockTime,
  computeWorkerStats,
  formatFriendlyModelName,
  getChildThreads,
  isInteractiveBranch,
  parseForkRefSeq,
  splitAssignmentPrompt,
} from "../lib/format";
import { hydrateMermaid, renderMarkdown, renderStreamingMarkdown } from "../lib/markdown";
import { cleanAssistantStreamingText, parseNextDirective } from "../lib/next-directive";
import { useStore } from "../lib/store";
import {
  formatToolCallDisplay,
  type ToolCategory,
  type ToolEntityLink,
  type ToolEntityLookup,
} from "../lib/tool-format";
import type {
  MergeMode,
  SegmentRecord,
  ThreadEvent,
  ThreadRecord,
  ThreadStatus,
} from "../lib/types";

const SEALED_STATUSES = new Set<string>(["landed", "discarded", "failed"]);

/** Checks whether a worker action panel remains eligible for the thread's current state. */
export function isWorkerPanelEligible(
  panel: "steer" | "land" | "discard",
  thread: Pick<ThreadRecord, "status"> | null | undefined,
  opts: { isBranch: boolean; isRunning: boolean; sealed: boolean },
): boolean {
  if (opts.isBranch || !thread) return false;
  if (panel === "steer") return opts.isRunning;
  if (panel === "land") return thread.status === "ready_to_land";
  return !opts.sealed && thread.status !== "landed" && thread.status !== "discarded";
}

export { isInteractiveBranch, parseForkRefSeq };

/** Formats a wire ThreadStatus into a human-readable badge label. */
export function formatThreadStatusLabel(status: ThreadStatus | string): string {
  switch (status) {
    case "active":
      return "active";
    case "waiting_approval":
      return "waiting approval";
    case "waiting_human":
      return "waiting human";
    case "waiting_children":
      return "waiting children";
    case "ready_to_land":
      return "ready to land";
    case "landed":
      return "landed";
    case "discarded":
      return "discarded";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    default:
      return status.replace(/_/g, " ").trim() || "unknown";
  }
}

/** Strips redundant Pitchfork MCP tool prefixes for compact transcript rows. */
export function formatToolDisplayName(tool: string): string {
  return tool.replace(/^mcp_pitchfork_pitchfork_/, "").replace(/^mcp_pitchfork_/, "");
}

/** Returns the composer placeholder for interactive Branches (null for read-only Workers). */
export function threadComposerPlaceholder(
  thread: Pick<ThreadRecord, "interactive" | "role"> | undefined,
): string | null {
  return isInteractiveBranch(thread) ? "Message this branch…" : null;
}

/** Formats the pre-filled Main composer prompt for redirecting a Worker or Supervisor. */
export function formatTellMainDraft(title?: string): string {
  const clean = title?.trim() || "this worker";
  return `About worker "${clean}": `;
}

/** Returns true when a thread is actively executing (live turn or active status) and not sealed. */
export function isThreadRunning(thread: ThreadRecord | undefined, hasLiveTurn: boolean): boolean {
  if (isThreadSealed(thread)) return false;
  return hasLiveTurn || thread?.status === "active";
}

/** Returns true when a thread is sealed and no longer accepts messages or steers. */
export function isThreadSealed(thread: ThreadRecord | undefined): boolean {
  if (!thread) return false;
  return Boolean(thread.sealedAt) || SEALED_STATUSES.has(thread.status);
}

export type ThreadTranscriptItem =
  | { kind: "message"; key: string; seq: number; ts: string; actor: string; text: string }
  | { kind: "thinking"; key: string; seq: number; ts: string; text: string }
  | {
      kind: "tool";
      key: string;
      seq: number;
      ts: string;
      callId: string;
      tool: string;
      rawTool?: string;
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
  | { kind: "error"; key: string; seq: number; ts: string; message: string }
  | { kind: "notice"; key: string; seq: number; ts: string; label: string; detail?: string };

/** Pairs tool calls with results and projects raw ThreadEvents into clean render rows. */
export function buildThreadTranscriptItems(events: readonly ThreadEvent[]): ThreadTranscriptItem[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const items: ThreadTranscriptItem[] = [];
  const toolIndexByCallId = new Map<string, number>();

  for (const event of sorted) {
    switch (event.kind) {
      case "message":
        items.push({
          kind: "message",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          actor: event.actor,
          text: event.text,
        });
        break;
      case "thinking":
        if (event.text.trim()) {
          items.push({
            kind: "thinking",
            key: `ev-${event.seq}`,
            seq: event.seq,
            ts: event.ts,
            text: event.text,
          });
        }
        break;
      case "tool_call": {
        const idx = items.length;
        toolIndexByCallId.set(event.callId, idx);
        items.push({
          kind: "tool",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          callId: event.callId,
          tool: formatToolDisplayName(event.tool),
          rawTool: event.tool,
          input: event.input,
          status: "pending",
        });
        break;
      }
      case "tool_result": {
        const existingIdx = toolIndexByCallId.get(event.callId);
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
            key: `ev-${event.seq}`,
            seq: event.seq,
            ts: event.ts,
            callId: event.callId,
            tool: formatToolDisplayName(event.tool),
            rawTool: event.tool,
            input: undefined,
            status: event.ok ? "success" : "error",
            summary: event.summary,
            ...(event.output !== undefined ? { output: event.output } : {}),
            ...linkage,
          });
        }
        break;
      }
      case "error":
        items.push({
          kind: "error",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          message: event.message,
        });
        break;
      case "thread_fork": {
        const wantedTitle = event.title.trim().toLowerCase();
        let exactIdx: number | undefined;
        let titleIdx: number | undefined;
        let firstUnmatchedIdx: number | undefined;
        for (let i = 0; i < items.length; i++) {
          const cur = items[i];
          if (cur?.kind !== "tool") continue;
          if (
            canonicalToolBareName(cur.rawTool ?? cur.tool, cur.input, cur.summary) !== "thread_fork"
          ) {
            continue;
          }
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
          const cur = items[matchedIdx] as Extract<ThreadTranscriptItem, { kind: "tool" }>;
          items[matchedIdx] = {
            ...cur,
            threadId: event.childId,
            role: cur.role ?? event.role,
          };
        } else {
          items.push({
            kind: "tool",
            key: `ev-${event.seq}`,
            seq: event.seq,
            ts: event.ts,
            callId: `fork-${event.childId}`,
            tool: "thread_fork",
            rawTool: "thread_fork",
            input: { title: event.title, role: event.role },
            status: "success",
            threadId: event.childId,
            role: event.role,
          });
        }
        break;
      }
      case "thread_land":
        items.push({
          kind: "notice",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          label: "Landed child thread",
          detail: event.summary,
        });
        break;
      case "thread_discard":
        items.push({
          kind: "notice",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          label: "Discarded child thread",
          detail: event.reason,
        });
        break;
      case "approval":
        items.push({
          kind: "notice",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          label: `Approval ${event.status}`,
          detail: event.decision ? `${event.summary} (${event.decision})` : event.summary,
        });
        break;
      case "compaction":
        items.push({
          kind: "notice",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          label: "Context compacted",
          ...(event.summary ? { detail: event.summary } : {}),
        });
        break;
      case "segment_sealed":
        items.push({
          kind: "notice",
          key: `ev-${event.seq}`,
          seq: event.seq,
          ts: event.ts,
          label: `Session segment sealed (${event.provider})`,
          detail: event.reason,
        });
        break;
    }
  }

  return items;
}

const ThreadAssistantMessage = memo(function ThreadAssistantMessage({
  text,
  onDraft,
}: {
  text: string;
  onDraft?: (draftText: string) => void;
}) {
  const [showRawJson, setShowRawJson] = useState(false);
  const parsed = useMemo(() => parseNextDirective(text), [text]);
  const reflectionMarkdown = useMemo(
    () => formatReflectionMarkdown(text, { maxLength: 24_000 }),
    [text],
  );
  const prettyRawJson = useMemo(() => {
    if (!showRawJson || !reflectionMarkdown) return "";
    try {
      return JSON.stringify(JSON.parse(text.trim()), null, 2);
    } catch {
      return text.trim();
    }
  }, [showRawJson, reflectionMarkdown, text]);

  if (reflectionMarkdown) {
    return (
      <div className="w-full min-w-0 px-1 break-words">
        <ThreadMarkdown text={reflectionMarkdown} />
        <div className="mt-2 border-t border-border-seam/50 pt-1.5">
          <button
            type="button"
            aria-expanded={showRawJson}
            onClick={() => setShowRawJson((prev) => !prev)}
            className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-subtle-foreground transition-colors hover:text-foreground"
          >
            <ChevronRight
              className={cn(
                "size-3 shrink-0 transition-transform duration-150 ease-out",
                showRawJson && "rotate-90",
              )}
              aria-hidden="true"
            />
            <span>Raw JSON</span>
          </button>
          {showRawJson ? (
            <pre className="mt-1.5 max-h-72 overflow-auto rounded-md bg-surface-recessed p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-all">
              {prettyRawJson}
            </pre>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="w-full min-w-0 px-1 break-words">
      {parsed.cleanMarkdown ? <ThreadMarkdown text={parsed.cleanMarkdown} /> : null}
      {parsed.next && onDraft ? <NextCard next={parsed.next} onDraft={onDraft} /> : null}
    </div>
  );
});

const ThreadMarkdown = memo(function ThreadMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pagesById = useStore(pagesCacheStore, (s) => (text.includes("::page{") ? s.byId : null));
  const html = useMemo(() => {
    const options = pagesById
      ? { resolvePageTitle: (id: string) => pagesById[id]?.title }
      : undefined;
    return streaming ? renderStreamingMarkdown(text, options) : renderMarkdown(text, options);
  }, [text, streaming, pagesById]);
  const hasMermaid = !streaming && html.includes("md-mermaid");

  useEffect(() => {
    const el = ref.current;
    if (!el || !hasMermaid || !html) return;
    void hydrateMermaid(el);
  }, [html, hasMermaid]);

  return (
    <div
      ref={ref}
      className="pf-prose bb-code-highlight text-sm"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is sanitized by DOMPurify in renderMarkdown
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

const THREAD_TOOL_ICONS: Record<ToolCategory, typeof Wrench> = {
  read: FileText,
  edit: FileDiff,
  shell: Terminal,
  worker: Cpu,
  wiki: BookOpen,
  page: FileText,
  design: LayoutGrid,
  search: Search,
  topic: Hash,
  tool: Wrench,
};

function openThreadToolLink(link: ToolEntityLink, title?: string): void {
  switch (link.kind) {
    case "thread":
      stepIntoBranch(link.id);
      break;
    case "page":
      openArtifact("page", link.id, title);
      break;
    case "design":
      openArtifact("design", link.id, title);
      break;
    case "topic":
      setTopicFilter(link.id);
      break;
  }
}

function threadToolLinkTitle(link: ToolEntityLink, subject?: string): string {
  switch (link.kind) {
    case "thread":
      return subject ? `Open worker: ${subject}` : "Open worker";
    case "page":
      return subject ? `Open page: ${subject}` : "Open page";
    case "design":
      return subject ? `Open design: ${subject}` : "Open design";
    case "topic":
      return subject ? `Filter to topic: ${subject}` : "Filter to topic";
  }
}

function useThreadToolLookup(): ToolEntityLookup {
  const threads = useStore(data, (s) => s.threads);
  const topics = useStore(data, (s) => s.topics);
  const pages = useStore(pagesCacheStore, (s) => s.byId);
  const designs = useStore(designsCacheStore, (s) => s.byId);
  return useMemo(() => ({ threads, topics, pages, designs }), [threads, topics, pages, designs]);
}

const ThreadToolRow = memo(function ThreadToolRow({
  tool,
  summary,
  input,
  output,
  status,
}: {
  tool: string;
  summary?: string;
  input?: unknown;
  output?: string;
  status: "pending" | "success" | "error";
}) {
  const [open, setOpen] = useState(false);
  const lookup = useThreadToolLookup();
  const hasDetail = input !== undefined || Boolean(output?.trim());
  const isError = status === "error";
  const isPending = status === "pending";
  const display = useMemo(
    () =>
      formatToolCallDisplay(
        {
          name: tool,
          summary,
          input,
          output,
          status,
        },
        lookup,
      ),
    [tool, summary, input, output, status, lookup],
  );
  const Icon = THREAD_TOOL_ICONS[display.category];
  const showFailedBadge = isError && !(display.detail && /\b(fail|error)\b/i.test(display.detail));
  const formattedInput = useMemo(() => {
    if (input === undefined) return "";
    if (typeof input === "string") return input;
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }, [input]);

  const detailNode = hasDetail ? (
    <div className="mt-1 pl-4 font-mono text-xs leading-relaxed text-foreground/80">
      {formattedInput ? (
        <pre className="whitespace-pre-wrap break-words text-[11.5px] text-subtle-foreground">
          {formattedInput}
        </pre>
      ) : null}
      {output?.trim() ? (
        <div className={cn(formattedInput && "mt-1.5")}>
          <pre className="m-0 overflow-x-auto whitespace-pre text-[11.5px] text-muted-foreground">
            {output}
          </pre>
        </div>
      ) : null}
    </div>
  ) : null;

  if (display.link) {
    const link = display.link;
    return (
      <div className="w-full rounded-md">
        <div
          className={cn(
            "flex w-full max-w-full items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-xs leading-5",
            isError ? "text-destructive-text" : open ? "text-foreground" : "text-subtle-foreground",
          )}
        >
          <span
            className={cn(
              "inline-flex size-3.5 shrink-0 items-center justify-center",
              isError
                ? "text-destructive-text"
                : isPending
                  ? "text-foreground"
                  : "text-subtle-foreground",
            )}
          >
            <Icon className="size-3.5" strokeWidth={1.65} />
          </span>
          {hasDetail ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((prev) => !prev)}
              className="shrink-0 cursor-pointer text-left text-xs text-subtle-foreground transition-colors hover:text-foreground"
            >
              {display.verb}
            </button>
          ) : (
            <span className="shrink-0 text-xs text-subtle-foreground">{display.verb}</span>
          )}
          {display.subject ? (
            <button
              type="button"
              onClick={() => openThreadToolLink(link, display.subject)}
              title={threadToolLinkTitle(link, display.subject)}
              className="min-w-0 cursor-pointer truncate text-left text-xs font-medium text-foreground/90 transition-colors hover:text-foreground hover:underline"
            >
              {display.subject}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => openThreadToolLink(link)}
              title={threadToolLinkTitle(link)}
              className="shrink-0 cursor-pointer text-xs text-sem-info hover:underline"
            >
              Open
            </button>
          )}
          {display.detail ? (
            <span
              className={cn(
                "min-w-0 truncate text-xs",
                isError ? "text-destructive-text/90" : "text-subtle-foreground/85",
              )}
            >
              {display.detail}
            </span>
          ) : null}
          {showFailedBadge ? (
            <span className="shrink-0 font-mono text-[11px] text-destructive-text">failed</span>
          ) : isPending ? (
            <span className="shrink-0 font-mono text-[11px] text-subtle-foreground">running</span>
          ) : null}
          {hasDetail ? (
            <button
              type="button"
              aria-expanded={open}
              aria-label={open ? "Collapse tool details" : "Expand tool details"}
              onClick={() => setOpen((prev) => !prev)}
              className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-subtle-foreground/70 transition-colors hover:text-foreground"
            >
              <ChevronRight
                className={cn(
                  "size-3 transition-transform duration-200 ease-out",
                  open && "rotate-90",
                )}
              />
            </button>
          ) : null}
        </div>
        {hasDetail ? (
          <div
            aria-hidden={!open}
            className={cn(
              "grid transition-[grid-template-rows,opacity] duration-200 ease-out",
              open
                ? "pointer-events-auto grid-rows-[1fr] opacity-100"
                : "pointer-events-none grid-rows-[0fr] opacity-0",
            )}
          >
            <div className="overflow-hidden">{open ? detailNode : null}</div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <CadenceDisclosureRow
      expanded={open}
      onToggle={hasDetail ? () => setOpen((prev) => !prev) : undefined}
      active={isPending}
      tone={isError ? "destructive" : "default"}
      leadingIcon={<Icon className="size-3.5" strokeWidth={1.65} />}
      summary={
        <>
          <span className="shrink-0 text-xs text-subtle-foreground">{display.verb}</span>
          {display.subject ? (
            <span className="min-w-0 truncate text-xs font-medium text-foreground/90">
              {display.subject}
            </span>
          ) : null}
          {display.detail ? (
            <span
              className={cn(
                "min-w-0 truncate text-xs",
                isError ? "text-destructive-text/90" : "text-subtle-foreground/85",
              )}
            >
              {display.detail}
            </span>
          ) : null}
        </>
      }
      trailing={
        showFailedBadge ? (
          <span className="font-mono text-[11px] text-destructive-text">failed</span>
        ) : isPending ? (
          <span className="font-mono text-[11px] text-subtle-foreground">running</span>
        ) : null
      }
    >
      {detailNode}
    </CadenceDisclosureRow>
  );
});

const ThreadThinkingRow = memo(function ThreadThinkingRow({
  text,
  live = false,
}: {
  text: string;
  live?: boolean;
}) {
  const [open, setOpen] = useState(live);
  const preview = useMemo(() => {
    const first = text.trim().split("\n")[0]?.trim() ?? "";
    return first.length > 72 ? `${first.slice(0, 72)}…` : first;
  }, [text]);

  return (
    <CadenceDisclosureRow
      expanded={open}
      onToggle={() => setOpen((prev) => !prev)}
      active={live}
      tone="summary"
      leadingIcon={<Sparkles className="size-3.5" strokeWidth={1.65} />}
      summary={
        <span className="truncate">
          <span className="font-medium">{live ? "Thinking" : "Thought"}</span>
          {preview ? <span className="ml-1.5 text-subtle-foreground">{preview}</span> : null}
        </span>
      }
    >
      <div className="whitespace-pre-wrap rounded-lg border border-border-seam bg-surface-recessed px-3 py-2 text-xs leading-relaxed text-muted-foreground">
        {text}
      </div>
    </CadenceDisclosureRow>
  );
});

const ThreadAssignmentPromptDisclosure = memo(function ThreadAssignmentPromptDisclosure({
  text,
}: {
  text: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b border-border-seam/55 pb-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex cursor-pointer items-center gap-1 px-1 text-[11.5px] font-medium text-subtle-foreground transition-colors hover:text-foreground"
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
        <div className="mt-2 px-1 text-muted-foreground">
          <ThreadMarkdown text={text} />
        </div>
      ) : null}
    </div>
  );
});

export interface ThreadTabProps {
  threadId: string;
  onJumpToFork?: (seq: number) => void;
  active?: boolean;
}

export function ThreadTab({ threadId, onJumpToFork, active = true }: ThreadTabProps) {
  const storeThread = useStore(data, (s) => s.threads[threadId]);
  const modelsCatalog = useStore(data, (s) => s.models);
  const ownerUsage = useStore(data, (s) => s.status?.usage?.[threadId]);
  const forkEntry = useStore(data, (s) =>
    s.ledger.find((e) => e.kind === "thread_fork" && e.threadId === threadId),
  );
  const liveTurn = useStore(turnsStore, (s) => activeTurnsForOwner(s.turns, threadId)[0]);
  const visitedSelf = useMemo(() => new Set([threadId]), [threadId]);
  const childThreads = useStore(data, (s) => getChildThreads(Object.values(s.threads), threadId));

  const [fetchedThread, setFetchedThread] = useState<ThreadRecord | undefined>(undefined);
  const [segments, setSegments] = useState<SegmentRecord[]>([]);
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<
    "send" | "stop" | "steer" | "land" | "discard" | null
  >(null);
  const [draft, setDraft] = useState("");
  const [stickToBottom, setStickToBottom] = useState(true);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const reqGenRef = useRef(0);
  const lastFocusedRef = useRef<string | null>(null);

  const thread = storeThread ?? fetchedThread;
  const threadUpdatedAt = thread?.updatedAt ?? "";
  const isBranch = isInteractiveBranch(thread);
  const forkSeq = useMemo(() => parseForkRefSeq(thread?.forkRef), [thread?.forkRef]);
  const sealed = isThreadSealed(thread);
  const isRunning = isThreadRunning(thread, Boolean(liveTurn));
  const statusLabel = formatThreadStatusLabel(thread?.status ?? "active");

  const loadThread = useCallback(
    async (silent = false) => {
      const gen = ++reqGenRef.current;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const detail = await api().thread(threadId, "full", 400);
        if (gen !== reqGenRef.current) return;
        if (detail.thread) setFetchedThread(detail.thread);
        if (Array.isArray(detail.segments)) setSegments(detail.segments);
        setEvents((prev) => {
          const bySeq = new Map<number, ThreadEvent>();
          for (const item of prev) bySeq.set(item.seq, item);
          for (const item of detail.events) bySeq.set(item.seq, item);
          return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        });
        setError(null);
      } catch (err) {
        if (gen !== reqGenRef.current) return;
        if (!silent) {
          setError(err instanceof Error ? err.message : "Failed to load thread");
        }
      } finally {
        if (gen === reqGenRef.current) setLoading(false);
      }
    },
    [threadId],
  );

  // Initial load whenever threadId changes.
  const skipThreadDraftPersistRef = useRef(true);
  useEffect(() => {
    setEvents([]);
    setSegments([]);
    setFetchedThread(undefined);
    setStickToBottom(true);
    void loadThread(false);
    return () => {
      reqGenRef.current += 1;
    };
  }, [loadThread]);

  // Hydrate per-thread drafts only for interactive Branches so read-only
  // Worker/Supervisor inspectors never read or write composer storage.
  useEffect(() => {
    if (!isBranch) {
      setDraft("");
      return;
    }
    skipThreadDraftPersistRef.current = true;
    setDraft(readDraft(threadDraftKey(threadId)));
  }, [threadId, isBranch]);

  // Persist the per-thread draft as the user types; the key is removed cleanly
  // when it empties (including right after a send clears the input). The first
  // run after each branch mount is skipped so hydration never races a stale wipe.
  useEffect(() => {
    if (!isBranch) return;
    if (skipThreadDraftPersistRef.current) {
      skipThreadDraftPersistRef.current = false;
      return;
    }
    writeDraft(threadDraftKey(threadId), draft);
  }, [threadId, isBranch, draft]);

  // Refresh transcript silently whenever the thread metadata updates or a live turn starts/ticks.
  const liveEventSignature = liveTurn
    ? `${liveTurn.turnId}:${liveTurn.tools.length}:${liveTurn.text.length}`
    : "";
  useEffect(() => {
    if (!threadUpdatedAt && !liveEventSignature) return;
    void loadThread(true);
  }, [threadUpdatedAt, liveEventSignature, loadThread]);

  // Auto-scroll Main to the fork point whenever this tab is opened or focused.
  useEffect(() => {
    if (!active || forkSeq === null) return;
    const focusKey = `${threadId}:${forkSeq}`;
    if (lastFocusedRef.current === focusKey) return;
    lastFocusedRef.current = focusKey;
    if (onJumpToFork) {
      onJumpToFork(forkSeq);
    }
  }, [active, forkSeq, onJumpToFork, threadId]);

  useEffect(() => {
    if (!active) {
      lastFocusedRef.current = null;
    }
  }, [active]);

  const items = useMemo(() => buildThreadTranscriptItems(events), [events]);
  const placedChildIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of items) {
      if (item.kind === "tool" && item.threadId) ids.add(item.threadId);
    }
    return ids;
  }, [items]);
  const unplacedChildThreads = useMemo(
    () => childThreads.filter((c) => !placedChildIds.has(c.id)),
    [childThreads, placedChildIds],
  );
  const { assignmentPrompt, streamItems } = useMemo(() => {
    if (isBranch) {
      return { assignmentPrompt: null, streamItems: items };
    }
    return splitAssignmentPrompt(items);
  }, [isBranch, items]);

  // Track stick-to-bottom scroll state cleanly.
  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setStickToBottom(distFromBottom <= 64);
  }, []);

  const scrollVersion = `${items.length}:${liveTurn?.text.length ?? 0}:${liveTurn?.tools.length ?? 0}`;
  useLayoutEffect(() => {
    void scrollVersion;
    if (!stickToBottom) return;
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollVersion, stickToBottom]);

  // Auto-grow composer textarea.
  useLayoutEffect(() => {
    void draft;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(Math.max(el.scrollHeight, 36), 160);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > 160 ? "auto" : "hidden";
  }, [draft]);

  const handleForkJump = () => {
    if (forkSeq === null) return;
    if (onJumpToFork) {
      onJumpToFork(forkSeq);
    } else {
      jumpToSeq(forkSeq, thread?.title ?? "Fork point");
    }
  };

  const handleTellMain = useCallback(() => {
    draftMainComposer(formatTellMainDraft(thread?.title ?? threadId), {
      preserveTrailingSpace: true,
    });
  }, [thread?.title, threadId]);

  const handleDraftFromNext = useCallback((draftText: string) => {
    setDraft((prev) => appendComposerDraft(prev, draftText));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }, []);

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || actionBusy || sealed || !isBranch) return;
    setActionBusy("send");
    const previousDraft = draft;
    setDraft("");
    setStickToBottom(true);
    try {
      const ok = await sendMessage(trimmed, threadId);
      if (!ok) setDraft(previousDraft);
      await loadThread(true);
    } finally {
      setActionBusy(null);
    }
  };

  const handleStop = async () => {
    if (actionBusy) return;
    setActionBusy("stop");
    try {
      await api().interrupt(threadId);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to stop turn", "error");
    } finally {
      setActionBusy(null);
    }
  };

  const [workerPanel, setWorkerPanel] = useState<null | "steer" | "land" | "discard">(null);
  const [steerDraft, setSteerDraft] = useState("");
  const [landSummary, setLandSummary] = useState("");
  const [landMerge, setLandMerge] = useState<MergeMode>("ff-only");
  const [discardReason, setDiscardReason] = useState("");
  const [panelRevision, setPanelRevision] = useState<string | undefined>(undefined);
  const [panelSnapshotStatus, setPanelSnapshotStatus] = useState<ThreadStatus | undefined>(
    undefined,
  );
  const panelRevReqRef = useRef(0);

  const isReadyToLand = !isBranch && thread?.status === "ready_to_land";
  const canDiscardWorker =
    !isBranch &&
    Boolean(thread) &&
    !sealed &&
    thread?.status !== "landed" &&
    thread?.status !== "discarded";

  const openWorkerPanel = useCallback(
    (next: "steer" | "land" | "discard") => {
      if (workerPanel === next) {
        panelRevReqRef.current += 1;
        setWorkerPanel(null);
        setPanelRevision(undefined);
        setPanelSnapshotStatus(undefined);
        return;
      }
      if (!isWorkerPanelEligible(next, thread, { isBranch, isRunning, sealed })) return;
      setWorkerPanel(next);
      setPanelSnapshotStatus(thread?.status);
      setPanelRevision(undefined);
      if (next === "land" || next === "discard") {
        const reqId = ++panelRevReqRef.current;
        const targetId = threadId;
        void api()
          .threadReview(targetId)
          .then((review) => {
            if (panelRevReqRef.current !== reqId) return;
            if (review?.revision) setPanelRevision(review.revision);
          })
          .catch(() => {
            // Leave panelRevision undefined; submit stays gated until revision resolves.
          });
      }
    },
    [workerPanel, thread, isBranch, isRunning, sealed, threadId],
  );

  useEffect(() => {
    void threadId;
    panelRevReqRef.current += 1;
    setWorkerPanel(null);
    setSteerDraft("");
    setLandSummary("");
    setDiscardReason("");
    setPanelRevision(undefined);
    setPanelSnapshotStatus(undefined);
  }, [threadId]);

  useEffect(() => {
    if (!workerPanel) return;
    const stillEligible = isWorkerPanelEligible(workerPanel, thread, {
      isBranch,
      isRunning,
      sealed,
    });
    const statusChanged =
      (workerPanel === "land" || workerPanel === "discard") &&
      panelSnapshotStatus !== undefined &&
      thread?.status !== panelSnapshotStatus;
    if (!stillEligible || statusChanged) {
      panelRevReqRef.current += 1;
      setWorkerPanel(null);
      setPanelRevision(undefined);
      setPanelSnapshotStatus(undefined);
    }
  }, [workerPanel, thread, isBranch, isRunning, sealed, panelSnapshotStatus]);

  const handleSteerSubmit = async () => {
    const trimmed = steerDraft.trim();
    if (!trimmed || actionBusy) return;
    if (!isWorkerPanelEligible("steer", thread, { isBranch, isRunning, sealed })) {
      setWorkerPanel(null);
      notify("Worker is no longer running.", "error");
      return;
    }
    setActionBusy("steer");
    try {
      await steerWorker(threadId, trimmed);
      setSteerDraft("");
      setWorkerPanel(null);
      await loadThread(true);
    } finally {
      setActionBusy(null);
    }
  };

  const handleLandSubmit = async () => {
    if (actionBusy || !thread) return;
    if (
      !isWorkerPanelEligible("land", thread, { isBranch, isRunning, sealed }) ||
      (panelSnapshotStatus !== undefined && thread.status !== panelSnapshotStatus)
    ) {
      setWorkerPanel(null);
      notify("Worker state changed — reopen Land to review the latest state.", "error");
      return;
    }
    if (!panelRevision) {
      notify("Waiting for worker revision before landing — try again in a moment.", "error");
      return;
    }
    setActionBusy("land");
    try {
      const summary = landSummary.trim() || thread.goal || thread.title;
      await landWorker(threadId, summary, landMerge, panelRevision);
      setLandSummary("");
      setWorkerPanel(null);
      setPanelRevision(undefined);
      setPanelSnapshotStatus(undefined);
      await loadThread(true);
    } finally {
      setActionBusy(null);
    }
  };

  const handleDiscardSubmit = async () => {
    if (actionBusy) return;
    if (
      !isWorkerPanelEligible("discard", thread, { isBranch, isRunning, sealed }) ||
      (panelSnapshotStatus !== undefined && thread?.status !== panelSnapshotStatus)
    ) {
      setWorkerPanel(null);
      notify("Worker state changed — reopen Discard to confirm.", "error");
      return;
    }
    if (!panelRevision) {
      notify("Waiting for worker revision before discarding — try again in a moment.", "error");
      return;
    }
    setActionBusy("discard");
    try {
      await discardWorker(
        threadId,
        discardReason.trim() || "Discarded from Desktop",
        panelRevision,
      );
      setDiscardReason("");
      setWorkerPanel(null);
      setPanelRevision(undefined);
      setPanelSnapshotStatus(undefined);
      await loadThread(true);
    } finally {
      setActionBusy(null);
    }
  };

  const HeaderIcon = isBranch ? GitBranch : Cpu;
  const workerStats = useMemo(
    () =>
      isBranch
        ? null
        : computeWorkerStats(thread, segments, events, {
            models: modelsCatalog,
            ownerUsage,
            forkEntry:
              forkEntry && forkEntry.kind === "thread_fork"
                ? { provider: forkEntry.provider, model: forkEntry.model, host: forkEntry.host }
                : undefined,
          }),
    [isBranch, thread, segments, events, modelsCatalog, ownerUsage, forkEntry],
  );
  const branchModelMeta =
    isBranch && liveTurn?.model
      ? formatFriendlyModelName(liveTurn.model, liveTurn.provider, modelsCatalog)
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {/* Flat de-boxed header */}
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-border-seam/70 bg-background px-6 py-4">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <HeaderIcon className="mt-1 size-4 shrink-0 text-subtle-foreground" strokeWidth={1.7} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[17px] font-semibold tracking-tight text-heading-ink">
              {thread?.title ?? threadId}
            </h2>
            <div
              data-worker-stats={!isBranch ? "" : undefined}
              className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] text-subtle-foreground tabular-nums"
            >
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 font-medium",
                  thread?.status === "active"
                    ? "text-[var(--pf-green)]"
                    : thread?.status === "ready_to_land"
                      ? "text-[var(--pf-amber)]"
                      : thread?.status === "failed"
                        ? "text-sem-danger"
                        : "text-subtle-foreground",
                )}
              >
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    thread?.status === "active"
                      ? "pf-live-dot bg-[var(--pf-green)]"
                      : thread?.status === "ready_to_land"
                        ? "bg-[var(--pf-amber)]"
                        : thread?.status === "failed"
                          ? "bg-sem-danger"
                          : "bg-subtle-foreground/50",
                  )}
                  aria-hidden="true"
                />
                <span>{statusLabel}</span>
              </span>
              {workerStats
                ? workerStats.parts.map((part, idx) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: ordered metadata fragments
                    <span key={`${idx}-${part}`} className="inline-flex items-center gap-1.5">
                      <span className="opacity-45" aria-hidden="true">
                        ·
                      </span>
                      <span>{part}</span>
                    </span>
                  ))
                : null}
              {isBranch && branchModelMeta ? (
                <>
                  <span className="opacity-45" aria-hidden="true">
                    ·
                  </span>
                  <span>{branchModelMeta}</span>
                </>
              ) : null}
              {isBranch && thread?.host && thread.host.toLowerCase() !== "local" ? (
                <>
                  <span className="opacity-45" aria-hidden="true">
                    ·
                  </span>
                  <span>{thread.host}</span>
                </>
              ) : null}
              {forkSeq !== null ? (
                <>
                  <span className="opacity-45" aria-hidden="true">
                    ·
                  </span>
                  <button
                    type="button"
                    onClick={handleForkJump}
                    title={`Scroll Main to ledger entry #${forkSeq}`}
                    className="cursor-pointer font-mono text-[11.5px] text-sem-info transition-colors hover:underline"
                  >
                    Forked at #{forkSeq}
                  </button>
                </>
              ) : null}
            </div>
            {thread?.goal ? (
              <p
                className="mt-2 line-clamp-2 max-w-[62ch] text-[13px] leading-relaxed text-muted-foreground"
                title={thread.goal}
              >
                {thread.goal}
              </p>
            ) : null}
          </div>
        </div>

        {!isBranch && thread ? (
          <div className="mt-0.5 flex shrink-0 flex-wrap items-center gap-1">
            {isRunning ? (
              <>
                <button
                  type="button"
                  className={cn(
                    "pf-btn-quiet inline-flex items-center gap-1",
                    workerPanel === "steer" && "bg-state-active text-foreground",
                  )}
                  aria-expanded={workerPanel === "steer"}
                  onClick={() => openWorkerPanel("steer")}
                  title="Send steering instruction to running worker"
                >
                  <span>Steer</span>
                </button>
                <button
                  type="button"
                  className="pf-btn-quiet pf-btn-quiet-reject inline-flex items-center gap-1 disabled:opacity-50"
                  disabled={actionBusy === "stop"}
                  onClick={() => void handleStop()}
                  title="Stop active turn"
                  aria-label="Stop"
                >
                  <Square className="size-2.5 fill-current" aria-hidden="true" />
                  <span>{actionBusy === "stop" ? "Stopping…" : "Stop"}</span>
                </button>
              </>
            ) : null}
            {isReadyToLand ? (
              <button
                type="button"
                className={cn(
                  "pf-btn-quiet inline-flex items-center gap-1",
                  workerPanel === "land" && "bg-state-active text-foreground",
                )}
                aria-expanded={workerPanel === "land"}
                onClick={() => openWorkerPanel("land")}
                title="Verify and land completed worker"
              >
                <span>Land</span>
              </button>
            ) : null}
            {canDiscardWorker ? (
              <button
                type="button"
                className={cn(
                  "pf-btn-quiet pf-btn-quiet-reject inline-flex items-center gap-1",
                  workerPanel === "discard" && "bg-surface-destructive text-destructive-text",
                )}
                aria-expanded={workerPanel === "discard"}
                onClick={() => openWorkerPanel("discard")}
                title="Discard this worker"
              >
                <span>Discard</span>
              </button>
            ) : null}
            <button
              type="button"
              className="pf-btn-quiet inline-flex items-center gap-1"
              onClick={handleTellMain}
              title={`Draft a message to Main about ${thread.title}`}
            >
              <MessageSquare className="size-3" strokeWidth={1.7} aria-hidden="true" />
              <span>Tell Main</span>
            </button>
          </div>
        ) : null}
      </header>

      {!isBranch && thread && workerPanel ? (
        <div
          data-worker-action-panel={workerPanel}
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-seam/70 bg-surface-raised px-6 py-2.5"
        >
          {workerPanel === "steer" ? (
            <>
              <input
                type="text"
                aria-label="Steering message"
                value={steerDraft}
                onChange={(e) => setSteerDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSteerSubmit();
                  } else if (e.key === "Escape") {
                    setWorkerPanel(null);
                  }
                }}
                placeholder="Send a course correction to this worker…"
                className="h-7 min-w-[200px] flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
              />
              <Button
                size="xs"
                disabled={!steerDraft.trim() || actionBusy === "steer"}
                onClick={() => void handleSteerSubmit()}
              >
                {actionBusy === "steer" ? "Sending…" : "Send"}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setWorkerPanel(null)}>
                Cancel
              </Button>
            </>
          ) : workerPanel === "land" ? (
            <>
              <input
                type="text"
                aria-label="Land summary"
                value={landSummary}
                onChange={(e) => setLandSummary(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleLandSubmit();
                  } else if (e.key === "Escape") {
                    setWorkerPanel(null);
                  }
                }}
                placeholder={thread.goal || thread.title}
                className="h-7 min-w-[180px] flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
              />
              <select
                aria-label="Merge strategy"
                value={landMerge}
                onChange={(e) => setLandMerge(e.target.value as MergeMode)}
                className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-input focus:outline-none"
              >
                <option value="ff-only">Fast-forward</option>
                <option value="squash">Squash</option>
                <option value="none">Archive only</option>
              </select>
              <Button
                size="xs"
                disabled={actionBusy === "land" || !panelRevision}
                onClick={() => void handleLandSubmit()}
              >
                {actionBusy === "land" ? "Landing…" : "Confirm land"}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setWorkerPanel(null)}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              <input
                type="text"
                aria-label="Discard reason"
                value={discardReason}
                onChange={(e) => setDiscardReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleDiscardSubmit();
                  } else if (e.key === "Escape") {
                    setWorkerPanel(null);
                  }
                }}
                placeholder="Reason (optional)"
                className="h-7 min-w-[180px] flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
              />
              <Button
                size="xs"
                variant="destructive"
                disabled={actionBusy === "discard" || !panelRevision}
                onClick={() => void handleDiscardSubmit()}
              >
                {actionBusy === "discard" ? "Discarding…" : "Confirm discard"}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setWorkerPanel(null)}>
                Cancel
              </Button>
            </>
          )}
        </div>
      ) : null}

      {/* Live transcript */}
      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
        style={{ overflowAnchor: "none" }}
      >
        {loading && items.length === 0 ? (
          <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            <span>Loading transcript…</span>
          </div>
        ) : error && items.length === 0 ? (
          <div className="flex items-start gap-2 rounded-lg border border-surface-destructive-border bg-surface-destructive px-3 py-2.5 text-xs text-destructive-text">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">Could not load thread</div>
              <div className="mt-0.5 opacity-90">{error}</div>
            </div>
            <Button size="xs" variant="outline" onClick={() => void loadThread(false)}>
              Retry
            </Button>
          </div>
        ) : (
          <div className="mx-auto flex max-w-2xl flex-col gap-2.5">
            {items.length === 0 && !liveTurn ? (
              <div className="py-6 text-center text-xs text-subtle-foreground">
                No events recorded yet.
              </div>
            ) : null}

            {assignmentPrompt && assignmentPrompt.kind === "message" ? (
              <ThreadAssignmentPromptDisclosure text={assignmentPrompt.text} />
            ) : null}

            {streamItems.map((item) => {
              if (item.kind === "message") {
                const isAssistant = item.actor === "assistant";
                const isHumanOrSupervisor =
                  item.actor === "human" || item.actor === "supervisor" || item.actor === "user";
                return (
                  <div
                    key={item.key}
                    className={cn(
                      "flex flex-col gap-1",
                      isHumanOrSupervisor ? "items-end" : "items-start",
                    )}
                  >
                    <div className="flex items-center gap-1.5 px-1 text-[10.5px] text-subtle-foreground">
                      <span className="font-medium capitalize">{item.actor}</span>
                      <span>{clockTime(item.ts)}</span>
                    </div>
                    {isAssistant ? (
                      <ThreadAssistantMessage
                        text={item.text}
                        onDraft={isBranch && !sealed ? handleDraftFromNext : undefined}
                      />
                    ) : (
                      <div className="max-w-[85%] rounded-xl bg-surface-recessed px-3.5 py-2 text-sm leading-relaxed text-foreground whitespace-pre-wrap">
                        {item.text}
                      </div>
                    )}
                  </div>
                );
              }

              if (item.kind === "thinking") {
                return <ThreadThinkingRow key={item.key} text={item.text} />;
              }

              if (item.kind === "tool") {
                if (item.threadId || item.wikiPath) {
                  return (
                    <ToolTreeNodeRow
                      key={item.key}
                      node={{
                        id: item.key,
                        name: item.threadId ? "thread_fork" : item.tool,
                        input: item.input,
                        status: item.status,
                        summary: item.summary,
                        output: item.output,
                        ...(item.threadId ? { threadId: item.threadId } : {}),
                        ...(item.role ? { role: item.role } : {}),
                        ...(item.wikiPath ? { wikiPath: item.wikiPath } : {}),
                        ...(item.gitCommit ? { gitCommit: item.gitCommit } : {}),
                        ...(item.proposalId ? { proposalId: item.proposalId } : {}),
                      }}
                      depth={0}
                      visitedIds={visitedSelf}
                    />
                  );
                }
                return (
                  <ThreadToolRow
                    key={item.key}
                    tool={item.tool}
                    summary={item.summary}
                    input={item.input}
                    output={item.output}
                    status={item.status}
                  />
                );
              }

              if (item.kind === "error") {
                return (
                  <div
                    key={item.key}
                    className="flex items-start gap-2 rounded-lg border border-surface-destructive-border bg-surface-destructive px-3 py-2 text-xs text-destructive-text"
                  >
                    <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 whitespace-pre-wrap">{item.message}</span>
                  </div>
                );
              }

              return (
                <div
                  key={item.key}
                  className="flex flex-col gap-0.5 border-t border-border-seam/55 py-2 text-xs text-muted-foreground"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground/85">{item.label}</span>
                    <span className="shrink-0 tabular-nums text-[10.5px] text-subtle-foreground">
                      {clockTime(item.ts)}
                    </span>
                  </div>
                  {item.detail ? (
                    <span className="text-subtle-foreground">{item.detail}</span>
                  ) : null}
                </div>
              );
            })}

            {liveTurn ? (
              <div className="flex flex-col gap-2 pt-1">
                {liveTurn.thinking ? <ThreadThinkingRow text={liveTurn.thinking} live /> : null}
                {liveTurn.tools.map((tool) => {
                  const bare = canonicalToolBareName(tool.tool, tool.input, tool.summary);
                  if (bare === "thread_fork" || bare === "wiki_propose") {
                    return (
                      <ToolTreeNodeRow
                        key={`live-${tool.callId}`}
                        node={{
                          id: `live-${tool.callId}`,
                          name: tool.tool,
                          input: tool.input,
                          status: tool.status,
                          summary: tool.summary,
                          output: tool.output,
                          ...(tool.threadId ? { threadId: tool.threadId } : {}),
                          ...(tool.wikiPath ? { wikiPath: tool.wikiPath } : {}),
                          ...(tool.gitCommit ? { gitCommit: tool.gitCommit } : {}),
                          ...(tool.proposalId ? { proposalId: tool.proposalId } : {}),
                        }}
                        depth={0}
                        visitedIds={visitedSelf}
                        defaultExpandLive
                      />
                    );
                  }
                  return (
                    <ThreadToolRow
                      key={`live-${tool.callId}`}
                      tool={formatToolDisplayName(tool.tool)}
                      summary={tool.summary}
                      input={tool.input}
                      output={tool.output}
                      status={tool.status}
                    />
                  );
                })}
                {liveTurn.text ? (
                  <div className="w-full px-1">
                    <ThreadMarkdown text={cleanAssistantStreamingText(liveTurn.text)} streaming />
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 px-1 text-xs text-subtle-foreground">
                    <Loader2 className="size-3 animate-spin" />
                    <span>Running…</span>
                  </div>
                )}
              </div>
            ) : null}

            {unplacedChildThreads.length > 0 ? (
              <div
                data-unplaced-sub-workers=""
                className="flex flex-col gap-0.5 border-t border-border-seam/55 pt-2"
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
                    depth={0}
                    visitedIds={visitedSelf}
                  />
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Interactive Branch composer only — Workers/Supervisors and tour mode stay read-only */}
      {isBranch && !sealed && !wantsTourMode() ? (
        <div className="shrink-0 border-t border-border-seam bg-background px-3 py-2.5">
          <div className="mx-auto flex max-w-2xl items-end gap-2 rounded-lg border border-border bg-surface-recessed p-1.5 transition-colors focus-within:border-input">
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void handleSend();
                }
              }}
              placeholder="Message this branch…"
              aria-label="Message branch"
              className="block max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-foreground placeholder:text-subtle-foreground focus:outline-none"
            />
            {liveTurn ? (
              <Button
                variant="destructive"
                size="icon"
                className="size-7 shrink-0 rounded-md"
                disabled={actionBusy === "stop"}
                onClick={() => void handleStop()}
                title="Stop active turn"
                aria-label="Stop active turn"
              >
                <Square className="size-3 fill-current" />
              </Button>
            ) : (
              <Button
                variant="default"
                size="icon"
                className="size-7 shrink-0 rounded-md"
                disabled={!draft.trim() || actionBusy === "send"}
                onClick={() => void handleSend()}
                title="Send message (Enter)"
                aria-label="Send message"
              >
                <ArrowUp className="size-4" strokeWidth={2} />
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
