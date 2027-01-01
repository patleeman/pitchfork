import {
  type AttentionOption,
  MAX_ATTENTION_OPTION_LABEL_CHARS,
  MAX_ATTENTION_OPTIONS,
  MAX_ATTENTION_TITLE_CHARS,
  slugifyOptionId,
} from "./attention.js";
import {
  advanceInlineCodeSpanOnLine,
  evaluateContainerFenceLine,
  type MarkdownFenceState,
  parseContainerFenceOpen,
  removeRangesFromLine,
  scanInlineDirectivesWithCodeState,
  stripBlockquotePrefix,
} from "./directive-scan.js";

export interface AskDirective {
  readonly title: string;
  readonly options: readonly AttentionOption[];
  readonly topic?: string;
  readonly urgent: boolean;
}

export interface ParsedAskContent {
  readonly cleanMarkdown: string;
  readonly asks: readonly AskDirective[];
  readonly ask: AskDirective | null;
}

const DIRECTIVE_PREFIX = "::ask{";
const MAX_RAW_ATTR_CHARS = 4_096;
const MAX_TOPIC_CHARS = 120;

function normalizeInlineText(input: string): string {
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

function findBalancedBraceEnd(line: string, braceOpenIdx: number): number | null {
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
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

/**
 * Strictly parses quoted key="value" directive attributes.
 * Fails closed (returns `null`) on malformed syntax, unclosed quotes, or trailing junk.
 */
function parseStrictAttributes(inner: string): Record<string, string> | null {
  if (inner.length > MAX_RAW_ATTR_CHARS) return null;
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = inner.length;

  while (i < len) {
    while (i < len && /\s/.test(inner[i]!)) i++;
    if (i >= len) break;

    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(inner[i]!)) i++;
    const key = inner.slice(keyStart, i).toLowerCase();
    if (!key) return null;

    while (i < len && /\s/.test(inner[i]!)) i++;
    if (inner[i] !== "=") return null;
    i++;
    while (i < len && /\s/.test(inner[i]!)) i++;
    if (inner[i] !== '"') return null;
    i++;

    let value = "";
    let closed = false;
    while (i < len) {
      const ch = inner[i]!;
      if (ch === "\\") {
        const next = inner[i + 1];
        if (next === undefined) return null;
        if (next === '"' || next === "\\" || next === "{" || next === "}") {
          value += next;
        } else if (next === "n" || next === "t") {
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
    if (!closed) return null;
    attrs[key] = value;
  }

  return attrs;
}

function parseAskOptions(raw: string | undefined): AttentionOption[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const seenIds = new Set<string>();
  const options: AttentionOption[] = [];
  const bounded = raw.slice(0, MAX_RAW_ATTR_CHARS);
  for (const part of bounded.split("|")) {
    const label = truncateAtWord(normalizeInlineText(part), MAX_ATTENTION_OPTION_LABEL_CHARS);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let id = slugifyOptionId(label, options.length);
    if (seenIds.has(id)) {
      id = `${id.slice(0, 44)}_${options.length + 1}`;
    }
    seenIds.add(id);
    options.push({ id, label });
    if (options.length >= MAX_ATTENTION_OPTIONS) break;
  }
  return options;
}

function parseAskInner(inner: string): AskDirective | null {
  const attrs = parseStrictAttributes(inner);
  if (!attrs) return null;
  const rawTitle = attrs["title"];
  if (!rawTitle) return null;
  const title = truncateAtWord(normalizeInlineText(rawTitle), MAX_ATTENTION_TITLE_CHARS);
  if (!title) return null;

  const rawUrgent = attrs["urgent"]?.trim().toLowerCase();
  if (
    rawUrgent !== undefined &&
    rawUrgent !== "" &&
    rawUrgent !== "true" &&
    rawUrgent !== "false"
  ) {
    return null;
  }
  const urgent = rawUrgent === "true";

  const rawTopic = attrs["topic"];
  const topic = rawTopic ? normalizeInlineText(rawTopic).slice(0, MAX_TOPIC_CHARS) : undefined;
  const options = parseAskOptions(attrs["options"]);

  return {
    title,
    options,
    ...(topic ? { topic } : {}),
    urgent,
  };
}

/**
 * Parses bounded, fail-closed `::ask{title="..." options="A|B" topic="..." urgent="false"}`
 * directives from assistant Markdown while exempting top-level, list-nested, and
 * blockquote-nested code fences as well as inline backtick code spans.
 */
export function parseAskDirective(markdown: string): ParsedAskContent {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return { cleanMarkdown: markdown, asks: [], ask: null };
  }

  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  const asks: AskDirective[] = [];
  let fenceState: MarkdownFenceState | null = null;
  let openTickLen = 0;

  for (const line of lines) {
    if (fenceState !== null) {
      const outcome = evaluateContainerFenceLine(line, fenceState);
      if (outcome === "closed") {
        fenceState = null;
        keptLines.push(line);
        continue;
      }
      if (outcome === "inside") {
        keptLines.push(line);
        continue;
      }
      fenceState = null;
    }

    if (openTickLen === 0) {
      const opened = parseContainerFenceOpen(line);
      if (opened) {
        fenceState = opened;
        keptLines.push(line);
        continue;
      }
    }

    if (line.includes(DIRECTIVE_PREFIX) || openTickLen > 0) {
      const { matches, openTickLen: nextTick } = scanInlineDirectivesWithCodeState(
        line,
        openTickLen,
        DIRECTIVE_PREFIX,
        findBalancedBraceEnd,
        parseAskInner,
      );
      openTickLen = nextTick;
      if (matches.length > 0) {
        for (const m of matches) {
          asks.push(m.directive);
        }
        const stripped = removeRangesFromLine(line, matches);
        // Drop lines that contained only the directive (preserving blank lines elsewhere).
        if (stripped.trim().length > 0) {
          keptLines.push(stripped);
        }
        continue;
      }
    } else {
      // Advance multiline inline backtick state even when this line has no directive prefix.
      openTickLen = advanceInlineCodeSpanOnLine(line, openTickLen).openTickLen;
    }

    keptLines.push(line);
  }

  if (asks.length === 0) {
    return { cleanMarkdown: markdown, asks: [], ask: null };
  }

  const cleanMarkdown = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return {
    cleanMarkdown,
    asks,
    ask: asks[asks.length - 1] ?? null,
  };
}

export interface AskStreamSanitizer {
  push(chunk: string): string;
  flush(): string;
  reset(): void;
}

/**
 * Stateful streaming sanitizer that hides incomplete/complete `::ask{...}` directives
 * (including split-chunk tokens like `"::a"` + `"sk{"` + `"title=...}"`) across deltas
 * without altering prose outside directives or code fences.
 */
export function createAskStreamSanitizer(): AskStreamSanitizer {
  let raw = "";
  let emitted = "";
  let holding = false;

  const computeVisible = (text: string): string => {
    const parsed = parseAskDirective(text);
    return stripTrailingIncompleteAskDirective(parsed.cleanMarkdown);
  };

  return {
    push(chunk: string): string {
      if (!chunk) return "";
      raw += chunk;
      if (!holding && !chunk.includes(":")) {
        emitted += chunk;
        return chunk;
      }
      if (!holding && !raw.includes(":")) {
        emitted += chunk;
        return chunk;
      }
      const tail = raw.slice(emitted.length);
      // Fast pass: if tail has no colon at all and wasn't holding, emit immediately.
      if (!tail.includes(":")) {
        emitted += tail;
        holding = false;
        return tail;
      }
      const visible = computeVisible(raw);
      if (visible.startsWith(emitted)) {
        const next = visible.slice(emitted.length);
        // Hold back trailing bare `:` or `::` if the very next chunk might start `::ask`.
        const trailingColon = /(:{1,2})$/.exec(next);
        if (trailingColon) {
          const safe = next.slice(0, next.length - trailingColon[1]!.length);
          emitted += safe;
          holding = true;
          return safe;
        }
        emitted += next;
        holding = visible.length < raw.length;
        return next;
      }
      // If stripping a trailing directive trimmed whitespace already emitted (e.g. "All ready. "),
      // stay holding without re-emitting directive content.
      holding = true;
      return "";
    },
    flush(): string {
      if (!holding) return "";
      holding = false;
      const cleaned = parseAskDirective(raw).cleanMarkdown;
      if (cleaned.startsWith(emitted)) {
        const rest = cleaned.slice(emitted.length);
        emitted = cleaned;
        return rest;
      }
      return "";
    },
    reset(): void {
      raw = "";
      emitted = "";
      holding = false;
    },
  };
}

/**
 * Strips a trailing incomplete `::ask{...` (or bare `::ask`) directive outside code
 * fences and inline code spans during live streaming so raw syntax never flashes.
 */
export function stripTrailingIncompleteAskDirective(streamingText: string): string {
  if (!streamingText || !streamingText.includes("::")) {
    return streamingText;
  }

  const lines = streamingText.split(/\r?\n/);
  let fenceState: MarkdownFenceState | null = null;
  let openTickLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceState !== null) {
      const outcome = evaluateContainerFenceLine(line, fenceState);
      if (outcome === "closed") {
        fenceState = null;
        continue;
      }
      if (outcome === "inside") {
        continue;
      }
      fenceState = null;
    }

    if (openTickLen === 0) {
      const opened = parseContainerFenceOpen(line);
      if (opened) {
        fenceState = opened;
        continue;
      }
    }

    const isLast = i === lines.length - 1;
    const { rest } = stripBlockquotePrefix(line);
    const trimmed = rest.replace(/^[ \t]+/, "");

    if (openTickLen === 0 && trimmed.startsWith(DIRECTIVE_PREFIX)) {
      const endIdx = findBalancedBraceEnd(trimmed, DIRECTIVE_PREFIX.length - 1);
      if (endIdx === null) {
        const hasParagraphBreak = lines.slice(i + 1).some((l) => l.trim().length === 0);
        if (!hasParagraphBreak) {
          return lines.slice(0, i).join("\n").trimEnd();
        }
      }
    } else if (openTickLen === 0 && isLast) {
      // Handle trailing inline incomplete `::ask{...` or bare `::ask` / partial `::a`, `::as`.
      const inlineIdx = line.lastIndexOf(DIRECTIVE_PREFIX);
      if (inlineIdx !== -1 && (inlineIdx === 0 || !/[A-Za-z0-9_:/]/.test(line[inlineIdx - 1]!))) {
        const prefixBefore = line.slice(0, inlineIdx);
        const tickBefore = advanceInlineCodeSpanOnLine(prefixBefore, openTickLen).openTickLen;
        if (tickBefore === 0) {
          const endIdx = findBalancedBraceEnd(line, inlineIdx + DIRECTIVE_PREFIX.length - 1);
          if (endIdx === null) {
            const before = lines.slice(0, i);
            const trimmedBefore = prefixBefore.trimEnd();
            if (trimmedBefore.length > 0) before.push(trimmedBefore);
            return before.join("\n").trimEnd();
          }
        }
      }
      const partialInline = /(::(?:a(?:s(?:k)?)?)?)$/.exec(line);
      if (partialInline && partialInline[1]) {
        const idx = line.length - partialInline[1].length;
        const prefixBefore = line.slice(0, idx);
        const tickBefore = advanceInlineCodeSpanOnLine(prefixBefore, openTickLen).openTickLen;
        if (tickBefore === 0 && (idx === 0 || !/[A-Za-z0-9_:/]/.test(line[idx - 1]!))) {
          const before = lines.slice(0, i);
          const trimmedBefore = prefixBefore.trimEnd();
          if (trimmedBefore.length > 0) before.push(trimmedBefore);
          return before.join("\n").trimEnd();
        }
      }
    }

    openTickLen = advanceInlineCodeSpanOnLine(line, openTickLen).openTickLen;
  }

  return streamingText;
}
