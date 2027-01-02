import {
  BookOpen,
  Check,
  ChevronRight,
  Edit3,
  Folder,
  RefreshCw,
  Save,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DiffBox } from "../components/DiffBox";
import { DocumentFindBar } from "../components/DocumentFindBar";
import { cn } from "../components/ui/utils";
import {
  api,
  applyWikiCullBatch,
  attempt,
  clearPendingWikiCullBatchId,
  data,
  decideProposal,
  dismissWikiCullBatch,
  notify,
  refreshWikiCullBatches,
  type TabProps,
  triggerWikiCullAudit,
} from "../lib/app";
import { benchTabFindKey, MAIN_WIKI_FIND_KEY } from "../lib/document-find";
import { wantsTourMode } from "../lib/embed";
import { relativeTime } from "../lib/format";
import { hydrateMermaid, renderMarkdown } from "../lib/markdown";
import {
  getDocumentThemeMode,
  type MermaidThemeMode,
  observeDocumentThemeMode,
} from "../lib/mermaid-lightbox";
import { useStore } from "../lib/store";
import type { WikiCullBatch, WikiNode, WikiTreeEntry, WikiUsageStats } from "../lib/types";
import { describeWikiCullActions, stripCullBatchIds } from "../lib/wiki-cull";
import {
  ancestorFolderKeys,
  applyWikiFolderRowActivate,
  buildWikiTree,
  collectWikiFolderKeys,
  expandWikiFolders,
  filterWikiTree,
  formatWikiDisplayName,
  readCollapsedWikiSections,
  resolveWikiExpansion,
  shouldRevealSelectedWikiPath,
  toggleCollapsedWikiSection,
  toggleWikiFolderExpanded,
  type WikiTreeNode,
  writeCollapsedWikiSections,
} from "../lib/wiki-tree";
import { ActionButton, Row, Stack, StatusDot, Surface, Text } from "../ui";

export { formatWikiDisplayName };

const CULL_TERMINAL_STATUSES = new Set([
  "ready_to_land",
  "landed",
  "completed",
  "failed",
  "interrupted",
  "discarded",
]);

/** Returns true when a wiki-cull worker thread status should trigger a cull-batch refresh. */
export function shouldRefreshWikiCullForStatus(status: string | null | undefined): boolean {
  return typeof status === "string" && CULL_TERMINAL_STATUSES.has(status);
}

/** Strips YAML frontmatter from raw wiki Markdown so raw `sources:` IDs never render. */
export function stripWikiFrontmatter(raw: string): string {
  return raw.replace(/^---[\s\S]*?---\n?/, "");
}

/** Strips a duplicate leading `# H1` when it matches the metadata header title. */
export function stripDuplicateLeadingH1(markdown: string, title: string): string {
  const cleanTitle = title.trim().toLowerCase();
  if (!cleanTitle) return markdown;
  const trimmed = markdown.replace(/^\s+/, "");
  const match = /^#\s+([^\n]+)\n+/.exec(trimmed);
  if (!match) return markdown;
  const headingText = match[1]?.trim().toLowerCase();
  if (!headingText) return markdown;
  if (
    headingText === cleanTitle ||
    headingText.startsWith(`${cleanTitle} (`) ||
    cleanTitle.startsWith(headingText) ||
    (headingText.endsWith(` ${cleanTitle}`) && headingText.length <= cleanTitle.length + 24)
  ) {
    return trimmed.slice(match[0].length);
  }
  return markdown;
}

/** Formats a clean breadcrumb like `Projects / Pitchfork Desktop` with zero `.md` extensions. */
export function formatWikiBreadcrumb(
  wikiPath: string,
  entriesByPath?: ReadonlyMap<string, WikiTreeEntry>,
): string {
  const clean = wikiPath.replace(/^\/+/, "").replace(/\.md$/i, "");
  if (!clean || clean === "root") return "Operating Root";
  const parts = clean.split("/").filter(Boolean);
  const folderParts = parts.slice(0, -1).map((seg) =>
    seg
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" "),
  );
  const title = formatWikiDisplayName(wikiPath, entriesByPath);
  return folderParts.length > 0 ? `${folderParts.join(" / ")} / ${title}` : title;
}

/** Extracts minimal clean metadata (title, summary, involvement) from a WikiNode. */
export function extractWikiMetadata(
  node: WikiNode | null,
  entry: WikiTreeEntry | undefined,
): { title: string; summary: string; involvement?: string } {
  const fm = node?.frontmatter ?? {};
  const title =
    (typeof node?.title === "string" && node.title.trim()) ||
    (typeof fm.title === "string" && fm.title.trim()) ||
    entry?.title ||
    (node ? formatWikiDisplayName(node.path) : "Wiki");
  const summary =
    (typeof node?.summary === "string" && node.summary.trim()) ||
    (typeof fm.summary === "string" && fm.summary.trim()) ||
    entry?.summary ||
    "";
  const rawInv =
    (typeof fm.involvement === "string" && fm.involvement.trim()) || entry?.involvement || "";
  const involvement = rawInv && rawInv !== "hands-off" ? rawInv : undefined;
  return { title, summary, ...(involvement ? { involvement } : {}) };
}

/** Formats live SQLite read/mount/hint telemetry cleanly on one line. */
export function formatWikiUsageSummary(usage: WikiUsageStats | undefined): string {
  const reads = usage?.reads ?? 0;
  const mounts = usage?.mounts ?? 0;
  const hints = usage?.hints ?? 0;
  const parts = [
    `${reads} ${reads === 1 ? "read" : "reads"}`,
    `${mounts} ${mounts === 1 ? "mount" : "mounts"}`,
    `${hints} ${hints === 1 ? "hint" : "hints"}`,
  ];
  if (usage?.lastUsedAt) {
    parts.push(`last read ${relativeTime(usage.lastUsedAt)}`);
  }
  return parts.join(" · ");
}

/** Sorts `/root.md` first at the very top of the Wiki tree, then folders before files alphabetically. */
export function compareWikiTreeEntries(
  left: { readonly path: string; readonly isDirectory: boolean },
  right: { readonly path: string; readonly isDirectory: boolean },
): number {
  const normLeft = left.path.replace(/^\/+/, "");
  const normRight = right.path.replace(/^\/+/, "");
  if (normLeft === "root.md" && normRight !== "root.md") return -1;
  if (normRight === "root.md" && normLeft !== "root.md") return 1;
  if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
  return normLeft.localeCompare(normRight, undefined, { sensitivity: "base" });
}

function WikiCullBanner({
  batch,
  entriesByPath,
  onSelectPath,
}: {
  batch: WikiCullBatch;
  entriesByPath: ReadonlyMap<string, WikiTreeEntry>;
  onSelectPath: (path: string) => void;
}) {
  const pendingExpandId = useStore(data, (s) => s.pendingWikiCullBatchId);
  const [expanded, setExpanded] = useState(
    () => pendingExpandId === batch.id || pendingExpandId === "__active__",
  );
  const [confirmingApply, setConfirmingApply] = useState(false);
  const [busy, setBusy] = useState(false);
  const actionCopy = useMemo(() => describeWikiCullActions(batch.proposals), [batch.proposals]);

  useEffect(() => {
    if (pendingExpandId === batch.id || pendingExpandId === "__active__") {
      setExpanded(true);
      clearPendingWikiCullBatchId();
    }
  }, [pendingExpandId, batch.id]);

  if (batch.status === "running") {
    return (
      <Surface
        level="raised"
        bordered="all"
        radius="md"
        padding="sm"
        className="mb-5"
        data-wiki-cull-banner="running"
        data-find-exclude=""
      >
        <Row gap="sm">
          <StatusDot tone="info" />
          <Text variant="secondary" tone="muted">
            Wiki cull audit is running…
          </Text>
        </Row>
      </Surface>
    );
  }

  return (
    <Surface
      level="attention"
      bordered="warning"
      radius="md"
      padding="md"
      className="mb-5"
      data-wiki-cull-banner={batch.id}
      data-find-exclude=""
    >
      <Stack gap="sm">
        <Row justify="between" align="start" gap="sm">
          <Row align="start" gap="sm" className="min-w-0 flex-1">
            <StatusDot tone="warning" className="mt-1.5 shrink-0" />
            <Stack gap="xs" className="min-w-0 flex-1">
              <Text variant="body" tone="heading" className="font-semibold leading-snug">
                {stripCullBatchIds(batch.summary) ||
                  `Wiki cull — ${batch.proposals.length} suggested ${batch.proposals.length === 1 ? "cleanup" : "cleanups"}`}
              </Text>
              <Text variant="micro" tone="muted" className="leading-snug">
                {actionCopy.helperNote}
              </Text>
            </Stack>
          </Row>

          <ActionButton
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            aria-label="Dismiss cull batch"
            title="Dismiss cull batch"
            className="shrink-0"
            onClick={() => {
              setBusy(true);
              void dismissWikiCullBatch(batch.id).finally(() => setBusy(false));
            }}
          >
            <X className="size-3.5" />
          </ActionButton>
        </Row>

        <Row gap="xs" wrap>
          <ActionButton variant="secondary" size="xs" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Hide items" : "Review items"}
          </ActionButton>
          {confirmingApply ? (
            <>
              <ActionButton
                variant="danger"
                size="xs"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void applyWikiCullBatch(batch.id).finally(() => {
                    setBusy(false);
                    setConfirmingApply(false);
                  });
                }}
              >
                {actionCopy.confirmLabel}
              </ActionButton>
              <ActionButton
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => setConfirmingApply(false)}
              >
                Cancel
              </ActionButton>
            </>
          ) : (
            <ActionButton
              variant={actionCopy.isDestructive ? "approve" : "secondary"}
              size="xs"
              disabled={busy}
              onClick={() => {
                if (actionCopy.isDestructive) {
                  setConfirmingApply(true);
                } else {
                  setBusy(true);
                  void applyWikiCullBatch(batch.id).finally(() => setBusy(false));
                }
              }}
            >
              {actionCopy.primaryLabel}
            </ActionButton>
          )}
        </Row>

        {expanded && batch.proposals.length > 0 && (
          <Stack gap="xs" className="border-t border-[var(--sem-warning-border)] pt-2.5">
            {batch.proposals.map((prop) => (
              <Surface
                key={`${prop.path}:${prop.action}:${prop.targetPath ?? ""}:${prop.reason}`}
                level="raised"
                bordered="all"
                radius="sm"
                padding="xs"
                className="px-2.5 py-2"
              >
                <Stack gap="xs">
                  <Row gap="xs" wrap align="center">
                    <Text
                      variant="micro"
                      tone={
                        prop.action === "delete"
                          ? "danger"
                          : prop.action === "promote"
                            ? "info"
                            : "warning"
                      }
                      className="shrink-0 font-semibold uppercase"
                    >
                      {prop.action}
                    </Text>
                    <button
                      type="button"
                      onClick={() => onSelectPath(prop.path)}
                      className="min-w-0 cursor-pointer text-left text-[12px] font-medium text-foreground underline decoration-border underline-offset-2 hover:text-heading-ink"
                    >
                      {formatWikiDisplayName(prop.path, entriesByPath)}
                    </button>
                    {prop.targetPath && (
                      <Text variant="micro" tone="subtle" className="shrink-0">
                        → {formatWikiDisplayName(prop.targetPath, entriesByPath)}
                      </Text>
                    )}
                  </Row>
                  <Text variant="micro" tone="muted" className="leading-snug">
                    {stripCullBatchIds(prop.reason)}
                  </Text>
                </Stack>
              </Surface>
            ))}
          </Stack>
        )}
      </Stack>
    </Surface>
  );
}

const WIKI_ROW_BASE =
  "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[6px] py-1 text-left text-[12.5px] transition-colors";

function wikiRowClass(active: boolean): string {
  return active
    ? `${WIKI_ROW_BASE} bg-state-active font-medium text-heading-ink`
    : `${WIKI_ROW_BASE} text-muted-foreground hover:bg-state-hover hover:text-foreground`;
}

function WikiFileRow({
  node,
  indentPx,
  active,
  flagged,
  leadingIcon = false,
  onSelect,
}: {
  node: WikiTreeNode;
  indentPx: number;
  active: boolean;
  flagged: boolean;
  leadingIcon?: boolean;
  onSelect: (path: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        if (node.path) onSelect(node.path);
      }}
      aria-current={active ? "page" : undefined}
      data-wiki-file-row={node.path}
      style={{ paddingLeft: indentPx }}
      className={cn(wikiRowClass(active), "pr-2")}
    >
      {leadingIcon && (
        <BookOpen className="size-3.5 shrink-0 text-subtle-foreground" strokeWidth={1.6} />
      )}
      <span className="min-w-0 flex-1 truncate">{node.name}</span>
      {flagged && <StatusDot tone="warning" title="Suggested in pending cull batch" />}
    </button>
  );
}

export function WikiTreeRows({
  nodes,
  depth,
  selectedPath,
  expandedFolders,
  cullFlaggedKeys,
  compact = false,
  onSelect,
  onToggle,
  onActivateFolder,
}: {
  nodes: readonly WikiTreeNode[];
  depth: number;
  selectedPath: string;
  expandedFolders: ReadonlySet<string>;
  cullFlaggedKeys: ReadonlySet<string>;
  compact?: boolean;
  onSelect: (path: string) => void;
  onToggle: (dirPath: string) => void;
  onActivateFolder: (node: WikiTreeNode) => void;
}) {
  const indentPx = compact ? 4 + (depth - 1) * 10 : 8 + (depth - 1) * 14;
  return (
    <Stack gap="none" className="mt-0.5">
      {nodes.map((node) => {
        if (node.kind === "file") {
          return (
            <WikiFileRow
              key={node.key}
              node={node}
              indentPx={indentPx + (compact ? 10 : 22)}
              active={node.path === selectedPath}
              flagged={node.path != null && cullFlaggedKeys.has(node.path)}
              onSelect={onSelect}
            />
          );
        }
        const dirPath = node.dirPath ?? node.key;
        const open = expandedFolders.has(dirPath);
        const children =
          open && node.children.length > 0 ? (
            <WikiTreeRows
              nodes={node.children}
              depth={depth + 1}
              selectedPath={selectedPath}
              expandedFolders={expandedFolders}
              cullFlaggedKeys={cullFlaggedKeys}
              compact={compact}
              onSelect={onSelect}
              onToggle={onToggle}
              onActivateFolder={onActivateFolder}
            />
          ) : null;
        if (!node.pagePath) {
          // Bare folder: one full-row disclosure button carries aria-expanded.
          return (
            <Stack
              key={node.key}
              gap="none"
              data-wiki-folder-row={dirPath}
              data-expanded={open ? "true" : "false"}
            >
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${open ? "Collapse" : "Expand"} ${node.name}`}
                title={`${open ? "Collapse" : "Expand"} ${node.name}`}
                onClick={() => onToggle(dirPath)}
                style={{ paddingLeft: indentPx }}
                className={cn(wikiRowClass(false), "w-full gap-1.5 pr-2")}
              >
                <ChevronRight
                  className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")}
                  strokeWidth={1.75}
                />
                <Folder className="size-3.5 shrink-0 text-subtle-foreground" strokeWidth={1.6} />
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
                {cullFlaggedKeys.has(dirPath) && (
                  <StatusDot tone="warning" title="Suggested in pending cull batch" />
                )}
              </button>
              {children}
            </Stack>
          );
        }
        const active = node.pagePath === selectedPath;
        return (
          <div
            key={node.key}
            data-wiki-folder-row={dirPath}
            data-expanded={open ? "true" : "false"}
          >
            <div className="flex items-center" style={{ paddingLeft: indentPx }}>
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${open ? "Collapse" : "Expand"} ${node.name}`}
                title={`${open ? "Collapse" : "Expand"} ${node.name}`}
                onClick={() => onToggle(dirPath)}
                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <ChevronRight
                  className={cn("size-3 transition-transform", open && "rotate-90")}
                  strokeWidth={1.75}
                />
              </button>
              <button
                type="button"
                onClick={() => onActivateFolder(node)}
                aria-current={active ? "page" : undefined}
                className={cn(wikiRowClass(active), "px-1.5")}
              >
                <Folder className="size-3.5 shrink-0 text-subtle-foreground" strokeWidth={1.6} />
                <span className="min-w-0 flex-1 truncate">{node.name}</span>
                {cullFlaggedKeys.has(dirPath) && (
                  <StatusDot tone="warning" title="Suggested in pending cull batch" />
                )}
              </button>
            </div>
            {children}
          </div>
        );
      })}
    </Stack>
  );
}

export function WikiView({
  initialPath,
  findTargetKey = MAIN_WIKI_FIND_KEY,
  active = true,
}: {
  initialPath?: string;
  findTargetKey?: string;
  active?: boolean;
}) {
  const [tree, setTree] = useState<WikiTreeEntry[]>([]);
  const [usageByPath, setUsageByPath] = useState<Record<string, WikiUsageStats>>({});
  const [selectedPath, setSelectedPath] = useState(initialPath || "/root.md");
  const [node, setNode] = useState<WikiNode | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [editing, setEditing] = useState(false);
  const [draftRaw, setDraftRaw] = useState("");
  const [reason, setReason] = useState("");
  const [auditing, setAuditing] = useState(false);
  const tourMode = wantsTourMode();

  const mountedRef = useRef(true);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const [themeMode, setThemeMode] = useState<MermaidThemeMode>(() => getDocumentThemeMode());
  const treeReqRef = useRef(0);
  const nodeReqRef = useRef(0);
  const lastRequestedPathRef = useRef<string | null>(null);

  const proposals = useStore(data, (s) => s.proposals);
  const cullBatches = useStore(data, (s) => s.wikiCullBatches);

  const runningCullThreadId = useMemo(
    () => cullBatches.find((b) => b.status === "running")?.threadId ?? null,
    [cullBatches],
  );
  const runningCullThreadStatus = useStore(data, (s) =>
    runningCullThreadId ? (s.threads[runningCullThreadId]?.status ?? null) : null,
  );

  // Refresh cull batches automatically when a running wiki-cull worker transitions out of active.
  useEffect(() => {
    if (!runningCullThreadId) return;
    if (shouldRefreshWikiCullForStatus(runningCullThreadStatus)) {
      void refreshWikiCullBatches();
    }
  }, [runningCullThreadId, runningCullThreadStatus]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadTreeAndUsage = useCallback(async () => {
    const gen = ++treeReqRef.current;
    try {
      const [treeRes, usageRes] = await Promise.all([
        api().wikiTree(),
        api()
          .wikiUsage()
          .catch(() => ({ count: 0, rows: [] as WikiUsageStats[] })),
      ]);
      if (!mountedRef.current || gen !== treeReqRef.current) return;
      setTree(treeRes.entries ?? []);
      const map: Record<string, WikiUsageStats> = {};
      for (const e of treeRes.entries ?? []) {
        if (e.usage) map[e.path] = e.usage;
      }
      for (const row of usageRes.rows ?? []) {
        map[row.path] = row;
      }
      setUsageByPath(map);
    } catch (err) {
      if (mountedRef.current && gen === treeReqRef.current) {
        console.debug("loadTreeAndUsage failed:", err);
      }
    }
  }, []);

  const loadNode = useCallback(async (wikiPath: string) => {
    const gen = ++nodeReqRef.current;
    lastRequestedPathRef.current = wikiPath;
    const res = await attempt("Read wiki node failed", () => api().wikiNode(wikiPath));
    if (!res || !mountedRef.current || gen !== nodeReqRef.current) return;
    setNode(res);
    setDraftRaw(res.raw);
    setSelectedPath(wikiPath);
    setEditing(false);
    void api()
      .recordWikiUsage(wikiPath, "read")
      .then((u) => {
        if (mountedRef.current && u?.usage) {
          setUsageByPath((prev) => ({ ...prev, [wikiPath]: u.usage! }));
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadTreeAndUsage();
    void refreshWikiCullBatches();
  }, [loadTreeAndUsage]);

  // Single deduplicated load effect when initialPath is set or tree first lands.
  useEffect(() => {
    if (initialPath) {
      if (lastRequestedPathRef.current !== initialPath) {
        void loadNode(initialPath);
      }
      return;
    }
    if (!lastRequestedPathRef.current && tree.length > 0) {
      void loadNode(tree[0]?.path || "/root.md");
    }
  }, [initialPath, tree, loadNode]);

  const entriesByPath = useMemo(() => new Map(tree.map((e) => [e.path, e])), [tree]);

  const pendingCullBatch = useMemo(
    () =>
      cullBatches.find((b) => b.status === "pending_review") ??
      cullBatches.find((b) => b.status === "running") ??
      null,
    [cullBatches],
  );

  const cullFlaggedPaths = useMemo(() => {
    const set = new Set<string>();
    if (pendingCullBatch?.status === "pending_review") {
      for (const p of pendingCullBatch.proposals) set.add(p.path);
    }
    return set;
  }, [pendingCullBatch]);

  const wikiForest = useMemo(() => buildWikiTree(tree), [tree]);
  // Folder rows carry the cull dot when the folder itself or anything beneath it is flagged.
  const cullFlaggedKeys = useMemo(() => {
    const keys = new Set(cullFlaggedPaths);
    for (const flagged of cullFlaggedPaths) {
      for (const ancestor of ancestorFolderKeys(wikiForest, flagged)) keys.add(ancestor);
    }
    return keys;
  }, [cullFlaggedPaths, wikiForest]);

  const filtering = filterQuery.trim().length > 0;
  const filteredForest = useMemo(
    () => filterWikiTree(wikiForest, filterQuery),
    [wikiForest, filterQuery],
  );
  const [expandedFolders, setExpandedFolders] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() =>
    readCollapsedWikiSections(),
  );
  // Collapses made while searching live here, never in `expandedFolders`.
  const [searchCollapsed, setSearchCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const filteringRef = useRef(filtering);
  filteringRef.current = filtering;
  useEffect(() => {
    if (!filtering) setSearchCollapsed((prev) => (prev.size > 0 ? new Set() : prev));
  }, [filtering]);

  // Auto-expand every folder ancestor only when selectedPath actually changes after mount,
  // so remounting preserves persisted collapsed top-level sections.
  // In the isolated walkthrough tour mode, reveal initialPath immediately on mount.
  // Skip while filtering so selecting or clearing search leaves saved state untouched.
  const prevSelectedPathRef = useRef(tourMode && initialPath ? "" : selectedPath);
  const pendingRevealPathRef = useRef<string | null>(tourMode && initialPath ? initialPath : null);
  useEffect(() => {
    if (shouldRevealSelectedWikiPath(prevSelectedPathRef.current, selectedPath)) {
      prevSelectedPathRef.current = selectedPath;
      pendingRevealPathRef.current = selectedPath;
    }
    const targetPath = pendingRevealPathRef.current;
    if (!targetPath || filteringRef.current) return;
    if (wikiForest.length === 0) return;
    pendingRevealPathRef.current = null;
    const ancestors = ancestorFolderKeys(wikiForest, targetPath);
    if (ancestors.length === 0) return;
    setExpandedFolders((prev) => expandWikiFolders(prev, ancestors));
    setCollapsedSections((prev) => {
      let next: Set<string> | null = null;
      for (const dir of ancestors) {
        if (prev.has(dir)) {
          next ??= new Set(prev);
          next.delete(dir);
        }
      }
      if (!next) return prev;
      writeCollapsedWikiSections(next);
      return next;
    });
  }, [wikiForest, selectedPath]);

  // Search expansion is derived at render time: every filtered folder stays
  // expanded (minus search-time collapses) without mutating saved state, so
  // clearing the query restores the user's exact pre-search expansion.
  const effectiveExpanded = useMemo(
    () =>
      resolveWikiExpansion({
        filtering,
        filteredFolderKeys: collectWikiFolderKeys(filteredForest),
        searchCollapsed,
        expandedFolders,
      }),
    [filtering, filteredForest, searchCollapsed, expandedFolders],
  );

  const toggleSection = useCallback(
    (dirPath: string) => {
      if (filtering) return;
      setCollapsedSections((prev) => {
        const next = toggleCollapsedWikiSection(prev, dirPath, filtering);
        if (next !== prev) writeCollapsedWikiSections(next);
        return next;
      });
    },
    [filtering],
  );

  const toggleFolder = useCallback(
    (dirPath: string) => {
      const apply = (prev: ReadonlySet<string>) => toggleWikiFolderExpanded(prev, dirPath);
      if (filtering) setSearchCollapsed(apply);
      else setExpandedFolders(apply);
    },
    [filtering],
  );

  const handleSelectWikiPath = useCallback(
    (path: string) => {
      void loadNode(path);
    },
    [loadNode],
  );

  // Activating a folder row with a backing page opens the page AND expands the
  // folder, even when that page was already active and had been collapsed.
  // While filtering, operate only on `searchCollapsed` so saved state stays untouched.
  const handleActivateWikiFolder = useCallback(
    (node: WikiTreeNode) => {
      if (!node.pagePath) return;
      handleSelectWikiPath(node.pagePath);
      const dirPath = node.dirPath;
      if (filtering) {
        if (dirPath) {
          setSearchCollapsed((prev) => {
            if (!prev.has(dirPath)) return prev;
            const next = new Set(prev);
            next.delete(dirPath);
            return next;
          });
        }
        return;
      }
      setExpandedFolders((prev) => applyWikiFolderRowActivate(prev, node));
    },
    [handleSelectWikiPath, filtering],
  );

  const selectedEntry = useMemo(
    () => entriesByPath.get(selectedPath),
    [entriesByPath, selectedPath],
  );
  const meta = useMemo(() => extractWikiMetadata(node, selectedEntry), [node, selectedEntry]);
  const renderedBody = useMemo(() => {
    if (!node) return "";
    const withoutFrontmatter = stripWikiFrontmatter(node.raw);
    const deduped = stripDuplicateLeadingH1(withoutFrontmatter, meta.title);
    return renderMarkdown(deduped);
  }, [node, meta.title]);
  const hasMermaid = !editing && renderedBody.includes("md-mermaid");

  useEffect(() => observeDocumentThemeMode(setThemeMode), []);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !hasMermaid || !renderedBody || editing) return;
    void themeMode;
    void hydrateMermaid(el);
  }, [renderedBody, hasMermaid, editing, themeMode]);
  const usageText = formatWikiUsageSummary(usageByPath[selectedPath] ?? selectedEntry?.usage);
  const breadcrumbLabel = useMemo(
    () => formatWikiBreadcrumb(selectedPath, entriesByPath),
    [selectedPath, entriesByPath],
  );

  const saveNode = async () => {
    if (!node) return;
    const res = await attempt("Save wiki node failed", () =>
      api().writeWikiNode(node.path, draftRaw, reason.trim() || "Updated from Pitchfork Desktop"),
    );
    if (!res) return;
    setNode({ ...node, raw: draftRaw });
    setEditing(false);
    setReason("");
    notify("Wiki node committed");
  };

  const handleRunCull = async () => {
    setAuditing(true);
    try {
      await triggerWikiCullAudit("Manual cull audit from Wiki view");
    } finally {
      if (mountedRef.current) setAuditing(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-row bg-background" data-wiki-view="">
      {/* Secondary Wiki file tree */}
      <Surface
        level="canvas"
        bordered="right"
        className={cn(
          "flex shrink-0 flex-col bg-sidebar/50 select-none",
          tourMode ? "w-[208px]" : "w-[228px]",
        )}
      >
        <div className="shrink-0 px-3 pt-3 pb-2">
          <Text variant="heading" tone="heading" as="h2" className="mb-2">
            Wiki
          </Text>
          <div className="relative flex items-center">
            <Search
              className="pointer-events-none absolute left-2 size-3 text-subtle-foreground"
              strokeWidth={1.75}
            />
            <input
              type="search"
              aria-label="Filter wiki pages"
              placeholder="Filter pages…"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              className="h-7 w-full rounded-[6px] border border-border-seam bg-surface-recessed/70 pr-2 pl-7 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:bg-background focus:outline-none"
            />
          </div>
        </div>

        <nav aria-label="Wiki pages" className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
          <Stack gap="xs">
            {filteredForest.map((node) => {
              if (node.kind === "file") {
                return (
                  <WikiFileRow
                    key={node.key}
                    node={node}
                    indentPx={8}
                    active={node.path === selectedPath}
                    flagged={node.path != null && cullFlaggedPaths.has(node.path)}
                    leadingIcon
                    onSelect={handleSelectWikiPath}
                  />
                );
              }
              const sectionPagePath = node.pagePath;
              const sectionDirPath = node.dirPath ?? node.key;
              const sectionOpen = filtering || !collapsedSections.has(sectionDirPath);
              const isMonologue = sectionDirPath === "/monologue";
              return (
                <div
                  key={node.key}
                  className={cn(
                    isMonologue ? "mt-2 border-b border-border-hairline pb-1.5" : "mt-1.5",
                  )}
                  data-wiki-section={sectionDirPath}
                  data-expanded={sectionOpen ? "true" : "false"}
                >
                  <div className="flex items-center">
                    <button
                      type="button"
                      disabled={filtering}
                      aria-expanded={sectionOpen}
                      aria-label={`${sectionOpen ? "Collapse" : "Expand"} ${node.name}`}
                      title={
                        filtering
                          ? "Sections stay expanded while searching"
                          : `${sectionOpen ? "Collapse" : "Expand"} ${node.name}`
                      }
                      onClick={() => toggleSection(sectionDirPath)}
                      className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
                    >
                      <ChevronRight
                        className={cn("size-3 transition-transform", sectionOpen && "rotate-90")}
                        strokeWidth={1.75}
                      />
                    </button>
                    {sectionPagePath ? (
                      <button
                        type="button"
                        onClick={() => handleSelectWikiPath(sectionPagePath)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[11px] font-medium text-subtle-foreground hover:bg-state-hover hover:text-foreground"
                      >
                        <Folder className="size-3 shrink-0" strokeWidth={1.6} />
                        <span className="min-w-0 flex-1 truncate">{node.name}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={filtering}
                        onClick={() => toggleSection(sectionDirPath)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-left text-[11px] font-medium text-subtle-foreground hover:bg-state-hover hover:text-foreground disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-subtle-foreground"
                      >
                        <Folder className="size-3 shrink-0" strokeWidth={1.6} />
                        <span className="min-w-0 flex-1 truncate">{node.name}</span>
                      </button>
                    )}
                  </div>
                  {sectionOpen && (
                    <WikiTreeRows
                      nodes={node.children}
                      depth={1}
                      selectedPath={selectedPath}
                      expandedFolders={effectiveExpanded}
                      cullFlaggedKeys={cullFlaggedKeys}
                      compact={tourMode}
                      onSelect={handleSelectWikiPath}
                      onToggle={toggleFolder}
                      onActivateFolder={handleActivateWikiFolder}
                    />
                  )}
                </div>
              );
            })}
          </Stack>
        </nav>
      </Surface>

      {/* Main Wiki document column */}
      <div className="flex min-w-0 flex-1 flex-col bg-background">
        <Surface
          level="canvas"
          bordered="bottom"
          className={cn(
            "flex h-[44px] shrink-0 items-center justify-between gap-2",
            tourMode ? "px-3.5" : "px-6",
          )}
        >
          <Text
            variant="muted"
            tone="subtle"
            className={cn("truncate font-medium", tourMode && "text-[11.5px]")}
          >
            {tourMode ? breadcrumbLabel.replace(/^Projects \/ /, "") : breadcrumbLabel}
          </Text>
          <Row gap="xs">
            {!tourMode && (
              <ActionButton
                variant="ghost"
                size="xs"
                disabled={auditing}
                onClick={() => void handleRunCull()}
                title="Run wiki cull audit"
              >
                <RefreshCw className="size-3" />
                <span>{auditing ? "Auditing…" : "Cull audit"}</span>
              </ActionButton>
            )}
            {editing ? (
              <>
                <input
                  className="h-7 w-40 rounded-[6px] border border-border-seam bg-surface-raised px-2 text-[12px] text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  placeholder="Commit reason…"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
                <ActionButton
                  variant="primary"
                  size="xs"
                  onClick={() => void saveNode()}
                  aria-label="Commit wiki edit"
                >
                  <Save className="size-3" />
                  <span>Save</span>
                </ActionButton>
                <ActionButton
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setEditing(false)}
                  aria-label="Cancel edit"
                >
                  <X className="size-3.5" />
                </ActionButton>
              </>
            ) : (
              <ActionButton variant="secondary" size="xs" onClick={() => setEditing(true)}>
                <Edit3 className="size-3" />
                <span>Edit</span>
              </ActionButton>
            )}
          </Row>
        </Surface>

        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <DocumentFindBar
            targetKey={findTargetKey}
            active={active}
            contentRef={contentRef}
            scrollRef={scrollRef}
            textareaRef={editing ? editorRef : undefined}
            contentKey={`${selectedPath}:${editing ? "edit" : "read"}`}
            placeholder="Find in wiki…"
            ariaLabel="Find in wiki"
          />
          <div
            ref={scrollRef}
            className={cn(
              "relative min-h-0 flex-1 overflow-y-auto",
              tourMode ? "px-5 py-5" : "px-8 py-6",
            )}
          >
            <div ref={contentRef} className="mx-auto max-w-[720px]">
              {pendingCullBatch && (
                <WikiCullBanner
                  batch={pendingCullBatch}
                  entriesByPath={entriesByPath}
                  onSelectPath={(p) => void loadNode(p)}
                />
              )}

              {proposals.length > 0 && (
                <Stack gap="xs" className="mb-5" data-find-exclude="">
                  <Text variant="micro" tone="warning" className="font-medium">
                    Pending proposals ({proposals.length})
                  </Text>
                  {proposals.map((prop) => (
                    <Surface
                      key={prop.id}
                      level="danger"
                      bordered="danger"
                      radius="md"
                      padding="sm"
                    >
                      <Stack gap="xs">
                        <Row justify="between">
                          <Text variant="body" tone="heading" className="font-medium">
                            {formatWikiDisplayName(prop.path, entriesByPath)}
                          </Text>
                          <Text variant="micro" tone="muted">
                            {prop.action}
                          </Text>
                        </Row>
                        <Text variant="micro" tone="muted">
                          {prop.reason}
                        </Text>
                        {prop.diffText && <DiffBox text={prop.diffText} />}
                        <Row gap="xs">
                          <ActionButton
                            variant="approve"
                            size="xs"
                            onClick={() => void decideProposal(prop.id, true)}
                          >
                            <Check className="size-3" />
                            <span>Approve</span>
                          </ActionButton>
                          <ActionButton
                            variant="danger"
                            size="xs"
                            onClick={() => void decideProposal(prop.id, false)}
                          >
                            <X className="size-3" />
                            <span>Reject</span>
                          </ActionButton>
                        </Row>
                      </Stack>
                    </Surface>
                  ))}
                </Stack>
              )}

              {/* Minimal clean metadata header — zero raw sources: IDs */}
              <Stack gap="xs" className="mb-6 border-b border-border-seam/70 pb-4">
                <Row gap="sm" align="center" wrap>
                  <Text as="h1" variant="title" tone="heading">
                    {meta.title}
                  </Text>
                  {meta.involvement && (
                    <Surface
                      level="recessed"
                      bordered="all"
                      radius="sm"
                      padding="xs"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      {meta.involvement}
                    </Surface>
                  )}
                </Row>
                {meta.summary && (
                  <Text as="p" variant="body" tone="muted">
                    {meta.summary}
                  </Text>
                )}
                {!tourMode && (
                  <Text variant="micro" tone="subtle" tabular data-wiki-usage-stats="">
                    {usageText}
                  </Text>
                )}
              </Stack>

              {editing ? (
                <textarea
                  ref={editorRef}
                  aria-label="Wiki markdown editor"
                  className="min-h-[420px] w-full resize-y rounded-[8px] border border-border-seam bg-surface-recessed p-3.5 font-mono text-[12px] leading-relaxed text-foreground focus:border-input focus:outline-none"
                  value={draftRaw}
                  onChange={(e) => setDraftRaw(e.target.value)}
                />
              ) : (
                <div
                  ref={bodyRef}
                  className="pf-prose bb-code-highlight"
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is sanitized by DOMPurify in renderMarkdown
                  dangerouslySetInnerHTML={{ __html: renderedBody }}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function WikiTab({ tab, active }: TabProps) {
  return <WikiView initialPath={tab.ref} findTargetKey={benchTabFindKey(tab.id)} active={active} />;
}

export default WikiTab;
