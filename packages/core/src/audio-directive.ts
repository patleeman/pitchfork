import {
  evaluateContainerFenceLine,
  findTrailingIncompleteDirectiveWithCodeState,
  type MarkdownFenceState,
  parseContainerFenceOpen,
  removeRangesFromLine,
  replaceRangesOnLine,
  scanInlineDirectivesWithCodeState,
} from "./directive-scan.js";
import { type BlobHash, isBlobHash } from "./ids.js";
import { findBalancedDirectiveEnd, parseDirectiveAttributes } from "./visual-directive.js";

export interface AudioDirective {
  readonly blob: BlobHash;
  readonly title?: string;
  readonly caption?: string;
  readonly duration?: string;
  readonly transcript?: string;
}

export interface AudioDirectiveContext {
  readonly inline: boolean;
  readonly raw: string;
}

export interface ParsedAudioContent {
  readonly cleanMarkdown: string;
  readonly audios: readonly AudioDirective[];
}

const MAX_TITLE_CHARS = 160;
const MAX_CAPTION_CHARS = 360;
const MAX_DURATION_CHARS = 24;
const MAX_TRANSCRIPT_CHARS = 4_000;
const MAX_RAW_FIELD_CHARS = 1_600;
const MAX_RAW_TRANSCRIPT_CHARS = 8_000;
const BARE_DIRECTIVE = "::audio";
const DIRECTIVE_PREFIX = "::audio{";
const TRANSCRIPT_NEWLINE_KEYS = new Set(["transcript"]);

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

function cleanTranscript(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const lines = raw
    .slice(0, MAX_RAW_TRANSCRIPT_CHARS)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => normalizeWhitespace(line));
  const compact = lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!compact) return undefined;
  return truncateAtWord(compact, MAX_TRANSCRIPT_CHARS);
}

function normalizeBlobHash(raw: string | undefined): BlobHash | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!isBlobHash(trimmed)) return null;
  return trimmed;
}

function buildAudioDirective(inner: string): AudioDirective | null {
  const attrs = parseDirectiveAttributes(inner, {
    preserveNewlineEscapes: TRANSCRIPT_NEWLINE_KEYS,
  });
  const blob = normalizeBlobHash(attrs["blob"]);
  if (!blob) return null;
  const title = cleanText(attrs["title"], MAX_TITLE_CHARS);
  const caption = cleanText(attrs["caption"], MAX_CAPTION_CHARS);
  const duration = cleanText(attrs["duration"], MAX_DURATION_CHARS);
  const transcript = cleanTranscript(attrs["transcript"]);
  return {
    blob,
    ...(title !== undefined ? { title } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(transcript !== undefined ? { transcript } : {}),
  };
}

function audioDedupeKey(directive: AudioDirective): string {
  return `${directive.blob}|${directive.title ?? ""}|${directive.transcript ?? ""}`;
}

/**
 * Parses a single standalone `::audio{...}` line.
 * Returns `null` if the line is unbalanced, malformed, or lacks a valid 64-hex `sha256:` blob hash.
 */
export function parseAudioDirectiveLine(line: string): AudioDirective | null {
  const trimmedStart = line.replace(/^[ \t]+/, "");
  if (!trimmedStart.startsWith(DIRECTIVE_PREFIX)) return null;
  const braceOpenIdx = DIRECTIVE_PREFIX.length - 1;
  const endIdx = findBalancedDirectiveEnd(trimmedStart, braceOpenIdx);
  if (endIdx === null) return null;
  if (trimmedStart.slice(endIdx).trim().length > 0) return null;
  const inner = trimmedStart.slice(braceOpenIdx + 1, endIdx - 1);
  return buildAudioDirective(inner);
}

/**
 * Parses and removes standalone and inline `::audio{...}` directives from assistant
 * Markdown while leaving container-nested fenced code blocks and inline backtick spans untouched.
 */
export function parseAudioDirectives(markdown: string): ParsedAudioContent {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return { cleanMarkdown: markdown, audios: [] };
  }

  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  const audios: AudioDirective[] = [];
  const seen = new Set<string>();
  let removedAny = false;
  let fence: MarkdownFenceState | null = null;
  let openCodeTickLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence !== null) {
      const verdict = evaluateContainerFenceLine(line, fence);
      if (verdict === "closed") {
        keptLines.push(line);
        fence = null;
        openCodeTickLen = 0;
        continue;
      }
      if (verdict === "inside") {
        keptLines.push(line);
        continue;
      }
      fence = null;
      openCodeTickLen = 0;
    }

    if (line.trim().length === 0) {
      openCodeTickLen = 0;
      keptLines.push(line);
      continue;
    }

    if (openCodeTickLen === 0) {
      const openFence = parseContainerFenceOpen(line);
      if (openFence !== null) {
        fence = openFence;
        keptLines.push(line);
        continue;
      }
      const directive = parseAudioDirectiveLine(line);
      if (directive !== null) {
        removedAny = true;
        const key = audioDedupeKey(directive);
        if (!seen.has(key)) {
          seen.add(key);
          audios.push(directive);
        }
        continue;
      }
    }

    const scanned = scanInlineDirectivesWithCodeState(
      line,
      openCodeTickLen,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildAudioDirective,
    );
    openCodeTickLen = scanned.openTickLen;
    if (scanned.matches.length > 0) {
      removedAny = true;
      for (const m of scanned.matches) {
        const key = audioDedupeKey(m.directive);
        if (!seen.has(key)) {
          seen.add(key);
          audios.push(m.directive);
        }
      }
      keptLines.push(removeRangesFromLine(line, scanned.matches));
      continue;
    }

    keptLines.push(line);
  }

  if (!removedAny) {
    return { cleanMarkdown: markdown, audios: [] };
  }

  const cleanMarkdown = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { cleanMarkdown, audios };
}

/** Counts every non-fenced, non-code-span `::audio{...}` directive occurrence in `markdown`. */
export function countAudioDirectiveOccurrences(markdown: string): number {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) return 0;
  const lines = markdown.split(/\r?\n/);
  let count = 0;
  let fence: MarkdownFenceState | null = null;
  let openCodeTickLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence !== null) {
      const verdict = evaluateContainerFenceLine(line, fence);
      if (verdict === "closed") {
        fence = null;
        openCodeTickLen = 0;
        continue;
      }
      if (verdict === "inside") continue;
      fence = null;
      openCodeTickLen = 0;
    }
    if (line.trim().length === 0) {
      openCodeTickLen = 0;
      continue;
    }
    if (openCodeTickLen === 0) {
      const openFence = parseContainerFenceOpen(line);
      if (openFence !== null) {
        fence = openFence;
        continue;
      }
      if (parseAudioDirectiveLine(line) !== null) {
        count++;
        continue;
      }
    }
    const scanned = scanInlineDirectivesWithCodeState(
      line,
      openCodeTickLen,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildAudioDirective,
    );
    openCodeTickLen = scanned.openTickLen;
    count += scanned.matches.length;
  }

  return count;
}

/** Replaces standalone and inline `::audio{...}` directives in place. */
export function replaceAudioDirectives(
  markdown: string,
  replacer: (directive: AudioDirective, context: AudioDirectiveContext) => string,
): string {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return markdown;
  }

  const lines = markdown.split(/\r?\n/);
  const outLines: string[] = [];
  let changed = false;
  let fence: MarkdownFenceState | null = null;
  let openCodeTickLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence !== null) {
      const verdict = evaluateContainerFenceLine(line, fence);
      if (verdict === "closed") {
        outLines.push(line);
        fence = null;
        openCodeTickLen = 0;
        continue;
      }
      if (verdict === "inside") {
        outLines.push(line);
        continue;
      }
      fence = null;
      openCodeTickLen = 0;
    }

    if (line.trim().length === 0) {
      openCodeTickLen = 0;
      outLines.push(line);
      continue;
    }

    if (openCodeTickLen === 0) {
      const openFence = parseContainerFenceOpen(line);
      if (openFence !== null) {
        fence = openFence;
        outLines.push(line);
        continue;
      }
      const directive = parseAudioDirectiveLine(line);
      if (directive !== null) {
        changed = true;
        outLines.push(replacer(directive, { inline: false, raw: line }));
        continue;
      }
    }

    const scanned = scanInlineDirectivesWithCodeState(
      line,
      openCodeTickLen,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildAudioDirective,
    );
    openCodeTickLen = scanned.openTickLen;
    if (scanned.matches.length > 0) {
      changed = true;
      outLines.push(
        replaceRangesOnLine(line, scanned.matches, (m) =>
          replacer(m.directive, { inline: true, raw: m.raw }),
        ),
      );
      continue;
    }

    outLines.push(line);
  }

  return changed ? outLines.join("\n") : markdown;
}

/** Strips a trailing incomplete `::audio{...` (or bare `::audio`) directive during streaming. */
export function stripTrailingIncompleteAudioDirective(streamingText: string): string {
  if (!streamingText || !streamingText.includes(BARE_DIRECTIVE)) {
    return streamingText;
  }

  const lines = streamingText.split(/\r?\n/);
  let fence: MarkdownFenceState | null = null;
  let openCodeTickLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence !== null) {
      const verdict = evaluateContainerFenceLine(line, fence);
      if (verdict === "closed") {
        fence = null;
        openCodeTickLen = 0;
        continue;
      }
      if (verdict === "inside") continue;
      fence = null;
      openCodeTickLen = 0;
    }

    if (line.trim().length === 0) {
      openCodeTickLen = 0;
      continue;
    }

    if (openCodeTickLen === 0) {
      const openFence = parseContainerFenceOpen(line);
      if (openFence !== null) {
        fence = openFence;
        continue;
      }
    }

    const { column: col, openTickLen: nextTick } = findTrailingIncompleteDirectiveWithCodeState(
      line,
      openCodeTickLen,
      DIRECTIVE_PREFIX,
      BARE_DIRECTIVE,
      i === lines.length - 1,
      findBalancedDirectiveEnd,
    );
    openCodeTickLen = nextTick;
    if (col !== -1) {
      const rest = lines.slice(i + 1);
      const hasParagraphBreak = rest.some((l) => l.trim().length === 0);
      if (!hasParagraphBreak) {
        const prefix = line.slice(0, col);
        if (prefix.trim().length === 0) {
          return lines.slice(0, i).join("\n").trimEnd();
        }
        return [...lines.slice(0, i), prefix.trimEnd()].join("\n").trimEnd();
      }
    }
  }

  return streamingText;
}
