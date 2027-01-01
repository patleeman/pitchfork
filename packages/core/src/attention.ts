import type { AttentionId, EntryId, OwnerId, SegmentId, ThreadId } from "./ids.js";

export type AttentionKind = "decision" | "notice" | "approval" | "secret";

export type AttentionSource =
  | "ask_directive"
  | "auto_detect"
  | "ask_human"
  | "provider"
  | "monologue"
  | "reconciler"
  | "usage"
  | "automation"
  | "tasks"
  | "secrets"
  | (string & {});

export type AttentionStatus =
  | "open"
  | "answered"
  | "acknowledged"
  | "approved"
  | "denied"
  | "fulfilled"
  | "cancelled"
  | "expired";

export type AttentionOptionStyle = "primary" | "default" | "danger";

export interface AttentionOption {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly style?: AttentionOptionStyle;
}

export type AttentionActionKind = "resume_monologue" | "retry_thread" | "open_url" | "custom_draft";

export interface AttentionAction {
  readonly label: string;
  readonly kind: AttentionActionKind;
  readonly target?: string;
}

/** Secret metadata persisted in SQLite. Never contains secret values. */
export interface AttentionSecretMeta {
  readonly name: string;
  readonly envFile?: string;
  readonly injectThreads: boolean;
}

export interface AttentionResolution {
  readonly optionId?: string;
  readonly text?: string;
  readonly decision?: "allow" | "allow_session" | "deny";
  readonly reason?: string;
  readonly actor: string;
  readonly method: string;
}

export interface AttentionItem {
  readonly id: AttentionId;
  readonly kind: AttentionKind;
  readonly source: AttentionSource;
  readonly threadKey: "main" | ThreadId;
  readonly threadId: ThreadId | null;
  readonly segmentId: SegmentId | null;
  readonly topicId: string | null;
  readonly anchorEntryId: EntryId | null;
  readonly anchorEntrySeq: number | null;
  readonly title: string;
  readonly body: string;
  readonly options: readonly AttentionOption[] | null;
  readonly action: AttentionAction | null;
  readonly secretMeta: AttentionSecretMeta | null;
  readonly blocking: boolean;
  readonly urgent: boolean;
  readonly dedupeKey: string | null;
  readonly cooldownUntil: string | null;
  readonly occurrenceCount: number;
  readonly status: AttentionStatus;
  readonly resolution: AttentionResolution | null;
  readonly legacyRef: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt: string | null;
}

export interface CreateAttentionInput {
  readonly id?: AttentionId;
  readonly kind: AttentionKind;
  readonly source: AttentionSource;
  readonly threadId: OwnerId;
  readonly segmentId?: SegmentId | null;
  readonly topicId?: string | null;
  readonly anchorEntryId?: EntryId | null;
  readonly anchorEntrySeq?: number | null;
  readonly title: string;
  readonly body?: string;
  readonly options?: readonly AttentionOption[] | null;
  readonly action?: AttentionAction | null;
  readonly secretMeta?: AttentionSecretMeta | null;
  readonly blocking?: boolean;
  readonly urgent?: boolean;
  readonly dedupeKey?: string | null;
  readonly cooldownHours?: number;
  readonly cooldownUntil?: string | null;
  readonly status?: AttentionStatus;
  readonly resolution?: AttentionResolution | null;
  readonly legacyRef?: string | null;
  readonly createdAt?: string;
}

export interface AttentionListFilter {
  readonly status?: AttentionStatus | "all";
  readonly topicId?: string;
  readonly kinds?: readonly AttentionKind[];
  readonly threadId?: OwnerId;
  readonly limit?: number;
}

export interface AttentionQueueCounts {
  readonly total: number;
  readonly perTopic: Readonly<Record<string, number>>;
}

export interface AttentionQueueSnapshot {
  readonly items: readonly AttentionItem[];
  readonly total: number;
  readonly perTopic: Readonly<Record<string, number>>;
}

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_ATTENTION_TITLE_CHARS = 120;
export const MAX_ATTENTION_BODY_CHARS = 1200;
export const MAX_ATTENTION_OPTIONS = 4;
export const MAX_ATTENTION_OPTION_ID_CHARS = 48;
export const MAX_ATTENTION_OPTION_LABEL_CHARS = 64;
export const MAX_ATTENTION_OPTION_DETAIL_CHARS = 200;
export const MAX_ATTENTION_DEDUPE_KEY_CHARS = 160;
export const MAX_ATTENTION_ACTION_LABEL_CHARS = 48;
export const MAX_ATTENTION_ACTION_TARGET_CHARS = 240;
export const MAX_ATTENTION_COOLDOWN_HOURS = 168;

export function isValidSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

export function slugifyOptionId(label: string, fallbackIndex: number): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_ATTENTION_OPTION_ID_CHARS);
  return slug || `opt_${fallbackIndex + 1}`;
}

export function normalizeAttentionOptions(
  raw: readonly (string | AttentionOption)[] | undefined,
): AttentionOption[] | null {
  if (!raw || raw.length === 0) return null;
  const seenIds = new Set<string>();
  const out: AttentionOption[] = [];
  for (let i = 0; i < raw.length && out.length < MAX_ATTENTION_OPTIONS; i++) {
    const entry = raw[i]!;
    if (typeof entry === "string") {
      const label = entry.replace(/\s+/g, " ").trim().slice(0, MAX_ATTENTION_OPTION_LABEL_CHARS);
      if (!label) continue;
      let id = slugifyOptionId(label, i);
      if (seenIds.has(id)) id = `${id.slice(0, MAX_ATTENTION_OPTION_ID_CHARS - 2)}_${i + 1}`;
      seenIds.add(id);
      out.push({ id, label });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const label = String(entry.label ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_ATTENTION_OPTION_LABEL_CHARS);
    if (!label) continue;
    const rawId = String(entry.id ?? "")
      .trim()
      .slice(0, MAX_ATTENTION_OPTION_ID_CHARS);
    let id = rawId || slugifyOptionId(label, i);
    if (seenIds.has(id)) id = `${id.slice(0, MAX_ATTENTION_OPTION_ID_CHARS - 2)}_${i + 1}`;
    seenIds.add(id);
    const detail =
      typeof entry.detail === "string" && entry.detail.trim()
        ? entry.detail.trim().slice(0, MAX_ATTENTION_OPTION_DETAIL_CHARS)
        : undefined;
    const style =
      entry.style === "primary" || entry.style === "default" || entry.style === "danger"
        ? entry.style
        : undefined;
    out.push({
      id,
      label,
      ...(detail !== undefined ? { detail } : {}),
      ...(style !== undefined ? { style } : {}),
    });
  }
  return out.length > 0 ? out : null;
}
