import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";

export const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
export const MAX_EXEC_TIMEOUT_MS = 600_000;
export const MAX_EXEC_OUTPUT_BYTES = 512 * 1024;
export const EXEC_KILL_GRACE_MS = 500;

/**
 * Quote a single argument safely for POSIX `/bin/sh` execution.
 */
export function posixShellQuote(arg: string): string {
  if (arg.length === 0) return "''";
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Format CLI command arguments for remote `/bin/sh -lc` execution:
 * - A single argument is passed through untouched so shell strings like `"echo 'hi'"` work.
 * - Multiple arguments are individually POSIX-shell-quoted so quotes are never stripped.
 */
export function formatRemoteCommand(parts: readonly string[]): string {
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0]!;
  return parts.map(posixShellQuote).join(" ");
}

/**
 * Wrap a multi-line script in a unique single-quoted heredoc so it executes remotely
 * without shell quoting or interpolation hazards.
 */
export function wrapScriptCommand(script: string, interpreter = "/bin/sh"): string {
  const delim = `__PITCHFORK_SCRIPT_${crypto.randomBytes(8).toString("hex")}__`;
  const normalized = script.endsWith("\n") ? script : `${script}\n`;
  return `exec ${posixShellQuote(interpreter)} <<'${delim}'\n${normalized}${delim}`;
}

export interface ExecRequestFrame {
  readonly type: "exec_request";
  readonly id: string;
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface ExecCancelFrame {
  readonly type: "exec_cancel";
  readonly id: string;
}

export interface ExecResultFrame {
  readonly type: "exec_result";
  readonly id: string;
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly error?: string;
}

export function clampExecTimeout(timeoutMs: unknown): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_EXEC_TIMEOUT_MS;
  }
  return Math.max(10, Math.min(MAX_EXEC_TIMEOUT_MS, Math.floor(timeoutMs)));
}

export function isExecControlFrame(frame: Record<string, unknown>): boolean {
  const t = frame["type"];
  return t === "exec_request" || t === "exec_cancel" || t === "exec_result" || t === "host_hello";
}

interface BoundedBuffer {
  append(chunk: Buffer | string): void;
  toString(): string;
  readonly truncated: boolean;
}

function createBoundedBuffer(maxBytes: number): BoundedBuffer {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  return {
    append(chunk) {
      if (truncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const remaining = maxBytes - total;
      if (buf.byteLength <= remaining) {
        chunks.push(buf);
        total += buf.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
      }
    },
    toString() {
      return Buffer.concat(chunks, total).toString("utf8");
    },
    get truncated() {
      return truncated;
    },
  };
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group already gone or not a leader; fall through to direct kill.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

export interface HostExecRunner {
  handleRequest(frame: ExecRequestFrame): void;
  handleCancel(id: string): void;
  cancelAll(): void;
}

export function createHostExecRunner(
  sendFrame: (frame: ExecResultFrame) => void,
  options?: {
    readonly maxOutputBytes?: number;
    readonly killGraceMs?: number;
  },
): HostExecRunner {
  const maxOutputBytes = options?.maxOutputBytes ?? MAX_EXEC_OUTPUT_BYTES;
  const killGraceMs = options?.killGraceMs ?? EXEC_KILL_GRACE_MS;

  const active = new Map<string, { cancel(): void; readonly child: ChildProcess }>();

  const handleRequest = (frame: ExecRequestFrame) => {
    const id = typeof frame.id === "string" ? frame.id : "";
    if (!id) return;

    const command = typeof frame.command === "string" ? frame.command : "";
    if (!command.trim()) {
      sendFrame({
        type: "exec_result",
        id,
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        truncated: false,
        durationMs: 0,
        error: "command is required",
      });
      return;
    }

    const cwd = typeof frame.cwd === "string" && frame.cwd.trim() ? frame.cwd : undefined;
    const timeoutMs = clampExecTimeout(frame.timeoutMs);
    const startedAt = Date.now();
    const stdoutBuf = createBoundedBuffer(maxOutputBytes);
    const stderrBuf = createBoundedBuffer(maxOutputBytes);

    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let killScheduled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (closeFallbackTimer) {
        clearTimeout(closeFallbackTimer);
        closeFallbackTimer = null;
      }
    };

    const settle = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimers();
      active.delete(id);
      const durationMs = Date.now() - startedAt;
      const truncated = stdoutBuf.truncated || stderrBuf.truncated;
      const finalError =
        error ??
        (timedOut
          ? `Command timed out after ${timeoutMs}ms`
          : cancelled
            ? "Command cancelled"
            : undefined);
      sendFrame({
        type: "exec_result",
        id,
        ok: !finalError && exitCode === 0,
        exitCode,
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        truncated,
        durationMs,
        ...(finalError !== undefined ? { error: finalError } : {}),
      });
    };

    let child: ChildProcess;
    try {
      const isWin = process.platform === "win32";
      const shell = isWin ? process.env["ComSpec"] || "cmd.exe" : "/bin/sh";
      const shellArgs = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];
      child = spawn(shell, shellArgs, {
        ...(cwd !== undefined ? { cwd } : {}),
        detached: !isWin,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      settle(null, err instanceof Error ? err.message : String(err));
      return;
    }

    const terminate = () => {
      if (settled || killScheduled) return;
      killScheduled = true;
      killProcessGroup(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        graceTimer = null;
        killProcessGroup(child, "SIGKILL");
      }, killGraceMs);
      graceTimer.unref?.();
    };

    active.set(id, {
      child,
      cancel() {
        if (settled) return;
        cancelled = true;
        terminate();
      },
    });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => stdoutBuf.append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrBuf.append(chunk));

    child.once("error", (err) => {
      settle(null, err.message);
    });

    child.once("exit", (code) => {
      if ((timedOut || cancelled) && !settled) {
        closeFallbackTimer = setTimeout(() => {
          closeFallbackTimer = null;
          child.stdout?.destroy();
          child.stderr?.destroy();
          settle(code);
        }, 250);
        closeFallbackTimer.unref?.();
      }
    });

    child.once("close", (code) => {
      settle(code);
    });
  };

  const handleCancel = (id: string) => {
    const entry = active.get(id);
    if (entry) {
      entry.cancel();
    }
  };

  const cancelAll = () => {
    for (const entry of active.values()) {
      entry.cancel();
    }
  };

  return { handleRequest, handleCancel, cancelAll };
}
