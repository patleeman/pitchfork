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

export type VisualDirectiveMode = "single" | "compare" | "gallery";

export interface VisualGalleryItem {
  readonly blob: BlobHash;
  readonly label?: string;
}

export interface VisualDirective {
  readonly mode: VisualDirectiveMode;
  readonly title?: string;
  readonly caption?: string;
  /** Optional poster frame image hash for motion clips (`video/mp4`, `video/webm`). */
  readonly poster?: BlobHash;
  /** Optional looping hint for motion clips (`loop="false"` disables auto-loop). */
  readonly loop?: boolean;
  /** Single image or motion clip mode (`mode === "single"`). */
  readonly blob?: BlobHash;
  readonly label?: string;
  /** Side-by-side before/after comparison mode (`mode === "compare"`). */
  readonly before?: BlobHash;
  readonly after?: BlobHash;
  readonly beforeLabel?: string;
  readonly afterLabel?: string;
  /** Multi-image or mixed media gallery mode (`mode === "gallery"`). */
  readonly items?: readonly VisualGalleryItem[];
}

export interface VisualDirectiveContext {
  readonly inline: boolean;
  readonly raw: string;
}

export interface ParsedVisualContent {
  readonly cleanMarkdown: string;
  readonly visuals: readonly VisualDirective[];
}

export const MAX_VISUAL_GALLERY_ITEMS = 8;

const MAX_TITLE_CHARS = 160;
const MAX_CAPTION_CHARS = 360;
const MAX_LABEL_CHARS = 48;
const MAX_RAW_FIELD_CHARS = 1_600;
const BARE_DIRECTIVE = "::visual";
const DIRECTIVE_PREFIX = "::visual{";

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

function normalizeBlobHash(raw: string | undefined): BlobHash | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!isBlobHash(trimmed)) return null;
  return trimmed;
}

export function findBalancedDirectiveEnd(line: string, braceOpenIdx: number): number | null {
  let depth = 0;
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;

  for (let i = braceOpenIdx; i < line.length; i++) {
    const ch = line[i]!;
    if (quoteChar !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quoteChar) {
        quoteChar = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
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

export function parseDirectiveAttributes(
  body: string,
  options?: { readonly preserveNewlineEscapes?: ReadonlySet<string> },
): Record<string, string> {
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
    const quoteChar = body[i];
    if (quoteChar !== '"' && quoteChar !== "'") break;
    i++;

    const preserveNl = options?.preserveNewlineEscapes?.has(key) ?? false;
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
        if (next === '"' || next === "'" || next === "\\" || next === "{" || next === "}") {
          value += next;
        } else if (next === "n") {
          value += preserveNl ? "\n" : " ";
        } else if (next === "t") {
          value += " ";
        } else {
          value += next;
        }
        i += 2;
        continue;
      }
      if (ch === quoteChar) {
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

function splitPipeList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split("|").map((part) => part.trim());
}

function parseBooleanAttr(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes") return true;
  if (norm === "false" || norm === "0" || norm === "no") return false;
  return undefined;
}

function buildVisualDirective(inner: string): VisualDirective | null {
  const attrs = parseDirectiveAttributes(inner);
  const title = cleanText(attrs["title"], MAX_TITLE_CHARS);
  const caption = cleanText(attrs["caption"], MAX_CAPTION_CHARS);
  const poster = normalizeBlobHash(attrs["poster"]) ?? undefined;
  const loop = parseBooleanAttr(attrs["loop"]);
  const base = {
    ...(title !== undefined ? { title } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(poster !== undefined ? { poster } : {}),
    ...(loop !== undefined ? { loop } : {}),
  };

  // Mode 1: Side-by-side before/after comparison pair
  if (attrs["before"] !== undefined || attrs["after"] !== undefined) {
    const before = normalizeBlobHash(attrs["before"]);
    const after = normalizeBlobHash(attrs["after"]);
    if (!before || !after) return null;
    const beforeLabel = cleanText(attrs["beforelabel"] ?? attrs["before_label"], MAX_LABEL_CHARS);
    const afterLabel = cleanText(attrs["afterlabel"] ?? attrs["after_label"], MAX_LABEL_CHARS);
    return {
      mode: "compare",
      before,
      after,
      ...(beforeLabel !== undefined ? { beforeLabel } : {}),
      ...(afterLabel !== undefined ? { afterLabel } : {}),
      ...base,
    };
  }

  // Mode 2: Multi-image gallery
  if (attrs["blobs"] !== undefined) {
    const rawBlobs = splitPipeList(attrs["blobs"]);
    const rawLabels = splitPipeList(attrs["labels"]);
    const items: VisualGalleryItem[] = [];
    for (let i = 0; i < rawBlobs.length && items.length < MAX_VISUAL_GALLERY_ITEMS; i++) {
      const blob = normalizeBlobHash(rawBlobs[i]);
      if (!blob) return null;
      const label = cleanText(rawLabels[i], MAX_LABEL_CHARS);
      items.push({
        blob,
        ...(label !== undefined ? { label } : {}),
      });
    }
    if (items.length === 0) return null;
    if (items.length === 1) {
      const only = items[0]!;
      return {
        mode: "single",
        blob: only.blob,
        ...(only.label !== undefined ? { label: only.label } : {}),
        ...base,
      };
    }
    return {
      mode: "gallery",
      items,
      ...base,
    };
  }

  // Mode 3: Single visual proof image
  const blob = normalizeBlobHash(attrs["blob"]);
  if (!blob) return null;
  const label = cleanText(attrs["label"], MAX_LABEL_CHARS);
  return {
    mode: "single",
    blob,
    ...(label !== undefined ? { label } : {}),
    ...base,
  };
}

/** Returns all unique `BlobHash` references inside a parsed `VisualDirective`. */
export function listVisualDirectiveBlobs(directive: VisualDirective): BlobHash[] {
  const seen = new Set<BlobHash>();
  const out: BlobHash[] = [];
  const push = (hash: BlobHash | undefined) => {
    if (!hash || seen.has(hash)) return;
    seen.add(hash);
    out.push(hash);
  };
  if (directive.mode === "single") {
    push(directive.blob);
  } else if (directive.mode === "compare") {
    push(directive.before);
    push(directive.after);
  } else if (directive.items) {
    for (const item of directive.items) push(item.blob);
  }
  push(directive.poster);
  return out;
}

function visualDedupeKey(directive: VisualDirective): string {
  const blobs = listVisualDirectiveBlobs(directive).join(",");
  return `${directive.mode}|${blobs}|${directive.title ?? ""}`;
}

/**
 * Parses a single standalone `::visual{...}` line.
 * Returns `null` if the line is unbalanced, malformed, or contains invalid blob hashes.
 */
export function parseVisualDirectiveLine(line: string): VisualDirective | null {
  const trimmedStart = line.replace(/^[ \t]+/, "");
  if (!trimmedStart.startsWith(DIRECTIVE_PREFIX)) return null;
  const braceOpenIdx = DIRECTIVE_PREFIX.length - 1;
  const endIdx = findBalancedDirectiveEnd(trimmedStart, braceOpenIdx);
  if (endIdx === null) return null;
  if (trimmedStart.slice(endIdx).trim().length > 0) return null;
  const inner = trimmedStart.slice(braceOpenIdx + 1, endIdx - 1);
  return buildVisualDirective(inner);
}

/**
 * Parses and removes standalone and inline `::visual{...}` directives from assistant
 * Markdown while ignoring container-nested fenced code blocks (lists, blockquotes)
 * and single- or multi-line inline backtick code spans.
 */
export function parseVisualDirectives(markdown: string): ParsedVisualContent {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return { cleanMarkdown: markdown, visuals: [] };
  }

  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  const visuals: VisualDirective[] = [];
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
      const directive = parseVisualDirectiveLine(line);
      if (directive !== null) {
        removedAny = true;
        const key = visualDedupeKey(directive);
        if (!seen.has(key)) {
          seen.add(key);
          visuals.push(directive);
        }
        continue;
      }
    }

    const scanned = scanInlineDirectivesWithCodeState(
      line,
      openCodeTickLen,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildVisualDirective,
    );
    openCodeTickLen = scanned.openTickLen;
    if (scanned.matches.length > 0) {
      removedAny = true;
      for (const m of scanned.matches) {
        const key = visualDedupeKey(m.directive);
        if (!seen.has(key)) {
          seen.add(key);
          visuals.push(m.directive);
        }
      }
      keptLines.push(removeRangesFromLine(line, scanned.matches));
      continue;
    }

    keptLines.push(line);
  }

  if (!removedAny) {
    return { cleanMarkdown: markdown, visuals: [] };
  }

  const cleanMarkdown = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { cleanMarkdown, visuals };
}

/**
 * Counts every non-fenced, non-code-span `::visual{...}` directive occurrence in `markdown`
 * (including duplicates, for accurate virtualized transcript height estimation).
 */
export function countVisualDirectiveOccurrences(markdown: string): number {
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
      if (parseVisualDirectiveLine(line) !== null) {
        count++;
        continue;
      }
    }
    const scanned = scanInlineDirectivesWithCodeState(
      line,
      openCodeTickLen,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildVisualDirective,
    );
    openCodeTickLen = scanned.openTickLen;
    count += scanned.matches.length;
  }

  return count;
}

/**
 * Replaces standalone and inline `::visual{...}` directives in place while preserving
 * container-nested fenced code blocks and single-/multi-line inline backtick spans untouched.
 */
export function replaceVisualDirectives(
  markdown: string,
  replacer: (directive: VisualDirective, context: VisualDirectiveContext) => string,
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
      const directive = parseVisualDirectiveLine(line);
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
      buildVisualDirective,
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

/**
 * Strips a trailing incomplete `::visual{...` (or trailing bare `::visual`) directive
 * during live streaming while preserving container-nested fenced code blocks and
 * single-/multi-line inline backtick code spans untouched.
 */
export function stripTrailingIncompleteVisualDirective(streamingText: string): string {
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
