import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { renderFormula } from "../../../scripts/render-homebrew-formula.mjs";

const root = path.resolve(import.meta.dirname, "../../..");
const installSh = path.join(root, "scripts/install.sh");
const templatePath = path.join(root, "packaging/homebrew/pitchfork.rb.tmpl");
const renderScript = path.join(root, "scripts/render-homebrew-formula.mjs");
const VERSION = "v0.1.0";
const CLI_STEM = `pitchfork-cli-linux-x86_64-${VERSION}`;
const CLI_ARCHIVE = `${CLI_STEM}.tar.gz`;
const REX_ARCHIVE = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;

const ALL_HOMEBREW_ARTIFACTS = [
  `pitchfork-cli-darwin-arm64-${VERSION}.tar.gz`,
  `pitchfork-cli-darwin-x86_64-${VERSION}.tar.gz`,
  `pitchfork-cli-linux-x86_64-${VERSION}.tar.gz`,
  `fk-rex-aarch64-apple-darwin-${VERSION}.tar.gz`,
  `fk-rex-x86_64-apple-darwin-${VERSION}.tar.gz`,
  `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`,
];

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function makeTarball(
  dir: string,
  archive: string,
  files: Record<string, string>,
  topEntries?: string[],
): string {
  const stage = path.join(dir, `stage-${archive}`);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(stage, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    if (rel.endsWith("/fk") || rel.endsWith("/fkd") || rel === "fk-rex") {
      fs.chmodSync(full, 0o755);
    }
  }
  const out = path.join(dir, archive);
  const entries = topEntries ?? Object.keys(files);
  execFileSync("tar", ["-czf", out, "-C", stage, ...entries], { stdio: "pipe" });
  return out;
}

function writeChecksums(dir: string, names: string[]): void {
  const lines = names.map((name) => `${sha256(path.join(dir, name))}  ${name}`);
  fs.writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`);
}

let server: http.Server | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-release-test-"));
  tempDirs.push(dir);
  return dir;
}

async function serveRelease(dir: string): Promise<string> {
  server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "").slice(1);
    const file = path.join(dir, name);
    if (!name || name.includes("..") || !fs.existsSync(file)) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
  const address = server?.address();
  if (!address || typeof address === "string") {
    throw new Error("mock server did not bind");
  }
  return `http://127.0.0.1:${address.port}/`;
}

async function runInstall(
  args: string[],
  baseUrl: string,
  prefix: string,
  extraEnv?: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn("sh", [installSh, ...args], {
      env: { ...process.env, PITCHFORK_RELEASE_BASE_URL: baseUrl, HOME: prefix, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

function makeFailingMvShim(dir: string, failPattern: string): string {
  const shimDir = path.join(dir, "shim-bin");
  fs.mkdirSync(shimDir, { recursive: true });
  const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
  const shim = path.join(shimDir, "mv");
  fs.writeFileSync(
    shim,
    `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *"${failPattern}"*)
      echo "simulated mv failure on $arg" >&2
      exit 1
      ;;
  esac
done
exec "${realMv}" "$@"
`,
  );
  fs.chmodSync(shim, 0o755);
  return `${shimDir}:${process.env.PATH ?? ""}`;
}

function mockRelease(dir: string): void {
  makeTarball(
    dir,
    CLI_ARCHIVE,
    {
      [`${CLI_STEM}/bin/fk`]: "#!/bin/sh\necho fk\n",
      [`${CLI_STEM}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
      [`${CLI_STEM}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
    },
    [CLI_STEM],
  );
  makeTarball(dir, REX_ARCHIVE, { "fk-rex": "#!/bin/sh\necho fk-rex 0.1.0\n" }, ["fk-rex"]);
  writeChecksums(dir, [CLI_ARCHIVE, REX_ARCHIVE]);
}

function validChecksums(hex = "a"): string {
  return `${ALL_HOMEBREW_ARTIFACTS.map((name) => `${hex.repeat(64)}  ${name}`).join("\n")}\n`;
}

describe("release workflow", () => {
  const workflowText = fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
  const workflow = YAML.parse(workflowText) as Record<string, unknown>;
  const jobs = workflow.jobs as Record<string, Record<string, unknown>>;

  it("parses cleanly with v* tag and workflow_dispatch triggers", () => {
    const on = workflow.on as Record<string, unknown>;
    expect(on.push).toEqual({ tags: ["v*"] });
    const dispatch = on.workflow_dispatch as Record<string, unknown>;
    expect((dispatch.inputs as Record<string, unknown>).tag).toBeDefined();
  });

  it("pins Node 24 and pnpm 12.26.0 matching CI", () => {
    for (const jobName of ["cli", "desktop", "publish"]) {
      const steps = jobs[jobName]?.steps as Array<Record<string, unknown>>;
      const nodeStep = steps.find((s) => s.uses === "actions/setup-node@v4");
      expect((nodeStep?.with as Record<string, unknown>)?.["node-version"], jobName).toBe(24);
    }
    for (const jobName of ["cli", "desktop"]) {
      const steps = jobs[jobName]?.steps as Array<Record<string, unknown>>;
      const pnpmStep = steps.find((s) => s.uses === "pnpm/action-setup@v4");
      expect((pnpmStep?.with as Record<string, unknown>)?.version, jobName).toBe("12.26.0");
    }
  });

  it("uses least-privilege permissions (write only on publish)", () => {
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(jobs.publish?.permissions).toEqual({ contents: "write" });
    for (const job of ["rex", "cli", "desktop"]) {
      expect(jobs[job]?.permissions).toEqual({ contents: "read" });
    }
  });

  it("pins workflow_dispatch checkout to exact validated tag across all jobs", () => {
    for (const jobName of ["rex", "cli", "desktop", "publish"]) {
      const steps = jobs[jobName]?.steps as Array<Record<string, unknown>>;
      const checkout = steps.find((s) => s.uses === "actions/checkout@v4");
      const ref = (checkout?.with as Record<string, unknown>)?.ref;
      expect(ref, jobName).toBe(
        "${{ github.event_name == 'workflow_dispatch' && format('refs/tags/{0}', inputs.tag) || github.ref }}",
      );
      const jobText = JSON.stringify(jobs[jobName]);
      expect(jobText, jobName).toContain("refs/tags/${RELEASE_TAG}^{commit}");
      expect(jobText, jobName).toContain("git rev-parse HEAD");
      expect(jobText, jobName).not.toContain("grep -Eq");
    }
  });

  it("builds all expected targets without retired macos-13 or macos-14 runners", () => {
    expect(workflowText).not.toContain("macos-13");
    expect(workflowText).not.toContain("macos-14");
    const rexStrategy = (jobs.rex?.strategy ?? {}) as Record<string, unknown>;
    const rexMatrix = (rexStrategy.matrix ?? {}) as Record<string, unknown>;
    const rexIncludes = rexMatrix.include as Array<Record<string, string>>;
    expect(rexIncludes.map((e) => e.target)).toEqual([
      "x86_64-unknown-linux-gnu",
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
    ]);
    expect(rexIncludes.map((e) => e.runner)).toEqual([
      "ubuntu-latest",
      "macos-15",
      "macos-15-intel",
    ]);
    const cliStrategy = (jobs.cli?.strategy ?? {}) as Record<string, unknown>;
    const cliMatrix = (cliStrategy.matrix ?? {}) as Record<string, unknown>;
    const cliIncludes = cliMatrix.include as Array<Record<string, string>>;
    expect(cliIncludes.map((e) => `${e.os}-${e.arch}`)).toEqual([
      "linux-x86_64",
      "darwin-arm64",
      "darwin-x86_64",
    ]);
    expect(cliIncludes.map((e) => e.runner)).toEqual([
      "ubuntu-latest",
      "macos-15",
      "macos-15-intel",
    ]);
    const cliText = JSON.stringify(jobs.cli);
    expect(cliText).toContain("apps/desktop/dist");
    expect(cliText).toContain("--config.package-import-method=copy");
    expect(cliText).toContain("st.nlink > 1");
    expect(cliText).toContain("tar -tvzf");
    expect(cliText).not.toContain("--dereference");
  });

  it("wires Tauri v2 macOS signing secrets and publishes install.sh", () => {
    const desktopText = JSON.stringify(jobs.desktop);
    expect(desktopText).toContain("macos-latest");
    expect(desktopText).toContain("APPLE_CERTIFICATE");
    expect(desktopText).toContain("APPLE_CERTIFICATE_PASSWORD");
    expect(desktopText).toContain("APPLE_SIGNING_IDENTITY");
    expect(desktopText).toContain("APPLE_API_KEY");
    expect(desktopText).toContain("APPLE_API_ISSUER");
    expect(desktopText).toContain("APPLE_API_KEY_P8");
    expect(desktopText).toContain("unset APPLE_API_KEY_P8");
    expect(desktopText).toContain("APPLE_ID");
    expect(desktopText).toContain("APPLE_PASSWORD");
    expect(desktopText).toContain("APPLE_TEAM_ID");
    expect(desktopText).toContain("--bundles app,dmg");
    expect(desktopText).not.toContain("--target app,dmg");

    expect(jobs["rex-linux-arm64"]?.["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(JSON.stringify(jobs["rex-linux-arm64"])).toContain("aarch64-unknown-linux-gnu");
    expect(jobs["cli-linux-arm64"]?.["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(JSON.stringify(jobs["cli-linux-arm64"])).toContain("pitchfork-cli-linux-arm64-");

    const desktopLinuxText = JSON.stringify(jobs["desktop-linux"]);
    expect(jobs["desktop-linux"]?.["runs-on"]).toBe("ubuntu-22.04");
    expect(desktopLinuxText).toContain("libwebkit2gtk-4.1-dev");
    expect(desktopLinuxText).toContain("--bundles appimage,deb");

    const publishNeeds = Array.isArray(jobs.publish?.needs) ? (jobs.publish.needs as string[]) : [];
    expect([...publishNeeds].sort()).toEqual([
      "cli",
      "cli-linux-arm64",
      "desktop",
      "desktop-linux",
      "rex",
      "rex-linux-arm64",
    ]);
    const publishText = JSON.stringify(jobs.publish);
    expect(publishText).toContain("SHA256SUMS.txt");
    expect(publishText).toContain("*.AppImage");
    expect(publishText).toContain("*.deb");
    expect(publishText).toContain("release-assets/install.sh");
    expect(publishText).toContain("render-homebrew-formula");
    expect(publishText).toContain("fail_on_unmatched_files");
  });

  it("contains no hardcoded runner paths, personal paths, or team IDs", () => {
    expect(workflowText).not.toContain("$(pwd)");
    expect(workflowText).not.toMatch(/\/(?:home|Users)\/[a-z]/i);
    expect(workflowText).not.toMatch(/TEAM_ID['"]?\s*[:=]\s*['"]?[A-Z0-9]{10}/);
  });
});

describe("install.sh", () => {
  it("passes sh -n syntax check", () => {
    expect(() => execFileSync("sh", ["-n", installSh])).not.toThrow();
  });

  it("dry-run prints the plan without downloading or creating prefix", () => {
    const prefix = path.join(tempDir(), "prefix");
    const result = spawnSync(
      "sh",
      [installSh, "--dry-run", "--version", VERSION, "--prefix", prefix],
      {
        encoding: "utf8",
        env: { ...process.env, PITCHFORK_RELEASE_BASE_URL: "http://127.0.0.1:9/" },
      },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Dry run");
    expect(result.stdout).toContain(CLI_ARCHIVE);
    expect(result.stdout).toContain(REX_ARCHIVE);
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it("dry-run supports default latest version and custom PITCHFORK_REPO", () => {
    const prefix = path.join(tempDir(), "prefix");
    const env = { ...process.env, PITCHFORK_REPO: "example/pitchfork-fork" };
    delete env.PITCHFORK_RELEASE_BASE_URL;
    const result = spawnSync("sh", [installSh, "--dry-run", "--prefix", prefix], {
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("vlatest");
    expect(result.stdout).toContain("Version:    latest");
    expect(result.stdout).toContain("https://github.com/example/pitchfork-fork/releases/");
  });

  it("rejects multiline, leading-zero, and malformed version strings", () => {
    const prefix = path.join(tempDir(), "prefix");
    for (const badVersion of ["v0.1.0\nfoo", "v01.2.3", "v1.2.3-a..b", "v1.2.3-01"]) {
      const result = spawnSync(
        "sh",
        [installSh, "--dry-run", "--version", badVersion, "--prefix", prefix],
        { encoding: "utf8" },
      );
      expect(result.status, badVersion).not.toBe(0);
      expect(fs.existsSync(prefix)).toBe(false);
    }
    const badRepo = spawnSync(
      "sh",
      [installSh, "--dry-run", "--version", VERSION, "--prefix", prefix],
      { encoding: "utf8", env: { ...process.env, PITCHFORK_REPO: "bad\nowner/repo" } },
    );
    expect(badRepo.status).not.toBe(0);
  });

  it("installs a regular-file archive with zero symlinks or hardlinks", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const listing = execFileSync("tar", ["-tvzf", path.join(dir, CLI_ARCHIVE)], {
      encoding: "utf8",
    });
    for (const line of listing.trim().split("\n")) {
      expect(["-", "d"]).toContain(line[0]);
    }
    const prefix = path.join(tempDir(), "prefix");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(prefix, "bin/fk"))).toBe(true);
    expect(fs.existsSync(path.join(prefix, "bin/fkd"))).toBe(true);
    expect(fs.existsSync(path.join(prefix, "bin/fk-rex"))).toBe(true);
    expect(fs.existsSync(path.join(prefix, "lib/pitchfork/package.json"))).toBe(true);
    expect(result.stdout).toContain("fk --demo");
  });

  it("--skip-tui installs only the CLI", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const prefix = path.join(tempDir(), "prefix");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix, "--skip-tui"],
      await serveRelease(dir),
      prefix,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(prefix, "bin/fk"))).toBe(true);
    expect(fs.existsSync(path.join(prefix, "bin/fk-rex"))).toBe(false);
  });

  it("runs fk setup --auto after install, honors --no-setup, and stays non-fatal on setup error", async () => {
    const dryPrefix = path.join(tempDir(), "dry-prefix");
    const dryRun = spawnSync(
      "sh",
      [installSh, "--dry-run", "--version", VERSION, "--prefix", dryPrefix, "--no-setup"],
      {
        encoding: "utf8",
        env: { ...process.env, PITCHFORK_RELEASE_BASE_URL: "http://127.0.0.1:9/" },
      },
    );
    expect(dryRun.status).toBe(0);
    expect(dryRun.stdout).toContain("skipped (--no-setup)");

    const dir = tempDir();
    const markerFile = path.join(dir, "setup-called");
    makeTarball(
      dir,
      CLI_ARCHIVE,
      {
        [`${CLI_STEM}/bin/fk`]: `#!/bin/sh\necho "$@" >> "${markerFile}"\n`,
        [`${CLI_STEM}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
        [`${CLI_STEM}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [CLI_STEM],
    );
    makeTarball(dir, REX_ARCHIVE, { "fk-rex": "#!/bin/sh\necho fk-rex 0.1.0\n" }, ["fk-rex"]);
    writeChecksums(dir, [CLI_ARCHIVE, REX_ARCHIVE]);
    const baseUrl = await serveRelease(dir);

    const prefixAuto = path.join(tempDir(), "prefix-auto");
    const autoRes = await runInstall(
      ["--version", VERSION, "--prefix", prefixAuto],
      baseUrl,
      prefixAuto,
    );
    expect(autoRes.status, autoRes.stderr).toBe(0);
    expect(fs.readFileSync(markerFile, "utf8").trim()).toBe("setup --auto");
    expect(autoRes.stdout).toContain("re-run harness auto-detection");

    fs.rmSync(markerFile, { force: true });
    const prefixNoSetup = path.join(tempDir(), "prefix-no-setup");
    const skipRes = await runInstall(
      ["--version", VERSION, "--prefix", prefixNoSetup, "--no-setup"],
      baseUrl,
      prefixNoSetup,
    );
    expect(skipRes.status, skipRes.stderr).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    const failDir = tempDir();
    makeTarball(
      failDir,
      CLI_ARCHIVE,
      {
        [`${CLI_STEM}/bin/fk`]: "#!/bin/sh\nexit 7\n",
        [`${CLI_STEM}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
        [`${CLI_STEM}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [CLI_STEM],
    );
    makeTarball(failDir, REX_ARCHIVE, { "fk-rex": "#!/bin/sh\necho fk-rex 0.1.0\n" }, ["fk-rex"]);
    writeChecksums(failDir, [CLI_ARCHIVE, REX_ARCHIVE]);
    const prefixWarn = path.join(tempDir(), "prefix-warn");
    const warnRes = await runInstall(
      ["--version", VERSION, "--prefix", prefixWarn],
      await serveRelease(failDir),
      prefixWarn,
    );
    expect(warnRes.status, warnRes.stderr).toBe(0);
    expect(warnRes.stderr).toContain("warning: automatic harness setup did not complete");
    expect(fs.existsSync(path.join(prefixWarn, "bin/fk"))).toBe(true);
  });

  it("fails closed on checksum mismatch with zero installed files", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const corrupted = Buffer.from(fs.readFileSync(path.join(dir, CLI_ARCHIVE)));
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    fs.writeFileSync(path.join(dir, CLI_ARCHIVE), corrupted);
    const prefix = path.join(tempDir(), "prefix");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256 mismatch");
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it("fails closed on missing checksum entry with zero installed files", async () => {
    const dir = tempDir();
    mockRelease(dir);
    writeChecksums(dir, [REX_ARCHIVE]);
    const prefix = path.join(tempDir(), "prefix");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no checksum entry");
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it("fails closed on tarball path traversal entries with zero installed files", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const evilTar = path.join(dir, CLI_ARCHIVE);
    execFileSync(
      "python3",
      [
        "-c",
        `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    data = b"pwned\\n"
    info = tarfile.TarInfo(name="../escape")
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
`,
        evilTar,
      ],
      { stdio: "pipe" },
    );
    writeChecksums(dir, [CLI_ARCHIVE, REX_ARCHIVE]);
    const prefix = path.join(tempDir(), "prefix");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("unsafe path entry");
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it("fails closed on tarball symlink and hardlink entries with zero installed files", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const baseUrl = await serveRelease(dir);
    const evilTar = path.join(dir, CLI_ARCHIVE);
    for (const [label, script] of [
      [
        "symlink",
        `import sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    info = tarfile.TarInfo(name="${CLI_STEM}/bin/fk")
    info.type = tarfile.SYMTYPE
    info.linkname = "/etc/passwd"
    tf.addfile(info)
`,
      ],
      [
        "hardlink",
        `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    data = b"#!/bin/sh\\n"
    f = tarfile.TarInfo(name="${CLI_STEM}/bin/fk")
    f.size = len(data)
    tf.addfile(f, io.BytesIO(data))
    h = tarfile.TarInfo(name="${CLI_STEM}/bin/fkd")
    h.type = tarfile.LNKTYPE
    h.linkname = "${CLI_STEM}/bin/fk"
    tf.addfile(h)
`,
      ],
    ] as const) {
      execFileSync("python3", ["-c", script, evilTar], { stdio: "pipe" });
      writeChecksums(dir, [CLI_ARCHIVE, REX_ARCHIVE]);
      const prefix = path.join(tempDir(), `prefix-${label}`);
      const result = await runInstall(["--version", VERSION, "--prefix", prefix], baseUrl, prefix);
      expect(result.status, label).not.toBe(0);
      expect(result.stderr, label).toContain("non-regular entry");
      expect(fs.existsSync(prefix), label).toBe(false);
    }
  });

  it("rolls back completely on mid-swap failure leaving prior install intact", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const prefix = path.join(tempDir(), "prefix");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.mkdirSync(path.join(prefix, "lib/pitchfork"), { recursive: true });
    fs.writeFileSync(path.join(prefix, "bin/fk"), "OLD_FK\n");
    fs.writeFileSync(path.join(prefix, "bin/fkd"), "OLD_FKD\n");
    fs.writeFileSync(path.join(prefix, "bin/fk-rex"), "OLD_REX\n");
    fs.writeFileSync(path.join(prefix, "lib/pitchfork/package.json"), '{"old":true}\n');

    const shimPath = makeFailingMvShim(dir, "/stage/bin/fkd");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
      { PATH: shimPath },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("simulated mv failure");
    expect(fs.readFileSync(path.join(prefix, "bin/fk"), "utf8")).toBe("OLD_FK\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fkd"), "utf8")).toBe("OLD_FKD\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fk-rex"), "utf8")).toBe("OLD_REX\n");
    expect(fs.readFileSync(path.join(prefix, "lib/pitchfork/package.json"), "utf8")).toBe(
      '{"old":true}\n',
    );
    expect(fs.readdirSync(prefix).filter((name) => name.startsWith(".pitchfork-install"))).toEqual(
      [],
    );
  });

  it("rolls back completely on fresh-install mid-swap failure leaving zero files", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const prefix = path.join(tempDir(), "fresh-prefix");
    const shimPath = makeFailingMvShim(dir, "/stage/bin/fkd");
    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
      { PATH: shimPath },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("simulated mv failure");
    expect(fs.existsSync(prefix)).toBe(false);
  });

  it("rolls back cleanly on SIGTERM mid-commit without double cleanup", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const prefix = path.join(tempDir(), "prefix");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.mkdirSync(path.join(prefix, "lib/pitchfork"), { recursive: true });
    fs.writeFileSync(path.join(prefix, "bin/fk"), "OLD_FK\n");
    fs.writeFileSync(path.join(prefix, "bin/fkd"), "OLD_FKD\n");
    fs.writeFileSync(path.join(prefix, "bin/fk-rex"), "OLD_REX\n");
    fs.writeFileSync(path.join(prefix, "lib/pitchfork/package.json"), '{"old":true}\n');

    const shimDir = path.join(dir, "shim-term");
    fs.mkdirSync(shimDir, { recursive: true });
    const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
    const shim = path.join(shimDir, "mv");
    fs.writeFileSync(
      shim,
      `#!/bin/sh
"${realMv}" "$@"
STATUS=$?
for arg in "$@"; do
  case "$arg" in
    *"/stage/bin/fk")
      kill -TERM "$PPID"
      exit "$STATUS"
      ;;
  esac
done
exit "$STATUS"
`,
    );
    fs.chmodSync(shim, 0o755);

    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
      { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
    );
    expect(result.status).toBe(143);
    expect(fs.readFileSync(path.join(prefix, "bin/fk"), "utf8")).toBe("OLD_FK\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fkd"), "utf8")).toBe("OLD_FKD\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fk-rex"), "utf8")).toBe("OLD_REX\n");
    expect(fs.readFileSync(path.join(prefix, "lib/pitchfork/package.json"), "utf8")).toBe(
      '{"old":true}\n',
    );
    expect(fs.readdirSync(prefix).filter((name) => name.startsWith(".pitchfork-install"))).toEqual(
      [],
    );
  });

  it("rolls back cleanly on SIGTERM right after a backup mv completes", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const prefix = path.join(tempDir(), "prefix");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.mkdirSync(path.join(prefix, "lib/pitchfork"), { recursive: true });
    fs.writeFileSync(path.join(prefix, "bin/fk"), "OLD_FK\n");
    fs.writeFileSync(path.join(prefix, "bin/fkd"), "OLD_FKD\n");
    fs.writeFileSync(path.join(prefix, "bin/fk-rex"), "OLD_REX\n");
    fs.writeFileSync(path.join(prefix, "lib/pitchfork/package.json"), '{"old":true}\n');

    const shimDir = path.join(dir, "shim-backup-term");
    fs.mkdirSync(shimDir, { recursive: true });
    const signaledFile = path.join(dir, "backup-signaled");
    const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
    const shim = path.join(shimDir, "mv");
    fs.writeFileSync(
      shim,
      `#!/bin/sh
"${realMv}" "$@"
STATUS=$?
if [ ! -f "${signaledFile}" ]; then
  for arg in "$@"; do
    case "$arg" in
      *"/backup/bin/fk")
        : > "${signaledFile}"
        kill -TERM "$PPID"
        exit "$STATUS"
        ;;
    esac
  done
fi
exit "$STATUS"
`,
    );
    fs.chmodSync(shim, 0o755);

    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
      { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
    );
    expect(result.status).toBe(143);
    expect(fs.readFileSync(path.join(prefix, "bin/fk"), "utf8")).toBe("OLD_FK\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fkd"), "utf8")).toBe("OLD_FKD\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fk-rex"), "utf8")).toBe("OLD_REX\n");
    expect(fs.readFileSync(path.join(prefix, "lib/pitchfork/package.json"), "utf8")).toBe(
      '{"old":true}\n',
    );
    expect(fs.readdirSync(prefix).filter((name) => name.startsWith(".pitchfork-install"))).toEqual(
      [],
    );
  });

  it("preserves backup directory when rollback restore mv fails", async () => {
    const dir = tempDir();
    mockRelease(dir);
    const prefix = path.join(tempDir(), "prefix");
    fs.mkdirSync(path.join(prefix, "bin"), { recursive: true });
    fs.mkdirSync(path.join(prefix, "lib/pitchfork"), { recursive: true });
    fs.writeFileSync(path.join(prefix, "bin/fk"), "OLD_FK\n");
    fs.writeFileSync(path.join(prefix, "bin/fkd"), "OLD_FKD\n");
    fs.writeFileSync(path.join(prefix, "bin/fk-rex"), "OLD_REX\n");
    fs.writeFileSync(path.join(prefix, "lib/pitchfork/package.json"), '{"old":true}\n');

    const shimDir = path.join(dir, "shim-restore-fail");
    fs.mkdirSync(shimDir, { recursive: true });
    const triggerFile = path.join(dir, "fail-restore");
    const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
    const shim = path.join(shimDir, "mv");
    fs.writeFileSync(
      shim,
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *"/stage/bin/fkd")
      : > "${triggerFile}"
      echo "simulated mv failure on $arg" >&2
      exit 1
      ;;
    *"/backup/bin/fk")
      if [ -f "${triggerFile}" ]; then
        echo "simulated restore failure on $arg" >&2
        exit 1
      fi
      ;;
  esac
done
exec "${realMv}" "$@"
`,
    );
    fs.chmodSync(shim, 0o755);

    const result = await runInstall(
      ["--version", VERSION, "--prefix", prefix],
      await serveRelease(dir),
      prefix,
      { PATH: `${shimDir}:${process.env.PATH ?? ""}` },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("failed to restore backup");
    expect(result.stderr).toContain("backups preserved at");
    const leftovers = fs
      .readdirSync(prefix)
      .filter((name) => name.startsWith(".pitchfork-install"));
    expect(leftovers).toHaveLength(1);
    const tmpDir = path.join(prefix, leftovers[0] ?? "");
    expect(fs.existsSync(path.join(tmpDir, "stage"))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, "backup/bin/fk"), "utf8")).toBe("OLD_FK\n");
    expect(fs.readFileSync(path.join(prefix, "bin/fkd"), "utf8")).toBe("OLD_FKD\n");
    expect(fs.readFileSync(path.join(prefix, "lib/pitchfork/package.json"), "utf8")).toBe(
      '{"old":true}\n',
    );
  });
});

describe("homebrew formula generator", () => {
  const template = fs.readFileSync(templatePath, "utf8");

  it("renders all placeholders with valid URLs, checksums, and fk-rex test", () => {
    const rendered = renderFormula({
      version: VERSION,
      checksumsText: validChecksums("a"),
      template,
    });
    expect(rendered).not.toContain("{{");
    expect(rendered).toContain('version "0.1.0"');
    expect(rendered).toContain(
      `https://github.com/patleeman/pitchfork/releases/download/${VERSION}/pitchfork-cli-linux-x86_64-${VERSION}.tar.gz`,
    );
    expect(rendered).toContain(
      `https://github.com/patleeman/pitchfork/releases/download/${VERSION}/fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`,
    );
    expect(rendered.match(new RegExp(`sha256 "${"a".repeat(64)}"`, "g"))).toHaveLength(6);
    expect(rendered).toContain("def install");
    expect(rendered).toContain('system "#{bin}/fk-rex", "--version"');
  });

  it("writes the rendered formula via the CLI with configurable --repo", () => {
    const dir = tempDir();
    const checksums = path.join(dir, "SHA256SUMS.txt");
    fs.writeFileSync(checksums, validChecksums("b"));
    const output = path.join(dir, "pitchfork.rb");
    execFileSync(
      "node",
      [
        renderScript,
        "--version",
        VERSION,
        "--repo",
        "example/pitchfork-fork",
        "--checksums",
        checksums,
        "--output",
        output,
      ],
      { stdio: "pipe" },
    );
    const content = fs.readFileSync(output, "utf8");
    expect(content).not.toContain("{{");
    expect(content).toContain('homepage "https://github.com/example/pitchfork-fork"');
    expect(content).toContain('system "#{bin}/fk-rex", "--version"');
  });

  it("rejects missing checksums", () => {
    expect(() => renderFormula({ version: VERSION, checksumsText: "", template })).toThrow(
      /missing checksum/,
    );
  });

  it("rejects malformed SHA-256 values", () => {
    const bad = `abc  pitchfork-cli-linux-x86_64-${VERSION}.tar.gz\n`;
    expect(() => renderFormula({ version: VERSION, checksumsText: bad, template })).toThrow(
      /malformed checksum/,
    );
  });

  it("rejects any duplicate checksum entries, even when identical", () => {
    const identicalDup = [
      `${"a".repeat(64)}  pitchfork-cli-linux-x86_64-${VERSION}.tar.gz`,
      `${"a".repeat(64)}  pitchfork-cli-linux-x86_64-${VERSION}.tar.gz`,
    ].join("\n");
    expect(() =>
      renderFormula({ version: VERSION, checksumsText: identicalDup, template }),
    ).toThrow(/duplicate checksum/);
    const conflictingDup = [
      `${"a".repeat(64)}  pitchfork-cli-linux-x86_64-${VERSION}.tar.gz`,
      `${"b".repeat(64)}  pitchfork-cli-linux-x86_64-${VERSION}.tar.gz`,
    ].join("\n");
    expect(() =>
      renderFormula({ version: VERSION, checksumsText: conflictingDup, template }),
    ).toThrow(/duplicate checksum/);
  });

  it("rejects unresolved placeholders containing digits", () => {
    expect(() =>
      renderFormula({
        version: VERSION,
        checksumsText: validChecksums("c"),
        template: `${template}\n# {{MISSING_256}}\n`,
      }),
    ).toThrow(/unresolved placeholder/);
  });

  it("rejects invalid and non-SemVer-2.0 version strings", () => {
    for (const badVersion of [
      "v0.1.0/../../evil",
      "v01.2.3",
      "v1.2.3-a..b",
      "v1.2.3-01",
      "v0.1.0\nv0.1.0",
    ]) {
      expect(
        () =>
          renderFormula({
            version: badVersion,
            checksumsText: validChecksums("a"),
            template,
          }),
        badVersion,
      ).toThrow(/invalid --version/);
    }
  });
});
