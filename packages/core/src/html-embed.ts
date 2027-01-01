import { type AudioDirective, parseAudioDirectiveLine } from "./audio-directive.js";
import { type DesignDirective, parseDesignDirectiveLine } from "./design-directive.js";
import {
  advanceInlineCodeSpanOnLine,
  evaluateContainerFenceLine,
  type MarkdownFenceState,
  parseContainerFenceOpen,
  scanInlineDirectivesWithCodeState,
} from "./directive-scan.js";
import {
  findBalancedDirectiveEnd,
  parseVisualDirectiveLine,
  type VisualDirective,
} from "./visual-directive.js";

export const HTML_EMBED_LANG_RE = /^(?:html-embed|html-preview)$/i;

export type HtmlEmbedSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "design"; readonly directive: DesignDirective }
  | { readonly kind: "visual"; readonly directive: VisualDirective }
  | { readonly kind: "audio"; readonly directive: AudioDirective }
  | {
      readonly kind: "html-embed";
      readonly code: string;
      readonly lang: string;
      readonly lineCount: number;
    }
  | { readonly kind: "html-embed-streaming"; readonly lang: string };

export interface SplitHtmlEmbedSegmentsOptions {
  /** Emit `html-embed-streaming` placeholders for unclosed `html-embed`/`html-preview` fences. */
  readonly streaming?: boolean;
  /** Split standalone `::design{...}` directive lines into `design` segments. Defaults to `true`. */
  readonly parseDesignDirectives?: boolean;
  /** Split standalone `::visual{...}` directive lines into `visual` segments. Defaults to `true`. */
  readonly parseVisualDirectives?: boolean;
  /** Split standalone `::audio{...}` directive lines into `audio` segments. Defaults to `true`. */
  readonly parseAudioDirectives?: boolean;
}

const HTML_EMBED_HINT_RE = /html-(?:embed|preview)/i;
const DETAILS_OPEN_RE = /^[ \t]*<details(?:\s+[^>]*)?>/i;
const DETAILS_CLOSE_RE = /<\/details\s*>/i;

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

/** Removes inline backtick code spans (including multi-backtick spans) before tag scanning. */
export function stripInlineCodeSpans(line: string): string {
  if (!line.includes("`")) return line;
  let out = "";
  let i = 0;
  const len = line.length;

  while (i < len) {
    if (line[i] === "`" && (i === 0 || line[i - 1] !== "\\")) {
      let tickLen = 0;
      while (i + tickLen < len && line[i + tickLen] === "`") tickLen++;
      let closeIdx = -1;
      let j = i + tickLen;
      while (j < len) {
        if (line[j] === "`") {
          let runLen = 0;
          while (j + runLen < len && line[j + runLen] === "`") runLen++;
          if (runLen === tickLen) {
            closeIdx = j;
            break;
          }
          j += runLen;
          continue;
        }
        j++;
      }
      if (closeIdx !== -1) {
        i = closeIdx + tickLen;
        continue;
      }
      out += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += line[i];
    i++;
  }

  return out;
}

/**
 * Splits assistant Markdown into alternating prose segments, optional standalone `::design{...}`
 * live embed directives, and fenced `html-embed` / `html-preview` interactive HTML blocks.
 * Code blocks with other languages and `<details>` blocks stay intact inside markdown segments.
 */
export function splitHtmlEmbedSegments(
  source: string,
  options?: SplitHtmlEmbedSegmentsOptions,
): HtmlEmbedSegment[] {
  if (!source) return [];
  const parseDesigns = options?.parseDesignDirectives !== false;
  const parseVisuals = options?.parseVisualDirectives !== false;
  const parseAudios = options?.parseAudioDirectives !== false;
  if (
    (!parseDesigns || !source.includes("::design{")) &&
    (!parseVisuals || !source.includes("::visual{")) &&
    (!parseAudios || !source.includes("::audio{")) &&
    !HTML_EMBED_HINT_RE.test(source)
  ) {
    return [{ kind: "markdown", text: source }];
  }

  const streaming = options?.streaming === true;
  const lines = source.split(/\r?\n/);
  const segments: HtmlEmbedSegment[] = [];
  let mdBuffer: string[] = [];
  let fence: MarkdownFenceState | null = null;
  let openCodeTickLen = 0;
  let detailsDepth = 0;

  const flushMarkdown = () => {
    const joined = mdBuffer.join("\n").replace(/^\n+|\n+$/g, "");
    mdBuffer = [];
    if (joined.trim().length > 0) {
      segments.push({ kind: "markdown", text: joined });
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (fence !== null) {
      const verdict = evaluateContainerFenceLine(line, fence);
      if (verdict === "closed") {
        mdBuffer.push(line);
        fence = null;
        openCodeTickLen = 0;
        continue;
      }
      if (verdict === "inside") {
        mdBuffer.push(line);
        continue;
      }
      fence = null;
      openCodeTickLen = 0;
    }

    if (line.trim().length === 0) {
      openCodeTickLen = 0;
      mdBuffer.push(line);
      continue;
    }

    if (openCodeTickLen > 0) {
      openCodeTickLen = advanceInlineCodeSpanOnLine(line, openCodeTickLen).openTickLen;
      mdBuffer.push(line);
      continue;
    }

    const openFence = parseContainerFenceOpen(line);
    if (openFence !== null) {
      const mChar = openFence.fenceChar;
      const mLen = openFence.fenceLen;
      const infoToken = openFence.infoString.trim().split(/\s+/)[0] ?? "";

      if (
        detailsDepth === 0 &&
        openFence.blockquoteDepth === 0 &&
        HTML_EMBED_LANG_RE.test(infoToken)
      ) {
        const codeLines: string[] = [];
        let closed = false;
        while (i + 1 < lines.length) {
          i++;
          const nextLine = lines[i] ?? "";
          if (isFenceCloser(nextLine, mChar, mLen)) {
            closed = true;
            break;
          }
          codeLines.push(nextLine);
        }
        flushMarkdown();
        const lang = infoToken.toLowerCase();
        if (!closed && streaming) {
          segments.push({ kind: "html-embed-streaming", lang });
        } else {
          segments.push({
            kind: "html-embed",
            code: codeLines.join("\n"),
            lang,
            lineCount: codeLines.length,
          });
        }
        continue;
      }

      fence = openFence;
      mdBuffer.push(line);
      continue;
    }

    const tagScannedLine = stripInlineCodeSpans(line);
    if (DETAILS_OPEN_RE.test(tagScannedLine)) {
      detailsDepth++;
      if (DETAILS_CLOSE_RE.test(tagScannedLine)) {
        detailsDepth = Math.max(0, detailsDepth - 1);
      }
      mdBuffer.push(line);
      continue;
    }

    if (detailsDepth > 0) {
      if (DETAILS_CLOSE_RE.test(tagScannedLine)) {
        detailsDepth = Math.max(0, detailsDepth - 1);
      }
      mdBuffer.push(line);
      continue;
    }

    if (parseDesigns) {
      const directive = parseDesignDirectiveLine(line);
      if (directive !== null) {
        flushMarkdown();
        segments.push({ kind: "design", directive });
        continue;
      }
    }

    if (parseVisuals) {
      const visual = parseVisualDirectiveLine(line);
      if (visual !== null) {
        flushMarkdown();
        segments.push({ kind: "visual", directive: visual });
        continue;
      }
    }

    if (parseAudios) {
      const audio = parseAudioDirectiveLine(line);
      if (audio !== null) {
        flushMarkdown();
        segments.push({ kind: "audio", directive: audio });
        continue;
      }
      if (line.includes("::audio{")) {
        const scanned = scanInlineDirectivesWithCodeState(
          line,
          openCodeTickLen,
          "::audio{",
          findBalancedDirectiveEnd,
          (inner) => parseAudioDirectiveLine(`::audio{${inner}}`),
        );
        if (scanned.matches.length > 0) {
          openCodeTickLen = scanned.openTickLen;
          let cursor = 0;
          for (const match of scanned.matches) {
            const before = line.slice(cursor, match.start).trimEnd();
            if (before.length > 0) mdBuffer.push(before);
            flushMarkdown();
            segments.push({ kind: "audio", directive: match.directive });
            cursor = match.end;
          }
          const after = line.slice(cursor).trimStart();
          if (after.length > 0) mdBuffer.push(after);
          continue;
        }
      }
    }

    openCodeTickLen = advanceInlineCodeSpanOnLine(line, openCodeTickLen).openTickLen;
    mdBuffer.push(line);
  }

  flushMarkdown();
  return segments;
}
