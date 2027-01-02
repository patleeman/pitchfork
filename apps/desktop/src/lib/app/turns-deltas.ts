import { invoke } from "@tauri-apps/api/core";
import { applyAttentionEvent } from "../attention";
import { isTauri } from "../transport";
import type { AttentionItem, ServerEvent, StatusSnapshot } from "../types";
import { handleDesktopBundleUpdated } from "../ui-bundle";
import {
  refreshExtensions,
  refreshMonologueNotices,
  refreshMonologueStatus,
  refreshTasks,
  refreshThreads,
  refreshTopics,
  refreshWikiCullBatches,
  scheduleAttentionRefresh,
  scheduleStatusBoardRefresh,
} from "./connection";
import {
  clearAttentionDiscuss,
  connRef,
  type DataState,
  data,
  type LiveTurn,
  mergeThreadMeta,
  notify,
  turnsStore,
  ui,
} from "./state";

export type AttentionNotificationSink = (payload: {
  title: string;
  body: string;
  tag: string;
}) => void | Promise<void>;

let customAttentionSink: AttentionNotificationSink | null = null;

/** Overrides the OS notification sink in unit tests (pass `null` to restore Tauri invoke). */
export function setAttentionNotificationSink(sink: AttentionNotificationSink | null): void {
  customAttentionSink = sink;
}

const notifiedAttentionIds = new Set<string>();
let attentionWatermarkMs = 0;

function parseTimestampMs(raw: string | undefined): number {
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Records attention IDs and advances the high-water creation timestamp so
 * reconnect backlog replays never re-fire OS notifications even after many items.
 */
export function seedNotifiedAttentionIds(
  ids: readonly string[],
  createdAts: readonly (string | undefined)[] = [],
): void {
  for (const id of ids) {
    if (id) notifiedAttentionIds.add(id);
  }
  for (const ts of createdAts) {
    const ms = parseTimestampMs(ts);
    if (ms > attentionWatermarkMs) attentionWatermarkMs = ms;
  }
}

/** Clears notified attention IDs and watermark (called on server switch). */
export function resetNotifiedAttentionIds(): void {
  notifiedAttentionIds.clear();
  attentionWatermarkMs = 0;
}

/** Returns true when a newly created attention item warrants a native OS notification. */
export function shouldNotifyAttentionItem(
  item: Pick<AttentionItem, "id" | "kind" | "status" | "urgent"> & { createdAt?: string },
  unfocused: boolean,
  alreadyNotified: boolean,
  watermarkMs = 0,
): boolean {
  if (!unfocused || alreadyNotified || !item.id) return false;
  if (item.status !== "open") return false;
  const itemMs = parseTimestampMs(item.createdAt);
  if (watermarkMs > 0 && itemMs > 0 && itemMs < watermarkMs) return false;
  if (item.kind === "approval" || item.kind === "secret") return true;
  return item.kind === "decision" && item.urgent === true;
}

/** Formats title/body/tag for an urgent attention OS notification. */
export function formatAttentionNotification(item: AttentionItem): {
  title: string;
  body: string;
  tag: string;
} {
  const prefix =
    item.kind === "approval"
      ? "Approval needed"
      : item.kind === "secret"
        ? "Secret requested"
        : "Decision needed";
  return {
    title: `${prefix}: ${item.title}`,
    body: (item.body ?? "").trim() || "Open Pitchfork to respond.",
    tag: `attention:${item.id}`,
  };
}

function isWindowUnfocused(): boolean {
  return (
    typeof document !== "undefined" &&
    (!document.hasFocus() || document.visibilityState === "hidden")
  );
}

const pendingText = new Map<string, string>();
const pendingThinking = new Map<string, string>();
const pendingMeta = new Map<
  string,
  { ownerId: string; replyToEntryId?: string; concurrentFork?: boolean }
>();
let deltaFlushId: number | ReturnType<typeof setTimeout> | null = null;

export function flushPendingDeltas(): void {
  if (deltaFlushId !== null) {
    if (typeof cancelAnimationFrame === "function" && typeof deltaFlushId === "number") {
      cancelAnimationFrame(deltaFlushId);
    } else {
      clearTimeout(deltaFlushId);
    }
    deltaFlushId = null;
  }
  if (pendingText.size === 0 && pendingThinking.size === 0) return;

  const turnKeys = new Set<string>([...pendingText.keys(), ...pendingThinking.keys()]);
  const textSnapshot = new Map(pendingText);
  const thinkSnapshot = new Map(pendingThinking);
  const metaSnapshot = new Map(pendingMeta);
  pendingText.clear();
  pendingThinking.clear();
  pendingMeta.clear();

  turnsStore.set((s) => {
    const nextTurns = { ...s.turns };
    for (const turnKey of turnKeys) {
      const meta = metaSnapshot.get(turnKey);
      const current = nextTurns[turnKey] ?? {
        turnId: turnKey,
        ownerId: meta?.ownerId ?? turnKey,
        ...(meta?.replyToEntryId ? { replyToEntryId: meta.replyToEntryId } : {}),
        ...(meta?.concurrentFork ? { concurrentFork: true } : {}),
        provider: "",
        startedAt: new Date().toISOString(),
        text: "",
        thinking: "",
        tools: [],
      };
      const addText = textSnapshot.get(turnKey) ?? "";
      const addThink = thinkSnapshot.get(turnKey) ?? "";
      nextTurns[turnKey] = {
        ...current,
        ...(addText ? { text: current.text + addText } : {}),
        ...(addThink ? { thinking: current.thinking + addThink } : {}),
      };
    }
    return { turns: nextTurns };
  });
}

function scheduleDeltaFlush(): void {
  if (deltaFlushId !== null) return;
  if (typeof requestAnimationFrame === "function") {
    deltaFlushId = requestAnimationFrame(() => {
      deltaFlushId = null;
      flushPendingDeltas();
    });
  } else {
    deltaFlushId = setTimeout(() => {
      deltaFlushId = null;
      flushPendingDeltas();
    }, 16);
  }
}

export function clearPendingDeltas(turnKey?: string): void {
  if (turnKey) {
    pendingText.delete(turnKey);
    pendingThinking.delete(turnKey);
    pendingMeta.delete(turnKey);
  } else {
    pendingText.clear();
    pendingThinking.clear();
    pendingMeta.clear();
  }
}

export function turnsFromStatus(status: StatusSnapshot): Record<string, LiveTurn> {
  const turns: Record<string, LiveTurn> = {};
  for (const t of status.activeTurns ?? []) {
    const turnKey = t.turnId ?? t.ownerId;
    turns[turnKey] = {
      turnId: t.turnId ?? nextTurnId(),
      ownerId: t.ownerId,
      ...(t.replyToEntryId ? { replyToEntryId: t.replyToEntryId } : {}),
      ...(t.concurrentFork ? { concurrentFork: true } : {}),
      ...(t.topicIds && t.topicIds.length > 0 ? { topicIds: [...t.topicIds] } : {}),
      provider: t.provider,
      ...(t.model ? { model: t.model } : {}),
      startedAt: t.startedAt,
      text: t.streamingText,
      thinking: t.thinkingText,
      tools: [...t.tools],
    };
  }
  return turns;
}

export function contextFromStatus(status: StatusSnapshot): DataState["context"] {
  const context: DataState["context"] = {};
  for (const c of status.contextUsage ?? []) {
    const max =
      typeof c.maxTokens === "number" && Number.isFinite(c.maxTokens) && c.maxTokens > 0
        ? Math.round(c.maxTokens)
        : undefined;
    context[c.ownerId] = { used: c.contextTokens, ...(max !== undefined ? { max } : {}) };
  }
  // `usage` is keyed by owner and carries the persisted occupancy. Prefer it so
  // the Composer context indicator shows real numbers on connect/reconnect.
  for (const [ownerId, u] of Object.entries(status.usage ?? {})) {
    if (u.contextTokens === undefined) continue;
    const prev = context[ownerId];
    const reportedMax =
      typeof u.maxTokens === "number" && Number.isFinite(u.maxTokens) && u.maxTokens > 0
        ? Math.round(u.maxTokens)
        : undefined;
    const max = reportedMax ?? (prev?.max && prev.max > 0 ? prev.max : undefined);
    context[ownerId] = { used: u.contextTokens, ...(max !== undefined ? { max } : {}) };
  }
  return context;
}

let liveTurnSeq = 0;
export function nextTurnId(): string {
  liveTurnSeq += 1;
  return `t${liveTurnSeq}`;
}

function patchTurn(
  turnKey: string,
  ownerId: string,
  patch: (turn: LiveTurn) => Partial<LiveTurn>,
  meta?: { replyToEntryId?: string; concurrentFork?: boolean },
) {
  turnsStore.set((s) => {
    const current = s.turns[turnKey] ?? {
      turnId: turnKey,
      ownerId,
      ...(meta?.replyToEntryId ? { replyToEntryId: meta.replyToEntryId } : {}),
      ...(meta?.concurrentFork ? { concurrentFork: true } : {}),
      provider: "",
      startedAt: new Date().toISOString(),
      text: "",
      thinking: "",
      tools: [],
    };
    return { turns: { ...s.turns, [turnKey]: { ...current, ...patch(current) } } };
  });
}

function appendOrderedBySeq<T extends { seq: number }>(list: readonly T[], item: T): T[] | null {
  const len = list.length;
  if (len === 0) return [item];
  const last = list[len - 1] as T;
  if (item.seq > last.seq) return [...list, item];
  if (item.seq === last.seq) return null;
  // Binary search for rare out-of-order frames.
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const seq = (list[mid] as T).seq;
    if (seq === item.seq) return null;
    if (seq < item.seq) lo = mid + 1;
    else hi = mid - 1;
  }
  const next = list.slice();
  next.splice(lo, 0, item);
  return next;
}

export function handleEvent(event: ServerEvent): void {
  switch (event.type) {
    case "ledger_entry": {
      const entry = event.entry;
      if (
        entry.kind === "message" &&
        entry.role === "assistant" &&
        entry.actor !== "monologue" &&
        entry.visibility !== "quiet" &&
        entry.quiet !== true
      ) {
        const replyTarget = entry.refs?.find((r) => r.relation === "replies_to")?.target;
        const turns = turnsStore.get().turns;
        const matchedEntry = replyTarget
          ? Object.entries(turns).find(
              ([, t]) => t.ownerId === "main" && t.replyToEntryId === replyTarget,
            )
          : undefined;
        const mainEntries = Object.entries(turns).filter(([, t]) => t.ownerId === "main");
        const targetEntry = matchedEntry ?? (mainEntries.length === 1 ? mainEntries[0] : undefined);
        if (targetEntry) {
          const [key, turn] = targetEntry;
          clearPendingDeltas(key);
          turnsStore.set((s) => ({
            turns: { ...s.turns, [key]: { ...turn, text: "", thinking: "", tools: [] } },
          }));
        }
      }
      data.set((s) => {
        const nextLedger = appendOrderedBySeq(s.ledger, entry);
        let nextThreads = s.threads;
        if (entry.kind === "thread_land" || entry.kind === "thread_discard") {
          const existing = s.threads[entry.threadId];
          if (existing && !existing.sealedAt) {
            const nextStatus = entry.kind === "thread_land" ? "landed" : "discarded";
            nextThreads = {
              ...s.threads,
              [entry.threadId]: {
                ...existing,
                status: nextStatus,
                sealedAt: entry.createdAt,
                updatedAt: entry.createdAt,
                ...(entry.kind === "thread_land" && entry.summary
                  ? { landSummary: entry.summary }
                  : {}),
              },
            };
          }
        }
        if (!nextLedger && nextThreads === s.threads) return {};
        return {
          ...(nextLedger ? { ledger: nextLedger } : {}),
          ...(nextThreads !== s.threads ? { threads: nextThreads } : {}),
          latestSeq: Math.max(s.latestSeq, entry.seq),
        };
      });
      if (
        entry.kind === "thread_fork" ||
        entry.kind === "thread_land" ||
        entry.kind === "thread_discard"
      ) {
        void refreshThreads();
      }
      break;
    }
    case "turn_started": {
      const turnKey = event.turnId ?? event.ownerId;
      clearPendingDeltas(turnKey);
      turnsStore.set((s) => ({
        turns: {
          ...s.turns,
          [turnKey]: {
            turnId: turnKey,
            ownerId: event.ownerId,
            ...(event.replyToEntryId ? { replyToEntryId: event.replyToEntryId } : {}),
            ...(event.concurrentFork ? { concurrentFork: true } : {}),
            ...(event.topicIds && event.topicIds.length > 0
              ? { topicIds: [...event.topicIds] }
              : {}),
            provider: event.provider,
            ...(event.model ? { model: event.model } : {}),
            startedAt: event.startedAt,
            text: "",
            thinking: "",
            tools: [],
          },
        },
      }));
      break;
    }
    case "output_reset": {
      const turnKey = event.turnId ?? event.ownerId;
      clearPendingDeltas(turnKey);
      patchTurn(turnKey, event.ownerId, () => ({ text: "", thinking: "" }), event);
      break;
    }
    case "text_delta": {
      const turnKey = event.turnId ?? event.ownerId;
      pendingMeta.set(turnKey, {
        ownerId: event.ownerId,
        ...(event.replyToEntryId ? { replyToEntryId: event.replyToEntryId } : {}),
        ...(event.concurrentFork ? { concurrentFork: true } : {}),
      });
      pendingText.set(turnKey, (pendingText.get(turnKey) ?? "") + event.text);
      scheduleDeltaFlush();
      break;
    }
    case "thinking_delta": {
      const turnKey = event.turnId ?? event.ownerId;
      pendingMeta.set(turnKey, {
        ownerId: event.ownerId,
        ...(event.replyToEntryId ? { replyToEntryId: event.replyToEntryId } : {}),
        ...(event.concurrentFork ? { concurrentFork: true } : {}),
      });
      pendingThinking.set(turnKey, (pendingThinking.get(turnKey) ?? "") + event.text);
      scheduleDeltaFlush();
      break;
    }
    case "tool_call": {
      const turnKey = event.turnId ?? event.ownerId;
      flushPendingDeltas();
      patchTurn(
        turnKey,
        event.ownerId,
        (t) => ({
          tools: [
            ...t.tools,
            { callId: event.callId, tool: event.tool, input: event.input, status: "pending" },
          ],
        }),
        event,
      );
      break;
    }
    case "tool_result": {
      const turnKey = event.turnId ?? event.ownerId;
      flushPendingDeltas();
      patchTurn(
        turnKey,
        event.ownerId,
        (t) => ({
          tools: t.tools.map((tool) =>
            tool.callId === event.callId
              ? {
                  ...tool,
                  status: event.ok ? "success" : "error",
                  summary: event.summary,
                  ...(event.output !== undefined ? { output: event.output } : {}),
                  ...(event.threadId !== undefined ? { threadId: event.threadId } : {}),
                  ...(event.wikiPath !== undefined ? { wikiPath: event.wikiPath } : {}),
                  ...(event.gitCommit !== undefined ? { gitCommit: event.gitCommit } : {}),
                  ...(event.proposalId !== undefined ? { proposalId: event.proposalId } : {}),
                }
              : tool,
          ),
        }),
        event,
      );
      break;
    }
    case "turn_finished": {
      const turnKey = event.turnId ?? event.ownerId;
      clearPendingDeltas(turnKey);
      turnsStore.set((s) => {
        if (!s.turns[turnKey]) return {};
        const turns = { ...s.turns };
        delete turns[turnKey];
        return { turns };
      });
      if (event.status === "failed" && event.error) notify(`Turn failed: ${event.error}`, "error");
      break;
    }
    case "context_window": {
      const max =
        typeof event.maxTokens === "number" &&
        Number.isFinite(event.maxTokens) &&
        event.maxTokens > 0
          ? Math.round(event.maxTokens)
          : undefined;
      data.set((s) => ({
        context: {
          ...s.context,
          [event.ownerId]: {
            used: Math.max(0, Math.round(event.usedTokens)),
            ...(max !== undefined ? { max } : {}),
          },
        },
      }));
      break;
    }
    case "thread_updated":
      data.set((s) => ({
        threads: { ...s.threads, [event.thread.id]: event.thread },
        threadMeta: mergeThreadMeta(s.threadMeta, [event.thread]),
      }));
      scheduleStatusBoardRefresh();
      break;
    case "thread_event": {
      if (event.event.kind === "message" && event.event.actor === "assistant") {
        const liveEntries = Object.entries(turnsStore.get().turns).filter(
          ([, t]) => t.ownerId === event.threadId,
        );
        const target = liveEntries[0];
        if (target) {
          const [key, live] = target;
          clearPendingDeltas(key);
          turnsStore.set((s) => ({
            turns: { ...s.turns, [key]: { ...live, text: "", thinking: "", tools: [] } },
          }));
        }
      }
      data.set((s) => {
        if (s.branchId !== event.threadId) return {};
        const nextEvents = appendOrderedBySeq(s.branchEvents, event.event);
        if (!nextEvents) return {};
        return { branchEvents: nextEvents };
      });
      notifyThreadEventSubscribers(event.threadId);
      break;
    }
    case "approval_created":
      data.set((s) => ({
        approvals: [...s.approvals.filter((a) => a.id !== event.approval.id), event.approval],
      }));
      scheduleAttentionRefresh();
      break;
    case "approval_resolved":
      data.set((s) => ({ approvals: s.approvals.filter((a) => a.id !== event.approval.id) }));
      scheduleAttentionRefresh();
      break;
    case "wiki_proposal_created":
      data.set((s) => ({
        proposals: [...s.proposals.filter((p) => p.id !== event.proposal.id), event.proposal],
      }));
      scheduleAttentionRefresh();
      break;
    case "wiki_proposal_resolved":
      data.set((s) => ({ proposals: s.proposals.filter((p) => p.id !== event.proposal.id) }));
      scheduleAttentionRefresh();
      break;
    case "inbox_updated":
      scheduleAttentionRefresh();
      break;
    case "attention_created":
    case "attention_updated":
    case "attention_resolved": {
      connRef.attentionMutationEpoch += 1;
      data.set((s) => ({ attention: applyAttentionEvent(s.attention, event) }));
      if (event.type === "attention_created") {
        const already = notifiedAttentionIds.has(event.item.id);
        const shouldNotify = shouldNotifyAttentionItem(
          event.item,
          isWindowUnfocused(),
          already,
          attentionWatermarkMs,
        );
        if (shouldNotify && (customAttentionSink !== null || isTauri())) {
          seedNotifiedAttentionIds([event.item.id], [event.item.createdAt]);
          const payload = formatAttentionNotification(event.item);
          if (customAttentionSink) {
            void customAttentionSink(payload);
          } else {
            void invoke("send_desktop_notification", payload).catch((err) => {
              console.debug("send_desktop_notification failed:", err);
            });
          }
        } else if (event.item.status === "open") {
          // Track IDs observed while focused or older than watermark so replay never fires stale.
          seedNotifiedAttentionIds([event.item.id], [event.item.createdAt]);
        }
      }
      if (
        (event.type === "attention_resolved" || event.item.status !== "open") &&
        ui.get().attentionDiscuss?.id === event.item.id
      ) {
        clearAttentionDiscuss();
      }
      break;
    }
    case "pages_updated":
    case "designs_updated":
      data.set((s) => ({ artifactsRev: s.artifactsRev + 1 }));
      break;
    case "ledger_tagged":
      data.set((s) => ({
        ledgerTags: { ...s.ledgerTags, [event.tag.ledgerSeq]: event.tag },
      }));
      scheduleStatusBoardRefresh();
      break;
    case "ledger_summary_updated":
      data.set((s) => ({
        ledgerSummaries: { ...s.ledgerSummaries, [event.summary.key]: event.summary },
      }));
      break;
    case "status_board_updated":
      scheduleStatusBoardRefresh();
      break;
    case "queue_updated":
      data.set((s) => ({
        queue: { ...s.queue, [event.ownerId]: [...event.items] },
      }));
      break;
    case "extension_updated":
      data.set((s) => ({
        lastExtensionUpdate: {
          extensionId: event.extensionId,
          ...(event.viewId !== undefined ? { viewId: event.viewId } : {}),
          seq: (s.lastExtensionUpdate?.seq ?? 0) + 1,
        },
      }));
      void refreshExtensions();
      if (event.extensionId === "tasks") {
        void refreshTasks().then(() => scheduleStatusBoardRefresh());
      }
      if (event.extensionId === "topics") {
        void refreshTopics().then(() => scheduleStatusBoardRefresh());
      }
      if (event.extensionId === "wiki-cull") {
        void refreshWikiCullBatches();
      }
      if (event.extensionId === "monologue") {
        void refreshMonologueNotices();
        void refreshMonologueStatus();
      }
      break;
    case "monologue_proactive_updated":
      // Whisper ::next proactive pills are retired under the 3-tier notification model.
      break;
    case "monologue_notice_alert": {
      const unfocused =
        typeof document !== "undefined" &&
        (!document.hasFocus() || document.visibilityState === "hidden");
      if (unfocused && isTauri()) {
        void invoke("send_desktop_notification", {
          title: event.alert.title,
          body: event.alert.body,
          tag: event.alert.tag,
        }).catch((err) => {
          console.debug("send_desktop_notification failed:", err);
        });
      }
      break;
    }
    case "desktop_bundle_updated":
      handleDesktopBundleUpdated(event.hash, event.builtAt);
      break;
    case "recovery_hint":
      notify(event.message);
      break;
    default:
      break;
  }
}

// ----- per-thread event subscribers (inline Worker transcript peeks) ---------------

const threadEventSubscribers = new Map<string, Set<() => void>>();

/** Subscribes to live `thread_event` notifications for a single thread without re-rendering Main. */
export function subscribeThreadEvents(threadId: string, listener: () => void): () => void {
  let set = threadEventSubscribers.get(threadId);
  if (!set) {
    set = new Set();
    threadEventSubscribers.set(threadId, set);
  }
  set.add(listener);
  return () => {
    const current = threadEventSubscribers.get(threadId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) threadEventSubscribers.delete(threadId);
  };
}

function notifyThreadEventSubscribers(threadId: string): void {
  const set = threadEventSubscribers.get(threadId);
  if (!set) return;
  for (const listener of set) listener();
}

// ----- conversation actions -----------------------------------------------------------
