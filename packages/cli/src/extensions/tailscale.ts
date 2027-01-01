import { execFileSync } from "node:child_process";
import type { ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface TailscaleStatusSummary {
  readonly installed: boolean;
  readonly online: boolean;
  readonly dnsName?: string;
  readonly tailnetIp?: string;
  readonly serveActive: boolean;
  readonly daemonUrl?: string;
  readonly error?: string;
}

function probeTailscale(localPort: number): TailscaleStatusSummary {
  let rawStatus: string;
  try {
    rawStatus = execFileSync("tailscale", ["status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 4_000,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return {
      installed: code !== "ENOENT",
      online: false,
      serveActive: false,
      error:
        code === "ENOENT"
          ? "tailscale CLI not installed"
          : err instanceof Error
            ? err.message
            : String(err),
    };
  }

  let dnsName: string | undefined;
  let tailnetIp: string | undefined;
  let online = false;
  try {
    const parsed = JSON.parse(rawStatus) as {
      Self?: { DNSName?: string; TailscaleIPs?: string[]; Online?: boolean };
    };
    dnsName = parsed.Self?.DNSName?.replace(/\.$/, "");
    tailnetIp = parsed.Self?.TailscaleIPs?.[0];
    online = parsed.Self?.Online === true;
  } catch {
    // ignore parse error
  }

  let serveActive = false;
  try {
    const serveRaw = execFileSync("tailscale", ["serve", "status", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 4_000,
    });
    serveActive =
      serveRaw.includes(`127.0.0.1:${localPort}`) || serveRaw.includes(`localhost:${localPort}`);
  } catch {
    serveActive = false;
  }

  return {
    installed: true,
    online,
    ...(dnsName ? { dnsName } : {}),
    ...(tailnetIp ? { tailnetIp } : {}),
    serveActive,
    ...(dnsName ? { daemonUrl: `https://${dnsName}` } : {}),
  };
}

function getLocalPort(api: ExtensionApi): number {
  try {
    const u = new URL(api.getMcpUrl());
    return Number(u.port || 80);
  } catch {
    return 4770;
  }
}

/**
 * Built-in `tailscale` extension:
 * Exposes fkd privately over HTTPS via tailscale serve.
 */
export function createTailscaleExtension(): PitchforkExtension {
  return {
    id: "tailscale",
    name: "Tailscale Serve",
    version: "0.1.0",
    description: "Expose Pitchfork API privately over Tailscale HTTPS.",

    setup(api: ExtensionApi) {
      const enableServe = (): string => {
        const port = getLocalPort(api);
        const target = `http://127.0.0.1:${port}`;
        execFileSync("tailscale", ["serve", "--bg", target], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10_000,
        });
        api.emitUpdate("main");
        const st = probeTailscale(port);
        return st.daemonUrl
          ? `Tailscale Serve enabled -> ${st.daemonUrl}`
          : `Tailscale Serve enabled for ${target}.`;
      };

      const disableServe = (): string => {
        const port = getLocalPort(api);
        const target = `http://127.0.0.1:${port}`;
        execFileSync("tailscale", ["serve", "--bg", target, "off"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10_000,
        });
        api.emitUpdate("main");
        return `Tailscale Serve disabled for ${target}.`;
      };

      api.registerTool(
        {
          name: "tailscale_status",
          description: "Inspect Tailscale node and private HTTPS Serve status for Pitchfork.",
          supervisorOnly: true,
          inputSchema: { type: "object", properties: {} },
        },
        () => probeTailscale(getLocalPort(api)),
      );

      api.registerView(
        {
          id: "main",
          title: "Tailscale",
          description: "Private HTTPS remote access via Tailscale Serve",
          kind: "kv",
        },
        (): ExtensionViewPayload => {
          const port = getLocalPort(api);
          const st = probeTailscale(port);
          return {
            kind: "kv",
            title: "Tailscale Serve",
            summary: st.serveActive
              ? `serving ${st.daemonUrl ?? ""}`
              : st.installed
                ? "installed (serve off)"
                : "not installed",
            entries: [
              { key: "Installed", value: st.installed ? "yes" : "no" },
              { key: "Online", value: st.online ? "yes" : "no" },
              { key: "DNS name", value: st.dnsName ?? "(none)" },
              { key: "Tailscale IP", value: st.tailnetIp ?? "(none)" },
              { key: "Local target", value: `http://127.0.0.1:${port}` },
              { key: "Serve active", value: st.serveActive ? "yes" : "no" },
              { key: "Daemon URL", value: st.daemonUrl ?? "(unavailable)" },
              ...(st.error ? [{ key: "Note", value: st.error }] : []),
            ],
            globalActions: st.installed
              ? [
                  { id: "enable", label: "Enable Serve", key: "e", style: "primary" },
                  { id: "disable", label: "Disable Serve", key: "d", style: "danger" },
                ]
              : [],
          };
        },
      );

      api.registerAction("enable", () => {
        try {
          return { ok: true, message: enableServe(), refresh: true };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      });

      api.registerAction("disable", () => {
        try {
          return { ok: true, message: disableServe(), refresh: true };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      });

      api.registerCommand(
        {
          name: "tailscale",
          description: "Manage private HTTPS access via Tailscale Serve",
          usage: "fk tailscale [status | serve | off]",
        },
        (args) => {
          const sub = args[0] ?? "status";
          if (sub === "serve") {
            return { ok: true, output: enableServe() };
          }
          if (sub === "off") {
            return { ok: true, output: disableServe() };
          }
          const st = probeTailscale(getLocalPort(api));
          return {
            ok: true,
            output: [
              `installed: ${st.installed} | online: ${st.online} | serve: ${st.serveActive}`,
              ...(st.dnsName ? [`dns: ${st.dnsName} (${st.tailnetIp ?? "-"})`] : []),
              ...(st.daemonUrl ? [`daemon: ${st.daemonUrl}`] : []),
              ...(st.error ? [`note: ${st.error}`] : []),
            ].join("\n"),
          };
        },
      );
    },
  };
}
