#!/usr/bin/env node
// Standalone verification suite for scripts/install.sh, scripts/sign-macos-release.sh,
// .github/workflows/release.yml, apps/desktop/src-tauri/tauri.conf.json, and
// apps/desktop/src-tauri/Entitlements.plist.
// Runs entirely in temporary directories under os.tmpdir() with zero writes to HOME.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const installSh = path.join(root, "scripts/install.sh");
const signMacSh = path.join(root, "scripts/sign-macos-release.sh");
const releaseYml = path.join(root, ".github/workflows/release.yml");
const tauriConf = path.join(root, "apps/desktop/src-tauri/tauri.conf.json");
const entitlementsPlist = path.join(root, "apps/desktop/src-tauri/Entitlements.plist");

const VERSION = "v0.2.0";
const CMD_TIMEOUT_MS = 30_000;
const tempDirs = [];

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pf-install-check-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function execSafe(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: CMD_TIMEOUT_MS,
    ...opts,
  });
}

function spawnSafeSync(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: CMD_TIMEOUT_MS,
    ...opts,
  });
}

function makeTarball(dir, archive, files, topEntries) {
  const stage = path.join(dir, `stage-${archive}`);
  for (const [rel, spec] of Object.entries(files)) {
    const full = path.join(stage, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (typeof spec === "string") {
      fs.writeFileSync(full, spec);
      if (
        rel.endsWith("/fk") ||
        rel.endsWith("/fkd") ||
        rel.endsWith("/fk-runner") ||
        rel === "fk-rex" ||
        rel.endsWith("/bin/node")
      ) {
        fs.chmodSync(full, 0o755);
      }
    } else if (spec.symlink) {
      fs.symlinkSync(spec.symlink, full);
    }
  }
  const out = path.join(dir, archive);
  execSafe("tar", ["-czf", out, "-C", stage, ...topEntries]);
  return out;
}

function writeChecksums(dir, names, filename = "SHA256SUMS.txt") {
  const lines = names.map((name) => `${sha256(path.join(dir, name))}  ${name}`);
  fs.writeFileSync(path.join(dir, filename), `${lines.join("\n")}\n`);
}

function makeUnameShim(dir, osName, archName) {
  const shimDir = path.join(dir, "uname-shim");
  fs.mkdirSync(shimDir, { recursive: true });
  const shim = path.join(shimDir, "uname");
  fs.writeFileSync(
    shim,
    `#!/bin/sh
case "\${1:-}" in
  -s) echo "${osName}" ;;
  -m) echo "${archName}" ;;
  *) echo "${osName}" ;;
esac
`,
  );
  fs.chmodSync(shim, 0o755);
  return shimDir;
}

function makeMinimalPathWithoutNode(dir, extraDirs = []) {
  const binDir = path.join(dir, "minimal-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const tools = [
    "awk",
    "basename",
    "cat",
    "chmod",
    "cp",
    "curl",
    "dirname",
    "find",
    "grep",
    "gzip",
    "mkdir",
    "mktemp",
    "mv",
    "printf",
    "readlink",
    "rm",
    "rmdir",
    "sed",
    "sh",
    "sha256sum",
    "tar",
    "tr",
    "uname",
    "wc",
  ];
  for (const tool of tools) {
    const res = spawnSafeSync("sh", ["-c", `command -v ${tool}`]);
    const found = res.stdout.trim();
    if (res.status === 0 && found) {
      const dest = path.join(binDir, tool);
      if (!fs.existsSync(dest)) fs.symlinkSync(found, dest);
    }
  }
  return [...extraDirs, binDir].join(":");
}

async function startServer(dir) {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "").slice(1);
    const file = path.join(dir, name);
    if (!name || name.includes("..") || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// Always run install.sh asynchronously so in-process HTTP mock servers can respond
// without deadlocking Node's single-threaded event loop.
function runSh(scriptArgs, env, timeoutMs = CMD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [installSh, ...scriptArgs], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`install.sh timed out after ${timeoutMs}ms: ${scriptArgs.join(" ")}`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        reject(new Error(`install.sh killed by signal ${signal}: ${stderr}`));
        return;
      }
      resolve({ status, stdout, stderr });
    });
  });
}

function makeStandardWrapper(entryRel) {
  return `#!/bin/sh
set -eu
SELF="$0"
while [ -L "$SELF" ]; do
  TARGET="$(readlink "$SELF")"
  case "$TARGET" in
    /*) SELF="$TARGET" ;;
    *) SELF="$(dirname -- "$SELF")/$TARGET" ;;
  esac
done
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"
PREFIX_DIR="$(dirname -- "$SCRIPT_DIR")"
exec node "\${PREFIX_DIR}/lib/pitchfork/${entryRel}" "$@"
`;
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

try {
  await test("sh -n / bash -n syntax check on install.sh and sign-macos-release.sh", () => {
    execSafe("sh", ["-n", installSh]);
    execSafe("bash", ["-n", signMacSh]);
    const sc = spawnSafeSync("sh", ["-c", "command -v shellcheck"]);
    if (sc.status === 0 && sc.stdout.trim()) {
      execSafe("shellcheck", ["-s", "sh", installSh]);
      execSafe("shellcheck", ["-s", "bash", signMacSh]);
    } else {
      console.log("INFO  shellcheck not installed; skipped optional lint");
    }
  });

  await test("zero bashisms static check on install.sh", () => {
    const src = fs.readFileSync(installSh, "utf8");
    const codeLines = src
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("#"))
      .join("\n");
    assert.ok(!/^\s*function\s+\w+/m.test(codeLines), "found bash 'function' keyword");
    assert.ok(!/(?:^|[\s;&|])\[\[(?:\s|$)/m.test(codeLines), "found bash '[[' test syntax");
    assert.ok(
      !/^\s*local\s+/m.test(codeLines) && !/[;&|]\s*local\s+/.test(codeLines),
      "found non-POSIX 'local' keyword",
    );
    assert.ok(!/set\s+-[a-z]*o\s+pipefail/.test(codeLines), "found non-POSIX pipefail");
    assert.ok(
      !/^\s*source\s+/m.test(codeLines) && !/[;&|]\s*source\s+/.test(codeLines),
      "found bash 'source' command",
    );
    assert.ok(!/\\x27/.test(codeLines), "found non-portable awk \\x27 escape");
    assert.ok(
      !/^\s*read\s+/m.test(codeLines) && !/[;&|]\s*read\s+/.test(codeLines),
      "found blocking 'read' command",
    );
    assert.ok(!/\/dev\/tty/.test(codeLines), "found blocking /dev/tty reference");
  });

  await test("Linux arm64 (aarch64) dry-run selects correct CLI and fk-rex artifacts", async () => {
    const dir = makeTempDir("arm64-dry");
    const shimDir = makeUnameShim(dir, "Linux", "aarch64");
    const prefix = path.join(dir, "prefix");
    const res = await runSh(
      ["--dry-run", "--version", VERSION, "--prefix", prefix, "--install-desktop", "--yes"],
      {
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        HOME: dir,
        PITCHFORK_RELEASE_BASE_URL: "http://127.0.0.1:9/",
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /OS\/arch:\s+linux\/arm64/);
    assert.match(res.stdout, new RegExp(`pitchfork-cli-linux-arm64-${VERSION}\\.tar\\.gz`));
    assert.match(res.stdout, new RegExp(`fk-rex-aarch64-unknown-linux-gnu-${VERSION}\\.tar\\.gz`));
    assert.match(res.stdout, /unavailable for linux\/arm64/);
    assert.match(res.stdout, /Start:\s+skipped/);
    assert.equal(fs.existsSync(prefix), false);
  });

  await test("Node < 24 triggers auto-bootstrap from SHASUMS256.txt and rewrites wrappers", async () => {
    const dir = makeTempDir("node-bootstrap");
    const releaseDir = path.join(dir, "release");
    const nodeDistDir = path.join(dir, "node-dist");
    const oldBinDir = path.join(dir, "old-node-bin");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    const managedNodeDir = path.join(homeDir, ".local/share/pitchfork/node");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(nodeDistDir, { recursive: true });
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    // Fake old Node 20 in PATH
    const oldNode = path.join(oldBinDir, "node");
    fs.writeFileSync(oldNode, "#!/bin/sh\necho 20\n");
    fs.chmodSync(oldNode, 0o755);

    // Fake official Node 24 LTS tarball (with a relative bin/npm symlink, like real nodejs.org)
    const nodeStem = "node-v24.13.0-linux-arm64";
    const nodeArchive = `${nodeStem}.tar.gz`;
    makeTarball(
      nodeDistDir,
      nodeArchive,
      {
        [`${nodeStem}/bin/node`]: `#!/bin/sh
if [ "\${1:-}" = "-p" ]; then
  echo 24
  exit 0
fi
echo "MANAGED_NODE_24:$*"
`,
        [`${nodeStem}/lib/node_modules/npm/bin/npm-cli.js`]: "#!/bin/sh\necho npm\n",
        [`${nodeStem}/bin/npm`]: { symlink: "../lib/node_modules/npm/bin/npm-cli.js" },
      },
      [nodeStem],
    );
    writeChecksums(nodeDistDir, [nodeArchive], "SHASUMS256.txt");
    // Append a .tar.xz entry to verify we pick .tar.gz strictly
    fs.appendFileSync(
      path.join(nodeDistDir, "SHASUMS256.txt"),
      `${"0".repeat(64)}  ${nodeStem}.tar.xz\n`,
    );

    const cliStem = `pitchfork-cli-linux-arm64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-aarch64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: makeStandardWrapper("packages/cli/dist/cli.js"),
        [`${cliStem}/bin/fkd`]: makeStandardWrapper("packages/cli/dist/daemon-bin.js"),
        [`${cliStem}/bin/fk-runner`]: makeStandardWrapper("packages/cli/dist/runner-bin.js"),
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
        [`${cliStem}/lib/pitchfork/packages/cli/dist/cli.js`]: "noop\n",
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex-arm64\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    const unameShim = makeUnameShim(dir, "Linux", "aarch64");
    const pathEnv = makeMinimalPathWithoutNode(dir, [unameShim, oldBinDir]);
    const relSrv = await startServer(releaseDir);
    const nodeSrv = await startServer(nodeDistDir);
    try {
      // First verify --no-node-install fails closed when Node < 24
      const optOut = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--no-node-install", "--no-setup", "--no-start"],
        {
          PATH: pathEnv,
          HOME: homeDir,
          XDG_DATA_HOME: path.join(homeDir, ".local/share"),
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
          PITCHFORK_NODE_BASE_URL: nodeSrv.url,
        },
      );
      assert.notEqual(optOut.status, 0);
      assert.match(optOut.stderr, /node >= 24 is required/);
      assert.equal(fs.existsSync(prefix), false);

      // Verify full auto-bootstrap succeeds and rewrites wrappers
      const res = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--no-setup", "--no-start", "--yes"],
        {
          PATH: pathEnv,
          HOME: homeDir,
          XDG_DATA_HOME: path.join(homeDir, ".local/share"),
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
          PITCHFORK_NODE_BASE_URL: nodeSrv.url,
        },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Installed managed Node\.js \(major 24\)/);
      assert.ok(fs.existsSync(path.join(managedNodeDir, "bin/node")));

      // Verify installed fk wrapper uses managed Node 24 instead of old Node 20
      const fkExec = spawnSafeSync(path.join(prefix, "bin/fk"), ["--check"], {
        env: {
          PATH: pathEnv,
          HOME: homeDir,
          XDG_DATA_HOME: path.join(homeDir, ".local/share"),
        },
      });
      assert.equal(fkExec.status, 0, fkExec.stderr);
      assert.match(fkExec.stdout, /MANAGED_NODE_24:.*packages\/cli\/dist\/cli\.js --check/);
    } finally {
      await relSrv.close();
      await nodeSrv.close();
    }
  });

  await test("Node bootstrap fails closed on SHA-256 mismatch", async () => {
    const dir = makeTempDir("node-bad-sha");
    const releaseDir = path.join(dir, "release");
    const nodeDistDir = path.join(dir, "node-dist");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(nodeDistDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const nodeStem = "node-v24.13.0-linux-x64";
    const nodeArchive = `${nodeStem}.tar.gz`;
    makeTarball(nodeDistDir, nodeArchive, { [`${nodeStem}/bin/node`]: "#!/bin/sh\necho 24\n" }, [
      nodeStem,
    ]);
    fs.writeFileSync(
      path.join(nodeDistDir, "SHASUMS256.txt"),
      `${"f".repeat(64)}  ${nodeArchive}\n`,
    );

    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: "#!/bin/sh\necho fk\n",
        [`${cliStem}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const pathEnv = makeMinimalPathWithoutNode(dir, [unameShim]);
    const relSrv = await startServer(releaseDir);
    const nodeSrv = await startServer(nodeDistDir);
    try {
      const res = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--no-setup", "--no-start"],
        {
          PATH: pathEnv,
          HOME: homeDir,
          XDG_DATA_HOME: path.join(homeDir, ".local/share"),
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
          PITCHFORK_NODE_BASE_URL: nodeSrv.url,
        },
      );
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /SHA-256 mismatch/);
      assert.equal(fs.existsSync(prefix), false);
      assert.equal(fs.existsSync(path.join(homeDir, ".local/share/pitchfork/node")), false);
    } finally {
      await relSrv.close();
      await nodeSrv.close();
    }
  });

  await test("zero-harness guidance, --start daemon verification, and --install-desktop", async () => {
    const dir = makeTempDir("first-start-desktop");
    const releaseDir = path.join(dir, "release");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    const logFile = path.join(dir, "fk.log");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    const appImage = `Pitchfork-${VERSION}-linux-x86_64.AppImage`;
    fs.writeFileSync(path.join(releaseDir, appImage), "#!/bin/sh\necho appimage\n");

    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: `#!/bin/sh
echo "$*" >> "${logFile}"
case "$*" in
  "setup --auto")
    echo "No supported coding harnesses found. Left settings unchanged."
    ;;
  "daemon status")
    echo "fkd status: running"
    ;;
esac
`,
        [`${cliStem}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive, appImage]);

    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const relSrv = await startServer(releaseDir);
    try {
      const res = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--start", "--install-desktop"],
        {
          PATH: `${unameShim}:${process.env.PATH ?? ""}`,
          HOME: homeDir,
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
        },
      );
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Install a coding harness to get started:/);
      assert.match(res.stdout, /claude\.ai\/install\.sh/);
      assert.match(res.stdout, /@openai\/codex/);
      assert.match(res.stdout, /opencode\.ai\/v2\/install/);
      assert.match(res.stdout, /fkd status: running/);
      assert.match(res.stdout, /Downloaded Pitchfork Desktop/);
      const desktopBin = path.join(prefix, "bin/pitchfork-desktop");
      assert.ok(fs.existsSync(desktopBin));
      assert.ok((fs.statSync(desktopBin).mode & 0o111) !== 0);
      const calls = fs.readFileSync(logFile, "utf8").trim().split("\n");
      assert.deepEqual(calls, ["setup --auto", "daemon start", "daemon status"]);
    } finally {
      await relSrv.close();
    }
  });

  await test("archive path traversal and symlink rejection still fail closed", async () => {
    const dir = makeTempDir("traversal");
    const releaseDir = path.join(dir, "release");
    const prefix = path.join(dir, "prefix");
    fs.mkdirSync(releaseDir, { recursive: true });
    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);

    execSafe("python3", [
      "-c",
      `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    data = b"bad"
    info = tarfile.TarInfo(name="../escape")
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
`,
      path.join(releaseDir, cliArchive),
    ]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const relSrv = await startServer(releaseDir);
    try {
      const res = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--no-setup", "--no-start"],
        {
          PATH: `${unameShim}:${process.env.PATH ?? ""}`,
          HOME: dir,
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
        },
      );
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /unsafe path entry/);
      assert.equal(fs.existsSync(prefix), false);
    } finally {
      await relSrv.close();
    }
  });

  await test("darwin x86_64 dry-run does not offer arm64-only DMG", async () => {
    const dir = makeTempDir("intel-mac-dry");
    const shimDir = makeUnameShim(dir, "Darwin", "x86_64");
    const prefix = path.join(dir, "prefix");
    const res = await runSh(
      ["--dry-run", "--version", VERSION, "--prefix", prefix, "--install-desktop"],
      {
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
        HOME: dir,
        PITCHFORK_RELEASE_BASE_URL: "http://127.0.0.1:9/",
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /OS\/arch:\s+darwin\/x86_64/);
    assert.match(res.stdout, /unavailable for darwin\/x86_64 \(macOS arm64/);
  });

  await test("interactive PTY defaults to daemon start while non-TTY and --yes stay quiet", () => {
    const dir = makeTempDir("pty-start");
    const shimDir = makeUnameShim(dir, "Linux", "x86_64");
    const prefix = path.join(dir, "prefix");
    const env = {
      PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      HOME: dir,
      PITCHFORK_RELEASE_BASE_URL: "http://127.0.0.1:9/",
    };
    const pyPty = `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
proc = subprocess.Popen(
    ["sh", sys.argv[1], "--dry-run", "--version", sys.argv[2], "--prefix", sys.argv[3], *sys.argv[4:]],
    stdin=slave, stdout=slave, stderr=slave, close_fds=True,
)
os.close(slave)
chunks = []
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            data = os.read(master, 4096)
        except OSError:
            break
        if not data:
            break
        chunks.append(data)
    elif proc.poll() is not None:
        break
os.close(master)
rc = proc.wait(timeout=5)
if rc != 0:
    sys.exit(rc)
sys.stdout.buffer.write(b"".join(chunks))
`;
    const ptyOut = execSafe("python3", ["-c", pyPty, installSh, VERSION, prefix], {
      env,
      encoding: "utf8",
    });
    assert.match(ptyOut, /Start:\s+.*fk daemon start/);

    const ptyYesOut = execSafe("python3", ["-c", pyPty, installSh, VERSION, prefix, "--yes"], {
      env,
      encoding: "utf8",
    });
    assert.match(ptyYesOut, /Start:\s+skipped/);

    const nonTty = spawnSafeSync(
      "sh",
      [installSh, "--dry-run", "--version", VERSION, "--prefix", prefix],
      { env },
    );
    assert.equal(nonTty.status, 0, nonTty.stderr);
    assert.match(nonTty.stdout, /Start:\s+skipped/);
  });

  await test("Node tarball rejects ancestor and escaping symlinks", async () => {
    const dir = makeTempDir("node-symlink-escape");
    const releaseDir = path.join(dir, "release");
    const nodeDistDir = path.join(dir, "node-dist");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(nodeDistDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: "#!/bin/sh\necho fk\n",
        [`${cliStem}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    const nodeStem = "node-v24.13.0-linux-x64";
    const nodeArchive = `${nodeStem}.tar.gz`;
    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const pathEnv = makeMinimalPathWithoutNode(dir, [unameShim]);
    const relSrv = await startServer(releaseDir);
    const nodeSrv = await startServer(nodeDistDir);
    try {
      for (const [label, script, pattern] of [
        [
          "bin-ancestor-symlink",
          `import sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    info = tarfile.TarInfo(name="${nodeStem}/bin")
    info.type = tarfile.SYMTYPE
    info.linkname = "/tmp/outside"
    tf.addfile(info)
`,
          /forbidden symlink on critical path/,
        ],
        [
          "relative-escape-symlink",
          `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    d = b"#!/bin/sh\\necho 24\\n"
    n = tarfile.TarInfo(name="${nodeStem}/bin/node")
    n.size = len(d)
    n.mode = 0o755
    tf.addfile(n, io.BytesIO(d))
    info = tarfile.TarInfo(name="${nodeStem}/bin/evil")
    info.type = tarfile.SYMTYPE
    info.linkname = "../../etc/passwd"
    tf.addfile(info)
`,
          /symlink escapes package root/,
        ],
        [
          "chained-relative-symlink-escape",
          `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    d = b"#!/bin/sh\\necho 24\\n"
    n = tarfile.TarInfo(name="${nodeStem}/bin/node")
    n.size = len(d)
    n.mode = 0o755
    tf.addfile(n, io.BytesIO(d))
    l1 = tarfile.TarInfo(name="${nodeStem}/sub/l1")
    l1.type = tarfile.SYMTYPE
    l1.linkname = ".."
    tf.addfile(l1)
    l2 = tarfile.TarInfo(name="${nodeStem}/sub/l2")
    l2.type = tarfile.SYMTYPE
    l2.linkname = "l1/../outside_target"
    tf.addfile(l2)
`,
          /refusing (directory|broken|escaping|unsafe) symlink|refusing symlink escaping|symlink escapes/,
        ],
        [
          "trailing-slash-symlink-target",
          `import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    d = b"#!/bin/sh\\necho 24\\n"
    n = tarfile.TarInfo(name="${nodeStem}/bin/node")
    n.size = len(d)
    n.mode = 0o755
    tf.addfile(n, io.BytesIO(d))
    l1 = tarfile.TarInfo(name="${nodeStem}/bin/badlink")
    l1.type = tarfile.SYMTYPE
    l1.linkname = "node/"
    tf.addfile(l1)
`,
          /refusing unsafe symlink target/,
        ],
      ]) {
        execSafe("python3", ["-c", script, path.join(nodeDistDir, nodeArchive)]);
        writeChecksums(nodeDistDir, [nodeArchive], "SHASUMS256.txt");
        const res = await runSh(
          ["--version", VERSION, "--prefix", prefix, "--no-setup", "--no-start"],
          {
            PATH: pathEnv,
            HOME: homeDir,
            XDG_DATA_HOME: path.join(homeDir, ".local/share"),
            PITCHFORK_RELEASE_BASE_URL: relSrv.url,
            PITCHFORK_NODE_BASE_URL: nodeSrv.url,
          },
        );
        assert.notEqual(res.status, 0, label);
        assert.match(res.stderr, pattern, label);
        assert.equal(fs.existsSync(prefix), false, label);
      }
    } finally {
      await relSrv.close();
      await nodeSrv.close();
    }
  });

  await test("wrapper rewriting safely quotes shell metacharacters in PITCHFORK_NODE_DIR", async () => {
    const dir = makeTempDir("wrapper-quote");
    const releaseDir = path.join(dir, "release");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    const pwnMarker = path.join(dir, "pwned");
    const trickyNodeDir = path.join(dir, `node 'dir' "$(touch ${pwnMarker})"`);
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(trickyNodeDir, "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(trickyNodeDir, "bin/node"),
      `#!/bin/sh
if [ "\${1:-}" = "-p" ]; then echo 24; exit 0; fi
echo "SAFE_NODE:$*"
`,
    );
    fs.chmodSync(path.join(trickyNodeDir, "bin/node"), 0o755);

    const oldBinDir = path.join(dir, "old-node-bin");
    fs.mkdirSync(oldBinDir, { recursive: true });
    fs.writeFileSync(path.join(oldBinDir, "node"), "#!/bin/sh\necho 20\n");
    fs.chmodSync(path.join(oldBinDir, "node"), 0o755);

    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: makeStandardWrapper("packages/cli/dist/cli.js"),
        [`${cliStem}/bin/fkd`]: makeStandardWrapper("packages/cli/dist/daemon-bin.js"),
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const pathEnv = makeMinimalPathWithoutNode(dir, [unameShim, oldBinDir]);
    const relSrv = await startServer(releaseDir);
    try {
      const res = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--no-setup", "--no-start"],
        {
          PATH: pathEnv,
          HOME: homeDir,
          PITCHFORK_NODE_DIR: trickyNodeDir,
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
        },
      );
      assert.equal(res.status, 0, res.stderr);
      const fkRes = spawnSafeSync(path.join(prefix, "bin/fk"), ["--ok"], {
        env: { PATH: pathEnv, HOME: homeDir },
      });
      assert.equal(fkRes.status, 0, fkRes.stderr);
      assert.match(fkRes.stdout, /SAFE_NODE:.*packages\/cli\/dist\/cli\.js --ok/);
      assert.equal(fs.existsSync(pwnMarker), false, "shell injection executed!");
    } finally {
      await relSrv.close();
    }
  });

  await test("--start fails non-zero when fk daemon status fails", async () => {
    const dir = makeTempDir("start-status-fail");
    const releaseDir = path.join(dir, "release");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: `#!/bin/sh
if [ "$*" = "daemon status" ]; then
  echo "fkd status: stopped"
  exit 1
fi
exit 0
`,
        [`${cliStem}/bin/fkd`]: "#!/bin/sh\necho fkd\n",
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const relSrv = await startServer(releaseDir);
    try {
      const res = await runSh(["--version", VERSION, "--prefix", prefix, "--no-setup", "--start"], {
        PATH: `${unameShim}:${process.env.PATH ?? ""}`,
        HOME: homeDir,
        PITCHFORK_RELEASE_BASE_URL: relSrv.url,
      });
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /fk daemon status/);
    } finally {
      await relSrv.close();
    }
  });

  await test("later install failure restores previous managed Node.js backup intact", async () => {
    const dir = makeTempDir("node-backup-restore");
    const releaseDir = path.join(dir, "release");
    const nodeDistDir = path.join(dir, "node-dist");
    const homeDir = path.join(dir, "home");
    const prefix = path.join(dir, "prefix");
    const managedNodeDir = path.join(homeDir, ".local/share/pitchfork/node");
    const shimDir = path.join(dir, "fail-mv-shim");
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.mkdirSync(nodeDistDir, { recursive: true });
    fs.mkdirSync(path.join(managedNodeDir, "bin"), { recursive: true });
    fs.mkdirSync(shimDir, { recursive: true });

    // Pre-existing managed Node (older version, e.g., 20) that must be restored on failure.
    const sentinelPath = path.join(managedNodeDir, "PRIOR_NODE_SENTINEL");
    fs.writeFileSync(sentinelPath, "OLD_MANAGED_NODE\n");
    fs.writeFileSync(path.join(managedNodeDir, "bin/node"), "#!/bin/sh\necho 20\n");
    fs.chmodSync(path.join(managedNodeDir, "bin/node"), 0o755);

    const nodeStem = "node-v24.13.0-linux-x64";
    const nodeArchive = `${nodeStem}.tar.gz`;
    makeTarball(nodeDistDir, nodeArchive, { [`${nodeStem}/bin/node`]: "#!/bin/sh\necho 24\n" }, [
      nodeStem,
    ]);
    writeChecksums(nodeDistDir, [nodeArchive], "SHASUMS256.txt");

    const cliStem = `pitchfork-cli-linux-x86_64-${VERSION}`;
    const cliArchive = `${cliStem}.tar.gz`;
    const rexArchive = `fk-rex-x86_64-unknown-linux-gnu-${VERSION}.tar.gz`;
    makeTarball(
      releaseDir,
      cliArchive,
      {
        [`${cliStem}/bin/fk`]: makeStandardWrapper("packages/cli/dist/cli.js"),
        [`${cliStem}/bin/fkd`]: makeStandardWrapper("packages/cli/dist/daemon-bin.js"),
        [`${cliStem}/lib/pitchfork/package.json`]: '{"name":"pitchfork"}\n',
      },
      [cliStem],
    );
    makeTarball(releaseDir, rexArchive, { "fk-rex": "#!/bin/sh\necho rex\n" }, ["fk-rex"]);
    writeChecksums(releaseDir, [cliArchive, rexArchive]);

    // Fail mv specifically when committing staged bin/fkd so managed Node swap already happened.
    const realMv = spawnSafeSync("sh", ["-c", "command -v mv"]).stdout.trim();
    fs.writeFileSync(
      path.join(shimDir, "mv"),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    *"/stage/bin/fkd"*)
      echo "simulated CLI commit failure" >&2
      exit 1
      ;;
  esac
done
exec "${realMv}" "$@"
`,
    );
    fs.chmodSync(path.join(shimDir, "mv"), 0o755);

    const unameShim = makeUnameShim(dir, "Linux", "x86_64");
    const pathEnv = makeMinimalPathWithoutNode(dir, [unameShim, shimDir]);
    const relSrv = await startServer(releaseDir);
    const nodeSrv = await startServer(nodeDistDir);
    try {
      const res = await runSh(
        ["--version", VERSION, "--prefix", prefix, "--no-setup", "--no-start"],
        {
          PATH: pathEnv,
          HOME: homeDir,
          XDG_DATA_HOME: path.join(homeDir, ".local/share"),
          PITCHFORK_RELEASE_BASE_URL: relSrv.url,
          PITCHFORK_NODE_BASE_URL: nodeSrv.url,
        },
      );
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /simulated CLI commit failure/);
      assert.equal(fs.readFileSync(sentinelPath, "utf8"), "OLD_MANAGED_NODE\n");
      const leftoverBaks = fs
        .readdirSync(path.dirname(managedNodeDir))
        .filter((n) => n.startsWith("node.bak."));
      assert.deepEqual(leftoverBaks, []);
    } finally {
      await relSrv.close();
      await nodeSrv.close();
    }
  });

  await test("release.yml, tauri.conf.json, and Entitlements.plist parse cleanly", () => {
    const checkScript = `
import json, plistlib, sys
with open(sys.argv[1], "r") as f:
    conf = json.load(f)
assert conf["bundle"]["macOS"]["hardenedRuntime"] is True
assert conf["bundle"]["macOS"]["entitlements"] == "Entitlements.plist"
assert conf["bundle"]["longDescription"]
assert "linux" in conf["bundle"]
with open(sys.argv[2], "rb") as f:
    ent = plistlib.load(f)
assert ent.get("com.apple.security.device.audio-input") is True
assert "com.apple.security.app-sandbox" not in ent
print("JSON + plist OK")
`;
    execSafe("python3", ["-c", checkScript, tauriConf, entitlementsPlist]);

    // Strict YAML parse using the workspace yaml package (no degraded fallback).
    const strictYamlCheck = `
import assert from "node:assert/strict";
import fs from "node:fs";
import YAML from "./packages/cli/node_modules/yaml/dist/index.js";
const raw = fs.readFileSync(${JSON.stringify(releaseYml)}, "utf8");
const doc = YAML.parse(raw);
const jobs = doc.jobs;
for (const name of ["rex", "rex-linux-arm64", "cli", "cli-linux-arm64", "desktop", "desktop-linux", "publish"]) {
  assert.ok(jobs[name], "missing job " + name);
}
assert.deepEqual(
  [...jobs.publish.needs].sort(),
  ["cli", "cli-linux-arm64", "desktop", "desktop-linux", "rex", "rex-linux-arm64"],
);
const desktopRun = JSON.stringify(jobs.desktop);
assert.match(desktopRun, /unset APPLE_API_KEY_P8/);
assert.match(JSON.stringify(jobs["desktop-linux"]), /ubuntu-22\\.04/);
assert.match(JSON.stringify(jobs.publish), /\\*\\.AppImage/);
assert.match(JSON.stringify(jobs.publish), /\\*\\.deb/);
`;
    execSafe("node", ["--input-type=module", "-e", strictYamlCheck], { cwd: root });
  });
} finally {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
