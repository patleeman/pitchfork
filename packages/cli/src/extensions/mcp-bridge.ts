import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

export type ExternalMcpTransport = "http" | "stdio";
export type ExternalMcpAccess = "supervisor" | "all";

export interface ExternalMcpServerRecord {
  readonly id: string;
  readonly name: string;
  readonly transport: ExternalMcpTransport;
  readonly url: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
  readonly access: ExternalMcpAccess;
  readonly enabled: boolean;
  readonly toolCount: number;
  readonly lastStatus: string;
  readonly lastError?: string;
  readonly createdAt: string;
}

interface RawServerRow {
  readonly id: string;
  readonly name: string;
  readonly transport: string;
  readonly url: string;
  readonly command: string;
  readonly args_json: string;
  readonly headers_json: string;
  readonly env_json: string;
  readonly access: string;
  readonly enabled: number;
  readonly tool_count: number;
  readonly last_status: string;
  readonly last_error: string | null;
  readonly created_at: string;
}

interface UpstreamToolDef {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

interface StdioSession {
  readonly proc: ChildProcess;
  nextId: number;
  buffer: string;
  readonly pending: Map<
    number,
    {
      readonly resolve: (val: Record<string, unknown>) => void;
      readonly reject: (err: Error) => void;
    }
  >;
  initialized: boolean;
}

const RPC_TIMEOUT_MS = 20_000;

function sanitizeSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32) || "srv"
  );
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonStringRecord(raw: string): Record<string, string> {
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object" || Array.isArray(p)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(p)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Expands `${ENV_VAR}` references at runtime so secrets stay in process env rather than SQLite. */
function expandEnvTemplates(input: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    out[k] = v.replace(/\$\{([A-Z0-9_]+)\}/gi, (_m, name: string) => process.env[name] ?? "");
  }
  return out;
}

function hydrateServer(r: RawServerRow): ExternalMcpServerRecord {
  return {
    id: r.id,
    name: r.name,
    transport: r.transport === "stdio" ? "stdio" : "http",
    url: r.url,
    command: r.command,
    args: parseJsonStringArray(r.args_json),
    headers: parseJsonStringRecord(r.headers_json),
    env: parseJsonStringRecord(r.env_json),
    access: r.access === "all" ? "all" : "supervisor",
    enabled: r.enabled === 1,
    toolCount: r.tool_count,
    lastStatus: r.last_status,
    createdAt: r.created_at,
    ...(r.last_error !== null ? { lastError: r.last_error } : {}),
  };
}

function unwrapMcpResult(rawResult: unknown): unknown {
  if (!rawResult || typeof rawResult !== "object") return rawResult;
  const obj = rawResult as Record<string, unknown>;
  if (obj["isError"] === true) {
    const content = Array.isArray(obj["content"]) ? obj["content"] : [];
    const errText = content
      .map((c) =>
        c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string"
          ? (c as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
    throw new Error(errText || "Upstream MCP tool returned an error");
  }
  if (obj["structuredContent"] !== undefined && obj["structuredContent"] !== null) {
    return obj["structuredContent"];
  }
  const content = Array.isArray(obj["content"]) ? obj["content"] : null;
  if (content && content.length === 1) {
    const first = content[0] as { type?: string; text?: string } | undefined;
    if (first?.type === "text" && typeof first.text === "string") {
      try {
        return JSON.parse(first.text);
      } catch {
        return { text: first.text };
      }
    }
  }
  return obj;
}

/**
 * Built-in `mcp` federation extension:
 * Register external MCP servers (Streamable HTTP or stdio subprocess) once on `fkd` and expose
 * their tools uniformly across Codex, Antigravity, Pi, and OpenCode through Pitchfork's single
 * capability-scoped `/mcp` endpoint (`<server>__<tool>`).
 */
export function createMcpBridgeExtension(): PitchforkExtension {
  return {
    id: "mcp",
    name: "MCP Federation",
    version: "0.1.0",
    description:
      "Register external HTTP or stdio MCP servers once and proxy tools across every harness",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("mcp");
      db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_servers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          transport TEXT NOT NULL,
          url TEXT NOT NULL DEFAULT '',
          command TEXT NOT NULL DEFAULT '',
          args_json TEXT NOT NULL DEFAULT '[]',
          headers_json TEXT NOT NULL DEFAULT '{}',
          env_json TEXT NOT NULL DEFAULT '{}',
          access TEXT NOT NULL DEFAULT 'supervisor',
          enabled INTEGER NOT NULL DEFAULT 1,
          tool_count INTEGER NOT NULL DEFAULT 0,
          last_status TEXT NOT NULL DEFAULT 'pending',
          last_error TEXT,
          created_at TEXT NOT NULL
        );
      `);

      let closed = false;
      const stdioSessions = new Map<string, StdioSession>();
      const registeredToolsByServer = new Map<string, string[]>();

      const listServers = (): ExternalMcpServerRecord[] => {
        const rows = db
          .prepare("SELECT * FROM mcp_servers ORDER BY name ASC")
          .all() as unknown as RawServerRow[];
        return rows.map(hydrateServer);
      };

      const findServer = (idOrName: string): ExternalMcpServerRecord | null => {
        const row = db
          .prepare("SELECT * FROM mcp_servers WHERE id = ? OR LOWER(name) = LOWER(?) LIMIT 1")
          .get(idOrName, idOrName) as unknown as RawServerRow | undefined;
        return row ? hydrateServer(row) : null;
      };

      const stopStdioSession = (serverId: string): void => {
        const sess = stdioSessions.get(serverId);
        if (!sess) return;
        stdioSessions.delete(serverId);
        for (const p of sess.pending.values()) {
          p.reject(new Error("MCP stdio session closed"));
        }
        sess.pending.clear();
        try {
          sess.proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      };

      const unregisterServerTools = (serverId: string): void => {
        const names = registeredToolsByServer.get(serverId) ?? [];
        for (const n of names) {
          api.unregisterTool(n);
        }
        registeredToolsByServer.delete(serverId);
      };

      const callHttpRpc = async (
        srv: ExternalMcpServerRecord,
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        const expandedHeaders = expandEnvTemplates(srv.headers);
        const res = await fetch(srv.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...expandedHeaders,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: crypto.randomBytes(4).toString("hex"),
            method,
            params,
          }),
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
        const text = await res.text();
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        // Support both plain JSON and single-event SSE (`data: {...}`) responses.
        let jsonStr = text.trim();
        if (jsonStr.startsWith("event:") || jsonStr.startsWith("data:")) {
          const dataLines = jsonStr
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice("data:".length).trim())
            .filter(Boolean);
          jsonStr = dataLines[dataLines.length - 1] ?? "{}";
        }
        const parsed = JSON.parse(jsonStr) as {
          result?: unknown;
          error?: { message?: string; code?: number };
        };
        if (parsed.error) {
          throw new Error(
            parsed.error.message ?? `MCP RPC error ${String(parsed.error.code ?? "")}`,
          );
        }
        return parsed.result;
      };

      const ensureStdioSession = async (srv: ExternalMcpServerRecord): Promise<StdioSession> => {
        const existing = stdioSessions.get(srv.id);
        if (existing && !existing.proc.killed && existing.proc.exitCode === null) {
          return existing;
        }
        stopStdioSession(srv.id);

        const proc = spawn(srv.command, [...srv.args], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...expandEnvTemplates(srv.env) },
        });
        const sess: StdioSession = {
          proc,
          nextId: 1,
          buffer: "",
          pending: new Map(),
          initialized: false,
        };
        stdioSessions.set(srv.id, sess);

        proc.stdout?.on("data", (chunk: Buffer) => {
          sess.buffer += chunk.toString("utf8");
          let nl = sess.buffer.indexOf("\n");
          while (nl >= 0) {
            const line = sess.buffer.slice(0, nl).trim();
            sess.buffer = sess.buffer.slice(nl + 1);
            if (line.startsWith("{")) {
              try {
                const msg = JSON.parse(line) as Record<string, unknown>;
                const id = typeof msg["id"] === "number" ? msg["id"] : undefined;
                if (id !== undefined && sess.pending.has(id)) {
                  const p = sess.pending.get(id)!;
                  sess.pending.delete(id);
                  p.resolve(msg);
                }
              } catch {
                // ignore non-JSON log line
              }
            }
            nl = sess.buffer.indexOf("\n");
          }
        });

        proc.on("exit", () => {
          if (stdioSessions.get(srv.id) === sess) {
            stdioSessions.delete(srv.id);
          }
          for (const p of sess.pending.values()) {
            p.reject(new Error(`MCP stdio server '${srv.name}' exited`));
          }
          sess.pending.clear();
        });

        proc.on("error", (err) => {
          for (const p of sess.pending.values()) {
            p.reject(err);
          }
          sess.pending.clear();
        });

        await callStdioRpc(sess, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "pitchfork-mcp-bridge", version: "0.1.0" },
        });
        proc.stdin?.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        sess.initialized = true;
        return sess;
      };

      const callStdioRpc = (
        sess: StdioSession,
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown> =>
        new Promise((resolve, reject) => {
          const id = sess.nextId++;
          const timer = setTimeout(() => {
            sess.pending.delete(id);
            reject(new Error(`MCP stdio timeout calling ${method}`));
          }, RPC_TIMEOUT_MS);
          timer.unref?.();

          sess.pending.set(id, {
            resolve: (msg) => {
              clearTimeout(timer);
              const err = msg["error"] as { message?: string } | undefined;
              if (err) reject(new Error(err.message ?? "Upstream stdio MCP error"));
              else resolve(msg["result"]);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });

          sess.proc.stdin?.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
            (err) => {
              if (err) {
                clearTimeout(timer);
                sess.pending.delete(id);
                reject(err);
              }
            },
          );
        });

      const callUpstream = async (
        srv: ExternalMcpServerRecord,
        method: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        if (srv.transport === "http") {
          return callHttpRpc(srv, method, params);
        }
        const sess = await ensureStdioSession(srv);
        return callStdioRpc(sess, method, params);
      };

      const syncServer = async (
        idOrName: string,
      ): Promise<{
        readonly server: ExternalMcpServerRecord;
        readonly tools: readonly string[];
      }> => {
        const srv = findServer(idOrName);
        if (!srv) throw new Error(`MCP server not found: ${idOrName}`);

        unregisterServerTools(srv.id);
        if (!srv.enabled) {
          stopStdioSession(srv.id);
          db.prepare(
            "UPDATE mcp_servers SET tool_count = 0, last_status = 'disabled', last_error = NULL WHERE id = ?",
          ).run(srv.id);
          api.emitUpdate("mcp");
          return { server: findServer(srv.id)!, tools: [] };
        }

        try {
          if (srv.transport === "http") {
            // Best-effort initialize (some stateless HTTP MCP endpoints skip it cleanly).
            await callHttpRpc(srv, "initialize", {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "pitchfork-mcp-bridge", version: "0.1.0" },
            }).catch(() => {});
          }
          const listRes = (await callUpstream(srv, "tools/list", {})) as
            | { tools?: UpstreamToolDef[] }
            | undefined;
          const upstreamTools = Array.isArray(listRes?.tools) ? listRes.tools : [];
          const prefix = sanitizeSlug(srv.name);
          const exposedNames: string[] = [];

          for (const t of upstreamTools) {
            if (!t || typeof t.name !== "string" || !t.name.trim()) continue;
            const localName = `${prefix}__${t.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
            const upstreamToolName = t.name;
            api.registerTool(
              {
                name: localName,
                description: `[${srv.name}] ${t.description ?? upstreamToolName}`,
                supervisorOnly: srv.access !== "all",
                inputSchema:
                  t.inputSchema && typeof t.inputSchema === "object"
                    ? t.inputSchema
                    : { type: "object", properties: {} },
              },
              async (_claims, args) => {
                const liveSrv = findServer(srv.id);
                if (!liveSrv || !liveSrv.enabled) {
                  throw new Error(`MCP server '${srv.name}' is disabled or removed`);
                }
                const rawResult = await callUpstream(liveSrv, "tools/call", {
                  name: upstreamToolName,
                  arguments: args,
                });
                return unwrapMcpResult(rawResult);
              },
            );
            exposedNames.push(localName);
          }

          registeredToolsByServer.set(srv.id, exposedNames);
          db.prepare(
            "UPDATE mcp_servers SET tool_count = ?, last_status = 'connected', last_error = NULL WHERE id = ?",
          ).run(exposedNames.length, srv.id);
          api.emitUpdate("mcp");
          return { server: findServer(srv.id)!, tools: exposedNames };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!closed) {
            db.prepare(
              "UPDATE mcp_servers SET tool_count = 0, last_status = 'error', last_error = ? WHERE id = ?",
            ).run(msg.slice(0, 300), srv.id);
            api.emitUpdate("mcp");
          }
          throw err;
        }
      };

      const upsertServer = (input: {
        readonly name: string;
        readonly transport: ExternalMcpTransport;
        readonly url?: string;
        readonly command?: string;
        readonly args?: readonly string[];
        readonly headers?: Readonly<Record<string, string>>;
        readonly env?: Readonly<Record<string, string>>;
        readonly access?: ExternalMcpAccess;
      }): ExternalMcpServerRecord => {
        const name = sanitizeSlug(input.name);
        if (!name) throw new Error("Server name is required");
        const transport: ExternalMcpTransport = input.transport === "stdio" ? "stdio" : "http";
        const url = (input.url ?? "").trim();
        const command = (input.command ?? "").trim();
        if (transport === "http" && !/^https?:\/\//i.test(url)) {
          throw new Error("HTTP MCP server requires an http:// or https:// url");
        }
        if (transport === "stdio" && !command) {
          throw new Error("stdio MCP server requires a command");
        }
        const access: ExternalMcpAccess = input.access === "all" ? "all" : "supervisor";
        const argsJson = JSON.stringify(input.args ?? []);
        const headersJson = JSON.stringify(input.headers ?? {});
        const envJson = JSON.stringify(input.env ?? {});

        const existing = findServer(name);
        if (existing) {
          stopStdioSession(existing.id);
          db.prepare(
            `UPDATE mcp_servers
             SET transport = ?, url = ?, command = ?, args_json = ?, headers_json = ?, env_json = ?, access = ?, enabled = 1, last_status = 'pending', last_error = NULL
             WHERE id = ?`,
          ).run(transport, url, command, argsJson, headersJson, envJson, access, existing.id);
          api.emitUpdate("mcp");
          return findServer(existing.id)!;
        }

        const id = `mcp_${crypto.randomBytes(5).toString("hex")}`;
        db.prepare(
          `INSERT INTO mcp_servers (id, name, transport, url, command, args_json, headers_json, env_json, access, enabled, tool_count, last_status, last_error, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'pending', NULL, ?)`,
        ).run(
          id,
          name,
          transport,
          url,
          command,
          argsJson,
          headersJson,
          envJson,
          access,
          new Date().toISOString(),
        );
        api.emitUpdate("mcp");
        return findServer(id)!;
      };

      api.registerService({
        async start() {
          // Best-effort sync of all enabled external MCP servers on boot.
          for (const srv of listServers()) {
            if (!srv.enabled) continue;
            await syncServer(srv.id).catch(() => {});
          }
        },
        stop() {
          closed = true;
          for (const id of Array.from(stdioSessions.keys())) {
            stopStdioSession(id);
          }
          for (const id of Array.from(registeredToolsByServer.keys())) {
            unregisterServerTools(id);
          }
        },
      });

      // 1. Supervisor MCP tools
      api.registerTool(
        {
          name: "mcp_servers_list",
          description: "List federated external MCP servers and their proxied tool names.",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => ({
          servers: listServers().map((s) => ({
            ...s,
            proxiedTools: registeredToolsByServer.get(s.id) ?? [],
          })),
        }),
      );

      api.registerTool(
        {
          name: "mcp_servers_add",
          description:
            "Register an external HTTP or stdio MCP server on fkd and immediately expose its tools (<name>__<tool>) to harnesses.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["name", "transport"],
            properties: {
              name: { type: "string" },
              transport: { type: "string", enum: ["http", "stdio"] },
              url: { type: "string" },
              command: { type: "string" },
              args: { type: "array", items: { type: "string" } },
              headers: { type: "object" },
              env: { type: "object" },
              access: { type: "string", enum: ["supervisor", "all"] },
            },
          },
        },
        async (_claims, args) => {
          const srv = upsertServer({
            name: String(args["name"] ?? ""),
            transport: args["transport"] === "stdio" ? "stdio" : "http",
            ...(typeof args["url"] === "string" ? { url: args["url"] } : {}),
            ...(typeof args["command"] === "string" ? { command: args["command"] } : {}),
            ...(Array.isArray(args["args"])
              ? { args: args["args"].filter((a): a is string => typeof a === "string") }
              : {}),
            ...(args["headers"] && typeof args["headers"] === "object"
              ? { headers: parseJsonStringRecord(JSON.stringify(args["headers"])) }
              : {}),
            ...(args["env"] && typeof args["env"] === "object"
              ? { env: parseJsonStringRecord(JSON.stringify(args["env"])) }
              : {}),
            access: args["access"] === "all" ? "all" : "supervisor",
          });
          return syncServer(srv.id);
        },
      );

      api.registerTool(
        {
          name: "mcp_servers_sync",
          description: "Re-sync tool definitions from one (or all) federated external MCP servers.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
          },
        },
        async (_claims, args) => {
          const target =
            typeof args["name"] === "string" && args["name"].trim() ? args["name"].trim() : null;
          if (target) return syncServer(target);
          const results = [];
          for (const srv of listServers()) {
            try {
              results.push(await syncServer(srv.id));
            } catch (err) {
              results.push({
                server: findServer(srv.id),
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          return { synced: results };
        },
      );

      api.registerTool(
        {
          name: "mcp_servers_remove",
          description: "Unregister and disconnect an external MCP server by ID or name.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          },
        },
        (_claims, args) => {
          const srv = findServer(String(args["id"] ?? ""));
          if (!srv) return { removed: false };
          unregisterServerTools(srv.id);
          stopStdioSession(srv.id);
          db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(srv.id);
          api.emitUpdate("mcp");
          return { removed: true, id: srv.id, name: srv.name };
        },
      );

      // 2. Declarative View + Actions (`Ctrl+E`, `/ext mcp`)
      api.registerView(
        {
          id: "mcp",
          title: "MCP Servers",
          description: "Federated external HTTP and stdio MCP servers shared across every harness",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const servers = listServers();
          const totalTools = servers.reduce((acc, s) => acc + s.toolCount, 0);
          const items: ExtensionViewItem[] = servers.map((s) => {
            const tools = registeredToolsByServer.get(s.id) ?? [];
            const endpoint =
              s.transport === "http"
                ? s.url
                : `${s.command}${s.args.length > 0 ? ` ${s.args.join(" ")}` : ""}`;
            return {
              id: s.id,
              label: s.name,
              badge: `${s.lastStatus} · ${s.toolCount} tool(s)`,
              description: `${s.transport} · access:${s.access} · ${endpoint}`,
              detailMarkdown: [
                `- **Transport**: \`${s.transport}\` (\`${endpoint}\`)`,
                `- **Access**: \`${s.access}\` (${s.access === "all" ? "supervisors + workers" : "supervisors only"})`,
                `- **Status**: ${s.lastStatus} (${s.toolCount} proxied tool(s))`,
                ...(s.lastError ? [`- **Last error**: ${s.lastError}`] : []),
                ...(tools.length > 0
                  ? ["", "**Proxied tools**:", ...tools.map((t) => `- \`${t}\``)]
                  : []),
              ].join("\n"),
              actions: [
                {
                  id: "sync",
                  label: "Sync tools",
                  key: "s",
                  style: "primary",
                  payload: { id: s.id },
                },
                {
                  id: "toggle",
                  label: s.enabled ? "Disable" : "Enable",
                  key: "t",
                  payload: { id: s.id },
                },
                {
                  id: "delete",
                  label: "Remove",
                  key: "d",
                  style: "danger",
                  confirm: `Remove MCP server '${s.name}'?`,
                  payload: { id: s.id },
                },
              ],
            };
          });

          return {
            kind: "list_detail",
            title: "MCP Servers",
            summary: `${servers.length} server(s) · ${totalTools} federated tool(s) across all harnesses`,
            emptyMessage:
              "No external MCP servers registered yet. Press [n] to connect an HTTP or stdio MCP server once for every harness.",
            items,
            globalActions: [
              {
                id: "add",
                label: "Add server",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "name",
                    label: "Server name",
                    kind: "text",
                    required: true,
                    placeholder: "notes",
                  },
                  {
                    name: "transport",
                    label: "Transport",
                    kind: "select",
                    options: ["http", "stdio"],
                    defaultValue: "http",
                  },
                  {
                    name: "url",
                    label: "HTTP URL (if http)",
                    kind: "text",
                    placeholder: "http://127.0.0.1:4100/mcp",
                  },
                  {
                    name: "command",
                    label: "Command (if stdio)",
                    kind: "text",
                    placeholder: "npx",
                  },
                  {
                    name: "args",
                    label: "Args (space-separated)",
                    kind: "text",
                    placeholder: "-y @modelcontextprotocol/server-...",
                  },
                  {
                    name: "access",
                    label: "Role access",
                    kind: "select",
                    options: ["supervisor", "all"],
                    defaultValue: "supervisor",
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("add", async (payload) => {
        const rawArgs =
          typeof payload["args"] === "string"
            ? payload["args"].trim().split(/\s+/).filter(Boolean)
            : [];
        const srv = upsertServer({
          name: String(payload["name"] ?? ""),
          transport: payload["transport"] === "stdio" ? "stdio" : "http",
          ...(typeof payload["url"] === "string" ? { url: payload["url"] } : {}),
          ...(typeof payload["command"] === "string" ? { command: payload["command"] } : {}),
          ...(rawArgs.length > 0 ? { args: rawArgs } : {}),
          access: payload["access"] === "all" ? "all" : "supervisor",
        });
        try {
          const synced = await syncServer(srv.id);
          return {
            ok: true,
            message: `Connected '${srv.name}' (${synced.tools.length} tool(s) federated).`,
            data: synced,
            refresh: true,
          };
        } catch (err) {
          return {
            ok: false,
            message: `Saved '${srv.name}', but sync failed: ${err instanceof Error ? err.message : String(err)}`,
            refresh: true,
          };
        }
      });

      api.registerAction("sync", async (payload) => {
        const synced = await syncServer(String(payload["id"] ?? ""));
        return {
          ok: true,
          message: `Synced '${synced.server.name}' (${synced.tools.length} tool(s)).`,
          data: synced,
          refresh: true,
        };
      });

      api.registerAction("toggle", async (payload) => {
        const srv = findServer(String(payload["id"] ?? ""));
        if (!srv) return { ok: false, message: "Server not found.", refresh: false };
        const next = srv.enabled ? 0 : 1;
        db.prepare("UPDATE mcp_servers SET enabled = ? WHERE id = ?").run(next, srv.id);
        await syncServer(srv.id).catch(() => {});
        return {
          ok: true,
          message: `${next ? "Enabled" : "Disabled"} '${srv.name}'.`,
          refresh: true,
        };
      });

      api.registerAction("delete", (payload) => {
        const srv = findServer(String(payload["id"] ?? ""));
        if (!srv) return { ok: false, message: "Server not found.", refresh: false };
        unregisterServerTools(srv.id);
        stopStdioSession(srv.id);
        db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(srv.id);
        api.emitUpdate("mcp");
        return { ok: true, message: `Removed MCP server '${srv.name}'.`, refresh: true };
      });

      // 3. CLI command (`fk mcp-servers ...`, avoiding collision with `fk mcp call`)
      api.registerCommand(
        {
          name: "mcp-servers",
          description: "Register, sync, or remove federated external MCP servers on fkd.",
          usage:
            "fk mcp-servers [list | add <name> (--url <http-url> | --cmd <bin> [--arg <a>...]) [--access supervisor|all] [--header K=V] | sync [name] | remove <name>]",
        },
        async (args) => {
          const sub = args[0] ?? "list";
          const rest = args.slice(1);

          if (sub === "list") {
            const servers = listServers();
            if (servers.length === 0)
              return {
                ok: true,
                output: "No external MCP servers registered.",
                data: { servers: [] },
              };
            const lines = servers.map(
              (s) =>
                `${s.name.padEnd(18)}  ${s.transport.padEnd(5)}  ${s.lastStatus.padEnd(9)}  ${String(s.toolCount).padStart(2)} tools  access:${s.access}  ${s.url || s.command}`,
            );
            return { ok: true, output: lines.join("\n"), data: { servers } };
          }

          if (sub === "add" && rest[0]) {
            const name = rest[0]!;
            let url = "";
            let command = "";
            const cmdArgs: string[] = [];
            const headers: Record<string, string> = {};
            let access: ExternalMcpAccess = "supervisor";
            for (let i = 1; i < rest.length; i++) {
              const f = rest[i]!;
              if (f === "--url" && rest[i + 1]) url = rest[++i]!;
              else if ((f === "--cmd" || f === "--command") && rest[i + 1]) command = rest[++i]!;
              else if (f === "--arg" && rest[i + 1] !== undefined) cmdArgs.push(rest[++i]!);
              else if (f === "--access" && rest[i + 1])
                access = rest[++i]! === "all" ? "all" : "supervisor";
              else if (f === "--header" && rest[i + 1]) {
                const pair = rest[++i]!;
                const eq = pair.indexOf("=");
                if (eq > 0) headers[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
              }
            }
            const transport: ExternalMcpTransport = command ? "stdio" : "http";
            const srv = upsertServer({
              name,
              transport,
              url,
              command,
              args: cmdArgs,
              headers,
              access,
            });
            const synced = await syncServer(srv.id);
            return {
              ok: true,
              output: `Federated '${srv.name}' (${synced.tools.length} tool(s)): ${synced.tools.join(", ") || "(none)"}`,
              data: synced,
            };
          }

          if (sub === "sync") {
            if (rest[0]) {
              const synced = await syncServer(rest[0]!);
              return {
                ok: true,
                output: `Synced '${synced.server.name}': ${synced.tools.length} tool(s).`,
                data: synced,
              };
            }
            const list = listServers();
            for (const s of list) {
              await syncServer(s.id).catch(() => {});
            }
            return { ok: true, output: `Synced ${list.length} server(s).` };
          }

          if (sub === "remove" && rest[0]) {
            const srv = findServer(rest[0]!);
            if (!srv) return { ok: false, output: `Server not found: ${rest[0]}` };
            unregisterServerTools(srv.id);
            stopStdioSession(srv.id);
            db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(srv.id);
            api.emitUpdate("mcp");
            return { ok: true, output: `Removed MCP server '${srv.name}'.` };
          }

          return {
            ok: false,
            output: "Usage: fk mcp-servers [list | add <name> ... | sync [name] | remove <name>]",
          };
        },
      );
    },
  };
}
