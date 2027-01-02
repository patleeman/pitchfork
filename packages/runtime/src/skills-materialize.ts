import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_SKILLS, type SkillDescriptor } from "@pitchfork/core";
import type { GitWikiStore } from "@pitchfork/wiki";

const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HASH_DIR_PATTERN = /^[0-9a-f]{64}$/;

export interface MaterializedSkillsResult {
  /** Content-addressed directory `<baseDir>/<bundleHash>` containing `<slug>/SKILL.md`, or `null` when empty. */
  readonly rootDir: string | null;
  /** Deterministic SHA-256 hex digest of the sorted skill set (empty string when empty). */
  readonly bundleHash: string;
  /** Sorted portable skill descriptors materialized inside `rootDir`. */
  readonly skills: readonly SkillDescriptor[];
  /** True when disk files were written or stale skill bundles were pruned; false on idempotent cache hit. */
  readonly changed: boolean;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function stripWikiFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return normalized.trim();
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return normalized.trim();
  }
  const afterDelimiter = normalized.indexOf("\n", endIdx + 4);
  if (afterDelimiter === -1) {
    return "";
  }
  return normalized.slice(afterDelimiter + 1).trim();
}

/**
 * Derives an Agent Skills-compliant slug (`^[a-z0-9][a-z0-9-]{0,63}$`) from a `/skills/*.md` wiki path.
 * Returns `null` for non-skill paths or the `/skills/index.md` directory index.
 */
export function deriveSkillSlug(wikiPath: string): string | null {
  if (!wikiPath.startsWith("/skills/") || !wikiPath.endsWith(".md")) {
    return null;
  }
  const rel = wikiPath.slice("/skills/".length, -".md".length);
  if (!rel || rel === "index") {
    return null;
  }
  const withoutTrailingIndex = rel.endsWith("/index") ? rel.slice(0, -"/index".length) : rel;
  const normalized = withoutTrailingIndex
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return normalized.length > 0 && SAFE_SLUG_PATTERN.test(normalized) ? normalized : null;
}

/**
 * Formats a wiki skill node into a portable Agent Skills `SKILL.md` document
 * with valid YAML frontmatter (`name`, `description`) and deterministic newlines.
 */
export function formatAgentSkillMarkdown(input: {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly rawBody: string;
}): { readonly description: string; readonly content: string } {
  const cleanTitle = input.title.replace(/[\r\n]+/g, " ").trim() || input.slug;
  const cleanDesc = input.summary.replace(/\s+/g, " ").trim() || cleanTitle || input.slug;
  const body = stripWikiFrontmatter(input.rawBody);
  const hasH1 = /^#\s+/m.test(body);
  const renderedBody = hasH1 ? body : body ? `# ${cleanTitle}\n\n${body}` : `# ${cleanTitle}`;
  const content = [
    "---",
    `name: ${input.slug}`,
    `description: ${JSON.stringify(cleanDesc)}`,
    "---",
    "",
    renderedBody,
    "",
  ].join("\n");
  return { description: cleanDesc, content };
}

/**
 * Exports all `/skills/*.md` wiki nodes plus built-in Pitchfork skills into deterministic,
 * lexicographically sorted `SkillDescriptor` payloads ready for local or remote materialization.
 * Precedence: wiki `/skills/<slug>.md` overrides any built-in skill sharing the same slug.
 */
export function buildWikiSkillDescriptors(wiki: GitWikiStore): SkillDescriptor[] {
  const skillPaths = wiki
    .listPaths()
    .filter((p) => p.startsWith("/skills/"))
    .sort(compareAscii);

  const usedSlugs = new Set<string>();
  const descriptors: SkillDescriptor[] = [];

  for (const wikiPath of skillPaths) {
    const baseSlug = deriveSkillSlug(wikiPath);
    if (!baseSlug) continue;
    const node = wiki.readNode(wikiPath);
    if (!node) continue;

    let slug = baseSlug;
    let suffix = 2;
    while (usedSlugs.has(slug)) {
      const tag = `-${suffix++}`;
      slug = `${baseSlug.slice(0, Math.max(1, 64 - tag.length)).replace(/-+$/g, "")}${tag}`;
    }
    usedSlugs.add(slug);

    const { description, content } = formatAgentSkillMarkdown({
      slug,
      title: node.frontmatter.title,
      summary: node.frontmatter.summary,
      rawBody: node.raw,
    });

    descriptors.push({
      slug,
      name: slug,
      description,
      content,
      sha256: sha256Hex(content),
      sourcePath: node.path,
    });
  }

  for (const builtin of BUILTIN_SKILLS) {
    if (usedSlugs.has(builtin.slug)) continue;
    usedSlugs.add(builtin.slug);
    descriptors.push({
      slug: builtin.slug,
      name: builtin.slug,
      description: builtin.description,
      content: builtin.content,
      sha256: sha256Hex(builtin.content),
      sourcePath: builtin.sourcePath,
    });
  }

  return descriptors.sort((a, b) => compareAscii(a.slug, b.slug));
}

/**
 * Computes a deterministic SHA-256 bundle hash over a set of skill descriptors.
 * Order-independent: descriptors are sorted by `slug` in ASCII code-point order.
 */
export function computeSkillsBundleHash(skills: readonly SkillDescriptor[]): string {
  if (skills.length === 0) return "";
  const sorted = [...skills].sort((a, b) => compareAscii(a.slug, b.slug));
  const hash = crypto.createHash("sha256");
  for (const skill of sorted) {
    hash.update(`${skill.slug}\0${skill.sha256}\n`);
  }
  return hash.digest("hex");
}

function isMaterializedDirIntact(dir: string, expected: readonly SkillDescriptor[]): boolean {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return false;
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length !== expected.length) {
      return false;
    }
    const expectedMap = new Map<string, SkillDescriptor>(expected.map((s) => [s.slug, s]));
    for (const entry of entries) {
      if (!entry.isDirectory()) return false;
      const spec = expectedMap.get(entry.name);
      if (!spec) return false;
      const skillFile = path.join(dir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) {
        return false;
      }
      const actualHash = sha256Hex(fs.readFileSync(skillFile));
      if (actualHash !== spec.sha256) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function pruneStaleBundleDirs(baseDir: string, keepDirName: string | null): boolean {
  let pruned = false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!HASH_DIR_PATTERN.test(entry.name)) continue;
    if (keepDirName !== null && entry.name === keepDirName) continue;
    try {
      fs.rmSync(path.join(baseDir, entry.name), { recursive: true, force: true });
      pruned = true;
    } catch (err) {
      console.warn(
        `[skills] failed to prune stale skill bundle ${entry.name}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return pruned;
}

/**
 * Materializes portable `SkillDescriptor` entries atomically into `<baseDir>/<bundleHash>/<slug>/SKILL.md`.
 * - Idempotent: returns without touching disk when the current content-addressed bundle is already intact.
 * - Atomic: writes to a private staging directory (`0o700` dirs, `0o600` files) before renaming into place.
 * - Self-cleaning: prunes stale content-addressed bundle directories once the new bundle is active.
 */
export function materializeSkillDescriptors(
  baseDir: string,
  skills: readonly SkillDescriptor[],
): MaterializedSkillsResult {
  const resolvedBase = path.resolve(baseDir);
  fs.mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });

  const deduped = new Map<string, SkillDescriptor>();
  for (const skill of skills) {
    if (!SAFE_SLUG_PATTERN.test(skill.slug)) {
      throw new Error(`Invalid skill slug: ${skill.slug}`);
    }
    const content = skill.content;
    const sha256 = sha256Hex(content);
    deduped.set(skill.slug, {
      ...skill,
      name: skill.name || skill.slug,
      sha256,
    });
  }
  const sorted = Array.from(deduped.values()).sort((a, b) => compareAscii(a.slug, b.slug));

  if (sorted.length === 0) {
    const pruned = pruneStaleBundleDirs(resolvedBase, null);
    return { rootDir: null, bundleHash: "", skills: [], changed: pruned };
  }

  const bundleHash = computeSkillsBundleHash(sorted);
  const targetDir = path.join(resolvedBase, bundleHash);

  if (isMaterializedDirIntact(targetDir, sorted)) {
    const pruned = pruneStaleBundleDirs(resolvedBase, bundleHash);
    return { rootDir: targetDir, bundleHash, skills: sorted, changed: pruned };
  }

  const tmpDir = path.join(
    resolvedBase,
    `.tmp-${bundleHash.slice(0, 12)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    for (const skill of sorted) {
      const slugDir = path.join(tmpDir, skill.slug);
      fs.mkdirSync(slugDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(slugDir, "SKILL.md"), skill.content, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    if (fs.existsSync(targetDir)) {
      const staleDir = path.join(
        resolvedBase,
        `.stale-${bundleHash.slice(0, 12)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
      );
      try {
        fs.renameSync(targetDir, staleDir);
        fs.rmSync(staleDir, { recursive: true, force: true });
      } catch {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }

    try {
      fs.renameSync(tmpDir, targetDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (
        (code === "EEXIST" || code === "ENOTEMPTY") &&
        isMaterializedDirIntact(targetDir, sorted)
      ) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  pruneStaleBundleDirs(resolvedBase, bundleHash);
  return { rootDir: targetDir, bundleHash, skills: sorted, changed: true };
}

/**
 * Materializes Pitchfork's `/skills/*.md` wiki nodes into `<dataDir>/runtime/skills/<sha256>/<slug>/SKILL.md`.
 */
export function syncWikiSkills(wiki: GitWikiStore, dataDir: string): MaterializedSkillsResult {
  const skillsBaseDir = path.join(path.resolve(dataDir), "runtime", "skills");
  const descriptors = buildWikiSkillDescriptors(wiki);
  return materializeSkillDescriptors(skillsBaseDir, descriptors);
}

export interface InstalledSkillSummary {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly source: "wiki" | "builtin" | "dir";
  readonly path: string;
  readonly content: string;
}

export interface SkillSlashInvocation {
  readonly slug: string;
  readonly args: string;
  readonly skill: InstalledSkillSummary;
}

function parseSimpleSkillFrontmatter(raw: string): {
  readonly name?: string;
  readonly description?: string;
  readonly body: string;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { body: normalized.trim() };
  }
  const fmText = normalized.slice(4, endIdx);
  const afterDelimiter = normalized.indexOf("\n", endIdx + 4);
  const body = afterDelimiter === -1 ? "" : normalized.slice(afterDelimiter + 1).trim();
  let name: string | undefined;
  let description: string | undefined;
  for (const line of fmText.split("\n")) {
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^["']|["']$/g, "");
    if (!val) continue;
    if (key === "name" || key === "title") name ??= val;
    if (key === "description" || key === "summary") description ??= val;
  }
  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    body,
  };
}

/**
 * Lists all installed skills from `/skills/*.md` wiki nodes, built-in Pitchfork skills, and
 * active extra skill directories, deduplicated by slug (precedence: wiki > builtin > dir)
 * and sorted deterministically.
 */
export function listInstalledSkills(
  wiki: GitWikiStore,
  extraSkillDirs: readonly string[] = [],
): InstalledSkillSummary[] {
  const bySlug = new Map<string, InstalledSkillSummary>();

  for (const wikiPath of wiki.listPaths()) {
    const slug = deriveSkillSlug(wikiPath);
    if (!slug) continue;
    const node = wiki.readNode(wikiPath);
    if (!node) continue;
    if (bySlug.has(slug)) continue;
    bySlug.set(slug, {
      slug,
      title: node.frontmatter.title || slug,
      summary: node.frontmatter.summary || node.frontmatter.title || slug,
      source: "wiki",
      path: node.path,
      content: stripWikiFrontmatter(node.raw),
    });
  }

  for (const builtin of BUILTIN_SKILLS) {
    if (bySlug.has(builtin.slug)) continue;
    bySlug.set(builtin.slug, {
      slug: builtin.slug,
      title: builtin.title,
      summary: builtin.description,
      source: "builtin",
      path: builtin.sourcePath,
      content: builtin.body,
    });
  }

  for (const rawDir of extraSkillDirs) {
    const dir = rawDir.trim();
    if (!dir) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      void err;
      continue;
    }
    for (const entry of entries) {
      let skillFile: string | null = null;
      let rawSlug = "";
      if (entry.isDirectory()) {
        const candidate = path.join(dir, entry.name, "SKILL.md");
        if (fs.existsSync(candidate)) {
          skillFile = candidate;
          rawSlug = entry.name;
        }
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        entry.name.toLowerCase() !== "index.md"
      ) {
        skillFile = path.join(dir, entry.name);
        rawSlug = entry.name.slice(0, -".md".length);
      }
      if (!skillFile || !rawSlug) continue;
      const slug = rawSlug
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
      if (!slug || !SAFE_SLUG_PATTERN.test(slug) || bySlug.has(slug)) continue;
      let raw: string;
      try {
        raw = fs.readFileSync(skillFile, "utf8");
      } catch (err) {
        void err;
        continue;
      }
      const parsed = parseSimpleSkillFrontmatter(raw);
      bySlug.set(slug, {
        slug,
        title: parsed.name || slug,
        summary: parsed.description || parsed.name || slug,
        source: "dir",
        path: skillFile,
        content: parsed.body || raw.trim(),
      });
    }
  }

  return [...bySlug.values()].sort((a, b) => compareAscii(a.slug, b.slug));
}

const SLASH_COMMAND_RE = /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i;

/**
 * Matches a leading `/<skill-slug> [prompt]` invocation against installed skills.
 */
export function parseSkillSlashInvocation(
  text: string,
  skills: readonly InstalledSkillSummary[],
): SkillSlashInvocation | null {
  const match = SLASH_COMMAND_RE.exec(text.trim());
  if (!match) return null;
  const slug = match[1]!.toLowerCase();
  const skill = skills.find((s) => s.slug.toLowerCase() === slug);
  if (!skill) return null;
  return {
    slug: skill.slug,
    args: (match[2] ?? "").trim(),
    skill,
  };
}

/**
 * Returns true for built-in slash commands or bare `/<skill>` calls with no task text.
 * Returns false for `/<skill> <prompt>` invocations carrying a real task so triage runs normally.
 */
export function isBareBuiltinSlashCommand(
  text: string,
  skills: readonly InstalledSkillSummary[],
): boolean {
  const trimmed = text.trim();
  if (!/^\/[a-z]/i.test(trimmed)) return false;
  const invoked = parseSkillSlashInvocation(trimmed, skills);
  if (invoked && invoked.args.length > 0) return false;
  return true;
}

export function formatInvokedSkillBlock(invocation: SkillSlashInvocation): string {
  const { skill } = invocation;
  const header = `<invoked_skill slug="${skill.slug}" path="${skill.path}" source="${skill.source}">`;
  const note = `The user explicitly invoked /${skill.slug}. Follow these skill instructions closely for this turn:`;
  return [header, note, "", skill.content.trim(), "</invoked_skill>"].join("\n");
}
