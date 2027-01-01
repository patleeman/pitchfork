/**
 * Shared plain-English ledger summarization, machinery stripping, and work-unit
 * grouping helpers used by both `fkd` (server-side cached summarizer) and thin
 * clients (Desktop instant fallback before server summaries arrive).
 *
 * Pure TypeScript with zero Node.js dependencies so browser bundles import it directly.
 */

export type LedgerSummaryItemKind = "thread" | "approval" | "quiet" | "wiki_group";
export type LedgerSummarySource = "deterministic" | "llm";

export interface LedgerItemSummary {
  readonly key: string;
  readonly kind: LedgerSummaryItemKind;
  readonly sourceHash: string;
  readonly headline: string;
  readonly summary: string;
  readonly bullets?: readonly string[];
  readonly recap?: string;
  readonly source: LedgerSummarySource;
  readonly model?: string;
  readonly updatedAt: string;
}

export interface LedgerSummarySourceInput {
  readonly key: string;
  readonly kind: LedgerSummaryItemKind;
  readonly title?: string;
  readonly goal?: string;
  readonly outcome?: string;
  readonly status?: string;
  readonly role?: string;
  readonly body?: string;
  readonly paths?: readonly string[];
  readonly count?: number;
}

export interface ThreadGroupingCandidate {
  readonly id: string;
  readonly parentId: string;
  readonly role: string;
  readonly title: string;
  readonly goal?: string;
  readonly landSummary?: string;
  readonly cwd?: string;
  readonly status?: string;
  readonly verification?: {
    readonly reviewedThreadId?: string;
    readonly reviewerThreadId?: string;
  };
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface WikiCommitCandidate {
  readonly id: string;
  readonly seq: number;
  readonly createdAt: string;
  readonly paths: readonly string[];
  readonly gitCommit?: string;
  readonly sourceEntries?: readonly string[];
}

export interface CoalescedWikiCommitGroup {
  readonly key: string;
  readonly entries: readonly WikiCommitCandidate[];
  readonly paths: readonly string[];
  readonly labels: readonly string[];
  readonly latestAt: string;
  readonly latestSeq: number;
  readonly earliestAt: string;
  readonly headline: string;
  readonly summary: string;
}

export const LEDGER_SUMMARY_FORMAT_VERSION = 2;
export const LEDGER_HEADLINE_MAX_CHARS = 72;
export const LEDGER_SUMMARY_MAX_CHARS = 110;
export const LEDGER_BULLET_MAX_CHARS = 160;
export const LEDGER_BULLETS_MAX_COUNT = 5;
export const LEDGER_RECAP_MAX_CHARS = 320;
export const WIKI_COMMIT_COALESCE_WINDOW_MS = 5 * 60 * 1000;

const ENTITY_ID_RE = /\b(?:thr|ent|apr|cull|top|pg|dsn|seg|tsk|prop|item|bat)_[0-9A-Za-z]{8,}\b/g;
const PAREN_ENTITY_ID_RE =
  /\s*\(\s*(?:(?:id|batch|thread|approval)\s*[:=]\s*)?(?:thr|ent|apr|cull|top|pg|dsn|seg|tsk|prop|item|bat)_[0-9A-Za-z]{8,}\s*\)/gi;
const COMMIT_CLAUSE_RE =
  /\s*(?:\(\s*)?(?:on\s+|at\s+)?commit\s+[0-9a-f]{7,40}(?:\s+of\s+(?:thr_[0-9A-Za-z]{8,}))?(?:\s*\))?/gi;
const OF_THREAD_ID_RE = /\s+of\s+thr_[0-9A-Za-z]{8,}\b/gi;
const HEX_ONLY_ENGLISH_WORDS = new Set([
  "acceded",
  "baggage",
  "beaded",
  "beefed",
  "cabbed",
  "cabbage",
  "decaffeinated",
  "deeded",
  "defaced",
  "effaced",
  "fabbed",
  "facade",
  "facaded",
  "feedback",
]);
const STANDALONE_SHA_RE = /\b[0-9a-f]{7,40}\b/gi;
const FILE_LINE_TRACE_RE =
  /\b(?:[\w./-]+\/)?[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|swift|py|go|css|scss|json|jsonc|toml|ya?ml|sql|md):\d+(?:[-:]\d+)?\b/gi;
const FILE_BASENAME_EXT_RE =
  /\b(?:[\w.-]+\/)+([\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|swift|py|go|css|json|toml|md))\b/gi;
const APP_PATH_RE = /\/Applications\/([A-Za-z0-9._ -]+\.app)\b/g;
const WORKTREE_PATH_RE = /\/(?:[\w.-]+\/)*worktrees\/thr_[0-9A-Za-z]+(?:\/[^\s,);]*)?/gi;
const QUOTED_ABS_UNIX_PATH_RE = /(["'])\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\1/g;
const ABS_UNIX_PATH_RE = /(^|[\s(["'])(\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g;
const API_ROUTE_PAREN_RE =
  /\s*\(\s*(?:(?:GET|POST|PUT|DELETE|PATCH)\s+)?\/(?:api\/)?v\d+\/[^)\s]+\s*\)/gi;
const API_ROUTE_RE =
  /(^|[\s(])(?:(?:GET|POST|PUT|DELETE|PATCH)\s+)?\/(?:api\/)?v\d+\/[A-Za-z0-9_./:-]+/g;
const PID_RE = /\bpid\s*[:=#]?\s*\d+\b/gi;
const URL_RE = /\bhttps?:\/\/[^\s)]+/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;
const WORKTREE_THREAD_ID_RE = /\/worktrees\/(thr_[0-9A-Za-z]{8,})\b/i;
const REVIEWED_ID_IN_TEXT_RE =
  /\b(?:of|for|on|review(?:ed|ing)?|audit(?:ed|ing)?)\s+(thr_[0-9A-Za-z]{8,})\b/i;
const ANY_THREAD_ID_RE = /\b(thr_[0-9A-Za-z]{8,})\b/i;

const PLURAL_PAREN_WORDS = [
  ["proposal(s)", "proposal", "proposals"],
  ["entry(ies)", "entry", "entries"],
  ["file(s)", "file", "files"],
  ["page(s)", "page", "pages"],
  ["item(s)", "item", "items"],
  ["node(s)", "node", "nodes"],
  ["path(s)", "path", "paths"],
  ["change(s)", "change", "changes"],
  ["worker(s)", "worker", "workers"],
  ["check(s)", "check", "checks"],
  ["error(s)", "error", "errors"],
  ["warning(s)", "warning", "warnings"],
  ["issue(s)", "issue", "issues"],
  ["round(s)", "round", "rounds"],
] as const;

const MACHINERY_DETECT_RE = new RegExp(
  [
    ENTITY_ID_RE.source,
    "\\bcommit\\s+[0-9a-f]{7,40}\\b",
    "\\b[\\w.-]+\\.(?:ts|tsx|js|jsx|mjs|cjs|rs|swift|py|go|css|json|toml|md):\\d+",
    "\\/worktrees\\/thr_",
    "(?:^|[\\s([\"'`])\\/[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)+",
    "\\/(?:api\\/)?v\\d+\\/[A-Za-z0-9_./-]+",
    "\\bpid\\s*[:=#]?\\s*\\d+\\b",
  ].join("|"),
  "i",
);

const FAST_PLAIN_CHECK_RE = /[\\/:_`*[\]()#\n-]|[0-9a-f]{7}/i;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "at",
  "audit",
  "check",
  "code",
  "discarded",
  "for",
  "in",
  "is",
  "of",
  "on",
  "or",
  "pass",
  "passed",
  "perf",
  "review",
  "the",
  "to",
  "v1",
  "v2",
  "v3",
  "v4",
  "v5",
  "with",
]);

/** Browser-safe deterministic dual-32-bit FNV-1a hash (16 hex chars). */
export function computeLedgerSummaryHash(input: LedgerSummarySourceInput): string {
  const payload = JSON.stringify({
    v: LEDGER_SUMMARY_FORMAT_VERSION,
    k: input.kind,
    t: (input.title ?? "").trim(),
    g: (input.goal ?? "").trim(),
    o: (input.outcome ?? "").trim(),
    s: (input.status ?? "").trim(),
    r: (input.role ?? "").trim(),
    b: (input.body ?? "").trim(),
    p: input.paths ? [...input.paths].sort() : undefined,
    c: input.count ?? undefined,
  });
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < payload.length; i += 1) {
    const ch = payload.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${part1}${part2}`;
}

export function containsMachineryText(raw: string): boolean {
  if (MACHINERY_DETECT_RE.test(raw)) return true;
  STANDALONE_SHA_RE.lastIndex = 0;
  let match: RegExpExecArray | null = STANDALONE_SHA_RE.exec(raw);
  while (match !== null) {
    if (!HEX_ONLY_ENGLISH_WORDS.has(match[0].toLowerCase())) return true;
    match = STANDALONE_SHA_RE.exec(raw);
  }
  return false;
}

/** Converts a wiki node path such as `/projects/pitchfork/desktop.md` into a readable label. */
export function humanWikiLabel(wikiPath: string): string {
  const clean = wikiPath.replace(/^\/+/, "").replace(/\.md$/i, "");
  if (!clean || clean === "root") return "Operating Root";
  const parts = clean.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? clean;
  const base = last === "index" && parts.length > 1 ? parts[parts.length - 2]! : last;
  return base
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function normalizePluralParens(text: string): string {
  let out = text;
  for (const [token, singular, plural] of PLURAL_PAREN_WORDS) {
    const escaped = token.replace(/[()]/g, "\\$&");
    const re = new RegExp(`(\\b\\d+)\\s+${escaped}`, "gi");
    out = out.replace(re, (_m, n: string) => `${n} ${Number(n) === 1 ? singular : plural}`);
    out = out.replace(new RegExp(escaped, "gi"), plural);
  }
  return out;
}

/** Strips commit SHAs, internal IDs, file:line traces, raw paths, and markdown syntax. */
export function stripMachineryText(raw: string): string {
  if (!raw) return "";
  if (!FAST_PLAIN_CHECK_RE.test(raw)) {
    return raw.replace(/\s+/g, " ").trim();
  }
  let s = raw
    .replace(/\r\n/g, "\n")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*[-*•]\s+/gm, "");

  s = s
    .replace(PAREN_ENTITY_ID_RE, "")
    .replace(COMMIT_CLAUSE_RE, "")
    .replace(OF_THREAD_ID_RE, "")
    .replace(WORKTREE_PATH_RE, "")
    .replace(APP_PATH_RE, "$1")
    .replace(API_ROUTE_PAREN_RE, "")
    .replace(API_ROUTE_RE, "$1")
    .replace(URL_RE, "")
    .replace(ISO_TS_RE, "")
    .replace(PID_RE, "")
    .replace(QUOTED_ABS_UNIX_PATH_RE, "")
    .replace(ABS_UNIX_PATH_RE, "$1")
    .replace(FILE_LINE_TRACE_RE, "")
    .replace(FILE_BASENAME_EXT_RE, "$1")
    .replace(ENTITY_ID_RE, "")
    .replace(STANDALONE_SHA_RE, (match) =>
      HEX_ONLY_ENGLISH_WORDS.has(match.toLowerCase()) ? match : "",
    );

  s = normalizePluralParens(s);

  // Clean empty parens, stray operators, and broken punctuation left after stripping.
  s = s
    .replace(/\(\s*[,:;+/&-]*\s*\)/g, "")
    .replace(/\(\s*[,:;]\s*/g, "(")
    .replace(/\s*[,:;]\s*\)/g, ")")
    .replace(/\s+\+\s+(?=[,.)]|$)/g, "")
    .replace(/\b(?:and|or)\s*(?=[,.;:)]|$)/gi, "")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s*->\s*/g, " to ")
    .replace(/\s*=>\s*/g, " to ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/([,;:])\s*([,;:])+/g, "$1")
    .replace(/:\s*\./g, ".")
    .replace(/,\s*,+/g, ",")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+of\s+(?=[.,;:)]|$)/gi, "")
    .replace(/\s+on\s+(?=[.,;:)]|$)/gi, "")
    .replace(/\s+at\s+(?=[.,;:)]|$)/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[,;:.\s—–]+/, "")
    .replace(/^-(?!\d)\s*/, "")
    .trim();

  // Remove unmatched empty brackets or trailing orphan conjunctions.
  s = s.replace(/\s+(?:and|or|with|of|on|at|in|by)$/i, "").trim();
  return s;
}

export function clipAtWord(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 1) return clean.slice(0, maxLen);
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.55) ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.replace(/[,;:.\-\s]+$/, "")}…`;
}

function splitSentences(text: string): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  const raw = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9])/);
  const out: string[] = [];
  for (const part of raw) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // Keep a standalone 4-digit year prefix (e.g. "2026. Revenue rose.") attached to the next clause.
    if (out.length > 0 && /^\d{4}\.$/.test(out[out.length - 1]!)) {
      out[out.length - 1] = `${out[out.length - 1]} ${trimmed}`;
    } else {
      out.push(trimmed);
    }
  }
  return out;
}

const BULLET_PREFIX_RE = /^\s*(?:[-*•–—]\s+|\d{1,2}[.)]\s+)/;

/** Replaces common internal shorthand with everyday plain English for ledger bullets. */
export function humanizeLedgerJargon(text: string): string {
  if (!text) return "";
  return text
    .replace(/\ban\s+atomic\s+cutover\b/gi, "a clean swap")
    .replace(/\bstrictly\s+ad-hoc\s+signed\b/gi, "locally signed")
    .replace(/\bad-hoc\s+signed\b/gi, "locally signed")
    .replace(/\batomic\s+cutover\b/gi, "clean swap")
    .replace(/\bfor\s+cutover\b/gi, "for swap")
    .replace(/\bundone\s+tags\b/gi, "reverted tags")
    .replace(/\bLastProject\b/g, "recent project");
}

function cleanBulletCandidate(raw: string, stripDiscardedPrefix = false): string {
  let s = raw.replace(BULLET_PREFIX_RE, "").trim();
  s = stripMachineryText(s);
  s = humanizeLedgerJargon(s);
  if (stripDiscardedPrefix) {
    s = s.replace(/^discarded:\s*/i, "");
  }
  s = s
    .replace(/^[.,;:\s]+/, "")
    .replace(/[;,\s]+$/, "")
    .trim();
  if (!s) return "";
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return clipAtWord(s, LEDGER_BULLET_MAX_CHARS);
}

function isNearDuplicate(candidate: string, reference: string): boolean {
  const refTokens = significantTitleTokens(reference);
  const candTokens = significantTitleTokens(candidate);
  if (candTokens.size === 0 || refTokens.size === 0) {
    return (
      candidate.toLowerCase().replace(/[.!?]+$/, "") ===
      reference.toLowerCase().replace(/[.!?]+$/, "")
    );
  }
  let overlap = 0;
  for (const tok of candTokens) {
    if (refTokens.has(tok)) overlap += 1;
  }
  return overlap / candTokens.size >= 0.8 && candTokens.size - overlap <= 1;
}

function splitProseIntoBulletCandidates(raw: string): string[] {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const hasExplicitList = lines.length > 1 || lines.some((l) => BULLET_PREFIX_RE.test(l));
  const out: string[] = [];

  for (const line of lines) {
    const cleanedLine = humanizeLedgerJargon(
      stripMachineryText(line.replace(BULLET_PREFIX_RE, "")),
    );
    if (!cleanedLine) continue;
    if (hasExplicitList && cleanedLine.length <= LEDGER_BULLET_MAX_CHARS) {
      out.push(cleanedLine);
      continue;
    }
    const sentences = splitSentences(cleanedLine);
    for (const sentence of sentences) {
      if (sentence.length > 88 && sentence.includes("; ")) {
        const clauses = sentence
          .split(/\s*;\s+/)
          .map((c) => c.trim())
          .filter((c) => c.length >= 18);
        if (clauses.length >= 2) {
          out.push(...clauses);
          continue;
        }
      }
      out.push(sentence);
    }
  }

  return out;
}

export function buildBulletsFromText(
  raw: string,
  opts?: {
    readonly headline?: string;
    readonly stripDiscardedPrefix?: boolean;
    readonly maxBullets?: number;
  },
): string[] {
  const maxBullets = opts?.maxBullets ?? LEDGER_BULLETS_MAX_COUNT;
  if (!raw.trim()) return [];
  const candidates = splitProseIntoBulletCandidates(raw);
  const out: string[] = [];
  const headline = opts?.headline?.trim() ?? "";

  for (const cand of candidates) {
    if (out.length >= maxBullets) break;
    const cleaned = cleanBulletCandidate(cand, opts?.stripDiscardedPrefix);
    if (cleaned.length < 4) continue;
    if (headline && isNearDuplicate(cleaned, headline)) continue;
    if (out.some((prev) => isNearDuplicate(cleaned, prev))) continue;
    out.push(cleaned);
  }
  return out;
}

function buildRecapFromBullets(
  bullets: readonly string[],
  maxLen = LEDGER_RECAP_MAX_CHARS,
): string | undefined {
  if (bullets.length === 0) return undefined;
  const joined = bullets.map((b) => (/[.!?…]$/.test(b) ? b : `${b}.`)).join(" ");
  return clipAtWord(joined, maxLen) || undefined;
}

/**
 * Returns crisp bullet points for any `LedgerItemSummary`, gracefully splitting legacy
 * cached paragraph `recap`/`summary` strings when `bullets` is absent.
 */
export function extractSummaryBullets(item: {
  readonly headline?: string;
  readonly summary?: string;
  readonly recap?: string;
  readonly bullets?: readonly string[];
}): string[] {
  const headline = item.headline?.trim() ?? "";
  let rejectedAsHeadlineDuplicate = false;

  if (item.bullets && item.bullets.length > 0) {
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const raw of item.bullets) {
      if (cleaned.length >= LEDGER_BULLETS_MAX_COUNT) break;
      const b = cleanBulletCandidate(raw);
      if (b.length < 3) continue;
      if (headline && isNearDuplicate(b, headline)) {
        rejectedAsHeadlineDuplicate = true;
        continue;
      }
      const norm = b.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      cleaned.push(b);
    }
    if (cleaned.length > 0) return cleaned;
  }
  const fallbackText = (item.recap || item.summary || "").trim();
  if (!fallbackText) return [];
  const derived = buildBulletsFromText(fallbackText, headline ? { headline } : undefined);
  if (derived.length > 0) return derived;
  if (rejectedAsHeadlineDuplicate) return [];
  const single = cleanBulletCandidate(fallbackText);
  if (!single) return [];
  if (headline && isNearDuplicate(single, headline)) return [];
  return [single];
}

function buildOneLinerFromText(raw: string, maxLen = LEDGER_SUMMARY_MAX_CHARS): string {
  const cleaned = stripMachineryText(raw);
  if (!cleaned) return "";
  const sentences = splitSentences(cleaned);
  if (sentences.length === 0) return "";
  let first = sentences[0]!;
  // If first sentence is tiny (e.g. "Done." or "Passed."), append the next sentence when it fits.
  if (first.length < 32 && sentences.length > 1) {
    const combined = `${first} ${sentences[1]!}`;
    if (combined.length <= maxLen) first = combined;
  }
  // If the first sentence is still long and contains a clear clause boundary inside budget, prefer it.
  if (first.length > maxLen) {
    const clause = first.slice(0, maxLen);
    const semiIdx = clause.lastIndexOf("; ");
    if (semiIdx >= Math.floor(maxLen * 0.5)) {
      const candidate = clause.slice(0, semiIdx).replace(/[,;:.\-\s]+$/, "");
      return `${candidate}.`;
    }
    const colonIdx = clause.indexOf(": ");
    if (colonIdx > 0 && colonIdx <= 28 && first.length - colonIdx - 2 <= maxLen) {
      return clipAtWord(first.slice(colonIdx + 2), maxLen);
    }
  }
  return clipAtWord(first, maxLen);
}

function buildRecapFromText(raw: string, maxLen = LEDGER_RECAP_MAX_CHARS): string | undefined {
  const cleaned = stripMachineryText(raw);
  if (!cleaned) return undefined;
  const sentences = splitSentences(cleaned);
  if (sentences.length === 0) return undefined;
  const picked: string[] = [];
  let len = 0;
  for (const s of sentences) {
    if (picked.length >= 3) break;
    const nextLen = len + (picked.length > 0 ? 1 : 0) + s.length;
    if (nextLen > maxLen && picked.length > 0) break;
    picked.push(s);
    len = nextLen;
  }
  const joined = clipAtWord(picked.join(" "), maxLen);
  return joined || undefined;
}

function formatApprovalDeterministic(input: LedgerSummarySourceInput): {
  headline: string;
  summary: string;
  bullets?: readonly string[];
  recap?: string;
} {
  const raw = [input.title, input.body, input.outcome].filter(Boolean).join(" ").trim();
  const cleaned = humanizeLedgerJargon(stripMachineryText(raw));

  // Special-case wiki cull review approvals so they always render as a crisp heading + actionable bullets.
  if (/wiki\s+cull/i.test(cleaned) && /ready\s+for\s+review/i.test(cleaned)) {
    const bodyPart = cleaned.replace(
      /^wiki\s+cull(?:\s+audit)?\s+ready\s+for\s+review[:\s—–-]*/i,
      "",
    );
    const proposalMatch = /\b(\d+)\s+proposals?\b/i.exec(bodyPart);
    const sampledMatch = /\bsampling\s+(\d+)\s+pages?\b/i.exec(bodyPart);
    const actionMatch = /\bonly\s+(\d+)\s+pages?\s+warrant\s+action\b/i.exec(bodyPart);
    const summaryParts: string[] = [];
    const bullets: string[] = [];
    if (sampledMatch) {
      summaryParts.push(`from ${sampledMatch[1]} pages sampled`);
      bullets.push(`Sampled ${sampledMatch[1]} pages across the wiki.`);
    }
    if (proposalMatch) {
      const n = Number(proposalMatch[1]);
      summaryParts.unshift(`${n} ${n === 1 ? "proposal" : "proposals"} ready to apply or dismiss`);
      bullets.push(`${n} ${n === 1 ? "proposal is" : "proposals are"} ready to apply or dismiss.`);
    } else if (actionMatch) {
      const n = Number(actionMatch[1]);
      summaryParts.unshift(`${n} ${n === 1 ? "page" : "pages"} flagged for review`);
      bullets.push(`${n} ${n === 1 ? "page is" : "pages are"} flagged for review.`);
    }
    bullets.push("Nothing is deleted until you approve.");
    const summary =
      summaryParts.length > 0
        ? clipAtWord(`${summaryParts.join(" ")}.`, LEDGER_SUMMARY_MAX_CHARS)
        : buildOneLinerFromText(bodyPart) || "Waiting for your review.";
    const recap = buildRecapFromBullets(bullets) ?? buildRecapFromText(bodyPart);
    return {
      headline: "Wiki cull ready for review",
      summary,
      bullets,
      ...(recap ? { recap } : {}),
    };
  }

  const colonIdx = cleaned.indexOf(": ");
  if (colonIdx >= 6 && colonIdx <= 60) {
    const head = clipAtWord(cleaned.slice(0, colonIdx), LEDGER_HEADLINE_MAX_CHARS);
    const rest = cleaned.slice(colonIdx + 2).trim();
    const bullets = buildBulletsFromText(rest, { headline: head });
    const summary = buildOneLinerFromText(rest) || "Waiting for your decision.";
    const recap = buildRecapFromBullets(bullets) ?? buildRecapFromText(rest);
    return {
      headline: head,
      summary,
      ...(bullets.length > 0 ? { bullets } : { bullets: ["Waiting for your decision."] }),
      ...(recap ? { recap } : {}),
    };
  }

  const sentences = splitSentences(cleaned);
  if (sentences.length > 1 && sentences[0]!.length <= LEDGER_HEADLINE_MAX_CHARS) {
    const head = sentences[0]!.replace(/\.$/, "");
    const rest = sentences.slice(1).join(" ");
    const bullets = buildBulletsFromText(rest, { headline: head });
    const summary = buildOneLinerFromText(rest) || "Waiting for your decision.";
    const recap = buildRecapFromBullets(bullets) ?? buildRecapFromText(cleaned);
    return {
      headline: head,
      summary,
      ...(bullets.length > 0 ? { bullets } : { bullets: ["Waiting for your decision."] }),
      ...(recap ? { recap } : {}),
    };
  }

  const headline = clipAtWord(cleaned || "Approval needed", LEDGER_HEADLINE_MAX_CHARS).replace(
    /\.$/,
    "",
  );
  // Never repeat the same truncated sentence as both headline and summary.
  const summary = "Waiting for your decision.";
  const bullets =
    cleaned.length > LEDGER_HEADLINE_MAX_CHARS
      ? buildBulletsFromText(cleaned, { headline })
      : ["Waiting for your decision."];
  const recap = buildRecapFromBullets(bullets);
  return {
    headline,
    summary,
    ...(bullets.length > 0 ? { bullets } : {}),
    ...(recap ? { recap } : {}),
  };
}

function formatWikiGroupDeterministic(input: LedgerSummarySourceInput): {
  headline: string;
  summary: string;
  bullets?: readonly string[];
  recap?: string;
} {
  const uniqueLabels: string[] = [];
  const seen = new Set<string>();
  for (const p of input.paths ?? []) {
    const label = humanWikiLabel(p);
    if (!seen.has(label)) {
      seen.add(label);
      uniqueLabels.push(label);
    }
  }
  const count = uniqueLabels.length || input.count || 1;
  const headline = count === 1 ? "Updated wiki page" : `Updated ${count} wiki pages`;
  const shown = uniqueLabels.slice(0, 4);
  const overflow = uniqueLabels.length - shown.length;
  const listText = overflow > 0 ? `${shown.join(", ")} +${overflow} more` : shown.join(", ");
  const summary = clipAtWord(listText || "Wiki maintenance", LEDGER_SUMMARY_MAX_CHARS);
  return { headline, summary };
}

function formatQuietDeterministic(input: LedgerSummarySourceInput): {
  headline: string;
  summary: string;
  bullets?: readonly string[];
  recap?: string;
} {
  const raw = (input.body || input.title || "Quiet update").trim();
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const firstLine = lines[0] ?? "Quiet update";
  const dashIdx = firstLine.indexOf(" — ");
  const rawHead = dashIdx > 0 ? firstLine.slice(0, dashIdx) : firstLine;
  const rawBodyParts = (
    dashIdx > 0 ? [firstLine.slice(dashIdx + 3), ...lines.slice(1)] : lines.slice(1)
  )
    .map((p) => p.trim())
    .filter(Boolean);
  const rawBody = rawBodyParts.join("\n");
  const headline = clipAtWord(
    humanizeLedgerJargon(stripMachineryText(rawHead)) || "Quiet update",
    LEDGER_HEADLINE_MAX_CHARS,
  ).replace(/\.$/, "");
  const bullets = buildBulletsFromText(rawBody || "", { headline });
  const summary =
    bullets[0] !== undefined
      ? clipAtWord(bullets[0], LEDGER_SUMMARY_MAX_CHARS)
      : buildOneLinerFromText(rawBody || "");
  const recap = buildRecapFromBullets(bullets) ?? buildRecapFromText(rawBody || "");
  return {
    headline,
    summary,
    ...(bullets.length > 0 ? { bullets } : {}),
    ...(recap && recap !== summary ? { recap } : {}),
  };
}

function humanizeThreadStatus(status?: string): string {
  switch (status) {
    case "active":
      return "Running";
    case "waiting_approval":
      return "Waiting for approval";
    case "waiting_human":
      return "Waiting for your input";
    case "waiting_children":
      return "Waiting on child workers";
    case "ready_to_land":
      return "Ready to land";
    case "landed":
      return "Completed";
    case "discarded":
      return "Discarded";
    case "interrupted":
      return "Interrupted";
    case "failed":
      return "Failed";
    case "suspended":
      return "Paused";
    default:
      return status ? status.replace(/_/g, " ") : "Working";
  }
}

function formatThreadDeterministic(input: LedgerSummarySourceInput): {
  headline: string;
  summary: string;
  bullets?: readonly string[];
  recap?: string;
} {
  const cleanTitle = humanizeLedgerJargon(stripMachineryText(input.title ?? ""))
    .replace(/\.$/, "")
    .trim();
  const headline = clipAtWord(cleanTitle || "Work item", LEDGER_HEADLINE_MAX_CHARS);

  const primaryRaw = (input.outcome || "").trim();
  const secondaryRaw = (input.goal || "").trim();
  const stripDiscarded = input.status === "discarded";

  let bullets = primaryRaw
    ? buildBulletsFromText(primaryRaw, { headline, stripDiscardedPrefix: stripDiscarded })
    : [];
  if (bullets.length === 0 && secondaryRaw) {
    bullets = buildBulletsFromText(secondaryRaw, {
      headline,
      maxBullets: 2,
    });
  }

  let summary = bullets[0]
    ? clipAtWord(bullets[0], LEDGER_SUMMARY_MAX_CHARS)
    : primaryRaw
      ? buildOneLinerFromText(humanizeLedgerJargon(primaryRaw))
      : "";
  if (!summary && secondaryRaw) {
    summary = buildOneLinerFromText(humanizeLedgerJargon(secondaryRaw));
  }
  if (!summary) {
    summary = humanizeThreadStatus(input.status);
  }

  // Strip redundant leading "Discarded: " when status is already discarded.
  if (stripDiscarded) {
    summary = summary.replace(/^discarded:\s*/i, "");
    if (summary) {
      summary = summary.charAt(0).toUpperCase() + summary.slice(1);
    }
  }

  if (bullets.length === 0) {
    bullets = [humanizeThreadStatus(input.status)];
  }

  const recap = buildRecapFromBullets(bullets);
  return {
    headline,
    summary: clipAtWord(summary, LEDGER_SUMMARY_MAX_CHARS),
    bullets,
    ...(recap && recap !== summary ? { recap } : {}),
  };
}

/**
 * Produces an instant, deterministic plain-English summary with all raw machinery
 * (SHAs, internal IDs, file:line traces, raw paths) stripped.
 */
export function summarizeLedgerItemDeterministic(
  input: LedgerSummarySourceInput,
  nowIso = new Date().toISOString(),
): LedgerItemSummary {
  const sourceHash = computeLedgerSummaryHash(input);
  let formatted: {
    headline: string;
    summary: string;
    bullets?: readonly string[];
    recap?: string;
  };
  switch (input.kind) {
    case "approval":
      formatted = formatApprovalDeterministic(input);
      break;
    case "wiki_group":
      formatted = formatWikiGroupDeterministic(input);
      break;
    case "quiet":
      formatted = formatQuietDeterministic(input);
      break;
    case "thread":
    default:
      formatted = formatThreadDeterministic(input);
      break;
  }
  return {
    key: input.key,
    kind: input.kind,
    sourceHash,
    headline: formatted.headline,
    summary: formatted.summary,
    ...(formatted.bullets && formatted.bullets.length > 0 ? { bullets: formatted.bullets } : {}),
    ...(formatted.recap ? { recap: formatted.recap } : {}),
    source: "deterministic",
    updatedAt: nowIso,
  };
}

/** Post-processes LLM-generated summary fields so raw IDs/SHAs/walls of text can never leak. */
export function sanitizeLlmLedgerSummary(
  candidate: {
    readonly headline?: string;
    readonly summary?: string;
    readonly bullets?: readonly string[];
    readonly recap?: string;
  },
  fallback: LedgerItemSummary,
  model: string,
  nowIso = new Date().toISOString(),
): LedgerItemSummary {
  const cleanHead = clipAtWord(
    humanizeLedgerJargon(stripMachineryText(candidate.headline ?? "")).replace(/\.$/, ""),
    LEDGER_HEADLINE_MAX_CHARS,
  );
  const headline = cleanHead.length >= 4 ? cleanHead : fallback.headline;

  const llmBullets: string[] = [];
  if (candidate.bullets && Array.isArray(candidate.bullets)) {
    for (const raw of candidate.bullets) {
      if (llmBullets.length >= LEDGER_BULLETS_MAX_COUNT) break;
      if (typeof raw !== "string") continue;
      const b = cleanBulletCandidate(raw);
      if (b.length < 4) continue;
      if (isNearDuplicate(b, headline)) continue;
      if (llmBullets.some((prev) => isNearDuplicate(b, prev))) continue;
      llmBullets.push(b);
    }
  }
  // If an older LLM response only sent `recap`, derive clean bullets from it.
  if (llmBullets.length === 0 && candidate.recap) {
    llmBullets.push(...buildBulletsFromText(candidate.recap, { headline }));
  }
  const bullets = llmBullets.length > 0 ? llmBullets : fallback.bullets;

  const cleanSumRaw = clipAtWord(
    humanizeLedgerJargon(stripMachineryText(candidate.summary ?? "")),
    LEDGER_SUMMARY_MAX_CHARS,
  );
  const summary =
    cleanSumRaw.length >= 8
      ? cleanSumRaw
      : bullets && bullets[0]
        ? clipAtWord(bullets[0], LEDGER_SUMMARY_MAX_CHARS)
        : fallback.summary;

  const cleanRecap =
    bullets && bullets.length > 0
      ? buildRecapFromBullets(bullets)
      : candidate.recap
        ? clipAtWord(
            humanizeLedgerJargon(stripMachineryText(candidate.recap)),
            LEDGER_RECAP_MAX_CHARS,
          )
        : fallback.recap;

  return {
    key: fallback.key,
    kind: fallback.kind,
    sourceHash: fallback.sourceHash,
    headline,
    summary,
    ...(bullets && bullets.length > 0 ? { bullets } : {}),
    ...(cleanRecap && cleanRecap !== summary ? { recap: cleanRecap } : {}),
    source: "llm",
    model,
    updatedAt: nowIso,
  };
}

/**
 * Extracts the thread ID a reviewer thread reviewed, checking structured
 * `verification.reviewedThreadId`, worktree path `/worktrees/<thr_id>`, and
 * explicit `thr_...` references in `landSummary` / `goal`.
 */
export function extractReviewedThreadTarget(
  thread: ThreadGroupingCandidate,
  knownThreadIds?: ReadonlySet<string>,
): string | undefined {
  // Strictly restrict attachment to reviewer threads so non-reviewer workers sharing a
  // worktree or referencing another thread ID are never silently hidden from the top level.
  if (thread.role !== "reviewer") return undefined;

  const valid = (id: string | undefined): string | undefined => {
    if (!id || id === thread.id) return undefined;
    if (knownThreadIds && !knownThreadIds.has(id)) return undefined;
    return id;
  };

  const fromVerification = valid(thread.verification?.reviewedThreadId);
  if (fromVerification) return fromVerification;

  if (thread.cwd) {
    const wtMatch = WORKTREE_THREAD_ID_RE.exec(thread.cwd);
    const fromCwd = valid(wtMatch?.[1]);
    if (fromCwd) return fromCwd;
  }

  if (thread.landSummary) {
    const m =
      REVIEWED_ID_IN_TEXT_RE.exec(thread.landSummary) ?? ANY_THREAD_ID_RE.exec(thread.landSummary);
    const fromSummary = valid(m?.[1]);
    if (fromSummary) return fromSummary;
  }
  if (thread.goal) {
    const m = REVIEWED_ID_IN_TEXT_RE.exec(thread.goal) ?? ANY_THREAD_ID_RE.exec(thread.goal);
    const fromGoal = valid(m?.[1]);
    if (fromGoal) return fromGoal;
  }

  return undefined;
}

function significantTitleTokens(text: string): Set<string> {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const out = new Set<string>();
  for (const tok of clean.split(/\s+/)) {
    if (tok.length >= 2 && !STOP_WORDS.has(tok)) out.add(tok);
  }
  return out;
}

/**
 * Resolves the work thread a sibling reviewer thread belongs to.
 * Strictly applies to `role === "reviewer"` and refuses targets that are themselves
 * reviewers or would form a cycle in `existingParents`.
 * Priority: explicit ID (`reviewedThreadId`, worktree path, summary/goal ref),
 * then a conservative title-subject match when no explicit ID is present.
 */
export function resolveReviewerHostThread(
  thread: ThreadGroupingCandidate,
  topLevelCandidates: readonly ThreadGroupingCandidate[],
  knownThreadIds: ReadonlySet<string>,
  topicIdByThread?: ReadonlyMap<string, string>,
  existingParents?: ReadonlyMap<string, string>,
  threadsById?: ReadonlyMap<string, ThreadGroupingCandidate>,
): string | undefined {
  if (thread.role !== "reviewer") return undefined;

  const isSafeTarget = (targetId: string | undefined): targetId is string => {
    if (!targetId || targetId === thread.id) return false;
    if (!knownThreadIds.has(targetId)) return false;
    // Refuse attaching to any reviewer thread (top-level or nested) to prevent chains and cycles.
    const targetCandidate =
      threadsById?.get(targetId) ?? topLevelCandidates.find((c) => c.id === targetId);
    if (targetCandidate && targetCandidate.role === "reviewer") return false;
    if (existingParents) {
      const visited = new Set<string>([thread.id]);
      let cur: string | undefined = targetId;
      while (cur) {
        if (visited.has(cur)) return false;
        visited.add(cur);
        cur = existingParents.get(cur);
      }
    }
    return true;
  };

  const explicit = extractReviewedThreadTarget(thread, knownThreadIds);
  if (explicit) return isSafeTarget(explicit) ? explicit : undefined;

  const subjectMatch = /\b(?:audit|review|check)\s+(?:of|on|for)\s+(.+)$/i.exec(thread.title);
  if (!subjectMatch?.[1]) return undefined;
  const subjectTokens = significantTitleTokens(subjectMatch[1]);
  if (subjectTokens.size < 2) return undefined;

  const reviewerTopic = topicIdByThread?.get(thread.id);
  const reviewerMs = Date.parse(thread.createdAt || thread.updatedAt || "") || 0;

  let bestId: string | undefined;
  let bestScore = 0;

  for (const cand of topLevelCandidates) {
    if (cand.id === thread.id) continue;
    if (cand.role === "reviewer") continue;
    if (/\b(?:audit|review|pass\s+check)\b/i.test(cand.title) && cand.role !== "supervisor") {
      continue;
    }
    const candTopic = topicIdByThread?.get(cand.id);
    if (reviewerTopic && candTopic && reviewerTopic !== candTopic) continue;
    const candMs = Date.parse(cand.createdAt || cand.updatedAt || "") || 0;
    if (reviewerMs > 0 && candMs > 0 && Math.abs(reviewerMs - candMs) > 6 * 60 * 60 * 1000) {
      continue;
    }
    const candTokens = significantTitleTokens(cand.title);
    let overlap = 0;
    for (const tok of subjectTokens) {
      if (candTokens.has(tok)) overlap += 1;
    }
    // Require at least 2 shared non-stop tokens and >= 50% of the subject phrase.
    const ratio = overlap / subjectTokens.size;
    if (overlap >= 2 && ratio >= 0.5 && overlap > bestScore && isSafeTarget(cand.id)) {
      bestScore = overlap;
      bestId = cand.id;
    }
  }

  return bestId;
}

/**
 * Coalesces consecutive bursts of `wiki_commit` entries within `windowMs`
 * (or sharing a primary `sourceEntries[0]`) into clean grouped summaries.
 */
export function coalesceWikiCommits(
  commits: readonly WikiCommitCandidate[],
  windowMs = WIKI_COMMIT_COALESCE_WINDOW_MS,
): CoalescedWikiCommitGroup[] {
  if (commits.length === 0) return [];
  const keyed = commits.map((entry) => ({
    entry,
    ms: Date.parse(entry.createdAt) || 0,
  }));
  keyed.sort((a, b) => b.ms - a.ms || b.entry.seq - a.entry.seq);

  const dayIndex = (ms: number): number => {
    const d = new Date(ms);
    return d.getFullYear() * 10_000 + d.getMonth() * 100 + d.getDate();
  };
  const labelCache = new Map<string, string>();
  const getLabel = (p: string): string => {
    let label = labelCache.get(p);
    if (label === undefined) {
      label = humanWikiLabel(p);
      labelCache.set(p, label);
    }
    return label;
  };

  const groups: WikiCommitCandidate[][] = [];
  let prevMs = 0;
  let prevDay = -1;
  let prevSrc: string | undefined;
  for (const { entry, ms: entryMs } of keyed) {
    const entryDay = entryMs > 0 ? dayIndex(entryMs) : -1;
    const entrySrc = entry.sourceEntries?.[0];
    const current = groups[groups.length - 1];
    if (!current) {
      groups.push([entry]);
    } else {
      const sameSource = Boolean(entrySrc && prevSrc && entrySrc === prevSrc);
      const withinWindow =
        entryDay === prevDay && entryMs > 0 && prevMs > 0 && Math.abs(prevMs - entryMs) <= windowMs;
      if (sameSource || withinWindow) {
        current.push(entry);
      } else {
        groups.push([entry]);
      }
    }
    prevMs = entryMs;
    prevDay = entryDay;
    prevSrc = entrySrc;
  }

  return groups.map((entries) => {
    const uniquePaths: string[] = [];
    const seenPaths = new Set<string>();
    const uniqueLabels: string[] = [];
    const seenLabels = new Set<string>();
    for (const e of entries) {
      for (const p of e.paths) {
        if (seenPaths.has(p)) continue;
        seenPaths.add(p);
        uniquePaths.push(p);
        const label = getLabel(p);
        if (!seenLabels.has(label)) {
          seenLabels.add(label);
          uniqueLabels.push(label);
        }
      }
    }
    const latest = entries[0]!;
    const earliest = entries[entries.length - 1]!;
    const count = uniquePaths.length || entries.length;
    const headline = count === 1 ? "Updated wiki page" : `Updated ${count} wiki pages`;
    const shown = uniqueLabels.slice(0, 4);
    const overflow = uniqueLabels.length - shown.length;
    const summary = clipAtWord(
      overflow > 0 ? `${shown.join(", ")} +${overflow} more` : shown.join(", "),
      LEDGER_SUMMARY_MAX_CHARS,
    );
    return {
      key: `wiki:${latest.id}`,
      entries,
      paths: uniquePaths,
      labels: uniqueLabels,
      latestAt: latest.createdAt,
      latestSeq: latest.seq,
      earliestAt: earliest.createdAt,
      headline,
      summary,
    };
  });
}
