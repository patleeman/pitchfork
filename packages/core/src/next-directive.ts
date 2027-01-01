export interface NextChip {
  readonly label: string;
  readonly draftText: string;
}

export interface NextBtwAction {
  readonly label: string;
  readonly draftText: string;
}

export interface NextBtwNote {
  readonly text: string;
  readonly actions: readonly NextBtwAction[];
}

export interface NextDirective {
  readonly summary?: string;
  readonly result?: string;
  readonly replies: readonly NextChip[];
  readonly asks: readonly NextChip[];
  readonly btw: readonly NextBtwNote[];
}

export interface ParsedNextContent {
  readonly cleanMarkdown: string;
  readonly next: NextDirective | null;
}

const MAX_REPLIES = 6;
const MAX_ASKS = 6;
const MAX_BTW = 3;
const MAX_ACTIONS_PER_BTW = 4;
const MAX_SUMMARY_CHARS = 240;
const MAX_RESULT_CHARS = 320;
const MAX_LABEL_CHARS = 120;
const MAX_NOTE_CHARS = 360;
const MAX_RAW_ATTR_CHARS = 8_000;
const MAX_RAW_FIELD_CHARS = 1_200;
const BUG_PREFIX_RE = /^(?:🐛|bug\s*:|\[bug\])\s*/i;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const DIRECTIVE_PREFIX = "::next{";

function normalizeWhitespace(input: string): string {
  let out = "";
  let prevSpace = true;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const ch = code < 0x20 || code === 0x7f ? " " : input[i]!;
    if (ch === " " || ch === "\t" || ch === "\u00a0") {
      if (!prevSpace) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.trim();
}

function truncateAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace > Math.floor(maxChars * 0.5) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.trimEnd()}…`;
}

function cleanText(raw: string | undefined, maxChars: number): string | undefined {
  if (raw === undefined) return undefined;
  const normalized = normalizeWhitespace(raw.slice(0, MAX_RAW_FIELD_CHARS));
  if (!normalized) return undefined;
  return truncateAtWord(normalized, maxChars);
}

function isFenceCloser(line: string, fenceChar: string, fenceLen: number): boolean {
  let i = 0;
  while (i < line.length && i < 3 && (line[i] === " " || line[i] === "\t")) i++;
  let count = 0;
  while (i < line.length && line[i] === fenceChar) {
    count++;
    i++;
  }
  if (count < fenceLen) return false;
  while (i < line.length) {
    if (line[i] !== " " && line[i] !== "\t") return false;
    i++;
  }
  return true;
}

/**
 * Scans a line starting at `::next{` (after leading horizontal whitespace).
 * Returns the index immediately after the matching closing `}` when the entire
 * trimmed line is one balanced directive, or `null` if incomplete/trailing junk.
 */
function findBalancedDirectiveEnd(line: string, braceOpenIdx: number): number | null {
  let depth = 0;
  let inQuotes = false;
  let escaped = false;

  for (let i = braceOpenIdx; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return null;
}

function parseDirectiveAttributes(body: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = body.length;

  while (i < len) {
    while (i < len && /\s/.test(body[i]!)) i++;
    if (i >= len) break;

    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(body[i]!)) i++;
    const key = body.slice(keyStart, i).toLowerCase();
    if (!key) break;

    while (i < len && /\s/.test(body[i]!)) i++;
    if (body[i] !== "=") break;
    i++;
    while (i < len && /\s/.test(body[i]!)) i++;
    if (body[i] !== '"') break;
    i++;

    let value = "";
    let closed = false;
    while (i < len) {
      const ch = body[i]!;
      if (ch === "\\") {
        const next = body[i + 1];
        if (next === undefined) {
          value += "\\";
          i++;
          break;
        }
        if (next === '"' || next === "\\" || next === "{" || next === "}") {
          value += next;
        } else if (next === "n") {
          value += " ";
        } else if (next === "t") {
          value += " ";
        } else {
          value += next;
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      value += ch;
      i++;
    }
    if (!closed) break;
    attrs[key] = value;
  }

  return attrs;
}

function parseLineAsNextDirective(line: string): Record<string, string> | null {
  const trimmedStart = line.replace(/^[ \t]+/, "");
  if (!trimmedStart.startsWith(DIRECTIVE_PREFIX)) return null;
  const braceOpenIdx = DIRECTIVE_PREFIX.length - 1;
  const endIdx = findBalancedDirectiveEnd(trimmedStart, braceOpenIdx);
  if (endIdx === null) return null;
  if (trimmedStart.slice(endIdx).trim().length > 0) return null;
  const inner = trimmedStart.slice(braceOpenIdx + 1, endIdx - 1);
  return parseDirectiveAttributes(inner);
}

function parseChips(raw: string | undefined, max: number): NextChip[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const chips: NextChip[] = [];
  const bounded = raw.slice(0, MAX_RAW_ATTR_CHARS);
  for (const part of bounded.split("|")) {
    const label = cleanText(part, MAX_LABEL_CHARS);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    chips.push({ label, draftText: label });
    if (chips.length >= max) break;
  }
  return chips;
}

function splitBtwActions(part: string): {
  readonly noteRaw: string;
  readonly actionLabels: string[];
} {
  const arrowIdx = part.lastIndexOf("->");
  if (arrowIdx === -1) {
    return { noteRaw: part, actionLabels: [] };
  }
  const noteRaw = part.slice(0, arrowIdx);
  const actionsRaw = part.slice(arrowIdx + 2);
  const seen = new Set<string>();
  const actionLabels: string[] = [];
  for (const rawAction of actionsRaw.split(";")) {
    const label = cleanText(rawAction, 60);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    actionLabels.push(label);
    if (actionLabels.length >= MAX_ACTIONS_PER_BTW) break;
  }
  if (actionLabels.length === 0) {
    return { noteRaw: part, actionLabels: [] };
  }
  return { noteRaw, actionLabels };
}

function parseBtwNotes(raw: string | undefined, max: number): NextBtwNote[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const notes: NextBtwNote[] = [];
  const bounded = raw.slice(0, MAX_RAW_ATTR_CHARS);
  for (const part of bounded.split("|")) {
    const { noteRaw, actionLabels } = splitBtwActions(part);
    const text = cleanText(noteRaw, MAX_NOTE_CHARS);
    if (!text) continue;
    const dedupeKey = text.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let actions: NextBtwAction[];
    if (actionLabels.length > 0) {
      const strippedNote = text.replace(BUG_PREFIX_RE, "").trim() || text;
      actions = actionLabels.map((label) => ({
        label,
        draftText: `${label}: ${strippedNote}`,
      }));
    } else if (BUG_PREFIX_RE.test(text)) {
      const bugSummary = text.replace(BUG_PREFIX_RE, "").trim() || text;
      actions = [
        {
          label: "Fix this",
          draftText: `Fix this: ${bugSummary}`,
        },
      ];
    } else {
      actions = [];
    }

    notes.push({ text, actions });
    if (notes.length >= max) break;
  }
  return notes;
}

function buildNextDirective(attrs: Record<string, string>): NextDirective | null {
  const summary = cleanText(attrs["summary"], MAX_SUMMARY_CHARS);
  const result = cleanText(attrs["result"], MAX_RESULT_CHARS);
  const replies = parseChips(attrs["reply"], MAX_REPLIES);
  const asks = parseChips(attrs["do"], MAX_ASKS);
  const btwPrimary = parseBtwNotes(attrs["btw"], MAX_BTW);
  const btw = btwPrimary.length > 0 ? btwPrimary : parseBtwNotes(attrs["explore"], MAX_BTW);

  if (!summary && !result && replies.length === 0 && asks.length === 0 && btw.length === 0) {
    return null;
  }

  return {
    ...(summary !== undefined ? { summary } : {}),
    ...(result !== undefined ? { result } : {}),
    replies,
    asks,
    btw,
  };
}

/**
 * Parses BB Studio-compatible `::next{summary="..." result="..." reply="..." do="..." btw="..."}`
 * directive lines from assistant Markdown while ignoring fenced code blocks and inline backticks.
 */
export function parseNextDirective(markdown: string): ParsedNextContent {
  if (!markdown || !markdown.includes("::next{")) {
    return { cleanMarkdown: markdown, next: null };
  }

  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  let lastAttrs: Record<string, string> | null = null;
  let removedAny = false;
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceChar !== null) {
      keptLines.push(line);
      if (isFenceCloser(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      keptLines.push(line);
      continue;
    }

    const parsedAttrs = parseLineAsNextDirective(line);
    if (parsedAttrs !== null) {
      lastAttrs = parsedAttrs;
      removedAny = true;
      continue;
    }
    keptLines.push(line);
  }

  if (!removedAny) {
    return { cleanMarkdown: markdown, next: null };
  }

  const cleanMarkdown = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  const next = lastAttrs ? buildNextDirective(lastAttrs) : null;
  return { cleanMarkdown, next };
}

/**
 * Strips a trailing incomplete `::next{...` (or trailing bare `::next`) directive line
 * during live streaming so half-typed directive syntax never flashes to the user.
 * Lines inside fenced code blocks are preserved untouched.
 */
export function stripTrailingIncompleteNextDirective(streamingText: string): string {
  if (!streamingText || !streamingText.includes("::next")) {
    return streamingText;
  }

  const lines = streamingText.split(/\r?\n/);
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let candidateStartLine = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceChar !== null) {
      if (isFenceCloser(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      fenceChar = marker[0]!;
      fenceLen = marker.length;
      continue;
    }

    const trimmedStart = line.replace(/^[ \t]+/, "");
    if (trimmedStart.startsWith(DIRECTIVE_PREFIX)) {
      const endIdx = findBalancedDirectiveEnd(trimmedStart, DIRECTIVE_PREFIX.length - 1);
      if (endIdx === null) {
        const rest = lines.slice(i + 1);
        const hasParagraphBreak = rest.some((l) => l.trim().length === 0);
        if (!hasParagraphBreak) {
          candidateStartLine = i;
          break;
        }
      }
    } else if (i === lines.length - 1 && /^::next(?:$|\s*$)/.test(trimmedStart)) {
      candidateStartLine = i;
      break;
    }
  }

  // Only strip if the directive opened outside a fenced code block.
  if (candidateStartLine === -1) {
    return streamingText;
  }

  return lines.slice(0, candidateStartLine).join("\n").trimEnd();
}

function escapeDirectiveAttr(value: string): string {
  return value
    .replace(/\r?\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Formats a proactive monologue pill into a valid `::next{...}` line that round-trips
 * cleanly through `parseNextDirective` on all existing clients.
 */
export function formatProactiveNextDirective(pill: {
  readonly kind: "question" | "discovery";
  readonly label: string;
  readonly prompt: string;
}): string {
  const safeLabel = escapeDirectiveAttr(pill.label).slice(0, MAX_LABEL_CHARS) || "Suggestion";
  const safePrompt = escapeDirectiveAttr(pill.prompt).slice(0, 220);
  if (pill.kind === "discovery") {
    return `::next{btw="${safeLabel}${safePrompt ? `: ${safePrompt}` : ""} -> Check it out"}`;
  }
  return `::next{btw="${safeLabel}${safePrompt ? `: ${safePrompt}` : ""} -> Answer -> Skip"}`;
}
