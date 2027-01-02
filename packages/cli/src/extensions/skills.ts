import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";
import { BOOTSTRAP_WIKI_FILES } from "@pitchfork/wiki";

export const MAX_SKILL_FILE_BYTES = 256 * 1024;

const FORBIDDEN_SKILL_SYSTEM_PREFIXES = [
  "/etc/",
  "/private/etc/",
  "/proc/",
  "/sys/",
  "/dev/",
  "/boot/",
  "/root/",
  "/System/",
  "/Library/Keychains/",
  "/var/run/",
  "/private/var/run/",
  "/var/log/",
  "/private/var/log/",
  "/var/db/",
  "/private/var/db/",
];

const FORBIDDEN_SKILL_PATH_RE =
  /(?:^|\/)\.(?:ssh|gnupg|aws|kube|docker|config|netrc|npmrc|pypirc|bashrc|zshrc|profile|bash_profile|zprofile)(?:\/|$)/i;

const ALLOWED_SKILL_EXTENSIONS = new Set([".md", ".markdown"]);

const SUSPICIOUS_PATTERNS: readonly {
  readonly code: string;
  readonly re: RegExp;
  readonly note: string;
}[] = [
  {
    code: "prompt_override",
    re: /ignore (?:all )?previous instructions|disregard system prompt/i,
    note: "Contains prompt-override wording",
  },
  {
    code: "pipe_to_shell",
    re: /curl\s+[^|\n]+\|\s*(?:ba)?sh|wget\s+[^|\n]+\|\s*(?:ba)?sh/i,
    note: "Pipes remote download directly into shell",
  },
  {
    code: "credential_exfil",
    re: /~\/\.ssh|id_rsa|\.aws\/credentials|printenv.*curl/i,
    note: "References sensitive credential paths",
  },
];

export function vetSkillMarkdown(raw: string): string[] {
  const warnings: string[] = [];
  for (const check of SUSPICIOUS_PATTERNS) {
    if (check.re.test(raw)) {
      warnings.push(`${check.code}: ${check.note}`);
    }
  }
  return warnings;
}

export function assertSafeSkillSourcePath(
  filePath: string,
  options?: { readonly dataDir?: string },
): string {
  if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) {
    throw new Error("Invalid skill file path");
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Skill file not found: ${resolved}`);
  }
  const realPath = fs.realpathSync(resolved);
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new Error(`Skill path is not a regular file: ${resolved}`);
  }
  if (
    FORBIDDEN_SKILL_SYSTEM_PREFIXES.some(
      (p) => realPath === p.slice(0, -1) || realPath.startsWith(p),
    ) ||
    FORBIDDEN_SKILL_PATH_RE.test(realPath)
  ) {
    throw new Error(`Refusing to import skill from protected path: ${filePath}`);
  }
  const home = os.homedir();
  if (home) {
    let realHome = home;
    try {
      realHome = fs.realpathSync(home);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(
          `[skills] Failed resolving real home directory '${home}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const homeSensitivePrefixes = [
      path.join(realHome, ".ssh"),
      path.join(realHome, ".gnupg"),
      path.join(realHome, ".aws"),
      path.join(realHome, ".config"),
      path.join(realHome, ".bashrc"),
      path.join(realHome, ".zshrc"),
      path.join(realHome, ".profile"),
      path.join(realHome, ".bash_profile"),
      path.join(realHome, ".zprofile"),
    ];
    if (
      homeSensitivePrefixes.some(
        (prefix) => realPath === prefix || realPath.startsWith(`${prefix}${path.sep}`),
      )
    ) {
      throw new Error(`Refusing to import skill from protected path: ${filePath}`);
    }
  }
  if (options?.dataDir) {
    const resolvedDataDir = path.resolve(options.dataDir);
    let realDataDir = resolvedDataDir;
    try {
      realDataDir = fs.realpathSync(resolvedDataDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(
          `[skills] Failed resolving real data directory '${resolvedDataDir}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const blockedDataPaths = [
      path.join(realDataDir, "settings.json"),
      path.join(realDataDir, "ledger.db"),
      path.join(realDataDir, "ext"),
      path.join(realDataDir, "extensions"),
    ];
    if (
      blockedDataPaths.some(
        (prefix) => realPath === prefix || realPath.startsWith(`${prefix}${path.sep}`),
      )
    ) {
      throw new Error(`Refusing to import skill from Pitchfork data path: ${filePath}`);
    }
  }
  const ext = path.extname(realPath).toLowerCase();
  if (!ALLOWED_SKILL_EXTENSIONS.has(ext)) {
    throw new Error(
      `Skill file must be a Markdown file (.md or .markdown): ${path.basename(realPath)}`,
    );
  }
  if (stat.size > MAX_SKILL_FILE_BYTES) {
    throw new Error(
      `Skill file exceeds maximum allowed size (${MAX_SKILL_FILE_BYTES} bytes): ${stat.size} bytes`,
    );
  }
  return realPath;
}

const SKILL_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

/**
 * Validates `filePath` and reads its contents from a single `O_NOFOLLOW` descriptor,
 * verifying `(dev, ino)` identity and enforcing `MAX_SKILL_FILE_BYTES` on the open fd.
 */
export function readSafeSkillFile(
  filePath: string,
  options?: { readonly dataDir?: string },
): { readonly realPath: string; readonly raw: string } {
  const realPath = assertSafeSkillSourcePath(filePath, options);
  const expectedStat = fs.lstatSync(realPath);
  if (expectedStat.isSymbolicLink() || !expectedStat.isFile()) {
    throw new Error(`Skill path is not a regular file: ${filePath}`);
  }
  const fd = fs.openSync(realPath, SKILL_OPEN_FLAGS);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.dev !== expectedStat.dev || fdStat.ino !== expectedStat.ino) {
      throw new Error(`Skill file changed during open: ${filePath}`);
    }
    if (fdStat.size > MAX_SKILL_FILE_BYTES) {
      throw new Error(
        `Skill file exceeds maximum allowed size (${MAX_SKILL_FILE_BYTES} bytes): ${fdStat.size} bytes`,
      );
    }
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(16 * 1024);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_SKILL_FILE_BYTES) {
        throw new Error(`Skill file exceeds maximum allowed size (${MAX_SKILL_FILE_BYTES} bytes)`);
      }
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return { realPath, raw: Buffer.concat(chunks, total).toString("utf8") };
  } finally {
    fs.closeSync(fd);
  }
}

function wrapAsWikiSkill(slug: string, raw: string, _sourceRef: string): string {
  // Strip any existing YAML frontmatter and wrap into valid Pitchfork Tree Wiki format.
  let body = raw.trim();
  let title = slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  let summary = `Imported skill (${slug}).`;

  const fmMatch = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch?.[1] !== undefined && fmMatch[2] !== undefined) {
    const fm = fmMatch[1];
    const nameM = fm.match(/^name:\s*["']?(.+?)["']?$/m);
    const descM = fm.match(/^description:\s*["']?(.+?)["']?$/m);
    if (nameM?.[1]) title = nameM[1].trim();
    if (descM?.[1]) summary = descM[1].trim().slice(0, 180);
    body = fmMatch[2].trim();
  }

  // Ensure all H2 headings are valid Tree Wiki sections; demote arbitrary H2 headings to H3 under `## Procedure`.
  const allowedH2 = new Set([
    "Context",
    "Rules",
    "Procedure",
    "Verification",
    "Delegation",
    "References",
  ]);
  let inFence = false;
  let hasValidH2 = false;
  const wrappedLines: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    if (rawLine.trim().startsWith("```")) {
      inFence = !inFence;
      wrappedLines.push(rawLine);
      continue;
    }
    let line = rawLine;
    if (!inFence) {
      const h2 = line.match(/^##\s+(.+?)\s*$/);
      if (h2?.[1]) {
        if (allowedH2.has(h2[1])) {
          hasValidH2 = true;
        } else {
          line = `### ${h2[1]}`;
        }
      }
    }
    if (inFence || line.length <= 190) {
      wrappedLines.push(line);
    } else {
      const words = line.split(/\s+/);
      let cur = "";
      for (const w of words) {
        if (cur.length + w.length + 1 > 180 && cur.length > 0) {
          wrappedLines.push(cur);
          cur = w;
        } else {
          cur = cur ? `${cur} ${w}` : w;
        }
      }
      if (cur) wrappedLines.push(cur);
    }
  }

  return [
    "---",
    `title: ${title.replace(/[\r\n:]+/g, " ").trim()}`,
    `summary: ${summary.replace(/[\r\n:]+/g, " ").trim()}`,
    "---",
    "",
    ...(!hasValidH2 ? ["## Procedure", ""] : []),
    ...wrappedLines,
    "",
  ].join("\n");
}

/**
 * Built-in `skills` extension:
 * Lists installed `/skills/*` wiki nodes and vets + imports local `SKILL.md` files into
 * `/skills/<slug>.md` through `wiki_propose` (always queued for explicit approval).
 */
export function createSkillsExtension(): PitchforkExtension {
  return {
    id: "skills",
    name: "Skills",
    version: "0.1.0",
    description: "Browse `/skills/*` wiki nodes and vet-import SKILL.md files as wiki proposals.",

    setup(api: ExtensionApi) {
      api.settings.define(
        [
          {
            key: "extraDirs",
            label: "Extra skill directories",
            description:
              "Additional local Agent Skills directories passed to providers alongside materialized /skills/ wiki nodes.",
            type: "string[]",
            default: [],
          },
        ],
        "Managed skills materialization and extra local Agent Skills directories stored in settings.json.",
      );

      const applyExtraDirs = () => {
        const cfg = api.settings.get<{ extraDirs?: readonly string[] }>();
        api.runtime.setExtraSkillDirs(Array.isArray(cfg.extraDirs) ? cfg.extraDirs : []);
      };
      applyExtraDirs();

      api.settings.onChange(() => {
        applyExtraDirs();
        api.emitUpdate("main");
      });

      api.registerService({
        start() {
          applyExtraDirs();
          if (typeof api.runtime.wiki?.ensureMissingNodes === "function") {
            const starterDomains = ["/domains/engineering.md", "/domains/writing-style.md"];
            const starterDomainSet = new Set(starterDomains);
            const upgradeSeedFiles = BOOTSTRAP_WIKI_FILES.filter(
              (f) => f.path.startsWith("/skills/") || starterDomainSet.has(f.path),
            );
            try {
              const created = api.runtime.wiki.ensureMissingNodes(
                upgradeSeedFiles,
                "Seed missing starter scenario skills and domain guides",
                { skipPreviouslyDeleted: true },
              );
              const createdDomains = created.filter((p) => starterDomainSet.has(p));
              if (
                createdDomains.length > 0 &&
                typeof api.runtime.wiki.ensureRootMounts === "function"
              ) {
                api.runtime.wiki.ensureRootMounts(
                  createdDomains,
                  "Mount newly seeded starter domain guides in /root.md",
                );
              }
            } catch (err) {
              console.warn(
                "[skills] failed seeding starter wiki files:",
                err instanceof Error ? err.message : String(err),
              );
            }
          }
          api.runtime.syncManagedSkills();
        },
        stop() {
          // Materialized skill bundles remain safely on disk for restart recovery.
        },
      });

      const listSkills = () =>
        api.runtime
          .listInstalledSkills()
          .map(({ slug, title, summary, source, path: skillPath }) => ({
            slug,
            title,
            summary,
            source,
            path: skillPath,
          }));

      const importSkillFile = async (filePath: string, customSlug?: string) => {
        const { realPath, raw } = readSafeSkillFile(filePath, {
          dataDir: api.runtime.store.dataDir,
        });
        const warnings = vetSkillMarkdown(raw);
        const rawSlug =
          customSlug?.trim() ||
          (path.basename(realPath).toLowerCase() === "skill.md"
            ? path.basename(path.dirname(realPath))
            : path.basename(realPath, path.extname(realPath)));
        const slug = rawSlug
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "");
        if (!slug) throw new Error("Could not derive a valid skill slug");

        // Fail closed when vetting flags critical prompt-injection or credential exfiltration patterns.
        if (warnings.length > 0) {
          throw new Error(
            `Refusing to import skill '${slug}': vetting detected unsafe content (${warnings.join("; ")})`,
          );
        }

        const targetPath = `/skills/${slug}.md`;
        const content = wrapAsWikiSkill(slug, raw, "system:bootstrap");
        const mainClaims = {
          ownerId: "main" as const,
          role: "supervisor" as const,
          ownedWikiScopes: ["/"],
        };
        const outcome = await api.runtime.proposeWikiChange(mainClaims, {
          path: targetPath,
          action: "upsert",
          content,
          reason: `Import vetted skill '${slug}' from ${path.basename(realPath)}`,
          sourceEntries: ["system:bootstrap"],
        });
        api.emitUpdate("main");
        return { slug, targetPath, warnings, outcome };
      };

      api.registerTool(
        {
          name: "skills_list",
          description:
            "List all installed skills (editable wiki nodes under `/skills/` and extra skill directories) plus active materialized skill directories.",
          supervisorOnly: false,
          inputSchema: { type: "object", properties: {} },
        },
        () => ({ skills: listSkills(), skillDirs: api.runtime.getSkillDirs() }),
      );

      api.registerTool(
        {
          name: "skills_import",
          description:
            "Vet a local SKILL.md file for suspicious patterns and propose importing it into `/skills/<slug>.md` for review.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string", description: "Absolute path to a local SKILL.md file." },
              slug: { type: "string", description: "Optional skill filename slug." },
            },
          },
        },
        (_claims, args) =>
          importSkillFile(
            String(args["path"] ?? ""),
            typeof args["slug"] === "string" ? args["slug"] : undefined,
          ),
      );

      api.registerView(
        {
          id: "main",
          title: "Skills",
          description: "Wiki-backed skills under /skills/ plus vetted SKILL.md import",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const skills = api.runtime.listInstalledSkills();
          const wikiCount = skills.filter((s) => s.source === "wiki").length;
          const dirCount = skills.filter((s) => s.source === "dir").length;
          const items: ExtensionViewItem[] = skills.map((s) => {
            const node = s.source === "wiki" ? api.runtime.wiki.readNode(s.path) : null;
            return {
              id: s.path,
              label: `${s.title} (${s.path})`,
              badge: node?.frontmatter.involvement ?? s.source,
              description: s.summary,
              detailMarkdown: node?.raw ?? s.content,
            };
          });
          return {
            kind: "list_detail",
            title: "Installed Skills",
            summary: `${skills.length} skill(s) (${wikiCount} wiki, ${dirCount} external)`,
            emptyMessage:
              "No skills installed yet. Press [i] to import a local SKILL.md into /skills/.",
            items,
            globalActions: [
              {
                id: "import",
                label: "Import SKILL.md",
                key: "i",
                style: "primary",
                fields: [
                  {
                    name: "path",
                    label: "Path to SKILL.md",
                    kind: "text",
                    required: true,
                    placeholder: "/path/to/SKILL.md",
                  },
                  { name: "slug", label: "Slug (optional)", kind: "text", placeholder: "my-skill" },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("import", async (payload) => {
        try {
          const res = await importSkillFile(
            String(payload["path"] ?? ""),
            typeof payload["slug"] === "string" ? payload["slug"] : undefined,
          );
          return {
            ok: res.outcome.status !== "lint_failed",
            message: `Proposed ${res.targetPath} (${res.outcome.status}${res.warnings.length > 0 ? `, warnings: ${res.warnings.join("; ")}` : ""}).`,
            refresh: true,
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      });

      api.registerCommand(
        {
          name: "skills",
          description: "List installed /skills/ nodes or vet-import a SKILL.md into the wiki",
          usage: "fk skills [list | import <path/to/SKILL.md> [slug]]",
        },
        async (args) => {
          const sub = args[0] ?? "list";
          if (sub === "import" && args[1]) {
            const res = await importSkillFile(args[1]!, args[2]);
            return {
              ok: res.outcome.status !== "lint_failed",
              output: [
                `Proposed ${res.targetPath} -> ${res.outcome.status}`,
                ...(res.warnings.length > 0
                  ? [`Warnings: ${res.warnings.join("; ")}`]
                  : ["Vetting: clean"]),
              ].join("\n"),
            };
          }
          const skills = listSkills();
          if (skills.length === 0)
            return { ok: true, output: "No skills installed under /skills/." };
          return { ok: true, output: skills.map((s) => `${s.path}  —  ${s.summary}`).join("\n") };
        },
      );
    },
  };
}
