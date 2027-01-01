// Pure selectors for expiring superseded `btw` notes and sparse transcript
// metadata in Main scrollback.

import { parseNextDirective } from "./next-directive";
import type { TimelineItem } from "./timeline";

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
