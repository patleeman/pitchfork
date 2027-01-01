import { formatFileTabRef, type ParsedFileHref, parseFileTabRef } from "../native";
import { createStore } from "../store";
import type { DesignSummary, PageSummary } from "../types";
import { openTab } from "./nav";
import { ui } from "./state";

let cachedPages: PageSummary[] = [];

/** Reactive mirror of loaded Pitchfork Pages for live `::page{...}` card title lookups. */
export const pagesCacheStore = createStore<{
  readonly byId: Readonly<Record<string, PageSummary>>;
}>({
  byId: {},
});

/** Updates the lightweight client cache of loaded Pages for instant `file://` and `::page` routing. */
export function setCachedPages(pages: readonly PageSummary[]): void {
  cachedPages = [...pages];
  const byId: Record<string, PageSummary> = {};
  for (const page of pages) {
    byId[page.id] = page;
  }
  pagesCacheStore.set({ byId });
}

/** Looks up a loaded Page summary by ID from the client cache. */
export function findCachedPageById(id: string): PageSummary | undefined {
  return pagesCacheStore.get().byId[id];
}

/** Reactive mirror of loaded Pitchfork Designs for live tool-row title lookups. */
export const designsCacheStore = createStore<{
  readonly byId: Readonly<Record<string, DesignSummary>>;
}>({
  byId: {},
});

/** Updates the lightweight client cache of loaded Designs for instant title resolution. */
export function setCachedDesigns(designs: readonly DesignSummary[]): void {
  const byId: Record<string, DesignSummary> = {};
  for (const design of designs) {
    byId[design.id] = design;
  }
  designsCacheStore.set({ byId });
}

/** Looks up a loaded Design summary by ID from the client cache. */
export function findCachedDesignById(id: string): DesignSummary | undefined {
  return designsCacheStore.get().byId[id];
}

function normalizePathForMatch(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
}

/**
 * Matches a host absolute file path against already-loaded Pitchfork Pages via exact
 * `absolutePath` or trailing `/pages/<relPath>`.
 */
export function findMatchingPageForPath(
  filePath: string,
  pages: readonly PageSummary[],
): PageSummary | undefined {
  const normalized = normalizePathForMatch(filePath);
  if (!normalized) return undefined;
  for (const page of pages) {
    if (page.absolutePath && normalizePathForMatch(page.absolutePath) === normalized) {
      return page;
    }
  }
  for (const page of pages) {
    const rel = page.relPath?.replace(/^\/+/, "").trim();
    if (rel && normalized.endsWith(`/pages/${rel}`)) {
      return page;
    }
  }
  return undefined;
}

/**
 * Routes a clicked `file://` link directly to a native Page tab when matched (and no
 * specific `#L...` line jump was requested), or opens/reuses a built-in File tab.
 */
export function openFileLink(parsed: ParsedFileHref, pagesOverride?: readonly PageSummary[]): void {
  const pages = pagesOverride ?? cachedPages;
  if (parsed.lineStart === undefined) {
    const matched = findMatchingPageForPath(parsed.path, pages);
    if (matched) {
      openTab("page", matched.id, matched.title);
      return;
    }
  }

  const ref = formatFileTabRef(parsed);
  const title = parsed.path.split("/").filter(Boolean).pop() ?? parsed.path;
  const state = ui.get();
  const existing = state.tabs.find((t) => {
    if (t.kind !== "file" || !t.ref) return false;
    return parseFileTabRef(t.ref)?.path === parsed.path;
  });

  if (existing) {
    const tabs = state.tabs.map((t) => (t.id === existing.id ? { ...t, ref, title } : t));
    const nextBench = state.bench === "closed" ? ("docked" as const) : state.bench;
    ui.set({ tabs, activeTab: existing.id, bench: nextBench });
    return;
  }

  openTab("file", ref, title);
}
