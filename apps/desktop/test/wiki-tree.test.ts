import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WikiTreeEntry } from "../src/lib/types";
import {
  ancestorFolderKeys,
  applyWikiFolderRowActivate,
  buildWikiTree,
  collectWikiFolderKeys,
  expandWikiFolders,
  filterWikiTree,
  formatWikiDisplayName,
  humanizeWikiSegment,
  readCollapsedWikiSections,
  resolveWikiExpansion,
  shouldRevealSelectedWikiPath,
  toggleCollapsedWikiSection,
  toggleWikiFolderExpanded,
  WIKI_COLLAPSED_SECTIONS_STORAGE_KEY,
  type WikiTreeNode,
  writeCollapsedWikiSections,
} from "../src/lib/wiki-tree";
import { WikiTreeRows } from "../src/tabs/WikiTab";

function entry(path: string, title = "", summary = ""): WikiTreeEntry {
  return { path, title, summary };
}

function findNode(nodes: readonly WikiTreeNode[], key: string): WikiTreeNode | undefined {
  for (const node of nodes) {
    if (node.key === key) return node;
    const found = findNode(node.children, key);
    if (found) return found;
  }
  return undefined;
}

const REAL_SHAPES = [
  entry("/root.md", "Operating Root"),
  // Top-level taxonomy sections with bare subfolders.
  entry("/domains/doctrine.md", "Doctrine"),
  entry("/domains/hosts.md", "Hosts"),
  entry("/domains/hosts/node-a.md", "Build Server"),
  entry("/domains/hosts/node-b.md", "Home NAS"),
  entry("/domains/design/index.md", "Design Domain"),
  entry("/domains/design/anti-slop.md", "Anti-AI-Slop Catalog"),
  entry("/domains/design/visual-craft.md", "Visual Craft & Copy"),
  entry("/projects/pitchfork/index.md", "Pitchfork"),
  entry("/projects/pitchfork/desktop.md", "Pitchfork Desktop"),
  entry("/projects/pitchfork/mobile.md", "Pitchfork Mobile"),
  // Single-file index folder: stays a leaf.
  entry("/projects/demo-app/index.md", "Demo App"),
  // Deep recursion sample.
  entry("/skills/a/b/c/deep.md", "Deep"),
];

describe("buildWikiTree", () => {
  it("keeps root-level pages as flat file rows", () => {
    const tree = buildWikiTree([entry("/root.md", "Operating Root")]);
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({ kind: "file", path: "/root.md", name: "Operating Root" });
  });

  it("renders top-level taxonomy sections as folders with nested children", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const domains = findNode(tree, "/domains");
    expect(domains?.kind).toBe("folder");
    expect(domains?.children.map((c) => c.key)).toEqual([
      "/domains/design",
      "/domains/hosts",
      "/domains/doctrine.md",
    ]);
  });

  it("merges a sibling <folder>.md into the folder row without duplicating it", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const hosts = findNode(tree, "/domains/hosts");
    expect(hosts).toMatchObject({ kind: "folder", pagePath: "/domains/hosts.md" });
    expect(hosts?.children.map((c) => c.key)).toEqual([
      "/domains/hosts/node-a.md",
      "/domains/hosts/node-b.md",
    ]);
    // No standalone "Hosts" file row survives next to the folder.
    const hostsFile = findNode(tree, "/domains/hosts.md");
    expect(hostsFile).toBeUndefined();
  });

  it("keeps the sibling page as a child when the folder also has index.md", () => {
    const tree = buildWikiTree([
      entry("/domains/both.md", "Both"),
      entry("/domains/both/index.md", "Both Index"),
      entry("/domains/both/child.md", "Child"),
    ]);
    const both = findNode(tree, "/domains/both");
    expect(both).toMatchObject({ kind: "folder", pagePath: "/domains/both/index.md" });
    expect(both?.children.map((c) => c.key)).toEqual([
      "/domains/both.md",
      "/domains/both/child.md",
    ]);
  });

  it("renders a multi-file index folder as expandable without duplicating index.md", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const design = findNode(tree, "/domains/design");
    expect(design).toMatchObject({ kind: "folder", pagePath: "/domains/design/index.md" });
    expect(design?.children.map((c) => c.key)).toEqual([
      "/domains/design/anti-slop.md",
      "/domains/design/visual-craft.md",
    ]);
  });

  it("keeps a single-file index.md folder as one leaf row", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const phone = findNode(tree, "/projects/demo-app/index.md");
    expect(phone).toMatchObject({
      kind: "file",
      path: "/projects/demo-app/index.md",
      name: "Demo App",
    });
    expect(findNode(tree, "/projects/demo-app")).toBeUndefined();
  });

  it("nests folders at arbitrary depth", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const deep = findNode(tree, "/skills/a/b/c");
    expect(deep).toMatchObject({ kind: "folder" });
    expect(deep?.children.map((c) => c.key)).toEqual(["/skills/a/b/c/deep.md"]);
    expect(findNode(tree, "/skills/a")?.kind).toBe("folder");
    expect(findNode(tree, "/skills/a/b")?.kind).toBe("folder");
  });

  it("uses entry titles and humanized fallbacks, never raw paths or .md", () => {
    const tree = buildWikiTree([
      entry("/skills/runbook.md"),
      entry("/skills/no-title/file-name.md"),
    ]);
    const skills = findNode(tree, "/skills");
    expect(skills?.children.map((c) => c.name)).toEqual(["No Title", "Runbook"]);
    const labelled = [skills, ...(skills?.children ?? [])].filter(
      (node): node is WikiTreeNode => node != null,
    );
    for (const node of labelled) {
      expect(node.name).not.toContain(".md");
      expect(node.name).not.toContain("/");
    }
  });

  it("sorts /root.md first, then folders alphabetically, then other files", () => {
    const tree = buildWikiTree([
      entry("/skills/design.md"),
      entry("/domains/doctrine.md"),
      entry("/notes.md"),
      entry("/projects/demo/index.md"),
      entry("/root.md", "Operating Root"),
      entry("/about.md"),
    ]);
    expect(tree.map((n) => n.key)).toEqual([
      "/root.md",
      "/domains",
      "/projects",
      "/skills",
      "/about.md",
      "/notes.md",
    ]);
  });

  it("sorts folders before files, each alphabetically", () => {
    const tree = buildWikiTree([
      entry("/zeta/page.md"),
      entry("/alpha/page.md"),
      entry("/mid/page.md"),
      entry("/beta/file.md"),
    ]);
    expect(tree.map((n) => n.key)).toEqual(["/alpha", "/beta", "/mid", "/zeta"]);
  });

  it("groups /monologue/roster.md and /monologue/notes.md into a dedicated Monologue section", () => {
    const tree = buildWikiTree([
      entry("/root.md", "Operating Root"),
      entry("/domains/doctrine.md", "Doctrine"),
      entry("/projects/pitchfork/index.md", "Pitchfork"),
      entry("/monologue/roster.md", "Monologue Roster", "Standing playbook queue."),
      entry("/monologue/notes.md", "Monologue Notes", "Carry-over notes and cooldowns."),
    ]);
    expect(tree.map((n) => n.key)).toEqual(["/root.md", "/monologue", "/domains", "/projects"]);
    const monologue = findNode(tree, "/monologue");
    expect(monologue).toMatchObject({
      kind: "folder",
      name: "Monologue",
      dirPath: "/monologue",
    });
    expect(monologue?.children.map((c) => ({ key: c.key, name: c.name }))).toEqual([
      { key: "/monologue/notes.md", name: "Monologue Notes" },
      { key: "/monologue/roster.md", name: "Monologue Roster" },
    ]);
    expect(ancestorFolderKeys(tree, "/monologue/roster.md")).toEqual(["/monologue"]);
    expect(filterWikiTree(tree, "roster").map((n) => n.key)).toEqual(["/monologue"]);
  });

  it("ignores section toggles during active search and persists collapsed sections", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    const initial = new Set<string>(["/domains"]);
    expect(toggleCollapsedWikiSection(initial, "/monologue", true)).toBe(initial);
    const next = toggleCollapsedWikiSection(initial, "/monologue", false);
    expect([...next].sort()).toEqual(["/domains", "/monologue"]);

    writeCollapsedWikiSections(next, storage);
    expect(store.get(WIKI_COLLAPSED_SECTIONS_STORAGE_KEY)).toBe('["/domains","/monologue"]');
    expect([...readCollapsedWikiSections(storage)].sort()).toEqual(["/domains", "/monologue"]);

    // Corrupt storage falls back cleanly to empty set.
    store.set(WIKI_COLLAPSED_SECTIONS_STORAGE_KEY, "{not-json");
    expect([...readCollapsedWikiSections(storage)]).toEqual([]);
  });

  it("skips initial-mount auto-expand and only reveals ancestors when selectedPath changes", () => {
    expect(shouldRevealSelectedWikiPath("/monologue/roster.md", "/monologue/roster.md")).toBe(
      false,
    );
    expect(shouldRevealSelectedWikiPath("/root.md", "/monologue/roster.md")).toBe(true);
  });
});

describe("filterWikiTree", () => {
  it("returns the whole tree for an empty query", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    expect(filterWikiTree(tree, "   ")).toHaveLength(tree.length);
  });

  it("keeps ancestor folders of a matching page and prunes the rest", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const filtered = filterWikiTree(tree, "node-a");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.key).toBe("/domains");
    const hosts = findNode(filtered, "/domains/hosts");
    expect(hosts?.children.map((c) => c.key)).toEqual(["/domains/hosts/node-a.md"]);
  });

  it("matches on title and summary, not just path", () => {
    const tree = buildWikiTree([
      entry("/projects/x/index.md", "Neon Router", "routes local inference"),
      entry("/projects/y/index.md", "Boring", "nothing"),
    ]);
    const filtered = filterWikiTree(tree, "inference");
    expect(findNode(filtered, "/projects/x/index.md")).toBeDefined();
    expect(findNode(filtered, "/projects/y/index.md")).toBeUndefined();
  });

  it("keeps a whole subtree when the folder itself matches", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const filtered = filterWikiTree(tree, "design");
    const design = findNode(filtered, "/domains/design");
    expect(design).toBeDefined();
    expect(design?.children).toHaveLength(2);
  });
});

describe("tree-based ancestor discovery", () => {
  it("computes ancestor folder keys shallowest first", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    expect(ancestorFolderKeys(tree, "/domains/design/anti-slop.md")).toEqual([
      "/domains",
      "/domains/design",
    ]);
    expect(ancestorFolderKeys(tree, "/root.md")).toEqual([]);
  });

  it("reveals the enclosing folder when foo.md sits as a child of foo/index.md", () => {
    const tree = buildWikiTree([
      entry("/domains/foo.md", "Foo Sibling"),
      entry("/domains/foo/index.md", "Foo Index"),
      entry("/domains/foo/child.md", "Child"),
    ]);
    // foo.md becomes a child page inside the foo folder node, so selecting it
    // must expand that folder, not just its parent.
    expect(ancestorFolderKeys(tree, "/domains/foo.md")).toEqual(["/domains", "/domains/foo"]);
    expect(ancestorFolderKeys(tree, "/domains/foo/index.md")).toEqual(["/domains", "/domains/foo"]);
    expect(ancestorFolderKeys(tree, "/domains/foo/child.md")).toEqual(["/domains", "/domains/foo"]);
  });

  it("returns nothing for paths outside the forest", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    expect(ancestorFolderKeys(tree, "/nowhere/gone.md")).toEqual([]);
  });
});

describe("search expansion is non-mutating", () => {
  const saved = new Set(["/domains"]);
  const searchCollapsed = new Set(["/domains/hosts"]);

  it("expands every filtered folder minus search-time collapses while filtering", () => {
    const resolved = resolveWikiExpansion({
      filtering: true,
      filteredFolderKeys: ["/domains", "/domains/design", "/domains/hosts"],
      searchCollapsed,
      expandedFolders: saved,
    });
    expect([...resolved].sort()).toEqual(["/domains", "/domains/design"]);
    // Saved state is untouched.
    expect(saved).toEqual(new Set(["/domains"]));
  });

  it("restores the exact pre-search set by reference when the query clears", () => {
    const resolved = resolveWikiExpansion({
      filtering: false,
      filteredFolderKeys: [],
      searchCollapsed,
      expandedFolders: saved,
    });
    expect(resolved).toBe(saved);
  });
});

describe("folder-row activation", () => {
  const tree = buildWikiTree(REAL_SHAPES);
  const hosts = findNode(tree, "/domains/hosts");

  it("re-expands a collapsed folder when its page is reselected", () => {
    if (!hosts) throw new Error("missing hosts folder");
    expect(hosts.kind).toBe("folder");
    const collapsed = toggleWikiFolderExpanded(new Set(["/domains/hosts"]), "/domains/hosts");
    expect(collapsed.has("/domains/hosts")).toBe(false);
    const reopened = applyWikiFolderRowActivate(collapsed, hosts);
    expect(reopened.has("/domains/hosts")).toBe(true);
  });

  it("is a no-op reference when the folder is already expanded", () => {
    if (!hosts) throw new Error("missing hosts folder");
    const expanded = new Set(["/domains/hosts"]);
    expect(applyWikiFolderRowActivate(expanded, hosts)).toBe(expanded);
  });
});

describe("expansion helpers", () => {
  it("collects every folder key in the forest", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const keys = collectWikiFolderKeys(tree);
    expect(keys).toContain("/domains");
    expect(keys).toContain("/domains/design");
    expect(keys).toContain("/skills/a/b/c");
    expect(keys).not.toContain("/domains/doctrine.md");
  });

  it("toggles folder keys without mutating the input set", () => {
    const initial = new Set<string>();
    const opened = toggleWikiFolderExpanded(initial, "/domains/design");
    expect(opened.has("/domains/design")).toBe(true);
    expect(initial.size).toBe(0);
    const closed = toggleWikiFolderExpanded(opened, "/domains/design");
    expect(closed.has("/domains/design")).toBe(false);
  });

  it("expandWikiFolders is a no-op when nothing is missing", () => {
    const current = new Set(["/domains"]);
    expect(expandWikiFolders(current, ["/domains"])).toBe(current);
    const grown = expandWikiFolders(current, ["/domains", "/projects"]);
    expect(grown).not.toBe(current);
    expect(grown.has("/projects")).toBe(true);
  });
});

describe("label helpers", () => {
  it("humanizes segments and display names", () => {
    expect(humanizeWikiSegment("anti-slop")).toBe("Anti Slop");
    expect(humanizeWikiSegment("node-a")).toBe("Node A");
    expect(formatWikiDisplayName("/projects/pitchfork/index.md")).toBe("Pitchfork");
    expect(formatWikiDisplayName("/root.md")).toBe("Operating Root");
  });
});

describe("sidebar disclosure accessibility", () => {
  const noop = () => undefined;
  function renderRows(nodes: readonly WikiTreeNode[], expanded: ReadonlySet<string>): string {
    return renderToStaticMarkup(
      createElement(WikiTreeRows, {
        nodes,
        depth: 1,
        selectedPath: "/root.md",
        expandedFolders: expanded,
        cullFlaggedKeys: new Set<string>(),
        onSelect: noop,
        onToggle: noop,
        onActivateFolder: noop,
      }),
    );
  }
  function requireNode(nodes: readonly WikiTreeNode[], key: string): WikiTreeNode {
    const found = findNode(nodes, key);
    if (!found) throw new Error(`missing node ${key}`);
    return found;
  }

  it("renders a bare folder as ONE full-row disclosure button with aria-expanded", () => {
    const tree = buildWikiTree([
      entry("/domains/runners/swarm.md", "Swarm"),
      entry("/domains/runners/queue.md", "Queue"),
    ]);
    const runners = requireNode(tree, "/domains/runners");
    expect(runners.pagePath).toBeUndefined();

    const collapsed = renderRows([runners], new Set());
    expect(collapsed.match(/<button/g)).toHaveLength(1);
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain("w-full");
    expect(collapsed).toContain("Runners");

    const open = renderRows([runners], new Set(["/domains/runners"]));
    expect(open).toContain('aria-expanded="true"');
    // One disclosure row plus the two child file rows.
    expect(open.match(/<button/g)).toHaveLength(3);
  });

  it("keeps the chevron as the sole aria-expanded control for folder pages", () => {
    const tree = buildWikiTree(REAL_SHAPES);
    const hosts = requireNode(tree, "/domains/hosts");
    const markup = renderRows([hosts], new Set());
    expect(markup.match(/aria-expanded=/g)).toHaveLength(1);
    expect(markup.match(/<button/g)).toHaveLength(2);
    expect(markup).toContain('aria-expanded="false"');
  });
});
