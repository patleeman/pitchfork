import { FileText, LayoutGrid, PanelRight, Plus, Puzzle, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { DesignThumbnail } from "../components/DesignThumbnail";
import {
  api,
  attempt,
  data,
  openArtifact,
  openExtensionPanel,
  openExtensionView,
  setCachedDesigns,
  setCachedPages,
  setOverlayOpen,
  type TabProps,
  ui,
} from "../lib/app";
import { relativeTime, stripMarkdownExcerpt } from "../lib/format";
import { useStore } from "../lib/store";
import type { DesignSummary, PageSummary } from "../lib/types";
import {
  ActionButton,
  ListRow,
  Row,
  SegmentedControl,
  Stack,
  Surface,
  Text,
  UnderlineTabs,
} from "../ui";

type LibraryKindFilter = "all" | "page" | "design" | "extension";
type LibraryViewMode = "list" | "grid";

const PAGE_LIMIT_STEP = 100;

export { stripMarkdownExcerpt };

export interface BaseLibraryItem {
  id: string;
  artifactKind: "page" | "design";
  title: string;
  excerpt: string;
  updatedAt: string;
  updatedMs: number;
  pinned?: boolean;
  screenCount?: number;
  thumbnailUrl?: string;
  thumbnailRev?: string;
  thumbnailScreenId?: string;
  thumbnailViewport?: { width: number; height: number };
}

export interface UnifiedLibraryItem extends BaseLibraryItem {
  projectIds: string[];
  projectLabel: string;
}

function resolveCoverViewport(
  design: DesignSummary,
): { width: number; height: number } | undefined {
  if (design.screens.length === 0) return undefined;
  if (design.thumbnailScreenId) {
    const matched = design.screens.find((s) => s.id === design.thumbnailScreenId);
    if (matched?.viewport)
      return { width: matched.viewport.width, height: matched.viewport.height };
  }
  let latest = design.screens[design.screens.length - 1];
  let latestMs = latest ? Date.parse(latest.updatedAt || "") : Number.NaN;
  for (const s of design.screens) {
    const ts = Date.parse(s.updatedAt || "");
    if (Number.isFinite(ts) && (!Number.isFinite(latestMs) || ts >= latestMs)) {
      latest = s;
      latestMs = ts;
    }
  }
  return latest?.viewport
    ? { width: latest.viewport.width, height: latest.viewport.height }
    : undefined;
}

/** Pre-strips excerpts once when pages/designs arrive (decoupled from topic updates). */
export function buildBaseLibraryItems(
  pages: readonly PageSummary[],
  designs: readonly DesignSummary[],
): BaseLibraryItem[] {
  const out: BaseLibraryItem[] = [];
  for (const p of pages) {
    const updatedAt = p.updatedAt || p.createdAt;
    out.push({
      id: p.id,
      artifactKind: "page",
      title: p.title || "Untitled page",
      excerpt: stripMarkdownExcerpt(p.bodyPreview || "", p.title, 140),
      updatedAt,
      updatedMs: Date.parse(updatedAt) || 0,
      pinned: p.pinned,
    });
  }
  for (const d of designs) {
    const screenSummary =
      d.screens.length > 0
        ? `${d.screens.length} ${d.screens.length === 1 ? "screen" : "screens"}`
        : "Whiteboard canvas";
    const firstCaption = d.screens[0]?.caption ?? "";
    const thumbnailViewport = resolveCoverViewport(d);
    out.push({
      id: d.id,
      artifactKind: "design",
      title: d.title || "Untitled design",
      excerpt: firstCaption ? stripMarkdownExcerpt(firstCaption, d.title, 140) : screenSummary,
      updatedAt: d.updatedAt,
      updatedMs: Date.parse(d.updatedAt) || 0,
      screenCount: d.screens.length,
      ...(d.thumbnailUrl ? { thumbnailUrl: d.thumbnailUrl } : {}),
      ...(d.thumbnailRev ? { thumbnailRev: d.thumbnailRev } : {}),
      ...(d.thumbnailScreenId ? { thumbnailScreenId: d.thumbnailScreenId } : {}),
      ...(thumbnailViewport ? { thumbnailViewport } : {}),
    });
  }
  out.sort((a, b) => b.updatedMs - a.updatedMs);
  return out;
}

export function mergeLibraryItems(
  pages: readonly PageSummary[],
  designs: readonly DesignSummary[],
  topics: readonly {
    id: string;
    title: string;
    pageIds: readonly string[];
    designIds?: readonly string[];
  }[],
): UnifiedLibraryItem[] {
  const base = buildBaseLibraryItems(pages, designs);
  return attachProjectsToLibraryItems(base, topics);
}

export function attachProjectsToLibraryItems(
  items: readonly BaseLibraryItem[],
  topics: readonly {
    id: string;
    title: string;
    pageIds: readonly string[];
    designIds?: readonly string[];
  }[],
): UnifiedLibraryItem[] {
  const pageProject = new Map<string, { ids: string[]; label: string }>();
  const designProject = new Map<string, { ids: string[]; label: string }>();
  for (const t of topics) {
    for (const pid of t.pageIds) {
      const cur = pageProject.get(pid);
      pageProject.set(pid, { ids: [...(cur?.ids ?? []), t.id], label: cur?.label || t.title });
    }
    for (const did of t.designIds ?? []) {
      const cur = designProject.get(did);
      designProject.set(did, { ids: [...(cur?.ids ?? []), t.id], label: cur?.label || t.title });
    }
  }
  return items.map((item) => {
    const proj =
      item.artifactKind === "page" ? pageProject.get(item.id) : designProject.get(item.id);
    return {
      ...item,
      projectIds: proj?.ids ?? [],
      projectLabel: proj?.label ?? "",
    };
  });
}

const KIND_TABS = [
  { id: "all", label: "All" },
  { id: "page", label: "Pages" },
  { id: "design", label: "Designs" },
  { id: "extension", label: "Extensions" },
] as const;

const VIEW_MODE_OPTIONS = [
  { id: "list", label: "List", title: "List view" },
  { id: "grid", label: "Grid", title: "Grid view" },
] as const;

export function LibraryView({ initialQuery = "" }: { initialQuery?: string }) {
  const topics = useStore(data, (s) => s.topics);
  const extensions = useStore(data, (s) => s.extensions);
  const artifactsRev = useStore(data, (s) => s.artifactsRev);
  const [pages, setPages] = useState<PageSummary[]>([]);
  const [designs, setDesigns] = useState<DesignSummary[]>([]);
  const [loading, setLoading] = useState(true);

  const [kindFilter, setKindFilter] = useState<LibraryKindFilter>("all");
  const [showBuiltinTools, setShowBuiltinTools] = useState(false);
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [query, setQuery] = useState(initialQuery);
  const [viewMode, setViewMode] = useState<LibraryViewMode>("list");
  const [visibleLimit, setVisibleLimit] = useState(PAGE_LIMIT_STEP);
  const [newOpen, setNewOpen] = useState(false);
  const newMenuRef = useRef<HTMLDivElement>(null);
  const reqGenRef = useRef(0);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    setOverlayOpen("library-new-menu", newOpen);
    if (!newOpen) return () => setOverlayOpen("library-new-menu", false);
    const onDown = (e: MouseEvent) => {
      if (newMenuRef.current && !newMenuRef.current.contains(e.target as Node)) setNewOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNewOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      setOverlayOpen("library-new-menu", false);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [newOpen]);

  useEffect(() => {
    // artifactsRev is a trigger only: bumping it must re-fetch library items.
    void artifactsRev;
    const gen = ++reqGenRef.current;
    const controller = new AbortController();
    // Only show the loading placeholder before first load so live updates swap thumbnails seamlessly.
    if (!hasLoadedRef.current) setLoading(true);
    void api()
      .library()
      .then((res) => {
        if (controller.signal.aborted || gen !== reqGenRef.current) return;
        const nextPages = res.pages ?? [];
        const nextDesigns = res.designs ?? [];
        setPages(nextPages);
        setDesigns(nextDesigns);
        setCachedPages(nextPages);
        setCachedDesigns(nextDesigns);
        hasLoadedRef.current = true;
      })
      .catch(() => {
        if (!controller.signal.aborted && gen === reqGenRef.current && !hasLoadedRef.current) {
          setPages([]);
          setDesigns([]);
          hasLoadedRef.current = true;
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && gen === reqGenRef.current) setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [artifactsRev]);

  const baseItems = useMemo(() => buildBaseLibraryItems(pages, designs), [pages, designs]);
  const items = useMemo(() => attachProjectsToLibraryItems(baseItems, topics), [baseItems, topics]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== "all" && item.artifactKind !== kindFilter) return false;
      if (projectFilter !== "all" && !item.projectIds.includes(projectFilter)) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.excerpt.toLowerCase().includes(q) ||
        item.projectLabel.toLowerCase().includes(q)
      );
    });
  }, [items, kindFilter, projectFilter, query]);

  const visibleItems = useMemo(() => filtered.slice(0, visibleLimit), [filtered, visibleLimit]);
  const hasMore = filtered.length > visibleItems.length;

  const activeProjects = useMemo(() => topics.filter((t) => t.status !== "dropped"), [topics]);

  const extensionLaunchItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: {
      key: string;
      kind: "view" | "panel";
      extId: string;
      extName: string;
      targetId: string;
      title: string;
      description: string;
    }[] = [];
    for (const ext of extensions) {
      const isUser = ext.source === "user";
      if (!isUser && !showBuiltinTools) continue;
      if (ext.loaded === false || ext.enabled === false) continue;
      for (const view of ext.views ?? []) {
        out.push({
          key: `view:${ext.id}/${view.id}`,
          kind: "view",
          extId: ext.id,
          extName: ext.name,
          targetId: view.id,
          title: view.title,
          description: view.description || ext.description,
        });
      }
      for (const panel of ext.panels ?? []) {
        out.push({
          key: `panel:${ext.id}/${panel.id}`,
          kind: "panel",
          extId: ext.id,
          extName: ext.name,
          targetId: panel.id,
          title: panel.title,
          description: panel.description || ext.description,
        });
      }
    }
    if (!q) return out;
    return out.filter(
      (i) =>
        i.title.toLowerCase().includes(q) ||
        i.extName.toLowerCase().includes(q) ||
        i.description.toLowerCase().includes(q),
    );
  }, [extensions, query, showBuiltinTools]);

  const handleNewPage = async () => {
    setNewOpen(false);
    const created = await attempt("Create page failed", () =>
      api().createPage("Untitled page", "Untitled page\n\n"),
    );
    if (created) {
      data.set((s) => ({ artifactsRev: s.artifactsRev + 1 }));
      openArtifact("page", created.id, created.title);
    }
  };

  const handleNewDesign = async () => {
    setNewOpen(false);
    const created = await attempt("Create design failed", () =>
      api().createDesign("Untitled design"),
    );
    if (created?.id) {
      data.set((s) => ({ artifactsRev: s.artifactsRev + 1 }));
      openArtifact("design", created.id, created.title);
    }
  };

  const openLibraryItem = (item: UnifiedLibraryItem) => {
    if (ui.get().bench === "closed") {
      ui.set({ bench: "docked" });
    }
    openArtifact(item.artifactKind, item.id, item.title);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-library-view="">
      <Surface level="canvas" bordered="bottom" className="shrink-0 px-6 py-2.5">
        <Stack gap="sm" className="mx-auto max-w-[960px]">
          <Row justify="between" gap="md">
            <Text as="h1" variant="heading" tone="heading">
              Library
            </Text>
            <Text variant="micro" tone="subtle" tabular>
              {kindFilter === "extension"
                ? `${extensionLaunchItems.length} ${extensionLaunchItems.length === 1 ? "item" : "items"}`
                : `${filtered.length} ${filtered.length === 1 ? "item" : "items"}`}
            </Text>
          </Row>

          <Row justify="between" gap="md" wrap>
            <Row gap="md" wrap>
              <UnderlineTabs
                ariaLabel="Library type filter"
                items={KIND_TABS}
                value={kindFilter}
                onChange={(next) => {
                  setKindFilter(next);
                  setVisibleLimit(PAGE_LIMIT_STEP);
                }}
              />
              <select
                aria-label="Filter by project"
                value={projectFilter}
                onChange={(e) => {
                  setProjectFilter(e.target.value);
                  setVisibleLimit(PAGE_LIMIT_STEP);
                }}
                className="h-7 cursor-pointer rounded-[6px] border border-border-seam bg-surface-raised px-2 text-[12px] text-foreground focus:border-input focus:outline-none"
              >
                <option value="all">All Projects</option>
                {activeProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </Row>

            <Row gap="sm">
              <div className="relative flex items-center">
                <Search
                  className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground"
                  strokeWidth={1.75}
                />
                <input
                  type="search"
                  aria-label="Search library"
                  placeholder="Search…"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setVisibleLimit(PAGE_LIMIT_STEP);
                  }}
                  className="h-7 w-44 rounded-[6px] border border-border-seam bg-surface-recessed/70 pr-2.5 pl-8 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:bg-background focus:outline-none"
                />
              </div>

              <SegmentedControl
                ariaLabel="Library view mode"
                items={VIEW_MODE_OPTIONS}
                value={viewMode}
                onChange={setViewMode}
              />

              <div className="relative" ref={newMenuRef}>
                <ActionButton
                  variant="primary"
                  size="sm"
                  aria-haspopup="menu"
                  aria-expanded={newOpen}
                  onClick={() => setNewOpen((v) => !v)}
                >
                  <Plus className="size-3.5" />
                  <span>New</span>
                </ActionButton>
                {newOpen && (
                  <div
                    role="menu"
                    className="absolute right-0 top-8 z-40 w-40 rounded-[8px] border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleNewPage()}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-foreground hover:bg-state-hover"
                    >
                      <FileText className="size-3.5 text-subtle-foreground" />
                      <span>New Page</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleNewDesign()}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-[5px] px-2.5 py-1.5 text-left text-[12px] text-foreground hover:bg-state-hover"
                    >
                      <LayoutGrid className="size-3.5 text-subtle-foreground" />
                      <span>New Design</span>
                    </button>
                  </div>
                )}
              </div>
            </Row>
          </Row>
        </Stack>
      </Surface>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-[960px]">
          {kindFilter === "extension" ? (
            <Stack gap="sm">
              <Row justify="between" align="center" gap="sm">
                <Text variant="micro" tone="subtle">
                  {showBuiltinTools ? "User and built-in views" : "User extension views and panels"}
                </Text>
                <ActionButton
                  variant={showBuiltinTools ? "secondary" : "ghost"}
                  size="xs"
                  data-library-toggle-builtins=""
                  aria-pressed={showBuiltinTools}
                  onClick={() => setShowBuiltinTools((v) => !v)}
                >
                  <span>Built-in tools</span>
                </ActionButton>
              </Row>
              {extensionLaunchItems.length === 0 ? (
                <Text variant="muted" tone="subtle" className="block py-10 text-center">
                  No enabled extension views or panels yet.
                </Text>
              ) : (
                <div className="border-t border-border-seam/70" data-library-extensions="">
                  {extensionLaunchItems.map((item) => (
                    <ListRow
                      key={item.key}
                      role="button"
                      tabIndex={0}
                      data-ext-open-panel={
                        item.kind === "panel" ? `${item.extId}/${item.targetId}` : undefined
                      }
                      data-ext-open-view={
                        item.kind === "view" ? `${item.extId}/${item.targetId}` : undefined
                      }
                      onClick={() => {
                        if (ui.get().bench === "closed") ui.set({ bench: "docked" });
                        if (item.kind === "panel") {
                          openExtensionPanel(item.extId, item.targetId, item.title);
                        } else {
                          openExtensionView(item.extId, item.targetId, item.title);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (ui.get().bench === "closed") ui.set({ bench: "docked" });
                          if (item.kind === "panel") {
                            openExtensionPanel(item.extId, item.targetId, item.title);
                          } else {
                            openExtensionView(item.extId, item.targetId, item.title);
                          }
                        }
                      }}
                    >
                      <Surface
                        level="recessed"
                        bordered="all"
                        radius="sm"
                        className="flex h-10 w-14 shrink-0 items-center justify-center"
                      >
                        {item.kind === "panel" ? (
                          <PanelRight className="size-4 text-subtle-foreground" strokeWidth={1.6} />
                        ) : (
                          <Puzzle className="size-4 text-subtle-foreground" strokeWidth={1.6} />
                        )}
                      </Surface>
                      <Stack gap="none" className="min-w-0 flex-1">
                        <Text variant="body" tone="heading" truncate className="font-medium">
                          {item.title}
                        </Text>
                        <Text variant="muted" tone="subtle" truncate>
                          {item.description}
                        </Text>
                      </Stack>
                      <Row gap="lg" className="shrink-0">
                        <Text
                          variant="micro"
                          tone="subtle"
                          className="hidden w-28 text-right sm:block"
                        >
                          {item.extName}
                        </Text>
                        <Text variant="micro" tone="subtle" className="w-16 text-right">
                          {item.kind === "panel" ? "Web Panel" : "View"}
                        </Text>
                      </Row>
                    </ListRow>
                  ))}
                </div>
              )}
            </Stack>
          ) : loading ? (
            <Text variant="muted" tone="subtle" className="block py-10 text-center">
              Loading library…
            </Text>
          ) : visibleItems.length === 0 ? (
            <Text variant="muted" tone="subtle" className="block py-10 text-center">
              No matching pages or designs.
            </Text>
          ) : viewMode === "list" ? (
            <div className="border-t border-border-seam/70">
              {visibleItems.map((item) => (
                <ListRow
                  key={`${item.artifactKind}:${item.id}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => openLibraryItem(item)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openLibraryItem(item);
                    }
                  }}
                >
                  {item.artifactKind === "design" ? (
                    <DesignThumbnail
                      designId={item.id}
                      title={item.title}
                      thumbnailUrl={item.thumbnailUrl}
                      thumbnailRev={item.thumbnailRev}
                      viewport={item.thumbnailViewport}
                      variant="list"
                    />
                  ) : (
                    <Surface
                      level="recessed"
                      bordered="all"
                      radius="sm"
                      className="flex h-10 w-14 shrink-0 items-center justify-center"
                    >
                      <FileText className="size-4 text-subtle-foreground" strokeWidth={1.6} />
                    </Surface>
                  )}

                  <Stack gap="none" className="min-w-0 flex-1">
                    <Text variant="body" tone="heading" truncate className="font-medium">
                      {item.title}
                    </Text>
                    <Text variant="muted" tone="subtle" truncate>
                      {item.excerpt ||
                        (item.artifactKind === "page" ? "Empty page" : "Design board")}
                    </Text>
                  </Stack>

                  <Row gap="lg" className="shrink-0">
                    <Text variant="micro" tone="subtle" className="hidden w-24 text-right sm:block">
                      {item.projectLabel}
                    </Text>
                    <Text variant="micro" tone="subtle" className="w-12 text-right">
                      {item.artifactKind === "page" ? "Page" : "Design"}
                    </Text>
                    <Text variant="micro" tone="subtle" tabular className="w-10 text-right">
                      {relativeTime(item.updatedAt)}
                    </Text>
                  </Row>
                </ListRow>
              ))}
            </div>
          ) : (
            <div
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
              data-library-grid=""
            >
              {visibleItems.map((item) => (
                <Surface
                  key={`${item.artifactKind}:${item.id}`}
                  level="raised"
                  bordered="all"
                  radius="md"
                  className="overflow-hidden transition-colors hover:bg-state-hover"
                >
                  <button
                    type="button"
                    onClick={() => openLibraryItem(item)}
                    className="flex h-full w-full cursor-pointer flex-col text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    {item.artifactKind === "design" ? (
                      <DesignThumbnail
                        designId={item.id}
                        title={item.title}
                        thumbnailUrl={item.thumbnailUrl}
                        thumbnailRev={item.thumbnailRev}
                        viewport={item.thumbnailViewport}
                        variant="grid"
                      />
                    ) : (
                      <div className="flex aspect-[16/10] w-full items-center justify-center border-b border-border-seam/70 bg-surface-recessed/70">
                        <FileText className="size-7 text-subtle-foreground" strokeWidth={1.3} />
                      </div>
                    )}
                    <Stack gap="xs" className="flex-1 p-3">
                      <Text variant="body" tone="heading" truncate className="font-medium">
                        {item.title}
                      </Text>
                      <Text variant="micro" tone="subtle" className="line-clamp-2">
                        {item.excerpt ||
                          (item.artifactKind === "page" ? "Empty page" : "Design board")}
                      </Text>
                      <Row justify="between" className="mt-auto pt-1.5">
                        <Text variant="micro" tone="subtle" truncate>
                          {item.projectLabel || (item.artifactKind === "page" ? "Page" : "Design")}
                        </Text>
                        <Text variant="micro" tone="subtle" tabular>
                          {relativeTime(item.updatedAt)}
                        </Text>
                      </Row>
                    </Stack>
                  </button>
                </Surface>
              ))}
            </div>
          )}

          {hasMore && (
            <div className="mt-4 flex justify-center">
              <ActionButton
                variant="secondary"
                size="sm"
                onClick={() => setVisibleLimit((n) => n + PAGE_LIMIT_STEP)}
              >
                Show more ({filtered.length - visibleItems.length} remaining)
              </ActionButton>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function LibraryTab({ tab }: TabProps) {
  return <LibraryView initialQuery={tab.ref ?? ""} />;
}

export default LibraryTab;
