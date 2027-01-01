import type { WikiProposalRecord } from "./thread.js";

export interface WikiChangeSet {
  readonly id: string;
  readonly title: string;
  readonly sourceRef: string;
  readonly proposals: readonly WikiProposalRecord[];
}

function summarizeChangeSetTitle(proposals: readonly WikiProposalRecord[]): string {
  const dirs = new Set<string>();
  for (const p of proposals) {
    if (p.path === "/root.md") dirs.add("root");
    else if (p.path.startsWith("/projects/")) dirs.add("projects");
    else if (p.path.startsWith("/domains/")) dirs.add("domains");
    else if (p.path.startsWith("/roles/")) dirs.add("roles");
    else if (p.path.startsWith("/skills/")) dirs.add("skills");
  }
  const scope = dirs.size > 0 ? ` (${Array.from(dirs).join(", ")})` : "";
  return `${proposals.length} wiki changes${scope}`;
}

/**
 * Groups related pending Tree Wiki proposals (same supervisor + primary source provenance, or
 * created within 60 seconds when unattributed) into PR-style Change Sets. Standalone proposals
 * remain single `wiki_proposal` entries.
 */
export function groupWikiProposals(
  proposals: readonly WikiProposalRecord[],
): (
  | { readonly kind: "wiki_proposal"; readonly proposal: WikiProposalRecord }
  | { readonly kind: "wiki_changeset"; readonly changeset: WikiChangeSet }
)[] {
  const groups = new Map<string, WikiProposalRecord[]>();
  const order: string[] = [];

  for (const p of proposals) {
    const primarySource = p.sourceEntries[0];
    let key: string;
    if (primarySource) {
      key = `${p.threadId}|src:${primarySource}`;
    } else {
      const bucket = Math.floor(Date.parse(p.createdAt || "") / 60_000) || 0;
      key = `${p.threadId}|t:${bucket}`;
    }
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
      order.push(key);
    }
    list.push(p);
  }

  const out: (
    | { readonly kind: "wiki_proposal"; readonly proposal: WikiProposalRecord }
    | { readonly kind: "wiki_changeset"; readonly changeset: WikiChangeSet }
  )[] = [];

  for (const key of order) {
    const list = groups.get(key)!;
    if (list.length === 1) {
      out.push({ kind: "wiki_proposal", proposal: list[0]! });
    } else {
      const sorted = [...list].sort((a, b) => a.path.localeCompare(b.path));
      const sourceRef = sorted[0]?.sourceEntries[0] ?? sorted[0]?.threadId ?? "batch";
      out.push({
        kind: "wiki_changeset",
        changeset: {
          id: key,
          title: summarizeChangeSetTitle(sorted),
          sourceRef,
          proposals: sorted,
        },
      });
    }
  }
  return out;
}

type WikiLineKind = "body" | "metadata" | "sources" | "policy" | "delimiter";

// The wiki store emits a full-file unified diff. Track each side separately so
// deleting a YAML key cannot change the classification of the replacement.
function lineClassifier() {
  let first = true;
  let frontMatter = false;
  let field: WikiLineKind = "metadata";
  return (text: string): WikiLineKind => {
    if ((first || frontMatter) && text === "---") {
      first = false;
      frontMatter = !frontMatter;
      return "delimiter";
    }
    first = false;
    if (!frontMatter) return "body";
    const key = /^([\w-]+):/.exec(text)?.[1];
    if (key) {
      field =
        key === "sources"
          ? "sources"
          : ["approval_policy", "involvement", "mounts", "expires_at"].includes(key)
            ? "policy"
            : "metadata";
    }
    return field;
  };
}

function classifyDiff(diff: string) {
  const before = lineClassifier();
  const after = lineClassifier();
  const lines = diff.split("\n");
  if (lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ")) lines.splice(0, 2);
  return lines
    .filter((line) => /^[ +\-]/.test(line))
    .map((line) => {
      const text = line.slice(1);
      const oldKind = line[0] !== "+" ? before(text) : undefined;
      const kind = line[0] === "-" ? oldKind! : after(text);
      return { line, kind, changed: line[0] !== " " };
    });
}

export function isProvenanceOnly(proposal: WikiProposalRecord): boolean {
  const changes = classifyDiff(proposal.diffText).filter((row) => row.changed);
  return changes.length > 0 && changes.every((row) => row.kind === "sources");
}

export function wikiPreviewLines(diff: string, limit = 12, bodyOnly = false): string[] {
  const rows = classifyDiff(diff);
  const body: string[] = [];
  const policy: string[] = [];
  const metadata: string[] = [];
  let last = -1;
  for (const [i, row] of rows.entries()) {
    if (row.kind === "body") {
      if (!row.changed && !rows[i - 1]?.changed && !rows[i + 1]?.changed) continue;
      if (last >= 0 && last < i - 1) body.push("…");
      body.push(row.line);
      last = i;
    } else if (!bodyOnly && row.changed && row.kind === "policy") {
      policy.push(row.line);
    } else if (!bodyOnly && row.changed && row.kind === "metadata") {
      metadata.push(row.line);
    }
  }
  const budget = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 12;
  const bodyBudget = Math.min(budget, Math.max(2, budget - policy.length));
  const visible = body.slice(0, bodyBudget);
  visible.push(...policy.slice(0, budget - visible.length));
  visible.push(...metadata.slice(0, budget - visible.length));
  if (budget > 1 && body.length + policy.length + metadata.length > budget) {
    visible[budget - 1] = "…";
  }
  return visible;
}
