#!/usr/bin/env node
import os from "node:os";
import type { ProviderAdapter } from "@pitchfork/core";
import {
  AntigravityProviderAdapter,
  CodexProviderAdapter,
  OpencodeProviderAdapter,
  PiProviderAdapter,
  runFrameProviderHost,
  runStdioProviderHost,
} from "@pitchfork/providers";
import WebSocket from "ws";
import { isDirectEntry } from "./direct-entry.js";
import { createHostExecRunner, type ExecRequestFrame, isExecControlFrame } from "./host-exec.js";
import { createWebSocketFrameTransport } from "./ws-transport.js";

function createLocalAdapter(name: string): ProviderAdapter {
  switch (name) {
    case "pi":
      return new PiProviderAdapter();
    case "codex":
      return new CodexProviderAdapter();
    case "antigravity":
      return new AntigravityProviderAdapter();
    case "opencode":
      return new OpencodeProviderAdapter();
    default:
      throw new Error(`Unknown provider '${name}'. Expected pi, codex, antigravity, or opencode.`);
  }
}

function connectWebSocketProvider(opts: {
  readonly connectUrl: string;
  readonly hostName: string;
  readonly provider: string;
  readonly shell: boolean;
  readonly token?: string;
  readonly reconnect: boolean;
}): { stop(): void } {
  const isShellOnly = opts.provider === "shell";
  const adapter = isShellOnly ? null : createLocalAdapter(opts.provider);
  let stopped = false;
  let backoffMs = 1000;
  let activeWs: WebSocket | null = null;
  let activeExecRunner: ReturnType<typeof createHostExecRunner> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const open = () => {
    if (stopped) return;
    const target = new URL(opts.connectUrl);
    target.searchParams.set("host", opts.hostName);
    target.searchParams.set("provider", opts.provider);
    if (opts.shell || isShellOnly) {
      target.searchParams.set("shell", "1");
    }
    target.searchParams.set("platform", os.platform());
    target.searchParams.set("arch", os.arch());
    const headers: Record<string, string> = {};
    if (opts.token) {
      headers["Authorization"] = `Bearer ${opts.token}`;
    }

    const ws = new WebSocket(target.toString(), { headers });
    activeWs = ws;

    const execRunner =
      opts.shell || isShellOnly
        ? createHostExecRunner((frame) => {
            if (ws.readyState === ws.OPEN) {
              try {
                ws.send(JSON.stringify(frame));
              } catch {
                // ignore
              }
            }
          })
        : null;
    activeExecRunner = execRunner;

    ws.on("open", () => {
      backoffMs = 1000;
      const transport = createWebSocketFrameTransport(ws);
      if (execRunner) {
        transport.onFrame((frame) => {
          if (frame["type"] === "exec_request") {
            execRunner.handleRequest(frame as unknown as ExecRequestFrame);
          } else if (frame["type"] === "exec_cancel" && typeof frame["id"] === "string") {
            execRunner.handleCancel(frame["id"]);
          }
        });
      }
      if (adapter) {
        const providerTransport = {
          ...transport,
          onFrame(listener: (frame: Record<string, unknown>) => void) {
            return transport.onFrame((frame) => {
              if (isExecControlFrame(frame)) return;
              listener(frame);
            });
          },
        };
        runFrameProviderHost(adapter, providerTransport);
      }
      process.stderr.write(
        `fk-runner connected ${opts.hostName}:${opts.provider}${opts.shell || isShellOnly ? " (shell)" : ""} -> ${opts.connectUrl}\n`,
      );
      pingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 25_000);
      pingTimer.unref();
    });

    const scheduleReconnect = (reason: string) => {
      clearTimers();
      execRunner?.cancelAll();
      if (activeExecRunner === execRunner) activeExecRunner = null;
      if (activeWs === ws) activeWs = null;
      if (stopped) return;
      if (!opts.reconnect) {
        process.exit(reason.startsWith("error:") ? 1 : 0);
      }
      const delay = backoffMs;
      backoffMs = Math.min(15_000, backoffMs * 2);
      process.stderr.write(
        `fk-runner ${opts.hostName}:${opts.provider} disconnected (${reason}); retrying in ${delay}ms\n`,
      );
      retryTimer = setTimeout(open, delay);
    };

    ws.on("close", (code) => scheduleReconnect(`close:${code}`));
    ws.on("error", (err) => {
      process.stderr.write(
        `fk-runner ${opts.hostName}:${opts.provider} websocket error: ${err.message}\n`,
      );
      if (ws.readyState !== ws.CLOSED && ws.readyState !== ws.CLOSING) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      } else {
        scheduleReconnect(`error:${err.message}`);
      }
    });
  };

  open();

  return {
    stop() {
      stopped = true;
      clearTimers();
      activeExecRunner?.cancelAll();
      activeExecRunner = null;
      if (activeWs) {
        try {
          activeWs.close();
        } catch {
          // ignore
        }
        activeWs = null;
      }
    },
  };
}

export function runRunnerCli(argv: readonly string[]): void {
  const providers: string[] = [];
  let connectUrl: string | undefined;
  let hostName = os.hostname().split(".")[0] || "remote";
  let token = process.env["PITCHFORK_API_TOKEN"];
  let reconnect = true;
  let shellEnabled = true;
  let shellOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--provider" && argv[i + 1]) {
      for (const p of argv[++i]!.split(",")) {
        const trimmed = p.trim();
        if (trimmed) providers.push(trimmed);
      }
    } else if (arg === "--connect" && argv[i + 1]) {
      connectUrl = argv[++i]!;
    } else if (arg === "--host" && argv[i + 1]) {
      hostName = argv[++i]!;
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[++i]!;
    } else if (arg === "--shell") {
      shellEnabled = true;
    } else if (arg === "--no-shell") {
      shellEnabled = false;
    } else if (arg === "--shell-only") {
      shellOnly = true;
      shellEnabled = true;
    } else if (arg === "--once" || arg === "--no-reconnect") {
      reconnect = false;
    }
  }

  const effectiveProviders = shellOnly ? ["shell"] : providers.length > 0 ? providers : ["pi"];

  if (connectUrl) {
    const handles = effectiveProviders.map((provider) =>
      connectWebSocketProvider({
        connectUrl: connectUrl!,
        hostName,
        provider,
        shell: shellEnabled || provider === "shell",
        ...(token !== undefined ? { token } : {}),
        reconnect,
      }),
    );
    const shutdown = () => {
      for (const h of handles) h.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  // Default: stdio NDJSON mode (for `ssh remote-host fk-runner --provider codex`).
  const firstProvider = effectiveProviders[0]!;
  if (firstProvider === "shell") {
    throw new Error("--shell-only / --provider shell requires --connect <wsUrl>");
  }
  const adapter = createLocalAdapter(firstProvider);
  runStdioProviderHost(adapter, process.stdin, process.stdout);
}

if (isDirectEntry(import.meta.url)) {
  runRunnerCli(process.argv.slice(2));
}
