import fs from "node:fs";
import path from "node:path";
import { DEPRECATED_WIKI_FM_KEYS } from "./parser.js";

export interface MigrateWikiFrontmatterOptions {
  readonly dryRun?: boolean;
  readonly stripKeys?: ReadonlySet<string>;
}

export interface MigrateWikiFileResult {
  readonly path: string;
  readonly removedKeys: readonly string[];
  readonly changed: boolean;
  readonly error?: string;
}

export interface MigrateWikiFrontmatterResult {
  readonly wikiDir: string;
  readonly dryRun: boolean;
  readonly scanned: number;
  readonly modified: number;
  readonly skipped: number;
  readonly errors: number;
  readonly files: readonly MigrateWikiFileResult[];
}

/**
 * Strips dead YAML frontmatter keys from a single wiki markdown document
 * while preserving `title`, `summary`, `involvement`, `mounts`, and the entire body verbatim.
 */
export function stripDeprecatedFrontmatter(
  raw: string,
  stripKeys: ReadonlySet<string> = DEPRECATED_WIKI_FM_KEYS,
): {
  readonly content: string;
  readonly removedKeys: readonly string[];
  readonly changed: boolean;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") {
    return { content: normalized, removedKeys: [], changed: false };
  }
  let endLine = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      endLine = i;
      break;
    }
  }
  if (endLine === -1) {
    return { content: normalized, removedKeys: [], changed: false };
  }

  const kept: string[] = [lines[0]!];
  const removedKeys: string[] = [];
  let skippingListForKey: string | null = null;

  for (let i = 1; i < endLine; i++) {
    const line = lines[i]!;
    if (skippingListForKey !== null) {
      if (/^\s+-\s+/.test(line) || line.trim().length === 0) {
        continue;
      }
      skippingListForKey = null;
    }
    const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (keyMatch) {
      const key = keyMatch[1]!;
      const rest = keyMatch[2]!.trim();
      if (stripKeys.has(key)) {
        if (!removedKeys.includes(key)) removedKeys.push(key);
        if (rest.length === 0) {
          skippingListForKey = key;
        }
        continue;
      }
    }
    kept.push(line);
  }

  kept.push(...lines.slice(endLine));
  const content = kept.join("\n");
  return {
    content,
    removedKeys,
    changed: content !== normalized,
  };
}

/**
 * Idempotently strips dead frontmatter keys (`sources`, `expires_at`, `provider`,
 * `model`, `host`, `approval_policy`) from all `.md` files under `wikiDir`.
 */
export function migrateWikiFrontmatter(
  wikiDir: string,
  options: MigrateWikiFrontmatterOptions = {},
): MigrateWikiFrontmatterResult {
  const absRoot = path.resolve(wikiDir);
  const dryRun = options.dryRun === true;
  const stripKeys = options.stripKeys ?? DEPRECATED_WIKI_FM_KEYS;
  const files: MigrateWikiFileResult[] = [];
  let scanned = 0;
  let modified = 0;
  let skipped = 0;
  let errors = 0;

  if (!fs.existsSync(absRoot)) {
    return {
      wikiDir: absRoot,
      dryRun,
      scanned: 0,
      modified: 0,
      skipped: 0,
      errors: 1,
      files: [
        {
          path: "/",
          removedKeys: [],
          changed: false,
          error: `Wiki directory does not exist: ${absRoot}`,
        },
      ],
    };
  }

  const walk = (dir: string, relPrefix: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        scanned += 1;
        const wikiPath = `/${rel}`;
        try {
          const raw = fs.readFileSync(full, "utf8");
          const result = stripDeprecatedFrontmatter(raw, stripKeys);
          if (result.changed) {
            if (!dryRun) {
              fs.writeFileSync(full, result.content, "utf8");
            }
            modified += 1;
            files.push({ path: wikiPath, removedKeys: result.removedKeys, changed: true });
          } else {
            skipped += 1;
            files.push({ path: wikiPath, removedKeys: [], changed: false });
          }
        } catch (err) {
          errors += 1;
          files.push({
            path: wikiPath,
            removedKeys: [],
            changed: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  };

  walk(absRoot, "");
  return { wikiDir: absRoot, dryRun, scanned, modified, skipped, errors, files };
}
