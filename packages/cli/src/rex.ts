import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FK_REX_BUILD_HINT = "cargo build --release --manifest-path apps/rex/Cargo.toml";

export interface ResolveRexOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly repoRoot?: string;
  readonly binDir?: string;
}

export interface ResolvedRexBinary {
  readonly path: string;
  readonly source: "env" | "repo-release" | "repo-debug" | "path";
}

export interface RexLaunchArgs {
  readonly url?: string;
  readonly token?: string;
  readonly dataDir?: string;
  readonly demo?: boolean;
  readonly theme?: string;
  readonly passthroughArgs?: readonly string[];
}

function binaryName(): string {
  return process.platform === "win32" ? "fk-rex.exe" : "fk-rex";
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findRepoRootFromModule(): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "apps", "rex", "Cargo.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findOnPath(name: string, envPath: string | undefined): string | null {
  if (!envPath) return null;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the Rust `fk-rex` binary in precedence order:
 * 1. Explicit `PITCHFORK_REX_BIN` environment variable
 * 2. Sibling/repo `apps/rex/target/release/fk-rex`
 * 3. Sibling/repo `apps/rex/target/debug/fk-rex`
 * 4. `fk-rex` on `PATH`
 */
export function resolveRexBinary(options: ResolveRexOptions = {}): ResolvedRexBinary | null {
  const env = options.env ?? process.env;
  const bin = binaryName();

  const explicit = env["PITCHFORK_REX_BIN"]?.trim();
  if (explicit) {
    return isExecutableFile(explicit) ? { path: path.resolve(explicit), source: "env" } : null;
  }

  const candidateRoots: string[] = [];
  if (options.repoRoot !== undefined) {
    candidateRoots.push(path.resolve(options.repoRoot));
  } else {
    const detectedRoot = findRepoRootFromModule();
    if (detectedRoot) candidateRoots.push(detectedRoot);
  }

  if (options.binDir) {
    const sibling = path.join(path.resolve(options.binDir), bin);
    if (isExecutableFile(sibling)) {
      return { path: sibling, source: "repo-release" };
    }
  }

  for (const root of candidateRoots) {
    const release = path.join(root, "apps", "rex", "target", "release", bin);
    if (isExecutableFile(release)) return { path: release, source: "repo-release" };
  }
  for (const root of candidateRoots) {
    const debug = path.join(root, "apps", "rex", "target", "debug", bin);
    if (isExecutableFile(debug)) return { path: debug, source: "repo-debug" };
  }

  const onPath = findOnPath(bin, env["PATH"]);
  if (onPath) return { path: onPath, source: "path" };
  return null;
}

export function buildRexArgs(input: RexLaunchArgs): string[] {
  const args: string[] = [];
  if (input.demo) args.push("--demo");
  if (input.url) args.push("--url", input.url);
  if (input.dataDir) args.push("--data-dir", input.dataDir);
  if (input.theme) args.push("--theme", input.theme);
  if (input.passthroughArgs?.length) args.push(...input.passthroughArgs);
  return args;
}

export function missingRexHint(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env["PITCHFORK_REX_BIN"]?.trim();
  if (explicit) {
    return `PITCHFORK_REX_BIN points to a missing or non-executable binary (${explicit}). Build it with: ${FK_REX_BUILD_HINT}`;
  }
  return `fk-rex binary not found. Build it with: ${FK_REX_BUILD_HINT}`;
}

export function launchRexClient(
  input: RexLaunchArgs,
  options: ResolveRexOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const resolved = resolveRexBinary(options);
  if (!resolved) {
    process.stderr.write(`${missingRexHint(env)}\n`);
    return Promise.resolve(1);
  }

  const args = buildRexArgs(input);
  const childEnv: NodeJS.ProcessEnv = input.token
    ? (() => {
        const next: NodeJS.ProcessEnv = { ...env, PITCHFORK_API_TOKEN: input.token };
        delete next["PITCHFORK_TOKEN"];
        delete next["FK_TOKEN"];
        return next;
      })()
    : env;
  return new Promise<number>((resolve) => {
    const child = spawn(resolved.path, args, {
      stdio: "inherit",
      env: childEnv,
    });

    const forwardSignal = (signal: "SIGINT" | "SIGTERM") => {
      // Forward signals to child so fk-rex restores terminal raw mode cleanly.
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill(signal);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
          process.stderr.write(`Failed to forward ${signal} to fk-rex: ${String(err)}\n`);
        }
      }
    };
    const onSigInt = () => forwardSignal("SIGINT");
    const onSigTerm = () => forwardSignal("SIGTERM");

    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    const cleanup = () => {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    };

    child.once("error", (err) => {
      cleanup();
      process.stderr.write(
        `Failed to launch fk-rex (${resolved.path}): ${err.message}. Build it with: ${FK_REX_BUILD_HINT}\n`,
      );
      resolve(1);
    });

    child.once("exit", (code, signal) => {
      cleanup();
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      if (signal) {
        const sigNum = os.constants.signals[signal];
        resolve(typeof sigNum === "number" ? 128 + sigNum : 1);
        return;
      }
      resolve(1);
    });
  });
}
