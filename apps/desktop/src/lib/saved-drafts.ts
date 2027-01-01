// Held non-sending composer drafts (persisted per owner in localStorage).
// Unlike queued messages, saved drafts NEVER auto-send when a turn finishes.

import type { ReplyTarget } from "./app";
import {
  type ComposerSegment,
  hasComposerPills,
  normalizeComposerSegments,
  serializeComposerSegments,
} from "./composer-pills";
import { isEmbedRequest } from "./embed";
import type { StagedAttachment } from "./types";

export const SAVED_DRAFTS_STORAGE_PREFIX = "pitchfork:saved-drafts";

export interface SavedDraftItem {
  id: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  attachments?: StagedAttachment[];
  replyTo?: ReplyTarget | null;
  /** Exact ordered inline pills + text for lossless Edit round-tripping. */
  segments?: ComposerSegment[];
}

export function savedDraftsKeyForOwner(owner: string): string {
  return `${SAVED_DRAFTS_STORAGE_PREFIX}:${owner || "main"}`;
}

function safeStorage(): Storage | null {
  if (isEmbedRequest()) return null;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function normalizeAttachment(raw: unknown): StagedAttachment | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.hash !== "string" || !obj.hash.trim()) return null;
  if (typeof obj.filename !== "string" || !obj.filename.trim()) return null;
  return {
    hash: obj.hash,
    filename: obj.filename,
    mimeType: typeof obj.mimeType === "string" ? obj.mimeType : "application/octet-stream",
    sizeBytes:
      typeof obj.sizeBytes === "number" && Number.isFinite(obj.sizeBytes) ? obj.sizeBytes : 0,
  };
}

function normalizeReplyTarget(raw: unknown): ReplyTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.entryId !== "string" || typeof obj.snippet !== "string") return null;
  return {
    entryId: obj.entryId,
    snippet: obj.snippet,
    ...(typeof obj.seq === "number" ? { seq: obj.seq } : {}),
  };
}

export function readSavedDrafts(
  owner: string,
  storage: Storage | null = safeStorage(),
): SavedDraftItem[] {
  try {
    const raw = storage?.getItem(savedDraftsKeyForOwner(owner));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const items: SavedDraftItem[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.id !== "string" || !obj.id) continue;
      const text = typeof obj.text === "string" ? obj.text : "";
      const segments = normalizeComposerSegments(obj.segments);
      const attachments = Array.isArray(obj.attachments)
        ? obj.attachments.map(normalizeAttachment).filter((a): a is StagedAttachment => a !== null)
        : [];
      if (!text.trim() && attachments.length === 0 && !hasComposerPills(segments)) continue;
      const replyTo = normalizeReplyTarget(obj.replyTo);
      const createdAt =
        typeof obj.createdAt === "string" && obj.createdAt
          ? obj.createdAt
          : new Date(0).toISOString();
      const updatedAt =
        typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : createdAt;
      items.push({
        id: obj.id,
        text,
        createdAt,
        updatedAt,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(segments.length > 0 ? { segments } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
}

export type WriteSavedDraftsResult = { ok: true } | { ok: false; error: string };

export function writeSavedDrafts(
  owner: string,
  items: readonly SavedDraftItem[],
  storage: Storage | null = safeStorage(),
): WriteSavedDraftsResult {
  if (!storage) {
    if (isEmbedRequest()) return { ok: true };
    return { ok: false, error: "Local storage is unavailable in this environment." };
  }
  try {
    const key = savedDraftsKeyForOwner(owner);
    if (items.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(items));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Could not write saved drafts to storage.",
    };
  }
}

/**
 * Persists a newly created saved draft before the caller clears composer state.
 * Returns `{ ok: false, error }` without clearing anything if storage fails.
 */
export function saveDraftToStorage(
  owner: string,
  existing: readonly SavedDraftItem[],
  input: {
    text: string;
    attachments?: readonly StagedAttachment[];
    replyTo?: ReplyTarget | null;
    segments?: readonly ComposerSegment[];
    now?: string;
  },
  storage: Storage | null = safeStorage(),
):
  | { ok: true; items: SavedDraftItem[]; added: SavedDraftItem }
  | { ok: false; error: string; empty?: boolean } {
  const added = createSavedDraft(input);
  if (!added) return { ok: false, error: "Draft is empty.", empty: true };
  const nextItems = [...existing, added];
  const persisted = writeSavedDrafts(owner, nextItems, storage);
  if (!persisted.ok) return { ok: false, error: persisted.error };
  return { ok: true, items: nextItems, added };
}

/**
 * Resolves the active quote-reply target when loading a saved draft into the composer.
 * Never discards a saved draft's `replyTo` target just because another reply was active.
 */
export function resolveReplyTargetOnEditDraft(
  currentReply: ReplyTarget | null,
  draftReply: ReplyTarget | null | undefined,
): { nextReply: ReplyTarget | null; replacedExisting: boolean } {
  if (!draftReply) {
    return { nextReply: currentReply, replacedExisting: false };
  }
  const replacedExisting = Boolean(currentReply && currentReply.entryId !== draftReply.entryId);
  return { nextReply: draftReply, replacedExisting };
}

export function createSavedDraft(input: {
  text: string;
  attachments?: readonly StagedAttachment[];
  replyTo?: ReplyTarget | null;
  segments?: readonly ComposerSegment[];
  now?: string;
}): SavedDraftItem | null {
  const segments = input.segments ? [...input.segments] : [];
  const hasPills = hasComposerPills(segments);
  const text =
    input.text.trim().length > 0 ? input.text : hasPills ? serializeComposerSegments(segments) : "";
  const attachments = input.attachments ? [...input.attachments] : [];
  if (!text && attachments.length === 0 && !hasPills) return null;
  const now = input.now ?? new Date().toISOString();
  const id = `sd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  return {
    id,
    text,
    createdAt: now,
    updatedAt: now,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(input.replyTo ? { replyTo: { ...input.replyTo } } : {}),
    ...(hasPills ? { segments } : {}),
  };
}

export function addSavedDraftItem(
  items: readonly SavedDraftItem[],
  input: {
    text: string;
    attachments?: readonly StagedAttachment[];
    replyTo?: ReplyTarget | null;
    segments?: readonly ComposerSegment[];
    now?: string;
  },
): { items: SavedDraftItem[]; added: SavedDraftItem | null } {
  const added = createSavedDraft(input);
  if (!added) return { items: [...items], added: null };
  return { items: [...items, added], added };
}

export function removeSavedDraftItem(
  items: readonly SavedDraftItem[],
  id: string,
): SavedDraftItem[] {
  return items.filter((item) => item.id !== id);
}

export function formatSavedDraftPayload(
  item: Pick<SavedDraftItem, "text" | "attachments">,
): string {
  const trimmed = item.text.trim();
  if (trimmed) return trimmed;
  const attachments = item.attachments ?? [];
  if (attachments.length === 1) {
    return `[Attached: ${attachments[0]?.filename ?? "file"}]`;
  }
  if (attachments.length > 1) {
    return `[Attached ${attachments.length} files: ${attachments.map((a) => a.filename).join(", ")}]`;
  }
  return "";
}
