// Pure selectors for the pinned `::next` decision tray above the composer
// and for expiring superseded `btw` notes in Main scrollback.

import { type NextChip, parseNextDirective } from "./next-directive";
import { isStrictlySilentAssistantMessage, type TimelineItem } from "./timeline";
import { normalizeTopicFilters } from "./topics";
import type { LedgerEntry, LedgerTag } from "./types";

export interface DecisionTrayTopicFilter {
  readonly topicFilters?: readonly string[];
  readonly ledgerTags?: Readonly<Record<number, LedgerTag>>;
}

function entryMatchesTopicFilter(
  entry: Extract<LedgerEntry, { kind: "message" }>,
  filterSet: ReadonlySet<string>,
  ledgerTags: Readonly<Record<number, LedgerTag>>,
): boolean {
  const tag = ledgerTags[entry.seq];
  if (tag) {
    if (tag.undone || !tag.topicId) return false;
    return filterSet.has(tag.topicId);
  }
  if (entry.topicId) {
    return filterSet.has(entry.topicId);
  }
  return false;
}

export interface ActiveDecisionTray {
  /** Stable key identifying the assistant message that owns this tray. */
  readonly key: string;
  readonly entrySeq?: number;
  readonly summary?: string;
  readonly result?: string;
  readonly replies: readonly NextChip[];
  readonly asks: readonly NextChip[];
}

/**
 * Returns the active unanswered `reply` / `do` decision tray from the latest
 * unanswered assistant turn, or `null` once a human message follows it or the
 * user explicitly dismisses that tray key.
 *
 * Walking backwards from the tail keeps unanswered chips pinned across quiet
 * assistant follow-ups that contain no new `reply`/`do` choices, while a newer
 * turn with fresh chips replaces the tray automatically.
 */
export function resolveActiveDecisionTray(
  items: readonly TimelineItem[],
  dismissedKey?: string | null,
): ActiveDecisionTray | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    if (item.type === "user") return null;
    if (item.type !== "assistant") continue;
    const next = parseNextDirective(item.text).next;
    if (!next) continue;
    if (next.replies.length === 0 && next.asks.length === 0) continue;
    if (dismissedKey && dismissedKey === item.key) return null;
    return {
      key: item.key,
      ...(item.seq !== undefined ? { entrySeq: item.seq } : {}),
      ...(next.summary ? { summary: next.summary } : {}),
      ...(next.result ? { result: next.result } : {}),
      replies: next.replies,
      asks: next.asks,
    };
  }
  return null;
}

/**
 * Fast O(k) tail scan directly over raw Main ledger entries so `Composer`
 * never has to rebuild the full timeline just to update the pinned decision tray.
 * When `filter.topicFilters` is non-empty, entries from other Projects or
 * untagged/undone turns are ignored so unrelated `::next` trays never bleed in.
 */
export function resolveActiveDecisionTrayFromLedger(
  ledger: readonly LedgerEntry[],
  dismissedKey?: string | null,
  filter?: DecisionTrayTopicFilter,
): ActiveDecisionTray | null {
  const activeFilterIds = normalizeTopicFilters(filter?.topicFilters);
  const filterSet = activeFilterIds.length > 0 ? new Set(activeFilterIds) : null;
  const ledgerTags = filter?.ledgerTags ?? {};
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    const entry = ledger[i];
    if (entry?.kind !== "message") continue;
    if (entry.visibility === "quiet" || entry.quiet === true) continue;
    if (entry.role === "assistant" && isStrictlySilentAssistantMessage(entry.text)) continue;
    if (filterSet && !entryMatchesTopicFilter(entry, filterSet, ledgerTags)) continue;
    if (entry.role === "human") return null;
    const next = parseNextDirective(entry.text).next;
    if (!next) continue;
    if (next.replies.length === 0 && next.asks.length === 0) continue;
    const key = `e-${entry.seq}`;
    if (dismissedKey && dismissedKey === key) return null;
    return {
      key,
      entrySeq: entry.seq,
      ...(next.summary ? { summary: next.summary } : {}),
      ...(next.result ? { result: next.result } : {}),
      replies: next.replies,
      asks: next.asks,
    };
  }
  return null;
}

/**
 * Returns the key of the single latest assistant message (after the last human
 * message) that carries one or more `btw` notes. Older `btw` notes are hidden
 * once superseded by a newer `btw` turn or any subsequent human message.
 */
export function resolveLatestBtwKey(items: readonly TimelineItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    if (item.type === "user") return null;
    if (item.type !== "assistant") continue;
    const next = parseNextDirective(item.text).next;
    if (next && next.btw.length > 0) return item.key;
  }
  return null;
}

const TIME_GAP_MS = 30 * 60_000;

/**
 * Computes sparse display hints for transcript messages without altering the
 * underlying timeline items:
 * - `modelChangedKeys`: assistant messages whose provider/model changed since
 *   the preceding assistant message.
 * - `timeGapKeys`: messages arriving >30 minutes after the previous message on
 *   the same calendar day.
 */
export function resolveTranscriptMessageMeta(items: readonly TimelineItem[]): {
  modelChangedKeys: Set<string>;
  timeGapKeys: Set<string>;
} {
  const modelChangedKeys = new Set<string>();
  const timeGapKeys = new Set<string>();
  let prevModel: string | undefined;
  let prevMsgMs = 0;
  let prevDayPrefix = "";
  for (const it of items) {
    if (it.type === "day") {
      prevDayPrefix = it.at.slice(0, 10);
      prevMsgMs = 0;
      continue;
    }
    if (it.type !== "user" && it.type !== "assistant") continue;
    const ms = Date.parse(it.at);
    const dayPrefix = it.at.slice(0, 10);
    if (
      prevMsgMs > 0 &&
      dayPrefix === prevDayPrefix &&
      Number.isFinite(ms) &&
      ms - prevMsgMs > TIME_GAP_MS
    ) {
      timeGapKeys.add(it.key);
    }
    prevMsgMs = Number.isFinite(ms) ? ms : 0;
    prevDayPrefix = dayPrefix;
    if (it.type === "assistant" && it.model) {
      const sig = `${it.provider ?? ""}:${it.model}`;
      if (prevModel !== undefined && prevModel !== sig) modelChangedKeys.add(it.key);
      prevModel = sig;
    }
  }
  return { modelChangedKeys, timeGapKeys };
}
