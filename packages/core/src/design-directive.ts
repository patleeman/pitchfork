import {
  findTrailingIncompleteDirectiveColumn,
  removeRangesFromLine,
  replaceRangesOnLine,
  scanInlineDirectives,
} from "./directive-scan.js";

export interface DesignDirective {
  readonly id: string;
  readonly screen?: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly height?: number;
}

export interface DesignDirectiveContext {
  readonly inline: boolean;
  readonly raw: string;
}

export interface ParsedDesignContent {
  readonly cleanMarkdown: string;
  readonly designs: readonly DesignDirective[];
}

export interface WrapSandboxedHtmlOptions {
  readonly title?: string;
}

export const DEFAULT_DESIGN_EMBED_HEIGHT = 420;
export const MIN_DESIGN_EMBED_HEIGHT = 160;
export const MAX_DESIGN_EMBED_HEIGHT = 720;

export const SANDBOX_HTML_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

const MAX_ID_CHARS = 120;
const MAX_SCREEN_CHARS = 120;
const MAX_TITLE_CHARS = 160;
const MAX_SUBTITLE_CHARS = 240;
const MAX_RAW_FIELD_CHARS = 1_200;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const BARE_DIRECTIVE = "::design";
const DIRECTIVE_PREFIX = "::design{";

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

function parseClampedHeight(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(raw);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(MAX_DESIGN_EMBED_HEIGHT, Math.max(MIN_DESIGN_EMBED_HEIGHT, Math.round(value)));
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
    const quoteChar = body[i];
    if (quoteChar !== '"' && quoteChar !== "'") break;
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
        if (
          next === quoteChar ||
          next === '"' ||
          next === "'" ||
          next === "\\" ||
          next === "{" ||
          next === "}"
        ) {
          value += next;
        } else if (next === "n" || next === "t") {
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

function buildDesignDirective(inner: string): DesignDirective | null {
  const attrs = parseDirectiveAttributes(inner);
  const id = cleanText(attrs["id"], MAX_ID_CHARS);
  if (!id) return null;
  const screen = cleanText(attrs["screen"], MAX_SCREEN_CHARS);
  const title = cleanText(attrs["title"], MAX_TITLE_CHARS);
  const subtitle = cleanText(attrs["subtitle"], MAX_SUBTITLE_CHARS);
  const height = parseClampedHeight(attrs["height"]);
  return {
    id,
    ...(screen !== undefined ? { screen } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/**
 * Parses a single standalone `::design{id="dsn_..." screen="..." title="..." subtitle="..." height="420"}` line.
 * Supports double or single quotes and escaped characters. Returns `null` if malformed or missing `id`.
 */
export function parseDesignDirectiveLine(line: string): DesignDirective | null {
  const trimmedStart = line.replace(/^[ \t]+/, "");
  if (!trimmedStart.startsWith(DIRECTIVE_PREFIX)) return null;
  const braceOpenIdx = DIRECTIVE_PREFIX.length - 1;
  const endIdx = findBalancedDirectiveEnd(trimmedStart, braceOpenIdx);
  if (endIdx === null) return null;
  if (trimmedStart.slice(endIdx).trim().length > 0) return null;
  const inner = trimmedStart.slice(braceOpenIdx + 1, endIdx - 1);
  return buildDesignDirective(inner);
}

/**
 * Parses and removes standalone and inline `::design{...}` directives from Markdown
 * while preserving fenced code blocks and inline backticks untouched.
 */
export function parseDesignDirectives(markdown: string): ParsedDesignContent {
  if (!markdown || !markdown.includes(DIRECTIVE_PREFIX)) {
    return { cleanMarkdown: markdown, designs: [] };
  }

  const lines = markdown.split(/\r?\n/);
  const keptLines: string[] = [];
  const designs: DesignDirective[] = [];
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

    const directive = parseDesignDirectiveLine(line);
    if (directive !== null) {
      removedAny = true;
      const key = `${directive.id}\u0000${directive.screen ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        designs.push(directive);
      }
      continue;
    }

    const inlineMatches = scanInlineDirectives(
      line,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildDesignDirective,
    );
    if (inlineMatches.length > 0) {
      removedAny = true;
      for (const m of inlineMatches) {
        const key = `${m.directive.id}\u0000${m.directive.screen ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          designs.push(m.directive);
        }
      }
      keptLines.push(removeRangesFromLine(line, inlineMatches));
      continue;
    }

    keptLines.push(line);
  }

  if (!removedAny) {
    return { cleanMarkdown: markdown, designs: [] };
  }

  const cleanMarkdown = keptLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  return { cleanMarkdown, designs };
}

/**
 * Replaces standalone and inline `::design{...}` directives in place while preserving
 * fenced code blocks and inline backtick code spans untouched. Passes `{ inline, raw }`
 * as the second replacer argument (backwards-compatible with 1-arg callers).
 */
export function replaceDesignDirectives(
  markdown: string,
  replacer: (directive: DesignDirective, context: DesignDirectiveContext) => string,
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

    const directive = parseDesignDirectiveLine(line);
    if (directive !== null) {
      changed = true;
      outLines.push(replacer(directive, { inline: false, raw: line }));
      continue;
    }

    const inlineMatches = scanInlineDirectives(
      line,
      DIRECTIVE_PREFIX,
      findBalancedDirectiveEnd,
      buildDesignDirective,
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
 * Strips a trailing incomplete `::design{...` (or trailing bare `::design`) standalone or inline
 * directive during live streaming so partial directive syntax never flashes to the user.
 * Fenced code blocks and inline backtick code spans are preserved untouched.
 */
export function stripTrailingIncompleteDesignDirective(streamingText: string): string {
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

function escapeHtmlAttr(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Strips `<meta http-equiv="Content-Security-Policy" ...>` and `<base ...>` tags
 * while respecting quoted attribute values so embedded HTML cannot weaken CSP
 * or redirect relative URLs.
 */
function stripUntrustedPolicyTags(html: string): string {
  let out = "";
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    // Preserve HTML comments intact
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, endComment + 3);
      i = endComment + 3;
      continue;
    }

    // Match opening tag name
    const nameMatch = /^<(meta|base)(?=[\s/>])/i.exec(html.slice(lt));
    if (!nameMatch) {
      out += "<";
      i = lt + 1;
      continue;
    }

    const tagName = nameMatch[1]!.toLowerCase();
    // Advance to matching `>`, respecting quoted attribute values
    let j = lt + nameMatch[0].length;
    let quote: string | null = null;
    while (j < len) {
      const ch = html[j]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        j++;
        break;
      }
      j++;
    }

    const rawTag = html.slice(lt, j);
    if (tagName === "base") {
      i = j;
      continue;
    }

    // Strip meta tag only when it defines Content-Security-Policy
    if (
      /\bhttp-equiv\s*=\s*(?:"\s*content-security-policy\s*"|'\s*content-security-policy\s*'|content-security-policy(?=[\s/>]))/i.test(
        rawTag,
      )
    ) {
      i = j;
      continue;
    }

    out += rawTag;
    i = j;
  }

  return out;
}

/**
 * Wraps untrusted HTML (full document or fragment) with a strict sandbox CSP meta tag.
 * Any existing CSP `<meta>` or `<base>` tags are stripped before injection.
 */
export function wrapSandboxedHtmlEmbed(
  rawHtml: string,
  options?: WrapSandboxedHtmlOptions,
): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_HTML_CSP}">`;
  const cleaned = stripUntrustedPolicyTags(rawHtml ?? "");
  const isFullDocument = /<!doctype\b|<html[\s>]/i.test(cleaned);

  if (isFullDocument) {
    const headRe = /<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/i;
    const headMatch = headRe.exec(cleaned);
    if (headMatch) {
      const insertAt = headMatch.index + headMatch[0].length;
      return `${cleaned.slice(0, insertAt)}\n${cspMeta}${cleaned.slice(insertAt)}`;
    }

    const htmlTagRe = /<html(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/i;
    const htmlMatch = htmlTagRe.exec(cleaned);
    if (htmlMatch) {
      const insertAt = htmlMatch.index + htmlMatch[0].length;
      return `${cleaned.slice(0, insertAt)}\n<head>${cspMeta}</head>${cleaned.slice(insertAt)}`;
    }

    const doctypeRe = /<!doctype\b[^>]*>/i;
    const doctypeMatch = doctypeRe.exec(cleaned);
    if (doctypeMatch) {
      const insertAt = doctypeMatch.index + doctypeMatch[0].length;
      return `${cleaned.slice(0, insertAt)}\n<head>${cspMeta}</head>${cleaned.slice(insertAt)}`;
    }

    return `${cspMeta}\n${cleaned}`;
  }

  const title = options?.title ? escapeHtmlAttr(options.title) : "Embedded Preview";
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    cspMeta,
    `<title>${title}</title>`,
    '<style>*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;background:#111214;color:#e6e8ec;font:14px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}body{padding:14px}</style>',
    "</head>",
    "<body>",
    cleaned,
    "</body>",
    "</html>",
  ].join("\n");
}
