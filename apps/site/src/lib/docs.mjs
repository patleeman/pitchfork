import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/*
 * Shared helpers for the docs/ source of truth. Used by both the Astro
 * config (sidebar + remark plugin) and content.config.ts (loader), so slug
 * mapping and title extraction stay in exactly one place.
 */

export function titleFromH1(body, fallback) {
  const match = /^#\s+(.+?)\s*$/m.exec(body ?? "");
  return match ? match[1].replace(/[*_`]/g, "") : fallback;
}

export function humanize(name) {
  return name
    .split("/")
    .pop()
    .replace(/\.md$/, "")
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

/*
 * Map a docs-relative Markdown path to its site slug. README.md (any case)
 * becomes the docs index ("docs"), every other file keeps its subdirectory
 * path, lowercased. A returned slug of "docs" means the /docs/ index page.
 */
export function slugForEntry(entry) {
  const parts = entry.replace(/\.md$/i, "").split("/").filter(Boolean);
  const last = parts.pop();
  if (last.toLowerCase() === "readme") {
    return parts.length ? `docs/${parts.join("/")}` : "docs";
  }
  return `docs/${[...parts, last].join("/").toLowerCase()}`;
}

/** Recursively list docs/*.md as paths relative to docsDir, sorted. */
export function listDocs(docsDir) {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, name.name);
      if (name.isDirectory()) walk(full);
      else if (name.name.toLowerCase().endsWith(".md")) {
        found.push(path.relative(docsDir, full).split(path.sep).join("/"));
      }
    }
  };
  walk(docsDir);
  return found.sort((a, b) => a.localeCompare(b));
}

export function readDocTitle(docsDir, relative) {
  const raw = readFileSync(path.join(docsDir, relative), "utf8");
  return titleFromH1(raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ""), humanize(relative));
}

/* Sidebar order mirrors docs/README.md's own structure: Overview first,
   then Concepts & Architecture, Clients, and Extend & Operate. Any future
   docs/*.md file not listed here is auto-appended after the groups. */
export const SIDEBAR_GROUPS = [
  {
    label: "Concepts & Architecture",
    files: [
      "concepts.md",
      "architecture.md",
      "communication.md",
      "wiki-and-monologue.md",
      "providers.md",
    ],
  },
  { label: "Clients", files: ["desktop.md", "cli-and-tui.md", "mobile.md"] },
  { label: "Extend & Operate", files: ["extensions.md", "operations.md"] },
];

export function sidebarLabel(docsDir, relative) {
  if (slugForEntry(relative) === "docs") return "Overview";
  return readDocTitle(docsDir, relative).replace(/^Pitchfork\s+/, "");
}
