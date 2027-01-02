// Re-exports shared `::next{...}` directive parsing from `@pitchfork/core`
// alongside Desktop-only streaming scrub & bug-note helpers.
import {
  parseNextDirective,
  stripTrailingIncompleteAudioDirective,
  stripTrailingIncompleteDesignDirective,
  stripTrailingIncompleteNextDirective,
  stripTrailingIncompletePageDirective,
  stripTrailingIncompleteVisualDirective,
} from "@pitchfork/core";

export {
  type NextBtwAction,
  type NextBtwNote,
  type NextChip,
  type NextDirective,
  type ParsedNextContent,
  parseNextDirective,
  stripTrailingIncompleteNextDirective,
} from "@pitchfork/core";

const BUG_PREFIX_RE = /^(?:🐛|bug\s*:|\[bug\])\s*/i;
const MAX_SILENT_MESSAGE_LENGTH = 512;
const DIRECTIVE_SILENT_TOKEN = "::silent";
const SILENT_OPEN_TAG = "<silent";
const SILENT_CLOSE_TAG = "</silent>";
const SELF_CLOSING_SILENT_RE = /^<silent\s*\/>$/i;
const LEADING_SELF_CLOSING_SILENT_RE = /^<silent\s*\/>/i;
const PAIRED_SILENT_RE = /^<silent>([\s\S]*)<\/silent>$/i;
const SILENT_OPEN_PREFIX_RE = /^<silent/i;
const SILENT_CLOSE_TAG_RE = /<\/silent>/i;
const NESTED_SILENT_TAG_RE = /<\/?silent/i;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function parseSilentDirectiveReasonOk(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return true;
  return /^reason\s*=\s*"((?:\\.|[^"\\])*)"$/i.test(trimmed);
}

/**
 * Returns true when an assistant message is strictly `::silent`, `::silent{reason="..."}`,
 * or legacy `<silent/>`, `<silent />`, `<silent>...</silent>` (case-insensitive, bounded by
 * 512 characters on raw input, rejecting nested `<silent`/`</silent` tags and stray text).
 */
export function isStrictlySilentAssistantMessage(text: string): boolean {
  if (text.length > MAX_SILENT_MESSAGE_LENGTH) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const first = trimmed.charCodeAt(0);
  if (first === 58 /* : */) {
    if (/^::silent$/i.test(trimmed)) return true;
    const dirMatch = /^::silent\{([\s\S]*)\}$/i.exec(trimmed);
    return dirMatch ? parseSilentDirectiveReasonOk(dirMatch[1] ?? "") : false;
  }
  if (first === 60 /* < */) {
    if (SELF_CLOSING_SILENT_RE.test(trimmed)) return true;
    const paired = PAIRED_SILENT_RE.exec(trimmed);
    if (!paired) return false;
    return !NESTED_SILENT_TAG_RE.test(paired[1] ?? "");
  }
  return false;
}

function isPotentialSilentPrefix(accumulatedText: string): boolean {
  if (accumulatedText.length > MAX_SILENT_MESSAGE_LENGTH) return false;
  const trimmed = accumulatedText.trimStart();
  if (trimmed.length === 0) {
    return accumulatedText.length + DIRECTIVE_SILENT_TOKEN.length <= MAX_SILENT_MESSAGE_LENGTH;
  }
  if (trimmed[0] === ":") {
    const lower = trimmed.toLowerCase();
    if (trimmed.length < DIRECTIVE_SILENT_TOKEN.length) {
      return (
        DIRECTIVE_SILENT_TOKEN.startsWith(lower) &&
        accumulatedText.length + (DIRECTIVE_SILENT_TOKEN.length - trimmed.length) <=
          MAX_SILENT_MESSAGE_LENGTH
      );
    }
    if (!lower.startsWith(DIRECTIVE_SILENT_TOKEN)) return false;
    const rest = trimmed.slice(DIRECTIVE_SILENT_TOKEN.length);
    if (rest.length === 0 || /^\s+$/.test(rest)) return true;
    if (!rest.startsWith("{")) return false;
    const inner = rest.slice(1);
    let inQuotes = false;
    let escaped = false;
    let closeIdx = -1;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (inQuotes) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inQuotes = false;
        continue;
      }
      if (ch === '"') inQuotes = true;
      else if (ch === "}") {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx !== -1) {
      return (
        inner.slice(closeIdx + 1).trim().length === 0 &&
        parseSilentDirectiveReasonOk(inner.slice(0, closeIdx))
      );
    }
    const prefix = inner.trimStart();
    if (prefix.length === 0) return accumulatedText.length + 1 <= MAX_SILENT_MESSAGE_LENGTH;
    if (/^(?:r|re|rea|reas|reaso|reason\s*)$/i.test(prefix)) {
      const nonSpaceLen = prefix.replace(/\s+/g, "").length;
      return accumulatedText.length + Math.max(1, 7 - nonSpaceLen) <= MAX_SILENT_MESSAGE_LENGTH;
    }
    return (
      /^reason\s*=\s*(?:"(?:\\.|[^"\\])*(?:"\s*|\\)?)?$/i.test(prefix) &&
      accumulatedText.length + (inQuotes ? 2 : 1) <= MAX_SILENT_MESSAGE_LENGTH
    );
  }
  if (trimmed.length < SILENT_OPEN_TAG.length) {
    return (
      SILENT_OPEN_TAG.startsWith(trimmed.toLowerCase()) &&
      accumulatedText.length + 9 - trimmed.length <= MAX_SILENT_MESSAGE_LENGTH
    );
  }
  if (!SILENT_OPEN_PREFIX_RE.test(trimmed)) return false;
  const rest = trimmed.slice(SILENT_OPEN_TAG.length);
  if (rest.length === 0 || /^\s+$/.test(rest)) {
    return accumulatedText.length + 2 <= MAX_SILENT_MESSAGE_LENGTH;
  }
  if (/^\s*\/>\s*$/.test(rest)) return true;
  if (/^\s*\/$/.test(rest)) return accumulatedText.length + 1 <= MAX_SILENT_MESSAGE_LENGTH;
  if (!rest.startsWith(">")) return false;
  const inner = rest.slice(1);
  const closeMatch = SILENT_CLOSE_TAG_RE.exec(inner);
  if (closeMatch) {
    return (
      !NESTED_SILENT_TAG_RE.test(inner.slice(0, closeMatch.index)) &&
      inner.slice(closeMatch.index + closeMatch[0].length).trim().length === 0
    );
  }
  if (/<silent/i.test(inner)) return false;
  const partialClose = /<\/silent/i.exec(inner);
  let remaining = SILENT_CLOSE_TAG.length;
  if (partialClose) {
    const tail = inner.slice(partialClose.index);
    if (!SILENT_CLOSE_TAG.startsWith(tail.toLowerCase())) return false;
    remaining = SILENT_CLOSE_TAG.length - tail.length;
  } else {
    for (let len = Math.min(inner.length, SILENT_CLOSE_TAG.length - 1); len >= 1; len--) {
      if (SILENT_CLOSE_TAG.startsWith(inner.slice(inner.length - len).toLowerCase())) {
        remaining = SILENT_CLOSE_TAG.length - len;
        break;
      }
    }
  }
  return accumulatedText.length + remaining <= MAX_SILENT_MESSAGE_LENGTH;
}

function matchSilentMarkerAt(text: string, start: number): number | null {
  if (start > 0 && /[A-Za-z0-9_:/]/.test(text[start - 1] ?? "")) return null;
  const slice = text.slice(start, start + MAX_SILENT_MESSAGE_LENGTH + 1);
  if (
    slice.length >= DIRECTIVE_SILENT_TOKEN.length &&
    slice.slice(0, DIRECTIVE_SILENT_TOKEN.length).toLowerCase() === DIRECTIVE_SILENT_TOKEN
  ) {
    const next = slice[DIRECTIVE_SILENT_TOKEN.length];
    if (next === "{") {
      let depth = 0;
      let inQuotes = false;
      let escaped = false;
      for (let i = DIRECTIVE_SILENT_TOKEN.length; i < slice.length; i++) {
        if (i >= MAX_SILENT_MESSAGE_LENGTH) return null;
        const ch = slice[i]!;
        if (inQuotes) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inQuotes = false;
          continue;
        }
        if (ch === '"') inQuotes = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            return parseSilentDirectiveReasonOk(slice.slice(DIRECTIVE_SILENT_TOKEN.length + 1, i))
              ? start + i + 1
              : null;
          }
        }
      }
      return null;
    }
    return next === undefined || /\s/.test(next) ? start + DIRECTIVE_SILENT_TOKEN.length : null;
  }
  if (SILENT_OPEN_PREFIX_RE.test(slice)) {
    const selfClose = LEADING_SELF_CLOSING_SILENT_RE.exec(slice);
    if (selfClose) {
      return selfClose[0].length <= MAX_SILENT_MESSAGE_LENGTH ? start + selfClose[0].length : null;
    }
    if (slice[SILENT_OPEN_TAG.length] === ">") {
      const afterOpen = slice.slice(SILENT_OPEN_TAG.length + 1);
      const closeMatch = SILENT_CLOSE_TAG_RE.exec(afterOpen);
      if (!closeMatch) return null;
      if (NESTED_SILENT_TAG_RE.test(afterOpen.slice(0, closeMatch.index))) return null;
      const len = SILENT_OPEN_TAG.length + 1 + closeMatch.index + closeMatch[0].length;
      return len <= MAX_SILENT_MESSAGE_LENGTH ? start + len : null;
    }
  }
  return null;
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

function hasIndentedCodePrefix(line: string): boolean {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") cols += 1;
    else if (ch === "\t") cols = Math.floor(cols / 4) * 4 + 4;
    else break;
    if (cols >= 4) return true;
  }
  return false;
}

function hasIndentedFirstNonBlankLine(text: string): boolean {
  let lineStart = 0;
  while (lineStart < text.length) {
    let pos = lineStart;
    while (pos < text.length && (text[pos] === " " || text[pos] === "\t" || text[pos] === "\r")) {
      pos++;
    }
    if (pos >= text.length) return false;
    if (text[pos] === "\n") {
      lineStart = pos + 1;
      continue;
    }
    return hasIndentedCodePrefix(text.slice(lineStart, pos));
  }
  return false;
}

function advanceBacktickSpanOnLine(line: string, openTickLen: number): number {
  let active = openTickLen;
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let count = 0;
    while (i + count < line.length && line[i + count] === "`") count++;
    if (active === 0) active = count;
    else if (count === active) active = 0;
    i += count;
  }
  return active;
}

const SILENT_DEPTH_TOKEN_RE = /<\/?silent(?:\s*\/>|>)/gi;

function findMalformedSilentBlockEnd(text: string, startPos: number): number | null {
  if (!/^<silent>/i.test(text.slice(startPos, startPos + 8))) return null;
  SILENT_DEPTH_TOKEN_RE.lastIndex = startPos + 8;
  let depth = 1;
  let match = SILENT_DEPTH_TOKEN_RE.exec(text);
  while (match !== null) {
    const tok = match[0]!.toLowerCase();
    if (tok === "</silent>") {
      depth -= 1;
      if (depth === 0) return match.index + match[0]!.length;
    } else if (tok === "<silent>") {
      depth += 1;
    }
    match = SILENT_DEPTH_TOKEN_RE.exec(text);
  }
  return null;
}

function isStrictlySilentLine(trimmed: string): boolean {
  if (trimmed.length === 0) return false;
  let pos = 0;
  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos]!)) pos++;
    if (pos >= trimmed.length) return true;
    const end = matchSilentMarkerAt(trimmed, pos);
    if (end === null) return false;
    pos = end;
  }
  return true;
}

function mayContainSilentDirective(text: string): boolean {
  return (text.includes("::") || text.includes("<")) && /::silent|<silent/i.test(text);
}

/**
 * Strips stray leading or standalone-line silent directives (`::silent`, `::silent{reason="..."}`,
 * `<silent/>`, `<silent>...</silent>`) when mixed with real prose, leaving inline code spans,
 * mid-sentence prose mentions, and fenced code blocks untouched.
 */
export function stripSilentDirectives(text: string): string {
  if (!mayContainSilentDirective(text)) return text;

  let cursor = 0;
  let strippedLeading = false;
  while (cursor < text.length) {
    let lineStart = cursor;
    let pos = cursor;
    while (pos < text.length) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\t" || ch === "\r") {
        pos++;
      } else if (ch === "\n") {
        pos++;
        lineStart = pos;
      } else {
        break;
      }
    }
    if (pos >= text.length) break;
    const atLineStart = lineStart === 0 || text[lineStart - 1] === "\n";
    if (atLineStart && hasIndentedCodePrefix(text.slice(lineStart, pos))) break;
    const end = matchSilentMarkerAt(text, pos);
    if (end === null) break;
    cursor = end;
    strippedLeading = true;
  }

  let working = text;
  if (strippedLeading) {
    let afterLineStart = cursor;
    let scan = cursor;
    while (scan < text.length) {
      const ch = text[scan]!;
      if (ch === " " || ch === "\t" || ch === "\r") {
        scan++;
      } else if (ch === "\n") {
        scan++;
        afterLineStart = scan;
      } else {
        break;
      }
    }
    const atNewLineStart =
      afterLineStart > cursor || afterLineStart === 0 || text[afterLineStart - 1] === "\n";
    if (atNewLineStart && hasIndentedCodePrefix(text.slice(afterLineStart, scan))) {
      working = text.slice(afterLineStart);
    } else {
      working = text.slice(scan);
    }
    if (working.length === 0) return "";
  }

  if (!mayContainSilentDirective(working)) return working;

  const outLines: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let backtickSpanLen = 0;
  let removedLine = false;
  let justRemoved = false;
  let lineStart = 0;

  while (lineStart < working.length) {
    const nlIdx = working.indexOf("\n", lineStart);
    const rawLineEnd = nlIdx === -1 ? working.length : nlIdx;
    const lineEnd =
      rawLineEnd > lineStart && working[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
    const line = working.slice(lineStart, lineEnd);
    const nextLineStart = nlIdx === -1 ? working.length : nlIdx + 1;

    if (fenceChar !== null) {
      outLines.push(line);
      justRemoved = false;
      if (isFenceCloser(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      lineStart = nextLineStart;
      continue;
    }

    if (backtickSpanLen > 0) {
      outLines.push(line);
      justRemoved = false;
      backtickSpanLen = advanceBacktickSpanOnLine(line, backtickSpanLen);
      lineStart = nextLineStart;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      const info = line.slice(fenceMatch[0].length);
      if (!(ch === "`" && info.includes("`"))) {
        fenceChar = ch;
        fenceLen = marker.length;
        outLines.push(line);
        justRemoved = false;
        lineStart = nextLineStart;
        continue;
      }
    }

    if (!hasIndentedCodePrefix(line)) {
      const trimmed = line.trim();
      if (isStrictlySilentLine(trimmed)) {
        removedLine = true;
        justRemoved = true;
        lineStart = nextLineStart;
        continue;
      }
      if (/^(?:::silent\{|<silent>)/i.test(trimmed)) {
        const leadingWs = line.length - line.trimStart().length;
        const startPos = lineStart + leadingWs;
        const endPos = matchSilentMarkerAt(working, startPos);
        if (endPos !== null) {
          const nlAfter = working.indexOf("\n", endPos);
          const endLineEnd = nlAfter === -1 ? working.length : nlAfter;
          if (working.slice(endPos, endLineEnd).trim().length === 0) {
            lineStart = nlAfter === -1 ? working.length : nlAfter + 1;
            removedLine = true;
            justRemoved = true;
            continue;
          }
        } else if (/^<silent>/i.test(trimmed)) {
          const nestedEnd = findMalformedSilentBlockEnd(working, startPos);
          if (nestedEnd !== null) {
            const nlAfter = working.indexOf("\n", nestedEnd);
            const blockEnd = nlAfter === -1 ? working.length : nlAfter;
            let cur = lineStart;
            while (cur <= blockEnd) {
              const nl = working.indexOf("\n", cur);
              const rawEnd = nl === -1 || nl > blockEnd ? blockEnd : nl;
              const segEnd = rawEnd > cur && working[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
              outLines.push(working.slice(cur, segEnd));
              if (nl === -1 || nl >= blockEnd) break;
              cur = nl + 1;
            }
            justRemoved = false;
            lineStart = nlAfter === -1 ? working.length : nlAfter + 1;
            continue;
          }
          if (!removedLine) return working;
          let cur = lineStart;
          while (cur < working.length) {
            const nl = working.indexOf("\n", cur);
            const rawEnd = nl === -1 ? working.length : nl;
            const segEnd = rawEnd > cur && working[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
            outLines.push(working.slice(cur, segEnd));
            if (nl === -1) break;
            cur = nl + 1;
          }
          break;
        }
      }
    }

    if (
      justRemoved &&
      line.trim().length === 0 &&
      (outLines.length === 0 || outLines[outLines.length - 1]!.trim().length === 0)
    ) {
      lineStart = nextLineStart;
      continue;
    }
    justRemoved = false;
    if (!hasIndentedCodePrefix(line)) {
      backtickSpanLen = advanceBacktickSpanOnLine(line, 0);
    }
    outLines.push(line);
    lineStart = nextLineStart;
  }

  if (!removedLine) return working;
  let outEnd = outLines.length;
  while (outEnd > 0 && outLines[outEnd - 1]!.trim().length === 0) {
    outEnd--;
  }
  let outStart = 0;
  if (!hasIndentedFirstNonBlankLine(working)) {
    while (outStart < outEnd && outLines[outStart]!.trim().length === 0) {
      outStart++;
    }
  }
  return outLines.slice(outStart, outEnd).join("\n");
}

/** Returns true when a By the way note flags a bug catch (`🐛`, `bug:`, or `[bug]`). */
export function isBugBtwNote(text: string): boolean {
  return BUG_PREFIX_RE.test(text.trimStart());
}

export function cleanAssistantStreamingText(text: string): string {
  if (isPotentialSilentPrefix(text)) return "";
  const withoutSilent = stripSilentDirectives(text);
  const withoutIncomplete = stripTrailingIncompleteAudioDirective(
    stripTrailingIncompleteVisualDirective(
      stripTrailingIncompleteDesignDirective(
        stripTrailingIncompletePageDirective(stripTrailingIncompleteNextDirective(withoutSilent)),
      ),
    ),
  );
  return parseNextDirective(withoutIncomplete).cleanMarkdown;
}
