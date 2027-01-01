import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  defaultServersFile,
  loadDaemonConfig,
  readServersConfig,
  resolveServerToken,
  startPitchforkDaemon,
  validateServerUrl,
} from "@pitchfork/cli";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const CLI_BIN = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runFk(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [CLI_BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 15_000,
    });
    return { status: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      status: typeof e.code === "number" ? e.code : 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

describe("fk servers multi-server store & CLI", () => {
  it("respects PITCHFORK_SERVERS_FILE and XDG_CONFIG_HOME", () => {
    const origServers = process.env["PITCHFORK_SERVERS_FILE"];
    const origXdg = process.env["XDG_CONFIG_HOME"];
    try {
      delete process.env["PITCHFORK_SERVERS_FILE"];
      process.env["XDG_CONFIG_HOME"] = "/tmp/pf-xdg-test";
      expect(defaultServersFile()).toBe("/tmp/pf-xdg-test/pitchfork/servers.json");

      process.env["PITCHFORK_SERVERS_FILE"] = "/tmp/custom-servers.json";
      expect(defaultServersFile()).toBe("/tmp/custom-servers.json");
    } finally {
      if (origServers === undefined) delete process.env["PITCHFORK_SERVERS_FILE"];
      else process.env["PITCHFORK_SERVERS_FILE"] = origServers;
      if (origXdg === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = origXdg;
    }
  });

  it("validates URLs strictly and rejects plaintext tokens and prototype pollution", () => {
    expect(validateServerUrl("https://daemon.example.com/")).toBe("https://daemon.example.com");
    expect(validateServerUrl("http://127.0.0.1:4790")).toBe("http://127.0.0.1:4790");

    for (const bad of [
      "ws://127.0.0.1:4790",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "localhost:4790",
      "//daemon.example.com",
      "http://user:pass@127.0.0.1:4790",
      "https://daemon.example.com?token=secret",
      "not-a-url",
    ]) {
      expect(() => validateServerUrl(bad), `should reject ${bad}`).toThrow();
    }

    const dir = makeTmpDir("pf-servers-bad-");
    const file = path.join(dir, "servers.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        servers: [{ id: "a", name: "A", url: "http://127.0.0.1:4790", token: "plaintext" }],
      }),
      "utf8",
    );
    expect(() => readServersConfig(file)).toThrow(/plaintext/i);

    fs.writeFileSync(file, '{"__proto__":{"polluted":true},"servers":[]}', "utf8");
    expect(() => readServersConfig(file)).toThrow(/forbidden key/i);
  });

  it("manages add/list/use/remove with atomic 0o600 permissions and rejects bad schemes", async () => {
    const dir = makeTmpDir("pf-servers-cli-");
    const serversFile = path.join(dir, "config", "servers.json");
    const tokenFile = path.join(dir, "alpha.token");
    fs.writeFileSync(tokenFile, "secret-alpha-token\n", { encoding: "utf8", mode: 0o600 });
    const env = { PITCHFORK_SERVERS_FILE: serversFile };

    // Add first server
    const addA = await runFk(
      [
        "servers",
        "add",
        "Alpha Box",
        "http://127.0.0.1:4790/",
        "--token-file",
        tokenFile,
        "--json",
      ],
      env,
    );
    expect(addA.status, addA.stderr).toBe(0);
    const mode = fs.statSync(serversFile).mode & 0o777;
    expect(mode).toBe(0o600);

    // Ensure plaintext token is never stored in servers.json!
    const rawJson = fs.readFileSync(serversFile, "utf8");
    expect(rawJson).not.toContain("secret-alpha-token");

    // Add second server
    const addB = await runFk(["servers", "add", "beta", "https://beta.example.com", "--json"], env);
    expect(addB.status, addB.stderr).toBe(0);

    // Duplicate name rejected
    const dup = await runFk(["servers", "add", "BETA", "https://other.example.com"], env);
    expect(dup.status).not.toBe(0);

    // Bad URL scheme rejected
    const badScheme = await runFk(["servers", "add", "bad", "ftp://example.com"], env);
    expect(badScheme.status).not.toBe(0);

    // Use by name
    const useRes = await runFk(["servers", "use", "Alpha Box", "--json"], env);
    expect(useRes.status, useRes.stderr).toBe(0);
    expect((JSON.parse(useRes.stdout) as { active: string }).active).toBe("alpha-box");

    // List
    const listRes = await runFk(["servers", "list", "--json"], env);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      active: string;
      servers: { id: string; name: string; url: string; tokenFile?: string }[];
    };
    expect(listJson.active).toBe("alpha-box");
    expect(listJson.servers).toEqual([
      {
        id: "alpha-box",
        name: "Alpha Box",
        url: "http://127.0.0.1:4790",
        tokenFile,
      },
      {
        id: "beta",
        name: "beta",
        url: "https://beta.example.com",
      },
    ]);

    // Human list shows active marker and never leaks token secret
    const humanList = await runFk(["servers", "list"], env);
    expect(humanList.status).toBe(0);
    expect(humanList.stdout).toContain("* alpha-box");
    expect(humanList.stdout).not.toContain("secret-alpha-token");

    // Remove active clears active pointer
    const rmRes = await runFk(["servers", "remove", "alpha-box", "--json"], env);
    expect(rmRes.status, rmRes.stderr).toBe(0);
    const afterRm = readServersConfig(serversFile);
    expect(afterRm.active).toBeUndefined();
    expect(afterRm.servers.map((s) => s.id)).toEqual(["beta"]);
    expect(fs.statSync(serversFile).mode & 0o777).toBe(0o600);
  });

  it("resolves --server (before & after subcommand), tokenFile, and falls back to PITCHFORK_URL when omitted", async () => {
    const dir = makeTmpDir("pf-servers-daemon-");
    const serversFile = path.join(dir, "servers.json");
    const tokenFile = path.join(dir, "daemon.tok");
    fs.writeFileSync(tokenFile, "server-profile-secret\n", { encoding: "utf8", mode: 0o600 });

    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "server-profile-secret",
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
    });

    try {
      const env = { PITCHFORK_SERVERS_FILE: serversFile };
      const addRes = await runFk(
        ["servers", "add", "alpha", daemon.baseUrl, "--token-file", tokenFile],
        env,
      );
      expect(addRes.status, addRes.stderr).toBe(0);

      // Leading --server
      const leading = await runFk(["--server", "alpha", "ext", "list", "--json"], env);
      expect(leading.status, leading.stderr).toBe(0);
      expect(JSON.parse(leading.stdout)).toEqual({ extensions: [] });

      // Trailing --server
      const trailing = await runFk(["ext", "list", "--server", "alpha", "--json"], env);
      expect(trailing.status, trailing.stderr).toBe(0);
      expect(JSON.parse(trailing.stdout)).toEqual({ extensions: [] });

      // Missing --server fails closed
      const missing = await runFk(["--server", "does-not-exist", "ext", "list", "--json"], env);
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toMatch(/not found/i);

      // Unreadable / empty / symlink / oversized tokenFile fails closed
      expect(() =>
        resolveServerToken({
          id: "x",
          name: "x",
          url: "http://127.0.0.1:4790",
          tokenFile: path.join(dir, "missing.tok"),
        }),
      ).toThrow(/could not be read/i);

      const symTok = path.join(dir, "link.tok");
      fs.symlinkSync(tokenFile, symTok);
      expect(() =>
        resolveServerToken({
          id: "x",
          name: "x",
          url: "http://127.0.0.1:4790",
          tokenFile: symTok,
        }),
      ).toThrow(/symlink/i);

      const bigTok = path.join(dir, "big.tok");
      fs.writeFileSync(bigTok, "a".repeat(70 * 1024), { encoding: "utf8", mode: 0o600 });
      expect(() =>
        resolveServerToken({
          id: "x",
          name: "x",
          url: "http://127.0.0.1:4790",
          tokenFile: bigTok,
        }),
      ).toThrow(/maximum size/i);

      // Real FIFO passed as tokenFile MUST fail immediately without hanging
      if (process.platform !== "win32") {
        const fifoPath = path.join(dir, "token.fifo");
        execFileSync("mkfifo", [fifoPath]);
        expect(() =>
          resolveServerToken({
            id: "fifo",
            name: "fifo",
            url: "http://127.0.0.1:4790",
            tokenFile: fifoPath,
          }),
        ).toThrow(/regular file/i);
      }

      // Ambient PITCHFORK_API_TOKEN MUST NOT leak into a selected server profile with no tokenFile!
      const noTokAdd = await runFk(["servers", "add", "notoken", daemon.baseUrl], env);
      expect(noTokAdd.status, noTokAdd.stderr).toBe(0);
      const isolated = await runFk(["--server", "notoken", "ext", "list", "--json"], {
        ...env,
        PITCHFORK_API_TOKEN: "server-profile-secret",
      });
      expect(isolated.status).not.toBe(0);
      expect(isolated.stderr).toMatch(/401|Unauthorized/i);

      // Saved active profile (without explicit --server) MUST NOT leak ambient PITCHFORK_API_TOKEN!
      const useNoTok = await runFk(["servers", "use", "notoken"], env);
      expect(useNoTok.status, useNoTok.stderr).toBe(0);
      const isolatedActive = await runFk(["thread", "list"], {
        ...env,
        PITCHFORK_API_TOKEN: "server-profile-secret",
      });
      expect(isolatedActive.status).not.toBe(0);
      expect(isolatedActive.stderr).toMatch(/401|Unauthorized/i);

      // Fallback to PITCHFORK_URL when --server is omitted
      const fallback = await runFk(["ext", "list", "--json"], {
        ...env,
        PITCHFORK_URL: daemon.baseUrl,
        PITCHFORK_API_TOKEN: "server-profile-secret",
      });
      expect(fallback.status, fallback.stderr).toBe(0);
      expect(JSON.parse(fallback.stdout)).toEqual({ extensions: [] });
    } finally {
      await daemon.close();
    }
  });
});
