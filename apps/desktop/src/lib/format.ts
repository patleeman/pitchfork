// Small formatting helpers shared by chat, status bar and Workbench tabs.
// Uses shared Intl.DateTimeFormat instances and bounded caches so formatting
// 5,000+ timeline rows never churns ICU DateTimeFormat allocations.

import type { ThreadRecord } from "./types";

/** Returns direct child threads of `parentId`, sorted ascending by createdAt. */
export function getChildThreads(
  threads: readonly ThreadRecord[],
  parentId: string,
): ThreadRecord[] {
  return threads
    .filter((t) => t.parentId === parentId)
    .sort((a, b) => {
      const at = Date.parse(a.createdAt);
      const bt = Date.parse(b.createdAt);
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
      return a.createdAt.localeCompare(b.createdAt);
    });
}

/** Quiet strip label for direct child count: "1 sub-worker" / "2 sub-workers". */
export function formatSubWorkerCount(n: number): string {
  return n === 1 ? "1 sub-worker" : `${n} sub-workers`;
}

/** Counts direct non-reviewer child threads for Main Chat sub-worker counts. */
export function countSubWorkers(threads: readonly ThreadRecord[], parentId: string): number {
  let count = 0;
  for (const t of threads) {
    if (t.parentId === parentId && t.role !== "reviewer") count += 1;
  }
  return count;
}

const TIME_FMT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DAY_FMT = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "short",
  day: "numeric",
});

const CLOCK_CACHE_MAX = 16_384;
const clockCache = new Map<string, string>();
let lastClockPrefix = "";
let lastClockValue = "";

export function clockTime(iso: string): string {
  // Zero-allocation fast path when consecutive timestamps share the same UTC minute (`YYYY-MM-DDTHH:MM...Z`).
  if (
    lastClockPrefix !== "" &&
    iso.length === 24 &&
    iso.charCodeAt(23) === 90 &&
    iso.startsWith(lastClockPrefix)
  ) {
    return lastClockValue;
  }
  // Fast zero-parse minute-bucket key preserving timezone suffix (`Z` or `±HH:MM`).
  const isUtcIso =
    iso.length >= 19 &&
    iso.charCodeAt(4) === 45 &&
    iso.charCodeAt(7) === 45 &&
    iso.charCodeAt(10) === 84 &&
    iso.charCodeAt(13) === 58;
  const key = isUtcIso ? `${iso.slice(0, 16)}${iso.slice(19)}` : iso;
  const cached = clockCache.get(key);
  if (cached !== undefined) {
    if (isUtcIso && iso.length === 24 && iso.charCodeAt(23) === 90) {
      lastClockPrefix = iso.slice(0, 16);
      lastClockValue = cached;
    }
    return cached;
  }
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const formatted = TIME_FMT.format(new Date(ms));
  if (clockCache.size >= CLOCK_CACHE_MAX) {
    const firstKey = clockCache.keys().next().value;
    if (firstKey !== undefined) clockCache.delete(firstKey);
  }
  clockCache.set(key, formatted);
  if (isUtcIso && iso.length === 24 && iso.charCodeAt(23) === 90) {
    lastClockPrefix = iso.slice(0, 16);
    lastClockValue = formatted;
  }
  return formatted;
}

const DAY_CACHE_MAX = 4096;
const dayCache = new Map<string, string>();
let lastRefDayKey = "";
let lastRefStartMs = 0;

function startOfDayMs(x: Date): number {
  return new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
}

export function dayLabel(iso: string, now?: Date): string {
  const ref = now ?? new Date();
  const refKey = `${ref.getFullYear()}-${ref.getMonth()}-${ref.getDate()}`;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  // Cache by local-date ref + hour bucket so 5,000+ entries spanning a day never thrash 512-entry cache.
  const hourBucket = Math.floor(ms / 3_600_000);
  const cacheKey = `${refKey}|${hourBucket}`;
  const cached = dayCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (refKey !== lastRefDayKey) {
    lastRefDayKey = refKey;
    lastRefStartMs = startOfDayMs(ref);
  }
  const d = new Date(ms);
  const days = Math.round((lastRefStartMs - startOfDayMs(d)) / 86_400_000);
  const label = days === 0 ? "Today" : days === 1 ? "Yesterday" : DAY_FMT.format(d);

  if (dayCache.size >= DAY_CACHE_MAX) {
    const firstKey = dayCache.keys().next().value;
    if (firstKey !== undefined) dayCache.delete(firstKey);
  }
  dayCache.set(cacheKey, label);
  return label;
}

const SHORT_DATE_FMT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const SHORT_DATE_YEAR_FMT = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const LEDGER_FULL_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
});
const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * Fixed-width monospace log-stream timestamp (`Dec 31 20:14:26` or `Dec 31 20:14` when compact).
 * Zero-padded 24-hour format guarantees pixel-aligned columns down every row.
 */
export function ledgerTimestamp(iso: string, opts?: { compact?: boolean }): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const d = new Date(ms);
  const mon = MONTHS_SHORT[d.getMonth()] ?? "";
  const day = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mm = pad2(d.getMinutes());
  if (opts?.compact) return `${mon} ${day} ${hh}:${mm}`;
  const ss = pad2(d.getSeconds());
  return `${mon} ${day} ${hh}:${mm}:${ss}`;
}

/** Full exact local timestamp with year, seconds (`00-23`), and timezone for tooltips and expanded rows. */
export function ledgerFullTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return LEDGER_FULL_FMT.format(new Date(ms)).replace(/\s+/g, " ").trim();
}

export function relativeTime(iso: string, now = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/**
 * Honest compact timestamp for collection lists & galleries:
 * relative under 7 days ("now", "12m", "4h", "3d"), short calendar date after ("Dec 14").
 */
export function collectionTime(iso: string, now = Date.now()): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 7) return `${d}d`;
  const date = new Date(t);
  const ref = new Date(now);
  return date.getFullYear() === ref.getFullYear()
    ? SHORT_DATE_FMT.format(date)
    : SHORT_DATE_YEAR_FMT.format(date);
}

export function compactTokens(n: number): string {
  if (n >= 1_000_000)
    return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function shortSha(sha: string | undefined): string {
  return (sha ?? "").slice(0, 7);
}

/** Friendly model label: "claude-opus-5-5-high" → "Opus 5.5 High". */
export function modelLabel(model: string | undefined, provider?: string): string {
  if (!model) return provider ? titleCase(provider) : "Default";
  const known: [RegExp, string][] = [
    [/opus-?(\d)-(\d)/i, "Opus $1.$2"],
    [/sonnet-?(\d)-(\d)/i, "Sonnet $1.$2"],
    [/gemini-?(\d)-([a-z]+)/i, "Gemini $1 $2"],
    [/gpt-?(\d+(?:\.\d+)?)/i, "GPT-$1"],
    [/qwen(\d+)/i, "Qwen $1"],
  ];
  for (const [re, label] of known) {
    const m = re.exec(model);
    if (m) {
      const base = m[0].replace(re, label);
      const tail = /-(high|medium|low|max|xhigh)$/i.exec(model)?.[1];
      return titleCase(`${base}${tail ? ` ${tail}` : ""}`);
    }
  }
  return model;
}

function titleCase(s: string): string {
  return s.replace(/\b([a-z])/g, (c) => c.toUpperCase());
}

export function stripInlineMarkdown(s: string): string {
  return s
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*|__/g, "")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^(?:>\s*)+/gm, "")
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+[.)]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Produces a clean plain-text excerpt for collection rows (Pages, etc.).
 * Handles BOTH raw multiline markdown and already-flattened `bodyPreview`
 * strings containing inline `> `, `> - `, ` - `, `# `, `|`, checkboxes, links,
 * and leading duplicate headings so markdown syntax never leaks into the UI.
 */
export function stripMarkdownExcerpt(raw: string, titleToOmit?: string, max = 160): string {
  if (!raw) return "";
  const normalizedTitle = (titleToOmit ?? "").trim().toLowerCase();

  // Process line-by-line first to drop YAML frontmatter, fenced code, table rules, HRs, and duplicate leading H1s
  const lines = raw
    .replace(/^---[\s\S]*?---\r?\n?/, "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      // Drop horizontal rules & markdown table separator rows
      if (/^[-*_]{3,}$/.test(line)) return false;
      if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes("-")) return false;
      // Drop bare opening fence remnants when preview sliced inside a code block
      if (/^`{3,}/.test(line)) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/^(?:>\s*)+/, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+[.)]\s+/, "")
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .replace(/\s*\|\s*/g, " · ")
        .trim(),
    )
    .filter(Boolean);

  if (normalizedTitle && lines.length > 0 && lines[0]?.toLowerCase() === normalizedTitle) {
    lines.shift();
  }

  let joined = lines.join(" ");

  // Handle flattened server-side previews where `> ` / `> - ` / ` # ` sit mid-string
  joined = joined
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/(^|\s)_([^_]+)_(?=\s|$|[.,;:!?])/g, "$1$2")
    // Strip remaining mid-line blockquote / bullet / heading markers left by flattened slices
    .replace(/(?:^|\s)(?:>\s*)+(?:[-*+]\s+(?:\[[ xX]\]\s+)?)?/g, " ")
    .replace(/(?:^|\s)(?:[-*+]\s+\[[ xX]\]\s+)/g, " ")
    .replace(/\s-\s+/g, " · ")
    .replace(/\s\*\s+/g, " · ")
    .replace(/\s#{1,6}\s+/g, " ")
    // Guard against bare trailing/leading list punctuation from 200-char truncation
    .replace(/(?:^|\s)#{1,6}(?=\s|$)/g, " ")
    .replace(/(\s*·\s*){2,}/g, " · ")
    .replace(/^·\s*/, "")
    .replace(/\s+·$/, "")
    .replace(/\s+/g, " ")
    .trim();

  // Strip stray leading title when flattened into one line (e.g. "Job Search Hub Living master...")
  if (normalizedTitle && joined.toLowerCase().startsWith(`${normalizedTitle} `)) {
    const rest = joined.slice(normalizedTitle.length).trim();
    if (rest.length > 0) joined = rest;
  }

  // Strip stray trailing raw markdown tokens cut off at the 200-char slice boundary
  joined = joined.replace(/\s*(?:>|#+|[-*+]|`|\*\*|__)$/, "").trim();

  return truncate(joined, max);
}

export function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const slice = clean.slice(0, Math.max(1, max - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const boundary = lastSpace > Math.floor((max - 1) * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${boundary.trimEnd()}…`;
}

export function plainTruncate(s: string, max: number): string {
  return truncate(stripInlineMarkdown(s), max);
}

/** Extracts a positive ledger sequence number from fork refs like "ledger#845" or "seq:19065". */
export function parseForkRefSeq(forkRef?: string): number | null {
  if (!forkRef) return null;
  const trimmed = forkRef.trim();
  if (!trimmed) return null;
  const match = /^(?:ledger#|ledger:|seq:|#)?(\d+)$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** Returns true strictly for interactive Branches (never autonomous Workers, Supervisors, or Reviewers). */
export function isInteractiveBranch(
  thread: { readonly interactive?: boolean; readonly role?: string } | undefined,
): boolean {
  return Boolean(thread?.interactive);
}

export interface AssignmentPromptSplit<T> {
  assignmentPrompt: T | null;
  streamItems: T[];
}

/**
 * Separates an autonomous Worker/Supervisor thread's initial assignment prompt
 * (the first message when sent by `supervisor`, or a seq #1 non-assistant prompt)
 * from the live execution stream so UIs can tuck it behind a collapsed disclosure.
 */
export function splitAssignmentPrompt<T extends { seq: number; kind: string; actor?: string }>(
  items: readonly T[],
): AssignmentPromptSplit<T> {
  const firstMsgIdx = items.findIndex((item) => item.kind === "message");
  if (firstMsgIdx === -1) {
    return { assignmentPrompt: null, streamItems: [...items] };
  }
  const candidate = items[firstMsgIdx];
  if (!candidate) {
    return { assignmentPrompt: null, streamItems: [...items] };
  }
  const isInitialSupervisorPrompt =
    candidate.actor === "supervisor" || (candidate.seq === 1 && candidate.actor !== "assistant");
  if (!isInitialSupervisorPrompt) {
    return { assignmentPrompt: null, streamItems: [...items] };
  }
  return {
    assignmentPrompt: candidate,
    streamItems: [...items.slice(0, firstMsgIdx), ...items.slice(firstMsgIdx + 1)],
  };
}

// ----- Worker execution stats (shared by inline peek & ThreadTab header) ------------

const FINISHED_THREAD_STATUSES = new Set<string>(["landed", "discarded", "failed"]);
const EFFORT_LABELS: Record<string, string> = {
  xhigh: "XHigh",
  high: "High",
  medium: "Medium",
  low: "Low",
  max: "Max",
  minimal: "Minimal",
};
const GEMINI_CODENAME_FAMILIES = new Set<string>(["neon", "helium", "carbon", "hydrogen", "argon"]);

function titleCaseWord(word: string): string {
  if (!word) return "";
  if (/^\d+[a-z]\d*$/i.test(word)) return word.toUpperCase();
  if (/^[a-z]\d+[a-z]?$/i.test(word)) return word.toUpperCase();
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/** Formats a millisecond wall duration cleanly ("42s", "4m 34s", "1h 12m"). Returns "" under 1s. */
export function formatWallDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export interface ThreadDurationInput {
  readonly status?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly sealedAt?: string;
}

/** Returns exact wall duration ms for a thread, or null when timestamps are missing/invalid. */
export function computeThreadDurationMs(
  thread: ThreadDurationInput | undefined,
  now?: number,
): number | null {
  if (!thread?.createdAt) return null;
  const startMs = Date.parse(thread.createdAt);
  if (!Number.isFinite(startMs)) return null;

  const isFinished = Boolean(thread.sealedAt) || FINISHED_THREAD_STATUSES.has(thread.status ?? "");
  const isSettled = thread.status === "ready_to_land" || thread.status === "interrupted";

  let endMs: number;
  if (isFinished) {
    endMs = Date.parse(thread.sealedAt ?? thread.updatedAt ?? "");
  } else if (isSettled) {
    endMs = Date.parse(thread.updatedAt ?? "");
  } else {
    endMs = now ?? Date.now();
  }
  if (!Number.isFinite(endMs)) return null;
  const diff = endMs - startMs;
  return diff >= 0 ? diff : null;
}

/** Formats wall duration for a thread ("42s", "4m 34s", "1h 12m"), omitting values under 1s. */
export function formatThreadDuration(
  thread: ThreadDurationInput | undefined,
  now?: number,
): string {
  const ms = computeThreadDurationMs(thread, now);
  return ms === null ? "" : formatWallDuration(ms);
}

/** Formats token counts cleanly ("38.2k tok", "1.2M tok", "950 tok"). */
export function formatTokenUsage(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    const text = m >= 10 ? String(Math.round(m)) : m.toFixed(1).replace(/\.0$/, "");
    return `${text}M tok`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    const text = k >= 100 ? String(Math.round(k)) : k.toFixed(1).replace(/\.0$/, "");
    return `${text}k tok`;
  }
  return `${Math.round(n)} tok`;
}

export type ModelCatalogLookup = Readonly<
  Record<string, readonly { readonly id: string; readonly label?: string }[]>
>;

function lookupCatalogModelLabel(
  rawModel: string,
  provider: string | undefined,
  modelsCatalog: ModelCatalogLookup | undefined,
): string | null {
  if (!modelsCatalog) return null;
  const rawLower = rawModel.toLowerCase();
  const slashIdx = rawModel.indexOf("/");
  const prefix = slashIdx > 0 ? rawModel.slice(0, slashIdx) : "";
  const bare = slashIdx > 0 ? rawModel.slice(slashIdx + 1) : rawModel;
  const bareLower = bare.toLowerCase();

  const providerKey = provider?.trim().toLowerCase() ?? "";
  const preferred = providerKey ? modelsCatalog[providerKey] : undefined;
  const buckets = preferred
    ? [preferred, ...Object.values(modelsCatalog)]
    : Object.values(modelsCatalog);

  for (const list of buckets) {
    const match =
      list.find((m) => m.id.toLowerCase() === rawLower) ??
      list.find((m) => m.id.toLowerCase() === bareLower);
    const label = match?.label?.trim();
    if (label && label.toLowerCase() !== rawLower && label.toLowerCase() !== bareLower) {
      if (prefix && label.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) {
        const rest = label.slice(prefix.length + 1).trim();
        if (rest) return rest;
      }
      return label;
    }
  }
  return null;
}

/**
 * Formats model slugs into crisp human-readable labels for worker stats:
 * - "gemini-helium-high" → "Gemini Helium (High)"
 * - "gemini-4-neon-high" → "Gemini Neon (High)"
 * - "gpt-6.3-astra" → "GPT-6.3-Astra"
 * - "opencode/claude-opus-5-6" → "Claude Opus 5.6"
 * - "llmgw/worker" → "Qwen4 Worker"
 * Reuses a human `label` from `modelsCatalog` when available.
 */
export function formatFriendlyModelName(
  rawModel: string | undefined,
  provider?: string,
  modelsCatalog?: ModelCatalogLookup,
): string {
  const trimmed = rawModel?.trim() ?? "";
  if (!trimmed) return "";

  const catalogLabel = lookupCatalogModelLabel(trimmed, provider, modelsCatalog);
  if (catalogLabel) return catalogLabel;

  const slashIdx = trimmed.indexOf("/");
  const prefix = slashIdx > 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(0, slashIdx) : "";
  const slug =
    slashIdx > 0 && slashIdx < trimmed.length - 1 ? trimmed.slice(slashIdx + 1) : trimmed;
  const prefixLower = prefix.toLowerCase();
  const providerLower = provider?.trim().toLowerCase() ?? "";
  const slugLower = slug.toLowerCase();

  if (prefixLower === "llmgw" || providerLower === "llmgw") {
    if (slugLower === "worker") return "Qwen4 Worker";
    if (slugLower === "supervisor") return "Qwen4 Supervisor";
  }

  let base = slug;
  let effortLabel = "";
  const effortMatch = /-(xhigh|high|medium|low|max|minimal)$/i.exec(base);
  if (effortMatch?.[1]) {
    effortLabel = EFFORT_LABELS[effortMatch[1].toLowerCase()] ?? titleCaseWord(effortMatch[1]);
    base = base.slice(0, -effortMatch[0].length);
  }
  const suffix = effortLabel ? ` (${effortLabel})` : "";

  // Gemini: "gemini-helium-high" / "gemini-4-neon-high" → "Gemini Helium (High)" / "Gemini Neon (High)"
  const geminiMatch = /^gemini(?:-(\d+(?:\.\d+)?))?-([a-z]+)(?:-([a-z0-9.]+))?$/i.exec(base);
  if (geminiMatch?.[2]) {
    const version = geminiMatch[1];
    const family = geminiMatch[2].toLowerCase();
    const rest = geminiMatch[3];
    if (GEMINI_CODENAME_FAMILIES.has(family) && (!version || version === "4") && !rest) {
      return `Gemini ${titleCaseWord(family)}${suffix}`;
    }
    const parts = ["Gemini"];
    if (version) parts.push(version);
    parts.push(titleCaseWord(family));
    if (rest) parts.push(titleCaseWord(rest));
    return `${parts.join(" ")}${suffix}`;
  }

  // Claude: "opencode/claude-opus-5-6" → "Claude Opus 5.6"
  const claudeMatch = /^(?:claude-)?(opus|sonnet|haiku)-(\d+)(?:[-.](\d+))?(?:[-.](\d+))?$/i.exec(
    base,
  );
  if (claudeMatch?.[1] && claudeMatch[2]) {
    const family = titleCaseWord(claudeMatch[1]);
    const ver = [claudeMatch[2], claudeMatch[3], claudeMatch[4]].filter(Boolean).join(".");
    return `Claude ${family} ${ver}${suffix}`;
  }

  // GPT: "gpt-6.3-astra" → "GPT-6.3-Astra"
  const gptMatch = /^gpt-?(\d+(?:\.\d+)?)(?:-([a-z0-9.]+(?:-[a-z0-9.]+)*))?$/i.exec(base);
  if (gptMatch?.[1]) {
    const rest = gptMatch[2] ? `-${gptMatch[2].split("-").map(titleCaseWord).join("-")}` : "";
    return `GPT-${gptMatch[1]}${rest}${suffix}`;
  }

  // Qwen: "qwen4-35b-a3b" → "Qwen4 35B A3B"
  const qwenMatch = /^qwen(\d+(?:\.\d+)?)(?:-([a-z0-9.]+(?:-[a-z0-9.]+)*))?$/i.exec(base);
  if (qwenMatch?.[1]) {
    const rest = qwenMatch[2] ? ` ${qwenMatch[2].split("-").map(titleCaseWord).join(" ")}` : "";
    return `Qwen${qwenMatch[1]}${rest}${suffix}`;
  }

  return trimmed;
}

export interface WorkerStatsUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

export interface WorkerStatsSegmentInput {
  readonly ordinal?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly host?: string;
}

export interface WorkerStatsThreadInput extends ThreadDurationInput {
  readonly role?: string;
  readonly interactive?: boolean;
  readonly host?: string;
}

export interface WorkerStatsEventInput {
  readonly kind: string;
  readonly usage?: WorkerStatsUsage;
}

export interface ComputeWorkerStatsOptions {
  readonly now?: number;
  readonly models?: ModelCatalogLookup;
  readonly ownerUsage?: WorkerStatsUsage;
  readonly forkEntry?: {
    readonly provider?: string;
    readonly model?: string;
    readonly host?: string;
  };
}

export interface WorkerStats {
  readonly role: string | null;
  readonly model: string | null;
  readonly rawModel: string | null;
  readonly provider: string | null;
  readonly duration: string | null;
  readonly durationMs: number | null;
  readonly toolCount: number;
  readonly toolLabel: string | null;
  readonly totalTokens: number | null;
  readonly tokenLabel: string | null;
  readonly host: string | null;
  readonly parts: string[];
}

function usageToTotalTokens(u: WorkerStatsUsage | undefined): number {
  if (!u || typeof u !== "object") return 0;
  if (typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0) {
    return u.totalTokens;
  }
  const input =
    typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens) && u.inputTokens > 0
      ? u.inputTokens
      : 0;
  const output =
    typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens) && u.outputTokens > 0
      ? u.outputTokens
      : 0;
  return input + output;
}

function pickLatestSegment(
  segments: readonly WorkerStatsSegmentInput[] | undefined,
): WorkerStatsSegmentInput | undefined {
  if (!segments?.length) return undefined;
  let best = segments[0];
  for (let i = 1; i < segments.length; i += 1) {
    const candidate = segments[i];
    if (!candidate) continue;
    if (!best) {
      best = candidate;
      continue;
    }
    const candOrd = candidate.ordinal ?? i;
    const bestOrd = best.ordinal ?? 0;
    if (candOrd >= bestOrd) best = candidate;
  }
  return best;
}

/**
 * Computes crisp, scannable Worker execution stats for both inline transcript peeks
 * and read-only Worker Workbench tab headers.
 */
export function computeWorkerStats(
  thread: WorkerStatsThreadInput | undefined,
  segments: readonly WorkerStatsSegmentInput[] | undefined = [],
  events: readonly WorkerStatsEventInput[] | undefined = [],
  options: ComputeWorkerStatsOptions = {},
): WorkerStats {
  const role =
    thread && !isInteractiveBranch(thread) && thread.role?.trim()
      ? titleCaseWord(thread.role.trim())
      : null;

  const latestSeg = pickLatestSegment(segments);
  const rawProvider = (latestSeg?.provider || options.forkEntry?.provider || "").trim();
  const rawModel = (latestSeg?.model || options.forkEntry?.model || "").trim() || null;

  const friendlyModel = rawModel
    ? formatFriendlyModelName(rawModel, rawProvider || undefined, options.models)
    : null;
  const model = friendlyModel || null;

  const provider =
    rawProvider && !model?.toLowerCase().includes(rawProvider.toLowerCase()) ? rawProvider : null;

  const durationMs = computeThreadDurationMs(thread, options.now);
  const durationStr = durationMs === null ? "" : formatWallDuration(durationMs);
  const duration = durationStr || null;

  let toolCount = 0;
  let eventTokens = 0;
  for (const ev of events ?? []) {
    if (ev.kind === "tool_call") toolCount += 1;
    eventTokens += usageToTotalTokens(ev.usage);
  }
  const toolLabel = toolCount > 0 ? (toolCount === 1 ? "1 tool" : `${toolCount} tools`) : null;

  const totalTokensRaw = eventTokens > 0 ? eventTokens : usageToTotalTokens(options.ownerUsage);
  const totalTokens = totalTokensRaw > 0 ? totalTokensRaw : null;
  const tokenLabel = totalTokens !== null ? formatTokenUsage(totalTokens) || null : null;

  const rawHost = (thread?.host || latestSeg?.host || options.forkEntry?.host || "").trim();
  const host = rawHost && rawHost.toLowerCase() !== "local" ? rawHost : null;

  const parts: string[] = [];
  if (role) parts.push(role);
  if (model) parts.push(model);
  if (provider) parts.push(provider);
  if (duration) parts.push(duration);
  if (toolLabel) parts.push(toolLabel);
  if (tokenLabel) parts.push(tokenLabel);
  if (host) parts.push(host);

  return {
    role,
    model,
    rawModel,
    provider,
    duration,
    durationMs,
    toolCount,
    toolLabel,
    totalTokens,
    tokenLabel,
    host,
    parts,
  };
}
