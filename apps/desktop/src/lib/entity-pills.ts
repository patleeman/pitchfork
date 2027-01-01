// Pure entity-pill parsing, resolution, HTML rendering, and safe DOM hydration
// for inline Pitchfork entity IDs (`thr_`, `pg_`, `dsn_`, `top_`) inside Markdown.
// Keeps zero imports from `app.ts` or Node APIs so it works in standalone `tsc` and tests.

export type EntityPillKind = "thread" | "page" | "design" | "topic";

export type EntityPillStatusTone = "active" | "waiting" | "done";

export interface EntityPillRef {
  readonly kind: EntityPillKind;
  readonly id: string;
}

export interface ResolvedEntityPill extends EntityPillRef {
  readonly label: string;
  readonly title: string;
  readonly resolved: boolean;
  readonly statusTone?: EntityPillStatusTone;
  readonly screen?: string;
  readonly explicitTitle?: boolean;
}

export interface EntityPillLookup {
  readonly threads?: Readonly<
    Record<
      string,
      { readonly title?: string; readonly status?: string; readonly sealedAt?: string } | undefined
    >
  >;
  readonly pages?: Readonly<Record<string, { readonly title?: string } | undefined>>;
  readonly designs?: Readonly<Record<string, { readonly title?: string } | undefined>>;
  readonly topics?: readonly { readonly id: string; readonly title: string }[];
  readonly topicsById?: Readonly<Record<string, { readonly title?: string } | undefined>>;
}

export type EntityPillResolver = (kind: EntityPillKind, id: string) => ResolvedEntityPill | null;

const KIND_LABELS: Readonly<Record<EntityPillKind, string>> = {
  thread: "Thread",
  page: "Page",
  design: "Design",
  topic: "Topic",
};

const PREFIX_TO_KIND: Readonly<Record<string, EntityPillKind>> = {
  thr: "thread",
  pg: "page",
  dsn: "design",
  top: "topic",
};

const QUICK_PREFIX_RE = /\b(?:thr|pg|dsn|top)_[A-Za-z0-9]/;
const EXACT_ENTITY_ID_RE = /^(thr|pg|dsn|top)_([A-Za-z0-9_-]{3,})$/;
const ULID_BODY_RE = /^[0-9][A-Za-z0-9]{15,31}$/;
const PROSE_ENTITY_RE =
  /(^|[^A-Za-z0-9_/:.-])((thr|pg|dsn|top)_[A-Za-z0-9_-]{3,})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
const INLINE_URL_RE = /^(?:https?:\/\/|file:\/\/|mailto:|(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\/)/i;
const DIRECTIVE_OPEN_RE = /^::(?:page|design|next)\{/;
const SKIP_TAG_NAMES = new Set(["pre", "a", "button", "script", "style", "textarea"]);
const HTML_TAG_OR_CODE_RE =
  /<!--[\s\S]*?-->|<code(?:\s[^>]*)?>([^<]*)<\/code\s*>|<(\/?)([A-Za-z][A-Za-z0-9-]*)(?:\s[^>]*)?\/?>/gi;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function unescapeSimpleEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Fast pre-check before running entity-pill scanning on a Markdown or HTML string. */
export function containsPotentialEntityId(text: string): boolean {
  return QUICK_PREFIX_RE.test(text);
}

/** Returns true when an entity ID body looks like a Pitchfork ULID (e.g. `01MAYAXHHZD056G4F1EX9BTA4F`). */
export function isUlidEntityId(id: string): boolean {
  const match = EXACT_ENTITY_ID_RE.exec(id.trim());
  const body = match?.[2];
  return body !== undefined && ULID_BODY_RE.test(body);
}

/** Parses an exact Pitchfork entity ID (`thr_...`, `pg_...`, `dsn_...`, `top_...`). */
export function parseEntityId(raw: string): EntityPillRef | null {
  const id = raw.trim();
  const match = EXACT_ENTITY_ID_RE.exec(id);
  if (!match) return null;
  const prefix = match[1];
  const kind = prefix ? PREFIX_TO_KIND[prefix] : undefined;
  if (!kind) return null;
  return { kind, id };
}

/** Formats a compact clickable fallback label such as `Thread · 01MA…TA4F`. */
export function formatShortEntityLabel(kind: EntityPillKind, id: string): string {
  const kindLabel = KIND_LABELS[kind];
  const sep = id.indexOf("_");
  const body = sep >= 0 ? id.slice(sep + 1) : id;
  if (body.length > 9) {
    return `${kindLabel} · ${body.slice(0, 4)}…${body.slice(-4)}`;
  }
  return `${kindLabel} · ${body}`;
}

/** Maps thread lifecycle status to the compact 5px status dot tone. */
export function threadStatusTone(
  status?: string,
  sealedAt?: string,
): EntityPillStatusTone | undefined {
  if (!status && !sealedAt) return undefined;
  if (sealedAt) return "done";
  switch (status) {
    case "active":
      return "active";
    case "ready_to_land":
    case "waiting_approval":
    case "waiting_human":
    case "waiting_children":
      return "waiting";
    case "landed":
    case "discarded":
    case "interrupted":
    case "failed":
      return "done";
    default:
      return undefined;
  }
}

function cleanResolvedTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

/**
 * Resolves an entity ID against loaded stores. Known entries return their human title
 * (and optional thread status dot). Unknown ULID-shaped IDs fall back to a clickable
 * short label (`Thread · 01MA…TA4F`); unknown non-ULID identifiers return `null` so
 * snake_case code names like `pg_dump` or `top_k` stay untouched.
 */
export function resolveEntityPillFromLookup(
  kind: EntityPillKind,
  id: string,
  lookup?: EntityPillLookup,
): ResolvedEntityPill | null {
  let rawTitle: string | undefined;
  let statusTone: EntityPillStatusTone | undefined;
  let known = false;

  if (lookup) {
    switch (kind) {
      case "thread": {
        const thread = lookup.threads?.[id];
        if (thread) {
          known = true;
          rawTitle = thread.title;
          statusTone = threadStatusTone(thread.status, thread.sealedAt);
        }
        break;
      }
      case "page": {
        const page = lookup.pages?.[id];
        if (page) {
          known = true;
          rawTitle = page.title;
        }
        break;
      }
      case "design": {
        const design = lookup.designs?.[id];
        if (design) {
          known = true;
          rawTitle = design.title;
        }
        break;
      }
      case "topic": {
        const topic = lookup.topicsById?.[id] ?? lookup.topics?.find((t) => t.id === id);
        if (topic) {
          known = true;
          rawTitle = topic.title;
        }
        break;
      }
    }
  }

  const resolvedTitle = cleanResolvedTitle(rawTitle);
  if (resolvedTitle) {
    return {
      kind,
      id,
      label: resolvedTitle,
      title: `${resolvedTitle} (${id})`,
      resolved: true,
      ...(statusTone ? { statusTone } : {}),
    };
  }

  if (known || isUlidEntityId(id)) {
    const label = formatShortEntityLabel(kind, id);
    return {
      kind,
      id,
      label,
      title: `${label} (${id})`,
      resolved: false,
      ...(statusTone ? { statusTone } : {}),
    };
  }

  return null;
}

/** Creates an `EntityPillResolver` backed by a static lookup snapshot. */
export function createEntityPillResolver(lookup: EntityPillLookup): EntityPillResolver {
  return (kind, id) => resolveEntityPillFromLookup(kind, id, lookup);
}

/** Renders one compact, monochrome clickable inline entity pill button. */
export function renderEntityPillHtml(pill: ResolvedEntityPill): string {
  const safeKind = escapeHtml(pill.kind);
  const safeId = escapeHtml(pill.id);
  const safeLabel = escapeHtml(pill.label);
  const safeTitle = escapeHtml(pill.title);
  const resolvedAttr = pill.resolved ? "1" : "0";
  const screenAttr = pill.screen ? ` data-design-screen="${escapeHtml(pill.screen)}"` : "";
  const explicitAttr = pill.explicitTitle ? ' data-entity-title-explicit="1"' : "";
  const dotHtml = pill.statusTone
    ? `<span class="md-entity-pill-dot" data-entity-status="${pill.statusTone}" aria-hidden="true"></span>`
    : "";
  return `<button type="button" class="md-entity-pill" data-entity-kind="${safeKind}" data-entity-id="${safeId}" data-entity-resolved="${resolvedAttr}"${screenAttr}${explicitAttr} title="${safeTitle}"><span class="md-entity-pill-icon" data-entity-icon="${safeKind}" aria-hidden="true"></span>${dotHtml}<span class="md-entity-pill-label">${safeLabel}</span></button>`;
}

function findDirectiveEnd(text: string, startIdx: number): number {
  const braceIdx = text.indexOf("{", startIdx);
  if (braceIdx === -1) return text.length;
  let depth = 0;
  let quote: '"' | "&quot;" | null = null;

  for (let i = braceIdx; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === "\n") return i;
    if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "&quot;") {
      if (ch === "\\") {
        i++;
      } else if (text.startsWith("&quot;", i)) {
        quote = null;
        i += 5;
      }
      continue;
    }
    if (ch === '"') {
      quote = '"';
      continue;
    }
    if (text.startsWith("&quot;", i)) {
      quote = "&quot;";
      i += 5;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function findUrlEnd(text: string, startIdx: number): number {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i] as string;
    if (/\s/.test(ch) || ch === "<" || ch === ">" || ch === '"' || ch === "'") break;
    if (text.startsWith("&quot;", i) || text.startsWith("&lt;", i) || text.startsWith("&gt;", i)) {
      break;
    }
    i++;
  }
  return i;
}

function replaceProseEntities(text: string, resolve: EntityPillResolver): string {
  if (!containsPotentialEntityId(text)) return text;

  let out = "";
  let i = 0;
  let plainStart = 0;

  const flushPlain = (endIdx: number) => {
    if (endIdx <= plainStart) return;
    const slice = text.slice(plainStart, endIdx);
    out += slice.replace(PROSE_ENTITY_RE, (full, lead: string, id: string) => {
      const ref = parseEntityId(id);
      if (!ref) return full;
      const pill = resolve(ref.kind, ref.id);
      if (!pill) return full;
      return `${lead}${renderEntityPillHtml(pill)}`;
    });
  };

  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === ":" && text[i + 1] === ":" && DIRECTIVE_OPEN_RE.test(text.slice(i))) {
      flushPlain(i);
      const end = findDirectiveEnd(text, i);
      out += text.slice(i, end);
      i = end;
      plainStart = i;
      continue;
    }

    const prev = i > 0 ? (text[i - 1] as string) : "";
    const atTokenStart = i === 0 || !/[A-Za-z0-9_.-]/.test(prev);
    if (atTokenStart && /[A-Za-z0-9]/.test(ch)) {
      const candidateEnd = findUrlEnd(text, i);
      if (candidateEnd > i && INLINE_URL_RE.test(text.slice(i, candidateEnd))) {
        flushPlain(i);
        out += text.slice(i, candidateEnd);
        i = candidateEnd;
        plainStart = i;
        continue;
      }
    }

    // Advance straight to the next potential protected token (`::` or word start).
    const nextColon = text.indexOf("::", i + 1);
    let jump = text.length;
    if (nextColon !== -1 && nextColon < jump) jump = nextColon;
    for (let k = i + 1; k < jump; k++) {
      const prevK = text[k - 1] as string;
      if (!/[A-Za-z0-9_.-]/.test(prevK)) {
        jump = k;
        break;
      }
    }
    i = jump;
  }

  flushPlain(text.length);
  return out;
}

/**
 * Replaces bare and single-backticked Pitchfork entity IDs inside rendered Markdown HTML
 * with clickable `.md-entity-pill` buttons while leaving fenced code blocks (`<pre>`),
 * links (`<a>`), buttons (`<button>`), HTML attributes, URLs, and `::page`/`::design`/`::next`
 * directives untouched.
 */
export function transformEntityPillsInHtml(html: string, resolver?: EntityPillResolver): string {
  if (!html || !containsPotentialEntityId(html)) return html;
  const resolve: EntityPillResolver =
    resolver ?? ((kind, id) => resolveEntityPillFromLookup(kind, id));

  let out = "";
  let lastIndex = 0;
  let skipDepth = 0;
  HTML_TAG_OR_CODE_RE.lastIndex = 0;

  let match = HTML_TAG_OR_CODE_RE.exec(html);
  while (match !== null) {
    const start = match.index;
    const raw = match[0];
    const codeInner = match[1];
    const isClosing = match[2] === "/";
    const tagName = match[3]?.toLowerCase();

    if (start > lastIndex) {
      const textChunk = html.slice(lastIndex, start);
      out += skipDepth === 0 ? replaceProseEntities(textChunk, resolve) : textChunk;
    }

    if (codeInner !== undefined) {
      if (skipDepth === 0) {
        const decoded = unescapeSimpleEntities(codeInner).trim();
        const ref = parseEntityId(decoded);
        const pill = ref ? resolve(ref.kind, ref.id) : null;
        out += pill ? renderEntityPillHtml(pill) : raw;
      } else {
        out += raw;
      }
    } else {
      if (tagName && SKIP_TAG_NAMES.has(tagName) && !raw.endsWith("/>")) {
        if (isClosing) {
          skipDepth = Math.max(0, skipDepth - 1);
        } else {
          skipDepth++;
        }
      }
      out += raw;
    }

    lastIndex = HTML_TAG_OR_CODE_RE.lastIndex;
    match = HTML_TAG_OR_CODE_RE.exec(html);
  }

  if (lastIndex < html.length) {
    const tail = html.slice(lastIndex);
    out += skipDepth === 0 ? replaceProseEntities(tail, resolve) : tail;
  }

  return out;
}

/**
 * Produces a compact cache salt representing the resolved titles and thread statuses
 * for every entity ID referenced in `source`, so the Markdown LRU cache refreshes
 * automatically once entities finish loading or change status.
 */
export function entityPillCacheSalt(source: string, resolver?: EntityPillResolver): string {
  if (!source || !containsPotentialEntityId(source)) return "";
  const resolve: EntityPillResolver =
    resolver ?? ((kind, id) => resolveEntityPillFromLookup(kind, id));
  const seen = new Set<string>();
  const parts: string[] = [];

  for (const match of source.matchAll(/\b((?:thr|pg|dsn|top)_[A-Za-z0-9_-]{3,})\b/g)) {
    const id = match[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ref = parseEntityId(id);
    if (!ref) continue;
    const pill = resolve(ref.kind, ref.id);
    if (!pill) continue;
    parts.push(`${id}=${pill.resolved ? "1" : "0"}:${pill.statusTone ?? ""}:${pill.label}`);
  }

  return parts.join("\u0001");
}

/**
 * Updates already-rendered `.md-entity-pill` buttons inside `root` in place when
 * store data (`threads`, `pages`, `designs`, `topics`) loads or updates after initial render.
 * Pass `dirtyIds` to restrict the DOM query to specific changed entity IDs.
 */
export function hydrateEntityPillsInElement(
  root: ParentNode,
  resolver: EntityPillResolver,
  dirtyIds?: ReadonlySet<string>,
): number {
  let pills: Iterable<HTMLElement>;
  if (dirtyIds) {
    if (dirtyIds.size === 0) return 0;
    if (dirtyIds.size <= 64) {
      const escapeId = (id: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(id)
          : id.replace(/["\\]/g, "\\$&");
      const selector = [...dirtyIds]
        .map((id) => `.md-entity-pill[data-entity-kind][data-entity-id="${escapeId(id)}"]`)
        .join(", ");
      pills = root.querySelectorAll<HTMLElement>(selector);
    } else {
      pills = root.querySelectorAll<HTMLElement>(
        ".md-entity-pill[data-entity-kind][data-entity-id]",
      );
    }
  } else {
    pills = root.querySelectorAll<HTMLElement>(".md-entity-pill[data-entity-kind][data-entity-id]");
  }
  let updated = 0;

  for (const el of pills) {
    const kind = el.getAttribute("data-entity-kind") as EntityPillKind | null;
    const id = el.getAttribute("data-entity-id");
    if (!kind || !id || !(kind in KIND_LABELS)) continue;
    if (dirtyIds && !dirtyIds.has(id)) continue;
    if (el.hasAttribute("data-entity-title-explicit")) continue;
    const pill = resolver(kind, id);
    if (!pill) continue;

    let changed = false;
    const nextResolved = pill.resolved ? "1" : "0";
    if (el.getAttribute("data-entity-resolved") !== nextResolved) {
      el.setAttribute("data-entity-resolved", nextResolved);
      changed = true;
    }
    if (el.getAttribute("title") !== pill.title) {
      el.setAttribute("title", pill.title);
      changed = true;
    }

    const labelEl = el.querySelector<HTMLElement>(".md-entity-pill-label");
    if (labelEl && labelEl.textContent !== pill.label) {
      labelEl.textContent = pill.label;
      changed = true;
    }

    const existingDot = el.querySelector<HTMLElement>(".md-entity-pill-dot");
    if (pill.statusTone) {
      if (existingDot) {
        if (existingDot.getAttribute("data-entity-status") !== pill.statusTone) {
          existingDot.setAttribute("data-entity-status", pill.statusTone);
          changed = true;
        }
      } else if (labelEl && typeof document !== "undefined") {
        const dot = document.createElement("span");
        dot.className = "md-entity-pill-dot";
        dot.setAttribute("data-entity-status", pill.statusTone);
        dot.setAttribute("aria-hidden", "true");
        el.insertBefore(dot, labelEl);
        changed = true;
      }
    } else if (existingDot) {
      existingDot.remove();
      changed = true;
    }

    if (changed) updated++;
  }

  return updated;
}
