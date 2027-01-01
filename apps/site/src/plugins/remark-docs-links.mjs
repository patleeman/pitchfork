import path from "node:path";
import { visit } from "unist-util-visit";
import { slugForEntry } from "../lib/docs.mjs";

/*
 * Rewrite relative links in root docs/*.md so they work on the built site
 * while staying valid GitHub links in the source files. Handles both inline
 * `link` nodes and reference-style `definition` nodes.
 *
 * - Docs-relative Markdown (`foo.md`, `./foo.md`, `sub/foo.md`) becomes
 *   `/docs/<slug>/`; `README.md` / `./README.md` becomes `/docs/`.
 * - Links escaping docs/ (`../packages/...`, `../formal/...`, `../README.md`)
 *   become GitHub blob URLs for the current branch.
 * - External, absolute, and in-page (#) links pass through untouched.
 *   Fragments are preserved on rewritten links.
 */

const GITHUB_REPO = "https://github.com/patleeman/pitchfork";

function resolveRelative(href, currentDir, docsSlugs) {
  const [pathPart, fragment] = href.split("#");
  const suffix = fragment ? `#${fragment}` : "";
  const normalized = path.posix.normalize(path.posix.join(currentDir, pathPart));
  if (normalized === ".." || normalized.startsWith("../")) {
    const target = normalized.replace(/^(\.\.\/)+/, "").replace(/^\.\.\/?/, "");
    return `${GITHUB_REPO}/blob/main/${target}${suffix}`;
  }
  if (normalized.toLowerCase().endsWith(".md")) {
    // Reuse the shared slug helper: README.md at any depth becomes its
    // parent's index ("sub/README.md" -> "docs/sub"), others keep their
    // lowercased subdirectory path.
    const siteSlug = slugForEntry(normalized);
    if (docsSlugs.has(siteSlug)) return `/${siteSlug}/${suffix}`;
  }
  return href;
}

export function remarkDocsLinks({ docsSlugs = new Set(), docsDir = "" } = {}) {
  return (tree, file) => {
    // Drop the first H1: Starlight already renders the title as the page H1,
    // so keeping it would duplicate the heading on every docs page.
    const firstH1 = tree.children.findIndex((node) => node.type === "heading" && node.depth === 1);
    if (firstH1 !== -1) tree.children.splice(firstH1, 1);
    // Directory of the current file, relative to docs/ ("" for top level).
    let currentDir = "";
    if (file?.path && docsDir) {
      const rel = path.relative(docsDir, file.path);
      if (!rel.startsWith("..")) currentDir = path.posix.dirname(rel.split(path.sep).join("/"));
      if (currentDir === ".") currentDir = "";
    }
    visit(tree, ["link", "definition"], (node) => {
      const href = node.url;
      if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href)) return;
      if (href.startsWith("/")) return;
      node.url = resolveRelative(href, currentDir, docsSlugs);
    });
  };
}
