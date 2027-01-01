// Rich Markdown rendering with highlight.js, DOMPurify sanitization, copyable
// code fences, LRU caching, collapsible disclosures, diff highlighting,
// inline ::page cards, and lazy Mermaid diagram hydration.

import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import json from "highlight.js/lib/languages/json";
import markdownLang from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import { Marked } from "marked";
import { type DesignDirective, replaceDesignDirectives } from "./design-directive";
import {
  containsPotentialEntityId,
  type EntityPillResolver,
  entityPillCacheSalt,
  formatShortEntityLabel,
  renderEntityPillHtml,
  transformEntityPillsInHtml,
} from "./entity-pills";
import {
  decodeMermaidSource,
  getDocumentThemeMode,
  type MermaidThemeMode,
  mermaidThemeConfig,
  openMermaidLightbox,
  sanitizeMermaidSvgFragment,
} from "./mermaid-lightbox";
import { type PageDirective, replacePageDirectives } from "./page-directive";

hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("js", typescript);
hljs.registerLanguage("javascript", typescript);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("shell", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("css", css);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("rs", rust);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("patch", diff);
hljs.registerLanguage("md", markdownLang);
hljs.registerLanguage("markdown", markdownLang);

export interface MarkdownRenderOptions {
  readonly resolvePageTitle?: (id: string) => string | undefined;
  readonly resolveEntity?: EntityPillResolver;
  /** Rewrite inline Pitchfork entity IDs (`thr_`, `pg_`, `dsn_`, `top_`) to clickable pills. Defaults to true. */
  readonly entityPills?: boolean;
}

let defaultEntityResolver: EntityPillResolver | null = null;

/** Registers a host-level entity resolver used when callers omit `options.resolveEntity`. */
export function setDefaultEntityResolver(resolver: EntityPillResolver | null): void {
  defaultEntityResolver = resolver;
}

function effectiveEntityResolver(options?: MarkdownRenderOptions): EntityPillResolver | undefined {
  return options?.resolveEntity ?? defaultEntityResolver ?? undefined;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Splits highlight.js HTML into self-contained per-line HTML strings by reopening
 * any span tags that cross line breaks (block comments, template literals, etc.).
 */
function splitHighlightedLines(html: string): string[] {
  const rawLines = html.split("\n");
  const openTags: string[] = [];
  return rawLines.map((line) => {
    const prefix = openTags.join("");
    const tagRe = /<\/?span(?:\s+class="[^"]*")?>/g;
    let match = tagRe.exec(line);
    while (match !== null) {
      const tag = match[0];
      if (tag === "</span>") {
        openTags.pop();
      } else {
        openTags.push(tag);
      }
      match = tagRe.exec(line);
    }
    const suffix = "</span>".repeat(openTags.length);
    return `${prefix}${line}${suffix}`;
  });
}

/**
 * Renders unified diff / patch lines with per-line semantic classes while
 * keeping `+++`/`---` file headers muted instead of green/red.
 */
function renderDiffCodeLines(code: string): string {
  return code
    .split("\n")
    .map((line) => {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        const rest = escapeHtml(line.slice(1));
        return `<span class="md-diff-line md-diff-add"><span class="md-diff-sigil">+</span>${rest}</span>`;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        const rest = escapeHtml(line.slice(1));
        return `<span class="md-diff-line md-diff-remove"><span class="md-diff-sigil">-</span>${rest}</span>`;
      }
      if (line.startsWith("@@")) {
        return `<span class="md-diff-line md-diff-hunk">${escapeHtml(line)}</span>`;
      }
      if (
        line.startsWith("+++") ||
        line.startsWith("---") ||
        line.startsWith("diff --git") ||
        line.startsWith("index ")
      ) {
        return `<span class="md-diff-line md-diff-meta">${escapeHtml(line)}</span>`;
      }
      return `<span class="md-diff-line md-diff-ctx">${escapeHtml(line)}</span>`;
    })
    .join("\n");
}

/**
 * Highlights source code line-by-line using the registered highlight.js grammar,
 * falling back cleanly to HTML-escaped lines when the language is unknown.
 */
export function highlightCodeLines(code: string, language?: string): string[] {
  const cleanLang = (language ?? "").trim().toLowerCase();
  let html: string;
  if (cleanLang && hljs.getLanguage(cleanLang)) {
    try {
      html = hljs.highlight(code, { language: cleanLang, ignoreIllegals: true }).value;
      return splitHighlightedLines(html);
    } catch (err) {
      console.debug("highlightCodeLines failed:", err);
      // fall through to plain escaped lines
    }
  }
  return code.split("\n").map(escapeHtml);
}

export type TableStatusTone = "success" | "warning" | "danger";

export type CalloutKind = "note" | "tip" | "important" | "action" | "warning" | "caution";

export interface TableStatusMatch {
  readonly tone: TableStatusTone;
  readonly token: string;
  readonly detail: string;
  readonly exact: boolean;
}

const CALLOUT_LABELS: Readonly<Record<CalloutKind, string>> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  action: "Action",
  warning: "Warning",
  caution: "Caution",
};

const CALLOUT_HTML_RE =
  /^\s*<p>\s*\[!(NOTE|TIP|IMPORTANT|ACTION|WARNING|CAUTION)\](?:[ \t]*<br\s*\/?>[ \t]*|[ \t]*\r?\n|[ \t]+|(?=<\/p>))/i;

function parseCalloutHtml(html: string): {
  kind: CalloutKind;
  label: string;
  bodyHtml: string;
} | null {
  const match = CALLOUT_HTML_RE.exec(html);
  if (!match) return null;
  const kind = (match[1] ?? "").toLowerCase() as CalloutKind;
  const label = CALLOUT_LABELS[kind];
  if (!label) return null;
  const remainder = html.slice(match[0].length);
  const bodyHtml = remainder.startsWith("</p>")
    ? remainder.slice("</p>".length).trim()
    : `<p>${remainder}`.trim();
  return { kind, label, bodyHtml };
}

const EXACT_STATUS_TONES: Readonly<Record<string, TableStatusTone>> = {
  pass: "success",
  passed: "success",
  up: "success",
  ok: "success",
  live: "success",
  migrated: "success",
  healthy: "success",
  online: "success",
  green: "success",
  done: "success",
  verified: "success",
  fail: "danger",
  failed: "danger",
  down: "danger",
  error: "danger",
  off: "danger",
  offline: "danger",
  broken: "danger",
  crashed: "danger",
  red: "danger",
  rejected: "danger",
  denied: "danger",
  warn: "warning",
  warning: "warning",
  pending: "warning",
  "rate-limited": "warning",
  "rate limited": "warning",
  snoozed: "warning",
  degraded: "warning",
  queued: "warning",
  stale: "warning",
  paused: "warning",
  partial: "warning",
  slow: "warning",
  yellow: "warning",
  skipped: "warning",
};

const LEADING_STATUS_RE =
  /^(PASS|PASSED|UP|OK|LIVE|FAIL|FAILED|DOWN|ERROR|WARN|WARNING|PENDING|RATE-LIMITED)(?:([ \t]*(?:[:—–\-·,(/].*))|([ \t]+\d+[^\n]{0,24}))$/;

/**
 * Conservatively matches pure status table cells (exact status words or leading
 * uppercase status tokens followed by a separator or numeric code) so ordinary
 * prose cells are never falsely colored.
 */
export function matchTableStatusCell(rawText: string): TableStatusMatch | null {
  const normalized = rawText.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 48) return null;

  const exactTone = EXACT_STATUS_TONES[normalized.toLowerCase()];
  if (exactTone) {
    return { tone: exactTone, token: normalized, detail: "", exact: true };
  }

  const leading = LEADING_STATUS_RE.exec(normalized);
  if (leading) {
    const token = leading[1] as string;
    const detail = (leading[2] ?? leading[3] ?? "").trimStart();
    const tone = EXACT_STATUS_TONES[token.toLowerCase()];
    if (tone) {
      return { tone, token, detail, exact: false };
    }
  }

  return null;
}

/** Returns the semantic status tone for a table cell's plain text, or null if it is prose. */
export function classifyTableStatusCell(rawText: string): TableStatusTone | null {
  return matchTableStatusCell(rawText)?.tone ?? null;
}

function extractPlainStatusText(
  tokens: readonly {
    type: string;
    text?: string;
    tokens?: readonly { type: string; text?: string }[];
  }[],
): string | null {
  if (tokens.length === 0) return null;
  if (tokens.every((t) => t.type === "text" || t.type === "escape")) {
    return tokens.map((t) => t.text ?? "").join("");
  }
  if (
    tokens.length === 1 &&
    tokens[0]?.type === "strong" &&
    Array.isArray(tokens[0].tokens) &&
    tokens[0].tokens.every((t) => t.type === "text" || t.type === "escape")
  ) {
    return tokens[0].tokens.map((t) => t.text ?? "").join("");
  }
  return null;
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    blockquote({ tokens }) {
      const inner = this.parser.parse(tokens);
      const callout = parseCalloutHtml(inner);
      if (callout) {
        const body = callout.bodyHtml
          ? `<div class="md-callout-body">${callout.bodyHtml}</div>`
          : "";
        return `<div class="md-callout md-callout-${callout.kind}" data-callout="${callout.kind}" role="note"><div class="md-callout-title">${callout.label}</div>${body}</div>\n`;
      }
      return `<blockquote>\n${inner}</blockquote>\n`;
    },
    tablecell({ tokens, header, align }) {
      const tag = header ? "th" : "td";
      const alignAttr = align ? ` align="${align}"` : "";
      if (!header) {
        const plain = extractPlainStatusText(tokens);
        const status = plain ? matchTableStatusCell(plain) : null;
        if (status) {
          const badge = `<span class="md-status-badge md-status-${status.tone}">${escapeHtml(status.token)}</span>`;
          const detail = status.detail
            ? ` <span class="md-status-detail">${escapeHtml(status.detail)}</span>`
            : "";
          return `<td${alignAttr} data-status-tone="${status.tone}">${badge}${detail}</td>\n`;
        }
      }
      const content = this.parser.parseInline(tokens);
      return `<${tag}${alignAttr}>${content}</${tag}>\n`;
    },
    code({ text, lang }) {
      const cleanLang = (lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (cleanLang === "mermaid") {
        return `<div class="md-mermaid" data-mermaid="${encodeURIComponent(text)}"><pre class="md-mermaid-src"><code>${escapeHtml(text)}</code></pre></div>`;
      }
      const label = cleanLang || "code";
      if (cleanLang === "diff" || cleanLang === "patch") {
        const diffHtml = renderDiffCodeLines(text);
        return `<div class="md-code-block md-code-diff"><div class="md-code-head"><span class="md-code-lang">${escapeHtml(label)}</span><button type="button" class="md-code-copy" data-copy="${encodeURIComponent(text)}" title="Copy code">Copy</button></div><pre class="md-diff-pre"><code class="hljs language-${escapeHtml(label)}">${diffHtml}</code></pre></div>`;
      }
      let highlighted = escapeHtml(text);
      if (cleanLang && hljs.getLanguage(cleanLang)) {
        try {
          highlighted = hljs.highlight(text, { language: cleanLang, ignoreIllegals: true }).value;
        } catch {
          highlighted = escapeHtml(text);
        }
      }
      return `<div class="md-code-block"><div class="md-code-head"><span class="md-code-lang">${escapeHtml(label)}</span><button type="button" class="md-code-copy" data-copy="${encodeURIComponent(text)}" title="Copy code">Copy</button></div><pre><code class="hljs language-${escapeHtml(label)}">${highlighted}</code></pre></div>`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const rawHref = (href ?? "").trim();
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      if (/^file:/i.test(rawHref)) {
        const fileTitle = title
          ? ` title="${escapeHtml(title)}"`
          : ` title="Local file: ${escapeHtml(rawHref)}"`;
        return `<a href="#" class="md-file-link" data-file-href="${escapeHtml(rawHref)}"${fileTitle}>${text}</a>`;
      }
      if (/^https?:/i.test(rawHref)) {
        return `<a href="${escapeHtml(rawHref)}" class="md-ext-link" target="_blank" rel="noopener noreferrer"${titleAttr}>${text}</a>`;
      }
      if (/^mailto:/i.test(rawHref)) {
        return `<a href="${escapeHtml(rawHref)}"${titleAttr}>${text}</a>`;
      }
      if (rawHref.startsWith("#")) {
        return `<a href="${escapeHtml(rawHref)}"${titleAttr}>${text}</a>`;
      }
      return `<a href="#"${titleAttr}>${text}</a>`;
    },
  },
});

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const DETAILS_OPEN_TAG_RE = /^[ \t]*<details(\s+[^>]*)?>/i;
const DETAILS_CLOSE_TAG_RE = /<\/details\s*>/i;
const DETAILS_OPEN_ATTR_RE = /(?:^|\s)open(?:\s|=|$)/i;
const SUMMARY_RE = /<summary(?:\s+[^>]*)?>([\s\S]*?)<\/summary\s*>/i;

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

function makeRichPlaceholders(source: string): {
  blockPrefix: string;
  inlinePrefix: string;
  blockSlots: string[];
  inlineSlots: string[];
  placeBlock: (html: string) => string;
  placeInline: (html: string) => string;
} {
  let blockPrefix = "PFRICHBLOCKTOKEN";
  while (source.includes(blockPrefix)) {
    blockPrefix += "X";
  }
  let inlinePrefix = "PFRICHINLINETOKEN";
  while (source.includes(inlinePrefix)) {
    inlinePrefix += "X";
  }
  const blockSlots: string[] = [];
  const inlineSlots: string[] = [];
  return {
    blockPrefix,
    inlinePrefix,
    blockSlots,
    inlineSlots,
    placeBlock: (html: string) => {
      const id = blockSlots.length;
      blockSlots.push(html);
      return `${blockPrefix}${id}END`;
    },
    placeInline: (html: string) => {
      const id = inlineSlots.length;
      inlineSlots.push(html);
      return `${inlinePrefix}${id}END`;
    },
  };
}

function resolveDirectiveEntityTitle(
  kind: "page" | "design",
  id: string,
  options?: MarkdownRenderOptions,
): string | undefined {
  if (kind === "page") {
    const fromOption = options?.resolvePageTitle?.(id);
    if (fromOption) return fromOption;
  }
  const resolved = effectiveEntityResolver(options)?.(kind, id);
  return resolved?.resolved ? resolved.label : undefined;
}

function renderPagePillHtml(directive: PageDirective, options?: MarkdownRenderOptions): string {
  const explicitTitle = directive.title;
  const resolvedTitle = explicitTitle ?? resolveDirectiveEntityTitle("page", directive.id, options);
  const label = resolvedTitle || formatShortEntityLabel("page", directive.id);
  const tooltipBase = resolvedTitle
    ? directive.subtitle
      ? `${resolvedTitle} — ${directive.subtitle}`
      : resolvedTitle
    : label;
  return renderEntityPillHtml({
    kind: "page",
    id: directive.id,
    label,
    title: `${tooltipBase} (${directive.id})`,
    resolved: Boolean(resolvedTitle),
    ...(explicitTitle ? { explicitTitle: true } : {}),
  });
}

function renderDesignPillHtml(directive: DesignDirective, options?: MarkdownRenderOptions): string {
  const explicitTitle = directive.title;
  const resolvedTitle =
    explicitTitle ?? resolveDirectiveEntityTitle("design", directive.id, options);
  const label = resolvedTitle || formatShortEntityLabel("design", directive.id);
  const tooltipParts = [resolvedTitle || label];
  if (directive.screen) tooltipParts.push(directive.screen);
  if (resolvedTitle && directive.subtitle) tooltipParts.push(directive.subtitle);
  return renderEntityPillHtml({
    kind: "design",
    id: directive.id,
    label,
    title: `${tooltipParts.join(" · ")} (${directive.id})`,
    resolved: Boolean(resolvedTitle),
    ...(directive.screen ? { screen: directive.screen } : {}),
    ...(explicitTitle ? { explicitTitle: true } : {}),
  });
}

function renderPageCardHtml(directive: PageDirective, options?: MarkdownRenderOptions): string {
  const liveTitle = directive.title ?? options?.resolvePageTitle?.(directive.id);
  const displayTitle = liveTitle || directive.id;
  const titleAttr = directive.title ? ` data-page-title="${escapeHtml(directive.title)}"` : "";
  const subtitleAttr = directive.subtitle
    ? ` data-page-subtitle="${escapeHtml(directive.subtitle)}"`
    : "";
  const subtitleHtml = directive.subtitle
    ? `<span class="md-page-card-subtitle">${escapeHtml(directive.subtitle)}</span>`
    : "";
  return `<button type="button" class="md-page-card" data-page-id="${escapeHtml(directive.id)}"${titleAttr}${subtitleAttr} title="Open page in Workbench"><span class="md-page-card-icon" aria-hidden="true"></span><span class="md-page-card-content"><span class="md-page-card-title">${escapeHtml(displayTitle)}</span>${subtitleHtml}</span><span class="md-page-card-open" aria-hidden="true">›</span></button>`;
}

function renderDetailsBlockHtml(rawChunk: string, options?: MarkdownRenderOptions): string {
  const openMatch = DETAILS_OPEN_TAG_RE.exec(rawChunk);
  const openAttr = openMatch?.[1] && DETAILS_OPEN_ATTR_RE.test(openMatch[1]) ? " open" : "";
  let inner = rawChunk.replace(DETAILS_OPEN_TAG_RE, "");
  const closeIdx = inner.toLowerCase().lastIndexOf("</details");
  if (closeIdx !== -1) {
    inner = inner.slice(0, closeIdx);
  }
  const summaryMatch = SUMMARY_RE.exec(inner);
  let summaryText = "Details";
  let bodyMd = inner;
  if (summaryMatch) {
    summaryText = (summaryMatch[1] ?? "").trim() || "Details";
    bodyMd =
      inner.slice(0, summaryMatch.index) + inner.slice(summaryMatch.index + summaryMatch[0].length);
  }
  const inlineSummary = marked.parseInline(summaryText, { async: false });
  const summaryHtml = typeof inlineSummary === "string" ? inlineSummary : escapeHtml(summaryText);
  const trimmedBody = bodyMd.trim();
  const bodyHtml = trimmedBody ? parseMarkdownWithRichBlocks(trimmedBody, options) : "";
  return `<details class="md-details"${openAttr}><summary class="md-details-summary">${summaryHtml}</summary><div class="md-details-body">${bodyHtml}</div></details>`;
}

function extractDetailsBlocks(
  source: string,
  place: (html: string) => string,
  options?: MarkdownRenderOptions,
): string {
  if (!/<details[\s>]/i.test(source)) return source;

  const lines = source.split(/\r?\n/);
  const outLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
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
      const marker = fenceMatch[1] ?? "";
      fenceChar = marker[0] ?? null;
      fenceLen = marker.length;
      outLines.push(line);
      continue;
    }

    if (DETAILS_OPEN_TAG_RE.test(line)) {
      const collected: string[] = [line];
      let depth = 1;
      let innerFenceChar: string | null = null;
      let innerFenceLen = 0;
      if (DETAILS_CLOSE_TAG_RE.test(line)) {
        depth = 0;
      }
      while (depth > 0 && i + 1 < lines.length) {
        i++;
        const nextLine = lines[i] ?? "";
        collected.push(nextLine);
        if (innerFenceChar !== null) {
          if (isFenceCloser(nextLine, innerFenceChar, innerFenceLen)) {
            innerFenceChar = null;
            innerFenceLen = 0;
          }
          continue;
        }
        const innerFence = FENCE_OPEN_RE.exec(nextLine);
        if (innerFence) {
          const marker = innerFence[1] ?? "";
          innerFenceChar = marker[0] ?? null;
          innerFenceLen = marker.length;
          continue;
        }
        if (DETAILS_OPEN_TAG_RE.test(nextLine)) depth++;
        if (DETAILS_CLOSE_TAG_RE.test(nextLine)) depth--;
      }
      const token = place(renderDetailsBlockHtml(collected.join("\n"), options));
      outLines.push("", token, "");
      continue;
    }

    outLines.push(line);
  }

  return outLines.join("\n");
}

function parseMarkdownWithRichBlocks(source: string, options?: MarkdownRenderOptions): string {
  const { blockPrefix, inlinePrefix, blockSlots, inlineSlots, placeBlock, placeInline } =
    makeRichPlaceholders(source);

  let preprocessed = extractDetailsBlocks(source, placeBlock, options);
  if (preprocessed.includes("::page{")) {
    preprocessed = replacePageDirectives(preprocessed, (directive, ctx) =>
      ctx.inline
        ? placeInline(renderPagePillHtml(directive, options))
        : `\n\n${placeBlock(renderPageCardHtml(directive, options))}\n\n`,
    );
  }
  if (preprocessed.includes("::design{")) {
    preprocessed = replaceDesignDirectives(preprocessed, (directive, ctx) =>
      ctx.inline ? placeInline(renderDesignPillHtml(directive, options)) : ctx.raw,
    );
  }

  const raw = marked.parse(preprocessed, { async: false });
  let html = typeof raw === "string" ? raw : "";

  if (blockSlots.length > 0) {
    const wrappedBlockRe = new RegExp(`<p>\\s*(${blockPrefix}(\\d+)END)\\s*<\\/p>`, "g");
    const bareBlockRe = new RegExp(`${blockPrefix}(\\d+)END`, "g");
    html = html.replace(wrappedBlockRe, (_m, _tok, idxStr) => {
      const idx = Number(idxStr);
      return blockSlots[idx] ?? "";
    });
    // Fallback if a block placeholder stayed unwrapped.
    html = html.replace(bareBlockRe, (_m, idxStr) => {
      const idx = Number(idxStr);
      return blockSlots[idx] ?? "";
    });
  }

  if (inlineSlots.length > 0) {
    const inlineRe = new RegExp(`${inlinePrefix}(\\d+)END`, "g");
    html = html.replace(inlineRe, (_m, idxStr) => {
      const idx = Number(idxStr);
      return inlineSlots[idx] ?? "";
    });
  }

  if (options?.entityPills !== false && containsPotentialEntityId(html)) {
    html = transformEntityPillsInHtml(html, effectiveEntityResolver(options));
  }

  return html;
}

const MD_CACHE_MAX = 1500;
const MD_CACHE_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB total cached HTML + source bytes
const MD_ENTRY_MAX_BYTES = 512 * 1024;

interface BoundedLru {
  readonly map: Map<string, { val: string; bytes: number }>;
  bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
}

function createBoundedLru(maxEntries: number, maxBytes: number, maxEntryBytes: number): BoundedLru {
  return { map: new Map(), bytes: 0, maxEntries, maxBytes, maxEntryBytes };
}

function entryByteSize(key: string, val: string): number {
  return (key.length + val.length) * 2;
}

function boundedLruGet(cache: BoundedLru, key: string): string | undefined {
  const entry = cache.map.get(key);
  if (!entry) return undefined;
  cache.map.delete(key);
  cache.map.set(key, entry);
  return entry.val;
}

function boundedLruSet(cache: BoundedLru, key: string, val: string): void {
  const bytes = entryByteSize(key, val);
  if (bytes > cache.maxEntryBytes) return;
  const existing = cache.map.get(key);
  if (existing) {
    cache.bytes -= existing.bytes;
    cache.map.delete(key);
  }
  while (
    cache.map.size > 0 &&
    (cache.map.size >= cache.maxEntries || cache.bytes + bytes > cache.maxBytes)
  ) {
    const oldestKey = cache.map.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.map.get(oldestKey);
    if (oldest) cache.bytes -= oldest.bytes;
    cache.map.delete(oldestKey);
  }
  cache.map.set(key, { val, bytes });
  cache.bytes += bytes;
}

const mdCache = createBoundedLru(MD_CACHE_MAX, MD_CACHE_MAX_BYTES, MD_ENTRY_MAX_BYTES);

/** Parses Markdown into raw HTML prior to DOMPurify sanitization (useful for Node tests). */
export function parseMarkdownToHtml(source: string, options?: MarkdownRenderOptions): string {
  if (!source) return "";
  return parseMarkdownWithRichBlocks(source, options);
}

function parseAndSanitize(source: string, options?: MarkdownRenderOptions): string {
  return DOMPurify.sanitize(parseMarkdownToHtml(source, options), {
    ADD_ATTR: [
      "target",
      "rel",
      "open",
      "type",
      "data-copy",
      "data-mermaid",
      "data-file-href",
      "data-callout",
      "data-status-tone",
      "data-page-id",
      "data-page-title",
      "data-page-subtitle",
      "data-entity-kind",
      "data-entity-id",
      "data-entity-resolved",
      "data-entity-icon",
      "data-entity-status",
      "data-entity-title-explicit",
      "data-design-screen",
      "role",
      "align",
      "aria-hidden",
    ],
  });
}

function buildCacheKey(source: string, options?: MarkdownRenderOptions): string {
  const salts: string[] = [];
  if (options?.resolvePageTitle && source.includes("::page{")) {
    replacePageDirectives(source, (directive) => {
      if (!directive.title) {
        const resolved = options.resolvePageTitle?.(directive.id) ?? "";
        salts.push(`p:${directive.id}=${resolved}`);
      }
      return "";
    });
  }
  if (source.includes("::design{")) {
    const resolver = effectiveEntityResolver(options);
    if (resolver) {
      replaceDesignDirectives(source, (directive, ctx) => {
        if (ctx.inline && !directive.title) {
          const resolved = resolver("design", directive.id);
          salts.push(`d:${directive.id}=${resolved?.resolved ? resolved.label : ""}`);
        }
        return "";
      });
    }
  }
  if (options?.entityPills !== false && containsPotentialEntityId(source)) {
    const entitySalt = entityPillCacheSalt(source, effectiveEntityResolver(options));
    if (entitySalt) salts.push(entitySalt);
  }
  return salts.length > 0 ? `${source}\u0000${salts.join("\u0001")}` : source;
}

/** Exposes current Markdown cache entry count and byte footprint for tests/diagnostics. */
export function markdownCacheStats(): { entries: number; bytes: number; maxBytes: number } {
  return { entries: mdCache.map.size, bytes: mdCache.bytes, maxBytes: mdCache.maxBytes };
}

/**
 * Renders Markdown to DOMPurify-sanitized HTML with a byte- and entry-bounded LRU cache
 * so switching branches or scrolling virtualized rows never re-highlights historical blocks.
 */
export function renderMarkdown(source: string, options?: MarkdownRenderOptions): string {
  if (!source) return "";
  const cacheKey = buildCacheKey(source, options);
  const cached = boundedLruGet(mdCache, cacheKey);
  if (cached !== undefined) return cached;
  const sanitized = parseAndSanitize(source, options);
  boundedLruSet(mdCache, cacheKey, sanitized);
  return sanitized;
}

/**
 * Splits streaming Markdown into stable completed blocks (which hit the LRU cache
 * in O(1)) plus one small trailing active block parsed without polluting the cache,
 * avoiding both O(L^2) re-parsing and cache churn on mutating stream tails.
 */
export function renderStreamingMarkdown(source: string, options?: MarkdownRenderOptions): string {
  if (!source) return "";
  if (source.length < 400 || /<details[\s>]/i.test(source)) {
    return parseAndSanitize(source, options);
  }
  const blocks: string[] = [];
  let inFence = false;
  let start = 0;
  const lines = source.split("\n");
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*```/.test(line)) inFence = !inFence;
    const nextOffset = offset + line.length + 1;
    if (!inFence && line.trim() === "" && nextOffset > start + 2) {
      blocks.push(source.slice(start, nextOffset));
      start = nextOffset;
    }
    offset = nextOffset;
  }
  if (start < source.length) blocks.push(source.slice(start));
  if (blocks.length <= 1) return parseAndSanitize(source, options);
  let out = "";
  for (let i = 0; i < blocks.length - 1; i++) {
    out += renderMarkdown(blocks[i] ?? "", options);
  }
  out += parseAndSanitize(blocks[blocks.length - 1] ?? "", options);
  return out;
}

const SVG_CACHE_MAX = 200;
const SVG_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const mermaidSvgCache = createBoundedLru(SVG_CACHE_MAX, SVG_CACHE_MAX_BYTES, 1024 * 1024);
let mermaidLastMode: MermaidThemeMode | null = null;
let mermaidCounter = 0;
let mermaidRenderChain: Promise<void> = Promise.resolve();

export interface MermaidRenderResult {
  readonly svg: string | null;
  readonly mode: MermaidThemeMode;
  readonly error?: string;
}

/**
 * Renders Mermaid source into a DOMPurify-sanitized SVG using the single shared
 * monochrome Studio Dark/Light theme config, LRU cache, and serialized render queue.
 */
export function renderMermaidSvg(
  code: string,
  requestedMode?: MermaidThemeMode,
): Promise<MermaidRenderResult> {
  const mode = requestedMode ?? getDocumentThemeMode();
  if (!code.trim()) {
    return Promise.resolve({ svg: null, mode, error: "Empty diagram" });
  }
  const cacheKey = `${mode}:${code}`;
  const cachedSvg = boundedLruGet(mermaidSvgCache, cacheKey);
  if (cachedSvg) {
    return Promise.resolve({ svg: cachedSvg, mode });
  }

  let resolveResult!: (res: MermaidRenderResult) => void;
  const resultPromise = new Promise<MermaidRenderResult>((resolve) => {
    resolveResult = resolve;
  });

  mermaidRenderChain = mermaidRenderChain
    .catch(() => undefined)
    .then(async () => {
      const hitAfterWait = boundedLruGet(mermaidSvgCache, cacheKey);
      if (hitAfterWait) {
        resolveResult({ svg: hitAfterWait, mode });
        return;
      }
      const id = `pf-mmd-${++mermaidCounter}`;
      try {
        const mermaid = (await import("mermaid")).default;
        if (mermaidLastMode !== mode) {
          const cfg = mermaidThemeConfig(mode);
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: cfg.theme,
            themeVariables: cfg.themeVariables,
          });
          mermaidLastMode = mode;
        }
        const { svg } = await mermaid.render(id, code);
        const clean = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true } });
        if (!clean.includes("<svg")) {
          resolveResult({ svg: null, mode, error: "Diagram did not produce SVG output" });
          return;
        }
        boundedLruSet(mermaidSvgCache, cacheKey, clean);
        resolveResult({ svg: clean, mode });
      } catch (err) {
        if (typeof document !== "undefined") {
          document.getElementById(`d${id}`)?.remove();
          document.getElementById(id)?.remove();
        }
        resolveResult({
          svg: null,
          mode,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });

  return resultPromise;
}

function mountRenderedMermaidBlock(
  block: HTMLElement,
  svg: string,
  source: string,
  mode: MermaidThemeMode,
): void {
  const fragment = sanitizeMermaidSvgFragment(svg);
  if (!fragment) return;

  block.dataset.rendered = "1";
  block.dataset.mode = mode;

  const svgWrap = document.createElement("div");
  svgWrap.className = "md-mermaid-svg";
  svgWrap.appendChild(fragment);

  const zoomBtn = document.createElement("button");
  zoomBtn.type = "button";
  zoomBtn.className = "md-mermaid-zoom";
  zoomBtn.setAttribute("aria-label", "Zoom diagram");
  zoomBtn.title = "Inspect diagram";
  zoomBtn.textContent = "Zoom";

  const open = () => openMermaidLightbox({ svg, source, mode, triggerElement: block });
  zoomBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    open();
  });
  svgWrap.addEventListener("click", open);

  block.replaceChildren(svgWrap, zoomBtn);
}

export async function hydrateMermaid(container: HTMLElement): Promise<void> {
  const blocks = [...container.querySelectorAll<HTMLElement>(".md-mermaid[data-mermaid]")];
  if (!blocks.length) return;
  const mode = getDocumentThemeMode();

  for (const block of blocks) {
    if (!block.isConnected) continue;
    if (block.dataset.rendered === "1" && block.dataset.mode === mode) continue;
    const code = decodeMermaidSource(block.dataset.mermaid);
    if (!code.trim()) continue;
    const res = await renderMermaidSvg(code, mode);
    // Skip stale writes if the block disconnected or document theme changed mid-render.
    if (!res.svg || !block.isConnected || getDocumentThemeMode() !== mode) continue;
    mountRenderedMermaidBlock(block, res.svg, code, mode);
  }
}
