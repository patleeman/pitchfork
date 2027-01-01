import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { ProviderAdapter, ProviderCapabilities } from "@pitchfork/core";
import {
  RemoteProviderAdapter,
  createStreamFrameTransport,
  runFrameProviderHost,
} from "./frame-transport.js";

export interface StdioCommandSpec {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly capabilities?: Partial<ProviderCapabilities>;
}

/**
 * Helper to create a remote multi-host provider adapter running over Tailscale SSH:
 * `ssh -T -o BatchMode=yes <sshTarget> fk-runner --provider <providerId>`
 */
export function createSshProviderSpec(options: {
  readonly id: string;
  readonly sshTarget: string;
  readonly remoteProvider: string;
  readonly remoteRunnerBin?: string;
}): StdioCommandSpec {
  const runner = options.remoteRunnerBin ?? "fk-runner";
  return {
    id: options.id,
    command: "ssh",
    args: [
      "-T",
      "-o",
      "BatchMode=yes",
      options.sshTarget,
      runner,
      "--provider",
      options.remoteProvider,
    ],
  };
}

/**
 * Thin stdio/SSH specialization of `RemoteProviderAdapter`.
 */
export class StdioProviderAdapter extends RemoteProviderAdapter {
  constructor(spec: StdioCommandSpec) {
    super({
      id: spec.id,
      ...(spec.capabilities !== undefined ? { capabilities: spec.capabilities } : {}),
      connect() {
        const proc = spawn(spec.command, [...spec.args], {
          env: { ...process.env, ...spec.env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const transport = createStreamFrameTransport(proc.stdout, proc.stdin, () => {
          try {
            proc.stdin.end();
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        });
        proc.on("close", () => {
          transport.close();
        });
        return transport;
      },
    });
  }

  closeProcess(): void {
    this.closeTransport();
  }
}

/**
 * Host-side NDJSON loop for `fk-runner` and standalone `pitchfork-provider-<name>` binaries.
 */
export function runStdioProviderHost(
  adapter: ProviderAdapter,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): () => void {
  const transport = createStreamFrameTransport(input, output);
  return runFrameProviderHost(adapter, transport);
}
