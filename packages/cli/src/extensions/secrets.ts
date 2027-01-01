import fs from "node:fs";
import path from "node:path";
import type { ExtensionInboxItem, ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface SecretMetaRow {
  name: string;
  description: string;
  env_file: string | null;
  inject_threads: number;
  status: "pending" | "fulfilled";
  created_at: string;
  updated_at: string;
}

const VALID_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

function formatEnvValue(val: string): string {
  if (/^[a-zA-Z0-9_./:@+-]+$/.test(val)) return val;
  return JSON.stringify(val);
}

function reconcileDotenv(envFilePath: string, key: string, value: string): void {
  const resolved = path.resolve(envFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  let lines: string[] = [];
  if (fs.existsSync(resolved)) {
    lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
  }
  const formatted = `${key}=${formatEnvValue(value)}`;
  let replaced = false;
  const out = lines.map((line) => {
    if (line.startsWith(`${key}=`) || line.startsWith(`export ${key}=`)) {
      replaced = true;
      return formatted;
    }
    return line;
  });
  if (!replaced) {
    if (out.length > 0 && out[out.length - 1] === "") {
      out.splice(out.length - 1, 0, formatted);
    } else {
      out.push(formatted);
    }
  }
  const content = out.join("\n").replace(/\n*$/, "\n");
  fs.writeFileSync(resolved, content, { encoding: "utf8", mode: 0o600 });
}

/**
 * Built-in `secrets` extension:
 * Securely collects credentials from the user (via Inbox, TUI, or CLI) without
 * ever exposing secret values to agents, transcripts, or the ledger. Reconciles values
 * into `.env` files (`0600`) and optionally injects them into child thread subprocesses
 * via `thread.before_fork` and `hydration.extend`.
 */
export function createSecretsExtension(): PitchforkExtension {
  return {
    id: "secrets",
    name: "Secrets",
    version: "0.1.0",
    description:
      "Collect credentials securely into dotenv files or worker environments without exposing values to agents.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("secrets");
      db.exec(`
        CREATE TABLE IF NOT EXISTS secret_entries (
          name TEXT PRIMARY KEY,
          description TEXT NOT NULL DEFAULT '',
          env_file TEXT,
          inject_threads INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      const vaultPath = path.join(api.dataDir, "vault.json");

      const readVault = (): Record<string, string> => {
        if (!fs.existsSync(vaultPath)) return {};
        try {
          const parsed = JSON.parse(fs.readFileSync(vaultPath, "utf8")) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, string>;
          }
        } catch {
          // corrupt vault ignored
        }
        return {};
      };

      const writeVault = (vault: Record<string, string>): void => {
        fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
        fs.writeFileSync(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      };

      const setSecretValue = (
        rawName: string,
        value: string,
        opts?: {
          readonly description?: string;
          readonly envFile?: string;
          readonly injectThreads?: boolean;
        },
      ): SecretMetaRow => {
        const name = rawName.trim().toUpperCase();
        if (!VALID_KEY_RE.test(name)) {
          throw new Error(`Invalid secret name '${rawName}' (must match ^[A-Z][A-Z0-9_]{0,63}$)`);
        }
        const existing = db.prepare("SELECT * FROM secret_entries WHERE name = ?").get(name) as
          | SecretMetaRow
          | undefined;
        const envFile =
          opts?.envFile !== undefined ? opts.envFile.trim() || null : (existing?.env_file ?? null);
        const description = opts?.description ?? existing?.description ?? "";
        const injectThreads =
          opts?.injectThreads !== undefined
            ? opts.injectThreads
              ? 1
              : 0
            : (existing?.inject_threads ?? 0);
        const now = new Date().toISOString();

        const vault = readVault();
        vault[name] = value;
        writeVault(vault);

        if (envFile) {
          reconcileDotenv(envFile, name, value);
        }

        db.prepare(
          `INSERT INTO secret_entries (name, description, env_file, inject_threads, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'fulfilled', ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             description = excluded.description,
             env_file = excluded.env_file,
             inject_threads = excluded.inject_threads,
             status = 'fulfilled',
             updated_at = excluded.updated_at`,
        ).run(name, description, envFile, injectThreads, existing?.created_at ?? now, now);

        api.emitUpdate("main");
        return db
          .prepare("SELECT * FROM secret_entries WHERE name = ?")
          .get(name) as unknown as SecretMetaRow;
      };

      const deleteSecret = (rawName: string): boolean => {
        const name = rawName.trim().toUpperCase();
        const vault = readVault();
        delete vault[name];
        writeVault(vault);
        const info = db.prepare("DELETE FROM secret_entries WHERE name = ?").run(name);
        api.emitUpdate("main");
        return Number(info.changes ?? 0) > 0;
      };

      const collectInjectedEnv = (): Record<string, string> => {
        const rows = db
          .prepare(
            "SELECT name FROM secret_entries WHERE status = 'fulfilled' AND inject_threads = 1",
          )
          .all() as unknown as { name: string }[];
        if (rows.length === 0) return {};
        const vault = readVault();
        const env: Record<string, string> = {};
        for (const r of rows) {
          if (typeof vault[r.name] === "string") {
            env[r.name] = vault[r.name]!;
          }
        }
        return env;
      };

      // Inject opted-in secrets into child subprocesses (never into prompts or ledger).
      api.onHook("thread.before_fork", () => {
        const envVars = collectInjectedEnv();
        if (Object.keys(envVars).length === 0) return;
        return { action: "proceed", overrides: { envVars } };
      });

      api.onHook("hydration.extend", () => {
        const envVars = collectInjectedEnv();
        if (Object.keys(envVars).length === 0) return;
        return { envVars };
      });

      // Surface pending credential requests in Unified Inbox.
      api.registerInboxProvider(
        (): ExtensionInboxItem[] => {
          const pending = db
            .prepare(
              "SELECT * FROM secret_entries WHERE status = 'pending' ORDER BY created_at DESC",
            )
            .all() as unknown as SecretMetaRow[];
          return pending.map((r) => ({
            id: `secret:${r.name}`,
            extensionId: "secrets",
            severity: "urgent",
            category: "secret_request",
            title: `Secret requested: ${r.name}`,
            body: [
              r.description || "An agent requested this credential.",
              ...(r.env_file ? [`Target dotenv file: ${r.env_file}`] : []),
              `Or set via CLI: fk secrets set ${r.name} <value>`,
            ].join("\n"),
            refId: r.name,
            timestamp: r.updated_at,
            actions: [
              {
                id: "provide",
                label: "Provide Value",
                key: "p",
                style: "primary",
                payload: { name: r.name, expectedRequest: r.updated_at },
                fields: [
                  {
                    name: "value",
                    label: `Value for ${r.name}`,
                    kind: "secret",
                    required: true,
                    placeholder: "Paste credential (stored securely, never shown to agent)...",
                  },
                ],
              },
              {
                id: "delete",
                label: "Dismiss",
                key: "d",
                style: "danger",
                payload: { name: r.name, expectedRequest: r.updated_at },
              },
            ],
          }));
        },
        { complete: true },
      );

      api.registerTool(
        {
          name: "secrets_request",
          description:
            "Request a credential from the user without exposing its value to the agent. The user provides it via Inbox or CLI and Pitchfork writes it to the target dotenv file or thread environment.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["name", "description"],
            properties: {
              name: {
                type: "string",
                description: "Environment variable name (for example STRIPE_API_KEY).",
              },
              description: { type: "string", description: "Why this credential is needed." },
              env_file: {
                type: "string",
                description: "Optional dotenv file path to write on fulfillment.",
              },
              inject_threads: {
                type: "boolean",
                description: "When true, inject into worker process envVars automatically.",
              },
            },
          },
        },
        (_claims, args) => {
          const name = String(args["name"] ?? "")
            .trim()
            .toUpperCase();
          if (!VALID_KEY_RE.test(name)) {
            throw new Error(`Invalid secret name '${name}' (must match ^[A-Z][A-Z0-9_]{0,63}$)`);
          }
          const description = String(args["description"] ?? "").trim();
          const envFile =
            typeof args["env_file"] === "string" && args["env_file"].trim()
              ? path.resolve(args["env_file"].trim())
              : null;
          const injectThreads = args["inject_threads"] === true ? 1 : 0;
          const vault = readVault();
          const alreadySet = typeof vault[name] === "string" && vault[name]!.length > 0;
          const now = new Date().toISOString();

          if (alreadySet && envFile) {
            reconcileDotenv(envFile, name, vault[name]!);
          }

          db.prepare(
            `INSERT INTO secret_entries (name, description, env_file, inject_threads, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(name) DO UPDATE SET
               description = excluded.description,
               env_file = COALESCE(excluded.env_file, secret_entries.env_file),
               inject_threads = MAX(secret_entries.inject_threads, excluded.inject_threads),
               status = CASE WHEN ? = 1 THEN 'fulfilled' ELSE secret_entries.status END,
               updated_at = excluded.updated_at`,
          ).run(
            name,
            description,
            envFile,
            injectThreads,
            alreadySet ? "fulfilled" : "pending",
            now,
            now,
            alreadySet ? 1 : 0,
          );

          api.emitUpdate("main");
          return {
            name,
            status: alreadySet ? "fulfilled" : "pending",
            reconciledEnvFile: alreadySet && envFile ? envFile : null,
            note: alreadySet
              ? "Secret was already present in vault and reconciled without exposing its value."
              : "Credential request added to user Inbox. Never ask the user to paste secrets directly into chat.",
          };
        },
      );

      api.registerTool(
        {
          name: "secrets_list",
          description: "List known secret names and status (values are NEVER returned).",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => {
          const rows = db
            .prepare("SELECT * FROM secret_entries ORDER BY status DESC, name ASC")
            .all() as unknown as SecretMetaRow[];
          const vault = readVault();
          return {
            secrets: rows.map((r) => ({
              name: r.name,
              description: r.description,
              configured: typeof vault[r.name] === "string" && vault[r.name]!.length > 0,
              status: r.status,
              envFile: r.env_file,
              injectThreads: r.inject_threads === 1,
              updatedAt: r.updated_at,
            })),
          };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Secrets",
          description: "Secure credential requests, dotenv reconciliation, and env injection",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const rows = db
            .prepare("SELECT * FROM secret_entries ORDER BY status DESC, name ASC")
            .all() as unknown as SecretMetaRow[];
          const vault = readVault();
          const items: ExtensionViewItem[] = rows.map((r) => {
            const set = typeof vault[r.name] === "string" && vault[r.name]!.length > 0;
            return {
              id: r.name,
              label: r.name,
              badge: set ? "set" : "pending",
              description: r.description || (r.env_file ?? "vault only"),
              detailMarkdown: [
                `## ${r.name}`,
                `- Status: \`${set ? "configured (hidden)" : "pending"}\``,
                `- Description: ${r.description || "(none)"}`,
                `- Dotenv file: \`${r.env_file ?? "(none)"}\``,
                `- Inject into threads: \`${r.inject_threads === 1}\``,
                `- Updated: ${r.updated_at}`,
              ].join("\n"),
              actions: [
                {
                  id: "provide",
                  label: set ? "Rotate Value" : "Set Value",
                  key: "p",
                  style: "primary",
                  payload: { name: r.name },
                  fields: [
                    { name: "value", label: "Secret value", kind: "secret", required: true },
                  ],
                },
                {
                  id: "delete",
                  label: "Delete",
                  key: "d",
                  style: "danger",
                  confirm: `Remove secret ${r.name} from vault?`,
                  payload: { name: r.name },
                },
              ],
            };
          });
          return {
            kind: "list_detail",
            title: "Secrets Vault",
            summary: `${rows.filter((r) => r.status === "pending").length} pending · ${rows.length} total (values hidden from agents)`,
            emptyMessage:
              "No secrets configured. Press [n] to add one or use `fk secrets set NAME VALUE`.",
            items,
            globalActions: [
              {
                id: "create",
                label: "Add Secret",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "name",
                    label: "Env var name",
                    kind: "text",
                    required: true,
                    placeholder: "API_TOKEN",
                  },
                  { name: "value", label: "Value", kind: "secret", required: true },
                  {
                    name: "envFile",
                    label: "Dotenv path (optional)",
                    kind: "text",
                    placeholder: "/path/to/.env",
                  },
                  {
                    name: "injectThreads",
                    label: "Inject into worker env",
                    kind: "boolean",
                    defaultValue: false,
                  },
                ],
              },
            ],
          };
        },
      );

      const staleRequest = (name: string, expected: unknown) =>
        expected !== undefined &&
        !db
          .prepare(
            "SELECT 1 FROM secret_entries WHERE name = ? AND status = 'pending' AND updated_at = ?",
          )
          .get(name, String(expected));

      api.registerAction("provide", (payload) => {
        const name = String(payload["name"] ?? "").trim();
        if (staleRequest(name, payload["expectedRequest"]))
          return { ok: false, message: "Credential request changed" };
        const value = String(payload["value"] ?? "");
        if (!name || !value) return { ok: false, message: "name and value are required" };
        setSecretValue(name, value);
        return {
          ok: true,
          message: `Stored secret ${name.toUpperCase()} securely.`,
          refresh: true,
        };
      });

      api.registerAction("create", (payload) => {
        const name = String(payload["name"] ?? "").trim();
        const value = String(payload["value"] ?? "");
        if (!name || !value) return { ok: false, message: "name and value are required" };
        setSecretValue(name, value, {
          ...(typeof payload["envFile"] === "string" && payload["envFile"].trim()
            ? { envFile: payload["envFile"].trim() }
            : {}),
          injectThreads: payload["injectThreads"] === true,
        });
        return { ok: true, message: `Saved secret ${name.toUpperCase()}.`, refresh: true };
      });

      api.registerAction("delete", (payload) => {
        const name = String(payload["name"] ?? "").trim();
        if (staleRequest(name, payload["expectedRequest"]))
          return { ok: false, message: "Credential request changed" };
        if (!name) return { ok: false, message: "name is required" };
        deleteSecret(name);
        return { ok: true, message: `Removed secret ${name.toUpperCase()}.`, refresh: true };
      });

      api.registerCommand(
        {
          name: "secrets",
          description: "Manage secure credentials and dotenv reconciliation",
          usage:
            "fk secrets [list | set <NAME> <VALUE> [--env-file <path>] [--inject] | delete <NAME>]",
        },
        (args) => {
          const sub = args[0] ?? "list";
          if (sub === "set" && args[1] && args[2] !== undefined) {
            const name = args[1]!;
            const value = args[2]!;
            let envFile: string | undefined;
            let injectThreads = false;
            for (let i = 3; i < args.length; i++) {
              if (args[i] === "--env-file" && args[i + 1]) envFile = args[++i];
              else if (args[i] === "--inject") injectThreads = true;
            }
            setSecretValue(name, value, { ...(envFile ? { envFile } : {}), injectThreads });
            return { ok: true, output: `Stored secret ${name.toUpperCase()} securely.` };
          }
          if (sub === "delete" && args[1]) {
            const ok = deleteSecret(args[1]!);
            return { ok, output: ok ? `Deleted ${args[1]!.toUpperCase()}.` : `Secret not found.` };
          }
          const rows = db
            .prepare("SELECT * FROM secret_entries ORDER BY name ASC")
            .all() as unknown as SecretMetaRow[];
          if (rows.length === 0) return { ok: true, output: "No secrets stored." };
          return {
            ok: true,
            output: rows
              .map(
                (r) =>
                  `${r.name}  [${r.status}]  inject=${r.inject_threads === 1 ? "yes" : "no"}  env=${r.env_file ?? "-"}`,
              )
              .join("\n"),
          };
        },
      );
    },
  };
}
