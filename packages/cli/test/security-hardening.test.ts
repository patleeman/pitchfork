import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PitchforkDaemonConfig } from "../src/config.js";
import { isLoopbackHost, loadDaemonConfig, parseUnauthenticatedNetworkEnv } from "../src/config.js";
import { assertDaemonBindAllowed, startPitchforkDaemon } from "../src/server.js";

const tmpDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(savedEnv)) delete savedEnv[key];
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function baseConfig(
  host: string,
  extra: Partial<PitchforkDaemonConfig> = {},
): PitchforkDaemonConfig {
  return {
    dataDir: makeTmpDir("pf-sec-"),
    host,
    port: 0,
    defaultProvider: "mock",
    maxDepth: 6,
    maxActiveThreads: 16,
    maxDescendantsPerTree: 32,
    sshHosts: {},
    ...extra,
  };
}

describe("non-loopback bind fail-closed", () => {
  it("classifies the full 127.0.0.0/8 block, ::1, and localhost as loopback", () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.2",
      "127.255.255.254",
      "::1",
      "[::1]",
      "localhost",
      "LOCALHOST",
      "::ffff:127.0.0.1",
      "::ffff:127.255.255.254",
    ]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of [
      "0.0.0.0",
      "::",
      "192.168.1.50",
      "10.0.0.1",
      "0127.0.0.1",
      "127.00.0.1",
      "0x7f.0.0.1",
      "0x7f000001",
      "127.1",
      "::ffff:0.0.0.0",
      "::ffff:192.168.1.1",
      "::ffff:0127.0.0.1",
      "::ffff:127.00.0.1",
      "::ffff:0x7f.0.0.1",
      "::ffff:127.256.0.1",
      "::ffff:127.0.0",
      "example.com",
      "",
    ]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  it("rejects non-loopback binds without an API token", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.50"]) {
      expect(() => assertDaemonBindAllowed(baseConfig(host))).toThrow(/non-loopback/);
    }
  });

  it("allows non-loopback binds with an API token", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.50"]) {
      expect(() => assertDaemonBindAllowed(baseConfig(host, { apiToken: "tok" }))).not.toThrow();
    }
  });

  it("allows loopback binds without an API token", () => {
    for (const host of ["127.0.0.1", "127.0.0.2", "::1", "localhost", "::ffff:127.0.0.1"]) {
      expect(() => assertDaemonBindAllowed(baseConfig(host))).not.toThrow();
    }
  });

  it("honors the explicit unsafe escape hatch only when enabled", () => {
    expect(() =>
      assertDaemonBindAllowed(baseConfig("0.0.0.0", { allowUnauthenticatedNetwork: true })),
    ).not.toThrow();
    expect(() =>
      assertDaemonBindAllowed(baseConfig("0.0.0.0", { allowUnauthenticatedNetwork: false })),
    ).toThrow(/non-loopback/);
    expect(parseUnauthenticatedNetworkEnv("1")).toBe(true);
    expect(parseUnauthenticatedNetworkEnv("true")).toBe(true);
    expect(parseUnauthenticatedNetworkEnv("0")).toBe(false);
    expect(parseUnauthenticatedNetworkEnv(undefined)).toBe(false);
  });

  it("refuses startPitchforkDaemon on 0.0.0.0 without a token", async () => {
    await expect(
      startPitchforkDaemon({ config: baseConfig("0.0.0.0"), loadBuiltinExtensions: false }),
    ).rejects.toThrow(/non-loopback/);
  });

  it("starts on 0.0.0.0 with an API token and rejects unauthenticated requests", async () => {
    const daemon = await startPitchforkDaemon({
      config: baseConfig("0.0.0.0", { apiToken: "sec-tok" }),
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      const res = await fetch(`${daemon.baseUrl}/api/v1/settings`);
      expect(res.status).toBe(401);
    } finally {
      await daemon.close();
    }
  });

  it("starts on loopback without a token", async () => {
    const daemon = await startPitchforkDaemon({
      config: baseConfig("127.0.0.1"),
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      expect(daemon.port).toBeGreaterThan(0);
    } finally {
      await daemon.close();
    }
  });
});

describe("PITCHFORK_API_TOKEN_FILE fail-closed", () => {
  it("throws loudly when the token file is missing", () => {
    setEnv("PITCHFORK_API_TOKEN", undefined);
    setEnv("PITCHFORK_API_TOKEN_FILE", path.join(makeTmpDir("pf-tok-"), "missing.token"));
    expect(() => loadDaemonConfig({ dataDir: makeTmpDir("pf-sec-") })).toThrow(
      /PITCHFORK_API_TOKEN_FILE/,
    );
  });

  it("throws loudly when the token file is empty or whitespace-only", () => {
    setEnv("PITCHFORK_API_TOKEN", undefined);
    const dir = makeTmpDir("pf-tok-");
    const file = path.join(dir, "empty.token");
    fs.writeFileSync(file, "  \n\t ");
    setEnv("PITCHFORK_API_TOKEN_FILE", file);
    expect(() => loadDaemonConfig({ dataDir: makeTmpDir("pf-sec-") })).toThrow(
      /PITCHFORK_API_TOKEN_FILE.*empty/i,
    );
  });

  it("throws loudly when the token file is unreadable (a directory)", () => {
    setEnv("PITCHFORK_API_TOKEN", undefined);
    setEnv("PITCHFORK_API_TOKEN_FILE", makeTmpDir("pf-tok-"));
    expect(() => loadDaemonConfig({ dataDir: makeTmpDir("pf-sec-") })).toThrow(
      /PITCHFORK_API_TOKEN_FILE/,
    );
  });

  it("loads a valid token file", () => {
    setEnv("PITCHFORK_API_TOKEN", undefined);
    const file = path.join(makeTmpDir("pf-tok-"), "good.token");
    fs.writeFileSync(file, "  file-token-123 \n");
    setEnv("PITCHFORK_API_TOKEN_FILE", file);
    expect(loadDaemonConfig({ dataDir: makeTmpDir("pf-sec-") }).apiToken).toBe("file-token-123");
  });

  it("loads the unsafe escape hatch from the environment", () => {
    setEnv("PITCHFORK_API_TOKEN", undefined);
    setEnv("PITCHFORK_API_TOKEN_FILE", undefined);
    setEnv("PITCHFORK_UNSAFE_ALLOW_UNAUTHENTICATED_NETWORK", "1");
    expect(loadDaemonConfig({ dataDir: makeTmpDir("pf-sec-") }).allowUnauthenticatedNetwork).toBe(
      true,
    );
  });
});
