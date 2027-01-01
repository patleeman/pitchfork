import os from "node:os";
import type {
  ExtensionViewItem,
  ExtensionViewPayload,
  HostExecInput,
  HostExecResult,
} from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";
import type { SshHostConfig } from "../config.js";
import type { HostSyncInput, HostSyncResult } from "../host-sync.js";

export interface LiveRemoteHostEntry {
  readonly providerId: string;
  readonly hostName: string;
  readonly providerName: string;
  readonly transport: "ws";
  readonly remoteAddress: string;
  readonly connectedAt: string;
  readonly shell: boolean;
  readonly platform?: string;
  readonly arch?: string;
  disconnect(): void;
}

export interface RemoteHostTracker {
  listLive(): readonly LiveRemoteHostEntry[];
  listSsh(): Readonly<Record<string, SshHostConfig>>;
  getConnectUrlHint(): string;
  exec?(hostName: string, input: HostExecInput): Promise<HostExecResult>;
  sync?(hostName: string, input: HostSyncInput): Promise<HostSyncResult>;
  onChange(listener: () => void): () => void;
}

/**
 * Built-in `hosts` extension:
 * Tracks live outbound WebSocket `fk-runner` connections (for example a remote workstation connecting over Tailscale)
 * and configured SSH hosts, exposing a client-agnostic `hosts` view, CLI commands, and `hosts_list` / `host_exec` MCP tools.
 */
export function createHostsExtension(tracker: RemoteHostTracker): PitchforkExtension {
  return {
    id: "hosts",
    name: "Remote Hosts",
    version: "0.1.0",
    description:
      "Inspect, health-check, and run shell commands on connected remote fk-runner hosts (WebSocket and SSH).",

    setup(api: ExtensionApi) {
      const lastPingById = new Map<
        string,
        {
          readonly status: string;
          readonly version?: string;
          readonly latencyMs: number;
          readonly checkedAt: string;
        }
      >();

      const unsub = tracker.onChange(() => {
        api.emitUpdate("hosts");
      });

      api.registerService({
        start() {},
        stop() {
          unsub();
          lastPingById.clear();
        },
      });

      const buildHostSnapshot = () => {
        const live = tracker.listLive();
        const sshEntries: {
          readonly providerId: string;
          readonly hostName: string;
          readonly providerName: string;
          readonly transport: "ssh";
          readonly target: string;
        }[] = [];
        for (const [hostName, cfg] of Object.entries(tracker.listSsh())) {
          for (const p of cfg.providers) {
            sshEntries.push({
              providerId: `${hostName}:${p}`,
              hostName,
              providerName: p,
              transport: "ssh",
              target: cfg.sshTarget,
            });
          }
        }
        return { live, sshEntries };
      };

      const renderSetupCommand = (hostName = "remote-host", providersCsv = "codex,pi"): string => {
        const wsUrl = tracker.getConnectUrlHint();
        const provFlags = providersCsv
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean)
          .map((p) => `--provider ${p}`)
          .join(" ");
        return [
          `# Run on ${hostName} (outbound WebSocket over Tailscale; no inbound SSH needed on ${hostName}):`,
          `PITCHFORK_API_TOKEN="<daemon-api-token>" fk-runner --host ${hostName} ${provFlags || "--provider codex"} --connect ${wsUrl}`,
          "",
          `# Shell-only mode (remote command execution via host_exec / fk host exec without AI providers):`,
          `PITCHFORK_API_TOKEN="<daemon-api-token>" fk-runner --host ${hostName} --shell-only --connect ${wsUrl}`,
          "",
          `# Make sure fkd on ${os.hostname()} listens on TCP (Tailscale) when using remote runners:`,
          `#   fk daemon install --host 0.0.0.0 --port 4790`,
        ].join("\n");
      };

      api.registerTool(
        {
          name: "hosts_list",
          description:
            "List connected remote fk-runner hosts and configured SSH hosts available for `thread_fork` (use provider '<host>:<provider>') or `host_exec` (when shell is true).",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => {
          const { live, sshEntries } = buildHostSnapshot();
          return {
            live: live.map((h) => ({
              providerId: h.providerId,
              hostName: h.hostName,
              providerName: h.providerName,
              transport: h.transport,
              remoteAddress: h.remoteAddress,
              connectedAt: h.connectedAt,
              shell: h.shell,
              ...(h.platform !== undefined ? { platform: h.platform } : {}),
              ...(h.arch !== undefined ? { arch: h.arch } : {}),
              lastPing: lastPingById.get(h.providerId) ?? null,
            })),
            ssh: sshEntries,
          };
        },
      );

      api.registerTool(
        {
          name: "host_exec",
          description:
            "Execute a shell command on a connected shell-capable remote fk-runner host over its outbound WebSocket connection.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["host", "command"],
            properties: {
              host: {
                type: "string",
                description: "Connected remote host name (from hosts_list).",
              },
              command: {
                type: "string",
                description: "Shell command to execute on the remote host.",
              },
              cwd: {
                type: "string",
                description: "Optional working directory on the remote host.",
              },
              timeout_ms: {
                type: "number",
                description: "Optional timeout in milliseconds (default 120000, max 600000).",
              },
            },
          },
        },
        async (_claims, args) => {
          if (!tracker.exec) {
            throw new Error("Remote host shell execution is not available on this daemon.");
          }
          const host = String(args["host"] ?? "").trim();
          const command = String(args["command"] ?? "");
          if (!host) throw new Error("host is required");
          if (!command.trim()) throw new Error("command is required");
          const cwd =
            typeof args["cwd"] === "string" && args["cwd"].trim() ? args["cwd"].trim() : undefined;
          const timeoutMs =
            typeof args["timeout_ms"] === "number" && Number.isFinite(args["timeout_ms"])
              ? args["timeout_ms"]
              : undefined;
          return tracker.exec(host, {
            command,
            ...(cwd !== undefined ? { cwd } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
        },
      );

      api.registerTool(
        {
          name: "host_sync",
          description:
            "Sync a local directory to a connected shell-capable remote fk-runner host using tar.gz + chunked base64 upload with SHA-256 verification (no HTTP server or extra ports).",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["host", "local_dir", "remote_dir"],
            properties: {
              host: {
                type: "string",
                description: "Connected remote host name (from hosts_list).",
              },
              local_dir: {
                type: "string",
                description: "Local directory path on the daemon host to archive and sync.",
              },
              remote_dir: {
                type: "string",
                description: "Destination directory path on the remote host.",
              },
              excludes: {
                type: "array",
                items: { type: "string" },
                description:
                  "Optional tar --exclude patterns (for example node_modules, dist, target, build, *.xcodeproj).",
              },
              timeout_ms: {
                type: "number",
                description: "Optional per-command timeout in milliseconds (default 120000).",
              },
            },
          },
        },
        async (_claims, args) => {
          if (!tracker.sync) {
            throw new Error("Remote host sync is not available on this daemon.");
          }
          const host = String(args["host"] ?? "").trim();
          const localDir = String(args["local_dir"] ?? args["localDir"] ?? "").trim();
          const remoteDir = String(args["remote_dir"] ?? args["remoteDir"] ?? "").trim();
          if (!host) throw new Error("host is required");
          if (!localDir) throw new Error("local_dir is required");
          if (!remoteDir) throw new Error("remote_dir is required");
          const excludes = Array.isArray(args["excludes"])
            ? args["excludes"].filter((v): v is string => typeof v === "string")
            : undefined;
          const rawTimeout = args["timeout_ms"] ?? args["timeoutMs"];
          const timeoutMs =
            typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
          return tracker.sync(host, {
            localDir,
            remoteDir,
            ...(excludes !== undefined ? { excludes } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
        },
      );

      api.registerView(
        {
          id: "hosts",
          title: "Remote Hosts",
          description: "Connected fk-runner hosts (WebSocket and SSH)",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const { live, sshEntries } = buildHostSnapshot();
          const items: ExtensionViewItem[] = [];

          for (const h of live) {
            const ping = lastPingById.get(h.providerId);
            const platformText = h.platform
              ? `${h.platform}${h.arch ? `/${h.arch}` : ""}`
              : "unknown";
            const shellBadge = h.shell ? " · shell" : "";
            const pingText = ping
              ? `${ping.status}${ping.version ? ` (${ping.version})` : ""} · ${ping.latencyMs}ms`
              : h.shell
                ? `shell: true · ${platformText}`
                : "connected";
            const detailLines = [
              `- **Host**: \`${h.hostName}\``,
              h.providerName === "shell"
                ? `- **Mode**: shell-only (run with \`host_exec\` or \`fk host exec ${h.hostName} -- <cmd>\`)`
                : `- **Provider**: \`${h.providerName}\` (fork with \`provider: "${h.providerId}"\`)`,
              `- **Shell**: \`${h.shell}\``,
              ...(h.platform ? [`- **Platform**: \`${platformText}\``] : []),
              `- **Transport**: outbound WebSocket (\`${h.remoteAddress}\`)`,
              `- **Connected**: \`${h.connectedAt}\``,
              ping
                ? `- **Last health check**: **${ping.status}** (${ping.latencyMs}ms at \`${ping.checkedAt.slice(0, 19)}Z\`)`
                : "- **Last health check**: not checked yet (press `p`)",
            ];
            items.push({
              id: h.providerId,
              label: h.providerId,
              badge: `online · ws${shellBadge}`,
              description: pingText,
              detailMarkdown: detailLines.join("\n"),
              actions: [
                {
                  id: "ping",
                  label: "Health check",
                  key: "p",
                  style: "primary",
                  payload: { id: h.providerId },
                },
                {
                  id: "disconnect",
                  label: "Disconnect",
                  key: "x",
                  style: "danger",
                  confirm: `Disconnect remote runner '${h.providerId}'?`,
                  payload: { id: h.providerId },
                },
              ],
            });
          }

          for (const s of sshEntries) {
            const ping = lastPingById.get(s.providerId);
            items.push({
              id: s.providerId,
              label: s.providerId,
              badge: "configured · ssh",
              description: ping ? `${ping.status} · ${ping.latencyMs}ms` : s.target,
              detailMarkdown: [
                `- **Host**: \`${s.hostName}\``,
                `- **Provider**: \`${s.providerName}\``,
                `- **Transport**: on-demand SSH (\`${s.target}\`)`,
                ping
                  ? `- **Last health check**: **${ping.status}** (${ping.latencyMs}ms)`
                  : "- **Last health check**: press `p` to probe over SSH",
              ].join("\n"),
              actions: [
                {
                  id: "ping",
                  label: "Health check",
                  key: "p",
                  style: "primary",
                  payload: { id: s.providerId },
                },
              ],
            });
          }

          return {
            kind: "list_detail",
            title: "Remote Hosts",
            summary: `${live.length} live ws · ${sshEntries.length} ssh`,
            emptyMessage:
              "No remote hosts connected yet. Press [s] to generate a runner connect command for another machine.",
            items,
            globalActions: [
              {
                id: "setup_cmd",
                label: "Setup cmd",
                key: "s",
                fields: [
                  {
                    name: "host",
                    label: "Host name",
                    kind: "text",
                    required: true,
                    defaultValue: "remote-host",
                  },
                  {
                    name: "providers",
                    label: "Providers (csv)",
                    kind: "text",
                    required: true,
                    defaultValue: "codex,pi",
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("ping", async (payload) => {
        const providerId = String(payload["id"] ?? "");
        const liveEntry = tracker.listLive().find((h) => h.providerId === providerId);
        if (liveEntry && liveEntry.providerName === "shell" && tracker.exec) {
          const t0 = Date.now();
          try {
            const res = await tracker.exec(liveEntry.hostName, {
              command: "uname -sm",
              timeoutMs: 10_000,
            });
            const latencyMs = Date.now() - t0;
            const version = res.stdout.trim() || liveEntry.platform || "shell";
            const status = res.ok ? "ready" : `error: ${res.error ?? res.stderr.trim()}`;
            lastPingById.set(providerId, {
              status,
              version,
              latencyMs,
              checkedAt: new Date().toISOString(),
            });
            api.emitUpdate("hosts");
            return {
              ok: res.ok,
              message: `${providerId}: ${status} (${version}) in ${latencyMs}ms`,
              data: { status, version, latencyMs },
              refresh: true,
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const latencyMs = Date.now() - t0;
            lastPingById.set(providerId, {
              status: `error: ${msg}`,
              latencyMs,
              checkedAt: new Date().toISOString(),
            });
            api.emitUpdate("hosts");
            return {
              ok: false,
              message: `${providerId} failed (${latencyMs}ms): ${msg}`,
              refresh: true,
            };
          }
        }
        if (!api.runtime.providers.has(providerId)) {
          return {
            ok: false,
            message: `Remote provider '${providerId}' is not connected.`,
            refresh: true,
          };
        }
        const t0 = Date.now();
        try {
          const adapter = api.runtime.providers.get(providerId);
          const health = await adapter.health();
          const latencyMs = Date.now() - t0;
          lastPingById.set(providerId, {
            status: health.status,
            ...(health.version !== undefined ? { version: health.version } : {}),
            latencyMs,
            checkedAt: new Date().toISOString(),
          });
          api.emitUpdate("hosts");
          return {
            ok: health.status === "ready",
            message: `${providerId}: ${health.status}${health.version ? ` (${health.version})` : ""} in ${latencyMs}ms`,
            data: { ...health, latencyMs },
            refresh: true,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const latencyMs = Date.now() - t0;
          lastPingById.set(providerId, {
            status: `error: ${msg}`,
            latencyMs,
            checkedAt: new Date().toISOString(),
          });
          api.emitUpdate("hosts");
          return {
            ok: false,
            message: `${providerId} failed (${latencyMs}ms): ${msg}`,
            refresh: true,
          };
        }
      });

      api.registerAction("disconnect", (payload) => {
        const providerId = String(payload["id"] ?? "");
        const target = tracker.listLive().find((h) => h.providerId === providerId);
        if (!target) {
          return { ok: false, message: `Live host '${providerId}' not found.`, refresh: true };
        }
        target.disconnect();
        api.emitUpdate("hosts");
        return { ok: true, message: `Disconnected '${providerId}'.`, refresh: true };
      });

      api.registerAction("setup_cmd", (payload) => {
        const host = String(payload["host"] ?? "remote-host").trim() || "remote-host";
        const providersCsv = String(payload["providers"] ?? "codex,pi").trim() || "codex,pi";
        const cmd = renderSetupCommand(host, providersCsv);
        return { ok: true, message: cmd, data: { command: cmd }, refresh: false };
      });

      api.registerCommand(
        {
          name: "hosts",
          description: "Inspect connected remote fk-runner hosts or print setup commands.",
          usage:
            "fk hosts [list | ping <host:provider> | setup-cmd [--host remote-host] [--providers codex,pi]]",
        },
        async (args) => {
          const sub = args[0] ?? "list";
          if (sub === "list") {
            const { live, sshEntries } = buildHostSnapshot();
            if (live.length === 0 && sshEntries.length === 0) {
              return {
                ok: true,
                output: `No remote hosts connected.\n\n${renderSetupCommand()}`,
                data: { live: [], ssh: [] },
              };
            }
            const lines = [
              ...live.map((h) => {
                const platform = h.platform
                  ? `${h.platform}${h.arch ? `/${h.arch}` : ""}`
                  : "unknown";
                return `${h.providerId}  online  ws  shell: ${h.shell}  platform: ${platform}  ${h.remoteAddress}  since ${h.connectedAt}`;
              }),
              ...sshEntries.map((s) => `${s.providerId}  configured  ssh  ${s.target}`),
            ];
            return { ok: true, output: lines.join("\n"), data: { live, ssh: sshEntries } };
          }
          if (sub === "ping" && args[1]) {
            const providerId = args[1]!;
            const liveEntry = tracker.listLive().find((h) => h.providerId === providerId);
            if (liveEntry && liveEntry.providerName === "shell" && tracker.exec) {
              const t0 = Date.now();
              const res = await tracker.exec(liveEntry.hostName, {
                command: "uname -sm",
                timeoutMs: 10_000,
              });
              const latencyMs = Date.now() - t0;
              const version = res.stdout.trim() || liveEntry.platform || "shell";
              const status = res.ok ? "ready" : `error: ${res.error ?? res.stderr.trim()}`;
              return {
                ok: res.ok,
                output: `${providerId}: ${status} (${version}) (${latencyMs}ms)`,
                data: { status, version, latencyMs },
              };
            }
            if (!api.runtime.providers.has(providerId)) {
              return { ok: false, output: `Remote provider '${providerId}' is not connected.` };
            }
            const t0 = Date.now();
            const health = await api.runtime.providers.get(providerId).health();
            const latencyMs = Date.now() - t0;
            return {
              ok: health.status === "ready",
              output: `${providerId}: ${health.status}${health.version ? ` (${health.version})` : ""} (${latencyMs}ms)`,
              data: { ...health, latencyMs },
            };
          }
          if (sub === "setup-cmd") {
            let host = "remote-host";
            let providersCsv = "codex,pi";
            for (let i = 1; i < args.length; i++) {
              if (args[i] === "--host" && args[i + 1]) host = args[++i]!;
              else if (args[i] === "--providers" && args[i + 1]) providersCsv = args[++i]!;
            }
            return { ok: true, output: renderSetupCommand(host, providersCsv) };
          }
          return {
            ok: false,
            output:
              "Usage: fk hosts [list | ping <host:provider> | setup-cmd [--host remote-host] [--providers codex,pi]]",
          };
        },
      );
    },
  };
}
