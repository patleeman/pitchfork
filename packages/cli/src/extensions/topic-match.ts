import type { LedgerEntry } from "@pitchfork/core";

export const RECENT_TOPIC_MATCH_WINDOW_MS = 5 * 60_000;

const TOPIC_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
  "about",
  "want",
  "folks",
  "investigate",
  "investigation",
  "topic",
  "task",
  "follow",
  "followup",
  "general",
  "misc",
  "fix",
  "check",
  "look",
]);

const NON_PROJECT_REPO_DIRS = new Set([
  "src",
  "repos",
  "code",
  "projects",
  "workspace",
  "workspaces",
  "worktrees",
  "tmp",
  "temp",
  "home",
  "users",
  "data",
  "var",
  "opt",
  "etc",
  "pitchfork",
]);

const ENTITY_ID_RE = /\b(?:pg|dsn|thr|ent|top|apv|tsk|seg|fd)_[0-9A-Z]{16,}\b/g;
const CONTEXT_PAGE_ID_RE = /\b(in|from|see|review|check|open|update|read)\s+pg_[0-9A-Z]{16,}\b/gi;
const CONTEXT_DESIGN_ID_RE =
  /\b(in|from|see|review|check|open|update|read)\s+dsn_[0-9A-Z]{16,}\b/gi;
const FULL_SHA_RE = /\b[0-9a-f]{40}\b/gi;
const SHORT_SHA_RE = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,12}\b/g;
const PID_RE = /\bPID\s*[:#]?\s*\d+\b/gi;
const RATIO_TEST_COUNT_RE =
  /\b\d+\s*\/\s*\d+\s+(?:tests?|xctests?|specs?|checks?|suites?|passing|passed)\b/gi;
const WORD_TEST_COUNT_RE = /\b\d+\s+(?:passing|passed)\s+(?:tests?|xctests?|specs?|checks?)\b/gi;

export interface TopicMatchCandidate {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly ledgerSeq: number | null;
  readonly createdAt: string;
  readonly projectSlugs?: readonly string[];
  readonly threadCount?: number;
}

export interface FindTopicMatchOptions {
  readonly title: string;
  readonly ledgerSeq?: number | null | undefined;
  readonly latestHumanSeq?: number | null | undefined;
  readonly recentWindowMs?: number | undefined;
  readonly nowMs?: number | undefined;
  /** When true, matches strong token overlap and project scopes across all open topics regardless of age. */
  readonly allowStaleMatch?: boolean | undefined;
  /** Optional canonical project slugs (from `/projects/<slug>` or repo cwd) for project-anchored matching. */
  readonly projectSlugs?: readonly string[] | undefined;
}

export interface TokenMatchScore {
  readonly shared: number;
  readonly dice: number;
  readonly jaccard: number;
  readonly isStrong: boolean;
}

export interface ThreadProjectSource {
  readonly wikiPaths?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
}

export function extractProjectSlugs(wikiPaths: readonly string[] | undefined): string[] {
  if (!wikiPaths || wikiPaths.length === 0) return [];
  const out = new Set<string>();
  for (const raw of wikiPaths) {
    const normalized = raw.trim().replace(/^\/+/, "");
    const match = /^projects\/([^/]+)/i.exec(normalized);
    if (match?.[1]) {
      out.add(match[1].toLowerCase());
    }
  }
  return [...out];
}

export function extractRepoSlugFromCwd(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const trimmed = cwd.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  // Ignore isolated worktree/workspace/tmp directories because their leaf is a thread ID or scratch name.
  if (
    /\/\.local\/share\/pitchfork\/(?:worktrees|workspaces)\//i.test(trimmed) ||
    /^\/tmp\//i.test(trimmed) ||
    /^\/home\/[^/]+$/i.test(trimmed) ||
    /^\/Users\/[^/]+$/i.test(trimmed)
  ) {
    return null;
  }
  const srcMatch = /\/(?:src|repos|code)\/([^/]+)(?:\/|$)/i.exec(trimmed);
  if (srcMatch?.[1]) {
    const slug = srcMatch[1].toLowerCase();
    return NON_PROJECT_REPO_DIRS.has(slug) ? (slug === "pitchfork" ? slug : null) : slug;
  }
  return null;
}

export function extractThreadProjectSlugs(source: ThreadProjectSource): string[] {
  const out = new Set<string>(extractProjectSlugs(source.wikiPaths));
  const repo = extractRepoSlugFromCwd(source.cwd);
  if (repo) out.add(repo);
  return [...out];
}

export function collectProjectSlugsForTopics<T extends { readonly threadIds: readonly string[] }>(
  topics: readonly T[],
  getThread: (threadId: string) => ThreadProjectSource | null | undefined,
): Map<T, string[]> {
  const result = new Map<T, string[]>();
  for (const topic of topics) {
    const counts = new Map<string, number>();
    // Sample recent threads first to reflect current topic focus without unbounded scans.
    const slice = (topic.threadIds ?? []).slice(-40);
    for (const tid of slice) {
      const thread = getThread(tid);
      if (!thread) continue;
      for (const slug of extractThreadProjectSlugs(thread)) {
        counts.set(slug, (counts.get(slug) ?? 0) + 1);
      }
    }
    const ranked = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([slug]) => slug);
    result.set(topic, ranked);
  }
  return result;
}

/**
 * Strips raw machine noise (commit SHAs, PIDs, passing test counts, entity ULIDs)
 * from topic summaries and next_action fields while keeping readable prose intact.
 */
export function sanitizeTopicText(raw: string): string {
  if (!raw) return "";
  let text = raw
    .replace(CONTEXT_PAGE_ID_RE, "$1 the linked page")
    .replace(CONTEXT_DESIGN_ID_RE, "$1 the linked design")
    .replace(ENTITY_ID_RE, "")
    .replace(RATIO_TEST_COUNT_RE, "")
    .replace(WORD_TEST_COUNT_RE, "")
    .replace(PID_RE, "")
    .replace(FULL_SHA_RE, "")
    .replace(SHORT_SHA_RE, "");

  // Tidy empty or separator-only parentheticals and dangling prepositions left after removing machine tokens.
  text = text
    .replace(/\(\s*[,;/·•\-–—\s]*\)/g, "")
    .replace(/\(\s*[,;/·•\-–—]+\s*/g, "(")
    .replace(/\s*[,;/·•\-–—]+\s*\)/g, ")")
    .replace(/\b(?:for|on|at|with|by|in|from)\s+(?=\()/gi, "")
    .replace(/\s*,\s*(?:,\s*)+/g, ", ")
    .replace(/\s*\/\s*(?=[,);])/g, "")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,;/·•\-–—]+/, "")
    .replace(/[\s,;/·•]+$/, "")
    .replace(/^(?:for|on|at|with|by|in|from)$/i, "")
    .trim();

  // Collapse double punctuation artifacts like ", ." or ": .".
  text = text.replace(/([,;:])\s*([.!?])/g, "$2").trim();
  return text;
}

export function sanitizeTopicSummary(raw: string): string {
  return sanitizeTopicText(raw);
}

export function sanitizeTopicNextAction(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = sanitizeTopicText(raw);
  return cleaned.length > 0 ? cleaned : null;
}

function stemToken(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 5 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 5 && /(?:ches|shes|sses|xes|zes)$/.test(token)) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

export function significantTopicTokens(title: string): string[] {
  const rawTokens = title
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTokens) {
    if (raw.length < 2 || TOPIC_STOP_WORDS.has(raw)) continue;
    const stem = stemToken(raw);
    if (stem.length < 2 || TOPIC_STOP_WORDS.has(stem) || seen.has(stem)) continue;
    seen.add(stem);
    out.push(stem);
  }
  return out;
}

/** True when two tokens are equal or within OSA edit distance 1 (for length >= 5). */
function tokensFuzzyEqual(a: string, b: string): boolean {
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen < 5 || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let diff1 = -1;
    let diff2 = -1;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] === b[i]) continue;
      if (diff1 === -1) diff1 = i;
      else if (diff2 === -1) diff2 = i;
      else return false;
    }
    if (diff2 === -1) return true;
    return diff2 === diff1 + 1 && a[diff1] === b[diff2] && a[diff2] === b[diff1];
  }
  const shorter = a.length < b.length ? a : b;
  const longer = a.length < b.length ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i += 1;
      j += 1;
    } else if (!skipped) {
      skipped = true;
      j += 1;
    } else {
      return false;
    }
  }
  return true;
}

export function computeTopicTokenMatch(aTitle: string, bTitle: string): TokenMatchScore {
  const aTokens = significantTopicTokens(aTitle);
  const bTokens = significantTopicTokens(bTitle);
  if (aTokens.length === 0 || bTokens.length === 0) {
    return { shared: 0, dice: 0, jaccard: 0, isStrong: false };
  }
  const usedB = new Set<number>();
  let shared = 0;
  for (const a of aTokens) {
    const exactIdx = bTokens.findIndex((b, idx) => !usedB.has(idx) && b === a);
    if (exactIdx !== -1) {
      usedB.add(exactIdx);
      shared += 1;
      continue;
    }
    const fuzzyIdx = bTokens.findIndex((b, idx) => !usedB.has(idx) && tokensFuzzyEqual(a, b));
    if (fuzzyIdx !== -1) {
      usedB.add(fuzzyIdx);
      shared += 1;
    }
  }
  const dice = (2 * shared) / (aTokens.length + bTokens.length);
  const jaccard = shared / (aTokens.length + bTokens.length - shared);
  const isStrong =
    (shared >= 2 && (dice >= 0.5 || jaccard >= 0.4)) ||
    (shared === 1 && aTokens.length === 1 && bTokens.length === 1);
  return { shared, dice, jaccard, isStrong };
}

export function latestHumanLedgerSeq(ledger: {
  readRange(opts: {
    limit: number;
    kinds?: readonly LedgerEntry["kind"][];
  }): readonly LedgerEntry[];
}): number | null {
  const entries = ledger.readRange({ limit: 16, kinds: ["message"] });
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry && entry.kind === "message" && entry.role === "human" && entry.actor === "human") {
      return entry.seq;
    }
  }
  return null;
}

function tokensExactFuzzySetMatch(aTitle: string, bTitle: string): boolean {
  const aTokens = significantTopicTokens(aTitle);
  const bTokens = significantTopicTokens(bTitle);
  if (aTokens.length === 0 || aTokens.length !== bTokens.length) return false;
  const usedB = new Set<number>();
  for (const a of aTokens) {
    const exactIdx = bTokens.findIndex((b, idx) => !usedB.has(idx) && b === a);
    if (exactIdx !== -1) {
      usedB.add(exactIdx);
      continue;
    }
    const fuzzyIdx = bTokens.findIndex((b, idx) => !usedB.has(idx) && tokensFuzzyEqual(a, b));
    if (fuzzyIdx !== -1) {
      usedB.add(fuzzyIdx);
      continue;
    }
    return false;
  }
  return true;
}

function projectSlugMatchesTitle(slug: string, title: string): boolean {
  const slugTokens = significantTopicTokens(slug.replace(/[-_]+/g, " "));
  const titleTokens = significantTopicTokens(title);
  if (slugTokens.length === 0 || titleTokens.length === 0) return false;
  return slugTokens.every((st) => titleTokens.some((tt) => tokensFuzzyEqual(st, tt)));
}

function compareTopicCandidates<T extends TopicMatchCandidate>(
  a: { topic: T; score: TokenMatchScore },
  b: { topic: T; score: TokenMatchScore },
): number {
  if (a.score.dice !== b.score.dice) return a.score.dice - b.score.dice;
  if (a.score.shared !== b.score.shared) return a.score.shared - b.score.shared;
  const aThreads = a.topic.threadCount ?? 0;
  const bThreads = b.topic.threadCount ?? 0;
  if (aThreads !== bThreads) return aThreads - bThreads;
  return a.topic.createdAt.localeCompare(b.topic.createdAt);
}

/**
 * Returns the canonical open topic matching a forked thread's project slugs
 * (`/projects/<slug>` or repo basename) when ownership is unambiguous.
 */
export function findUniqueOpenTopicByProject<T extends TopicMatchCandidate>(
  topics: readonly T[],
  wikiPaths: readonly string[] | undefined,
  cwd?: string,
): T | null {
  const slugs = extractThreadProjectSlugs({ wikiPaths, cwd });
  if (slugs.length === 0) return null;
  const open = topics.filter((t) => t.status !== "done" && t.status !== "dropped");
  if (open.length === 0) return null;

  const scored: { topic: T; weight: number }[] = [];
  for (const topic of open) {
    let weight = 0;
    const topicSlugs = new Set((topic.projectSlugs ?? []).map((s) => s.toLowerCase()));
    for (const slug of slugs) {
      if (projectSlugMatchesTitle(slug, topic.title)) weight += 100;
      if (topicSlugs.has(slug)) weight += 10 + (topic.threadCount ?? 0);
    }
    if (weight > 0) scored.push({ topic, weight });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.weight - a.weight);
  if (scored.length === 1) return scored[0]!.topic;
  // Require a clear winner so ambiguous shared repos fall back instead of misrouting.
  return scored[0]!.weight >= scored[1]!.weight * 2 ? scored[0]!.topic : null;
}

export function findMatchingOpenTopic<T extends TopicMatchCandidate>(
  topics: readonly T[],
  opts: FindTopicMatchOptions,
): T | null {
  const targetFold = opts.title.trim().toLowerCase();
  if (!targetFold) return null;
  const open = topics.filter((t) => t.status !== "done" && t.status !== "dropped");
  if (open.length === 0) return null;

  // 1. Exact normalized title match across all open topics.
  const exact = open.find((t) => t.title.trim().toLowerCase() === targetFold);
  if (exact) return exact;

  // 2. Explicit ledgerSeq match (same human turn owns this topic).
  if (typeof opts.ledgerSeq === "number" && Number.isSafeInteger(opts.ledgerSeq)) {
    const bySeq = open
      .filter((t) => t.ledgerSeq === opts.ledgerSeq)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (bySeq) return bySeq;
  }

  // 3. Canonical exact token-set match across all open topics (catches "&" vs "and", plurals, 1-char typos).
  const exactTokenMatches = open.filter((t) => tokensExactFuzzySetMatch(opts.title, t.title));
  if (exactTokenMatches.length > 0) {
    exactTokenMatches.sort(
      (a, b) =>
        (b.threadCount ?? 0) - (a.threadCount ?? 0) || b.createdAt.localeCompare(a.createdAt),
    );
    return exactTokenMatches[0]!;
  }

  // 4. Same-turn / recent-window (or all open topics when allowStaleMatch=true) strong token-overlap match.
  const nowMs = opts.nowMs ?? Date.now();
  const windowMs = opts.recentWindowMs ?? RECENT_TOPIC_MATCH_WINDOW_MS;
  const targetTokens = significantTopicTokens(opts.title);
  let best: { topic: T; score: TokenMatchScore } | null = null;
  for (const candidate of open) {
    const createdMs = Date.parse(candidate.createdAt);
    const sameLatestHumanTurn =
      opts.latestHumanSeq != null && candidate.ledgerSeq === opts.latestHumanSeq;
    const isRecent = Number.isFinite(createdMs) && nowMs - createdMs <= windowMs;
    if (!opts.allowStaleMatch && !sameLatestHumanTurn && !isRecent) continue;
    const score = computeTopicTokenMatch(opts.title, candidate.title);
    const candTokens = significantTopicTokens(candidate.title);
    const isCanonicalPrefixMatch =
      opts.allowStaleMatch === true &&
      score.shared === 1 &&
      ((candTokens.length === 1 && targetTokens.length >= 2) ||
        (targetTokens.length === 1 && candTokens.length >= 2));
    if (!score.isStrong && !isCanonicalPrefixMatch) continue;
    const entry = { topic: candidate, score };
    if (!best || compareTopicCandidates(entry, best) > 0) {
      best = entry;
    }
  }
  if (best) return best.topic;

  // 5. Canonical project-scope match (only when explicitly enabled, e.g. auto-triage anti-dupe).
  if (opts.allowStaleMatch) {
    const explicitSlugs = new Set((opts.projectSlugs ?? []).map((s) => s.toLowerCase()));
    const titleMatchedProjects: { topic: T; score: number }[] = [];
    for (const candidate of open) {
      let score = 0;
      const candSlugs = (candidate.projectSlugs ?? []).map((s) => s.toLowerCase());
      for (const slug of candSlugs) {
        if (explicitSlugs.has(slug)) score += 20;
        if (projectSlugMatchesTitle(slug, opts.title)) score += 50;
      }
      for (const slug of explicitSlugs) {
        if (projectSlugMatchesTitle(slug, candidate.title)) score += 60;
      }
      if (score > 0) {
        score += Math.min(25, candidate.threadCount ?? 0);
        titleMatchedProjects.push({ topic: candidate, score });
      }
    }
    if (titleMatchedProjects.length > 0) {
      titleMatchedProjects.sort(
        (a, b) => b.score - a.score || b.topic.createdAt.localeCompare(a.topic.createdAt),
      );
      return titleMatchedProjects[0]!.topic;
    }
  }

  return null;
}

export function findOpenTopicRowId(
  openRows: readonly Record<string, unknown>[],
  opts: FindTopicMatchOptions,
): string | null {
  const candidates: TopicMatchCandidate[] = openRows.map((row) => ({
    id: String(row.id),
    title: String(row.title),
    status: String(row.status),
    ledgerSeq: typeof row.ledger_seq === "number" ? row.ledger_seq : null,
    createdAt: String(row.created_at),
  }));
  return findMatchingOpenTopic(candidates, opts)?.id ?? null;
}

export function resolveOpenTopicRow(
  db: { prepare(sql: string): { all(): unknown[] } },
  ledger: {
    readRange(opts: {
      limit: number;
      kinds?: readonly LedgerEntry["kind"][];
    }): readonly LedgerEntry[];
  },
  title: string,
  ledgerSeq?: number,
): Record<string, unknown> | undefined {
  const openRows = db
    .prepare("SELECT * FROM topics WHERE status NOT IN ('done','dropped') ORDER BY id")
    .all() as Record<string, unknown>[];
  const matchId = findOpenTopicRowId(openRows, {
    title,
    ledgerSeq,
    latestHumanSeq: ledgerSeq === undefined ? latestHumanLedgerSeq(ledger) : null,
  });
  return matchId ? openRows.find((r) => r.id === matchId) : undefined;
}
