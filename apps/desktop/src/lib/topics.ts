import type { DesignSummary, PageSummary, Topic } from "./types";

export type TopicStatusFilter = "active" | "all" | "queued" | "parked" | "done";

export interface TopicRollup {
  pageCount: number;
  designCount: number;
  messageCount: number;
  workerCount: number;
  needCount: number;
  runCount: number;
  lastTouchedAt: string;
}

/** Builds a reverse lookup from page ID -> owning Topic (first match by recency). */
export function buildTopicByPageId(
  topics: readonly Topic[],
  pages?: readonly (Pick<PageSummary, "id"> & { threadId?: string; rootThreadId?: string })[],
): Map<string, Topic> {
  const map = new Map<string, Topic>();
  const threadToTopic = new Map<string, Topic>();
  for (const topic of topics) {
    for (const pid of topic.pageIds ?? []) {
      if (!map.has(pid)) map.set(pid, topic);
    }
    for (const tid of topic.threadIds ?? []) {
      if (!threadToTopic.has(tid)) threadToTopic.set(tid, topic);
    }
  }
  if (pages) {
    for (const page of pages) {
      if (map.has(page.id)) continue;
      const fromThread =
        (page.threadId && threadToTopic.get(page.threadId)) ||
        (page.rootThreadId && threadToTopic.get(page.rootThreadId)) ||
        undefined;
      if (fromThread) map.set(page.id, fromThread);
    }
  }
  return map;
}

/** Builds a reverse lookup from design ID -> owning Topic (first match by recency). */
export function buildTopicByDesignId(
  topics: readonly Topic[],
  designs?: readonly (Pick<DesignSummary, "id"> & { threadId?: string; rootThreadId?: string })[],
): Map<string, Topic> {
  const map = new Map<string, Topic>();
  const threadToTopic = new Map<string, Topic>();
  for (const topic of topics) {
    for (const did of topic.designIds ?? []) {
      if (!map.has(did)) map.set(did, topic);
    }
    for (const tid of topic.threadIds ?? []) {
      if (!threadToTopic.has(tid)) threadToTopic.set(tid, topic);
    }
  }
  if (designs) {
    for (const design of designs) {
      if (map.has(design.id)) continue;
      const fromThread =
        (design.threadId && threadToTopic.get(design.threadId)) ||
        (design.rootThreadId && threadToTopic.get(design.rootThreadId)) ||
        undefined;
      if (fromThread) map.set(design.id, fromThread);
    }
  }
  return map;
}

/** Normalizes a single Topic ID, array of Topic IDs, or null into a deduplicated ID list. */
export function normalizeTopicFilters(
  topicFilter: string | readonly string[] | null | undefined,
): string[] {
  if (!topicFilter) return [];
  const raw = typeof topicFilter === "string" ? [topicFilter] : topicFilter;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Toggles one Topic ID inside a multi-Topic watch filter list. */
export function toggleTopicFilterId(current: readonly string[], id: string): string[] {
  const trimmed = id.trim();
  if (!trimmed) return normalizeTopicFilters(current);
  const normalized = normalizeTopicFilters(current);
  if (normalized.includes(trimmed)) {
    return normalized.filter((item) => item !== trimmed);
  }
  return [...normalized, trimmed];
}

/**
 * Returns true when the active watch filter list is empty (All Topics) OR when
 * any of the item's Topic IDs is included in `filters`.
 */
export function matchesTopicFilters(
  itemTopicIds: string | readonly string[] | null | undefined,
  filters: readonly string[],
): boolean {
  if (filters.length === 0) return true;
  if (!itemTopicIds) return false;
  const filterSet = new Set(filters);
  if (typeof itemTopicIds === "string") return filterSet.has(itemTopicIds);
  for (const id of itemTopicIds) {
    if (filterSet.has(id)) return true;
  }
  return false;
}

/** Compact breadcrumb/banner label for 1 or more watched Topics. */
export function formatTopicFiltersLabel(
  filterIds: readonly string[],
  topics: readonly Pick<Topic, "id" | "title">[],
  maxDualLength = 30,
): string {
  if (filterIds.length === 0) return "All Topics";
  const titleFor = (id: string) => topics.find((t) => t.id === id)?.title ?? id;
  if (filterIds.length === 1) {
    return `# ${titleFor(filterIds[0] as string)}`;
  }
  const first = titleFor(filterIds[0] as string);
  if (filterIds.length === 2) {
    const second = titleFor(filterIds[1] as string);
    if (first.length + second.length <= maxDualLength) {
      return `# ${first} · # ${second}`;
    }
  }
  return `# ${first} +${filterIds.length - 1}`;
}

/** Filters Pages collection to honor one or more globally watched Topics (union). */
export function filterPagesByTopicScope<
  T extends Pick<PageSummary, "id"> & { threadId?: string; rootThreadId?: string },
>(
  pages: readonly T[],
  topicFilter: string | readonly string[] | null,
  topics: readonly Topic[],
): T[] {
  const filterIds = normalizeTopicFilters(topicFilter);
  if (filterIds.length === 0) return [...pages];
  const matchedTopics = topics.filter((t) => filterIds.includes(t.id));
  if (matchedTopics.length === 0) return [...pages];
  const pageSet = new Set<string>();
  const threadSet = new Set<string>();
  for (const topic of matchedTopics) {
    for (const pid of topic.pageIds ?? []) pageSet.add(pid);
    for (const tid of topic.threadIds ?? []) threadSet.add(tid);
  }
  return pages.filter(
    (p) =>
      pageSet.has(p.id) ||
      (p.threadId ? threadSet.has(p.threadId) : false) ||
      (p.rootThreadId ? threadSet.has(p.rootThreadId) : false),
  );
}

/** Filters Designs collection to honor one or more globally watched Topics (union). */
export function filterDesignsByTopicScope<
  T extends Pick<DesignSummary, "id"> & { threadId?: string; rootThreadId?: string },
>(
  designs: readonly T[],
  topicFilter: string | readonly string[] | null,
  topics: readonly Topic[],
): T[] {
  const filterIds = normalizeTopicFilters(topicFilter);
  if (filterIds.length === 0) return [...designs];
  const matchedTopics = topics.filter((t) => filterIds.includes(t.id));
  if (matchedTopics.length === 0) return [...designs];
  const designSet = new Set<string>();
  const threadSet = new Set<string>();
  for (const topic of matchedTopics) {
    for (const did of topic.designIds ?? []) designSet.add(did);
    for (const tid of topic.threadIds ?? []) threadSet.add(tid);
  }
  return designs.filter(
    (d) =>
      designSet.has(d.id) ||
      (d.threadId ? threadSet.has(d.threadId) : false) ||
      (d.rootThreadId ? threadSet.has(d.rootThreadId) : false),
  );
}

/** Builds a clean single-value label for a Topic status chip. */
export function topicStatusLabel(status: string): string {
  switch ((status || "active").toLowerCase()) {
    case "active":
      return "Active";
    case "queued":
      return "Queued";
    case "parked":
      return "Parked";
    case "done":
      return "Done";
    case "dropped":
      return "Dropped";
    default:
      return status;
  }
}

/**
 * Normalizes, deduplicates, and sorts Wiki paths, omitting bare "/root.md"
 * whenever at least one more specific project/domain path exists.
 */
export function normalizeTopicWikiPaths(rawPaths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of rawPaths) {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) continue;
    unique.add(trimmed.startsWith("/") ? trimmed : `/${trimmed}`);
  }
  const sorted = [...unique].sort();
  return sorted.length > 1 ? sorted.filter((p) => p !== "/root.md") : sorted;
}

/**
 * Resolves the Related Wiki paths for a Topic Hub: uses the server-computed
 * `wikiPaths` when present, otherwise falls back to collecting unique sorted
 * paths from the hub's Pages, Designs, and Threads.
 */
export function deriveTopicWikiPaths(hub: {
  wikiPaths?: string[];
  pages?: readonly { id?: string; wikiPaths?: string[] }[];
  designs?: readonly { id?: string; wikiPaths?: string[] }[];
  threads?: readonly { id?: string; wikiPaths?: string[] }[];
}): string[] {
  if (hub.wikiPaths && hub.wikiPaths.length > 0) {
    return normalizeTopicWikiPaths(hub.wikiPaths);
  }
  return normalizeTopicWikiPaths([
    ...(hub.pages ?? []).flatMap((p) => p.wikiPaths ?? []),
    ...(hub.designs ?? []).flatMap((d) => d.wikiPaths ?? []),
    ...(hub.threads ?? []).flatMap((t) => t.wikiPaths ?? []),
  ]);
}
