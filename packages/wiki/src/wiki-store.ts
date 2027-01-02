import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { InvolvementLevel, ProposalId } from "@pitchfork/core";
import { BOOTSTRAP_WIKI_FILES } from "./bootstrap.js";
import { buildUnifiedDiff } from "./diff.js";
import { lintWikiNode } from "./linter.js";
import {
  getAncestorPaths,
  isValidWikiPath,
  normalizeWikiMount,
  normalizeWikiPath,
  parseWikiNode,
} from "./parser.js";
import type {
  ComposedWikiBundle,
  LintResult,
  ProposalPreview,
  ResolvedWikiNode,
  WikiLintOptions,
  WikiTreeEntry,
} from "./types.js";

const PRECEDENCE_BUCKET_ORDER: Readonly<Record<string, number>> = {
  root: 0,
  roles: 1,
  domains: 2,
  skills: 3,
  projects: 4,
  monologue: 5,
};

const INVOLVEMENT_STRICTNESS: Readonly<Record<InvolvementLevel, number>> = {
  "hands-off": 0,
  "check-in": 1,
  "deep-pair": 2,
};

export const MAX_MOUNT_DEPTH = 4;
export const MAX_MOUNTED_NODES = 32;

function precedenceRank(wikiPath: string): [number, number, string] {
  if (wikiPath === "/root.md") {
    return [0, 0, wikiPath];
  }
  const segments = wikiPath.slice(1).split("/");
  const bucket = PRECEDENCE_BUCKET_ORDER[segments[0]!] ?? 3;
  // Shallow ancestors precede deeper leaves within the same bucket.
  const isIndex = segments[segments.length - 1] === "index.md";
  const depthScore = segments.length * 2 - (isIndex ? 1 : 0);
  return [bucket, depthScore, wikiPath];
}

function comparePrecedence(a: string, b: string): number {
  const ra = precedenceRank(a);
  const rb = precedenceRank(b);
  if (ra[0] !== rb[0]) return ra[0] - rb[0];
  if (ra[1] !== rb[1]) return ra[1] - rb[1];
  return ra[2].localeCompare(rb[2]);
}

export interface WikiCommitMetadata {
  readonly expectedDiffText?: string;
  readonly reason: string;
  readonly sourceEntries: readonly string[];
  readonly proposalId?: ProposalId;
  readonly authorName?: string;
  readonly authorEmail?: string;
}

export interface WikiCommitResult {
  readonly gitCommit: string;
  readonly diffText: string;
  readonly path: string;
}

interface CachedParsedNode {
  readonly mtimeMs: number;
  readonly size: number;
  readonly parsed: ReturnType<typeof parseWikiNode>;
}

interface CachedTreeMap {
  readonly headCommit: string;
  readonly scannedAt: number;
  readonly entries: readonly WikiTreeEntry[];
}

const TREE_CACHE_TTL_MS = 500;

/**
 * Tier C Git-backed Tree Wiki store (`<dataDir>/wiki`).
 * Auto-initializes with the bootstrap seed (`/root.md`, `/domains/`, `/roles/`, `/skills/`, `/monologue/`).
 */
export class GitWikiStore {
  readonly #repoDir: string;
  readonly #parseCache = new Map<string, CachedParsedNode>();
  #treeCache: CachedTreeMap | null = null;

  constructor(wikiDir: string) {
    this.#repoDir = path.resolve(wikiDir);
    this.#ensureInitialized();
  }

  get repoDir(): string {
    return this.#repoDir;
  }

  getHeadCommit(): string {
    // Fast path: resolve .git/HEAD (+ loose ref) directly without spawning a `git` subprocess.
    // Falls back to `git rev-parse HEAD` for packed-refs or linked worktrees.
    try {
      const gitDir = path.join(this.#repoDir, ".git");
      const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
      if (/^[0-9a-f]{40,64}$/i.test(headRaw)) {
        return headRaw;
      }
      if (headRaw.startsWith("ref:")) {
        const refRel = headRaw.slice(4).trim();
        const refFile = path.join(gitDir, refRel);
        if (fs.existsSync(refFile)) {
          const sha = fs.readFileSync(refFile, "utf8").trim();
          if (/^[0-9a-f]{40,64}$/i.test(sha)) {
            return sha;
          }
        }
      }
    } catch {
      // Fallback below.
    }
    return this.#git(["rev-parse", "HEAD"]).trim();
  }

  listPaths(): string[] {
    const paths: string[] = [];
    const walk = (dir: string, relPrefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === ".git") {
          continue;
        }
        const full = path.join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const wikiPath = `/${rel}`;
          if (isValidWikiPath(wikiPath)) {
            paths.push(wikiPath);
          }
        }
      }
    };
    walk(this.#repoDir, "");
    return paths.sort(comparePrecedence);
  }

  readRaw(wikiPath: string): string | null {
    const normalized = normalizeWikiPath(wikiPath);
    const absPath = this.#absPath(normalized);
    if (!fs.existsSync(absPath)) {
      return null;
    }
    return fs.readFileSync(absPath, "utf8");
  }

  readNode(wikiPath: string): ResolvedWikiNode | null {
    const normalized = normalizeWikiPath(wikiPath);
    const raw = this.readRaw(normalized);
    if (raw === null) {
      return null;
    }

    const parsed = parseWikiNode(normalized, raw);
    const { involvement } = this.#resolveInheritedPolicy(normalized);

    return {
      ...parsed,
      effectiveApprovalPolicy: "supervisor-auto",
      effectiveInvolvement: involvement,
    };
  }

  /**
   * Resolves a wiki path together with all existing ancestors,
   * deduplicated and ordered by precedence: `/root.md` -> `/roles/` -> `/domains/` -> `/skills/` -> `/projects/`.
   */
  readChain(wikiPath: string): ResolvedWikiNode[] {
    return this.composeMountedNodes([wikiPath]).nodes as ResolvedWikiNode[];
  }

  composeMountedNodes(wikiPaths: readonly string[]): ComposedWikiBundle {
    const rawCache = new Map<string, string | null>();
    const parsedCache = new Map<string, ReturnType<typeof parseWikiNode> | null>();
    const resolvedMap = new Map<string, ResolvedWikiNode>();
    const directPaths = new Set<string>();
    const queued = new Set<string>();
    const queue: { readonly path: string; readonly depth: number }[] = [];
    let allPaths: string[] | null = null;

    const enqueue = (wikiPath: string, depth: number) => {
      const normalized = normalizeWikiPath(wikiPath);
      if (depth === 0) {
        directPaths.add(normalized);
      }
      if (!resolvedMap.has(normalized) && !queued.has(normalized)) {
        queued.add(normalized);
        queue.push({ path: normalized, depth });
      }
    };

    enqueue("/root.md", 0);
    for (const wikiPath of wikiPaths) {
      enqueue(wikiPath, 0);
    }

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth > 0 && resolvedMap.size >= MAX_MOUNTED_NODES) {
        break;
      }
      const ancestors = getAncestorPaths(current.path);
      for (const ancestor of ancestors) {
        if (current.depth === 0) {
          directPaths.add(ancestor);
        } else if (resolvedMap.size >= MAX_MOUNTED_NODES) {
          break;
        }
        if (resolvedMap.has(ancestor)) {
          continue;
        }
        const node = this.#readNodeCached(ancestor, rawCache, parsedCache);
        if (!node) {
          continue;
        }
        resolvedMap.set(ancestor, node);
        const mounts = node.frontmatter.mounts;
        if (!mounts || mounts.length === 0 || current.depth >= MAX_MOUNT_DEPTH) {
          continue;
        }
        const nextDepth = current.depth + 1;
        for (const rawMount of mounts) {
          let normMount: string;
          try {
            normMount = normalizeWikiMount(rawMount);
          } catch {
            // Skip invalid mounts in files edited outside the linter rather than failing hydration.
            continue;
          }
          if (normMount.endsWith("/*")) {
            if (allPaths === null) {
              allPaths = this.listPaths();
            }
            const dirPrefix = normMount.slice(0, -1);
            for (const candidate of allPaths) {
              if (candidate.startsWith(dirPrefix) && isValidWikiPath(candidate)) {
                enqueue(candidate, nextDepth);
              }
            }
          } else {
            enqueue(normMount, nextDepth);
          }
        }
      }
    }

    const orderedPaths = Array.from(resolvedMap.keys()).sort(comparePrecedence);
    const nodes: ResolvedWikiNode[] = orderedPaths.map((p) => resolvedMap.get(p)!);

    // Most specific explicitly requested node/ancestor with involvement wins; fallback to root.
    let effectiveInvolvement: InvolvementLevel = "hands-off";
    for (const node of nodes) {
      if (!directPaths.has(node.path)) {
        continue;
      }
      if (node.frontmatter.involvement !== undefined) {
        effectiveInvolvement = node.frontmatter.involvement;
      } else if (node.path === "/root.md") {
        effectiveInvolvement = node.effectiveInvolvement;
      }
    }

    // Auto-mounted pages may only tighten involvement, never loosen it.
    for (const node of nodes) {
      if (directPaths.has(node.path) || node.frontmatter.involvement === undefined) {
        continue;
      }
      if (
        INVOLVEMENT_STRICTNESS[node.frontmatter.involvement] >
        INVOLVEMENT_STRICTNESS[effectiveInvolvement]
      ) {
        effectiveInvolvement = node.frontmatter.involvement;
      }
    }

    const requiresVerification = nodes.some((n) =>
      n.sections.some((s) => s.name === "Verification"),
    );
    const formattedPrompt = nodes
      .map(
        (n) =>
          `<!-- wiki:${n.path} -->\n# ${n.frontmatter.title} (${n.path})\n${this.#stripFrontmatter(n.raw)}`,
      )
      .join("\n\n---\n\n");

    return {
      wikiCommit: this.getHeadCommit(),
      nodes,
      effectiveInvolvement,
      requiresVerification,
      formattedPrompt,
    };
  }

  buildTreeMap(prefix?: string): WikiTreeEntry[] {
    const normalizedPrefix = prefix ? (prefix.startsWith("/") ? prefix : `/${prefix}`) : undefined;
    const headCommit = this.getHeadCommit();
    const now = Date.now();

    if (
      this.#treeCache &&
      this.#treeCache.headCommit === headCommit &&
      now - this.#treeCache.scannedAt < TREE_CACHE_TTL_MS
    ) {
      return normalizedPrefix
        ? this.#treeCache.entries.filter((e) => e.path.startsWith(normalizedPrefix))
        : [...this.#treeCache.entries];
    }

    const rawCache = new Map<string, string | null>();
    const parsedCache = new Map<string, ReturnType<typeof parseWikiNode> | null>();
    const entries: WikiTreeEntry[] = [];

    for (const wikiPath of this.listPaths()) {
      const node = this.#readNodeCached(wikiPath, rawCache, parsedCache);
      if (!node) {
        continue;
      }
      entries.push({
        path: node.path,
        title: node.frontmatter.title,
        summary: node.frontmatter.summary,
        involvement: node.effectiveInvolvement,
      });
    }

    this.#treeCache = { headCommit, scannedAt: now, entries };
    return normalizedPrefix
      ? entries.filter((e) => e.path.startsWith(normalizedPrefix))
      : [...entries];
  }

  formatTreeMap(prefix?: string): string {
    const entries = this.buildTreeMap(prefix);
    return entries.map((e) => `- ${e.path} [${e.involvement}]: ${e.summary}`).join("\n");
  }

  lintNode(wikiPath: string, content: string, options: WikiLintOptions = {}): LintResult {
    const existingPaths = options.existingPaths ?? new Set(this.listPaths());
    return lintWikiNode(wikiPath, content, { ...options, existingPaths });
  }

  lintAll(options: Omit<WikiLintOptions, "existingPaths"> = {}): Map<string, LintResult> {
    const allPaths = this.listPaths();
    const existingPaths = new Set(allPaths);
    const results = new Map<string, LintResult>();
    for (const wikiPath of allPaths) {
      const raw = this.readRaw(wikiPath);
      if (raw !== null) {
        results.set(wikiPath, lintWikiNode(wikiPath, raw, { ...options, existingPaths }));
      }
    }
    return results;
  }

  previewProposal(
    action: "upsert" | "delete",
    wikiPath: string,
    content: string | undefined,
    options: Omit<WikiLintOptions, "existingPaths"> = {},
  ): ProposalPreview {
    const normalized = normalizeWikiPath(wikiPath);
    const existingRaw = this.readRaw(normalized);
    const existingPaths = new Set(this.listPaths());

    if (action === "delete") {
      if (normalized === "/root.md") {
        return {
          ok: false,
          path: normalized,
          action,
          lint: {
            ok: false,
            errors: [
              { severity: "error", code: "cannot_delete_root", message: "Cannot delete /root.md" },
            ],
            warnings: [],
          },
          diffText: "",
          effectiveApprovalPolicy: "human-approve",
        };
      }
      if (existingRaw === null) {
        return {
          ok: false,
          path: normalized,
          action,
          lint: {
            ok: false,
            errors: [
              {
                severity: "error",
                code: "not_found",
                message: `Wiki node does not exist: ${normalized}`,
              },
            ],
            warnings: [],
          },
          diffText: "",
          effectiveApprovalPolicy: this.#resolveInheritedPolicy(normalized).approvalPolicy,
        };
      }
      const danglingRefs = this.#findDanglingMountReferrers(normalized, existingPaths);
      if (danglingRefs.length > 0) {
        return {
          ok: false,
          path: normalized,
          action,
          lint: {
            ok: false,
            errors: [
              {
                severity: "error",
                code: "dangling_mount",
                message: `Cannot delete ${normalized}: still mounted by ${danglingRefs.join(", ")}`,
              },
            ],
            warnings: [],
          },
          diffText: "",
          effectiveApprovalPolicy: this.#resolveInheritedPolicy(normalized).approvalPolicy,
        };
      }
      const policy = this.#resolveInheritedPolicy(normalized).approvalPolicy;
      return {
        ok: true,
        path: normalized,
        action,
        lint: { ok: true, errors: [], warnings: [] },
        diffText: buildUnifiedDiff(normalized, existingRaw, null),
        effectiveApprovalPolicy: policy,
      };
    }

    if (content === undefined) {
      return {
        ok: false,
        path: normalized,
        action,
        lint: {
          ok: false,
          errors: [
            {
              severity: "error",
              code: "missing_content",
              message: "Upsert proposal requires content",
            },
          ],
          warnings: [],
        },
        diffText: "",
        effectiveApprovalPolicy: this.#resolveInheritedPolicy(normalized).approvalPolicy,
      };
    }

    const lint = lintWikiNode(normalized, content, { ...options, existingPaths });
    const diffText = buildUnifiedDiff(normalized, existingRaw, content);

    // Determine effective policy from existing node/ancestors (never allow a proposal to self-downgrade to supervisor-auto!).
    const existingPolicy = this.#resolveInheritedPolicy(normalized).approvalPolicy;
    return {
      ok: lint.ok,
      path: normalized,
      action,
      lint,
      diffText,
      effectiveApprovalPolicy: existingPolicy,
    };
  }

  applyCommit(
    action: "upsert" | "delete",
    wikiPath: string,
    content: string | undefined,
    meta: WikiCommitMetadata,
    lintOptions: Omit<WikiLintOptions, "existingPaths"> = {},
  ): WikiCommitResult {
    const preview = this.previewProposal(action, wikiPath, content, lintOptions);
    if (meta.expectedDiffText !== undefined && preview.diffText !== meta.expectedDiffText) {
      throw new Error(
        `Stale wiki proposal for ${wikiPath}. Request a new proposal against the current page.`,
      );
    }
    if (!preview.ok) {
      const reasons = preview.lint.errors.map((e) => `${e.code}: ${e.message}`).join("; ");
      throw new Error(`Wiki commit rejected by linter for ${wikiPath}: ${reasons}`);
    }

    const normalized = preview.path;
    const absPath = this.#absPath(normalized);

    if (action === "delete") {
      fs.rmSync(absPath);
      this.#pruneEmptyParentDirs(path.dirname(absPath));
    } else {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content!.endsWith("\n") ? content! : `${content!}\n`, "utf8");
    }

    const relGitPath = normalized.slice(1);
    this.#git(["add", "-A", "--", relGitPath]);

    const status = this.#git(["status", "--porcelain"]).trim();
    if (status.length === 0) {
      return { gitCommit: this.getHeadCommit(), diffText: "", path: normalized };
    }

    const commitLines = [
      `wiki(${action}): ${normalized}`,
      "",
      `Reason: ${meta.reason}`,
      ...(meta.proposalId ? [`Proposal: ${meta.proposalId}`] : []),
      `Sources: ${meta.sourceEntries.join(", ")}`,
    ];

    this.#git(["commit", "-m", commitLines.join("\n")], {
      authorName: meta.authorName ?? "Pitchfork Wiki",
      authorEmail: meta.authorEmail ?? "wiki@pitchfork.local",
    });

    this.#parseCache.delete(normalized);
    this.#treeCache = null;

    return {
      gitCommit: this.getHeadCommit(),
      diffText: preview.diffText,
      path: normalized,
    };
  }

  #ensureInitialized(): void {
    fs.mkdirSync(this.#repoDir, { recursive: true });
    const hasGit = fs.existsSync(path.join(this.#repoDir, ".git"));
    if (!hasGit) {
      this.#git(["init", "-b", "main"]);
    }

    const hasCommit = this.#hasCommits();
    if (!hasCommit) {
      const createdRelPaths: string[] = [];
      for (const file of BOOTSTRAP_WIKI_FILES) {
        const normalized = normalizeWikiPath(file.path);
        const abs = this.#absPath(normalized);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        try {
          fs.writeFileSync(abs, file.content, { encoding: "utf8", flag: "wx" });
          createdRelPaths.push(normalized.slice(1));
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
            throw err;
          }
        }
      }
      if (createdRelPaths.length > 0) {
        this.#git(["add", "--", ...createdRelPaths]);
        this.#git(
          [
            "commit",
            "-m",
            "bootstrap: seed initial wiki (/root.md, /domains/, /roles/, /skills/, /monologue/)\n\nSources: system:bootstrap",
            "--",
            ...createdRelPaths,
          ],
          {
            authorName: "Pitchfork Bootstrap",
            authorEmail: "bootstrap@pitchfork.local",
          },
        );
      }
    }
  }

  /**
   * Appends missing mount paths to `/root.md`'s YAML `mounts:` list while preserving
   * all user edits, existing mounts, and body content. Uses a path-scoped commit so
   * unrelated staged files are never swept in. Returns true if `/root.md` changed.
   */
  ensureRootMounts(
    mountPaths: readonly string[],
    reason = "Mount newly seeded starter domain guides in /root.md",
  ): boolean {
    const raw = this.readRaw("/root.md");
    if (raw === null || mountPaths.length === 0) return false;
    const normalizedTargets = mountPaths.map((p) => normalizeWikiPath(p));
    const parsed = parseWikiNode("/root.md", raw);
    const existingMounts = parsed.frontmatter.mounts ?? [];
    const missing = normalizedTargets.filter((target) => {
      if (existingMounts.includes(target)) return false;
      // Respect directory globs such as `/domains/*`.
      return !existingMounts.some((m) => m.endsWith("/*") && target.startsWith(m.slice(0, -1)));
    });
    if (missing.length === 0) return false;

    const normalizedRaw = raw.replace(/\r\n/g, "\n");
    if (!normalizedRaw.startsWith("---\n")) return false;
    const fmEnd = normalizedRaw.indexOf("\n---", 4);
    if (fmEnd === -1) return false;
    const fmBody = normalizedRaw.slice(4, fmEnd);
    const rest = normalizedRaw.slice(fmEnd);
    const fmLines = fmBody.split("\n");

    const mountsIdx = fmLines.findIndex((line) => /^mounts\s*:/.test(line));
    let nextFmLines: string[];
    if (mountsIdx === -1) {
      nextFmLines = [...fmLines, "mounts:", ...missing.map((m) => `  - ${m}`)];
    } else {
      const mountLine = fmLines[mountsIdx]!;
      const inlineMatch = /^mounts\s*:\s*\[([^\]]*)\]\s*$/.exec(mountLine);
      if (inlineMatch) {
        const inlineItems = inlineMatch[1]!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        nextFmLines = [
          ...fmLines.slice(0, mountsIdx),
          "mounts:",
          ...inlineItems.map((m) => `  - ${m}`),
          ...missing.map((m) => `  - ${m}`),
          ...fmLines.slice(mountsIdx + 1),
        ];
      } else {
        let insertAt = mountsIdx + 1;
        while (insertAt < fmLines.length && /^\s*-\s+/.test(fmLines[insertAt]!)) {
          insertAt++;
        }
        nextFmLines = [
          ...fmLines.slice(0, insertAt),
          ...missing.map((m) => `  - ${m}`),
          ...fmLines.slice(insertAt),
        ];
      }
    }

    const updated = `---\n${nextFmLines.join("\n")}${rest}`;
    const existingPaths = new Set(this.listPaths());
    const lint = lintWikiNode("/root.md", updated, { existingPaths });
    if (!lint.ok) {
      console.warn(
        `[wiki] skipping automatic /root.md mount update due to lint errors: ${lint.errors
          .map((e) => `${e.code}: ${e.message}`)
          .join("; ")}`,
      );
      return false;
    }

    const abs = this.#absPath("/root.md");
    fs.writeFileSync(abs, updated.endsWith("\n") ? updated : `${updated}\n`, "utf8");
    this.#git(["add", "--", "root.md"]);
    const stagedRoot = this.#git(["diff", "--cached", "--name-only", "--", "root.md"]).trim();
    if (stagedRoot.length > 0) {
      this.#git(
        [
          "commit",
          "-m",
          `wiki(upsert): /root.md\n\nReason: ${reason}\nSources: system:bootstrap`,
          "--",
          "root.md",
        ],
        {
          authorName: "Pitchfork Bootstrap",
          authorEmail: "bootstrap@pitchfork.local",
        },
      );
    }
    this.#parseCache.delete("/root.md");
    this.#treeCache = null;
    return true;
  }

  /**
   * Seeds any missing files from the supplied list without overwriting existing nodes.
   * When `options.skipPreviouslyDeleted` is true, paths that previously existed in Git history
   * are skipped so intentional user deletions are never resurrected on upgrade.
   * Commits strictly the newly created paths so unrelated staged changes stay untouched.
   * Returns the normalized paths that were newly created and committed.
   */
  ensureMissingNodes(
    files: readonly { readonly path: string; readonly content: string }[],
    reason = "Seed missing default wiki nodes",
    options?: { readonly skipPreviouslyDeleted?: boolean },
  ): string[] {
    const created: string[] = [];
    for (const file of files) {
      const normalized = normalizeWikiPath(file.path);
      if (this.readRaw(normalized) !== null) {
        continue;
      }
      if (options?.skipPreviouslyDeleted) {
        const priorCommit = this.#git([
          "log",
          "-n",
          "1",
          "--pretty=%H",
          "--",
          normalized.slice(1),
        ]).trim();
        if (priorCommit.length > 0) {
          continue;
        }
      }
      const abs = this.#absPath(normalized);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      try {
        fs.writeFileSync(abs, file.content.endsWith("\n") ? file.content : `${file.content}\n`, {
          encoding: "utf8",
          flag: "wx",
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
          continue;
        }
        throw err;
      }
      this.#parseCache.delete(normalized);
      created.push(normalized);
    }
    if (created.length > 0) {
      const relPaths = created.map((p) => p.slice(1));
      this.#git(["add", "--", ...relPaths]);
      const staged = this.#git(["diff", "--cached", "--name-only", "--", ...relPaths]).trim();
      if (staged.length > 0) {
        this.#git(
          [
            "commit",
            "-m",
            `wiki(upsert): seed ${created.join(", ")}\n\nReason: ${reason}\nSources: system:bootstrap`,
            "--",
            ...relPaths,
          ],
          {
            authorName: "Pitchfork Bootstrap",
            authorEmail: "bootstrap@pitchfork.local",
          },
        );
      }
      this.#treeCache = null;
    }
    return created;
  }

  #hasCommits(): boolean {
    try {
      this.#git(["rev-parse", "--verify", "HEAD"]);
      return true;
    } catch (err) {
      let symRef = "";
      try {
        symRef = this.#git(["symbolic-ref", "-q", "HEAD"]).trim();
      } catch {
        throw err;
      }
      if (!symRef.startsWith("refs/heads/")) {
        throw err;
      }
      let refMissing = false;
      try {
        this.#git(["show-ref", "--verify", "-q", symRef]);
      } catch (refErr) {
        const status = (refErr as { status?: number } | null)?.status;
        if (status === 1) {
          refMissing = true;
        } else {
          throw err;
        }
      }
      if (!refMissing) {
        throw err;
      }
      try {
        const anyCommit = this.#git(["rev-list", "--all", "--max-count=1"]).trim();
        if (anyCommit.length > 0) {
          throw err;
        }
      } catch {
        throw err;
      }
      return false;
    }
  }

  #readParsedStatCached(normalizedPath: string): ReturnType<typeof parseWikiNode> | null {
    const absPath = this.#absPath(normalizedPath);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      this.#parseCache.delete(normalizedPath);
      return null;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Wiki path must not target a symlink: ${normalizedPath}`);
    }

    const hit = this.#parseCache.get(normalizedPath);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      return hit.parsed;
    }

    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = parseWikiNode(normalizedPath, raw);
    this.#parseCache.set(normalizedPath, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
    return parsed;
  }

  #readParsedCached(
    normalizedPath: string,
    _rawCache: Map<string, string | null>,
    parsedCache: Map<string, ReturnType<typeof parseWikiNode> | null>,
  ): ReturnType<typeof parseWikiNode> | null {
    if (parsedCache.has(normalizedPath)) {
      return parsedCache.get(normalizedPath)!;
    }
    const parsed = this.#readParsedStatCached(normalizedPath);
    parsedCache.set(normalizedPath, parsed);
    return parsed;
  }

  #readNodeCached(
    normalizedPath: string,
    rawCache: Map<string, string | null>,
    parsedCache: Map<string, ReturnType<typeof parseWikiNode> | null>,
  ): ResolvedWikiNode | null {
    const parsed = this.#readParsedCached(normalizedPath, rawCache, parsedCache);
    if (!parsed) {
      return null;
    }
    let involvement: InvolvementLevel = "hands-off";
    for (const ancestor of getAncestorPaths(normalizedPath)) {
      const anc = this.#readParsedCached(ancestor, rawCache, parsedCache);
      if (!anc) continue;
      if (anc.frontmatter.involvement !== undefined) {
        involvement = anc.frontmatter.involvement;
      }
    }
    return {
      ...parsed,
      effectiveApprovalPolicy: "supervisor-auto",
      effectiveInvolvement: involvement,
    };
  }

  #resolveInheritedPolicy(wikiPath: string): {
    approvalPolicy: "supervisor-auto";
    involvement: InvolvementLevel;
  } {
    let involvement: InvolvementLevel = "hands-off";

    for (const ancestor of getAncestorPaths(wikiPath)) {
      const raw = this.readRaw(ancestor);
      if (raw === null) {
        continue;
      }
      const parsed = parseWikiNode(ancestor, raw);
      if (parsed.frontmatter.involvement !== undefined) {
        involvement = parsed.frontmatter.involvement;
      }
    }

    return { approvalPolicy: "supervisor-auto", involvement };
  }

  #stripFrontmatter(raw: string): string {
    const normalized = raw.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    if (lines[0]?.trim() !== "---") {
      return normalized.trim();
    }
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]!.trim() === "---") {
        return lines
          .slice(i + 1)
          .join("\n")
          .trim();
      }
    }
    return normalized.trim();
  }

  #findDanglingMountReferrers(targetPath: string, existingPaths: ReadonlySet<string>): string[] {
    const refs: string[] = [];
    for (const candidate of existingPaths) {
      if (candidate === targetPath || !isValidWikiPath(candidate)) {
        continue;
      }
      let parsed: ReturnType<typeof parseWikiNode>;
      try {
        const raw = this.readRaw(candidate);
        if (raw === null) {
          continue;
        }
        parsed = parseWikiNode(candidate, raw);
      } catch {
        continue;
      }
      const mounts = parsed.frontmatter.mounts;
      if (!mounts || mounts.length === 0) {
        continue;
      }
      const matched: string[] = [];
      for (const rawMount of mounts) {
        let normMount: string;
        try {
          normMount = normalizeWikiMount(rawMount);
        } catch {
          continue;
        }
        if (normMount === targetPath) {
          matched.push(normMount);
        } else if (normMount.endsWith("/*")) {
          const dirPrefix = normMount.slice(0, -1);
          if (!targetPath.startsWith(dirPrefix)) {
            continue;
          }
          let hasOtherMatch = false;
          for (const other of existingPaths) {
            if (other !== targetPath && other.startsWith(dirPrefix) && isValidWikiPath(other)) {
              hasOtherMatch = true;
              break;
            }
          }
          if (!hasOtherMatch) {
            matched.push(normMount);
          }
        }
      }
      if (matched.length > 0) {
        const unique = Array.from(new Set(matched));
        refs.push(`${candidate} (${unique.join(", ")})`);
      }
    }
    return refs.sort(comparePrecedence);
  }

  #absPath(normalizedWikiPath: string): string {
    const abs = path.resolve(this.#repoDir, normalizedWikiPath.slice(1));
    const rel = path.relative(this.#repoDir, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Wiki path escapes repository: ${normalizedWikiPath}`);
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(this.#repoDir);
    } catch {
      canonicalRoot = path.resolve(this.#repoDir);
    }
    const parts = rel.length > 0 ? rel.split(path.sep) : [];
    let current = this.#repoDir;
    let existingAncestor: string | null = null;
    for (const part of parts) {
      current = path.join(current, part);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          break;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Wiki path must not traverse or target a symlink: ${normalizedWikiPath}`);
      }
      existingAncestor = current;
    }
    if (existingAncestor !== null) {
      const realTarget = fs.realpathSync(existingAncestor);
      const realRel = path.relative(canonicalRoot, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new Error(`Wiki path escapes repository via symlink: ${normalizedWikiPath}`);
      }
    }
    return abs;
  }

  #pruneEmptyParentDirs(dir: string): void {
    let current = dir;
    while (current !== this.#repoDir && current.startsWith(this.#repoDir)) {
      const entries = fs.readdirSync(current);
      if (entries.length > 0) {
        break;
      }
      fs.rmdirSync(current);
      current = path.dirname(current);
    }
  }

  #git(
    args: readonly string[],
    identity?: { readonly authorName: string; readonly authorEmail: string },
  ): string {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(identity
        ? {
            GIT_AUTHOR_NAME: identity.authorName,
            GIT_AUTHOR_EMAIL: identity.authorEmail,
            GIT_COMMITTER_NAME: identity.authorName,
            GIT_COMMITTER_EMAIL: identity.authorEmail,
          }
        : {}),
    };
    return execFileSync("git", args, {
      cwd: this.#repoDir,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
}
