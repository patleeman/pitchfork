import { type InvolvementLevel, isMonologueWikiPath } from "@pitchfork/core";
import type { ParsedWikiNode, WikiFrontmatter, WikiSection, WikiSectionName } from "./types.js";
import { ALLOWED_MONOLOGUE_SECTIONS, ALLOWED_WIKI_SECTIONS } from "./types.js";

const SEGMENT_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_FM_KEYS = new Set(["title", "summary", "involvement", "mounts"]);
export const DEPRECATED_WIKI_FM_KEYS = new Set([
  "sources",
  "approval_policy",
  "expires_at",
  "provider",
  "model",
  "host",
]);
const ALLOWED_SECTION_SET = new Set<string>(ALLOWED_WIKI_SECTIONS);
const ALLOWED_MONOLOGUE_SECTION_SET = new Set<string>(ALLOWED_MONOLOGUE_SECTIONS);

export { isMonologueWikiPath };

export interface FrontmatterParseResult {
  readonly rawFields: Record<string, string | string[]>;
  readonly unknownKeys: readonly string[];
  readonly bodyStartLine: number;
  readonly body: string;
  readonly syntaxErrors: readonly { readonly message: string; readonly line: number }[];
}

/**
 * Validates and normalizes a wiki node path to canonical `/a/b/c.md` form.
 * Enforces lowercase kebab-case path segments and prevents traversal.
 */
export function normalizeWikiPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("Wiki path cannot be empty");
  }
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withSlash.includes("\\") || withSlash.includes("//")) {
    throw new Error(`Invalid wiki path: ${rawPath}`);
  }
  if (!withSlash.endsWith(".md")) {
    throw new Error(`Wiki path must end with .md: ${rawPath}`);
  }

  const parts = withSlash.slice(1).split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "." || part === ".." || part.length === 0) {
      throw new Error(`Invalid path segment in wiki path: ${rawPath}`);
    }
    const stem = i === parts.length - 1 ? part.slice(0, -3) : part;
    if (!SEGMENT_PATTERN.test(stem)) {
      throw new Error(`Wiki path segment must be lowercase kebab-case: ${part}`);
    }
  }

  return withSlash;
}

export function isValidWikiPath(rawPath: string): boolean {
  try {
    normalizeWikiPath(rawPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes a wiki mount entry to either an exact path
 * (`/a/b/c.md`) or a directory wildcard (`/a/b/*`).
 */
export function normalizeWikiMount(rawMount: string): string {
  const trimmed = rawMount.trim();
  if (trimmed.length === 0) {
    throw new Error("Wiki mount cannot be empty");
  }
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withSlash.includes("\\") || withSlash.includes("//")) {
    throw new Error(`Invalid wiki mount: ${rawMount}`);
  }
  if (withSlash.endsWith("/*")) {
    const dirPart = withSlash.slice(1, -2);
    if (dirPart.length === 0) {
      throw new Error(`Wildcard mount requires a directory path (e.g. /domains/ui/*): ${rawMount}`);
    }
    const dirSegments = dirPart.split("/");
    for (const seg of dirSegments) {
      if (seg === "." || seg === ".." || !SEGMENT_PATTERN.test(seg)) {
        throw new Error(`Invalid directory segment in wiki mount: ${rawMount}`);
      }
    }
    return `/${dirSegments.join("/")}/*`;
  }
  if (withSlash.includes("*")) {
    throw new Error(`Invalid wildcard wiki mount (only trailing '/*' is allowed): ${rawMount}`);
  }
  return normalizeWikiPath(withSlash);
}

export function isValidWikiMount(rawMount: string): boolean {
  try {
    normalizeWikiMount(rawMount);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns candidate ancestor paths from root down to `wikiPath`, inclusive.
 * Example: `/projects/pitchfork/deploy.md` ->
 *   `["/root.md", "/projects/index.md", "/projects/pitchfork/index.md", "/projects/pitchfork/deploy.md"]`
 */
export function getAncestorPaths(wikiPath: string): string[] {
  const normalized = normalizeWikiPath(wikiPath);
  if (normalized === "/root.md") {
    return ["/root.md"];
  }

  const result: string[] = ["/root.md"];
  const parts = normalized.slice(1).split("/");
  const dirs = parts.slice(0, -1);

  for (let i = 0; i < dirs.length; i++) {
    const dirIndex = `/${dirs.slice(0, i + 1).join("/")}/index.md`;
    if (dirIndex !== normalized) {
      result.push(dirIndex);
    }
  }

  result.push(normalized);
  return result;
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return [];
  }
  return inner.split(",").map((item) => unquoteScalar(item));
}

export function parseRawFrontmatter(raw: string): FrontmatterParseResult {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const syntaxErrors: { message: string; line: number }[] = [];
  const rawFields: Record<string, string | string[]> = {};
  const unknownKeys: string[] = [];

  if (lines[0]?.trim() !== "---") {
    syntaxErrors.push({
      message: "Wiki node must start with YAML frontmatter delimiter '---' on line 1",
      line: 1,
    });
    return { rawFields, unknownKeys, bodyStartLine: 1, body: normalized, syntaxErrors };
  }

  let endLine = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      endLine = i;
      break;
    }
  }

  if (endLine === -1) {
    syntaxErrors.push({
      message: "Unterminated YAML frontmatter block (missing closing '---')",
      line: 1,
    });
    return { rawFields, unknownKeys, bodyStartLine: 1, body: "", syntaxErrors };
  }

  let activeListKey: string | null = null;
  for (let i = 1; i < endLine; i++) {
    const line = lines[i]!;
    const lineNum = i + 1;
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const listMatch = /^\s+-\s+(.+)$/.exec(line);
    if (listMatch) {
      if (activeListKey === null) {
        syntaxErrors.push({
          message: "Unexpected YAML list item without a parent key",
          line: lineNum,
        });
        continue;
      }
      const existing = rawFields[activeListKey];
      if (!Array.isArray(existing)) {
        syntaxErrors.push({
          message: `Key '${activeListKey}' cannot mix scalar and list syntax`,
          line: lineNum,
        });
        continue;
      }
      existing.push(unquoteScalar(listMatch[1]!));
      continue;
    }

    const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!keyMatch) {
      syntaxErrors.push({ message: `Invalid YAML frontmatter line: ${trimmed}`, line: lineNum });
      activeListKey = null;
      continue;
    }

    const key = keyMatch[1]!;
    const rest = keyMatch[2]!.trim();
    if (!ALLOWED_FM_KEYS.has(key)) {
      unknownKeys.push(key);
    }

    if (rest.length === 0) {
      rawFields[key] = [];
      activeListKey = key;
    } else {
      activeListKey = null;
      const inlineArr = parseInlineArray(rest);
      rawFields[key] = inlineArr !== null ? inlineArr : unquoteScalar(rest);
    }
  }

  const body = lines.slice(endLine + 1).join("\n");
  return { rawFields, unknownKeys, bodyStartLine: endLine + 2, body, syntaxErrors };
}

const OPEN_FENCE_BACKTICK_PATTERN = /^ {0,3}(`{3,})[^`]*$/;
const OPEN_FENCE_TILDE_PATTERN = /^ {0,3}(~{3,})/;

export interface FenceState {
  readonly char: "`" | "~";
  readonly len: number;
}

export function matchOpeningFence(line: string): FenceState | null {
  const openTick = OPEN_FENCE_BACKTICK_PATTERN.exec(line);
  if (openTick) {
    return { char: "`", len: openTick[1]!.length };
  }
  const openTilde = OPEN_FENCE_TILDE_PATTERN.exec(line);
  if (openTilde) {
    return { char: "~", len: openTilde[1]!.length };
  }
  return null;
}

export function isClosingFence(line: string, fence: FenceState): boolean {
  const closeMatch =
    fence.char === "`" ? /^ {0,3}(`{3,})\s*$/.exec(line) : /^ {0,3}(~{3,})\s*$/.exec(line);
  return closeMatch !== null && closeMatch[1]!.length >= fence.len;
}

export function extractMarkdownSections(
  body: string,
  bodyStartLine: number,
): {
  readonly sections: {
    readonly heading: string;
    readonly headingLine: number;
    readonly body: string;
  }[];
  readonly h1Lines: readonly number[];
  readonly preambleText: string;
} {
  const lines = body.split("\n");
  const sections: { heading: string; headingLine: number; bodyLines: string[] }[] = [];
  const h1Lines: number[] = [];
  const preambleLines: string[] = [];
  let activeFence: FenceState | null = null;

  const pushCurrent = (line: string) => {
    if (sections.length > 0) {
      sections[sections.length - 1]!.bodyLines.push(line);
    } else {
      preambleLines.push(line);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNum = bodyStartLine + i;

    if (activeFence !== null) {
      if (isClosingFence(line, activeFence)) {
        activeFence = null;
      }
      pushCurrent(line);
      continue;
    }

    const opening = matchOpeningFence(line);
    if (opening !== null) {
      activeFence = opening;
      pushCurrent(line);
      continue;
    }

    if (/^#\s+/.test(line)) {
      h1Lines.push(lineNum);
    }
    const h2Match = /^##\s+(.+?)\s*$/.exec(line);
    if (h2Match) {
      sections.push({ heading: h2Match[1]!, headingLine: lineNum, bodyLines: [] });
      continue;
    }

    pushCurrent(line);
  }

  return {
    sections: sections.map((s) => ({
      heading: s.heading,
      headingLine: s.headingLine,
      body: s.bodyLines.join("\n").trim(),
    })),
    h1Lines,
    preambleText: preambleLines.join("\n").trim(),
  };
}

export function parseWikiNode(wikiPath: string, raw: string): ParsedWikiNode {
  const normalizedPath = normalizeWikiPath(wikiPath);
  const normalizedRaw = raw.replace(/\r\n/g, "\n");
  const fm = parseRawFrontmatter(normalizedRaw);
  if (fm.syntaxErrors.length > 0) {
    throw new Error(
      `Failed to parse frontmatter in ${normalizedPath}: ${fm.syntaxErrors[0]!.message}`,
    );
  }

  const title = typeof fm.rawFields["title"] === "string" ? fm.rawFields["title"] : "";
  const summary = typeof fm.rawFields["summary"] === "string" ? fm.rawFields["summary"] : "";
  const involvement =
    typeof fm.rawFields["involvement"] === "string"
      ? (fm.rawFields["involvement"] as InvolvementLevel)
      : undefined;
  const rawMounts = fm.rawFields["mounts"];
  const mounts = Array.isArray(rawMounts)
    ? rawMounts.map((item) => {
        const trimmed = item.trim();
        try {
          return normalizeWikiMount(trimmed);
        } catch {
          return trimmed;
        }
      })
    : undefined;

  const frontmatter: WikiFrontmatter = {
    title,
    summary,
    ...(involvement !== undefined ? { involvement } : {}),
    ...(mounts !== undefined ? { mounts } : {}),
  };

  const extracted = extractMarkdownSections(fm.body, fm.bodyStartLine);
  const allowedSet = isMonologueWikiPath(normalizedPath)
    ? ALLOWED_MONOLOGUE_SECTION_SET
    : ALLOWED_SECTION_SET;
  const sections: WikiSection[] = extracted.sections
    .filter((s) => allowedSet.has(s.heading))
    .map((s) => ({
      name: s.heading as WikiSectionName,
      headingLine: s.headingLine,
      body: s.body,
    }));

  const lineCount = normalizedRaw.split("\n").length;
  return {
    path: normalizedPath,
    raw: normalizedRaw,
    frontmatter,
    sections,
    lineCount,
    charCount: normalizedRaw.length,
  };
}
