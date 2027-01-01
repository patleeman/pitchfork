import {
  findTrailingIncompleteDirectiveColumn,
  removeRangesFromLine,
  replaceRangesOnLine,
  scanInlineDirectives,
} from "./directive-scan.js";

export interface PageDirective {
  readonly id: string;
  readonly title?: string;
  readonly subtitle?: string;
}

export interface PageDirectiveContext {
  readonly inline: boolean;
  readonly raw: string;
}

export interface ParsedPageContent {
  readonly cleanMarkdown: string;
  readonly pages: readonly PageDirective[];
}

const MAX_ID_CHARS = 120;
const MAX_TITLE_CHARS = 160;
const MAX_SUBTITLE_CHARS = 240;
const MAX_RAW_FIELD_CHARS = 1_200;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const BARE_DIRECTIVE = "::page";
const DIRECTIVE_PREFIX = "::page{";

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
    if (!closed) break;
    attrs[key] = value;
  }

  return attrs;
}

function buildPageDirective(inner: string): PageDirective | null {
  const attrs = parseDirectiveAttributes(inner);
  const id = cleanText(attrs["id"], MAX_ID_CHARS);
  if (!id) return null;
  const title = cleanText(attrs["title"], MAX_TITLE_CHARS);
  const subtitle = cleanText(attrs["subtitle"], MAX_SUBTITLE_CHARS);
  return {
    id,
    ...(title !== undefined ? { title } : {}),
    ...(subtitle !== undefined ? { subtitle } : {}),
  };
}

/**
 * Parses a single standalone `::page{id="pg_..." title="..." subtitle="..."}` line.
 * Returns `null` if the line is not a balanced directive or lacks a non-empty `id`.
 */
export function parsePageDirectiveLine(line: string): PageDirective | null {
  const trimmedStart = line.replace(/^[ \t]+/, "");
  if (!trimmedStart.startsWith(DIRECTIVE_PREFIX)) return null;
  const braceOpenIdx = DIRECTIVE_PREFIX.length - 1;
  const endIdx = findBalancedDirectiveEnd(trimmedStart, braceOpenIdx);
  if (endIdx === null) return null;
  if (trimmedStart.slice(endIdx).trim().length > 0) return null;
  const inner = trimmedStart.slice(braceOpenIdx + 1, endIdx - 1);
  return buildPageDirective(inner);
}

/**
 * Parses and removes standalone and inline `::page{id="..." title="..." subtitle="..."}`
 * directives from assistant Markdown while ignoring fenced code blocks and inline backticks.
 */
export function parsePageDirectives(markdown: string): ParsedPageContent {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return { cleanMarkdown: markdown, pages: [] };
  }

  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  const pages: PageDirective[] = [];
  const seen = new Set<string>();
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

    const directive = parsePageDirectiveLine(line);
    if (directive !== null) {
      removedAny = true;
      if (!seen.has(directive.id)) {
        seen.add(directive.id);
        pages.push(directive);
      }
      continue;
    }

    const inlineMatches = scanInlineDirectives(
      line,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildPageDirective,
    );
    if (inlineMatches.length > 0) {
      removedAny = true;
      for (const m of inlineMatches) {
        if (!seen.has(m.directive.id)) {
          seen.add(m.directive.id);
          pages.push(m.directive);
        }
      }
      keptLines.push(removeRangesFromLine(line, inlineMatches));
      continue;
    }

    keptLines.push(line);
  }

  if (!removedAny) {
    return { cleanMarkdown: markdown, pages: [] };
  }

  const cleanMarkdown = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { cleanMarkdown, pages };
}

/**
 * Replaces standalone and inline `::page{...}` directives in place while preserving fenced
 * code blocks and inline backtick code spans untouched. Passes `{ inline, raw }` as the
 * second replacer argument (backwards-compatible with 1-arg callers).
 */
export function replacePageDirectives(
  markdown: string,
  replacer: (directive: PageDirective, context: PageDirectiveContext) => string,
): string {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return markdown;
  }

  const lines = markdown.split(/\r?\n/);
  const outLines: string[] = [];
  let changed = false;
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceChar !== null) {
      outLines.push(line);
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
      outLines.push(line);
      continue;
    }

    const directive = parsePageDirectiveLine(line);
    if (directive !== null) {
      changed = true;
      outLines.push(replacer(directive, { inline: false, raw: line }));
      continue;
    }

    const inlineMatches = scanInlineDirectives(
      line,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildPageDirective,
    );
    if (inlineMatches.length > 0) {
      changed = true;
      outLines.push(
        replaceRangesOnLine(line, inlineMatches, (m) =>
          replacer(m.directive, { inline: true, raw: m.raw }),
        ),
      );
      continue;
    }

    outLines.push(line);
  }

  return changed ? outLines.join("\n") : markdown;
}

/**
 * Strips a trailing incomplete `::page{...` (or trailing bare `::page`) standalone or inline
 * directive during live streaming so half-typed directive syntax never flashes to the user.
 * Fenced code blocks and inline backtick code spans are preserved untouched.
 */
export function stripTrailingIncompletePageDirective(streamingText: string): string {
  if (!streamingText || !streamingText.includes(BARE_DIRECTIVE)) {
    return streamingText;
  }

  const lines = streamingText.split(/\r?\n/);
  let fenceChar: string | null = null;
  let fenceLen = 0;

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

    const col = findTrailingIncompleteDirectiveColumn(
      line,
      DIRECTIVE_PREFIX,
      BARE_DIRECTIVE,
      i === lines.length - 1,
      findBalancedDirectiveEnd,
    );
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
