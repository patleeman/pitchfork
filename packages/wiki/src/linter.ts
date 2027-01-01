import {
  extractMarkdownSections,
  type FenceState,
  isClosingFence,
  isMonologueWikiPath,
  isValidWikiPath,
  matchOpeningFence,
  normalizeWikiMount,
  normalizeWikiPath,
  parseRawFrontmatter,
} from "./parser.js";
import type { LintDiagnostic, LintResult, WikiLintOptions } from "./types.js";
import { ALLOWED_MONOLOGUE_SECTIONS, ALLOWED_WIKI_SECTIONS } from "./types.js";

const MAX_LINES = 80;
const MAX_CHARS = 3500;
const MAX_TITLE_CHARS = 60;
const MAX_SUMMARY_CHARS = 120;
const MAX_CODE_BLOCK_LINES = 10;
const MAX_CONTEXT_SENTENCES = 3;
const MAX_BULLET_CHARS = 200;

const VALID_INVOLVEMENTS = new Set(["deep-pair", "check-in", "hands-off"]);
const ALLOWED_SECTION_SET = new Set<string>(ALLOWED_WIKI_SECTIONS);
const ALLOWED_MONOLOGUE_SECTION_SET = new Set<string>(ALLOWED_MONOLOGUE_SECTIONS);
const BULLET_SECTIONS = new Set(["Rules", "Verification", "Sensors", "Delegation", "References"]);

const SECRET_PATTERNS: readonly { readonly name: string; readonly regex: RegExp }[] = [
  { name: "private key block", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "OpenAI/Anthropic style secret key", regex: /\bsk-[a-zA-Z0-9_-]{20,}\b/ },
  { name: "GitHub token", regex: /\bgh[pousr]_[a-zA-Z0-9]{20,}\b/ },
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", regex: /\bxox[baprs]-[a-zA-Z0-9-]{10,}\b/ },
  { name: "Bearer token literal", regex: /\bBearer\s+[a-zA-Z0-9._-]{24,}\b/ },
];

const DIARY_PATTERNS: readonly RegExp[] = [
  /\bOn\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b/i,
  /\bOn\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}\b/i,
  /^\s*[-*]?\s*\d{4}-\d{2}-\d{2}\s*:/m,
];

const RAW_HTML_PATTERN = /<\s*(?:div|span|script|style|iframe|img|table|p|a|br)\b/i;
const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\([^)]+\)/;
const INTERNAL_WIKI_LINK_PATTERN = /\[[^\]]+\]\((\/[^)\s]+)\)/g;
const BACKTICK_WIKI_LINK_PATTERN =
  /`(\/(?:roles|domains|projects|skills|monologue)\/[^`\s]+\.md)`/g;
const EXTERNAL_FS_PREFIX_PATTERN =
  /^\/(?:home|Users|Volumes|Applications|Library|System|private|media|data|tmp|var|etc|opt|usr|mnt|bulk|srv|proc|dev|run|nix|snap|root)\//;
const PLACEHOLDER_PATH_PATTERN = /[<>*]|\.\.\./;
const STANDALONE_BLOCK_PATTERN =
  /^\s{0,3}(?:#{1,6}(?:\s|$)|(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/;
const BLOCK_START_PATTERN = /^\s{0,3}(?:[-*+]\s|\d+[.)]\s|>)/;

function stripInlineCodeSpans(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "`") {
        runEnd++;
      }
      const tickCount = runEnd - i;
      let closeIdx = runEnd;
      let found = -1;
      while (closeIdx < text.length) {
        if (text[closeIdx] === "`") {
          let closeEnd = closeIdx;
          while (closeEnd < text.length && text[closeEnd] === "`") {
            closeEnd++;
          }
          if (closeEnd - closeIdx === tickCount) {
            found = closeEnd;
            break;
          }
          closeIdx = closeEnd;
        } else {
          closeIdx++;
        }
      }
      if (found !== -1) {
        out += text.slice(i, found).replace(/[^\n]/g, " ");
        i = found;
        continue;
      }
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    out += text[i]!;
    i++;
  }
  return out;
}
const FILLER_WORDS_PATTERN =
  /\b(?:seamlessly|simply|leverage|robust|comprehensive|holistic|empower)\b/i;

function countSentences(text: string): number {
  const cleaned = text.replace(/`[^`]+`/g, "code").trim();
  if (cleaned.length === 0) {
    return 0;
  }
  const matches = cleaned.match(/[.!?]+(?:\s|$)/g);
  return matches ? matches.length : 1;
}

/**
 * Deterministic Wiki Linter.
 * Enforces minimal frontmatter (title, summary, optional involvement and mounts), size caps,
 * secret checks, and clean H2 section structure.
 */
export function lintWikiNode(
  wikiPath: string,
  rawContent: string,
  options: WikiLintOptions = {},
): LintResult {
  const errors: LintDiagnostic[] = [];
  const warnings: LintDiagnostic[] = [];

  const pushError = (code: string, message: string, line?: number) => {
    errors.push({ severity: "error", code, message, ...(line !== undefined ? { line } : {}) });
  };
  const pushWarning = (code: string, message: string, line?: number) => {
    warnings.push({ severity: "warning", code, message, ...(line !== undefined ? { line } : {}) });
  };

  let normalizedPath = wikiPath;
  try {
    normalizedPath = normalizeWikiPath(wikiPath);
  } catch (error) {
    pushError("invalid_path", error instanceof Error ? error.message : String(error));
  }

  const normalized = rawContent.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  // 1. Hard size caps (force clean tree splitting instead of sprawling pages).
  if (lines.length > MAX_LINES) {
    pushError(
      "node_too_long",
      `Node has ${lines.length} lines (max ${MAX_LINES}). Split this topic into focused child nodes.`,
    );
  }
  if (normalized.length > MAX_CHARS) {
    pushError(
      "node_too_large",
      `Node has ${normalized.length} characters (max ${MAX_CHARS}). Split this topic into focused child nodes.`,
    );
  }

  // 2. Secret-pattern rejection across the entire file.
  for (const secret of SECRET_PATTERNS) {
    if (secret.regex.test(normalized)) {
      pushError(
        "secret_detected",
        `Detected potential ${secret.name}. Never store secrets in the wiki; reference only the env var or secret path.`,
      );
    }
  }

  // 3. YAML frontmatter validation.
  const fm = parseRawFrontmatter(normalized);
  for (const syntaxErr of fm.syntaxErrors) {
    pushError("frontmatter_syntax", syntaxErr.message, syntaxErr.line);
  }
  for (const key of fm.unknownKeys) {
    pushError("unknown_frontmatter_key", `Unknown frontmatter field '${key}'`);
  }

  const title = fm.rawFields["title"];
  if (typeof title !== "string" || title.trim().length === 0) {
    pushError("missing_title", "Frontmatter requires a non-empty string 'title'");
  } else if (title.trim().length > MAX_TITLE_CHARS) {
    pushError("title_too_long", `Frontmatter 'title' exceeds ${MAX_TITLE_CHARS} characters`);
  }

  const summary = fm.rawFields["summary"];
  if (typeof summary !== "string" || summary.trim().length === 0) {
    pushError("missing_summary", "Frontmatter requires a non-empty one-line 'summary'");
  } else if (summary.trim().length > MAX_SUMMARY_CHARS) {
    pushError(
      "summary_too_long",
      `Frontmatter 'summary' is ${summary.trim().length} characters (max ${MAX_SUMMARY_CHARS})`,
    );
  }

  const involvement = fm.rawFields["involvement"];
  if (involvement !== undefined) {
    if (typeof involvement !== "string" || !VALID_INVOLVEMENTS.has(involvement)) {
      pushError(
        "invalid_involvement",
        "Frontmatter 'involvement' must be 'deep-pair', 'check-in', or 'hands-off'",
      );
    }
  }

  const mounts = fm.rawFields["mounts"];
  if (mounts !== undefined) {
    if (!Array.isArray(mounts)) {
      pushError(
        "invalid_mounts",
        "Frontmatter 'mounts' must be a YAML list of wiki paths or '/dir/*' globs",
      );
    } else {
      const seenMounts = new Set<string>();
      for (const rawMount of mounts) {
        let normMount: string;
        try {
          normMount = normalizeWikiMount(rawMount);
        } catch (error) {
          pushError("invalid_mount_path", error instanceof Error ? error.message : String(error));
          continue;
        }
        if (seenMounts.has(normMount)) {
          pushWarning("duplicate_mount", `Duplicate mount entry: ${normMount}`);
          continue;
        }
        seenMounts.add(normMount);
        if (normMount.endsWith("/*")) {
          const dirPrefix = normMount.slice(0, -1);
          if (normalizedPath.startsWith(dirPrefix)) {
            pushError(
              "self_mount",
              `Wiki node cannot mount a directory containing itself: ${normMount}`,
            );
            continue;
          }
          if (options.existingPaths) {
            let matched = false;
            for (const candidate of options.existingPaths) {
              if (candidate.startsWith(dirPrefix)) {
                matched = true;
                break;
              }
            }
            if (!matched) {
              pushError("broken_mount", `Mount glob matches no existing wiki nodes: ${normMount}`);
            }
          }
        } else {
          if (normMount === normalizedPath) {
            pushError("self_mount", `Wiki node cannot mount itself: ${normMount}`);
            continue;
          }
          if (options.existingPaths && !options.existingPaths.has(normMount)) {
            pushError("broken_mount", `Mount target does not exist: ${normMount}`);
          }
        }
      }
    }
  }

  // 4. Body structure and formatting rules.
  if (fm.syntaxErrors.length === 0) {
    const extracted = extractMarkdownSections(fm.body, fm.bodyStartLine);

    for (const h1Line of extracted.h1Lines) {
      pushError(
        "disallowed_h1",
        "Do not include an H1 heading in the body; frontmatter 'title' is the heading",
        h1Line,
      );
    }
    if (extracted.preambleText.length > 0) {
      pushError(
        "body_preamble",
        "Body text must sit inside an allowed H2 section (no loose preamble text before the first H2)",
        fm.bodyStartLine,
      );
    }
    if (extracted.sections.length === 0) {
      pushError("missing_sections", "Body must contain at least one allowed H2 section");
    }

    const isMonologue = isMonologueWikiPath(normalizedPath);
    const allowedSections = isMonologue ? ALLOWED_MONOLOGUE_SECTIONS : ALLOWED_WIKI_SECTIONS;
    const allowedSectionSet = isMonologue ? ALLOWED_MONOLOGUE_SECTION_SET : ALLOWED_SECTION_SET;
    const seenSections = new Set<string>();
    for (const section of extracted.sections) {
      if (!allowedSectionSet.has(section.heading)) {
        pushError(
          "disallowed_section",
          `Disallowed H2 section '## ${section.heading}'. Allowed: ${allowedSections.join(", ")}`,
          section.headingLine,
        );
        continue;
      }
      if (seenSections.has(section.heading)) {
        pushError(
          "duplicate_section",
          `Duplicate H2 section '## ${section.heading}'`,
          section.headingLine,
        );
      }
      seenSections.add(section.heading);

      if (section.body.length === 0) {
        pushError(
          "empty_section",
          `Section '## ${section.heading}' cannot be empty`,
          section.headingLine,
        );
        continue;
      }

      if (section.heading === "Context") {
        const sentenceCount = countSentences(section.body);
        if (sentenceCount > MAX_CONTEXT_SENTENCES) {
          pushError(
            "context_too_long",
            `Section '## Context' has ${sentenceCount} sentences (max ${MAX_CONTEXT_SENTENCES})`,
            section.headingLine,
          );
        }
      }

      const secLines = section.body.split("\n");
      let activeFence: FenceState | null = null;
      let codeLineCount = 0;

      for (let i = 0; i < secLines.length; i++) {
        const line = secLines[i]!;
        const lineNum = section.headingLine + 1 + i;

        if (activeFence !== null) {
          if (isClosingFence(line, activeFence)) {
            activeFence = null;
            if (codeLineCount > MAX_CODE_BLOCK_LINES) {
              pushError(
                "code_block_too_long",
                `Code block has ${codeLineCount} lines (max ${MAX_CODE_BLOCK_LINES})`,
                lineNum,
              );
            }
          } else {
            codeLineCount++;
          }
          continue;
        }
        const opening = matchOpeningFence(line);
        if (opening !== null) {
          activeFence = opening;
          codeLineCount = 0;
          continue;
        }

        if (RAW_HTML_PATTERN.test(line)) {
          pushError("disallowed_html", "Raw HTML is not allowed in wiki nodes", lineNum);
        }
        if (MARKDOWN_IMAGE_PATTERN.test(line)) {
          pushError("disallowed_image", "Images are not allowed in wiki nodes", lineNum);
        }

        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }

        // Nested sub-bullets forbidden (split into child node instead).
        if (/^\s{2,}[-*]\s+/.test(line)) {
          pushError(
            "nested_bullets",
            "Use flat single-level bullets only; split complex topics into child nodes",
            lineNum,
          );
        }

        if (BULLET_SECTIONS.has(section.heading) && !trimmed.startsWith("- ")) {
          pushError(
            "expected_bullet",
            `Section '## ${section.heading}' must contain flat '- ' bullets`,
            lineNum,
          );
        }

        if (section.heading === "Procedure" && !/^\d+\.\s+/.test(trimmed)) {
          pushError(
            "expected_numbered_step",
            "Section '## Procedure' must contain numbered steps ('1. ...')",
            lineNum,
          );
        }

        if (trimmed.length > MAX_BULLET_CHARS) {
          pushWarning(
            "long_line",
            `Line is ${trimmed.length} characters (aim for concise rules under ${MAX_BULLET_CHARS} chars)`,
            lineNum,
          );
        }
        if (FILLER_WORDS_PATTERN.test(trimmed)) {
          pushWarning(
            "filler_word",
            "Avoid vague filler words; state the concrete rule directly",
            lineNum,
          );
        }
      }

      if (activeFence !== null) {
        pushError("unclosed_code_block", "Unclosed fenced code block", section.headingLine);
      }
    }

    // 5. Anti-rot diary date checks in body (monologue scratchpads allow timestamps).
    if (!isMonologue) {
      for (const diaryRegex of DIARY_PATTERNS) {
        if (diaryRegex.test(fm.body)) {
          pushError(
            "episodic_diary_entry",
            "Do not write dated incident logs or diary entries in the wiki; keep episodic history in the ledger",
          );
          break;
        }
      }
    }

    // 6. Internal wiki link integrity check (skips CommonMark fenced code blocks and external OS paths).
    if (options.existingPaths) {
      const bodyLines = fm.body.split("\n");
      const proseBlocks: { readonly startLineNum: number; readonly lines: string[] }[] = [];
      let currentBlock: { readonly startLineNum: number; readonly lines: string[] } | null = null;
      let activeFence: FenceState | null = null;

      const flushBlock = () => {
        if (currentBlock !== null) {
          proseBlocks.push(currentBlock);
          currentBlock = null;
        }
      };

      for (let i = 0; i < bodyLines.length; i++) {
        const line = bodyLines[i]!;
        const lineNum = fm.bodyStartLine + i;
        if (activeFence !== null) {
          if (isClosingFence(line, activeFence)) {
            activeFence = null;
          }
          continue;
        }
        const opening = matchOpeningFence(line);
        if (opening !== null) {
          flushBlock();
          activeFence = opening;
          continue;
        }
        // Blank lines end paragraphs so unmatched backticks never bleed across blocks.
        if (line.trim().length === 0) {
          flushBlock();
          continue;
        }
        // Flush around standalone blocks (ATX headings, thematic breaks) and before list/blockquote starts.
        const isStandaloneBlock = STANDALONE_BLOCK_PATTERN.test(line);
        if (isStandaloneBlock || BLOCK_START_PATTERN.test(line)) {
          flushBlock();
        }
        if (currentBlock === null) {
          currentBlock = { startLineNum: lineNum, lines: [] };
        }
        currentBlock.lines.push(line);
        if (isStandaloneBlock) {
          flushBlock();
        }
      }
      flushBlock();

      const reportedMarkdownLinks = new Set<string>();
      // Pass 1: explicit markdown links (masking single- and multi-line inline code spans).
      for (const block of proseBlocks) {
        const maskedLines = stripInlineCodeSpans(block.lines.join("\n")).split("\n");
        for (let offset = 0; offset < maskedLines.length; offset++) {
          const line = maskedLines[offset]!;
          const lineNum = block.startLineNum + offset;
          for (const match of line.matchAll(INTERNAL_WIKI_LINK_PATTERN)) {
            const target = match[1]!;
            if (
              !target.endsWith(".md") ||
              EXTERNAL_FS_PREFIX_PATTERN.test(target) ||
              PLACEHOLDER_PATH_PATTERN.test(target)
            ) {
              continue;
            }
            if (!isValidWikiPath(target)) {
              pushError(
                "invalid_internal_link",
                `Invalid internal wiki link path: ${target}`,
                lineNum,
              );
            } else {
              const normTarget = normalizeWikiPath(target);
              if (normTarget !== normalizedPath && !options.existingPaths.has(normTarget)) {
                reportedMarkdownLinks.add(normTarget);
                pushError(
                  "broken_internal_link",
                  `Internal wiki link target does not exist: ${normTarget}`,
                  lineNum,
                );
              }
            }
          }
        }
      }

      // Pass 2: standalone backticked wiki paths (order-independent dedupe against pass 1).
      const reportedBacktickLinks = new Set<string>();
      for (const block of proseBlocks) {
        for (let offset = 0; offset < block.lines.length; offset++) {
          const line = block.lines[offset]!;
          const lineNum = block.startLineNum + offset;
          for (const match of line.matchAll(BACKTICK_WIKI_LINK_PATTERN)) {
            const target = match[1]!;
            if (PLACEHOLDER_PATH_PATTERN.test(target) || !isValidWikiPath(target)) {
              continue;
            }
            const normTarget = normalizeWikiPath(target);
            if (
              normTarget !== normalizedPath &&
              !options.existingPaths.has(normTarget) &&
              !reportedMarkdownLinks.has(normTarget) &&
              !reportedBacktickLinks.has(normTarget)
            ) {
              reportedBacktickLinks.add(normTarget);
              pushWarning(
                "broken_internal_link",
                `Backticked internal wiki path does not exist: ${normTarget}`,
                lineNum,
              );
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
