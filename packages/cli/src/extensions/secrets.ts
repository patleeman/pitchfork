import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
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

const FORBIDDEN_SECRET_PREFIXES = [
  "/etc/",
  "/private/etc/",
  "/proc/",
  "/sys/",
  "/dev/",
  "/boot/",
  "/sbin/",
  "/usr/",
  "/bin/",
  "/root/",
  "/System/",
  "/Library/",
  "/var/log/",
  "/var/run/",
  "/var/db/",
  "/private/var/log/",
  "/private/var/run/",
  "/private/var/db/",
];

const FORBIDDEN_HOME_SECRET_NAMES = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".bashrc",
  ".zshrc",
  ".profile",
  ".bash_profile",
  ".zprofile",
];

function writeAtomicSecureFile(
  targetPath: string,
  content: string,
  label: string,
  opts?: { readonly lockDir?: boolean },
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (opts?.lockDir) {
    fs.chmodSync(dir, 0o700);
  }
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing to write secret to symlink path: ${label}`);
  }
  const nonce = crypto.randomBytes(8).toString("hex");
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${nonce}.tmp`);
  // Exclusive creation (O_CREAT | O_EXCL via "wx") prevents pre-created temp file / symlink attacks.
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, content, { encoding: "utf8" });
    fs.fchmodSync(fd, 0o600);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        if ((closeErr as NodeJS.ErrnoException)?.code !== "EBADF") {
          console.warn(
            `[secrets] Failed closing temp file fd for ${label}: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
          );
        }
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch (unlinkErr) {
      if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(
          `[secrets] Failed removing temp file ${tmpPath}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
        );
      }
    }
    throw err;
  }
}

export function assertSafeRealDestination(candidatePath: string, originalLabel: string): void {
  if (
    FORBIDDEN_SECRET_PREFIXES.some(
      (p) => candidatePath === p.slice(0, -1) || candidatePath.startsWith(p),
    ) ||
    /(?:^|\/)\.(?:ssh|gnupg|aws|bashrc|zshrc|profile|bash_profile|zprofile)(?:\/|$)/.test(
      candidatePath,
    )
  ) {
    throw new Error(`Unsafe env_file path '${originalLabel}': forbidden destination`);
  }
  const home = os.homedir();
  if (home) {
    let realHome = home;
    try {
      realHome = fs.realpathSync(home);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(
          `[secrets] Failed resolving real home directory '${home}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    for (const name of FORBIDDEN_HOME_SECRET_NAMES) {
      const blocked = path.join(realHome, name);
      if (candidatePath === blocked || candidatePath.startsWith(`${blocked}${path.sep}`)) {
        throw new Error(`Unsafe env_file path '${originalLabel}': forbidden destination`);
      }
    }
  }
}

function resolveNearestExistingAncestor(dirPath: string): {
  readonly realAncestor: string;
  readonly suffix: string;
} {
  let cursor = path.resolve(dirPath);
  const tail: string[] = [];
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realAncestor = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return { realAncestor, suffix: tail.length > 0 ? path.join(...tail) : "" };
}

function reconcileDotenv(envFilePath: string, key: string, value: string): void {
  const resolved = path.resolve(envFilePath);
  const parent = path.dirname(resolved);
  const { realAncestor, suffix } = resolveNearestExistingAncestor(parent);
  const projectedParent = suffix ? path.join(realAncestor, suffix) : realAncestor;
  const projectedTarget = path.join(projectedParent, path.basename(resolved));
  // Fail closed BEFORE mkdirSync if a symlinked ancestor routes into a forbidden directory.
  assertSafeRealDestination(projectedTarget, envFilePath);
  fs.mkdirSync(projectedParent, { recursive: true });
  const realParent = fs.realpathSync(projectedParent);
  const realTarget = path.join(realParent, path.basename(resolved));
  assertSafeRealDestination(realTarget, envFilePath);
  // Fail closed on symlink targets to prevent symlink-based credential redirection.
  if (fs.existsSync(realTarget)) {
    const stat = fs.lstatSync(realTarget);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write secret to symlink path: ${envFilePath}`);
    }
  }
  let lines: string[] = [];
  if (fs.existsSync(realTarget)) {
    lines = fs.readFileSync(realTarget, "utf8").split(/\r?\n/);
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
  writeAtomicSecureFile(realTarget, content, envFilePath);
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
        writeAtomicSecureFile(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, vaultPath, {
          lockDir: true,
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

      // Wire runtime ask_human(kind: "secret") and POST /api/v1/attention/:id/secret directly to vault.
      api.runtime.setSecretRequestHandler((input) => {
        const name = input.name.trim().toUpperCase();
        const vault = readVault();
        const alreadyFulfilled = typeof vault[name] === "string" && vault[name]!.length > 0;
        const envFile = input.envFile ? path.resolve(input.envFile) : null;
        const injectThreads = input.injectThreads ? 1 : 0;
        const now = new Date().toISOString();

        const existing = db.prepare("SELECT * FROM secret_entries WHERE name = ?").get(name) as
          | SecretMetaRow
          | undefined;
        // Never silently copy an already-fulfilled vault secret to a brand-new caller-selected envFile!
        const allowedExistingEnv = existing?.env_file ? path.resolve(existing.env_file) : null;
        const canReconcileExisting =
          alreadyFulfilled &&
          envFile !== null &&
          allowedExistingEnv !== null &&
          envFile === allowedExistingEnv;
        if (canReconcileExisting) {
          reconcileDotenv(envFile, name, vault[name]!);
        }

        db.prepare(
          `INSERT INTO secret_entries (name, description, env_file, inject_threads, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             description = excluded.description,
             env_file = COALESCE(secret_entries.env_file, excluded.env_file),
             inject_threads = MAX(secret_entries.inject_threads, excluded.inject_threads),
             status = CASE WHEN ? = 1 THEN 'fulfilled' ELSE secret_entries.status END,
             updated_at = excluded.updated_at`,
        ).run(
          name,
          input.description,
          alreadyFulfilled ? allowedExistingEnv : envFile,
          injectThreads,
          alreadyFulfilled ? "fulfilled" : "pending",
          now,
          now,
          alreadyFulfilled ? 1 : 0,
        );
        api.emitUpdate("main");
        return {
          alreadyFulfilled,
          reconciledEnvFile: canReconcileExisting ? envFile : null,
        };
      });

      api.runtime.setSecretFulfillHandler((input) => {
        setSecretValue(input.name, input.value, {
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.envFile !== undefined ? { envFile: input.envFile } : {}),
          ...(input.injectThreads !== undefined ? { injectThreads: input.injectThreads } : {}),
        });
      });

      // One-time startup migration: copy any pending legacy secret_entries into attention_items.
      api.registerService({
        start() {
          const pending = db
            .prepare(
              "SELECT * FROM secret_entries WHERE status = 'pending' ORDER BY created_at ASC",
            )
            .all() as unknown as SecretMetaRow[];
          for (const r of pending) {
            api.runtime.createAttention({
              kind: "secret",
              source: "secrets",
              threadId: "main",
              title: `Secret requested: ${r.name}`,
              body: r.description || "An agent requested this credential.",
              secretMeta: {
                name: r.name,
                ...(r.env_file ? { envFile: r.env_file } : {}),
                injectThreads: r.inject_threads === 1,
              },
              blocking: false,
              urgent: false,
              legacyRef: `secret:${r.name}`,
            });
          }
        },
        stop() {
          api.runtime.setSecretRequestHandler(undefined);
          api.runtime.setSecretFulfillHandler(undefined);
        },
      });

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
