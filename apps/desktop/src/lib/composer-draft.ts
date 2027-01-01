// Unsent composer draft persistence (localStorage). Every access is guarded so
// private-mode or storage-less contexts simply keep drafts for the session.

import type { ReplyTarget } from "./app";
import {
  type ComposerSegment,
  hasComposerPills,
  normalizeComposerSegments,
} from "./composer-pills";
import { isEmbedRequest } from "./embed";

export const DRAFT_STORAGE_PREFIX = "pitchfork:draft";

/** Storage key for the Main / current-owner composer draft. */
export function draftKeyForOwner(owner: string): string {
  return `${DRAFT_STORAGE_PREFIX}:${owner || "main"}`;
}

/** Storage key for structured composer segments (inline pills + text). */
export function draftDocKeyForOwner(owner: string): string {
  return `${DRAFT_STORAGE_PREFIX}:doc:${owner || "main"}`;
}

/** Storage key for a per-thread (Branch / Worker) composer draft. */
export function threadDraftKey(threadId: string): string {
  return `${DRAFT_STORAGE_PREFIX}:thread:${threadId}`;
}

/** Storage key for the persisted quote-reply target. */
export const replyTargetDraftKey = `${DRAFT_STORAGE_PREFIX}:reply-target`;

function safeStorage(): Storage | null {
  if (isEmbedRequest()) return null;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Reads a draft string; returns "" when missing or storage is unavailable. */
export function readDraft(key: string, storage: Storage | null = safeStorage()): string {
  try {
    return storage?.getItem(key) ?? "";
  } catch (err) {
    console.debug("readDraft failed:", err);
    return "";
  }
}

/** Writes a draft; removes the key cleanly when the text is empty. */
export function writeDraft(
  key: string,
  text: string,
  storage: Storage | null = safeStorage(),
): void {
  try {
    if (text) storage?.setItem(key, text);
    else storage?.removeItem(key);
  } catch (err) {
    console.debug("writeDraft failed:", err);
    // Storage can be unavailable; the draft then lives for the session only.
  }
}

/** Removes a draft key cleanly. */
export function clearDraft(key: string, storage: Storage | null = safeStorage()): void {
  try {
    storage?.removeItem(key);
  } catch (err) {
    console.debug("clearDraft failed:", err);
  }
}

/** Persists the quote-reply target as simple JSON; clears it when null. */
export function writeReplyTargetDraft(
  target: ReplyTarget | null,
  storage: Storage | null = safeStorage(),
): void {
  try {
    if (target) storage?.setItem(replyTargetDraftKey, JSON.stringify(target));
    else storage?.removeItem(replyTargetDraftKey);
  } catch {
    // ignore
  }
}

/** Reads the persisted quote-reply target; null when missing or malformed. */
export function readReplyTargetDraft(storage: Storage | null = safeStorage()): ReplyTarget | null {
  try {
    const raw = storage?.getItem(replyTargetDraftKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ReplyTarget>;
    if (typeof parsed?.entryId !== "string" || typeof parsed?.snippet !== "string") return null;
    return {
      entryId: parsed.entryId,
      snippet: parsed.snippet,
      ...(typeof parsed.seq === "number" ? { seq: parsed.seq } : {}),
    };
  } catch {
    return null;
  }
}

/** Persists ordered composer segments (inline pills + text); clears cleanly when empty or pill-free. */
export function writeDraftDoc(
  key: string,
  segments: readonly ComposerSegment[],
  storage: Storage | null = safeStorage(),
): void {
  try {
    if (segments.length > 0 && hasComposerPills(segments)) {
      storage?.setItem(key, JSON.stringify({ segments }));
    } else {
      storage?.removeItem(key);
    }
  } catch (err) {
    console.debug("Could not persist composer draft doc:", err);
  }
}

/** Reads persisted structured composer segments; returns null when absent or malformed. */
export function readDraftDoc(
  key: string,
  storage: Storage | null = safeStorage(),
): ComposerSegment[] | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { segments?: unknown };
    const normalized = normalizeComposerSegments(parsed?.segments);
    return normalized.length > 0 ? normalized : null;
  } catch (err) {
    console.debug("Could not read composer draft doc:", err);
    return null;
  }
}

/** Removes a structured draft doc key cleanly. */
export function clearDraftDoc(key: string, storage: Storage | null = safeStorage()): void {
  try {
    storage?.removeItem(key);
  } catch (err) {
    console.debug("Could not clear composer draft doc:", err);
  }
}

/** Appends a tapped suggestion draft cleanly without wiping existing unsent text. */
export function appendComposerDraft(
  current: string,
  incoming: string,
  preserveTrailingSpace = false,
): string {
  const next = preserveTrailingSpace ? incoming.trimStart() : incoming.trim();
  if (!next.trim()) return current;
  if (!current.trim()) return next;
  return `${current.trimEnd()}\n${next}`;
}
