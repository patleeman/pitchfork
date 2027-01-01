import crypto from "node:crypto";
import type { ExtensionViewItem, ExtensionViewPayload, ThreadRole } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

export type RoutingRoleMatch = "any" | ThreadRole;

export interface RoutingRuleRecord {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly role: RoutingRoleMatch;
  readonly wikiPrefix: string;
  readonly titlePattern: string;
  readonly provider: string;
  readonly model: string;
  readonly host: string;
  readonly enabled: boolean;
  readonly createdAt: string;
}

interface RawRoutingRow {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly role: string;
  readonly wiki_prefix: string;
  readonly title_pattern: string;
  readonly provider: string;
  readonly model: string;
  readonly host: string;
  readonly enabled: number;
  readonly created_at: string;
}

function normalizeRoleMatch(raw: unknown): RoutingRoleMatch {
  if (raw === "supervisor" || raw === "worker" || raw === "reviewer") return raw;
  return "any";
}

function hydrateRule(r: RawRoutingRow): RoutingRuleRecord {
  return {
    id: r.id,
    name: r.name,
    priority: r.priority,
    role: normalizeRoleMatch(r.role),
    wikiPrefix: r.wiki_prefix,
    titlePattern: r.title_pattern,
    provider: r.provider,
    model: r.model,
    host: r.host,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
  };
}

function matchesPattern(haystack: string, pattern: string): boolean {
  const clean = pattern.trim();
  if (!clean) return true;
  try {
    if (clean.startsWith("/") && clean.endsWith("/") && clean.length > 2) {
      return new RegExp(clean.slice(1, -1), "i").test(haystack);
    }
    return haystack.toLowerCase().includes(clean.toLowerCase());
  } catch {
    return haystack.toLowerCase().includes(clean.toLowerCase());
  }
}

/**
 * Built-in `routing` extension:
 * Routes forked child threads automatically to a specific provider, model, and/or remote host
 * based on role (`worker`, `reviewer`, `supervisor`), mounted Tree Wiki prefix, or title/goal
 * pattern (evaluated in ascending priority order before falling back to Wiki frontmatter and defaults).
 */
export function createRoutingExtension(): PitchforkExtension {
  return {
    id: "routing",
    name: "Routing",
    version: "0.1.0",
    description: "Automatic provider, model, and host routing rules for forked workers",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("routing");
      db.exec(`
        CREATE TABLE IF NOT EXISTS routing_rules (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 100,
          role TEXT NOT NULL DEFAULT 'any',
          wiki_prefix TEXT NOT NULL DEFAULT '',
          title_pattern TEXT NOT NULL DEFAULT '',
          provider TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          host TEXT NOT NULL DEFAULT '',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_routing_priority ON routing_rules (enabled, priority ASC, created_at ASC);
      `);

      const listRules = (): RoutingRuleRecord[] => {
        const rows = db
          .prepare("SELECT * FROM routing_rules ORDER BY priority ASC, created_at ASC")
          .all() as unknown as RawRoutingRow[];
        return rows.map(hydrateRule);
      };

      const findRule = (idOrName: string): RoutingRuleRecord | null => {
        const row = db
          .prepare("SELECT * FROM routing_rules WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1")
          .get(idOrName, idOrName) as unknown as RawRoutingRow | undefined;
        return row ? hydrateRule(row) : null;
      };

      const createOrUpdateRule = (input: {
        readonly name: string;
        readonly priority?: number;
        readonly role?: RoutingRoleMatch;
        readonly wikiPrefix?: string;
        readonly titlePattern?: string;
        readonly provider?: string;
        readonly model?: string;
        readonly host?: string;
        readonly enabled?: boolean;
      }): RoutingRuleRecord => {
        const name = input.name.trim();
        if (!name) throw new Error("Rule name is required");
        const provider = (input.provider ?? "").trim();
        const model = (input.model ?? "").trim();
        const host = (input.host ?? "").trim();
        if (!provider && !model && !host) {
          throw new Error("Routing rule must specify at least one of provider, model, or host");
        }
        const priority = Number.isFinite(input.priority) ? Math.floor(input.priority!) : 100;
        const role = normalizeRoleMatch(input.role);
        const wikiPrefix = (input.wikiPrefix ?? "").trim();
        const titlePattern = (input.titlePattern ?? "").trim();
        const enabled = input.enabled !== false ? 1 : 0;

        const existing = findRule(name);
        if (existing) {
          db.prepare(
            `UPDATE routing_rules
             SET priority = ?, role = ?, wiki_prefix = ?, title_pattern = ?, provider = ?, model = ?, host = ?, enabled = ?
             WHERE id = ?`,
          ).run(
            priority,
            role,
            wikiPrefix,
            titlePattern,
            provider,
            model,
            host,
            enabled,
            existing.id,
          );
          api.emitUpdate("routing");
          return findRule(existing.id)!;
        }

        const id = `rte_${crypto.randomBytes(5).toString("hex")}`;
        const createdAt = new Date().toISOString();
        db.prepare(
          `INSERT INTO routing_rules (id, name, priority, role, wiki_prefix, title_pattern, provider, model, host, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          name,
          priority,
          role,
          wikiPrefix,
          titlePattern,
          provider,
          model,
          host,
          enabled,
          createdAt,
        );
        api.emitUpdate("routing");
        return findRule(id)!;
      };

      // Route forks via the standard `thread.before_fork` lifecycle hook.
      api.onHook("thread.before_fork", (ctx) => {
        if (ctx.interactive) return undefined;
        const rules = db
          .prepare(
            "SELECT * FROM routing_rules WHERE enabled = 1 ORDER BY priority ASC, created_at ASC",
          )
          .all() as unknown as RawRoutingRow[];
        for (const raw of rules) {
          const rule = hydrateRule(raw);
          if (rule.role !== "any" && rule.role !== ctx.role) continue;
          if (rule.wikiPrefix) {
            const matchedPath = ctx.wikiPaths.some((p) => p.startsWith(rule.wikiPrefix));
            if (!matchedPath) continue;
          }
          if (rule.titlePattern && !matchesPattern(`${ctx.title} ${ctx.goal}`, rule.titlePattern)) {
            continue;
          }
          if (rule.provider && ctx.requestedProvider && ctx.requestedProvider !== rule.provider) {
            return undefined;
          }
          if (
            rule.provider &&
            !ctx.requestedProvider &&
            api.runtime.config.providers?.[rule.provider]?.enabled === false
          ) {
            continue;
          }
          const canApplyModel =
            !ctx.requestedModel &&
            (!rule.provider || !ctx.requestedProvider || ctx.requestedProvider === rule.provider);
          const overrides = {
            ...(!ctx.requestedProvider && rule.provider ? { provider: rule.provider } : {}),
            ...(canApplyModel && rule.model ? { model: rule.model } : {}),
            ...(!ctx.requestedHost && rule.host ? { host: rule.host } : {}),
          };
          return Object.keys(overrides).length > 0 ? { action: "proceed", overrides } : undefined;
        }
        return undefined;
      });

      // 1. Supervisor MCP tools
      api.registerTool(
        {
          name: "routing_list",
          description: "List active provider/model/host routing rules for forked workers.",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => ({ rules: listRules() }),
      );

      api.registerTool(
        {
          name: "routing_set",
          description:
            "Create or update an automatic routing rule for thread_fork (matched by role, wiki_prefix, and/or title_pattern).",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string" },
              priority: { type: "integer" },
              role: { type: "string", enum: ["any", "supervisor", "worker", "reviewer"] },
              wiki_prefix: { type: "string" },
              title_pattern: { type: "string" },
              provider: { type: "string" },
              model: { type: "string" },
              host: { type: "string" },
              enabled: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const rule = createOrUpdateRule({
            name: String(args["name"] ?? ""),
            ...(typeof args["priority"] === "number" ? { priority: args["priority"] } : {}),
            ...(args["role"] !== undefined ? { role: normalizeRoleMatch(args["role"]) } : {}),
            ...(typeof args["wiki_prefix"] === "string" ? { wikiPrefix: args["wiki_prefix"] } : {}),
            ...(typeof args["title_pattern"] === "string"
              ? { titlePattern: args["title_pattern"] }
              : {}),
            ...(typeof args["provider"] === "string" ? { provider: args["provider"] } : {}),
            ...(typeof args["model"] === "string" ? { model: args["model"] } : {}),
            ...(typeof args["host"] === "string" ? { host: args["host"] } : {}),
            ...(typeof args["enabled"] === "boolean" ? { enabled: args["enabled"] } : {}),
          });
          return { rule };
        },
      );

      api.registerTool(
        {
          name: "routing_delete",
          description: "Delete a routing rule by ID or name.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
        (_claims, args) => {
          const found = findRule(String(args["id"] ?? ""));
          if (!found) return { deleted: false };
          db.prepare("DELETE FROM routing_rules WHERE id = ?").run(found.id);
          api.emitUpdate("routing");
          return { deleted: true, id: found.id };
        },
      );

      // 2. Declarative View + Actions (`/routing`, `Ctrl+E`)
      api.registerView(
        {
          id: "routing",
          title: "Routing",
          description: "Automatic provider, model, and host selection rules for workers",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const rules = listRules();
          const items: ExtensionViewItem[] = rules.map((r) => {
            const target = [r.host || "local", r.provider || "(default)", r.model || ""]
              .filter(Boolean)
              .join(" / ");
            const matchParts = [
              `role:${r.role}`,
              ...(r.wikiPrefix ? [`wiki:${r.wikiPrefix}`] : []),
              ...(r.titlePattern ? [`match:${r.titlePattern}`] : []),
            ];
            return {
              id: r.id,
              label: r.name,
              badge: `${r.enabled ? "on" : "off"} · p${r.priority}`,
              description: `${matchParts.join(" · ")} -> ${target}`,
              detailMarkdown: [
                `- **Status**: ${r.enabled ? "enabled" : "disabled"} (priority ${r.priority})`,
                `- **Match**: ${matchParts.join(", ")}`,
                `- **Target**: provider \`${r.provider || "(inherit)"}\`, model \`${r.model || "(default)"}\`, host \`${r.host || "local"}\``,
              ].join("\n"),
              actions: [
                {
                  id: "toggle",
                  label: r.enabled ? "Disable" : "Enable",
                  key: "t",
                  payload: { id: r.id },
                },
                {
                  id: "delete",
                  label: "Delete",
                  key: "d",
                  style: "danger",
                  confirm: `Delete routing rule '${r.name}'?`,
                  payload: { id: r.id },
                },
              ],
            };
          });

          const enabledCount = rules.filter((r) => r.enabled).length;
          return {
            kind: "list_detail",
            title: "Routing",
            summary: `${enabledCount}/${rules.length} rule(s) active · precedence: explicit > rules > wiki frontmatter > default`,
            emptyMessage:
              "No routing rules yet. Press [n] to route roles (like reviewer), wiki paths, or hosts to specific providers/models.",
            items,
            globalActions: [
              {
                id: "create",
                label: "New rule",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "name",
                    label: "Rule name",
                    kind: "text",
                    required: true,
                    placeholder: "reviewers-on-antigravity",
                  },
                  {
                    name: "role",
                    label: "Worker role",
                    kind: "select",
                    options: ["any", "worker", "reviewer", "supervisor"],
                    defaultValue: "any",
                  },
                  {
                    name: "wiki_prefix",
                    label: "Wiki path prefix",
                    kind: "text",
                    placeholder: "/projects/my-app",
                  },
                  {
                    name: "title_pattern",
                    label: "Title/goal match",
                    kind: "text",
                    placeholder: "reflection|triage",
                  },
                  {
                    name: "provider",
                    label: "Provider",
                    kind: "text",
                    placeholder: "codex, antigravity, pi, opencode",
                  },
                  {
                    name: "model",
                    label: "Model (optional)",
                    kind: "text",
                    placeholder: "provider default if blank",
                  },
                  {
                    name: "host",
                    label: "Host (optional)",
                    kind: "text",
                    placeholder: "local or remote runner host",
                  },
                  {
                    name: "priority",
                    label: "Priority (lower runs first)",
                    kind: "number",
                    defaultValue: 100,
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("create", (payload) => {
        const rule = createOrUpdateRule({
          name: String(payload["name"] ?? ""),
          ...(payload["priority"] !== undefined ? { priority: Number(payload["priority"]) } : {}),
          ...(payload["role"] !== undefined ? { role: normalizeRoleMatch(payload["role"]) } : {}),
          ...(typeof payload["wiki_prefix"] === "string"
            ? { wikiPrefix: payload["wiki_prefix"] }
            : {}),
          ...(typeof payload["title_pattern"] === "string"
            ? { titlePattern: payload["title_pattern"] }
            : {}),
          ...(typeof payload["provider"] === "string" ? { provider: payload["provider"] } : {}),
          ...(typeof payload["model"] === "string" ? { model: payload["model"] } : {}),
          ...(typeof payload["host"] === "string" ? { host: payload["host"] } : {}),
        });
        return {
          ok: true,
          message: `Saved routing rule '${rule.name}'.`,
          data: rule,
          refresh: true,
        };
      });

      api.registerAction("toggle", (payload) => {
        const found = findRule(String(payload["id"] ?? ""));
        if (!found) return { ok: false, message: "Rule not found.", refresh: false };
        const next = found.enabled ? 0 : 1;
        db.prepare("UPDATE routing_rules SET enabled = ? WHERE id = ?").run(next, found.id);
        api.emitUpdate("routing");
        return {
          ok: true,
          message: `${next ? "Enabled" : "Disabled"} '${found.name}'.`,
          refresh: true,
        };
      });

      api.registerAction("delete", (payload) => {
        const found = findRule(String(payload["id"] ?? ""));
        if (!found) return { ok: false, message: "Rule not found.", refresh: false };
        db.prepare("DELETE FROM routing_rules WHERE id = ?").run(found.id);
        api.emitUpdate("routing");
        return { ok: true, message: `Deleted routing rule '${found.name}'.`, refresh: true };
      });

      // 3. CLI subcommand (`fk routing ...`)
      api.registerCommand(
        {
          name: "routing",
          description:
            "Manage automatic provider, model, and host routing rules for forked workers.",
          usage:
            "fk routing [list | add <name> --provider <p> [--model <m>] [--host <h>] [--role any|worker|reviewer|supervisor] [--wiki <prefix>] [--match <pat>] [--priority <n>] | toggle <id> | delete <id>]",
        },
        (args) => {
          const sub = args[0] ?? "list";
          const rest = args.slice(1);

          if (sub === "list") {
            const rules = listRules();
            if (rules.length === 0)
              return { ok: true, output: "No routing rules configured.", data: { rules: [] } };
            const lines = rules.map(
              (r) =>
                `${r.id}  p${String(r.priority).padEnd(3)}  ${r.enabled ? "on " : "off"}  ${r.name.padEnd(22)}  role:${r.role}  ${r.wikiPrefix || "*"} -> ${r.host || "local"}:${r.provider || "(default)"}${r.model ? `/${r.model}` : ""}`,
            );
            return { ok: true, output: lines.join("\n"), data: { rules } };
          }

          if (sub === "add" && rest[0]) {
            const name = rest[0]!;
            let provider = "";
            let model = "";
            let host = "";
            let role: RoutingRoleMatch = "any";
            let wikiPrefix = "";
            let titlePattern = "";
            let priority = 100;
            for (let i = 1; i < rest.length; i++) {
              const f = rest[i]!;
              if (f === "--provider" && rest[i + 1] !== undefined) provider = rest[++i]!;
              else if (f === "--model" && rest[i + 1] !== undefined) model = rest[++i]!;
              else if (f === "--host" && rest[i + 1] !== undefined) host = rest[++i]!;
              else if (f === "--role" && rest[i + 1] !== undefined)
                role = normalizeRoleMatch(rest[++i]!);
              else if (f === "--wiki" && rest[i + 1] !== undefined) wikiPrefix = rest[++i]!;
              else if (f === "--match" && rest[i + 1] !== undefined) titlePattern = rest[++i]!;
              else if (f === "--priority" && rest[i + 1] !== undefined)
                priority = Number(rest[++i]!);
            }
            const rule = createOrUpdateRule({
              name,
              priority,
              role,
              wikiPrefix,
              titlePattern,
              provider,
              model,
              host,
            });
            return {
              ok: true,
              output: `Saved routing rule ${rule.id} (${rule.name}).`,
              data: { rule },
            };
          }

          if (sub === "toggle" && rest[0]) {
            const found = findRule(rest[0]!);
            if (!found) return { ok: false, output: `Routing rule not found: ${rest[0]}` };
            const next = found.enabled ? 0 : 1;
            db.prepare("UPDATE routing_rules SET enabled = ? WHERE id = ?").run(next, found.id);
            api.emitUpdate("routing");
            return { ok: true, output: `${next ? "Enabled" : "Disabled"} ${found.name}.` };
          }

          if (sub === "delete" && rest[0]) {
            const found = findRule(rest[0]!);
            if (!found) return { ok: false, output: `Routing rule not found: ${rest[0]}` };
            db.prepare("DELETE FROM routing_rules WHERE id = ?").run(found.id);
            api.emitUpdate("routing");
            return { ok: true, output: `Deleted ${found.name}.` };
          }

          return {
            ok: false,
            output: "Usage: fk routing [list | add <name> ... | toggle <id> | delete <id>]",
          };
        },
      );
    },
  };
}
