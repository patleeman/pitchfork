import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  addServerProfile,
  allocateProfilePort,
  buildPairingUri,
  daemonInstancePath,
  defaultProfilesDir,
  ensureDaemonInstance,
  isDefaultDataDir,
  isProcessAlive,
  isValidProfileAccent,
  isValidProfileService,
  isVerifiedDaemonProcess,
  launchdLabel,
  launchdPlistPath,
  loadDaemonConfig,
  parsePairingUri,
  profileEnvPath,
  readDaemonInstance,
  readServersConfig,
  removeProfile,
  renderLaunchdPlist,
  renderProfileEnvFile,
  renderSystemdInstanceDropIn,
  renderSystemdTemplateUnit,
  renderSystemdUnit,
  seedBaseWikiOneWay,
  startPitchforkDaemon,
  stopDaemon,
  systemdInstanceDropInPath,
  systemdServiceName,
  systemdTemplateUnitPath,
  systemdUnitPath,
  usedPortsFromConfig,
  useServerProfile,
  verifyDaemonInstanceId,
  writeDaemonDiscovery,
  writeProfileTokenFile,
  writeServersConfig,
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await stopDaemon(dir).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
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
      timeout: 20_000,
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

describe("servers.json additive profile schema", () => {
  it("validates new profile fields and preserves unknown keys across round-trips", () => {
    const dir = makeTmpDir("pf-profile-schema-");
    const file = path.join(dir, "servers.json");
    fs.writeFileSync(
      file,
      JSON.stringify(
        {
          active: "work",
          futureTopLevel: { version: 2 },
          servers: [
            {
              id: "work",
              name: "Work",
              url: "http://127.0.0.1:4791/",
              kind: "local",
              accent: "amber",
              isolation: "isolated-env",
              dataDir: path.join(dir, "work-data"),
              service: "pitchfork@work.service",
              instanceId: "inst_01TESTINSTANCE000000000001",
              defaultCwd: path.join(dir, "repo"),
              baseWiki: {
                source: path.join(dir, "base-wiki"),
                paths: ["/domains/writing-style.md"],
                commit: "abcdef123456",
              },
              futureProfileKey: { enabled: true },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const loaded = readServersConfig(file);
    expect(loaded.servers[0]).toMatchObject({
      id: "work",
      name: "Work",
      url: "http://127.0.0.1:4791",
      kind: "local",
      accent: "amber",
      isolation: "isolated-env",
      service: "pitchfork@work.service",
      instanceId: "inst_01TESTINSTANCE000000000001",
    });

    // Mutating and writing back must preserve unknown top-level and profile keys.
    useServerProfile("work", file);
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(raw["futureTopLevel"]).toEqual({ version: 2 });
    const first = (raw["servers"] as Record<string, unknown>[])[0]!;
    expect(first["futureProfileKey"]).toEqual({ enabled: true });
    expect(first["token"]).toBeUndefined();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("rejects invalid profile fields, traversal, plaintext tokens, and symlinked servers.json", () => {
    const dir = makeTmpDir("pf-profile-invalid-");
    const file = path.join(dir, "servers.json");
    const cases: Record<string, unknown>[] = [
      { id: "a", name: "A", url: "http://127.0.0.1:4791", kind: "hybrid" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", accent: "#ff0000" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", isolation: "magic" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", dataDir: "relative/path" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", dataDir: "/tmp/../etc" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", service: "bad/unit.service" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", service: "bad;rm -rf /" },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", instanceId: "a/b" },
      {
        id: "a",
        name: "A",
        url: "http://127.0.0.1:4791",
        baseWiki: { source: "/tmp/wiki", paths: ["../secret.md"] },
      },
      { id: "a", name: "A", url: "http://127.0.0.1:4791", token: "plaintext-secret" },
    ];
    for (const entry of cases) {
      fs.writeFileSync(file, JSON.stringify({ servers: [entry] }), "utf8");
      expect(() => readServersConfig(file), JSON.stringify(entry)).toThrow();
    }

    // Symlinked servers.json rejected on both read and write.
    const real = path.join(dir, "real.json");
    const link = path.join(dir, "link.json");
    writeServersConfig({ servers: [] }, real);
    fs.symlinkSync(real, link);
    expect(() => readServersConfig(link)).toThrow(/symlink/i);
    expect(() => writeServersConfig({ servers: [] }, link)).toThrow(/symlink/i);

    expect(isValidProfileAccent("teal")).toBe(true);
    expect(isValidProfileAccent("neon")).toBe(false);
    expect(isValidProfileService("pitchfork@acme_1.service")).toBe(true);
    expect(isValidProfileService("../pitchfork.service")).toBe(false);
  });

  it("writes managed token files with 0o700 dir, 0o600 mode, and refuses overwrite or symlink", () => {
    const dir = makeTmpDir("pf-profile-tok-");
    const serversFile = path.join(dir, "servers.json");
    const tokPath = writeProfileTokenFile(serversFile, "acme", "secret-token-value");
    expect(tokPath).toBe(path.join(dir, "tokens", "acme.token"));
    expect(fs.readFileSync(tokPath, "utf8")).toBe("secret-token-value\n");
    expect(fs.statSync(path.dirname(tokPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(tokPath).mode & 0o777).toBe(0o600);
    expect(() => writeProfileTokenFile(serversFile, "acme", "other")).toThrow(/exists/i);
    expect(() => writeProfileTokenFile(serversFile, "../escape", "x")).toThrow(/Invalid/i);
  });
});

describe("persistent daemon instanceId and /health exposure", () => {
  it("persists an immutable 0o600 instance.json and rejects symlinks/corruption", () => {
    const dir = makeTmpDir("pf-inst-");
    const first = ensureDaemonInstance(dir);
    expect(first.instanceId).toMatch(/^inst_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(fs.statSync(daemonInstancePath(dir)).mode & 0o777).toBe(0o600);

    const second = ensureDaemonInstance(dir);
    expect(second).toEqual(first);
    expect(readDaemonInstance(dir)).toEqual(first);

    // Corrupt instance.json fails closed (never rotates silently).
    const corruptDir = makeTmpDir("pf-inst-corrupt-");
    fs.writeFileSync(daemonInstancePath(corruptDir), "{broken", "utf8");
    expect(() => ensureDaemonInstance(corruptDir)).toThrow();

    // Symlinked instance.json fails closed.
    const symDir = makeTmpDir("pf-inst-sym-");
    fs.symlinkSync(daemonInstancePath(dir), daemonInstancePath(symDir));
    expect(() => readDaemonInstance(symDir)).toThrow(/symlink/i);
  });

  it("exposes stable instanceId on /health and /api/v1/status and detects mismatch", async () => {
    const dir = makeTmpDir("pf-inst-daemon-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon1 = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
    });
    const instId = daemon1.instanceId;
    try {
      const h1 = (await (await fetch(`${daemon1.baseUrl}/health`)).json()) as {
        ok: boolean;
        instanceId: string;
      };
      expect(h1.ok).toBe(true);
      expect(h1.instanceId).toBe(instId);

      const s1 = (await (await fetch(`${daemon1.baseUrl}/api/v1/status`)).json()) as {
        instanceId: string;
      };
      expect(s1.instanceId).toBe(instId);

      const matched = await verifyDaemonInstanceId(daemon1.baseUrl, instId);
      expect(matched.matched).toBe(true);
      expect(matched.mismatch).toBe(false);

      const mismatched = await verifyDaemonInstanceId(
        daemon1.baseUrl,
        "inst_00000000000000000000000000",
      );
      expect(mismatched.matched).toBe(false);
      expect(mismatched.mismatch).toBe(true);
      expect(mismatched.actualInstanceId).toBe(instId);
    } finally {
      await daemon1.close();
    }

    // Restarting preserves exact same instanceId.
    const daemon2 = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
    });
    try {
      expect(daemon2.instanceId).toBe(instId);
    } finally {
      await daemon2.close();
    }
  });
});

describe("parameterized systemd and launchd service templates", () => {
  it("preserves default unit names and parameterizes named profile units safely", () => {
    expect(systemdServiceName()).toBe("pitchfork.service");
    expect(systemdServiceName("work")).toBe("pitchfork@work.service");
    expect(systemdUnitPath(undefined, "/tmp/cfg")).toBe("/tmp/cfg/systemd/user/pitchfork.service");
    expect(systemdTemplateUnitPath("/tmp/cfg")).toBe("/tmp/cfg/systemd/user/pitchfork@.service");
    expect(systemdUnitPath("work", "/tmp/cfg")).toBe("/tmp/cfg/systemd/user/pitchfork@.service");
    expect(systemdInstanceDropInPath("work", "/tmp/cfg")).toBe(
      "/tmp/cfg/systemd/user/pitchfork@work.service.d/10-profile.conf",
    );
    expect(profileEnvPath("work", "/tmp/cfg")).toBe("/tmp/cfg/pitchfork/profiles/work.env");
    expect(launchdLabel()).toBe("com.pitchfork.fkd");
    expect(launchdLabel("work")).toBe("com.pitchfork.fkd.work");
    expect(launchdPlistPath("work", "/Users/dev")).toBe(
      "/Users/dev/Library/LaunchAgents/com.pitchfork.fkd.work.plist",
    );

    // Reject injection attempts.
    for (const bad of ["../x", "a/b", "work;id", "work\nfoo", "work@other", ""]) {
      expect(() => systemdServiceName(bad), bad).toThrow();
      expect(() => launchdLabel(bad), bad).toThrow();
    }

    const defaultUnit = renderSystemdUnit({
      dataDir: "/home/dev/.local/share/pitchfork",
      nodeBin: "/usr/bin/node",
      daemonBin: "/opt/fkd/daemon-bin.js",
      host: "127.0.0.1",
      port: 4790,
      homeDir: "/home/dev",
      pathEnv: "/usr/bin:/bin",
    });
    expect(defaultUnit).toContain("ExecStart=/usr/bin/node /opt/fkd/daemon-bin.js");
    expect(defaultUnit).toContain("--port 4790");

    const tpl = renderSystemdTemplateUnit({
      nodeBin: "/usr/bin/node",
      daemonBin: "/opt/fkd/daemon-bin.js",
      configHome: "/home/dev/.config",
      homeDir: "/home/dev",
      pathEnv: "/usr/bin:/bin",
    });
    expect(tpl).toContain("Description=Pitchfork (fkd) Profile Daemon (%i)");
    expect(tpl).toContain("EnvironmentFile=/home/dev/.config/pitchfork/profiles/%i.env");

    const envFile = renderProfileEnvFile({
      dataDir: "/home/dev/.local/share/pitchfork-profiles/work",
      host: "127.0.0.1",
      port: 4791,
      tokenFile: "/home/dev/.config/pitchfork/tokens/work.token",
      isolatedHome: true,
    });
    expect(envFile).toContain("PITCHFORK_PORT=4791");
    expect(envFile).toContain(
      "PITCHFORK_API_TOKEN_FILE=/home/dev/.config/pitchfork/tokens/work.token",
    );
    expect(envFile).toContain("PITCHFORK_ISOLATED_HOME=1");
    expect(() =>
      renderProfileEnvFile({
        dataDir: "/tmp/a\nINJECT=1",
        host: "127.0.0.1",
        port: 4791,
      }),
    ).toThrow(/control characters/i);

    const dropIn = renderSystemdInstanceDropIn({
      dataDir: "/home/dev/.local/share/pitchfork-profiles/work",
      envFile: "/home/dev/.config/pitchfork/profiles/work.env",
    });
    expect(dropIn).toContain(
      "StandardOutput=append:/home/dev/.local/share/pitchfork-profiles/work/fkd.log",
    );

    const plist = renderLaunchdPlist({
      profileId: "work",
      dataDir: "/Users/dev/.local/share/pitchfork-profiles/work",
      nodeBin: "/usr/local/bin/node",
      daemonBin: "/opt/fkd/daemon-bin.js",
      host: "127.0.0.1",
      port: 4791,
      tokenFile: "/Users/dev/.config/pitchfork/tokens/work.token",
      homeDir: "/Users/dev",
      pathEnv: "/usr/bin:/bin",
      isolatedHome: true,
    });
    expect(plist).toContain("<string>com.pitchfork.fkd.work</string>");
    expect(plist).toContain("<key>PITCHFORK_API_TOKEN_FILE</key>");
    expect(plist).toContain("<key>PITCHFORK_ISOLATED_HOME</key><string>1</string>");
  });
});

describe("port auto-allocation and pairing URI metadata", () => {
  it("avoids default port 4790, configured profile ports, and occupied sockets", async () => {
    const busy = net.createServer();
    await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", () => resolve()));
    const busyPort = (busy.address() as net.AddressInfo).port;
    try {
      const reserved = usedPortsFromConfig({
        servers: [{ id: "a", name: "A", url: `http://127.0.0.1:${busyPort + 1}` }],
      });
      expect(reserved.has(4790)).toBe(true);
      expect(reserved.has(busyPort + 1)).toBe(true);

      const picked = await allocateProfilePort({
        host: "127.0.0.1",
        reservedPorts: reserved,
        startPort: busyPort,
        maxAttempts: 20,
      });
      expect(picked).not.toBe(4790);
      expect(picked).not.toBe(busyPort);
      expect(picked).not.toBe(busyPort + 1);
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  });

  it("round-trips accent and instanceId in pairing URIs", () => {
    const uri = buildPairingUri({
      url: "https://acme.example.com:4791",
      hostName: "Acme",
      token: "tok_123",
      accent: "amber",
      instanceId: "inst_01TESTINSTANCE000000000001",
    });
    const parsed = parsePairingUri(uri);
    expect(parsed).toEqual({
      url: "https://acme.example.com:4791",
      hostName: "Acme",
      token: "tok_123",
      accent: "amber",
      instanceId: "inst_01TESTINSTANCE000000000001",
    });
  });
});

describe("one-way base wiki seeding", () => {
  it("copies allowed markdown with zero git remotes and excludes monologue/projects by default", () => {
    const dir = makeTmpDir("pf-base-wiki-");
    const src = path.join(dir, "base");
    const dst = path.join(dir, "target-wiki");
    fs.mkdirSync(path.join(src, "domains"), { recursive: true });
    fs.mkdirSync(path.join(src, "monologue"), { recursive: true });
    fs.mkdirSync(path.join(src, "projects"), { recursive: true });
    fs.writeFileSync(path.join(src, "domains", "style.md"), "# Style\nKeep it clear.\n", "utf8");
    fs.writeFileSync(
      path.join(src, "monologue", "private-diary.md"),
      "private monologue\n",
      "utf8",
    );
    fs.writeFileSync(path.join(src, "monologue", "notes.md"), "private monologue notes\n", "utf8");
    fs.writeFileSync(path.join(src, "projects", "secret.md"), "private project\n", "utf8");

    const meta = seedBaseWikiOneWay(src, dst);
    expect(meta.source).toBe(src);
    expect(fs.existsSync(path.join(dst, "domains", "style.md"))).toBe(true);
    expect(fs.existsSync(path.join(dst, "monologue", "private-diary.md"))).toBe(false);
    expect(fs.existsSync(path.join(dst, "projects", "secret.md"))).toBe(false);
    if (fs.existsSync(path.join(dst, "monologue", "notes.md"))) {
      expect(fs.readFileSync(path.join(dst, "monologue", "notes.md"), "utf8")).not.toContain(
        "private monologue notes",
      );
    }

    const remotes = execFileSync("git", ["-C", dst, "remote"], { encoding: "utf8" }).trim();
    expect(remotes).toBe("");

    // Symlinks inside source must be rejected.
    fs.symlinkSync(path.join(src, "monologue", "notes.md"), path.join(src, "domains", "link.md"));
    const dst2 = path.join(dir, "target-wiki-2");
    expect(() => seedBaseWikiOneWay(src, dst2)).toThrow(/symlink/i);

    // Remote URLs rejected in Phase 1.
    expect(() => seedBaseWikiOneWay("https://example.com/wiki.git", dst2)).toThrow(/Phase 1/i);
  });
});

describe("fk profile CLI lifecycle and --profile routing", () => {
  it("creates local & remote profiles, enforces safe remove/--delete-data, and checks instanceId mismatch", async () => {
    const dir = makeTmpDir("pf-profile-cli-");
    const serversFile = path.join(dir, "config", "servers.json");
    const xdgData = path.join(dir, "xdg-data");
    const baseWiki = path.join(dir, "base-wiki");
    fs.mkdirSync(path.join(baseWiki, "domains"), { recursive: true });
    fs.writeFileSync(path.join(baseWiki, "domains", "writing.md"), "# Writing\n", "utf8");
    const env = {
      PITCHFORK_SERVERS_FILE: serversFile,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: path.join(dir, "config-home"),
    };

    // Create local profile offline (--no-service --no-start) with sibling profiles dir.
    const created = await runFk(
      [
        "profile",
        "create",
        "Work Space",
        "--accent",
        "amber",
        "--isolated-env",
        "--base-wiki",
        baseWiki,
        "--no-service",
        "--no-start",
        "--use",
        "--json",
      ],
      env,
    );
    expect(created.status, created.stderr).toBe(0);
    const createdJson = JSON.parse(created.stdout) as {
      ok: boolean;
      active: string;
      notice: string;
      profile: {
        id: string;
        url: string;
        kind: string;
        accent: string;
        isolation: string;
        dataDir: string;
        tokenFile: string;
        instanceId: string;
      };
    };
    expect(createdJson.ok).toBe(true);
    expect(createdJson.active).toBe("work-space");
    expect(createdJson.profile.kind).toBe("local");
    expect(createdJson.profile.accent).toBe("amber");
    expect(createdJson.profile.isolation).toBe("isolated-env");
    expect(createdJson.profile.instanceId).toMatch(/^inst_/);
    expect(createdJson.profile.dataDir).toBe(
      path.join(xdgData, "pitchfork-profiles", "work-space"),
    );
    expect(createdJson.notice).toMatch(/isolated-env/i);
    expect(fs.statSync(createdJson.profile.tokenFile).mode & 0o777).toBe(0o600);
    expect(
      fs.existsSync(path.join(createdJson.profile.dataDir, "wiki", "domains", "writing.md")),
    ).toBe(true);
    expect(fs.readFileSync(serversFile, "utf8")).not.toContain(
      fs.readFileSync(createdJson.profile.tokenFile, "utf8").trim(),
    );

    // Add remote profile via add-remote alias.
    const remoteRes = await runFk(
      [
        "profile",
        "add-remote",
        "Client Box",
        "https://client.example.com:4790",
        "--accent",
        "teal",
        "--json",
      ],
      env,
    );
    expect(remoteRes.status, remoteRes.stderr).toBe(0);

    // List shows both profiles.
    const listRes = await runFk(["profile", "list", "--json"], env);
    expect(listRes.status, listRes.stderr).toBe(0);
    const listJson = JSON.parse(listRes.stdout) as {
      active: string;
      profiles: { id: string; kind: string; active: boolean }[];
    };
    expect(listJson.active).toBe("work-space");
    expect(listJson.profiles.map((p) => p.id)).toEqual(["work-space", "client-box"]);

    // Conflicting --profile and --server flags fail closed.
    const conflict = await runFk(
      ["--profile", "work-space", "--server", "client-box", "ext", "list"],
      env,
    );
    expect(conflict.status).not.toBe(0);
    expect(conflict.stderr).toMatch(/Conflicting/i);

    // Remove without --delete-data preserves dataDir and clears active (never promotes client-box!).
    const rmKeep = await runFk(["profile", "remove", "work-space", "--json"], env);
    expect(rmKeep.status, rmKeep.stderr).toBe(0);
    expect(fs.existsSync(createdJson.profile.dataDir)).toBe(true);
    expect(fs.existsSync(createdJson.profile.tokenFile)).toBe(false);
    expect(readServersConfig(serversFile).active).toBeUndefined();

    // Removing a profile bound to defaultDataDir with --delete-data MUST be refused.
    const defaultDir = path.join(xdgData, "pitchfork");
    fs.mkdirSync(defaultDir, { recursive: true });
    addServerProfile(
      {
        id: "main-local",
        name: "Main Local",
        url: "http://127.0.0.1:4790",
        kind: "local",
        dataDir: defaultDir,
      },
      serversFile,
    );
    const refuseDefault = await runFk(
      ["profile", "remove", "main-local", "--delete-data", "--json"],
      env,
    );
    expect(refuseDefault.status).not.toBe(0);
    expect(refuseDefault.stderr).toMatch(/default/i);
    expect(fs.existsSync(defaultDir)).toBe(true);

    // Cleanly delete a managed local profile with --delete-data.
    const delTarget = await runFk(
      ["profile", "create", "Temp One", "--no-service", "--no-start", "--json"],
      env,
    );
    expect(delTarget.status, delTarget.stderr).toBe(0);
    const delJson = JSON.parse(delTarget.stdout) as { profile: { dataDir: string } };
    expect(fs.existsSync(delJson.profile.dataDir)).toBe(true);
    const rmPurge = await runFk(["profile", "remove", "temp-one", "--delete-data", "--json"], env);
    expect(rmPurge.status, rmPurge.stderr).toBe(0);
    expect(fs.existsSync(delJson.profile.dataDir)).toBe(false);

    // Verify status detects instanceId mismatch against a live daemon and fails closed.
    const liveDir = makeTmpDir("pf-profile-live-");
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const live = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: liveDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
    });
    try {
      addServerProfile(
        {
          id: "mismatched",
          name: "Mismatched",
          url: live.baseUrl,
          kind: "remote",
          instanceId: "inst_00000000000000000000000000",
        },
        serversFile,
      );
      const statusMismatch = await runFk(["profile", "status", "mismatched", "--json"], env);
      expect(statusMismatch.status).not.toBe(0);
      const mismatchPayload = JSON.parse(statusMismatch.stdout) as {
        instanceMismatch: boolean;
        actualInstanceId: string;
      };
      expect(mismatchPayload.instanceMismatch).toBe(true);
      expect(mismatchPayload.actualInstanceId).toBe(live.instanceId);

      // Leading --profile works against a live daemon.
      addServerProfile(
        {
          id: "matched-live",
          name: "Matched Live",
          url: live.baseUrl,
          kind: "remote",
          instanceId: live.instanceId,
        },
        serversFile,
      );
      const viaProfile = await runFk(["--profile", "matched-live", "ext", "list", "--json"], env);
      expect(viaProfile.status, viaProfile.stderr).toBe(0);
      expect(JSON.parse(viaProfile.stdout)).toEqual({ extensions: [] });
    } finally {
      await live.close();
    }

    // Sanity check defaultProfilesDir helper is sibling to pitchfork.
    expect(path.basename(defaultProfilesDir())).toBe("pitchfork-profiles");
  }, 30_000);
});

describe("tier-3 security and correctness regressions", () => {
  it("refuses deleting symlinked ancestors or ancestors of defaultDataDir", async () => {
    const dir = makeTmpDir("pf-reg-anc-");
    const origXdg = process.env["XDG_DATA_HOME"];
    const origServers = process.env["PITCHFORK_SERVERS_FILE"];
    const xdgData = path.join(dir, "xdg");
    const serversFile = path.join(dir, "servers.json");
    const defaultDir = path.join(xdgData, "pitchfork");
    const profilesRoot = path.join(xdgData, "pitchfork-profiles");
    const realOutside = path.join(dir, "outside");
    const symlinkAncestor = path.join(profilesRoot, "link-parent");
    const insideTarget = path.join(symlinkAncestor, "prof-a");
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.mkdirSync(profilesRoot, { recursive: true });
    fs.mkdirSync(path.join(realOutside, "prof-a"), { recursive: true });
    fs.symlinkSync(realOutside, symlinkAncestor);

    process.env["XDG_DATA_HOME"] = xdgData;
    process.env["PITCHFORK_SERVERS_FILE"] = serversFile;
    try {
      // 1. Symlinked ancestor inside profilesRoot MUST be refused.
      addServerProfile(
        {
          id: "sym-anc",
          name: "Sym Anc",
          url: "http://127.0.0.1:4795",
          kind: "local",
          dataDir: insideTarget,
        },
        serversFile,
      );
      await expect(removeProfile("sym-anc", { deleteData: true, serversFile })).rejects.toThrow(
        /symlink/i,
      );
      expect(fs.existsSync(path.join(realOutside, "prof-a"))).toBe(true);

      // 2. Ancestor of defaultDataDir (xdgData) MUST be refused.
      addServerProfile(
        {
          id: "anc-default",
          name: "Anc Default",
          url: "http://127.0.0.1:4796",
          kind: "local",
          dataDir: xdgData,
        },
        serversFile,
      );
      await expect(removeProfile("anc-default", { deleteData: true, serversFile })).rejects.toThrow(
        /refusing/i,
      );
      expect(fs.existsSync(defaultDir)).toBe(true);

      // 3. Target outside profilesRoot MUST be refused on --delete-data.
      const externalDir = path.join(dir, "external-prof");
      fs.mkdirSync(externalDir, { recursive: true });
      addServerProfile(
        {
          id: "ext-prof",
          name: "Ext Prof",
          url: "http://127.0.0.1:4797",
          kind: "local",
          dataDir: externalDir,
        },
        serversFile,
      );
      await expect(removeProfile("ext-prof", { deleteData: true, serversFile })).rejects.toThrow(
        /strictly inside/i,
      );
      expect(fs.existsSync(externalDir)).toBe(true);
    } finally {
      if (origXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = origXdg;
      if (origServers === undefined) delete process.env["PITCHFORK_SERVERS_FILE"];
      else process.env["PITCHFORK_SERVERS_FILE"] = origServers;
    }
  });

  it("fails closed when systemctl disable fails during remove --delete-data", async () => {
    if (process.platform !== "linux") return;
    const dir = makeTmpDir("pf-reg-svc-");
    const origPath = process.env["PATH"];
    const origXdgData = process.env["XDG_DATA_HOME"];
    const origXdgCfg = process.env["XDG_CONFIG_HOME"];
    const origServers = process.env["PITCHFORK_SERVERS_FILE"];
    const fakeBin = path.join(dir, "bin");
    const xdgData = path.join(dir, "data");
    const xdgCfg = path.join(dir, "cfg");
    const serversFile = path.join(dir, "servers.json");
    const profDir = path.join(xdgData, "pitchfork-profiles", "svcfail");
    const envFile = path.join(xdgCfg, "pitchfork", "profiles", "svcfail.env");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, "PITCHFORK_PORT=4798\n", { encoding: "utf8", mode: 0o600 });

    const fakeSystemctl = path.join(fakeBin, "systemctl");
    fs.writeFileSync(fakeSystemctl, '#!/bin/sh\necho "permission denied" >&2\nexit 1\n', {
      encoding: "utf8",
      mode: 0o755,
    });

    process.env["PATH"] = `${fakeBin}${path.delimiter}${origPath ?? ""}`;
    process.env["XDG_DATA_HOME"] = xdgData;
    process.env["XDG_CONFIG_HOME"] = xdgCfg;
    process.env["PITCHFORK_SERVERS_FILE"] = serversFile;
    try {
      addServerProfile(
        {
          id: "svcfail",
          name: "Svc Fail",
          url: "http://127.0.0.1:4798",
          kind: "local",
          dataDir: profDir,
          service: "pitchfork@svcfail.service",
        },
        serversFile,
      );
      await expect(removeProfile("svcfail", { deleteData: true, serversFile })).rejects.toThrow(
        /Failed to disable systemd unit/i,
      );
      // Both dataDir and envFile MUST remain intact on service-disable failure.
      expect(fs.existsSync(profDir)).toBe(true);
      expect(fs.existsSync(envFile)).toBe(true);
      expect(readServersConfig(serversFile).servers.map((s) => s.id)).toEqual(["svcfail"]);
    } finally {
      if (origPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = origPath;
      if (origXdgData === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = origXdgData;
      if (origXdgCfg === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = origXdgCfg;
      if (origServers === undefined) delete process.env["PITCHFORK_SERVERS_FILE"];
      else process.env["PITCHFORK_SERVERS_FILE"] = origServers;
    }
  });

  it("rejects top-level plaintext token and tightens pre-existing tokens/ dir to 0o700", () => {
    const dir = makeTmpDir("pf-reg-tok-");
    const file = path.join(dir, "servers.json");
    fs.writeFileSync(file, JSON.stringify({ token: "top-secret", servers: [] }), "utf8");
    expect(() => readServersConfig(file)).toThrow(/top-level.*token/i);

    const tokensDir = path.join(dir, "tokens");
    fs.mkdirSync(tokensDir, { mode: 0o755 });
    fs.chmodSync(tokensDir, 0o755);
    writeProfileTokenFile(file, "tighten", "tok-val");
    expect(fs.statSync(tokensDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(tokensDir, "tighten.token")).mode & 0o777).toBe(0o600);
  });

  it("rejects symlink and FIFO for PITCHFORK_API_TOKEN_FILE in loadDaemonConfig", () => {
    const dir = makeTmpDir("pf-reg-cfg-tok-");
    const real = path.join(dir, "real.token");
    const link = path.join(dir, "link.token");
    fs.writeFileSync(real, "secret\n", { encoding: "utf8", mode: 0o600 });
    fs.symlinkSync(real, link);

    const origFile = process.env["PITCHFORK_API_TOKEN_FILE"];
    const origInline = process.env["PITCHFORK_API_TOKEN"];
    delete process.env["PITCHFORK_API_TOKEN"];
    try {
      process.env["PITCHFORK_API_TOKEN_FILE"] = link;
      expect(() => loadDaemonConfig({ dataDir: dir })).toThrow(/symlink/i);

      if (process.platform !== "win32") {
        const fifo = path.join(dir, "tok.fifo");
        execFileSync("mkfifo", [fifo]);
        process.env["PITCHFORK_API_TOKEN_FILE"] = fifo;
        expect(() => loadDaemonConfig({ dataDir: dir })).toThrow(/regular file/i);
      }
    } finally {
      if (origFile === undefined) delete process.env["PITCHFORK_API_TOKEN_FILE"];
      else process.env["PITCHFORK_API_TOKEN_FILE"] = origFile;
      if (origInline === undefined) delete process.env["PITCHFORK_API_TOKEN"];
      else process.env["PITCHFORK_API_TOKEN"] = origInline;
    }
  });

  it("rejects destination wiki symlinks and strips pre-existing git remotes on seed", () => {
    const dir = makeTmpDir("pf-reg-wiki-");
    const src = path.join(dir, "src");
    fs.mkdirSync(path.join(src, "domains"), { recursive: true });
    fs.writeFileSync(path.join(src, "domains", "guide.md"), "# Guide\n", "utf8");

    // Destination with symlinked directory must fail.
    const symDst = path.join(dir, "sym-dst");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(symDst, { recursive: true });
    fs.symlinkSync(outside, path.join(symDst, "domains"));
    expect(() => seedBaseWikiOneWay(src, symDst)).toThrow(/symlink/i);

    // Destination with dangling symlink file must fail.
    const dangDst = path.join(dir, "dang-dst");
    fs.mkdirSync(path.join(dangDst, "domains"), { recursive: true });
    fs.symlinkSync(path.join(dir, "missing.md"), path.join(dangDst, "domains", "guide.md"));
    expect(() => seedBaseWikiOneWay(src, dangDst)).toThrow(/symlink/i);

    // Pre-existing remote on target wiki MUST be removed during seeding.
    const remoteDst = path.join(dir, "remote-dst");
    fs.mkdirSync(remoteDst, { recursive: true });
    execFileSync("git", ["-C", remoteDst, "init", "-b", "main"], { stdio: "ignore" });
    execFileSync("git", ["-C", remoteDst, "remote", "add", "origin", "https://example.com/x.git"], {
      stdio: "ignore",
    });
    seedBaseWikiOneWay(src, remoteDst);
    const remotes = execFileSync("git", ["-C", remoteDst, "remote"], { encoding: "utf8" }).trim();
    expect(remotes).toBe("");
  });

  it("refuses to signal an unrelated live PID in stopDaemon fallback", async () => {
    const dir = makeTmpDir("pf-reg-pid-");
    const decoy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      stdio: "ignore",
    });
    try {
      const decoyPid = decoy.pid!;
      expect(isProcessAlive(decoyPid)).toBe(true);
      const fakeRec = {
        pid: decoyPid,
        url: "http://127.0.0.1:1",
        host: "127.0.0.1",
        port: 1,
        dataDir: dir,
        startedAt: new Date().toISOString(),
        version: "0.1.0",
      };
      writeDaemonDiscovery(fakeRec);
      expect(await isVerifiedDaemonProcess(fakeRec, dir)).toBe(false);
      const res = await stopDaemon(dir);
      expect(res.stopped).toBe(false);
      // Unrelated process MUST still be alive!
      expect(isProcessAlive(decoyPid)).toBe(true);
    } finally {
      if (decoy.pid && isProcessAlive(decoy.pid)) {
        decoy.kill("SIGKILL");
      }
    }
  });

  it("validates accent and instanceId in buildPairingUri and parsePairingUri", () => {
    expect(() => buildPairingUri({ url: "https://example.com:4790", accent: "invalid" })).toThrow(
      /accent/i,
    );
    expect(() => buildPairingUri({ url: "https://example.com:4790", instanceId: "?" })).toThrow(
      /instanceId/i,
    );
    expect(() =>
      parsePairingUri("pitchfork://pair?url=https%3A%2F%2Fexample.com&accent=invalid"),
    ).toThrow(/accent/i);
    expect(() =>
      parsePairingUri("pitchfork://pair?url=https%3A%2F%2Fexample.com&instanceId=%3F"),
    ).toThrow(/instanceId/i);
    expect(() => parsePairingUri("pitchfork://pair?url=https%3A%2F%2Fexample.com&accent=")).toThrow(
      /accent/i,
    );
  });

  it("rejects --profile/--server conflicts in both orders and honors explicit --url without leaking profile token", async () => {
    const dir = makeTmpDir("pf-reg-cli-");
    const serversFile = path.join(dir, "servers.json");
    const env = { PITCHFORK_SERVERS_FILE: serversFile };

    const c1 = await runFk(["--profile", "a", "--server", "b", "ext", "list"], env);
    expect(c1.status).not.toBe(0);
    expect(c1.stderr).toMatch(/Conflicting/i);

    const c2 = await runFk(["--server", "b", "--profile", "a", "ext", "list"], env);
    expect(c2.status).not.toBe(0);
    expect(c2.stderr).toMatch(/Conflicting/i);

    const c3 = await runFk(["ext", "list", "--server", "b", "--profile", "a"], env);
    expect(c3.status).not.toBe(0);
    expect(c3.stderr).toMatch(/Conflicting/i);

    const tokFile = path.join(dir, "alpha.token");
    fs.writeFileSync(tokFile, "alpha-secret\n", { encoding: "utf8", mode: 0o600 });
    addServerProfile(
      {
        id: "alpha",
        name: "Alpha",
        url: "http://127.0.0.1:1",
        tokenFile: tokFile,
      },
      serversFile,
    );

    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const live = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "alpha-secret",
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
    });
    try {
      // Explicit --url overrides profile URL AND MUST NOT leak Alpha's tokenFile!
      const res = await runFk(["--profile", "alpha", "--url", live.baseUrl, "ext", "list"], env);
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/401|Unauthorized/i);

      // Explicit --url + explicit --token succeeds against the explicit target.
      const ok = await runFk(
        [
          "--profile",
          "alpha",
          "--url",
          live.baseUrl,
          "--token",
          "alpha-secret",
          "ext",
          "list",
          "--json",
        ],
        env,
      );
      expect(ok.status, ok.stderr).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({ extensions: [] });

      // Extension mutations (enable) also honor explicit --url without leaking profile token.
      const extNoLeak = await runFk(
        ["ext", "enable", "missing-ext", "--profile", "alpha", "--url", live.baseUrl, "--json"],
        env,
      );
      expect(extNoLeak.status).not.toBe(0);
      expect(extNoLeak.stdout + extNoLeak.stderr).toMatch(/401|Unauthorized/i);

      const extExplicit = await runFk(
        [
          "ext",
          "enable",
          "missing-ext",
          "--profile",
          "alpha",
          "--url",
          live.baseUrl,
          "--token",
          "alpha-secret",
          "--json",
        ],
        env,
      );
      // Auth succeeds and reaches the daemon's extension route (404/unknown extension, not 401).
      expect(extExplicit.stdout + extExplicit.stderr).not.toMatch(/401|Unauthorized/i);
    } finally {
      await live.close();
    }
  }, 20_000);

  it("treats systemctl D-Bus 'No such file or directory' as a hard failure and preserves envFile and dataDir", async () => {
    if (process.platform !== "linux") return;
    const dir = makeTmpDir("pf-reg-dbus-");
    const origPath = process.env["PATH"];
    const origXdgData = process.env["XDG_DATA_HOME"];
    const origXdgCfg = process.env["XDG_CONFIG_HOME"];
    const origServers = process.env["PITCHFORK_SERVERS_FILE"];
    const fakeBin = path.join(dir, "bin");
    const xdgData = path.join(dir, "data");
    const xdgCfg = path.join(dir, "cfg");
    const serversFile = path.join(dir, "servers.json");
    const profDir = path.join(xdgData, "pitchfork-profiles", "dbusfail");
    const envFile = path.join(xdgCfg, "pitchfork", "profiles", "dbusfail.env");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.writeFileSync(envFile, "PITCHFORK_PORT=4799\n", { encoding: "utf8", mode: 0o600 });

    const fakeSystemctl = path.join(fakeBin, "systemctl");
    fs.writeFileSync(
      fakeSystemctl,
      '#!/bin/sh\necho "Failed to connect to bus: No such file or directory" >&2\nexit 1\n',
      { encoding: "utf8", mode: 0o755 },
    );

    process.env["PATH"] = `${fakeBin}${path.delimiter}${origPath ?? ""}`;
    process.env["XDG_DATA_HOME"] = xdgData;
    process.env["XDG_CONFIG_HOME"] = xdgCfg;
    process.env["PITCHFORK_SERVERS_FILE"] = serversFile;
    try {
      addServerProfile(
        {
          id: "dbusfail",
          name: "DBus Fail",
          url: "http://127.0.0.1:4799",
          kind: "local",
          dataDir: profDir,
          service: "pitchfork@dbusfail.service",
        },
        serversFile,
      );
      await expect(removeProfile("dbusfail", { deleteData: true, serversFile })).rejects.toThrow(
        /Failed to disable systemd unit/i,
      );
      expect(fs.existsSync(envFile)).toBe(true);
      expect(fs.existsSync(profDir)).toBe(true);
    } finally {
      if (origPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = origPath;
      if (origXdgData === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = origXdgData;
      if (origXdgCfg === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = origXdgCfg;
      if (origServers === undefined) delete process.env["PITCHFORK_SERVERS_FILE"];
      else process.env["PITCHFORK_SERVERS_FILE"] = origServers;
    }
  });

  it("rejects /health returning only { ok: true } without matching pid and dataDir in isVerifiedDaemonProcess", async () => {
    const dir = makeTmpDir("pf-reg-health-");
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    try {
      const rec = {
        pid: process.pid,
        instanceId: "inst_01TESTINSTANCE000000000001",
        url: `http://127.0.0.1:${port}`,
        host: "127.0.0.1",
        port,
        dataDir: dir,
        startedAt: new Date().toISOString(),
        version: "0.1.0",
      };
      expect(await isVerifiedDaemonProcess(rec, dir)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("restores env, template, and 10-profile.conf on daemon-reload failure and never deletes sibling drop-ins", async () => {
    if (process.platform !== "linux") return;
    const dir = makeTmpDir("pf-reg-reload-");
    const origPath = process.env["PATH"];
    const origXdgData = process.env["XDG_DATA_HOME"];
    const origXdgCfg = process.env["XDG_CONFIG_HOME"];
    const origServers = process.env["PITCHFORK_SERVERS_FILE"];
    const fakeBin = path.join(dir, "bin");
    const xdgData = path.join(dir, "data");
    const xdgCfg = path.join(dir, "cfg");
    const serversFile = path.join(dir, "servers.json");
    const profDir = path.join(xdgData, "pitchfork-profiles", "reloadtest");
    const envFile = path.join(xdgCfg, "pitchfork", "profiles", "reloadtest.env");
    const tplFile = path.join(xdgCfg, "systemd", "user", "pitchfork@.service");
    const dropInDir = path.join(xdgCfg, "systemd", "user", "pitchfork@reloadtest.service.d");
    const managedDropIn = path.join(dropInDir, "10-profile.conf");
    const userOverride = path.join(dropInDir, "90-local.conf");

    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(profDir, { recursive: true });
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    fs.mkdirSync(dropInDir, { recursive: true });
    fs.writeFileSync(envFile, "PITCHFORK_PORT=4798\n", { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(tplFile, "[Unit]\nDescription=template\n", { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(managedDropIn, "[Service]\nEnvironment=TEST=1\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.writeFileSync(userOverride, "[Service]\nEnvironment=USER_LOCAL=1\n", {
      encoding: "utf8",
      mode: 0o600,
    });

    const failFlag = path.join(dir, "fail-reload");
    fs.writeFileSync(failFlag, "1", "utf8");
    const fakeSystemctl = path.join(fakeBin, "systemctl");
    fs.writeFileSync(
      fakeSystemctl,
      [
        "#!/bin/sh",
        'if [ "$2" = "daemon-reload" ] && [ -f "' + failFlag + '" ]; then',
        '  echo "daemon-reload failed" >&2',
        "  exit 1",
        "fi",
        'if [ "$2" = "is-active" ]; then',
        '  echo "inactive"',
        "  exit 3",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    process.env["PATH"] = `${fakeBin}${path.delimiter}${origPath ?? ""}`;
    process.env["XDG_DATA_HOME"] = xdgData;
    process.env["XDG_CONFIG_HOME"] = xdgCfg;
    process.env["PITCHFORK_SERVERS_FILE"] = serversFile;
    try {
      addServerProfile(
        {
          id: "reloadtest",
          name: "Reload Test",
          url: "http://127.0.0.1:4798",
          kind: "local",
          dataDir: profDir,
          service: "pitchfork@reloadtest.service",
        },
        serversFile,
      );

      // 1. daemon-reload fails after disable succeeded: all files restored, user override untouched.
      await expect(removeProfile("reloadtest", { deleteData: true, serversFile })).rejects.toThrow(
        /Failed to reload systemd user daemon/i,
      );
      expect(fs.readFileSync(envFile, "utf8")).toBe("PITCHFORK_PORT=4798\n");
      expect(fs.readFileSync(tplFile, "utf8")).toBe("[Unit]\nDescription=template\n");
      expect(fs.readFileSync(managedDropIn, "utf8")).toBe("[Service]\nEnvironment=TEST=1\n");
      expect(fs.readFileSync(userOverride, "utf8")).toBe("[Service]\nEnvironment=USER_LOCAL=1\n");
      expect(fs.existsSync(profDir)).toBe(true);

      // 2. daemon-reload succeeds: managed files removed, sibling 90-local.conf STILL preserved.
      fs.rmSync(failFlag, { force: true });
      await removeProfile("reloadtest", { deleteData: true, serversFile });
      expect(fs.existsSync(envFile)).toBe(false);
      expect(fs.existsSync(managedDropIn)).toBe(false);
      expect(fs.existsSync(tplFile)).toBe(false);
      expect(fs.readFileSync(userOverride, "utf8")).toBe("[Service]\nEnvironment=USER_LOCAL=1\n");
      expect(fs.existsSync(profDir)).toBe(false);
    } finally {
      if (origPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = origPath;
      if (origXdgData === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = origXdgData;
      if (origXdgCfg === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = origXdgCfg;
      if (origServers === undefined) delete process.env["PITCHFORK_SERVERS_FILE"];
      else process.env["PITCHFORK_SERVERS_FILE"] = origServers;
    }
  });

  it("honors explicit --url on fk host sync without inheriting profile URL or tokenFile", async () => {
    const dir = makeTmpDir("pf-reg-hostsync-");
    const serversFile = path.join(dir, "servers.json");
    const tokFile = path.join(dir, "alpha.token");
    const syncSrc = path.join(dir, "src");
    fs.mkdirSync(syncSrc, { recursive: true });
    fs.writeFileSync(path.join(syncSrc, "hello.txt"), "hi\n", "utf8");
    fs.writeFileSync(tokFile, "alpha-secret\n", { encoding: "utf8", mode: 0o600 });

    addServerProfile(
      {
        id: "alpha",
        name: "Alpha",
        url: "http://127.0.0.1:1",
        tokenFile: tokFile,
      },
      serversFile,
    );

    const seen: { url?: string; auth?: string }[] = [];
    const srv = http.createServer((req, res) => {
      seen.push({
        ...(req.url !== undefined ? { url: req.url } : {}),
        ...(typeof req.headers.authorization === "string"
          ? { auth: req.headers.authorization }
          : {}),
      });
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            host: "myhost",
            remoteDir: "/remote",
            bytes: 3,
            chunks: 1,
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            durationMs: 1,
          }),
        );
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const explicitUrl = `http://127.0.0.1:${port}`;
    const env = { PITCHFORK_SERVERS_FILE: serversFile };
    try {
      const noTok = await runFk(
        ["host", "sync", "myhost", syncSrc, "/remote", "--profile", "alpha", "--url", explicitUrl],
        env,
      );
      expect(noTok.status, noTok.stderr).toBe(0);
      expect(seen[0]?.url).toBe("/api/v1/hosts/myhost/sync");
      expect(seen[0]?.auth).toBeUndefined();

      const withTok = await runFk(
        [
          "host",
          "sync",
          "myhost",
          syncSrc,
          "/remote",
          "--profile",
          "alpha",
          "--url",
          explicitUrl,
          "--token",
          "explicit-secret",
        ],
        env,
      );
      expect(withTok.status, withTok.stderr).toBe(0);
      expect(seen[1]?.url).toBe("/api/v1/hosts/myhost/sync");
      expect(seen[1]?.auth).toBe("Bearer explicit-secret");
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 20_000);
});
