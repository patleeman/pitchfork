#!/usr/bin/env node
import { spawn } from "node:child_process";
import { loadDaemonConfig } from "./config.js";
import { startPitchforkDaemon } from "./server.js";
import { SettingsStore } from "./settings.js";

/** Exit code matching EX_TEMPFAIL so systemd Restart=on-failure always restarts fkd cleanly. */
const SYSTEMD_RESTART_EXIT_CODE = 75;

function isSupervisedByServiceManager(): boolean {
  if (process.env["INVOCATION_ID"]) return true;
  if (process.platform === "darwin" && process.env["XPC_SERVICE_NAME"]?.includes("pitchfork")) {
    return true;
  }
  return false;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let dataDir: string | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let defaultProvider: string | undefined;
  let defaultModel: string | undefined;
  let unsafeAllowUnauthenticatedNetwork = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--data-dir" && args[i + 1]) dataDir = args[++i]!;
    else if (arg === "--host" && args[i + 1]) host = args[++i]!;
    else if (arg === "--port" && args[i + 1]) port = Number(args[++i]!);
    else if (arg === "--provider" && args[i + 1]) defaultProvider = args[++i]!;
    else if (arg === "--model" && args[i + 1]) defaultModel = args[++i]!;
    else if (arg === "--unsafe-allow-unauthenticated-network")
      unsafeAllowUnauthenticatedNetwork = true;
  }

  const config = loadDaemonConfig({
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(defaultProvider !== undefined ? { defaultProvider } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(unsafeAllowUnauthenticatedNetwork ? { allowUnauthenticatedNetwork: true } : {}),
  });

  let closing = false;
  let daemonRef: Awaited<ReturnType<typeof startPitchforkDaemon>> | null = null;

  const performGracefulRestart = async () => {
    if (closing) return;
    closing = true;
    try {
      await daemonRef?.close();
    } catch (err) {
      process.stderr.write(
        `fkd close error during restart: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
    if (isSupervisedByServiceManager()) {
      process.exit(SYSTEMD_RESTART_EXIT_CODE);
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        resolve();
        process.exit(code);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(process.execPath, process.argv.slice(1), {
          detached: true,
          stdio: "ignore",
          env: process.env,
        });
      } catch (err) {
        process.stderr.write(
          `fkd restart spawn error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        finish(SYSTEMD_RESTART_EXIT_CODE);
        return;
      }
      child.once("error", (err) => {
        process.stderr.write(
          `fkd restart spawn error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        finish(SYSTEMD_RESTART_EXIT_CODE);
      });
      child.once("spawn", () => {
        child.unref();
        finish(0);
      });
    });
  };

  const envPort = process.env["PITCHFORK_PORT"]?.trim();
  const hasExplicitPort =
    port !== undefined ||
    Boolean(envPort) ||
    new SettingsStore(config.dataDir).read().daemon?.port !== undefined;
  const daemon = await startPitchforkDaemon({
    config,
    registerDiscovery: true,
    fallbackPortOnEaddrinuse: !hasExplicitPort,
    onRestart: performGracefulRestart,
  });
  daemonRef = daemon;
  process.stdout.write(
    `fkd listening on ${daemon.socketPath ? `unix:${daemon.socketPath} (mcp: ${daemon.baseUrl}/mcp)` : daemon.baseUrl} (pid ${process.pid}, data: ${config.dataDir})\n`,
  );

  const onSignal = () => {
    if (closing) {
      process.stderr.write("fkd forced shutdown\n");
      process.exit(1);
    }
    closing = true;
    void daemon.close().then(
      () => process.exit(0),
      (err) => {
        process.stderr.write(
          `fkd close error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

main().catch((err) => {
  process.stderr.write(`fkd error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
