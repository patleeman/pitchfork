export interface InlineDirectiveMatch<T> {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly directive: T;
}

export interface DirectiveRange {
  readonly start: number;
  readonly end: number;
}

function countBackticks(text: string, start: number): number {
  let count = 0;
  while (start + count < text.length && text[start + count] === "`") {
    count++;
  }
  return count;
}

/**
 * Finds the closing offset (exclusive) of a CommonMark inline code span starting at `openIdx`,
 * where `text[openIdx] === "`"`. Returns `null` if no exact-length closing backtick run exists.
 */
export function findInlineCodeSpanEnd(text: string, openIdx: number): number | null {
  const tickLen = countBackticks(text, openIdx);
  if (tickLen === 0) return null;
  let i = openIdx + tickLen;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    const runLen = countBackticks(text, i);
    if (runLen === tickLen) {
      return i + runLen;
    }
    i += runLen;
  }
  return null;
}

/**
 * Returns `false` when immediately preceded by an identifier, colon, or slash character
 * so tokens like `foo::page{...}`, `:::page{...}`, or URL fragments are ignored.
 */
export function isValidDirectiveStart(line: string, index: number): boolean {
  if (index === 0) return true;
  const prev = line[index - 1] ?? "";
  return !/[A-Za-z0-9_:/]/.test(prev);
}

/**
 * Scans a single non-fenced Markdown line for complete inline directives while skipping
 * CommonMark inline backtick code spans (e.g. `` `::page{id="pg_1"}` ``).
 */
export function scanInlineDirectives<T>(
  line: string,
  prefix: string,
  findEnd: (text: string, braceOpenIdx: number) => number | null,
  parseInner: (inner: string) => T | null,
): InlineDirectiveMatch<T>[] {
  if (!line.includes(prefix)) return [];

  const matches: InlineDirectiveMatch<T>[] = [];
  let i = 0;
  const len = line.length;

  while (i < len) {
    if (line[i] === "`") {
      const codeEnd = findInlineCodeSpanEnd(line, i);
      if (codeEnd !== null) {
        i = codeEnd;
      } else {
        i += countBackticks(line, i);
      }
      continue;
    }

    if (line.startsWith(prefix, i) && isValidDirectiveStart(line, i)) {
      const braceOpenIdx = i + prefix.length - 1;
      const endIdx = findEnd(line, braceOpenIdx);
      if (endIdx !== null) {
        const inner = line.slice(braceOpenIdx + 1, endIdx - 1);
        const directive = parseInner(inner);
        if (directive !== null) {
          matches.push({
            start: i,
            end: endIdx,
            raw: line.slice(i, endIdx),
            directive,
          });
        }
        i = endIdx;
        continue;
      }
    }

    i++;
  }

  return matches;
}

/**
 * Finds the start column of a trailing incomplete directive (`::page{...` or bare `::page`
 * at end of the final line) outside closed and unclosed inline backtick code spans.
 * Returns `-1` when no incomplete directive is present.
 */
export function findTrailingIncompleteDirectiveColumn(
  line: string,
  prefix: string,
  bareToken: string,
  isLastLine: boolean,
  findEnd: (text: string, braceOpenIdx: number) => number | null,
): number {
  if (!line.includes(bareToken)) return -1;

  let i = 0;
  const len = line.length;

  while (i < len) {
    if (line[i] === "`") {
      const codeEnd = findInlineCodeSpanEnd(line, i);
      if (codeEnd !== null) {
        i = codeEnd;
        continue;
      }
      // Unclosed inline backtick run: treat the rest of the streaming line as literal code.
      return -1;
    }

    if (line.startsWith(prefix, i) && isValidDirectiveStart(line, i)) {
      const braceOpenIdx = i + prefix.length - 1;
      const endIdx = findEnd(line, braceOpenIdx);
      if (endIdx === null) {
        return i;
      }
      i = endIdx;
      continue;
    }

    if (
      isLastLine &&
      line.startsWith(bareToken, i) &&
      isValidDirectiveStart(line, i) &&
      line.slice(i + bareToken.length).trim().length === 0
    ) {
      return i;
    }

    i++;
  }

  return -1;
}

/** Replaces matched inline ranges on a single line while preserving surrounding text. */
export function replaceRangesOnLine<T>(
  line: string,
  matches: readonly InlineDirectiveMatch<T>[],
  render: (match: InlineDirectiveMatch<T>) => string,
): string {
  if (matches.length === 0) return line;
  let out = "";
  let cursor = 0;
  for (const match of matches) {
    out += line.slice(cursor, match.start);
    out += render(match);
    cursor = match.end;
  }
  out += line.slice(cursor);
  return out;
}

/** Removes matched inline directive ranges from a line and collapses adjacent spacing cleanly. */
export function removeRangesFromLine(line: string, ranges: readonly DirectiveRange[]): string {
  if (ranges.length === 0) return line;
  let out = "";
  let cursor = 0;
  for (const range of ranges) {
    let before = line.slice(cursor, range.start);
    const afterChar = line[range.end];
    if (
      /[ \t]$/.test(before) &&
      (afterChar === undefined ||
        afterChar === " " ||
        afterChar === "\t" ||
        /[.,;:!?)]/.test(afterChar))
    ) {
      before = before.replace(/[ \t]+$/, "");
    }
    out += before;
    cursor = range.end;
  }
  out += line.slice(cursor);
  return out.trimEnd();
}

export interface MarkdownFenceState {
  readonly fenceChar: string;
  readonly fenceLen: number;
  readonly blockquoteDepth: number;
}

export interface MarkdownFenceOpen extends MarkdownFenceState {
  readonly infoString: string;
}

/** Strips leading CommonMark blockquote markers (`>`) and returns depth + remaining text. */
export function stripBlockquotePrefix(line: string): {
  readonly depth: number;
  readonly rest: string;
} {
  let i = 0;
  let depth = 0;
  while (i < line.length) {
    let spaces = 0;
    let j = i;
    while (j < line.length && spaces < 3 && (line[j] === " " || line[j] === "\t")) {
      spaces++;
      j++;
    }
    if (line[j] !== ">") break;
    depth++;
    j++;
    if (line[j] === " ") j++;
    i = j;
  }
  return { depth, rest: line.slice(i) };
}

/** Strips leading list item markers (`- `, `* `, `+ `, `1. `) and container indentation. */
function stripListContainerPrefix(text: string): string {
  let rest = text;
  while (rest.length > 0) {
    const bullet = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.exec(rest);
    if (bullet) {
      rest = rest.slice(bullet[0].length);
      continue;
    }
    break;
  }
  return rest.replace(/^[ \t]+/, "");
}

/**
 * Detects an opening backtick/tilde code fence at top-level, inside lists (including
 * arbitrarily indented fences inside list items), or inside nested blockquotes.
 */
export function parseContainerFenceOpen(line: string): MarkdownFenceOpen | null {
  const { depth, rest } = stripBlockquotePrefix(line);
  const candidate = stripListContainerPrefix(rest);
  const match = /^(`{3,}|~{3,})/.exec(candidate);
  if (!match) return null;
  const marker = match[1]!;
  const fenceChar = marker[0]!;
  const infoString = candidate.slice(marker.length);
  // CommonMark: backtick fence info strings cannot contain backticks (prevents matching ```` ```code``` ````).
  if (fenceChar === "`" && infoString.includes("`")) return null;
  return {
    fenceChar,
    fenceLen: marker.length,
    blockquoteDepth: depth,
    infoString,
  };
}

/**
 * Checks whether `line` closes `state` (either via a matching fence closer at the same
 * blockquote depth, or by exiting the opening blockquote container).
 */
export function evaluateContainerFenceLine(
  line: string,
  state: MarkdownFenceState,
): "inside" | "closed" | "exited_container" {
  const { depth, rest } = stripBlockquotePrefix(line);
  if (depth < state.blockquoteDepth) {
    return "exited_container";
  }
  if (depth > state.blockquoteDepth) {
    return "inside";
  }
  // Never strip list markers inside a fence: `- ~~~` is literal content, not a closing fence.
  const candidate = rest.replace(/^[ \t]+/, "");
  if (candidate.length === 0) return "inside";
  let count = 0;
  while (count < candidate.length && candidate[count] === state.fenceChar) {
    count++;
  }
  if (count < state.fenceLen) return "inside";
  for (let i = count; i < candidate.length; i++) {
    if (candidate[i] !== " " && candidate[i] !== "\t") return "inside";
  }
  return "closed";
}

/**
 * Advances a multiline inline backtick code-span state across one line and returns the
 * non-code segments (with exact `[start, end)` offsets in `line`) plus the trailing open
 * backtick run length (`0` when closed).
 */
export function advanceInlineCodeSpanOnLine(
  line: string,
  openTickLen: number,
): {
  readonly openTickLen: number;
  readonly isFullyInCode: boolean;
  readonly hasCodeOutside: boolean;
} {
  let i = 0;
  let tick = openTickLen;
  let sawNonCode = false;
  let sawCode = tick > 0;

  while (i < line.length) {
    if (line[i] === "`") {
      const runLen = countBackticks(line, i);
      if (tick === 0) {
        tick = runLen;
        sawCode = true;
      } else if (runLen === tick) {
        tick = 0;
      }
      i += runLen;
      continue;
    }
    if (tick === 0) {
      sawNonCode = true;
    }
    i++;
  }

  return {
    openTickLen: tick,
    isFullyInCode: !sawNonCode && sawCode,
    hasCodeOutside: sawCode,
  };
}

function collectUnclosedBraceOffsets(line: string, startBraceIdx: number): number[] {
  const stack: number[] = [];
  let quoteChar: '"' | "'" | null = null;
  let escaped = false;
  for (let i = startBraceIdx; i < line.length; i++) {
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
      stack.push(i);
    } else if (ch === "}") {
      stack.pop();
    }
  }
  // Even when EOF is reached inside an unclosed quote, every unquoted `{` left on `stack`
  // could not find a matching `}` before EOF.
  return stack;
}

/**
 * Scans a single line for inline directives while honoring an incoming multiline
 * inline backtick code-span state (`openTickLen`). Returns matches and the updated
 * `openTickLen` after the line. Avoids quadratic re-scanning on repeated unbalanced
 * directive prefixes.
 */
export function scanInlineDirectivesWithCodeState<T>(
  line: string,
  openTickLen: number,
  prefix: string,
  findEnd: (text: string, braceOpenIdx: number) => number | null,
  parseInner: (inner: string) => T | null,
): { readonly matches: InlineDirectiveMatch<T>[]; readonly openTickLen: number } {
  const matches: InlineDirectiveMatch<T>[] = [];
  let tick = openTickLen;
  let i = 0;
  const len = line.length;
  const lastCloseBrace = line.lastIndexOf("}");
  let failedBraces: Set<number> | null = null;

  while (i < len) {
    if (line[i] === "`") {
      const runLen = countBackticks(line, i);
      if (tick === 0) {
        tick = runLen;
      } else if (runLen === tick) {
        tick = 0;
      }
      i += runLen;
      continue;
    }

    if (tick === 0 && line.startsWith(prefix, i) && isValidDirectiveStart(line, i)) {
      const braceOpenIdx = i + prefix.length - 1;
      if (braceOpenIdx >= lastCloseBrace || failedBraces?.has(braceOpenIdx)) {
        i += prefix.length;
        continue;
      }
      const endIdx = findEnd(line, braceOpenIdx);
      if (endIdx !== null) {
        const inner = line.slice(braceOpenIdx + 1, endIdx - 1);
        const directive = parseInner(inner);
        if (directive !== null) {
          matches.push({
            start: i,
            end: endIdx,
            raw: line.slice(i, endIdx),
            directive,
          });
        }
        i = endIdx;
        continue;
      }
      const unclosed = collectUnclosedBraceOffsets(line, braceOpenIdx);
      if (unclosed.length > 0) {
        if (!failedBraces) failedBraces = new Set();
        for (const offset of unclosed) failedBraces.add(offset);
      }
      i += prefix.length;
      continue;
    }

    i++;
  }

  return { matches, openTickLen: tick };
}

/**
 * Finds the start column of a trailing incomplete directive while honoring an incoming
 * multiline inline backtick code-span state (`openTickLen`).
 */
export function findTrailingIncompleteDirectiveWithCodeState(
  line: string,
  openTickLen: number,
  prefix: string,
  bareToken: string,
  isLastLine: boolean,
  findEnd: (text: string, braceOpenIdx: number) => number | null,
): { readonly column: number; readonly openTickLen: number } {
  let tick = openTickLen;
  let i = 0;
  const len = line.length;

  while (i < len) {
    if (line[i] === "`") {
      const runLen = countBackticks(line, i);
      if (tick === 0) {
        tick = runLen;
      } else if (runLen === tick) {
        tick = 0;
      }
      i += runLen;
      continue;
    }

    if (tick === 0 && line.startsWith(prefix, i) && isValidDirectiveStart(line, i)) {
      const braceOpenIdx = i + prefix.length - 1;
      const endIdx = findEnd(line, braceOpenIdx);
      if (endIdx === null) {
        return { column: i, openTickLen: tick };
      }
      i = endIdx;
      continue;
    }

    if (
      tick === 0 &&
      isLastLine &&
      line.startsWith(bareToken, i) &&
      isValidDirectiveStart(line, i) &&
      line.slice(i + bareToken.length).trim().length === 0
    ) {
      return { column: i, openTickLen: tick };
    }

    i++;
  }

  return { column: -1, openTickLen: tick };
}
