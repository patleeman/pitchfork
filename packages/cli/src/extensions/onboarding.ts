import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

type LearningSignalCategory = "correction" | "preference" | "style" | "workflow";

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bfk_[0-9a-f]{32,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, "[REDACTED_SECRET]");
  }
  return out;
}

const BOILERPLATE_BLOCK_PATTERNS: readonly RegExp[] = [
  /<system_instructions>[\s\S]*?<\/system_instructions>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<environment_context>[\s\S]*?<\/environment_context>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<user_instructions>[\s\S]*?<\/user_instructions>/gi,
  /<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi,
  /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi,
  /<TURN_META>[\s\S]*?<\/TURN_META>/gi,
  /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi,
  /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
  /<command-name>[\s\S]*?<\/command-name>/gi,
];

const CORRECTION_RE =
  /\b(?:don't|do not|never|stop\s+[a-z]+ing|instead of|rather than|avoid\s+[a-z]+|not like that|please don't|no,\s+(?:use|do|keep|make))\b/i;
const STYLE_RE =
  /\b(?:concise|simple english|plain english|verbose|no filler|writing style|tone|voice|bullet|too long|shorter|direct|no exclamation|formatting|easy to read)\b/i;
const PREFERENCE_RE =
  /\b(?:always|i prefer|prefer\s+[a-z]+|make sure|remember to|my rule|i like|i hate|default to|from now on|standing rule|keep it|i want you to|going forward|my goal is|i expect)\b/i;
const WORKFLOW_RE =
  /\b(?:before committing|run tests|typecheck|lint|worktree|branch|background|parallel|verify|verification|review|extension|wiki|backup|deploy|docker|sqlite|typescript|rust|python)\b/i;
const RULE_VERB_RE =
  /\b(?:always|never|prefer|must|make sure|remember|keep|put|use|avoid|require|verify|default)\b/i;
const NOISE_RE =
  /(?:```|^\s*at\s+\S+\s+\(|^\s*\{["a-z]|Traceback \(most recent call last\)|^\/[a-z]+\b|^\[(?:bb\s|automation:|system\b|cron:|hook:|eval:|benchmark:)|\b(?:GENRE:|BRIEF:|You are performing a |Return ONLY valid JSON|System prompt:))/i;

export function classifyLearningSignal(rawText: string): {
  readonly category: LearningSignalCategory;
  readonly score: number;
  readonly excerpt: string;
} | null {
  let stripped = rawText;
  for (const re of BOILERPLATE_BLOCK_PATTERNS) {
    stripped = stripped.replace(re, " ");
  }
  const cleaned = redactSecrets(stripped.replace(/\s+/g, " ").trim());
  if (cleaned.length < 18 || cleaned.length > 450) return null;
  if (NOISE_RE.test(cleaned)) return null;

  const isCorrection = CORRECTION_RE.test(cleaned);
  const isStyle = STYLE_RE.test(cleaned);
  const isPreference = PREFERENCE_RE.test(cleaned);
  const isWorkflow = WORKFLOW_RE.test(cleaned);
  const hasRuleVerb = RULE_VERB_RE.test(cleaned);

  let score = 0;
  if (isCorrection) score += 3;
  if (isStyle) score += 3;
  if (isPreference) score += 2;
  if (isWorkflow && hasRuleVerb) score += 2;
  if (score < 2) return null;
  if (!isCorrection && !isStyle && !isPreference && !(isWorkflow && hasRuleVerb)) return null;

  let category: LearningSignalCategory = "preference";
  if (isCorrection) category = "correction";
  else if (isStyle) category = "style";
  else if (isWorkflow && hasRuleVerb && !isPreference) category = "workflow";

  const excerpt = cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
  return { category, score, excerpt };
}

export type DiscoveredArtifactKind = "harness" | "instruction" | "skill" | "memory" | "repo";

export interface DiscoveredArtifact {
  readonly id: string;
  readonly kind: DiscoveredArtifactKind;
  readonly harness: string;
  readonly name: string;
  readonly summary: string;
  readonly filePath: string;
  readonly sizeBytes: number;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly importedWikiPath?: string;
}

export interface ActiveRepoSummary {
  readonly name: string;
  readonly repoDir: string;
  readonly checkouts: readonly string[];
  readonly remote?: string;
  readonly ownership: "owned" | "external";
  readonly stack: readonly string[];
  readonly docFiles: readonly string[];
  readonly lastActiveAt: string;
}

export interface MinedSessionSignal {
  readonly harness: string;
  readonly category: LearningSignalCategory;
  readonly timestamp: string;
  readonly excerpt: string;
}

export interface SessionMiningResult {
  readonly minedAt: string;
  readonly scannedFiles: number;
  readonly harnessesScanned: readonly string[];
  readonly signals: readonly MinedSessionSignal[];
}

export interface OnboardingScanSummary {
  readonly scannedAt: string;
  readonly hostname: string;
  readonly platform: string;
  readonly gitUserName?: string;
  readonly toolchains: readonly string[];
  readonly sshAliases: readonly string[];
  readonly harnesses: readonly {
    readonly id: string;
    readonly present: boolean;
    readonly sessionCount: number;
    readonly rootDir: string;
  }[];
  /** Deduplicated projects owned or actively authored by the user, ranked by recency. */
  readonly activeRepos: readonly ActiveRepoSummary[];
  /** Third-party / upstream clones (e.g. build dependencies like llama.cpp) separated out by default. */
  readonly externalClones: readonly ActiveRepoSummary[];
  readonly recentTopics: readonly string[];
  readonly artifactCount: number;
  readonly skillCount: number;
  readonly instructionCount: number;
  readonly repoCount: number;
}

export interface OnboardingScanOptions {
  /** Override home directory (useful for isolated tests). */
  readonly homeDir?: string;
  /** Additional directories to scan for skills (`SKILL.md` folders). */
  readonly extraSkillDirs?: readonly string[];
  /** Additional parent directories to scan for Git repositories (depth 1). */
  readonly extraRepoRoots?: readonly string[];
  /** Additional directories containing JSONL harness transcripts for session mining. */
  readonly extraSessionDirs?: readonly string[];
}

interface RawArtifactRow {
  readonly id: string;
  readonly kind: DiscoveredArtifactKind;
  readonly harness: string;
  readonly name: string;
  readonly summary: string;
  readonly file_path: string;
  readonly size_bytes: number;
  readonly metadata_json: string;
  readonly imported_wiki_path: string | null;
}

const SECRET_FILENAME_RE =
  /(?:^\.env(?:\.|$)|auth\.json|credentials|oauth|token|secret|private[_-]?key|\.pem$|\.key$|^id_(?:rsa|ed25519|ecdsa))/i;

function isSafeToRead(filePath: string): boolean {
  const base = path.basename(filePath);
  if (SECRET_FILENAME_RE.test(base)) return false;
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size <= 512 * 1024;
  } catch {
    return false;
  }
}

function stableId(kind: string, filePath: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${kind}:${filePath}`)
    .digest("hex")
    .slice(0, 10);
  return `${kind.slice(0, 3)}_${digest}`;
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "imported"
  );
}

function parseFrontmatterSummary(raw: string): { title?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return {};
  const block = match[1]!;
  let title: string | undefined;
  let description: string | undefined;
  for (const line of block.split(/\r?\n/)) {
    const m = /^([a-zA-Z0-9_-]+):\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim().replace(/^["']|["']$/g, "");
    if ((key === "name" || key === "title") && !title) title = val;
    if ((key === "description" || key === "summary") && !description) description = val;
  }
  return {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

function countFilesShallow(dir: string, maxDepth = 2, maxCount = 500): number {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  const walk = (cur: string, depth: number) => {
    if (count >= maxCount) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= maxCount) return;
      if (e.name.startsWith(".")) continue;
      if (e.isFile()) {
        count++;
      } else if (e.isDirectory() && depth < maxDepth) {
        walk(path.join(cur, e.name), depth + 1);
      }
    }
  };
  walk(dir, 0);
  return count;
}

function readRepoStackHints(repoDir: string): string[] {
  const hints: string[] = [];
  if (fs.existsSync(path.join(repoDir, "package.json"))) hints.push("node/ts");
  if (fs.existsSync(path.join(repoDir, "Cargo.toml"))) hints.push("rust");
  if (
    fs.existsSync(path.join(repoDir, "pyproject.toml")) ||
    fs.existsSync(path.join(repoDir, "requirements.txt"))
  ) {
    hints.push("python");
  }
  if (fs.existsSync(path.join(repoDir, "go.mod"))) hints.push("go");
  if (
    fs.existsSync(path.join(repoDir, "Dockerfile")) ||
    fs.existsSync(path.join(repoDir, "docker-compose.yml"))
  ) {
    hints.push("docker");
  }
  return hints;
}

/**
 * Deterministically converts an existing harness `SKILL.md` or instruction file into a clean,
 * linter-compliant Pitchfork Tree Wiki draft ready for `wiki_propose` review in `Ctrl+W`.
 */
export function buildWikiDraftFromSkill(input: {
  readonly name: string;
  readonly harness: string;
  readonly sourcePath: string;
  readonly rawContent: string;
}): { readonly wikiPath: string; readonly content: string } {
  const slug = sanitizeSlug(input.name);
  const wikiPath = `/skills/${slug}.md`;
  const cleanRaw = redactSecrets(input.rawContent);
  const fm = parseFrontmatterSummary(cleanRaw);
  const title = (fm.title || input.name)
    .replace(/[\r\n]/g, " ")
    .trim()
    .slice(0, 80);
  const summaryRaw = (
    fm.description ||
    `Migrated skill from ${input.harness} (${path.basename(path.dirname(input.sourcePath))}).`
  )
    .replace(/[\r\n]+/g, " ")
    .trim();
  const summary = summaryRaw.length > 118 ? `${summaryRaw.slice(0, 115)}...` : summaryRaw;

  // Strip source YAML frontmatter and extract concise, flat bullet points obeying Pitchfork's Wiki Linter.
  const body = cleanRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const rules: string[] = [];
  const seen = new Set<string>();
  let inCode = false;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !line || line.startsWith("#")) continue;
    // Strip leading list markers and collapse whitespace.
    const cleaned = line
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length < 8) continue;
    // Avoid dated diary lines or excessively long lines that trigger wiki linter warnings.
    if (/\b20\d{2}-\d{2}-\d{2}\b/.test(cleaned)) continue;
    const clipped = cleaned.length > 180 ? `${cleaned.slice(0, 177)}...` : cleaned;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(`- ${clipped}`);
    if (rules.length >= 16) break;
  }

  if (rules.length === 0) {
    rules.push(
      `- Follow the full runbook stored at \`${input.sourcePath}\` when this skill applies.`,
    );
  }

  const content = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `summary: ${JSON.stringify(summary)}`,
    "---",
    "",
    "## Context",
    `Migrated from ${input.harness} skill source (\`${input.sourcePath}\`).`,
    "",
    "## Rules",
    ...rules,
    "",
    "## Verification",
    "- Confirm migrated instructions stay current and remove stale rules after validating in real use.",
    "",
  ].join("\n");

  return { wikiPath, content };
}

/**
 * Pure read-only scanner for existing AI coding harnesses, skills, global instruction files,
 * memory files, and workspace Git repositories on the local machine.
 * Never reads credentials, `.env` files, or private keys.
 */
export function scanLocalHarnesses(options: OnboardingScanOptions = {}): {
  readonly summary: OnboardingScanSummary;
  readonly artifacts: readonly DiscoveredArtifact[];
} {
  const home = path.resolve(options.homeDir ?? os.homedir());
  const artifacts: DiscoveredArtifact[] = [];
  const seenPaths = new Set<string>();

  const addArtifact = (item: Omit<DiscoveredArtifact, "id">): void => {
    const abs = path.resolve(item.filePath);
    if (seenPaths.has(abs)) return;
    seenPaths.add(abs);
    artifacts.push({
      id: stableId(item.kind, abs),
      ...item,
      filePath: abs,
    });
  };

  // 1. Detect installed harnesses & approximate session counts
  const harnessSpecs = [
    {
      id: "claude-code",
      rootDir: path.join(home, ".claude"),
      sessionsDir: path.join(home, ".claude", "projects"),
    },
    {
      id: "codex",
      rootDir: path.join(home, ".codex"),
      sessionsDir: path.join(home, ".codex", "sessions"),
    },
    {
      id: "pi",
      rootDir: path.join(home, ".pi", "agent"),
      sessionsDir: path.join(home, ".pi", "agent", "sessions"),
    },
    {
      id: "opencode",
      rootDir: path.join(home, ".config", "opencode"),
      sessionsDir: path.join(home, ".local", "share", "opencode"),
    },
    {
      id: "antigravity",
      rootDir: path.join(home, ".gemini", "antigravity-cli"),
      sessionsDir: path.join(home, ".gemini", "antigravity-cli", "conversations"),
    },
  ] as const;

  const harnesses = harnessSpecs.map((spec) => {
    const present = fs.existsSync(spec.rootDir);
    const sessionCount = present ? countFilesShallow(spec.sessionsDir, 3, 500) : 0;
    return {
      id: spec.id,
      present,
      sessionCount,
      rootDir: spec.rootDir,
    };
  });

  // 2. Discover global instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, SYSTEM.md)
  const instructionCandidates: readonly {
    readonly harness: string;
    readonly filePath: string;
    readonly label: string;
  }[] = [
    {
      harness: "claude-code",
      filePath: path.join(home, ".claude", "CLAUDE.md"),
      label: "Claude global CLAUDE.md",
    },
    {
      harness: "codex",
      filePath: path.join(home, ".codex", "AGENTS.md"),
      label: "Codex global AGENTS.md",
    },
    {
      harness: "pi",
      filePath: path.join(home, ".pi", "agent", "AGENTS.md"),
      label: "Pi global AGENTS.md",
    },
    {
      harness: "pi",
      filePath: path.join(home, ".pi", "agent", "SYSTEM.md"),
      label: "Pi global SYSTEM.md",
    },
    {
      harness: "opencode",
      filePath: path.join(home, ".config", "opencode", "AGENTS.md"),
      label: "OpenCode AGENTS.md",
    },
    {
      harness: "antigravity",
      filePath: path.join(home, ".gemini", "GEMINI.md"),
      label: "Gemini global GEMINI.md",
    },
    {
      harness: "antigravity",
      filePath: path.join(home, ".gemini", "antigravity-cli", "AGENTS.md"),
      label: "Antigravity AGENTS.md",
    },
    {
      harness: "shared",
      filePath: path.join(home, ".agents", "AGENTS.md"),
      label: "Shared ~/.agents/AGENTS.md",
    },
  ];

  for (const cand of instructionCandidates) {
    if (!isSafeToRead(cand.filePath)) continue;
    const raw = redactSecrets(fs.readFileSync(cand.filePath, "utf8"));
    const st = fs.statSync(cand.filePath);
    const firstNonEmpty =
      raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("---")) ?? cand.label;
    addArtifact({
      kind: "instruction",
      harness: cand.harness,
      name: cand.label,
      summary: firstNonEmpty.slice(0, 120),
      filePath: cand.filePath,
      sizeBytes: st.size,
      metadata: { lineCount: raw.split(/\r?\n/).length },
    });
  }

  // 3. Discover Claude Code project memory files (`~/.claude/projects/*/memory/*.md`)
  const claudeProjectsDir = path.join(home, ".claude", "projects");
  if (fs.existsSync(claudeProjectsDir)) {
    try {
      for (const projEntry of fs
        .readdirSync(claudeProjectsDir, { withFileTypes: true })
        .slice(0, 100)) {
        if (!projEntry.isDirectory()) continue;
        const memDir = path.join(claudeProjectsDir, projEntry.name, "memory");
        if (!fs.existsSync(memDir)) continue;
        for (const f of fs.readdirSync(memDir, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.endsWith(".md")) continue;
          const fp = path.join(memDir, f.name);
          if (!isSafeToRead(fp)) continue;
          const raw = redactSecrets(fs.readFileSync(fp, "utf8"));
          const st = fs.statSync(fp);
          const fm = parseFrontmatterSummary(raw);
          addArtifact({
            kind: "memory",
            harness: "claude-code",
            name: `${projEntry.name.slice(-28)}/${f.name}`,
            summary: (fm.description || fm.title || "Claude Code project memory").slice(0, 120),
            filePath: fp,
            sizeBytes: st.size,
            metadata: { projectKey: projEntry.name },
          });
        }
      }
    } catch {
      // ignore unreadable directories
    }
  }

  function readRepoLastActiveMs(repoDir: string): number {
    const candidates = [
      path.join(repoDir, ".git", "logs", "HEAD"),
      path.join(repoDir, ".git", "index"),
      path.join(repoDir, ".git", "HEAD"),
      repoDir,
    ];
    let best = 0;
    for (const p of candidates) {
      try {
        const m = fs.statSync(p).mtimeMs;
        if (m > best) best = m;
      } catch {
        // ignore
      }
    }
    return best;
  }

  function readRecentCodexTopics(home: string, limit = 12): string[] {
    const idxPath = path.join(home, ".codex", "session_index.jsonl");
    if (!isSafeToRead(idxPath)) return [];
    try {
      const raw = fs.readFileSync(idxPath, "utf8");
      const lines = raw.trim().split(/\r?\n/);
      const topics: { readonly title: string; readonly updatedAt: string }[] = [];
      for (const line of lines.slice(-80)) {
        try {
          const obj = JSON.parse(line) as {
            thread_name?: unknown;
            title?: unknown;
            updated_at?: unknown;
          };
          const title =
            typeof obj.thread_name === "string"
              ? obj.thread_name.trim()
              : typeof obj.title === "string"
                ? obj.title.trim()
                : "";
          if (!title || title.length < 4) continue;
          topics.push({
            title: redactSecrets(title).slice(0, 90),
            updatedAt: typeof obj.updated_at === "string" ? obj.updated_at : "",
          });
        } catch {
          // skip malformed line
        }
      }
      topics.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const seen = new Set<string>();
      const out: string[] = [];
      for (const t of topics) {
        const key = t.title.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t.title);
        if (out.length >= limit) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  // 4. Discover installed skills (`SKILL.md`) across standard harness skill folders + extraSkillDirs
  const skillRoots: { readonly harness: string; readonly dir: string }[] = [
    { harness: "shared", dir: path.join(home, ".agents", "skills") },
    { harness: "bb", dir: path.join(home, ".bb", "skills") },
    { harness: "claude-code", dir: path.join(home, ".claude", "skills") },
    { harness: "codex", dir: path.join(home, ".codex", "skills") },
    { harness: "pi", dir: path.join(home, ".pi", "agent", "skills") },
    { harness: "opencode", dir: path.join(home, ".config", "opencode", "skills") },
    { harness: "antigravity", dir: path.join(home, ".gemini", "antigravity-cli", "skills") },
    ...(options.extraSkillDirs ?? []).map((d) => ({ harness: "custom", dir: path.resolve(d) })),
  ];

  for (const root of skillRoots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillMd = path.join(root.dir, entry.name, "SKILL.md");
      if (!isSafeToRead(skillMd)) continue;
      const raw = redactSecrets(fs.readFileSync(skillMd, "utf8"));
      const st = fs.statSync(skillMd);
      const fm = parseFrontmatterSummary(raw);
      addArtifact({
        kind: "skill",
        harness: root.harness,
        name: fm.title || entry.name,
        summary: (fm.description || `Skill from ${root.harness}`).slice(0, 120),
        filePath: skillMd,
        sizeBytes: st.size,
        metadata: { folder: entry.name, skillDir: path.join(root.dir, entry.name) },
      });
    }
  }

  function readGitGlobalIdentity(home: string): {
    readonly userName?: string;
    readonly userEmail?: string;
    readonly ghUser?: string;
  } {
    let userName: string | undefined;
    let userEmail: string | undefined;
    let ghUser: string | undefined;
    try {
      const out = execFileSync("git", ["config", "--global", "--get", "user.name"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim();
      if (out) userName = out;
    } catch {
      // ignore
    }
    try {
      const out = execFileSync("git", ["config", "--global", "--get", "user.email"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim();
      if (out) userEmail = out;
    } catch {
      // ignore
    }
    try {
      const ghHosts = path.join(home, ".config", "gh", "hosts.yml");
      if (fs.existsSync(ghHosts)) {
        const raw = fs.readFileSync(ghHosts, "utf8");
        const m = /^\s+user:\s+([^\s#]+)/m.exec(raw);
        if (m?.[1]) ghUser = m[1].trim().replace(/^["']|["']$/g, "");
      }
    } catch {
      // ignore
    }
    return {
      ...(userName !== undefined ? { userName } : {}),
      ...(userEmail !== undefined ? { userEmail } : {}),
      ...(ghUser !== undefined ? { ghUser } : {}),
    };
  }

  function normalizeGitRemote(rawUrl: string): {
    readonly canonicalKey: string;
    readonly owner: string;
    readonly repoName: string;
  } | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    // Handle ssh (`git@github.com:owner/repo.git`) and https (`https://github.com/owner/repo.git`)
    const sshMatch = /^[^@]+@([^:]+):([^/]+)\/(.+?)(?:\.git)?$/.exec(trimmed);
    if (sshMatch) {
      const host = sshMatch[1]!.toLowerCase();
      const owner = sshMatch[2]!.toLowerCase();
      const repoName = sshMatch[3]!.replace(/\/+$/, "");
      return { canonicalKey: `${host}/${owner}/${repoName.toLowerCase()}`, owner, repoName };
    }
    try {
      const u = new URL(trimmed);
      const parts = u.pathname
        .replace(/^\/+|\/+$/g, "")
        .replace(/\.git$/, "")
        .split("/");
      if (parts.length >= 2) {
        const host = u.hostname.toLowerCase();
        const owner = parts[parts.length - 2]!.toLowerCase();
        const repoName = parts[parts.length - 1]!;
        return { canonicalKey: `${host}/${owner}/${repoName.toLowerCase()}`, owner, repoName };
      }
    } catch {
      // ignore non-URL remotes
    }
    return null;
  }

  function inspectRepoGitMetadata(
    repoDir: string,
    identity: { readonly userName?: string; readonly userEmail?: string; readonly ghUser?: string },
  ): {
    readonly remoteUrl?: string;
    readonly canonicalKey?: string;
    readonly canonicalName?: string;
    readonly ownership: "owned" | "external";
  } {
    let remoteUrl: string | undefined;
    try {
      const out = execFileSync("git", ["-C", repoDir, "remote", "get-url", "origin"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim();
      if (out) remoteUrl = out;
    } catch {
      // local-only repo without origin
    }

    const parsedRemote = remoteUrl ? normalizeGitRemote(remoteUrl) : null;

    // Check if user matches remote owner (e.g. github.com/<ghUser>/...)
    const idTokens = new Set(
      [
        identity.userName?.toLowerCase(),
        identity.userEmail?.toLowerCase(),
        identity.userEmail?.split("@")[0]?.toLowerCase(),
        identity.ghUser?.toLowerCase(),
      ].filter((v): v is string => Boolean(v && v.length >= 2)),
    );

    if (parsedRemote && idTokens.has(parsedRemote.owner)) {
      return {
        ...(remoteUrl !== undefined ? { remoteUrl } : {}),
        canonicalKey: parsedRemote.canonicalKey,
        canonicalName: parsedRemote.repoName,
        ownership: "owned",
      };
    }

    // Check recent commit authors to distinguish user-authored repos from upstream third-party clones.
    let hasCommits = false;
    let authoredByUser = false;
    if (idTokens.size > 0) {
      try {
        const log = execFileSync("git", ["-C", repoDir, "log", "-n", "10", "--format=%an|%ae"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 1500,
        }).trim();
        if (log.length > 0) {
          hasCommits = true;
          for (const line of log.split(/\r?\n/)) {
            const [an = "", ae = ""] = line.split("|");
            if (
              idTokens.has(an.trim().toLowerCase()) ||
              idTokens.has(ae.trim().toLowerCase()) ||
              idTokens.has(ae.trim().split("@")[0]?.toLowerCase() ?? "")
            ) {
              authoredByUser = true;
              break;
            }
          }
        }
      } catch {
        // empty or bare repo
      }
    }

    // Local repo with no external remote (or user-authored commits) is owned;
    // a repo with a third-party remote and zero recent commits by the user is an external clone.
    const ownership: "owned" | "external" =
      authoredByUser || !parsedRemote || !hasCommits ? "owned" : "external";

    return {
      ...(remoteUrl !== undefined ? { remoteUrl } : {}),
      ...(parsedRemote
        ? { canonicalKey: parsedRemote.canonicalKey, canonicalName: parsedRemote.repoName }
        : {}),
      ownership,
    };
  }

  // 5. Discover Git repositories, classify owned projects vs upstream clones, and deduplicate checkouts
  const defaultRepoRoots = [
    path.join(home, "src"),
    path.join(home, "code"),
    path.join(home, "projects"),
    path.join(home, "dev"),
  ];
  const repoRoots = Array.from(
    new Set([...defaultRepoRoots, ...(options.extraRepoRoots ?? []).map((r) => path.resolve(r))]),
  );

  const identity = options.homeDir ? {} : readGitGlobalIdentity(home);
  const groupedProjects = new Map<
    string,
    {
      name: string;
      primaryDir: string;
      primaryDoc: string;
      checkouts: string[];
      remote?: string;
      ownership: "owned" | "external";
      stack: Set<string>;
      docFiles: Set<string>;
      mtimeMs: number;
      sizeBytes: number;
    }
  >();

  for (const root of repoRoots) {
    if (!fs.existsSync(root)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const repoDir = path.join(root, entry.name);
      if (!fs.existsSync(path.join(repoDir, ".git"))) continue;

      const docFiles = ["AGENTS.md", "CLAUDE.md", "README.md"].filter((f) =>
        fs.existsSync(path.join(repoDir, f)),
      );
      const stack = readRepoStackHints(repoDir);
      const primaryDoc = docFiles[0] ? path.join(repoDir, docFiles[0]) : repoDir;
      const mtimeMs = readRepoLastActiveMs(repoDir);
      const st = fs.statSync(repoDir);
      const gitMeta = inspectRepoGitMetadata(repoDir, identity);

      const groupKey = gitMeta.canonicalKey ?? `local:${repoDir}`;
      const preferredName = gitMeta.canonicalName ?? entry.name;
      const existing = groupedProjects.get(groupKey);
      if (!existing) {
        groupedProjects.set(groupKey, {
          name: preferredName,
          primaryDir: repoDir,
          primaryDoc,
          checkouts: [repoDir],
          ...(gitMeta.remoteUrl !== undefined ? { remote: gitMeta.remoteUrl } : {}),
          ownership: gitMeta.ownership,
          stack: new Set(stack),
          docFiles: new Set(docFiles),
          mtimeMs,
          sizeBytes: st.size,
        });
      } else {
        existing.checkouts.push(repoDir);
        for (const s of stack) existing.stack.add(s);
        for (const d of docFiles) existing.docFiles.add(d);
        if (gitMeta.ownership === "owned") existing.ownership = "owned";
        if (mtimeMs > existing.mtimeMs) existing.mtimeMs = mtimeMs;
        // Prefer the checkout directory whose folder name exactly matches the canonical repo name.
        if (entry.name.toLowerCase() === preferredName.toLowerCase()) {
          existing.primaryDir = repoDir;
          existing.primaryDoc = primaryDoc;
        }
      }
    }
  }

  const allGrouped = Array.from(groupedProjects.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const ownedList: ActiveRepoSummary[] = [];
  const externalList: ActiveRepoSummary[] = [];

  for (const g of allGrouped) {
    const lastActiveAt = new Date(g.mtimeMs || Date.now()).toISOString();
    const stackArr = Array.from(g.stack);
    const docArr = Array.from(g.docFiles);
    const repoSummary: ActiveRepoSummary = {
      name: g.name,
      repoDir: g.primaryDir,
      checkouts: g.checkouts,
      ...(g.remote !== undefined ? { remote: g.remote } : {}),
      ownership: g.ownership,
      stack: stackArr,
      docFiles: docArr,
      lastActiveAt,
    };
    if (g.ownership === "owned") {
      ownedList.push(repoSummary);
      const checkoutNote = g.checkouts.length > 1 ? ` · ${g.checkouts.length} checkouts` : "";
      addArtifact({
        kind: "repo",
        harness: "workspace",
        name: g.name,
        summary: `${stackArr.join(", ") || "git repo"}${docArr.length > 0 ? ` · ${docArr.join(", ")}` : ""}${checkoutNote} · active ${lastActiveAt.slice(0, 10)}`,
        filePath: g.primaryDoc,
        sizeBytes: g.sizeBytes,
        metadata: {
          repoDir: g.primaryDir,
          checkouts: g.checkouts,
          ...(g.remote !== undefined ? { remote: g.remote } : {}),
          ownership: g.ownership,
          stack: stackArr,
          docFiles: docArr,
          lastActiveAt,
        },
      });
    } else {
      externalList.push(repoSummary);
    }
  }

  const activeRepos = ownedList.slice(0, 10);
  const recentTopics = readRecentCodexTopics(home, 12);
  const toolchains = options.homeDir ? [] : detectLocalToolchains();
  const sshAliases = readSshHostAliases(home);

  const summary: OnboardingScanSummary = {
    scannedAt: new Date().toISOString(),
    hostname: os.hostname(),
    platform: `${os.platform()}/${os.arch()}`,
    ...(identity.userName !== undefined ? { gitUserName: identity.userName } : {}),
    toolchains,
    sshAliases,
    harnesses,
    activeRepos,
    externalClones: externalList,
    recentTopics,
    artifactCount: artifacts.length,
    skillCount: artifacts.filter((a) => a.kind === "skill").length,
    instructionCount: artifacts.filter((a) => a.kind === "instruction" || a.kind === "memory")
      .length,
    repoCount: ownedList.length,
  };

  return { summary, artifacts };
}

function detectLocalToolchains(): string[] {
  const candidates = [
    "node",
    "pnpm",
    "bun",
    "python3",
    "uv",
    "cargo",
    "go",
    "docker",
    "tailscale",
    "gh",
  ];
  const found: string[] = [];
  for (const bin of candidates) {
    try {
      execFileSync("which", [bin], { stdio: ["ignore", "pipe", "ignore"], timeout: 500 });
      found.push(bin);
    } catch {
      // not installed
    }
  }
  return found;
}

function readSshHostAliases(home: string): string[] {
  const sshConfig = path.join(home, ".ssh", "config");
  if (!fs.existsSync(sshConfig)) return [];
  try {
    const raw = fs.readFileSync(sshConfig, "utf8");
    const aliases = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*Host\s+(.+)$/i.exec(line);
      if (!m) continue;
      for (const tok of m[1]!.trim().split(/\s+/)) {
        if (!tok || tok.includes("*") || tok.includes("?") || tok.startsWith("!")) continue;
        aliases.add(tok);
      }
    }
    return Array.from(aliases).sort().slice(0, 20);
  } catch {
    return [];
  }
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    const t = rec["type"];
    if ((t === "text" || t === "input_text") && typeof rec["text"] === "string") {
      parts.push(rec["text"]);
    }
  }
  return parts.join(" ");
}

function extractHumanTurnsFromJsonl(
  filePath: string,
  harness: string,
  maxBytes = 256 * 1024,
): { readonly ts: string; readonly text: string }[] {
  let raw: string;
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const st = fs.fstatSync(fd);
      const readLen = Math.min(st.size, maxBytes);
      const buf = Buffer.allocUnsafe(readLen);
      // Read the tail of oversized transcripts so we capture the most recent human feedback.
      const offset = Math.max(0, st.size - readLen);
      fs.readSync(fd, buf, 0, readLen, offset);
      raw = buf.toString("utf8");
      if (offset > 0) {
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }

  const out: { readonly ts: string; readonly text: string }[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const ts =
      typeof obj["timestamp"] === "string"
        ? obj["timestamp"]
        : typeof obj["ts"] === "string"
          ? obj["ts"]
          : "";

    let text = "";
    if (harness === "codex" && obj["type"] === "response_item") {
      const payload = obj["payload"] as Record<string, unknown> | undefined;
      if (payload?.["role"] === "user") {
        text = extractTextBlocks(payload["content"]);
      }
    } else if (harness === "claude-code" && obj["type"] === "user" && obj["isSidechain"] !== true) {
      const msg = obj["message"] as Record<string, unknown> | undefined;
      if (msg?.["role"] === "user") {
        text = extractTextBlocks(msg["content"]);
      }
    } else if (obj["type"] === "message") {
      const msg = obj["message"] as Record<string, unknown> | undefined;
      if (msg?.["role"] === "user" || msg?.["role"] === "human") {
        text = extractTextBlocks(msg["content"] ?? msg["text"]);
      }
    } else if (obj["role"] === "user" || obj["role"] === "human") {
      text = extractTextBlocks(obj["content"] ?? obj["text"]);
    }

    if (text.trim().length > 0) {
      out.push({ ts, text });
    }
  }
  return out;
}

function collectRecentJsonlFiles(
  rootDir: string,
  maxDepth: number,
  maxCollect: number,
): { readonly filePath: string; readonly mtimeMs: number }[] {
  if (!fs.existsSync(rootDir)) return [];
  const collected: { readonly filePath: string; readonly mtimeMs: number }[] = [];
  const walk = (cur: string, depth: number) => {
    if (collected.length >= maxCollect) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (collected.length >= maxCollect) return;
      if (e.name.startsWith(".")) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      } else if (e.isFile() && e.name.endsWith(".jsonl") && !SECRET_FILENAME_RE.test(e.name)) {
        try {
          const st = fs.statSync(full);
          collected.push({ filePath: full, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(rootDir, 0);
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return collected;
}

/**
 * Secret-safe, bounded read-only miner that inspects the most recent local harness session
 * transcripts (Codex, Claude Code, Pi) to extract recurring human preferences, corrections,
 * communication style rules, and engineering habits.
 */
export function mineLocalSessionSignals(options?: {
  readonly homeDir?: string;
  readonly extraSessionDirs?: readonly string[];
  readonly maxFiles?: number;
  readonly limit?: number;
  readonly harnesses?: readonly string[];
}): SessionMiningResult {
  const home = path.resolve(options?.homeDir ?? os.homedir());
  const maxFiles = Math.max(1, Math.min(120, Math.floor(options?.maxFiles ?? 36)));
  const limit = Math.max(1, Math.min(80, Math.floor(options?.limit ?? 30)));
  const harnessFilter =
    options?.harnesses && options.harnesses.length > 0
      ? new Set(options.harnesses.map((h) => h.toLowerCase()))
      : null;

  const sources: { readonly harness: string; readonly dir: string }[] = [
    { harness: "codex", dir: path.join(home, ".codex", "sessions") },
    { harness: "claude-code", dir: path.join(home, ".claude", "projects") },
    { harness: "pi", dir: path.join(home, ".pi", "agent", "sessions") },
    ...(options?.extraSessionDirs ?? []).map((d) => ({ harness: "custom", dir: path.resolve(d) })),
  ].filter((s) => !harnessFilter || harnessFilter.has(s.harness));

  const perSourceQuota = Math.max(4, Math.ceil(maxFiles / Math.max(1, sources.length)));
  const selectedFiles: {
    readonly harness: string;
    readonly filePath: string;
    readonly mtimeMs: number;
  }[] = [];
  const harnessesScanned = new Set<string>();

  for (const src of sources) {
    const files = collectRecentJsonlFiles(src.dir, 4, 800).slice(0, perSourceQuota);
    if (files.length > 0) harnessesScanned.add(src.harness);
    for (const f of files) {
      selectedFiles.push({ harness: src.harness, filePath: f.filePath, mtimeMs: f.mtimeMs });
    }
  }
  selectedFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const toScan = selectedFiles.slice(0, maxFiles);

  const candidates: (MinedSessionSignal & { readonly score: number })[] = [];
  const seenExcerpts = new Set<string>();

  for (const file of toScan) {
    const turns = extractHumanTurnsFromJsonl(file.filePath, file.harness);
    let keptFromFile = 0;
    for (const turn of turns) {
      if (keptFromFile >= 3) break;
      const classified = classifyLearningSignal(turn.text);
      if (!classified) continue;
      const dedupeKey = classified.excerpt
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .slice(0, 96);
      if (seenExcerpts.has(dedupeKey)) continue;
      seenExcerpts.add(dedupeKey);
      keptFromFile++;
      candidates.push({
        harness: file.harness,
        category: classified.category,
        timestamp: turn.ts || new Date(file.mtimeMs).toISOString(),
        excerpt: classified.excerpt,
        score: classified.score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.timestamp.localeCompare(a.timestamp));
  const signals: MinedSessionSignal[] = candidates
    .slice(0, limit)
    .map(({ score: _s, ...rest }) => rest);

  return {
    minedAt: new Date().toISOString(),
    scannedFiles: toScan.length,
    harnessesScanned: Array.from(harnessesScanned).sort(),
    signals,
  };
}

/**
 * Built-in `onboarding` extension:
 * Discovers existing AI harnesses (Claude Code, Codex, Pi, OpenCode, Antigravity), global
 * instruction files, skills, memories, and active Git repos so users can migrate into Pitchfork's
 * Tree Wiki cleanly without re-explaining everything from scratch.
 */
export function createOnboardingExtension(
  defaultOptions: OnboardingScanOptions = {},
): PitchforkExtension {
  return {
    id: "onboarding",
    name: "Onboarding & Migration",
    version: "0.1.0",
    description:
      "Discover existing harnesses, skills, memories, and repos to bootstrap your Tree Wiki.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("onboarding");
      db.exec(`
        CREATE TABLE IF NOT EXISTS onboarding_meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS onboarding_artifacts (
          id                 TEXT PRIMARY KEY,
          kind               TEXT NOT NULL,
          harness            TEXT NOT NULL,
          name               TEXT NOT NULL,
          summary            TEXT NOT NULL,
          file_path          TEXT NOT NULL,
          size_bytes         INTEGER NOT NULL DEFAULT 0,
          metadata_json      TEXT NOT NULL DEFAULT '{}',
          imported_wiki_path TEXT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_onboarding_artifacts_kind
          ON onboarding_artifacts(kind, harness, name);
      `);

      const loadSummary = (): OnboardingScanSummary | null => {
        const row = db.prepare("SELECT value FROM onboarding_meta WHERE key = 'last_scan'").get() as
          | { value?: string }
          | undefined;
        if (!row?.value) return null;
        try {
          return JSON.parse(row.value) as OnboardingScanSummary;
        } catch {
          return null;
        }
      };

      const listArtifacts = (kindFilter?: string): DiscoveredArtifact[] => {
        const rows = (kindFilter
          ? db
              .prepare(
                "SELECT * FROM onboarding_artifacts WHERE kind = ? ORDER BY harness ASC, name ASC",
              )
              .all(kindFilter)
          : db
              .prepare(
                "SELECT * FROM onboarding_artifacts ORDER BY kind ASC, harness ASC, name ASC",
              )
              .all()) as unknown as RawArtifactRow[];
        return rows.map((r) => {
          let metadata: Record<string, unknown> = {};
          try {
            metadata = JSON.parse(r.metadata_json) as Record<string, unknown>;
          } catch {
            metadata = {};
          }
          return {
            id: r.id,
            kind: r.kind,
            harness: r.harness,
            name: r.name,
            summary: r.summary,
            filePath: r.file_path,
            sizeBytes: r.size_bytes,
            metadata,
            ...(r.imported_wiki_path !== null ? { importedWikiPath: r.imported_wiki_path } : {}),
          };
        });
      };

      const findArtifact = (idOrName: string): DiscoveredArtifact | null => {
        const row = db
          .prepare(
            "SELECT * FROM onboarding_artifacts WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1",
          )
          .get(idOrName, idOrName) as unknown as RawArtifactRow | undefined;
        if (!row) return null;
        let metadata: Record<string, unknown> = {};
        try {
          metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
        } catch {
          metadata = {};
        }
        return {
          id: row.id,
          kind: row.kind,
          harness: row.harness,
          name: row.name,
          summary: row.summary,
          filePath: row.file_path,
          sizeBytes: row.size_bytes,
          metadata,
          ...(row.imported_wiki_path !== null ? { importedWikiPath: row.imported_wiki_path } : {}),
        };
      };

      const runScan = (
        opts?: OnboardingScanOptions,
      ): {
        readonly summary: OnboardingScanSummary;
        readonly artifacts: readonly DiscoveredArtifact[];
      } => {
        const merged: OnboardingScanOptions = {
          ...defaultOptions,
          ...opts,
        };
        const prevImported = new Map<string, string>();
        for (const a of listArtifacts()) {
          if (a.importedWikiPath) prevImported.set(a.id, a.importedWikiPath);
        }

        const { summary, artifacts } = scanLocalHarnesses(merged);
        db.exec("BEGIN;");
        try {
          db.exec("DELETE FROM onboarding_artifacts;");
          const ins = db.prepare(`
            INSERT INTO onboarding_artifacts (
              id, kind, harness, name, summary, file_path, size_bytes, metadata_json, imported_wiki_path
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          for (const a of artifacts) {
            ins.run(
              a.id,
              a.kind,
              a.harness,
              a.name,
              a.summary,
              a.filePath,
              a.sizeBytes,
              JSON.stringify(a.metadata),
              prevImported.get(a.id) ?? null,
            );
          }
          db.prepare(
            "INSERT INTO onboarding_meta (key, value) VALUES ('last_scan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          ).run(JSON.stringify(summary));
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }

        api.emitUpdate("onboarding");
        return { summary, artifacts: listArtifacts() };
      };

      const readArtifactContent = (
        idOrName: string,
        maxChars = 16_000,
      ): {
        readonly artifact: DiscoveredArtifact;
        readonly content: string;
        readonly truncated: boolean;
      } => {
        const art = findArtifact(idOrName);
        if (!art) throw new Error(`Discovered artifact not found: ${idOrName}`);
        if (!isSafeToRead(art.filePath)) {
          throw new Error(
            `Artifact path is not a readable regular markdown/text file: ${art.filePath}`,
          );
        }
        const raw = redactSecrets(fs.readFileSync(art.filePath, "utf8"));
        const limit = Math.max(256, Math.min(64_000, maxChars));
        return {
          artifact: art,
          content: raw.slice(0, limit),
          truncated: raw.length > limit,
        };
      };

      const importSkillProposal = (
        idOrName: string,
      ): {
        readonly artifact: DiscoveredArtifact;
        readonly wikiPath: string;
        readonly status: string;
        readonly proposalId?: string;
        readonly gitCommit?: string;
      } => {
        const { artifact, content } = readArtifactContent(idOrName, 64_000);
        const draft = buildWikiDraftFromSkill({
          name: artifact.name,
          harness: artifact.harness,
          sourcePath: artifact.filePath,
          rawContent: content,
        });

        const outcome = api.runtime.proposeWikiChange(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          {
            path: draft.wikiPath,
            action: "upsert",
            content: draft.content,
            reason: `Migrate ${artifact.harness} ${artifact.kind} '${artifact.name}' into Tree Wiki`,
            sourceEntries: ["system:bootstrap"],
          },
        );
        if (outcome.status === "lint_failed") {
          const errs = outcome.preview.lint.errors.map((e) => `${e.code}: ${e.message}`).join("; ");
          throw new Error(`Migrated draft failed wiki lint: ${errs}`);
        }

        db.prepare("UPDATE onboarding_artifacts SET imported_wiki_path = ? WHERE id = ?").run(
          draft.wikiPath,
          artifact.id,
        );
        api.emitUpdate("onboarding");

        return {
          artifact,
          wikiPath: draft.wikiPath,
          status: outcome.status,
          ...(outcome.proposal ? { proposalId: outcome.proposal.id } : {}),
          ...(outcome.gitCommit ? { gitCommit: outcome.gitCommit } : {}),
        };
      };

      const loadMiningResult = (): SessionMiningResult | null => {
        const row = db.prepare("SELECT value FROM onboarding_meta WHERE key = 'last_mine'").get() as
          | { value?: string }
          | undefined;
        if (!row?.value) return null;
        try {
          return JSON.parse(row.value) as SessionMiningResult;
        } catch {
          return null;
        }
      };

      const runMine = (opts?: {
        readonly maxFiles?: number;
        readonly limit?: number;
        readonly harnesses?: readonly string[];
      }): SessionMiningResult => {
        const res = mineLocalSessionSignals({
          ...(defaultOptions.homeDir !== undefined ? { homeDir: defaultOptions.homeDir } : {}),
          ...(defaultOptions.extraSessionDirs !== undefined
            ? { extraSessionDirs: defaultOptions.extraSessionDirs }
            : {}),
          ...(opts?.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts?.harnesses !== undefined ? { harnesses: opts.harnesses } : {}),
        });
        db.prepare(
          "INSERT INTO onboarding_meta (key, value) VALUES ('last_mine', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        ).run(JSON.stringify(res));
        api.emitUpdate("onboarding");
        return res;
      };

      const launchLearningThread = async (opts?: {
        readonly projects?: readonly string[];
        readonly includeSkills?: boolean;
        readonly includeSessions?: boolean;
        readonly notes?: string;
      }) => {
        const scan = loadSummary()
          ? { summary: loadSummary()!, artifacts: listArtifacts() }
          : runScan();
        const mined =
          opts?.includeSessions === false
            ? null
            : (loadMiningResult() ?? runMine({ maxFiles: 36, limit: 25 }));
        const topInstructions = scan.artifacts.filter(
          (a) => a.kind === "instruction" || a.kind === "memory",
        );
        const topSkills =
          opts?.includeSkills === false
            ? []
            : scan.artifacts.filter((a) => a.kind === "skill").slice(0, 20);
        const allRepos = scan.artifacts.filter((a) => a.kind === "repo");
        const selectedRepos =
          opts?.projects && opts.projects.length > 0
            ? allRepos.filter((r) =>
                opts.projects!.some((p) => r.name.toLowerCase() === p.trim().toLowerCase()),
              )
            : scan.summary.activeRepos
                .map((ar) => allRepos.find((r) => r.name === ar.name))
                .filter((r): r is DiscoveredArtifact => r !== undefined);

        const prompt = [
          "You are performing a read-only Pitchfork onboarding & harness migration analysis.",
          "Your job is to inspect the user's global instruction files, memories, mined session preferences, environment, skills, and selected active repos so the main supervisor can propose a complete, lean Tree Wiki under the inherited approval policy.",
          "",
          `Machine: ${scan.summary.hostname} (${scan.summary.platform})${scan.summary.gitUserName ? ` · git user: ${scan.summary.gitUserName}` : ""}`,
          ...(scan.summary.toolchains.length > 0
            ? [`Local toolchains: ${scan.summary.toolchains.join(", ")}`]
            : []),
          ...(scan.summary.sshAliases.length > 0
            ? [`SSH host aliases: ${scan.summary.sshAliases.join(", ")}`]
            : []),
          `Harnesses found: ${
            scan.summary.harnesses
              .filter((h) => h.present)
              .map((h) => `${h.id} (${h.sessionCount} files)`)
              .join(", ") || "none"
          }`,
          ...(scan.summary.recentTopics.length > 0
            ? ["", "Recent session topics:", ...scan.summary.recentTopics.map((t) => `- ${t}`)]
            : []),
          "",
          "Discovered instructions & memories (read with `onboard_read_artifact` to extract communication style, engineering standards, worldview, and host habits):",
          ...(topInstructions.length > 0
            ? topInstructions.map((a) => `- [${a.id}] (${a.harness}) ${a.name}: ${a.filePath}`)
            : ["- (none)"]),
          ...(mined && mined.signals.length > 0
            ? [
                "",
                `Mined recurring user preferences & corrections from ${mined.scannedFiles} recent session(s) (${mined.harnessesScanned.join(", ")}):`,
                ...mined.signals.map((s) => `- [${s.category} · ${s.harness}] ${s.excerpt}`),
              ]
            : []),
          "",
          "Discovered skills (read with `onboard_read_artifact`):",
          ...(topSkills.length > 0
            ? topSkills.map((a) => `- [${a.id}] (${a.harness}) ${a.name} — ${a.summary}`)
            : ["- (none)"]),
          "",
          "Selected active Git repositories (read their AGENTS.md, CLAUDE.md, README.md, and build/test commands):",
          ...(selectedRepos.length > 0
            ? selectedRepos.map(
                (a) =>
                  `- [${a.id}] ${a.name} (${a.summary}) -> ${String(a.metadata["repoDir"] ?? a.filePath)}`,
              )
            : ["- (none)"]),
          ...(opts?.notes ? ["", `User preferences & notes: ${opts.notes}`] : []),
          "",
          "Return concrete, linter-ready Tree Wiki drafts (each <= 65 lines, <= 3,200 chars, every bullet <= 190 chars, minimal YAML frontmatter with title, summary <= 120 chars, optional involvement: hands-off, and only allowed H2 sections: Context, Rules, Procedure, Verification, Delegation, References):",
          "1. Updated `/root.md`. Include crisp user profile (preferred name, current focus areas, primary machine) plus universal rules and links to `/domains/` (do NOT bloat `/root.md` with long domain playbooks).",
          "2. `/domains/working-style.md`: how the user likes to communicate, collaborate, make decisions, and their day-one pet peeves (grounded in notes, global docs, and mined transcripts).",
          "3. `/domains/engineering.md`: cross-project coding craft, testing, git/commit habits, architecture taste, and design standards (only what is grounded in evidence).",
          "4. `/domains/hosts.md` (only if multiple machines, SSH aliases, or server ops exist): machines, key paths, toolchains, and services.",
          "5. `/roles/reviewer.md` (if verification standards emerged): what counts as verified before landing work.",
          "6. One `/projects/<slug>/index.md` per selected active project with repo path and exact build/test commands.",
          "7. Which discovered skills to import via `onboard_import_skill`.",
          "8. Never invent speculative boilerplate, never include secrets or tokens, and never include upstream third-party clones.",
        ].join("\n");

        const thread = await api.runtime.forkThread(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          {
            title: "Onboarding & wiki seeding analysis",
            goal: "Inspect global docs, mined sessions, skills, and active repos to draft initial Tree Wiki proposals.",
            role: "worker",
            prompt,
            wikiPaths: ["/root.md", "/skills/wiki-maintenance.md"],
          },
        );
        return thread;
      };

      // 1. MCP Tools (agents can scan, inspect, import, or fork a migration learner)
      api.registerTool(
        {
          name: "onboard_scan",
          description:
            "Scan the local machine (read-only, secret-safe) for existing AI harnesses (Claude Code, Codex, Pi, OpenCode, Antigravity), global instruction files, skills, memories, and Git repos.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              extra_skill_dirs: { type: "array", items: { type: "string" } },
              extra_repo_roots: { type: "array", items: { type: "string" } },
            },
          },
        },
        (_claims, args) => {
          const extraSkillDirs = Array.isArray(args["extra_skill_dirs"])
            ? args["extra_skill_dirs"].filter((s): s is string => typeof s === "string")
            : undefined;
          const extraRepoRoots = Array.isArray(args["extra_repo_roots"])
            ? args["extra_repo_roots"].filter((s): s is string => typeof s === "string")
            : undefined;
          return runScan({
            ...(extraSkillDirs ? { extraSkillDirs } : {}),
            ...(extraRepoRoots ? { extraRepoRoots } : {}),
          });
        },
      );

      api.registerTool(
        {
          name: "onboard_status",
          description: "Read the latest onboarding scan summary and discovered harness artifacts.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["instruction", "skill", "memory", "repo"] },
            },
          },
        },
        (_claims, args) => ({
          summary: loadSummary(),
          artifacts: listArtifacts(typeof args["kind"] === "string" ? args["kind"] : undefined),
        }),
      );

      api.registerTool(
        {
          name: "onboard_read_artifact",
          description:
            "Read the secret-redacted contents of a discovered harness instruction file, memory, or SKILL.md by its artifact id or name.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              max_chars: { type: "integer" },
            },
          },
        },
        (_claims, args) =>
          readArtifactContent(
            String(args["id"] ?? ""),
            typeof args["max_chars"] === "number" ? args["max_chars"] : 16_000,
          ),
      );

      api.registerTool(
        {
          name: "onboard_import_skill",
          description:
            "Deterministically convert a discovered harness SKILL.md or instruction artifact into a lint-checked Tree Wiki proposal under `/skills/<slug>.md` under the inherited approval policy.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
        (_claims, args) => importSkillProposal(String(args["id"] ?? "")),
      );

      api.registerTool(
        {
          name: "onboard_mine_sessions",
          description:
            "Mine recent local harness transcripts (Codex, Claude Code, Pi) in a secret-safe read-only pass to extract recurring human preferences, corrections, communication style, and engineering habits.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              max_files: {
                type: "integer",
                description: "Max recent session files to inspect (default 36).",
              },
              limit: {
                type: "integer",
                description: "Max extracted signals to return (default 30).",
              },
              harnesses: {
                type: "array",
                items: { type: "string" },
                description: "Optional harness filter (codex, claude-code, pi).",
              },
            },
          },
        },
        (_claims, args) => {
          const harnesses = Array.isArray(args["harnesses"])
            ? args["harnesses"].filter((h): h is string => typeof h === "string")
            : undefined;
          return runMine({
            ...(typeof args["max_files"] === "number" ? { maxFiles: args["max_files"] } : {}),
            ...(typeof args["limit"] === "number" ? { limit: args["limit"] } : {}),
            ...(harnesses ? { harnesses } : {}),
          });
        },
      );

      api.registerTool(
        {
          name: "onboard_learn",
          description:
            "Fork a background read-only worker thread that reads global docs, mined session preferences, skills, hosts, and selected active repos to draft /root.md, /domains/*, /roles/*, and /projects/* Tree Wiki proposals. Do NOT call thread_wait — end your turn and Pitchfork will automatically wake you when it finishes.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              projects: {
                type: "array",
                items: { type: "string" },
                description:
                  "Repo names to inspect (defaults to the top active repos from onboard_scan).",
              },
              include_skills: {
                type: "boolean",
                description: "Include discovered harness skills (default true).",
              },
              include_sessions: {
                type: "boolean",
                description:
                  "Include mined preference/correction signals from recent local harness transcripts (default true).",
              },
              notes: {
                type: "string",
                description:
                  "User profile, working style, communication preferences, and focus notes.",
              },
            },
          },
        },
        async (_claims, args) => {
          const projects = Array.isArray(args["projects"])
            ? args["projects"].filter((p): p is string => typeof p === "string")
            : undefined;
          const includeSkills =
            typeof args["include_skills"] === "boolean" ? args["include_skills"] : true;
          const includeSessions =
            typeof args["include_sessions"] === "boolean" ? args["include_sessions"] : true;
          const notes =
            typeof args["notes"] === "string" && args["notes"].trim()
              ? args["notes"].trim()
              : undefined;
          const thread = await launchLearningThread({
            ...(projects ? { projects } : {}),
            includeSkills,
            includeSessions,
            ...(notes !== undefined ? { notes } : {}),
          });
          return {
            thread,
            note: `Onboarding worker ${thread.id} is running in the background. End your turn now without polling or calling thread_wait; Pitchfork will automatically wake you when it finishes so you can inspect via thread_read and propose /root.md, /domains/*, /roles/*, /projects/*, and /skills/* drafts under the inherited approval policy.`,
          };
        },
      );

      // 2. Client-agnostic declarative view + actions (`Ctrl+E` / `/onboard`)
      api.registerView(
        {
          id: "onboarding",
          title: "Onboarding & Migration",
          description:
            "Discover and migrate instructions, skills, and repos from existing harnesses",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const summary = loadSummary();
          const mined = loadMiningResult();
          const artifacts = listArtifacts();
          const presentHarnesses =
            summary?.harnesses.filter((h) => h.present).map((h) => h.id) ?? [];

          const items: ExtensionViewItem[] = artifacts.map((a) => ({
            id: a.id,
            label: `[${a.kind}] ${a.name}`,
            badge: a.importedWikiPath ? `proposed -> ${a.importedWikiPath}` : a.harness,
            description: a.summary,
            detailMarkdown: [
              `- **Kind**: \`${a.kind}\` (${a.harness})`,
              `- **Path**: \`${a.filePath}\``,
              `- **Summary**: ${a.summary}`,
              ...(a.importedWikiPath
                ? [
                    `- **Wiki proposal**: \`${a.importedWikiPath}\` (review pending changes in Ctrl+W)`,
                  ]
                : []),
            ].join("\n"),
            actions:
              a.kind === "skill" || a.kind === "instruction" || a.kind === "memory"
                ? [
                    {
                      id: "import_skill",
                      label: "Propose to Wiki",
                      key: "i",
                      style: "primary",
                      payload: { id: a.id },
                    },
                  ]
                : [],
          }));

          const minedNote = mined ? ` · ${mined.signals.length} mined signal(s)` : "";
          return {
            kind: "list_detail",
            title: "Onboarding & Migration",
            summary: summary
              ? `${presentHarnesses.length} harness(es) (${presentHarnesses.join(", ") || "none"}) · ${summary.skillCount} skills · ${summary.instructionCount} docs · ${summary.repoCount} repos${minedNote}`
              : "Not scanned yet · press [s] to scan existing harnesses",
            emptyMessage:
              "No scan yet (or no harness artifacts found). Press [s] to scan this machine, [m] to mine past sessions, or [l] to launch an agent migration review.",
            items,
            globalActions: [
              {
                id: "scan",
                label: "Scan harnesses",
                key: "s",
                style: "primary",
                fields: [
                  {
                    name: "extra_skill_dirs",
                    label: "Extra skill dirs (csv)",
                    kind: "text",
                    placeholder: "Optional extra skill folders",
                  },
                  {
                    name: "extra_repo_roots",
                    label: "Extra repo roots (csv)",
                    kind: "text",
                    placeholder: "Optional extra repo parent folders",
                  },
                ],
              },
              {
                id: "mine",
                label: "Mine sessions",
                key: "m",
              },
              {
                id: "learn",
                label: "Learn & migrate",
                key: "l",
                fields: [
                  {
                    name: "notes",
                    label: "Focus notes (optional)",
                    kind: "text",
                    placeholder: "e.g. Concise style, TypeScript craft, active repos",
                  },
                  {
                    name: "include_sessions",
                    label: "Include mined session preferences",
                    kind: "boolean",
                    defaultValue: true,
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("scan", (payload) => {
        const parseCsv = (raw: unknown): string[] | undefined => {
          if (typeof raw !== "string" || !raw.trim()) return undefined;
          return raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
        };
        const extraSkillDirs = parseCsv(payload["extra_skill_dirs"]);
        const extraRepoRoots = parseCsv(payload["extra_repo_roots"]);
        const { summary } = runScan({
          ...(extraSkillDirs ? { extraSkillDirs } : {}),
          ...(extraRepoRoots ? { extraRepoRoots } : {}),
        });
        const found = summary.harnesses.filter((h) => h.present).map((h) => h.id);
        return {
          ok: true,
          message: `Found ${found.length} harness(es), ${summary.skillCount} skill(s), ${summary.instructionCount} doc(s), ${summary.repoCount} repo(s).`,
          data: summary,
          refresh: true,
        };
      });

      api.registerAction("import_skill", (payload) => {
        const res = importSkillProposal(String(payload["id"] ?? ""));
        return {
          ok: true,
          message:
            res.status === "pending_approval"
              ? `Queued wiki proposal for ${res.wikiPath} — press Ctrl+W to review and approve.`
              : `Committed ${res.wikiPath}.`,
          data: res,
          refresh: true,
        };
      });

      api.registerAction("mine", () => {
        const res = runMine();
        return {
          ok: true,
          message: `Mined ${res.signals.length} preference/correction signal(s) from ${res.scannedFiles} recent session(s).`,
          data: res,
          refresh: true,
        };
      });

      api.registerAction("learn", async (payload) => {
        const notes =
          typeof payload["notes"] === "string" && payload["notes"].trim()
            ? payload["notes"].trim()
            : undefined;
        const includeSessions = payload["include_sessions"] !== false;
        const thread = await launchLearningThread({
          includeSessions,
          ...(notes !== undefined ? { notes } : {}),
        });
        return {
          ok: true,
          message: `Forked onboarding learner thread ${thread.id} — press Ctrl+T to inspect progress.`,
          data: { thread },
          refresh: true,
        };
      });

      // 3. Dynamic CLI command (`fk onboard ...`)
      api.registerCommand(
        {
          name: "onboard",
          description:
            "Scan existing AI harnesses, mine past session preferences, import skills, or run a learning migration thread.",
          usage:
            "fk onboard [scan | mine | status | read <id> | import <id> | migrate] [--skills-dir <dir>] [--repos-dir <dir>] [--max-files <n>]",
        },
        async (args) => {
          const sub = args[0] ?? "status";
          const extraSkillDirs: string[] = [];
          const extraRepoRoots: string[] = [];
          let maxFiles: number | undefined;
          const positional: string[] = [];
          for (let i = 1; i < args.length; i++) {
            const a = args[i]!;
            if (a === "--skills-dir" && args[i + 1]) extraSkillDirs.push(args[++i]!);
            else if (a === "--repos-dir" && args[i + 1]) extraRepoRoots.push(args[++i]!);
            else if (a === "--max-files" && args[i + 1]) maxFiles = Number(args[++i]!);
            else positional.push(a);
          }

          if (sub === "mine") {
            const res = runMine(maxFiles !== undefined ? { maxFiles } : undefined);
            const lines = [
              `Mined ${res.signals.length} signal(s) from ${res.scannedFiles} recent session(s) (${res.harnessesScanned.join(", ") || "none"})`,
              ...res.signals.map((s) => `  [${s.category.padEnd(10)} · ${s.harness}] ${s.excerpt}`),
            ];
            return { ok: true, output: lines.join("\n"), data: res };
          }

          if (sub === "scan") {
            const res = runScan({
              ...(extraSkillDirs.length > 0 ? { extraSkillDirs } : {}),
              ...(extraRepoRoots.length > 0 ? { extraRepoRoots } : {}),
            });
            const lines = [
              `Scanned ${res.summary.hostname} (${res.summary.platform})${res.summary.gitUserName ? ` · git user: ${res.summary.gitUserName}` : ""}`,
              "Harnesses:",
              ...res.summary.harnesses.map(
                (h) =>
                  `  ${h.present ? "✓" : "·"} ${h.id.padEnd(13)} ${h.present ? `${h.sessionCount} session file(s)` : "not found"}`,
              ),
              ...(res.summary.activeRepos.length > 0
                ? [
                    "Owned active projects (deduplicated):",
                    ...res.summary.activeRepos.map(
                      (r) =>
                        `  ${r.name.padEnd(20)} ${r.lastActiveAt.slice(0, 10)}  ${r.stack.join(", ") || "git"}${r.checkouts.length > 1 ? ` [${r.checkouts.length} checkouts]` : ""}${r.docFiles.length > 0 ? ` (${r.docFiles.join(", ")})` : ""}`,
                    ),
                  ]
                : []),
              ...(res.summary.externalClones.length > 0
                ? [
                    `External / upstream clones (excluded by default): ${res.summary.externalClones.map((c) => c.name).join(", ")}`,
                  ]
                : []),
              ...(res.summary.recentTopics.length > 0
                ? [
                    "Recent session topics:",
                    ...res.summary.recentTopics.slice(0, 8).map((t) => `  - ${t}`),
                  ]
                : []),
              `Artifacts: ${res.summary.instructionCount} instruction/memory doc(s), ${res.summary.skillCount} skill(s), ${res.summary.repoCount} repo(s)`,
              ...res.artifacts
                .filter((a) => a.kind !== "repo")
                .slice(0, 20)
                .map((a) => `  ${a.id}  [${a.kind}] (${a.harness}) ${a.name} — ${a.summary}`),
            ];
            return { ok: true, output: lines.join("\n"), data: res };
          }

          if (sub === "status") {
            const summary = loadSummary();
            if (!summary) {
              return {
                ok: true,
                output: "No scan yet. Run: fk onboard scan",
                data: { summary: null, artifacts: [] },
              };
            }
            const artifacts = listArtifacts(positional[0]);
            const lines = [
              `Last scan: ${summary.scannedAt} (${summary.artifactCount} artifacts)`,
              ...artifacts.map(
                (a) =>
                  `${a.id}  [${a.kind}] (${a.harness}) ${a.name}${a.importedWikiPath ? ` -> ${a.importedWikiPath}` : ""}`,
              ),
            ];
            return { ok: true, output: lines.join("\n"), data: { summary, artifacts } };
          }

          if (sub === "read" && positional[0]) {
            const res = readArtifactContent(positional[0]!);
            return { ok: true, output: res.content, data: res };
          }

          if (sub === "import" && positional[0]) {
            const res = importSkillProposal(positional[0]!);
            return {
              ok: true,
              output: `Proposed ${res.wikiPath} (${res.status}${res.proposalId ? `, ${res.proposalId}` : ""}). Review pending changes with 'fk wiki pending' or Ctrl+W.`,
              data: res,
            };
          }

          if (sub === "migrate") {
            const notes = positional.join(" ").trim() || undefined;
            const thread = await launchLearningThread(notes !== undefined ? { notes } : undefined);
            return {
              ok: true,
              output: `Started onboarding learning thread ${thread.id} (${thread.title}). Inspect via Ctrl+T or 'fk thread read ${thread.id}'.`,
              data: { thread },
            };
          }

          return {
            ok: false,
            output:
              "Usage: fk onboard [scan | status | read <id> | import <id> | migrate] [--skills-dir <dir>] [--repos-dir <dir>]",
          };
        },
      );
    },
  };
}
