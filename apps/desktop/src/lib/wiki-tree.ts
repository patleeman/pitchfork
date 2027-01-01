// Pure tree shaping for the Desktop Wiki sidebar. The daemon serves a flat
// `/api/v1/wiki/tree` entry list; this module folds it into a nested
// folder/file forest with the taxonomy rules the sidebar needs:
//
// - A folder containing only `index.md` stays a single leaf row (never a
//   collapsible folder with one redundant child).
// - A folder with `index.md` plus other pages becomes an expandable row whose
//   selection opens `index.md`; `index.md` is not duplicated among children.
// - A sibling `<folder>.md` next to `<folder>/` merges into the folder row so
//   there is no duplicate entry (e.g. `hosts.md` + `hosts/node-a.md`).
// - A bare subfolder renders as a collapsible row with a humanized title.
// - Nesting works at arbitrary depth.

import { isEmbedRequest } from "./embed";
import type { WikiTreeEntry } from "./types";

export interface WikiTreeNode {
  /** Stable key and disclosure identity: file path for files, folder path for folders. */
  readonly key: string;
  readonly kind: "file" | "folder";
  /** Humanized label: entry title when present, never a raw path or `.md` suffix. */
  readonly name: string;
  /** File nodes: the wiki path this row opens. */
  readonly path?: string;
  /** Folder nodes: page opened when the row is selected (`index.md` or a sibling `<folder>.md`). Bare folders omit it. */
  readonly pagePath?: string;
  /** Folder nodes: canonical folder path (e.g. `/domains/design`) used as the expansion key. */
  readonly dirPath?: string;
  readonly children: readonly WikiTreeNode[];
  /** Lowercased haystack for sidebar filtering (path, title and summary). */
  readonly searchText: string;
}

/** Humanizes one wiki path segment: `anti-slop` -> `Anti Slop`, `node-a` -> `Node A`. */
export function humanizeWikiSegment(segment: string): string {
  return segment
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** Converts a wiki path like `/projects/pitchfork/desktop.md` into a human-readable label. */
export function formatWikiDisplayName(
  wikiPath: string,
  entriesByPath?: ReadonlyMap<string, WikiTreeEntry>,
): string {
  const entry = entriesByPath?.get(wikiPath);
  if (entry?.title?.trim()) return entry.title.trim();
  const clean = wikiPath.replace(/^\/+/, "").replace(/\.md$/i, "");
  if (!clean || clean === "root") return "Operating Root";
  const parts = clean.split("/").filter(Boolean);
  const last = parts[parts.length - 1] ?? clean;
  const parentSegment = parts.length > 1 ? parts[parts.length - 2] : undefined;
  const base = last === "index" && parentSegment ? parentSegment : last;
  return humanizeWikiSegment(base);
}

function wikiBasename(wikiPath: string): string {
  const clean = wikiPath.replace(/^\/+/, "");
  const slash = clean.lastIndexOf("/");
  return slash === -1 ? clean : clean.slice(slash + 1);
}

function joinWikiDir(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : `/${name}`;
}

interface WikiDirGroups {
  /** Direct file children keyed by basename. */
  readonly files: Map<string, WikiTreeEntry>;
  /** Direct subfolder names mapped to every entry beneath them. */
  readonly subdirs: Map<string, WikiTreeEntry[]>;
}

function relativeToDir(wikiPath: string, dirPath: string): string {
  const clean = wikiPath.replace(/^\/+/, "");
  if (!dirPath) return clean;
  const prefix = `${dirPath.replace(/^\/+/, "")}/`;
  return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

function groupByParentDir(entries: readonly WikiTreeEntry[], dirPath: string): WikiDirGroups {
  const files = new Map<string, WikiTreeEntry>();
  const subdirs = new Map<string, WikiTreeEntry[]>();
  for (const entry of entries) {
    const clean = relativeToDir(entry.path, dirPath);
    const slash = clean.indexOf("/");
    if (slash === -1) {
      files.set(clean, entry);
      continue;
    }
    const name = clean.slice(0, slash);
    const list = subdirs.get(name);
    if (list) list.push(entry);
    else subdirs.set(name, [entry]);
  }
  return { files, subdirs };
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base" });
}

function makeFileNode(
  entry: WikiTreeEntry,
  entriesByPath: ReadonlyMap<string, WikiTreeEntry>,
): WikiTreeNode {
  return {
    key: entry.path,
    kind: "file",
    name: formatWikiDisplayName(entry.path, entriesByPath),
    path: entry.path,
    children: [],
    searchText: `${entry.path} ${entry.title} ${entry.summary}`.toLowerCase(),
  };
}

function buildNodes(
  dirPath: string,
  entries: readonly WikiTreeEntry[],
  entriesByPath: ReadonlyMap<string, WikiTreeEntry>,
): WikiTreeNode[] {
  const { files, subdirs } = groupByParentDir(entries, dirPath);
  const nodes: WikiTreeNode[] = [];

  // Operating root always leads top-level entries, followed by the Monologue workspace
  // group, ahead of other folders and root-level files.
  const rootEntry = !dirPath ? files.get("root.md") : undefined;
  if (rootEntry) {
    nodes.push(makeFileNode(rootEntry, entriesByPath));
    files.delete("root.md");
  }

  // Folders first, then files, each alphabetically (matches compareWikiTreeEntries ordering).
  const orderedSubdirNames = [...subdirs.keys()].sort((a, b) => {
    if (!dirPath) {
      if (a === "monologue" && b !== "monologue") return -1;
      if (b === "monologue" && a !== "monologue") return 1;
    }
    return compareNames(a, b);
  });
  for (const name of orderedSubdirNames) {
    const childEntries = subdirs.get(name);
    if (!childEntries) continue;
    const folderPath = joinWikiDir(dirPath, name);
    const indexEntry = childEntries.find(
      (e) =>
        wikiBasename(e.path) === "index.md" && !relativeToDir(e.path, folderPath).includes("/"),
    );
    const siblingEntry = files.get(`${name}.md`);
    const contentEntries = indexEntry ? childEntries.filter((e) => e !== indexEntry) : childEntries;

    if (indexEntry && contentEntries.length === 0 && !siblingEntry) {
      // Single-file index folder: one leaf row that opens `index.md`.
      nodes.push(makeFileNode(indexEntry, entriesByPath));
      continue;
    }

    // `index.md` is the canonical folder page; a sibling `<folder>.md` is absorbed
    // into the row so the folder never duplicates. When both exist, the sibling
    // stays visible as a child page instead of being dropped.
    const pageEntry = indexEntry ?? siblingEntry;
    const childNodes = buildNodes(
      folderPath,
      indexEntry ? contentEntries : childEntries,
      entriesByPath,
    );
    if (indexEntry && siblingEntry) {
      childNodes.push(makeFileNode(siblingEntry, entriesByPath));
      childNodes.sort((a, b) => a.key.localeCompare(b.key, undefined, { sensitivity: "base" }));
    }
    if (siblingEntry) files.delete(`${name}.md`);
    nodes.push({
      key: folderPath,
      kind: "folder",
      name: formatWikiDisplayName(folderPath, entriesByPath),
      dirPath: folderPath,
      ...(pageEntry ? { pagePath: pageEntry.path } : {}),
      children: childNodes,
      searchText:
        `${folderPath} ${name} ${pageEntry?.title ?? ""} ${pageEntry?.summary ?? ""}`.toLowerCase(),
    });
  }

  for (const basename of [...files.keys()].sort(compareNames)) {
    const fileEntry = files.get(basename);
    if (fileEntry) nodes.push(makeFileNode(fileEntry, entriesByPath));
  }
  return nodes;
}

/** Folds the flat wiki tree API list into the sidebar's nested node forest. */
export function buildWikiTree(entries: readonly WikiTreeEntry[]): WikiTreeNode[] {
  const entriesByPath = new Map(entries.map((e) => [e.path, e]));
  return buildNodes("", entries, entriesByPath);
}

/**
 * Prunes the forest to sidebar filter matches: a node survives when its own
 * haystack matches (keeping its whole subtree) or any descendant matches.
 */
export function filterWikiTree(nodes: readonly WikiTreeNode[], query: string): WikiTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...nodes];
  const out: WikiTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      if (node.searchText.includes(q)) out.push(node);
      continue;
    }
    if (node.searchText.includes(q)) {
      out.push(node);
      continue;
    }
    const children = filterWikiTree(node.children, query);
    if (children.length > 0) out.push({ ...node, children });
  }
  return out;
}

/** Collects every folder `dirPath` in a forest (used to auto-expand filtered branches). */
export function collectWikiFolderKeys(nodes: readonly WikiTreeNode[]): string[] {
  const keys: string[] = [];
  const walk = (list: readonly WikiTreeNode[]) => {
    for (const node of list) {
      if (node.kind !== "folder" || !node.dirPath) continue;
      keys.push(node.dirPath);
      walk(node.children);
    }
  };
  walk(nodes);
  return keys;
}

/**
 * Folder `dirPath` keys that enclose `targetPath`, discovered by walking the
 * built forest (shallowest first). Tree-based on purpose: when both `foo.md`
 * and `foo/index.md` exist, `foo.md` becomes a child of the `foo` folder node,
 * and selecting it must still reveal that enclosing folder.
 */
export function ancestorFolderKeys(nodes: readonly WikiTreeNode[], targetPath: string): string[] {
  const walk = (list: readonly WikiTreeNode[], ancestors: string[]): string[] | null => {
    for (const node of list) {
      if (node.kind === "file") {
        if (node.path === targetPath) return [...ancestors];
        continue;
      }
      if (node.pagePath === targetPath && node.dirPath) {
        return [...ancestors, node.dirPath];
      }
      if (node.dirPath) {
        const hit = walk(node.children, [...ancestors, node.dirPath]);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(nodes, []) ?? [];
}

/** Returns a new expansion set with `key` toggled. */
export function toggleWikiFolderExpanded(
  current: ReadonlySet<string>,
  key: string,
): ReadonlySet<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Adds every missing key to the expansion set; returns `current` unchanged when nothing is missing. */
export function expandWikiFolders(
  current: ReadonlySet<string>,
  keys: readonly string[],
): ReadonlySet<string> {
  let next: Set<string> | null = null;
  for (const key of keys) {
    if (current.has(key)) continue;
    next ??= new Set(current);
    next.add(key);
  }
  return next ?? current;
}

/**
 * Expansion set used at render time. While filtering, every folder returned by
 * `filterWikiTree` is expanded (minus anything the user collapsed during the
 * search) without touching the saved `expandedFolders` set, so clearing the
 * search restores the user's exact pre-search state. With no query, the saved
 * set is returned by reference.
 */
export function resolveWikiExpansion({
  filtering,
  filteredFolderKeys,
  searchCollapsed,
  expandedFolders,
}: {
  filtering: boolean;
  filteredFolderKeys: readonly string[];
  searchCollapsed: ReadonlySet<string>;
  expandedFolders: ReadonlySet<string>;
}): ReadonlySet<string> {
  if (!filtering) return expandedFolders;
  const next = new Set(filteredFolderKeys);
  for (const key of searchCollapsed) next.delete(key);
  return next;
}

/** Folder-row activation on a folder with a backing page: open the page AND expand the folder. */
export function applyWikiFolderRowActivate(
  current: ReadonlySet<string>,
  node: WikiTreeNode,
): ReadonlySet<string> {
  return node.dirPath ? expandWikiFolders(current, [node.dirPath]) : current;
}

export const WIKI_COLLAPSED_SECTIONS_STORAGE_KEY = "pitchfork.desktop.wiki.collapsedSections";

/** Reads persisted collapsed top-level Wiki section keys from storage. */
export function readCollapsedWikiSections(storage?: Pick<Storage, "getItem">): ReadonlySet<string> {
  if (storage === undefined && isEmbedRequest()) return new Set();
  let target = storage;
  if (target === undefined) {
    try {
      target = typeof localStorage !== "undefined" ? localStorage : undefined;
    } catch {
      return new Set();
    }
  }
  if (!target) return new Set();
  try {
    const raw = target.getItem(WIKI_COLLAPSED_SECTIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string" && v.startsWith("/")));
  } catch (err) {
    console.debug("readCollapsedWikiSections failed:", err);
    return new Set();
  }
}

/** Persists collapsed top-level Wiki section keys to storage. */
export function writeCollapsedWikiSections(
  sections: ReadonlySet<string>,
  storage?: Pick<Storage, "setItem">,
): void {
  if (storage === undefined && isEmbedRequest()) return;
  let target = storage;
  if (target === undefined) {
    try {
      target = typeof localStorage !== "undefined" ? localStorage : undefined;
    } catch {
      return;
    }
  }
  if (!target) return;
  try {
    target.setItem(WIKI_COLLAPSED_SECTIONS_STORAGE_KEY, JSON.stringify([...sections].sort()));
  } catch (err) {
    console.debug("writeCollapsedWikiSections failed:", err);
  }
}

/** Returns true when a wiki path transition should auto-expand enclosing folders/sections. */
export function shouldRevealSelectedWikiPath(prevPath: string, nextPath: string): boolean {
  return prevPath !== nextPath;
}

/** Returns the updated collapsed-sections set when toggling outside active search. */
export function toggleCollapsedWikiSection(
  current: ReadonlySet<string>,
  dirPath: string,
  filtering: boolean,
): ReadonlySet<string> {
  if (filtering) return current;
  return toggleWikiFolderExpanded(current, dirPath);
}
