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

/* Sidebar mirrors T3Code's user-journey grouping and docs/README.md order:
   Overview first, then 7 focused groups. Existing slugs are preserved.
   Any future docs/*.md file not listed here is auto-appended after the groups. */
export const SIDEBAR_GROUPS = [
  {
    label: "Getting started",
    collapsed: false,
    files: ["install.md", "faq.md"],
  },
  {
    label: "Everyday workflow",
    collapsed: false,
    files: [
      "concepts.md",
      "fork-and-merge.md",
      "communication.md",
      "projects-and-pages.md",
      "composer.md",
      "verification.md",
    ],
  },
  {
    label: "Knowledge & autonomy",
    collapsed: true,
    files: [
      "wiki-and-monologue.md",
      "skills.md",
      "monologue.md",
      "automations.md",
      "involvement.md",
    ],
  },
  {
    label: "Providers",
    collapsed: true,
    files: [
      "providers.md",
      "providers-claude-code.md",
      "providers-codex.md",
      "providers-antigravity.md",
      "providers-pi.md",
      "providers-opencode.md",
      "providers-acp.md",
    ],
  },
  {
    label: "Clients & remote",
    collapsed: true,
    files: ["desktop.md", "cli-and-tui.md", "mobile.md", "remote-hosts.md", "notifications.md"],
  },
  {
    label: "Extensions & integrations",
    collapsed: true,
    files: [
      "extensions.md",
      "mcp-and-tools.md",
      "builtin-extensions.md",
      "secrets-and-guardrails.md",
    ],
  },
  {
    label: "Operations & reference",
    collapsed: true,
    files: [
      "operations.md",
      "cli-reference.md",
      "configuration.md",
      "usage-and-limits.md",
      "troubleshooting.md",
      "architecture.md",
    ],
  },
];

const SIDEBAR_LABELS = new Map([
  ["README.md", "Overview"],
  ["install.md", "Install & quickstart"],
  ["faq.md", "FAQ"],
  ["concepts.md", "One Agent & Main"],
  ["fork-and-merge.md", "Fork & merge"],
  ["communication.md", "Attention Dock & decisions"],
  ["projects-and-pages.md", "Projects & Pages"],
  ["composer.md", "Composer & rich replies"],
  ["verification.md", "Verification & review"],
  ["wiki-and-monologue.md", "Self-managed Wiki"],
  ["skills.md", "Skills & slash commands"],
  ["monologue.md", "Background Monologue"],
  ["automations.md", "Automations & wakeups"],
  ["involvement.md", "Involvement & standing rules"],
  ["providers.md", "Meta-Harness & routing"],
  ["providers-claude-code.md", "Claude Code"],
  ["providers-codex.md", "Codex"],
  ["providers-antigravity.md", "Antigravity"],
  ["providers-pi.md", "Pi"],
  ["providers-opencode.md", "OpenCode"],
  ["providers-acp.md", "ACP providers"],
  ["desktop.md", "Desktop & Workbench"],
  ["cli-and-tui.md", "Terminal (fk-rex TUI)"],
  ["mobile.md", "iPhone / Mobile"],
  ["remote-hosts.md", "Remote hosts & Tailscale"],
  ["notifications.md", "Notifications"],
  ["extensions.md", "Extensions & SDK"],
  ["mcp-and-tools.md", "MCP servers & tools"],
  ["builtin-extensions.md", "Built-in extensions"],
  ["secrets-and-guardrails.md", "Secrets & guardrails"],
  ["operations.md", "Running fkd in background"],
  ["cli-reference.md", "CLI reference (fk)"],
  ["configuration.md", "Configuration & settings"],
  ["usage-and-limits.md", "Usage, retries & limits"],
  ["troubleshooting.md", "Backups & troubleshooting"],
  ["architecture.md", "Architecture & internals"],
]);

export function sidebarLabel(docsDir, relative) {
  if (slugForEntry(relative) === "docs") return "Overview";
  const mapped = SIDEBAR_LABELS.get(relative);
  if (mapped) return mapped;
  return readDocTitle(docsDir, relative).replace(/^Pitchfork\s+/, "");
}
