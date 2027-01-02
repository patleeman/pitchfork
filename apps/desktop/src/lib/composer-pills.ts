// Pure inline quote & emoji-response pill model, document conversion,
// ordered Markdown serialization, and user-bubble parsing.
// Zero React/DOM imports so every function is unit-testable in Node Vitest.

export type ComposerPillKind = "quote" | "emoji";

export interface ComposerPillData {
  id: string;
  kind: ComposerPillKind;
  entryId: string;
  seq?: number;
  snippet?: string;
  emoji?: string;
  label?: string;
}

export type ComposerSegment =
  { type: "text"; text: string } | { type: "pill"; pill: ComposerPillData };

export interface ComposerDoc {
  segments: ComposerSegment[];
}

export interface AddPillEventDetail {
  pill: Omit<ComposerPillData, "id"> & { id?: string };
}

export const ADD_COMPOSER_PILL_EVENT = "pitchfork:add-composer-pill";

export function createPillId(): string {
  return `cp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Normalizes a quote snippet to a single clean line, capping at `maxLen` chars. */
export function normalizePillSnippet(raw: string | undefined, maxLen = 180): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1).trimEnd()}…` : compact;
}

/** Formats the short snippet shown inside an inline pill chip (keeps composer wrapping crisp). */
export function pillPreviewText(snippet: string | undefined, maxLen = 44): string {
  if (!snippet) return "";
  const compact = snippet.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1).trimEnd()}…` : compact;
}

/** Formats the human-readable accessible label / tooltip for a pill. */
export function pillAccessibleLabel(pill: ComposerPillData): string {
  const ref = pill.seq !== undefined ? ` #${pill.seq}` : "";
  if (pill.kind === "emoji") {
    const react = [pill.emoji, pill.label].filter(Boolean).join(" ").trim();
    if (pill.snippet) return `${react} on${ref}: “${pill.snippet}”`;
    return `${react}${ref ? ` on${ref}` : ""}`;
  }
  return `Quote${ref}: “${pill.snippet ?? ""}”`;
}

/** Validates and normalizes an untrusted pill object (e.g. from localStorage). */
export function normalizeComposerPill(raw: unknown): ComposerPillData | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.entryId !== "string" || !obj.entryId.trim()) return null;
  const kind: ComposerPillKind = obj.kind === "emoji" ? "emoji" : "quote";
  const snippet = typeof obj.snippet === "string" ? obj.snippet.trim() : "";
  const emoji = typeof obj.emoji === "string" ? obj.emoji.trim() : "";
  const label = typeof obj.label === "string" ? obj.label.trim() : "";
  if (kind === "quote" && !snippet) return null;
  if (kind === "emoji" && !emoji) return null;
  return {
    id: typeof obj.id === "string" && obj.id.trim() ? obj.id : createPillId(),
    kind,
    entryId: obj.entryId,
    ...(typeof obj.seq === "number" && Number.isFinite(obj.seq) ? { seq: obj.seq } : {}),
    ...(snippet ? { snippet } : {}),
    ...(emoji ? { emoji } : {}),
    ...(label ? { label } : {}),
  };
}

/** Normalizes a stored array of ComposerSegments. */
export function normalizeComposerSegments(raw: unknown): ComposerSegment[] {
  if (!Array.isArray(raw)) return [];
  const out: ComposerSegment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string") {
      if (obj.text.length > 0) out.push({ type: "text", text: obj.text });
    } else if (obj.type === "pill") {
      const pill = normalizeComposerPill(obj.pill);
      if (pill) out.push({ type: "pill", pill });
    }
  }
  return out;
}

/** Returns true if the segments contain at least one pill. */
export function hasComposerPills(segments: readonly ComposerSegment[]): boolean {
  return segments.some((s) => s.type === "pill");
}

/** Returns true when one or more inline pills are attached with zero non-whitespace text yet. */
export function hasOnlyComposerPills(segments: readonly ComposerSegment[]): boolean {
  let hasPill = false;
  for (const s of segments) {
    if (s.type === "pill") hasPill = true;
    else if (s.type === "text" && s.text.trim().length > 0) return false;
  }
  return hasPill;
}

/** Returns all pills in exact document order. */
export function extractComposerPills(segments: readonly ComposerSegment[]): ComposerPillData[] {
  const pills: ComposerPillData[] = [];
  for (const s of segments) {
    if (s.type === "pill") pills.push(s.pill);
  }
  return pills;
}

/** Returns true when there is sendable content (non-whitespace text OR at least one pill). */
export function hasSendableSegments(segments: readonly ComposerSegment[]): boolean {
  for (const s of segments) {
    if (s.type === "pill") return true;
    if (s.type === "text" && s.text.trim().length > 0) return true;
  }
  return false;
}

/** Returns only the plain text content of segments (used for slash-command detection and empty checks). */
export function plainTextFromSegments(segments: readonly ComposerSegment[]): string {
  return segments
    .filter((s): s is { type: "text"; text: string } => s.type === "text")
    .map((s) => s.text)
    .join("");
}

/**
 * Extracts a single `replyToEntryId` iff every pill targets the exact same message entry.
 * For cross-message multi-pill replies, returns `undefined` so the ledger doesn't falsely
 * point `replies_to` at only one of several referenced messages.
 */
export function resolveSingleReplyEntryId(
  segments: readonly ComposerSegment[],
): string | undefined {
  const ids = new Set<string>();
  for (const s of segments) {
    if (s.type === "pill" && s.pill.entryId) {
      ids.add(s.pill.entryId);
      if (ids.size > 1) return undefined;
    }
  }
  const [only] = ids;
  return only;
}

/** Formats one pill into canonical, LLM- and human-readable Markdown preserving its ref and order. */
export function serializeComposerPill(pill: ComposerPillData): string {
  const refPrefix = pill.seq !== undefined ? `[#${pill.seq}] ` : "";
  const reactionText =
    pill.kind === "emoji" ? [pill.emoji, pill.label].filter(Boolean).join(" ").trim() : "";

  if (pill.snippet) {
    const quotedLines = pill.snippet
      .split("\n")
      .map((line, i) => `> ${i === 0 ? refPrefix : ""}${line}`)
      .join("\n");
    if (pill.kind === "emoji" && reactionText) {
      return `${quotedLines}\n${reactionText}`;
    }
    return quotedLines;
  }

  // Message-level emoji response (no selected snippet)
  if (pill.kind === "emoji" && reactionText) {
    return pill.seq !== undefined ? `[Re: #${pill.seq}] ${reactionText}` : reactionText;
  }

  return pill.seq !== undefined ? `[Re: #${pill.seq}]` : "";
}

/**
 * Serializes ordered composer segments (inline pills interleaved with typed text)
 * into a clean outgoing Markdown message preserving exact order so Main sees which
 * comment or emoji belongs to each quoted passage.
 */
export function serializeComposerSegments(segments: readonly ComposerSegment[]): string {
  const blocks: { kind: "pill" | "text"; text: string }[] = [];

  for (const seg of segments) {
    if (seg.type === "pill") {
      const serialized = serializeComposerPill(seg.pill);
      if (serialized) blocks.push({ kind: "pill", text: serialized });
      continue;
    }
    const raw = seg.text;
    if (!raw.trim()) continue;
    // Preserve intentional internal newlines while trimming only outer blank lines around pill boundaries.
    const trimmed = raw.replace(/^\n+|\n+$/g, "").trim();
    if (!trimmed) continue;
    blocks.push({ kind: "text", text: trimmed });
  }

  if (blocks.length === 0) return "";
  return blocks.map((b) => b.text).join("\n\n");
}

/**
 * Minimal TipTap/ProseMirror JSON node types used for pure round-trip conversion
 * without pulling ProseMirror into Node-only unit tests.
 */
export interface TipTapJsonNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: TipTapJsonNode[];
}

/** Converts ordered `ComposerSegment[]` into a TipTap paragraph document JSON. */
export function segmentsToTipTapDoc(segments: readonly ComposerSegment[]): TipTapJsonNode {
  const paragraphs: TipTapJsonNode[] = [];
  let currentContent: TipTapJsonNode[] = [];

  const pushText = (chunk: string) => {
    const lines = chunk.split("\n");
    lines.forEach((line, idx) => {
      if (idx > 0) currentContent.push({ type: "hardBreak" });
      if (line.length > 0) currentContent.push({ type: "text", text: line });
    });
  };

  for (const seg of segments) {
    if (seg.type === "text") {
      const parts = seg.text.split("\n\n");
      parts.forEach((part, idx) => {
        if (idx > 0) {
          paragraphs.push({
            type: "paragraph",
            ...(currentContent.length > 0 ? { content: currentContent } : {}),
          });
          currentContent = [];
        }
        if (part.length > 0) pushText(part);
      });
    } else {
      currentContent.push({
        type: "composerPill",
        attrs: {
          id: seg.pill.id,
          kind: seg.pill.kind,
          entryId: seg.pill.entryId,
          seq: seg.pill.seq ?? null,
          snippet: seg.pill.snippet ?? "",
          emoji: seg.pill.emoji ?? "",
          label: seg.pill.label ?? "",
        },
      });
    }
  }

  paragraphs.push({
    type: "paragraph",
    ...(currentContent.length > 0 ? { content: currentContent } : {}),
  });

  return { type: "doc", content: paragraphs };
}

/** Extracts ordered `ComposerSegment[]` from a TipTap JSON document. */
export function tipTapDocToSegments(doc: TipTapJsonNode | null | undefined): ComposerSegment[] {
  if (!doc || !Array.isArray(doc.content)) return [];
  const raw: ComposerSegment[] = [];

  const appendText = (str: string) => {
    if (!str) return;
    const last = raw[raw.length - 1];
    if (last && last.type === "text") {
      raw[raw.length - 1] = { type: "text", text: last.text + str };
    } else {
      raw.push({ type: "text", text: str });
    }
  };

  doc.content.forEach((block, blockIdx) => {
    if (blockIdx > 0) appendText("\n\n");
    if (!Array.isArray(block.content)) return;
    for (const inline of block.content) {
      if (inline.type === "text" && typeof inline.text === "string") {
        appendText(inline.text);
      } else if (inline.type === "hardBreak") {
        appendText("\n");
      } else if (inline.type === "composerPill") {
        const pill = normalizeComposerPill(inline.attrs);
        if (pill) raw.push({ type: "pill", pill });
      }
    }
  });

  return raw;
}

/** Converts plain text into TipTap paragraph/inline content preserving single newlines as hardBreaks. */
export function plainTextToTipTapContent(text: string): TipTapJsonNode[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const paragraphs = normalized.split("\n\n");
  return paragraphs.map((para) => {
    const content: TipTapJsonNode[] = [];
    const lines = para.split("\n");
    lines.forEach((line, idx) => {
      if (idx > 0) content.push({ type: "hardBreak" });
      if (line.length > 0) content.push({ type: "text", text: line });
    });
    return {
      type: "paragraph",
      ...(content.length > 0 ? { content } : {}),
    };
  });
}

/** Appends a segment list onto an existing segment list with clean newline separation. */
export function appendComposerSegments(
  existing: readonly ComposerSegment[],
  incoming: readonly ComposerSegment[],
): ComposerSegment[] {
  if (incoming.length === 0) return [...existing];
  if (!hasSendableSegments(existing)) return [...incoming];
  return [...existing, { type: "text", text: "\n" }, ...incoming];
}

function hasRawComposerContent(segments: readonly ComposerSegment[]): boolean {
  return segments.some((s) => s.type === "pill" || s.text.length > 0);
}

/**
 * Decides how to recover a failed send without overwriting newer user typing
 * (including whitespace or line breaks) or mutating a different owner's live
 * editor after switching branches.
 */
export function resolveFailedSendRecovery(input: {
  submitOwner: string;
  activeOwner: string;
  failedSegments: readonly ComposerSegment[];
  currentActiveSegments: readonly ComposerSegment[];
  currentSubmitOwnerSegments: readonly ComposerSegment[];
}): {
  targetOwner: string;
  restoreToLiveEditor: boolean;
  nextOwnerSegments: ComposerSegment[];
  shouldWriteStorage: boolean;
} {
  const sameOwner = input.submitOwner === input.activeOwner;
  if (sameOwner) {
    if (hasRawComposerContent(input.currentActiveSegments)) {
      return {
        targetOwner: input.submitOwner,
        restoreToLiveEditor: false,
        nextOwnerSegments: [...input.currentActiveSegments],
        shouldWriteStorage: false,
      };
    }
    return {
      targetOwner: input.submitOwner,
      restoreToLiveEditor: true,
      nextOwnerSegments: [...input.failedSegments],
      shouldWriteStorage: true,
    };
  }
  if (hasRawComposerContent(input.currentSubmitOwnerSegments)) {
    return {
      targetOwner: input.submitOwner,
      restoreToLiveEditor: false,
      nextOwnerSegments: [...input.currentSubmitOwnerSegments],
      shouldWriteStorage: false,
    };
  }
  return {
    targetOwner: input.submitOwner,
    restoreToLiveEditor: false,
    nextOwnerSegments: [...input.failedSegments],
    shouldWriteStorage: true,
  };
}

/**
 * Folds a finished dictation transcript onto the live segment list WITHOUT
 * hoisting earlier pills ahead of prose or discarding mid-dictation pill insertions.
 */
export function appendDictationTranscriptToSegments(
  liveSegments: readonly ComposerSegment[],
  transcript: string,
): ComposerSegment[] {
  const clean = transcript.trim();
  if (!clean) return [...liveSegments];
  if (liveSegments.length === 0) return [{ type: "text", text: clean }];

  const next = [...liveSegments];
  const last = next[next.length - 1];
  if (last && last.type === "text") {
    const needsSpace = last.text.length > 0 && !/\s$/.test(last.text);
    next[next.length - 1] = {
      type: "text",
      text: `${last.text}${needsSpace ? " " : ""}${clean}`,
    };
  } else {
    next.push({ type: "text", text: ` ${clean}` });
  }
  return next;
}

/** Returns true when a keydown event belongs to an active IME composition session. */
export function isImeComposingKeyEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

// ----- Transcript user-bubble parsing for clean inline quote & emoji rendering -----

export type ParsedUserMessagePart =
  | {
      key: string;
      type: "quote";
      seq?: number;
      snippet: string;
      emojiReaction?: string;
    }
  | {
      key: string;
      type: "reaction";
      seq?: number;
      text: string;
    }
  | {
      key: string;
      type: "text";
      text: string;
    };

const QUOTE_REF_LINE_RE = /^>\s+\[#(\d+)\]\s*(.*)$/;
const REACTION_REF_LINE_RE = /^\[Re:\s+#(\d+)\]\s+(.+)$/;
const EMOJI_LEAD_RE = /^\p{Extended_Pictographic}/u;
interface FenceState {
  char: string;
  len: number;
  blockquoteDepth: number;
}

const CONTAINER_TOKEN_RE = /^[ ]*(>[ ]?|[-+*][ ]+|\d+[.)][ ]+)/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})/;

function parseOpeningContainer(line: string): { rest: string; blockquoteDepth: number } {
  let rest = line;
  let blockquoteDepth = 0;
  while (true) {
    const match = CONTAINER_TOKEN_RE.exec(rest);
    if (!match?.[1]) break;
    if (match[1].startsWith(">")) blockquoteDepth += 1;
    rest = rest.slice(match[0].length);
  }
  return { rest: rest.replace(/^[ ]+/, ""), blockquoteDepth };
}

function stripBlockquoteDepth(line: string, maxDepth: number): { rest: string; depth: number } {
  let rest = line;
  let depth = 0;
  while (depth < maxDepth) {
    const match = /^[ ]*>[ ]?/.exec(rest);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { rest, depth };
}

function stepFence(
  line: string,
  activeFence: FenceState | null,
): { inFence: boolean; nextFence: FenceState | null } {
  if (!activeFence) {
    const { rest, blockquoteDepth } = parseOpeningContainer(line);
    const open = FENCE_OPEN_RE.exec(rest);
    if (!open?.[1]) return { inFence: false, nextFence: null };
    const marker = open[1];
    const ch = marker[0] as string;
    // Per CommonMark, backtick fence info strings cannot contain backticks.
    if (ch === "`" && rest.slice(open[0].length).includes("`")) {
      return { inFence: false, nextFence: null };
    }
    return {
      inFence: true,
      nextFence: { char: ch, len: marker.length, blockquoteDepth },
    };
  }

  const { rest, depth } = stripBlockquoteDepth(line, activeFence.blockquoteDepth);
  if (depth < activeFence.blockquoteDepth) {
    // Enclosing blockquote ended — close fence and evaluate this line outside it.
    return stepFence(line, null);
  }

  const closeRe = new RegExp(`^[ ]*\\${activeFence.char}{${activeFence.len},}[ \\t]*$`);
  if (closeRe.test(rest)) {
    return { inFence: true, nextFence: null };
  }
  return { inFence: true, nextFence: activeFence };
}

/**
 * Returns true if a human message already contains serialized inline quotes or
 * emoji-response references (`> [#12] ...` or `[Re: #12] ...`) OUTSIDE fenced
 * code blocks. Used by `timeline.ts` to suppress the duplicate `QuotedTether` header.
 */
export function hasInlineSerializedQuotes(text: string): boolean {
  if (!text) return false;
  if (!text.includes("> [#") && !text.includes("[Re: #")) return false;
  let fence: FenceState | null = null;
  for (const line of text.split("\n")) {
    const step = stepFence(line, fence);
    fence = step.nextFence;
    if (step.inFence) continue;
    const trimmed = line.trim();
    if (QUOTE_REF_LINE_RE.test(trimmed) || REACTION_REF_LINE_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Parses a human message produced by `serializeComposerSegments` back into structured
 * quote, reaction, and prose blocks while leaving fenced code blocks (` ``` ` / `~~~`)
 * strictly untouched so reference-shaped code never turns into interactive chips.
 */
export function parseUserMessageParts(text: string): ParsedUserMessagePart[] {
  if (!hasInlineSerializedQuotes(text)) {
    return text ? [{ key: "t-0", type: "text", text }] : [];
  }

  const lines = text.split("\n");
  const parts: ParsedUserMessagePart[] = [];
  let textBuf: string[] = [];
  let textStartLine = 0;
  let fence: FenceState | null = null;

  const flushText = () => {
    if (textBuf.length === 0) return;
    const joined = textBuf.join("\n").replace(/^\n+|\n+$/g, "");
    const startLine = textStartLine;
    textBuf = [];
    if (joined.trim()) parts.push({ key: `t-${startLine}`, type: "text", text: joined });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const step = stepFence(line, fence);
    fence = step.nextFence;
    if (step.inFence) {
      if (textBuf.length === 0) textStartLine = i;
      textBuf.push(line);
      i += 1;
      continue;
    }

    const trimmed = line.trim();
    const quoteMatch = QUOTE_REF_LINE_RE.exec(trimmed);
    if (quoteMatch) {
      flushText();
      const startLine = i;
      const seq = Number(quoteMatch[1]);
      const snippetLines = [quoteMatch[2] ?? ""];
      i += 1;
      while (i < lines.length && (lines[i] ?? "").trimStart().startsWith("> ")) {
        snippetLines.push((lines[i] ?? "").trimStart().slice(2));
        i += 1;
      }
      let emojiReaction: string | undefined;
      const nextTrimmed = (lines[i] ?? "").trim();
      if (nextTrimmed && EMOJI_LEAD_RE.test(nextTrimmed) && nextTrimmed.length <= 40) {
        emojiReaction = nextTrimmed;
        i += 1;
      }
      parts.push({
        key: `q-${startLine}`,
        type: "quote",
        ...(Number.isFinite(seq) ? { seq } : {}),
        snippet: snippetLines.join("\n").trim(),
        ...(emojiReaction ? { emojiReaction } : {}),
      });
      continue;
    }

    const reactMatch = REACTION_REF_LINE_RE.exec(trimmed);
    if (reactMatch) {
      flushText();
      const startLine = i;
      const seq = Number(reactMatch[1]);
      const reactText = (reactMatch[2] ?? "").trim();
      parts.push({
        key: `r-${startLine}`,
        type: "reaction",
        ...(Number.isFinite(seq) ? { seq } : {}),
        text: reactText,
      });
      i += 1;
      continue;
    }

    if (textBuf.length === 0) textStartLine = i;
    textBuf.push(line);
    i += 1;
  }

  flushText();
  return parts;
}
