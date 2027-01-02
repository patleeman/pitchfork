import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionViewItem, ExtensionViewPayload, OwnerId } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface AccountRow {
  id: string;
  provider: string;
  priority: number;
  enabled: number;
  cooldown_until: number;
  failure_count: number;
  last_error: string | null;
  created_at: string;
}

/**
 * Built-in `account-pool` extension:
 * Rotates provider credential profiles (env overrides stored in a `0600` vault) across
 * accounts when one hits a rate limit, using `turn.before_dispatch` and `turn.after_finish`.
 */
export function createAccountPoolExtension(): PitchforkExtension {
  return {
    id: "account-pool",
    name: "Account Pool",
    version: "0.1.0",
    description: "Pool multiple provider accounts and rotate automatically on rate limits.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("account-pool");
      db.exec(`
        CREATE TABLE IF NOT EXISTS pool_accounts (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 100,
          enabled INTEGER NOT NULL DEFAULT 1,
          cooldown_until INTEGER NOT NULL DEFAULT 0,
          failure_count INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL
        );
      `);

      const envVaultPath = path.join(api.dataDir, "accounts-env.json");
      const activeAccountByOwner = new Map<OwnerId, string>();

      const readEnvVault = (): Record<string, Record<string, string>> => {
        if (!fs.existsSync(envVaultPath)) return {};
        try {
          const parsed = JSON.parse(fs.readFileSync(envVaultPath, "utf8")) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, Record<string, string>>;
          }
        } catch {
          // ignore
        }
        return {};
      };

      const writeEnvVault = (vault: Record<string, Record<string, string>>): void => {
        const dir = path.dirname(envVaultPath);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        if (fs.existsSync(envVaultPath) && fs.lstatSync(envVaultPath).isSymbolicLink()) {
          throw new Error(`Refusing to write account vault to symlink path: ${envVaultPath}`);
        }
        const nonce = crypto.randomBytes(8).toString("hex");
        const tmpPath = path.join(
          dir,
          `.${path.basename(envVaultPath)}.${process.pid}.${nonce}.tmp`,
        );
        const content = `${JSON.stringify(vault, null, 2)}\n`;
        let fd: number | undefined;
        try {
          fd = fs.openSync(tmpPath, "wx", 0o600);
          fs.writeFileSync(fd, content, { encoding: "utf8" });
          fs.fchmodSync(fd, 0o600);
          fs.closeSync(fd);
          fd = undefined;
          fs.renameSync(tmpPath, envVaultPath);
          fs.chmodSync(envVaultPath, 0o600);
        } catch (err) {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch (closeErr) {
              if ((closeErr as NodeJS.ErrnoException)?.code !== "EBADF") {
                console.warn(
                  `[account-pool] Failed closing temp vault fd for ${envVaultPath}: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
                );
              }
            }
          }
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
              console.warn(
                `[account-pool] Failed removing temp vault ${tmpPath}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
              );
            }
          }
          throw err;
        }
      };

      const pickHealthyAccount = (provider: string, excludeId?: string): AccountRow | undefined => {
        const now = Date.now();
        const rows = db
          .prepare(
            `SELECT * FROM pool_accounts
             WHERE provider = ? AND enabled = 1 AND cooldown_until <= ?
             ORDER BY priority ASC, failure_count ASC, id ASC`,
          )
          .all(provider, now) as unknown as AccountRow[];
        return rows.find((r) => r.id !== excludeId);
      };

      const upsertAccount = (input: {
        id: string;
        provider: string;
        env: Record<string, string>;
        priority?: number;
      }): string => {
        const id = input.id
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-");
        if (!id) throw new Error("account id is required");
        const provider = input.provider.trim();
        if (!provider) throw new Error("provider is required");
        const priority = Math.floor(input.priority ?? 100);
        const vault = readEnvVault();
        vault[id] = input.env;
        writeEnvVault(vault);

        db.prepare(
          `INSERT INTO pool_accounts (id, provider, priority, enabled, cooldown_until, failure_count, last_error, created_at)
           VALUES (?, ?, ?, 1, 0, 0, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET
             provider = excluded.provider,
             priority = excluded.priority,
             enabled = 1,
             cooldown_until = 0`,
        ).run(id, provider, priority, new Date().toISOString());
        api.emitUpdate("main");
        return id;
      };

      // Inject selected healthy account envVars before turn dispatch.
      api.onHook("turn.before_dispatch", (ctx) => {
        const account = pickHealthyAccount(ctx.provider);
        if (!account) return { action: "proceed" };
        const vault = readEnvVault();
        const envVars = vault[account.id];
        activeAccountByOwner.set(ctx.ownerId, account.id);
        if (!envVars || Object.keys(envVars).length === 0) return { action: "proceed" };
        return {
          action: "proceed",
          options: { envVars },
        };
      });

      // On rate-limit failure, cool down the failing account and fail over to the next healthy one.
      api.onHook("turn.after_finish", (ctx) => {
        const usedId = activeAccountByOwner.get(ctx.ownerId);
        activeAccountByOwner.delete(ctx.ownerId);
        if (!usedId || ctx.status !== "failed" || ctx.errorCategory !== "rate_limit") return;

        const cooldownMs = 5 * 60_000;
        db.prepare(
          `UPDATE pool_accounts
           SET cooldown_until = ?, failure_count = failure_count + 1, last_error = ?
           WHERE id = ?`,
        ).run(Date.now() + cooldownMs, (ctx.error ?? "rate limited").slice(0, 300), usedId);
        api.emitUpdate("main");

        const fallback = pickHealthyAccount(ctx.provider, usedId);
        if (!fallback) return;
        const vault = readEnvVault();
        const envVars = vault[fallback.id] ?? {};
        activeAccountByOwner.set(ctx.ownerId, fallback.id);
        return {
          action: "retry",
          delayMs: 250,
          reason: `account failover ${usedId} -> ${fallback.id}`,
          envVars,
        };
      });

      api.registerTool(
        {
          name: "accounts_list",
          description:
            "List pooled provider accounts and cooldown health (credential values are hidden).",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => {
          const rows = db
            .prepare("SELECT * FROM pool_accounts ORDER BY provider ASC, priority ASC, id ASC")
            .all() as unknown as AccountRow[];
          const vault = readEnvVault();
          const now = Date.now();
          return {
            accounts: rows.map((r) => ({
              id: r.id,
              provider: r.provider,
              priority: r.priority,
              enabled: r.enabled === 1,
              inCooldown: r.cooldown_until > now,
              ...(r.cooldown_until > now
                ? { cooldownUntil: new Date(r.cooldown_until).toISOString() }
                : {}),
              failureCount: r.failure_count,
              envKeys: Object.keys(vault[r.id] ?? {}),
            })),
          };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Account Pool",
          description: "Pooled provider credential profiles with automatic rate-limit failover",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const rows = db
            .prepare("SELECT * FROM pool_accounts ORDER BY provider ASC, priority ASC, id ASC")
            .all() as unknown as AccountRow[];
          const vault = readEnvVault();
          const now = Date.now();
          const items: ExtensionViewItem[] = rows.map((r) => {
            const cooling = r.cooldown_until > now;
            return {
              id: r.id,
              label: `${r.id} (${r.provider})`,
              badge: !r.enabled ? "disabled" : cooling ? "cooldown" : `p${r.priority}`,
              description: `keys: ${Object.keys(vault[r.id] ?? {}).join(", ") || "(none)"}`,
              detailMarkdown: [
                `## Account: ${r.id}`,
                `- Provider: \`${r.provider}\``,
                `- Priority: ${r.priority}`,
                `- Enabled: \`${r.enabled === 1}\``,
                `- Cooldown: ${cooling ? `until ${new Date(r.cooldown_until).toISOString()}` : "healthy"}`,
                `- Failures: ${r.failure_count}`,
                `- Env keys: ${Object.keys(vault[r.id] ?? {}).join(", ") || "(none)"}`,
                ...(r.last_error ? [`- Last error: ${r.last_error}`] : []),
              ].join("\n"),
              actions: [
                ...(cooling
                  ? [
                      {
                        id: "reset_cooldown",
                        label: "Clear Cooldown",
                        key: "r",
                        style: "primary" as const,
                        payload: { id: r.id },
                      },
                    ]
                  : []),
                {
                  id: "delete",
                  label: "Remove",
                  key: "d",
                  style: "danger",
                  confirm: `Remove pooled account '${r.id}'?`,
                  payload: { id: r.id },
                },
              ],
            };
          });
          return {
            kind: "list_detail",
            title: "Provider Account Pool",
            summary: `${rows.filter((r) => r.enabled === 1 && r.cooldown_until <= now).length}/${rows.length} healthy`,
            emptyMessage:
              "No pooled accounts configured. Use `fk accounts add <id> <provider> KEY=VALUE`.",
            items,
          };
        },
      );

      api.registerAction("reset_cooldown", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare(
          "UPDATE pool_accounts SET cooldown_until = 0, last_error = NULL WHERE id = ?",
        ).run(id);
        api.emitUpdate("main");
        return { ok: true, message: `Cleared cooldown for '${id}'.`, refresh: true };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare("DELETE FROM pool_accounts WHERE id = ?").run(id);
        const vault = readEnvVault();
        delete vault[id];
        writeEnvVault(vault);
        api.emitUpdate("main");
        return { ok: true, message: `Removed account '${id}'.`, refresh: true };
      });

      api.registerCommand(
        {
          name: "accounts",
          description: "Manage pooled provider accounts for automatic rate-limit failover",
          usage:
            "fk accounts [list | add <id> <provider> KEY=VALUE [KEY2=VAL2...] [--priority N] | remove <id> | reset <id>]",
        },
        (args) => {
          const sub = args[0] ?? "list";
          if (sub === "add" && args[1] && args[2]) {
            const id = args[1]!;
            const provider = args[2]!;
            const env: Record<string, string> = {};
            let priority = 100;
            for (let i = 3; i < args.length; i++) {
              const token = args[i]!;
              if (token === "--priority" && args[i + 1]) {
                priority = Number(args[++i]);
              } else if (token.includes("=")) {
                const eq = token.indexOf("=");
                env[token.slice(0, eq)] = token.slice(eq + 1);
              }
            }
            const cleanId = upsertAccount({ id, provider, env, priority });
            return {
              ok: true,
              output: `Added pooled account '${cleanId}' for '${provider}' (${Object.keys(env).length} env key(s)).`,
            };
          }
          if (sub === "remove" && args[1]) {
            db.prepare("DELETE FROM pool_accounts WHERE id = ?").run(args[1]!);
            const vault = readEnvVault();
            delete vault[args[1]!];
            writeEnvVault(vault);
            api.emitUpdate("main");
            return { ok: true, output: `Removed account '${args[1]}'.` };
          }
          if (sub === "reset" && args[1]) {
            db.prepare(
              "UPDATE pool_accounts SET cooldown_until = 0, last_error = NULL WHERE id = ?",
            ).run(args[1]!);
            api.emitUpdate("main");
            return { ok: true, output: `Cleared cooldown for '${args[1]}'.` };
          }
          const rows = db
            .prepare("SELECT * FROM pool_accounts ORDER BY provider ASC, priority ASC")
            .all() as unknown as AccountRow[];
          if (rows.length === 0) return { ok: true, output: "No pooled accounts configured." };
          const now = Date.now();
          return {
            ok: true,
            output: rows
              .map(
                (r) =>
                  `${r.id}  ${r.provider}  p=${r.priority}  ${r.cooldown_until > now ? "cooldown" : "healthy"}  fails=${r.failure_count}`,
              )
              .join("\n"),
          };
        },
      );
    },
  };
}
