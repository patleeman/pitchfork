import fs from "node:fs";
import path from "node:path";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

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

function vetSkillMarkdown(raw: string): string[] {
  const warnings: string[] = [];
  for (const check of SUSPICIOUS_PATTERNS) {
    if (check.re.test(raw)) {
      warnings.push(`${check.code}: ${check.note}`);
    }
  }
  return warnings;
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
        const resolved = path.resolve(filePath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          throw new Error(`Skill file not found: ${resolved}`);
        }
        const raw = fs.readFileSync(resolved, "utf8");
        const warnings = vetSkillMarkdown(raw);
        const rawSlug =
          customSlug?.trim() ||
          (path.basename(resolved).toLowerCase() === "skill.md"
            ? path.basename(path.dirname(resolved))
            : path.basename(resolved, path.extname(resolved)));
        const slug = rawSlug
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "");
        if (!slug) throw new Error("Could not derive a valid skill slug");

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
          reason:
            warnings.length > 0
              ? `Import skill '${slug}' (VET WARNINGS: ${warnings.join("; ")})`
              : `Import vetted skill '${slug}' from ${path.basename(resolved)}`,
          sourceEntries: ["system:bootstrap"],
        });
        api.emitUpdate("main");
        return { slug, targetPath, warnings, outcome };
      };

      api.registerTool(
        {
          name: "skills_list",
          description:
            "List all installed skills (wiki nodes under `/skills/`, built-in Pitchfork skills, and extra skill directories) plus active materialized skill directories.",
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
          const builtinCount = skills.filter((s) => s.source === "builtin").length;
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
            summary: `${skills.length} skill(s) (${builtinCount} built-in, ${wikiCount} wiki, ${dirCount} external)`,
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
