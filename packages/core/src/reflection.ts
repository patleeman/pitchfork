/**
 * Pure, browser-safe parser and formatter for continuous-learning reflection outputs.
 *
 * Reflection workers return structured JSON (`{"outcome":"recommendations", ...}`)
 * so runtime safety checks can distinguish clean noops from recommendations or failures.
 * Humans must never see a raw minified JSON wall or a dangling summary teaser
 * (such as "see note 7") without the recommendations it refers to.
 */

export interface ReflectionRecommendation {
  readonly target?: string;
  readonly action?: string;
  readonly note?: string;
  readonly why?: string;
  readonly sources: readonly string[];
  readonly draftRules: readonly string[];
  readonly draftFrontmatter?: Readonly<Record<string, string>>;
  readonly draftContext?: string;
}

export interface ParsedReflectionOutput {
  readonly outcome: "noop" | "recommendations" | "failed" | "unknown";
  readonly summary?: string;
  readonly recommendations: readonly ReflectionRecommendation[];
  readonly skipped: readonly string[];
  readonly truncated: boolean;
}

const DEFAULT_MAX_BODY_CHARS = 3800;
const DEFAULT_MAX_SUMMARY_CHARS = 240;

const DANGLING_NOTE_REF_RE =
  /(?:\s*[;—–-]\s*|\s*\(\s*|\s+)see\s+(?:note|item|rec(?:ommendation)?)\s*#?\d+\s*\)?\.?$/i;

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const cleaned = item.trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return out;
}

function stripLeadingBullet(text: string): string {
  return text.replace(/^\s*[-*•]\s+/, "").trim();
}

function stripDanglingRef(summary: string): string {
  const cleaned = summary.trim().replace(DANGLING_NOTE_REF_RE, "").trim();
  if (!cleaned) return summary.trim();
  if (/[.!?]$/.test(cleaned)) return cleaned;
  return `${cleaned}.`;
}

function isReflectionLikeObject(obj: Record<string, unknown>): boolean {
  const outcome = obj["outcome"];
  if (outcome === "noop" || outcome === "recommendations" || outcome === "failed") {
    return true;
  }
  return Array.isArray(obj["recommendations"]) && obj["recommendations"].length > 0;
}

function parseRecommendation(raw: unknown): ReflectionRecommendation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const target = asString(rec["target"]) ?? asString(rec["path"]);
  const action = asString(rec["action"]);
  const note = asString(rec["note"]);
  const why = asString(rec["why"]) ?? asString(rec["reason"]) ?? asString(rec["rationale"]);
  const sources = asStringList(rec["sources"]);

  let draftRules = asStringList(rec["draft_rules"] ?? rec["draftRules"] ?? rec["rules"]);
  let draftContext: string | undefined;
  const draftBody = rec["draft_body"] ?? rec["draftBody"];
  if (draftBody && typeof draftBody === "object" && !Array.isArray(draftBody)) {
    const bodyObj = draftBody as Record<string, unknown>;
    draftContext = asString(bodyObj["Context"]) ?? asString(bodyObj["context"]);
    if (draftRules.length === 0) {
      draftRules = asStringList(bodyObj["Rules"] ?? bodyObj["rules"]);
    }
  }

  let draftFrontmatter: Record<string, string> | undefined;
  const fm = rec["draft_frontmatter"] ?? rec["draftFrontmatter"];
  if (fm && typeof fm === "object" && !Array.isArray(fm)) {
    const cleanedFm: Record<string, string> = {};
    for (const [k, v] of Object.entries(fm as Record<string, unknown>)) {
      const sv = asString(v);
      if (sv) cleanedFm[k] = sv;
    }
    if (Object.keys(cleanedFm).length > 0) draftFrontmatter = cleanedFm;
  }

  if (!target && !action && !note && !why && draftRules.length === 0) {
    return null;
  }

  return {
    ...(target ? { target } : {}),
    ...(action ? { action } : {}),
    ...(note ? { note } : {}),
    ...(why ? { why } : {}),
    sources,
    draftRules,
    ...(draftFrontmatter ? { draftFrontmatter } : {}),
    ...(draftContext ? { draftContext } : {}),
  };
}

function unescapeJsonString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw
      .replace(/\\"/g, '"')
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t")
      .replace(/\\\\/g, "\\");
  }
}

function parseTruncatedReflection(trimmed: string): ParsedReflectionOutput | null {
  const outcomeMatch = /"outcome"\s*:\s*"(noop|recommendations|failed)"/.exec(trimmed);
  if (!outcomeMatch) return null;
  const outcome = outcomeMatch[1] as "noop" | "recommendations" | "failed";
  const summaryMatch = /"summary"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(trimmed);
  const summary = summaryMatch?.[1] ? asString(unescapeJsonString(summaryMatch[1])) : undefined;

  const targets: ReflectionRecommendation[] = [];
  const targetRe = /"target"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  for (let match = targetRe.exec(trimmed); match !== null; match = targetRe.exec(trimmed)) {
    const target = asString(unescapeJsonString(match[1] ?? ""));
    if (target) {
      targets.push({ target, sources: [], draftRules: [] });
    }
  }

  return {
    outcome,
    ...(summary ? { summary } : {}),
    recommendations: targets,
    skipped: [],
    truncated: true,
  };
}

/**
 * Parses a structured reflection worker message. Returns `null` when `raw` is not
 * a reflection JSON payload (for example, ordinary prose or non-reflection JSON).
 */
export function parseReflectionPayload(raw: string): ParsedReflectionOutput | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (!isReflectionLikeObject(obj)) return null;

    const rawOutcome = obj["outcome"];
    const outcome: ParsedReflectionOutput["outcome"] =
      rawOutcome === "noop" || rawOutcome === "recommendations" || rawOutcome === "failed"
        ? rawOutcome
        : "unknown";
    const summary = asString(obj["summary"]);
    const recommendations: ReflectionRecommendation[] = [];
    if (Array.isArray(obj["recommendations"])) {
      for (const item of obj["recommendations"]) {
        const rec = parseRecommendation(item);
        if (rec) recommendations.push(rec);
      }
    }
    const skipped = asStringList(obj["skipped"]);
    return {
      outcome,
      ...(summary ? { summary } : {}),
      recommendations,
      skipped,
      truncated: false,
    };
  } catch {
    return parseTruncatedReflection(trimmed);
  }
}

function isAutonomyOrNoopNote(rec: ReflectionRecommendation): boolean {
  const target = (rec.target ?? "").toLowerCase();
  const action = (rec.action ?? "").toLowerCase();
  return target === "none" || action === "noop" || Boolean(rec.note && !rec.target);
}

function countWikiTargets(recs: readonly ReflectionRecommendation[]): {
  readonly updates: number;
  readonly autonomyNote?: string;
} {
  let updates = 0;
  let autonomyNote: string | undefined;
  for (const rec of recs) {
    if (isAutonomyOrNoopNote(rec)) {
      if (!autonomyNote && rec.note) autonomyNote = rec.note;
    } else if (rec.target) {
      updates += 1;
    }
  }
  return { updates, ...(autonomyNote ? { autonomyNote } : {}) };
}

/**
 * Formats a concise, single-paragraph summary suitable for Inbox list rows and Status Board cards.
 * Removes dangling references like "; see note 7." when recommendations are not expanded inline.
 */
export function formatReflectionSummary(
  raw: string,
  maxLength = DEFAULT_MAX_SUMMARY_CHARS,
): string | null {
  const parsed = parseReflectionPayload(raw);
  if (!parsed) return null;

  if (parsed.outcome === "noop") {
    return "No wiki updates needed.";
  }

  let text = "";
  if (parsed.summary) {
    text = stripDanglingRef(parsed.summary);
  } else if (parsed.recommendations.length > 0) {
    const { updates, autonomyNote } = countWikiTargets(parsed.recommendations);
    const parts: string[] = [];
    if (updates > 0) parts.push(`${updates} wiki proposal${updates === 1 ? "" : "s"}`);
    if (autonomyNote) parts.push(autonomyNote);
    text = parts.length > 0 ? `${parts.join(". ")}.` : "Reflection recommendations ready.";
  } else if (parsed.outcome === "failed") {
    text = "Reflection failed without details.";
  } else {
    text = "Reflection output ready for review.";
  }

  if (parsed.recommendations.length > 0) {
    const { updates, autonomyNote } = countWikiTargets(parsed.recommendations);
    const targetList = parsed.recommendations
      .filter((r) => !isAutonomyOrNoopNote(r) && r.target)
      .map((r) => r.target!)
      .slice(0, 3);
    const hasAutonomyMention = /autonomy/i.test(text);
    const extras: string[] = [];
    if (autonomyNote && !hasAutonomyMention) {
      extras.push(autonomyNote);
    } else if (
      updates > 0 &&
      targetList.length > 0 &&
      !/\/(?:domains|projects|roles|skills|root\.md)/.test(text)
    ) {
      const more = updates > targetList.length ? ` +${updates - targetList.length} more` : "";
      extras.push(`Targets: ${targetList.join(", ")}${more}`);
    }
    if (extras.length > 0) {
      const base = /[.!?]$/.test(text) ? text : `${text}.`;
      const candidate = `${base} ${extras.join(" · ")}`;
      if (candidate.length <= maxLength) {
        text = candidate;
      }
    }
  }

  if (text.length <= maxLength) return text;
  const slice = text.slice(0, Math.max(1, maxLength - 1));
  const lastSpace = slice.lastIndexOf(" ");
  return `${(lastSpace > maxLength * 0.6 ? slice.slice(0, lastSpace) : slice).trimEnd()}…`;
}

function formatSourceSummary(sources: readonly string[]): string | null {
  if (sources.length === 0) return null;
  let ledgerCount = 0;
  let threadCount = 0;
  let otherCount = 0;
  for (const s of sources) {
    if (s.startsWith("ledger:")) ledgerCount += 1;
    else if (s.startsWith("thread:")) threadCount += 1;
    else otherCount += 1;
  }
  const parts: string[] = [];
  if (ledgerCount > 0)
    parts.push(`${ledgerCount} ledger ${ledgerCount === 1 ? "entry" : "entries"}`);
  if (threadCount > 0) parts.push(`${threadCount} ${threadCount === 1 ? "thread" : "threads"}`);
  if (otherCount > 0) parts.push(`${otherCount} ${otherCount === 1 ? "ref" : "refs"}`);
  return parts.join(", ");
}

function renderRecommendationLines(
  rec: ReflectionRecommendation,
  index: number,
  options: { includeRules: boolean; includeWhy: boolean; includeSources: boolean },
): string[] {
  const num = index + 1;
  const lines: string[] = [];

  if (isAutonomyOrNoopNote(rec)) {
    const heading = rec.note ?? (rec.action && rec.action !== "noop" ? rec.action : "Note");
    if (options.includeWhy && rec.why) {
      lines.push(`${num}. **${heading}** — ${rec.why}`);
    } else {
      lines.push(`${num}. **${heading}**`);
    }
    return lines;
  }

  const target = rec.target ? `\`${rec.target}\`` : "Proposal";
  const action = rec.action ? ` — ${rec.action}` : "";
  lines.push(`${num}. **${target}**${action}`);

  if (options.includeRules) {
    if (rec.draftFrontmatter?.["summary"]) {
      lines.push(`   - Summary: ${rec.draftFrontmatter["summary"]}`);
    }
    for (const rule of rec.draftRules) {
      lines.push(`   - ${stripLeadingBullet(rule)}`);
    }
  }

  if (options.includeWhy && rec.why) {
    lines.push(`   - *Why:* ${rec.why}`);
  }

  if (options.includeSources) {
    const srcSummary = formatSourceSummary(rec.sources);
    if (srcSummary) lines.push(`   - *Sources:* ${srcSummary}`);
  }

  return lines;
}

function assembleMarkdown(
  parsed: ParsedReflectionOutput,
  options: {
    includeRules: boolean;
    includeWhy: boolean;
    includeSources: boolean;
    includeSkipped: boolean;
  },
): string {
  const sections: string[] = [];

  if (parsed.outcome === "noop") {
    return "No wiki updates needed.";
  }

  if (parsed.summary) {
    const summaryText =
      parsed.recommendations.length > 0 && !parsed.truncated
        ? parsed.summary.trim()
        : stripDanglingRef(parsed.summary);
    sections.push(summaryText);
  } else if (parsed.outcome === "failed") {
    sections.push("Reflection failed without details.");
  }

  if (parsed.recommendations.length > 0) {
    const recLines: string[] = [];
    for (let i = 0; i < parsed.recommendations.length; i++) {
      const itemLines = renderRecommendationLines(parsed.recommendations[i]!, i, options);
      recLines.push(...itemLines);
    }
    sections.push(recLines.join("\n"));
  }

  if (parsed.truncated) {
    sections.push("*Output was truncated. Open the worker tab to inspect the full reflection.*");
  }

  if (options.includeSkipped && parsed.skipped.length > 0) {
    sections.push(
      ["**Skipped**", ...parsed.skipped.map((s) => `- ${stripLeadingBullet(s)}`)].join("\n"),
    );
  }

  return sections.join("\n\n").trim();
}

/**
 * Formats a structured reflection worker output into clean, scannable Markdown.
 * Returns `null` when `raw` is not a reflection JSON payload.
 *
 * When `maxLength` is set (for Inbox bodies / TUI previews), it degrades gracefully
 * by dropping secondary details (sources -> skipped -> full draft rules) before
 * ever cutting mid-sentence or mid-token.
 */
export function formatReflectionMarkdown(
  raw: string,
  opts?: { readonly maxLength?: number },
): string | null {
  const parsed = parseReflectionPayload(raw);
  if (!parsed) return null;

  const maxLength = opts?.maxLength ?? DEFAULT_MAX_BODY_CHARS;
  const tiers = [
    { includeRules: true, includeWhy: true, includeSources: true, includeSkipped: true },
    { includeRules: true, includeWhy: true, includeSources: false, includeSkipped: true },
    { includeRules: true, includeWhy: false, includeSources: false, includeSkipped: false },
    { includeRules: false, includeWhy: true, includeSources: false, includeSkipped: false },
    { includeRules: false, includeWhy: false, includeSources: false, includeSkipped: false },
  ];

  for (const tier of tiers) {
    const rendered = assembleMarkdown(parsed, tier);
    if (rendered.length <= maxLength) return rendered;
  }

  const minimal = assembleMarkdown(parsed, tiers[tiers.length - 1]!);
  if (minimal.length <= maxLength) return minimal;
  const slice = minimal.slice(0, Math.max(1, maxLength - 1));
  const lastNewline = slice.lastIndexOf("\n");
  return `${(lastNewline > maxLength * 0.5 ? slice.slice(0, lastNewline) : slice).trimEnd()}…`;
}
