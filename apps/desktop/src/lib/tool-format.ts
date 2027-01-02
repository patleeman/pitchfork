// Humanized tool-name formatting for chat tool rows and collapsed tool tombstones.
// Strips provider/MCP prefixes, maps tool names to crisp verb labels with a category
// icon key, resolves raw entity IDs to human titles, extracts human subjects from valid
// or truncated JSON input/output, and summarizes tool runs without raw JSON or "0s".

export type ToolCategory =
  "read" | "edit" | "shell" | "worker" | "wiki" | "page" | "design" | "search" | "topic" | "tool";

export interface ToolDescriptor {
  /** Crisp verb label, e.g. "Started worker", "Read", "Ran". */
  label: string;
  category: ToolCategory;
}

/** Minimal shape shared by live turn tools, thread events and ledger CompactToolCalls. */
export interface ToolRunEntry {
  name?: string;
  tool?: string;
  label?: string;
  summary?: string;
  ok?: boolean;
  durationMs?: number;
}

export type ToolEntityKind = "thread" | "page" | "design" | "topic";

export interface ToolEntityLink {
  kind: ToolEntityKind;
  id: string;
}

export interface ToolEntityLookup {
  threads?: Readonly<Record<string, { readonly title?: string } | undefined>>;
  pages?: Readonly<Record<string, { readonly title?: string } | undefined>>;
  designs?: Readonly<Record<string, { readonly title?: string } | undefined>>;
  topics?: readonly { readonly id: string; readonly title: string }[];
  topicsById?: Readonly<Record<string, { readonly title?: string } | undefined>>;
}

export interface ToolCallDisplayInput {
  name: string;
  label?: string;
  summary?: string;
  input?: unknown;
  output?: string;
  ok?: boolean;
  status?: "pending" | "success" | "error";
  durationMs?: number;
}

export interface ToolCallDisplay {
  /** Crisp humanized action verb, e.g. "Inspected worker", "Updated topic". */
  verb: string;
  category: ToolCategory;
  /** Resolved human subject (title, file path, or label). Never a raw ULID or JSON blob. */
  subject?: string;
  /** Optional short non-JSON detail (e.g. "ready to land", "active", or concise error). */
  detail?: string;
  /** Clickable entity link when a thread, page, design, or topic ID is present. */
  link?: ToolEntityLink;
  /** True when the tool call failed. */
  failed: boolean;
}

export interface ExtractHumanSummaryOptions {
  /** Already-resolved human title/subject to avoid repeating. */
  knownTitle?: string;
  /** Already-displayed action verb to avoid repeating. */
  verb?: string;
  /** Whether to consider subject keys (`title`, `path`, `file`). Defaults to true. */
  includeSubject?: boolean;
}

const SUBJECT_KEYS = ["title", "path", "file"] as const;
const DETAIL_KEYS = ["error", "message", "landSummary", "summary", "status"] as const;
const ALL_HUMAN_KEYS = [...SUBJECT_KEYS, ...DETAIL_KEYS] as const;
const ENTITY_ID_KEYS = [
  "threadId",
  "thread_id",
  "pageId",
  "page_id",
  "designId",
  "design_id",
  "topicId",
  "topic_id",
  "id",
] as const;
const SUBJECT_MAX = 88;
const DETAIL_MAX = 96;

const RAW_ENTITY_ID_RE = /^(thr|pg|dsn|top|ent|inb)_[A-Za-z0-9_-]{3,}$/;
const EMBEDDED_ULID_RE = /\b(?:thr|pg|dsn|top|ent|inb)_[0-9][A-Za-z0-9]{9,}\b/g;
const NOISY_STATUSES = new Set([
  "ok",
  "okay",
  "success",
  "succeeded",
  "true",
  "false",
  "null",
  "undefined",
  "none",
]);

/**
 * Strips provider/MCP prefixes so `mcp_pitchfork_pitchfork_thread_fork`,
 * `mcp__github__search_prs`, `mcp_github_search` and `default_api:read_file`
 * all reduce to their bare tool name.
 */
export function stripToolPrefixes(rawName: string): string {
  let name = rawName.trim();
  if (name.startsWith("default_api:")) name = name.slice("default_api:".length);
  // mcp__<server>__<tool>
  name = name.replace(/^mcp__[^_]+__/, "");
  // mcp_<segment>_<same segment>_<tool> (doubled provider segment like mcp_pitchfork_pitchfork_)
  name = name.replace(/^mcp_([A-Za-z0-9-]+)_\1_/, "");
  // mcp_<server>_<tool>
  name = name.replace(/^mcp_[A-Za-z0-9-]+_/, "");
  return name;
}

const EXACT_LABELS: Record<string, ToolDescriptor> = {
  thread_fork: { label: "Started worker", category: "worker" },
  thread_read: { label: "Inspected worker", category: "worker" },
  thread_land: { label: "Landed worker", category: "worker" },
  thread_discard: { label: "Discarded worker", category: "worker" },
  thread_send: { label: "Messaged worker", category: "worker" },
  thread_steer: { label: "Steered worker", category: "worker" },
  thread_wait: { label: "Watched worker", category: "worker" },
  thread_peers: { label: "Checked workers", category: "worker" },
  thread_list: { label: "Checked workers", category: "worker" },
  topics_upsert: { label: "Updated topic", category: "topic" },
  topics_close: { label: "Closed topic", category: "topic" },
  topics_list: { label: "Checked topics", category: "topic" },
  pages_create: { label: "Created page", category: "page" },
  pages_edit: { label: "Edited page", category: "page" },
  pages_read: { label: "Read page", category: "page" },
  designs_create: { label: "Created design", category: "design" },
  designs_write_screen: { label: "Updated design", category: "design" },
  designs_read: { label: "Read design", category: "design" },
  workbench_open: { label: "Opened in Workbench", category: "tool" },
  workbench_state: { label: "Checked Workbench", category: "tool" },
  ledger_read: { label: "Read ledger", category: "read" },
  inbox_list: { label: "Checked inbox", category: "read" },
  inbox_resolve: { label: "Resolved inbox", category: "tool" },
  host_exec: { label: "Ran on host", category: "shell" },
  call_mcp_tool: { label: "Used tool", category: "tool" },
  wiki_propose: { label: "Updated wiki", category: "wiki" },
  wiki_read: { label: "Read wiki", category: "wiki" },
  wiki_node: { label: "Read wiki", category: "wiki" },
  wiki_lint: { label: "Linted wiki", category: "wiki" },
  read_file: { label: "Read", category: "read" },
  read: { label: "Read", category: "read" },
  view_file: { label: "Read", category: "read" },
  edit_file: { label: "Edited", category: "edit" },
  edit: { label: "Edited", category: "edit" },
  write_file: { label: "Wrote", category: "edit" },
  apply_patch: { label: "Patched", category: "edit" },
  run_command: { label: "Ran", category: "shell" },
  bash: { label: "Ran", category: "shell" },
  shell: { label: "Ran", category: "shell" },
  exec: { label: "Ran", category: "shell" },
  search: { label: "Searched", category: "search" },
  web_search: { label: "Searched", category: "search" },
  search_timeline: { label: "Searched", category: "search" },
};

function titleCaseWords(name: string): string {
  return name
    .split(/[\s_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function categoryForName(name: string): ToolCategory {
  if (name.startsWith("thread_") || name.startsWith("worker")) return "worker";
  if (name.startsWith("wiki")) return "wiki";
  if (name.startsWith("design") || name.startsWith("dsn_")) return "design";
  if (name.startsWith("page") || name.startsWith("pg_")) return "page";
  if (name.startsWith("topic")) return "topic";
  if (/(read|view|list|get|inspect|cat)/.test(name)) return "read";
  if (/(edit|write|patch|create|update|delete|remove)/.test(name)) return "edit";
  if (/(run|exec|bash|shell|command)/.test(name)) return "shell";
  if (name.includes("search")) return "search";
  return "tool";
}

const MCP_TOOL_NAME_KEYS = ["ToolName", "toolName", "tool_name"] as const;

function extractMcpToolNameFromObject(value: unknown, depth = 0): string | undefined {
  if (depth > 2 || value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of MCP_TOOL_NAME_KEYS) {
    const raw = record[key];
    if (typeof raw === "string") {
      const stripped = stripToolPrefixes(raw);
      if (stripped && stripped !== "call_mcp_tool") return stripped;
    }
  }
  return undefined;
}

function extractMcpToolNameFromLabel(label: string): string | undefined {
  const trimmed = label.trim();
  if (!trimmed) return undefined;
  const direct = stripToolPrefixes(trimmed);
  if (
    direct &&
    direct !== "call_mcp_tool" &&
    (Object.hasOwn(EXACT_LABELS, direct) || /^[a-z][a-z0-9]*_[a-z0-9_]+$/i.test(direct))
  ) {
    return direct;
  }
  for (const match of trimmed.matchAll(/\b([a-z][a-z0-9_]*_[a-z0-9_]+)\b/gi)) {
    const candidate = match[1];
    if (!candidate) continue;
    const stripped = stripToolPrefixes(candidate);
    if (stripped && stripped !== "call_mcp_tool" && Object.hasOwn(EXACT_LABELS, stripped)) {
      return stripped;
    }
  }
  return undefined;
}

/** Resolves the underlying MCP tool name wrapped inside a `call_mcp_tool` invocation. */
export function extractMcpInnerToolName(input?: unknown, label?: string): string | undefined {
  if (input !== undefined && input !== null) {
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (isRawJsonLike(trimmed)) {
        try {
          const fromJson = extractMcpToolNameFromObject(JSON.parse(trimmed));
          if (fromJson) return fromJson;
        } catch {
          const re = /"(?:ToolName|toolName|tool_name)"\s*:\s*"((?:\\.|[^"\\])*)"/;
          const match = re.exec(trimmed);
          if (match?.[1]) {
            const stripped = stripToolPrefixes(decodeJsonStringLiteral(match[1]));
            if (stripped && stripped !== "call_mcp_tool") return stripped;
          }
        }
      }
    } else if (typeof input === "object") {
      const fromObj = extractMcpToolNameFromObject(input);
      if (fromObj) return fromObj;
    }
  }
  if (label) {
    return extractMcpToolNameFromLabel(label);
  }
  return undefined;
}

/** Humanizes a raw (possibly prefixed) tool name into a label + category. */
export function humanizeTool(rawName: string): ToolDescriptor {
  const name = stripToolPrefixes(rawName);
  const exact = EXACT_LABELS[name];
  if (exact) return exact;
  const category = categoryForName(name);
  return { label: titleCaseWords(name) || "Tool", category };
}

/** Returns true when a trimmed string is a raw Pitchfork entity ID (`thr_...`, `pg_...`, etc.). */
export function looksLikeRawEntityId(raw: string): boolean {
  return RAW_ENTITY_ID_RE.test(raw.trim());
}

function entityLinkFromId(raw: string): ToolEntityLink | undefined {
  const id = raw.trim();
  if (!RAW_ENTITY_ID_RE.test(id)) return undefined;
  if (id.startsWith("thr_")) return { kind: "thread", id };
  if (id.startsWith("pg_")) return { kind: "page", id };
  if (id.startsWith("dsn_")) return { kind: "design", id };
  if (id.startsWith("top_")) return { kind: "topic", id };
  return undefined;
}

function isRawJsonLike(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[") || /^"[A-Za-z0-9_]+"\s*:/.test(trimmed);
}

function normalizeForCompare(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function sanitizeText(raw: string, maxLen: number): string {
  let out = raw.replace(/\s+/g, " ").trim();
  // Never surface a doubled "error error" token from provider summaries.
  out = out.replace(/\berror\b(\s+error\b)+/gi, "error");
  if (out.length > maxLen) out = `${out.slice(0, maxLen - 1).trimEnd()}…`;
  return out;
}

export function sanitizeToolSubject(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || isRawJsonLike(trimmed) || looksLikeRawEntityId(trimmed)) return "";
  return sanitizeText(trimmed, SUBJECT_MAX);
}

function decodeJsonStringLiteral(escaped: string): string {
  try {
    return JSON.parse(`"${escaped}"`) as string;
  } catch {
    return escaped
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\n/g, " ")
      .replace(/\\r/g, " ")
      .replace(/\\t/g, " ");
  }
}

function formatStatusValue(raw: string): string | undefined {
  const cleaned = raw.replace(/\s+/g, " ").trim().toLowerCase();
  if (!cleaned || NOISY_STATUSES.has(cleaned) || looksLikeRawEntityId(cleaned)) return undefined;
  return cleaned.replace(/_/g, " ");
}

function cleanPlainTextWithLookup(raw: string, lookup?: ToolEntityLookup): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || isRawJsonLike(trimmed) || looksLikeRawEntityId(trimmed)) return undefined;
  const replaced = trimmed.replace(EMBEDDED_ULID_RE, (match) => {
    const link = entityLinkFromId(match);
    if (link && lookup) {
      const resolved = resolveEntityTitle(link, lookup);
      if (resolved) return resolved;
    }
    return "";
  });
  const collapsed = replaced
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[:\-–—·,\s]+|[:\-–—·,\s]+$/g, "")
    .trim();
  if (!collapsed || isRawJsonLike(collapsed) || looksLikeRawEntityId(collapsed)) return undefined;
  return sanitizeText(collapsed, DETAIL_MAX);
}

interface ScannedFields {
  subject?: string;
  detail?: string;
  links: ToolEntityLink[];
}

function pushUniqueLink(links: ToolEntityLink[], id: string): void {
  const link = entityLinkFromId(id);
  if (!link) return;
  if (!links.some((existing) => existing.kind === link.kind && existing.id === link.id)) {
    links.push(link);
  }
}

function cleanFieldValue(
  key: string,
  rawValue: string,
  knownTitleNorm: string,
  verbNorm: string,
): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || looksLikeRawEntityId(trimmed) || isRawJsonLike(trimmed)) return undefined;
  if (key === "status") return formatStatusValue(trimmed);
  const sanitized = sanitizeText(
    trimmed,
    key === "title" || key === "path" || key === "file" ? SUBJECT_MAX : DETAIL_MAX,
  );
  if (!sanitized || looksLikeRawEntityId(sanitized) || isRawJsonLike(sanitized)) return undefined;
  const norm = normalizeForCompare(sanitized);
  if (knownTitleNorm && norm === knownTitleNorm) return undefined;
  if (verbNorm && norm === verbNorm) return undefined;
  return sanitized;
}

function collectFromParsedValue(
  value: unknown,
  foundValues: Map<string, string[]>,
  links: ToolEntityLink[],
  depth = 0,
): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === "string") {
    pushUniqueLink(links, value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectFromParsedValue(item, foundValues, links, depth + 1);
    }
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const key of ENTITY_ID_KEYS) {
    const v = record[key];
    if (typeof v === "string") pushUniqueLink(links, v);
  }
  for (const key of ALL_HUMAN_KEYS) {
    const v = record[key];
    if (typeof v === "string" && v.trim().length > 0) {
      const list = foundValues.get(key) ?? [];
      list.push(v);
      foundValues.set(key, list);
    }
  }
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string" && RAW_ENTITY_ID_RE.test(v.trim())) {
      pushUniqueLink(links, v);
    } else if (v !== null && typeof v === "object") {
      // Avoid recursing into huge unrelated blobs after finding plenty of info.
      if (k !== "events" && k !== "history" && k !== "trace") {
        collectFromParsedValue(v, foundValues, links, depth + 1);
      }
    }
  }
}

function collectFromTruncatedJson(
  raw: string,
  foundValues: Map<string, string[]>,
  links: ToolEntityLink[],
): void {
  const fieldRe = /"([A-Za-z0-9_]+)"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  for (const match of raw.matchAll(fieldRe)) {
    const key = match[1];
    const encoded = match[2];
    if (!key || encoded === undefined) continue;
    const decoded = decodeJsonStringLiteral(encoded);
    if (
      ENTITY_ID_KEYS.includes(key as (typeof ENTITY_ID_KEYS)[number]) ||
      RAW_ENTITY_ID_RE.test(decoded.trim())
    ) {
      pushUniqueLink(links, decoded);
    }
    if (
      ALL_HUMAN_KEYS.includes(key as (typeof ALL_HUMAN_KEYS)[number]) &&
      decoded.trim().length > 0
    ) {
      const list = foundValues.get(key) ?? [];
      list.push(decoded);
      foundValues.set(key, list);
    }
  }
}

function scanSource(value: unknown, opts: ExtractHumanSummaryOptions = {}): ScannedFields {
  const foundValues = new Map<string, string[]>();
  const links: ToolEntityLink[] = [];
  if (value === undefined || value === null) return { links };

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { links };
    if (RAW_ENTITY_ID_RE.test(trimmed)) {
      pushUniqueLink(links, trimmed);
      return { links };
    }
    if (!isRawJsonLike(trimmed)) {
      return { links };
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      collectFromParsedValue(parsed, foundValues, links);
    } catch {
      collectFromTruncatedJson(trimmed, foundValues, links);
    }
  } else if (typeof value === "object") {
    collectFromParsedValue(value, foundValues, links);
  }

  const knownTitleNorm = opts.knownTitle ? normalizeForCompare(opts.knownTitle) : "";
  const verbNorm = opts.verb ? normalizeForCompare(opts.verb) : "";
  const includeSubject = opts.includeSubject ?? true;

  let subject: string | undefined;
  if (includeSubject) {
    for (const key of SUBJECT_KEYS) {
      const candidates = foundValues.get(key);
      if (!candidates) continue;
      for (const candidate of candidates) {
        const cleaned = cleanFieldValue(key, candidate, "", verbNorm);
        if (cleaned) {
          subject = cleaned;
          break;
        }
      }
      if (subject) break;
    }
  }

  let detail: string | undefined;
  const effectiveTitleNorm = knownTitleNorm || (subject ? normalizeForCompare(subject) : "");
  for (const key of DETAIL_KEYS) {
    const candidates = foundValues.get(key);
    if (!candidates) continue;
    for (const candidate of candidates) {
      const cleaned = cleanFieldValue(key, candidate, effectiveTitleNorm, verbNorm);
      if (cleaned) {
        detail = cleaned;
        break;
      }
    }
    if (detail) break;
  }

  return { subject, detail, links };
}

/**
 * Extracts a short, human-readable summary from valid OR truncated raw JSON strings
 * (and passes clean non-JSON strings through sanitized). Never returns raw JSON braces,
 * quotes, or raw entity IDs like `thr_...` / `top_...`.
 */
export function extractHumanSummaryFromRaw(
  raw: string,
  opts: ExtractHumanSummaryOptions = {},
): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || looksLikeRawEntityId(trimmed)) return undefined;

  const knownTitleNorm = opts.knownTitle ? normalizeForCompare(opts.knownTitle) : "";
  const verbNorm = opts.verb ? normalizeForCompare(opts.verb) : "";

  if (!isRawJsonLike(trimmed)) {
    const cleaned = cleanPlainTextWithLookup(trimmed);
    if (!cleaned) return undefined;
    const norm = normalizeForCompare(cleaned);
    if (knownTitleNorm && norm === knownTitleNorm) return undefined;
    if (verbNorm && norm === verbNorm) return undefined;
    return cleaned;
  }

  const scanned = scanSource(trimmed, opts);
  const includeSubject = opts.includeSubject ?? true;
  if (includeSubject && scanned.subject) {
    const norm = normalizeForCompare(scanned.subject);
    if (!knownTitleNorm || norm !== knownTitleNorm) return scanned.subject;
  }
  return scanned.detail;
}

function resolveEntityTitle(link: ToolEntityLink, lookup?: ToolEntityLookup): string | undefined {
  if (!lookup) return undefined;
  let raw: string | undefined;
  switch (link.kind) {
    case "thread":
      raw = lookup.threads?.[link.id]?.title;
      break;
    case "page":
      raw = lookup.pages?.[link.id]?.title;
      break;
    case "design":
      raw = lookup.designs?.[link.id]?.title;
      break;
    case "topic":
      raw =
        lookup.topicsById?.[link.id]?.title ?? lookup.topics?.find((t) => t.id === link.id)?.title;
      break;
  }
  if (!raw) return undefined;
  const cleaned = sanitizeToolSubject(raw);
  return cleaned || undefined;
}

function preferredEntityKindForCategory(category: ToolCategory): ToolEntityKind | undefined {
  switch (category) {
    case "worker":
      return "thread";
    case "page":
      return "page";
    case "design":
      return "design";
    case "topic":
      return "topic";
    default:
      return undefined;
  }
}

function pickPrimaryLink(
  links: readonly ToolEntityLink[],
  category: ToolCategory,
): ToolEntityLink | undefined {
  if (links.length === 0) return undefined;
  const preferred = preferredEntityKindForCategory(category);
  if (preferred) {
    const match = links.find((l) => l.kind === preferred);
    if (match) return match;
  }
  return links[0];
}

/**
 * Formats a tool call row into a crisp action verb, resolved human subject,
 * optional short non-JSON detail, and optional clickable entity link.
 */
export function formatToolCallDisplay(
  entry: ToolCallDisplayInput,
  lookup?: ToolEntityLookup,
): ToolCallDisplay {
  const bareName = stripToolPrefixes(entry.name);
  const innerToolName =
    bareName === "call_mcp_tool" ? extractMcpInnerToolName(entry.input, entry.label) : undefined;
  const desc = innerToolName ? humanizeTool(innerToolName) : humanizeTool(entry.name);
  const verb = desc.label;
  const verbNorm = normalizeForCompare(verb);
  const failed = entry.ok === false || entry.status === "error";

  const links: ToolEntityLink[] = [];
  let labelSubject: string | undefined;
  let labelDetail: string | undefined;

  if (entry.label) {
    const trimmedLabel = entry.label.trim();
    const strippedLabel = stripToolPrefixes(trimmedLabel);
    const labelIsWrapperOrInnerTool =
      bareName === "call_mcp_tool" &&
      (strippedLabel === "call_mcp_tool" ||
        normalizeForCompare(trimmedLabel) === "call mcp tool" ||
        (innerToolName !== undefined &&
          (strippedLabel === innerToolName ||
            extractMcpToolNameFromLabel(trimmedLabel) === innerToolName)));
    if (RAW_ENTITY_ID_RE.test(trimmedLabel)) {
      pushUniqueLink(links, trimmedLabel);
    } else if (isRawJsonLike(trimmedLabel)) {
      const scannedLabel = scanSource(trimmedLabel, { verb });
      for (const l of scannedLabel.links) pushUniqueLink(links, l.id);
      labelSubject = scannedLabel.subject;
      labelDetail = scannedLabel.detail;
    } else if (trimmedLabel.length > 0 && !labelIsWrapperOrInnerTool) {
      const cleaned = sanitizeToolSubject(trimmedLabel);
      if (cleaned && normalizeForCompare(cleaned) !== verbNorm) {
        labelSubject = cleaned;
      }
    }
  }

  const scannedInput = scanSource(entry.input, { verb });
  const scannedSummary =
    entry.summary !== undefined ? scanSource(entry.summary, { verb }) : { links: [] };
  const scannedOutput =
    entry.output !== undefined ? scanSource(entry.output, { verb }) : { links: [] };

  for (const l of scannedInput.links) pushUniqueLink(links, l.id);
  for (const l of scannedSummary.links) pushUniqueLink(links, l.id);
  for (const l of scannedOutput.links) pushUniqueLink(links, l.id);

  const link = pickPrimaryLink(links, desc.category);
  const resolvedTitle = link ? resolveEntityTitle(link, lookup) : undefined;

  let subject =
    resolvedTitle ??
    labelSubject ??
    scannedInput.subject ??
    scannedSummary.subject ??
    scannedOutput.subject;

  if (!subject && desc.category === "shell" && entry.input && typeof entry.input === "object") {
    const rec = entry.input as Record<string, unknown>;
    const rawCmd = rec["command"] ?? rec["cmd"];
    if (typeof rawCmd === "string") {
      const cleaned = sanitizeToolSubject(rawCmd);
      if (cleaned) subject = cleaned;
    }
  }

  if (subject && (isRawJsonLike(subject) || looksLikeRawEntityId(subject))) {
    subject = undefined;
  }

  const subjectNorm = subject ? normalizeForCompare(subject) : "";
  if (subject && subjectNorm === verbNorm) {
    subject = undefined;
  }

  let detail: string | undefined;
  if (entry.summary && entry.summary.trim().length > 0) {
    if (isRawJsonLike(entry.summary)) {
      detail = extractHumanSummaryFromRaw(entry.summary, {
        knownTitle: subject,
        verb,
        includeSubject: false,
      });
    } else {
      const cleaned = cleanPlainTextWithLookup(entry.summary, lookup);
      if (cleaned) {
        const norm = normalizeForCompare(cleaned);
        if (norm !== subjectNorm && norm !== verbNorm) detail = cleaned;
      }
    }
  }

  if (!detail && labelDetail) {
    const norm = normalizeForCompare(labelDetail);
    if (norm !== subjectNorm && norm !== verbNorm) detail = labelDetail;
  }

  if (!detail && scannedOutput.detail) {
    const norm = normalizeForCompare(scannedOutput.detail);
    if (norm !== subjectNorm && norm !== verbNorm && (failed || !subject)) {
      detail = scannedOutput.detail;
    }
  }

  if (detail && (isRawJsonLike(detail) || looksLikeRawEntityId(detail))) {
    detail = undefined;
  }

  // Never stutter "Started worker Foo Started worker Foo" when providers repeat the action in summary.
  if (detail && subject) {
    const detailNorm = normalizeForCompare(detail);
    const combinedNorm = `${verbNorm} ${subjectNorm}`;
    if (
      detailNorm === combinedNorm ||
      detailNorm === `started supervisor ${subjectNorm}` ||
      detailNorm === `started worker ${subjectNorm}`
    ) {
      detail = undefined;
    }
  }

  return {
    verb,
    category: desc.category,
    ...(subject ? { subject } : {}),
    ...(detail ? { detail } : {}),
    ...(link ? { link } : {}),
    failed,
  };
}

/**
 * Extracts a human subject from tool input or output JSON (`title`, `path`,
 * `file`, `summary`). Handles both valid and truncated JSON and returns undefined
 * for raw payloads that only contain ids so a collapsed row never dumps JSON.
 */
export function extractToolSubject(input?: unknown, output?: string): string | undefined {
  const fromInput = scanSource(input);
  if (fromInput.subject) return fromInput.subject;
  if (fromInput.detail) return fromInput.detail;
  const fromOutput = scanSource(output);
  if (fromOutput.subject) return fromOutput.subject;
  return fromOutput.detail;
}

const CATEGORY_VERBS: Record<ToolCategory, string> = {
  read: "Read",
  edit: "Edited",
  shell: "Ran",
  worker: "Updated",
  wiki: "Updated",
  page: "Edited",
  design: "Updated",
  search: "Searched",
  topic: "Updated",
  tool: "Ran",
};

const CATEGORY_NOUNS: Record<ToolCategory, [string, string]> = {
  read: ["file", "files"],
  edit: ["file", "files"],
  shell: ["command", "commands"],
  worker: ["worker", "workers"],
  wiki: ["wiki page", "wiki pages"],
  page: ["page", "pages"],
  design: ["design", "designs"],
  search: ["search", "searches"],
  topic: ["topic", "topics"],
  tool: ["tool", "tools"],
};

const WORKER_ACTION_SUMMARY: Record<
  string,
  { verb: string; singular: string; plural: string; exactPhrase?: string }
> = {
  "Started worker": { verb: "Started", singular: "worker", plural: "workers" },
  "Inspected worker": { verb: "Inspected", singular: "worker", plural: "workers" },
  "Landed worker": { verb: "Landed", singular: "worker", plural: "workers" },
  "Discarded worker": { verb: "Discarded", singular: "worker", plural: "workers" },
  "Messaged worker": { verb: "Messaged", singular: "worker", plural: "workers" },
  "Steered worker": { verb: "Steered", singular: "worker", plural: "workers" },
  "Watched worker": { verb: "Watched", singular: "worker", plural: "workers" },
  "Checked workers": {
    verb: "Checked",
    singular: "workers",
    plural: "workers",
    exactPhrase: "Checked workers",
  },
};

const SINGLE_CALL_EXACT_PHRASES = new Set([
  "Checked workers",
  "Checked topics",
  "Checked inbox",
  "Checked Workbench",
  "Opened in Workbench",
  "Read ledger",
]);

function leadingVerbOf(label: string): string | undefined {
  const first = label.trim().split(/\s+/)[0];
  if (!first) return undefined;
  return /^[A-Z][a-z]+$/.test(first) ? first : undefined;
}

function formatDuration(ms: number): string {
  if (ms < 60_000) {
    const seconds = ms / 1000;
    return `${seconds >= 10 ? Math.round(seconds) : Math.round(seconds * 10) / 10}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const rest = Math.round((ms % 60_000) / 1000);
  return rest > 0 ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

/**
 * Crisp single-line summary of a settled tool run, e.g.
 * "Read 4 files, ran 1 command · 1.8s" or "Inspected 1 worker, landed 1 worker, updated 1 topic".
 * Omits duration when under 500ms so rows never display "· 0s".
 */
export function summarizeToolRun(tools: readonly ToolRunEntry[], durationMs?: number): string {
  interface Bucket {
    count: number;
    category: ToolCategory;
    verbs: Set<string>;
    labels: Set<string>;
    workerSpec?: { verb: string; singular: string; plural: string; exactPhrase?: string };
  }

  const buckets = new Map<string, Bucket>();
  for (const t of tools) {
    const raw = t.name ?? t.tool ?? "";
    const innerToolName =
      stripToolPrefixes(raw) === "call_mcp_tool"
        ? extractMcpInnerToolName(undefined, t.label)
        : undefined;
    const { label, category } = humanizeTool(innerToolName ?? raw);
    const workerSpec = category === "worker" ? WORKER_ACTION_SUMMARY[label] : undefined;
    const key = workerSpec ? `worker:${label}` : category;
    const existing = buckets.get(key) ?? {
      count: 0,
      category,
      verbs: new Set<string>(),
      labels: new Set<string>(),
      ...(workerSpec ? { workerSpec } : {}),
    };
    existing.count += 1;
    const v = leadingVerbOf(label);
    if (v) existing.verbs.add(v);
    existing.labels.add(label);
    buckets.set(key, existing);
  }

  const parts: string[] = [];
  let first = true;
  for (const bucket of buckets.values()) {
    let phrase: string;
    const onlyLabel = bucket.labels.size === 1 ? [...bucket.labels][0] : undefined;
    if (bucket.workerSpec) {
      if (bucket.workerSpec.exactPhrase && bucket.count === 1) {
        phrase = bucket.workerSpec.exactPhrase;
      } else {
        const noun = bucket.count === 1 ? bucket.workerSpec.singular : bucket.workerSpec.plural;
        phrase = `${bucket.workerSpec.verb} ${bucket.count} ${noun}`;
      }
    } else if (onlyLabel && bucket.count === 1 && SINGLE_CALL_EXACT_PHRASES.has(onlyLabel)) {
      phrase = onlyLabel;
    } else {
      const [singular, plural] = CATEGORY_NOUNS[bucket.category];
      const exactVerb =
        bucket.verbs.size === 1 &&
        (bucket.category === "page" ||
          bucket.category === "design" ||
          bucket.category === "topic" ||
          bucket.category === "wiki" ||
          bucket.category === "edit")
          ? [...bucket.verbs][0]
          : undefined;
      const verb = exactVerb ?? CATEGORY_VERBS[bucket.category];
      phrase = `${verb} ${bucket.count} ${bucket.count === 1 ? singular : plural}`;
    }
    parts.push(first ? phrase : lowerFirst(phrase));
    first = false;
  }

  let out = parts.slice(0, 3).join(", ");
  if (parts.length > 3) out += ` +${parts.length - 3} more`;
  if (!out) out = "Ran 0 tools";
  const totalMs = durationMs ?? tools.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
  if (totalMs >= 500) out += ` · ${formatDuration(totalMs)}`;
  return out;
}
