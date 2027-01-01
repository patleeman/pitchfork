import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
  attachLineReader,
  type KillableProcess,
  killProcessGroup,
  spawnManagedProcess,
  writeAntigravityStdinFrame,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class MockKillableProc extends EventEmitter implements KillableProcess {
  readonly pid?: number | undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: (NodeJS.Signals | number | undefined)[] = [];

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    return true;
  }
}

describe("subprocess lifecycle & stream hardening", () => {
  it("killProcessGroup clears its SIGKILL grace timer when the child exits early", () => {
    vi.useFakeTimers();
    const proc = new MockKillableProc(undefined);
    const processKillSpy = vi.spyOn(process, "kill");

    killProcessGroup(proc, "SIGTERM", 1_500);
    expect(proc.signals).toEqual(["SIGTERM"]);
    expect(proc.listenerCount("exit")).toBe(1);

    // Child exits well before graceMs expires.
    proc.exitCode = 0;
    proc.emit("exit", 0, null);
    expect(proc.listenerCount("exit")).toBe(0);

    // Advancing past graceMs must never send SIGKILL (avoids signaling a recycled PID/PGID).
    vi.advanceTimersByTime(5_000);
    expect(proc.signals).toEqual(["SIGTERM"]);
    expect(processKillSpy).not.toHaveBeenCalled();
  });

  it("killProcessGroup skips scheduling a grace timer when exitCode is already set", () => {
    vi.useFakeTimers();
    const proc = new MockKillableProc(undefined);
    proc.exitCode = 0;

    killProcessGroup(proc, "SIGTERM", 1_500);
    expect(proc.listenerCount("exit")).toBe(0);

    vi.advanceTimersByTime(5_000);
    expect(proc.signals).toEqual(["SIGTERM"]);
  });

  it("attachLineReader handles stream errors without crashing and enforces maxBufferBytes", () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const errors: Error[] = [];

    attachLineReader(stream, (line) => lines.push(line), {
      maxBufferBytes: 16,
      onError: (err) => errors.push(err),
    });

    // Normal line passes through.
    stream.write("hello\n");
    // Oversized line without newline triggers overflow cap and is dropped until next newline.
    stream.write("01234567890123456789");
    stream.write("still-oversized-tail\n");
    // Subsequent normal line resumes cleanly.
    stream.write("after\n");

    const streamErr = new Error("read EIO");
    stream.emit("error", streamErr);
    stream.end();

    expect(lines).toEqual(["hello", "after"]);
    expect(errors).toHaveLength(2);
    expect(errors[0]!.message).toContain("exceeded 16 bytes");
    expect(errors[1]).toBe(streamErr);
  });

  it("attachLineReader swallows stream error events cleanly even without onError", () => {
    const stream = new PassThrough();
    attachLineReader(stream, () => {});
    expect(() => stream.emit("error", new Error("boom"))).not.toThrow();
  });

  it("writeAntigravityStdinFrame returns false for missing, destroyed, non-writable, or throwing stdin", () => {
    expect(writeAntigravityStdinFrame(null, { a: 1 })).toBe(false);
    expect(writeAntigravityStdinFrame(undefined, { a: 1 })).toBe(false);

    const destroyed = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    destroyed.destroy();
    expect(writeAntigravityStdinFrame(destroyed, { a: 1 })).toBe(false);

    const ended = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    ended.end();
    expect(writeAntigravityStdinFrame(ended, { a: 1 })).toBe(false);

    const errors: Error[] = [];
    const throwing = new Writable({
      write(_c, _e, cb) {
        cb();
      },
    });
    throwing.write = (() => {
      throw new Error("EPIPE");
    }) as typeof throwing.write;
    expect(writeAntigravityStdinFrame(throwing, { a: 1 }, (err) => errors.push(err))).toBe(false);
    expect(errors[0]?.message).toBe("EPIPE");

    const written: string[] = [];
    const healthy = new Writable({
      write(chunk, _e, cb) {
        written.push(chunk.toString("utf8"));
        cb();
      },
    });
    expect(writeAntigravityStdinFrame(healthy, { ok: true })).toBe(true);
    expect(written).toEqual(['{"ok":true}\n']);
  });

  it("spawnManagedProcess caps stderr, reads stdout lines, and handles stdin cleanly", async () => {
    const managed = spawnManagedProcess({
      bin: process.execPath,
      args: [
        "-e",
        `process.stderr.write("A".repeat(200) + "TAIL"); console.log("line-1"); console.log("line-2");`,
      ],
      stderrLimitBytes: 32,
      onStdoutLine: (line) => stdoutLines.push(line),
    });
    const stdoutLines: string[] = [];

    await new Promise<void>((resolve) => {
      managed.proc.once("close", () => resolve());
    });

    expect(stdoutLines).toEqual(["line-1", "line-2"]);
    expect(managed.stderr().length).toBeLessThanOrEqual(32);
    expect(managed.stderr().endsWith("TAIL")).toBe(true);
    expect(managed.writeLine("late")).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "killProcessGroup escalates to SIGKILL for SIGINT-ignoring descendants after the leader exits",
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-pgid-"));
      const descendantPidFile = path.join(dir, "descendant.pid");
      const ready = Promise.withResolvers<void>();
      let descendantPid: number | undefined;
      try {
        const managed = spawnManagedProcess({
          bin: process.execPath,
          args: [
            "-e",
            `
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, [
  "-e",
  "process.on('SIGINT', () => {}); console.log('child-ready'); setInterval(() => {}, 1000);",
], { stdio: ["ignore", "pipe", "ignore"] });
child.stdout.once("data", () => {
  fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(child.pid));
  console.log("ready");
});
// Exit immediately on SIGINT while the descendant stays alive ignoring SIGINT.
process.on("SIGINT", () => process.exit(0));
setInterval(() => {}, 1000);
`,
          ],
          onStdoutLine: (line) => {
            if (line === "ready") ready.resolve();
          },
        });
        await ready.promise;
        descendantPid = Number.parseInt(fs.readFileSync(descendantPidFile, "utf8").trim(), 10);
        expect(Number.isFinite(descendantPid) && descendantPid > 0).toBe(true);

        const isAlive = (pid: number): boolean => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        expect(isAlive(descendantPid)).toBe(true);

        managed.kill("SIGINT", 150);
        await new Promise<void>((resolve) => {
          managed.proc.once("exit", () => resolve());
        });

        // Leader has exited, but the SIGINT-ignoring descendant must still be alive briefly
        // before SIGKILL escalation fires after 150ms.
        expect(isAlive(descendantPid)).toBe(true);

        // Wait up to 2s for SIGKILL grace escalation to reap the surviving descendant.
        const deadline = Date.now() + 2_000;
        while (isAlive(descendantPid) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(isAlive(descendantPid)).toBe(false);
      } finally {
        if (descendantPid) {
          try {
            process.kill(descendantPid, "SIGKILL");
          } catch {
            // already reaped
          }
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
