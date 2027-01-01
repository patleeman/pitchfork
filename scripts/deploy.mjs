#!/usr/bin/env node
/**
 * Portable single-command Pitchfork deploy script.
 *
 * - Builds `packages/` and `apps/desktop/dist` on the local daemon host.
 * - Frontend-only changes publish straight to `fkd` (`POST /api/v1/desktop-bundle/publish`)
 *   for live hot-swap inside Pitchfork Desktop with zero Rust rebuild or app restart.
 * - Daemon (`packages/`) changes gracefully restart `fkd` before publishing.
 * - Native `apps/desktop/src-tauri/` changes (or `--force-native`) run a safe remote
 *   macOS build -> stage -> strict ad-hoc codesign -> atomic swap via `fk host sync/exec`.
 * - Detects `apps/mobile/` commit drift against `<stateDir>/.mobile-deploy-sha` and
 *   prints pending changes without ever auto-uploading to TestFlight.
 *
 * Zero hardcoded personal hostnames, user paths, bundle IDs, or team IDs.
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SAFE_APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
const NATIVE_HASH_FILE = "native-build-hash";
const DAEMON_SHA_FILE = "daemon-build-sha";
const MOBILE_STAMP_FILE = ".mobile-deploy-sha";

export function defaultStateDir(env = process.env) {
  const xdg = env.XDG_STATE_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".local", "state");
  return path.join(base, "pitchfork", "deploy");
}

export function usageText() {
  return `Usage: node scripts/deploy.mjs [options]

Options:
  --mac-host <host>           Connected fk-runner macOS host (or PITCHFORK_MAC_HOST)
  --mac-build-dir <dir>       Dedicated Desktop build dir on macOS host (or PITCHFORK_MAC_BUILD_DIR)
  --app-name <name>           macOS .app bundle name without .app (default: Pitchfork)
  --apps-dir <dir>            macOS install dir (default: /Applications)
  --fkd-url <url>             Local/target fkd base URL (or PITCHFORK_FKD_URL, default: http://127.0.0.1:4790)
  --fkd-token-file <path>     Optional bearer token file (or PITCHFORK_API_TOKEN_FILE)
  --state-dir <dir>           Local deploy stamp dir outside Git (or PITCHFORK_DEPLOY_STATE_DIR)
  --fk <bin>                  fk CLI binary (default: fk, or FK_BIN)
  --skip-tests                Skip running local test suites before deploy
  --force-desktop             Force Desktop frontend rebuild & bundle publish even on daemon-only diffs
  --force-native              Force remote macOS Tauri native build & swap
  --check-mobile              Report apps/mobile drift against .mobile-deploy-sha and exit
  --mark-mobile-deployed [sha] Record HEAD (or given SHA) in .mobile-deploy-sha and exit
  --dry-run                   Print the deploy plan without building, restarting, or publishing
  -h, --help                  Show this help message
`;
}

export function parseDeployArgs(argv, env = process.env) {
  const opts = {
    macHost: env.PITCHFORK_MAC_HOST?.trim() || "",
    macBuildDir: env.PITCHFORK_MAC_BUILD_DIR?.trim() || "",
    appName: env.PITCHFORK_APP_NAME?.trim() || "Pitchfork",
    appsDir: env.PITCHFORK_APPS_DIR?.trim() || "/Applications",
    fkdUrl: (env.PITCHFORK_FKD_URL?.trim() || "http://127.0.0.1:4790").replace(/\/+$/, ""),
    fkdTokenFile: env.PITCHFORK_API_TOKEN_FILE?.trim() || "",
    stateDir: env.PITCHFORK_DEPLOY_STATE_DIR?.trim() || defaultStateDir(env),
    fkBin: env.FK_BIN?.trim() || "fk",
    skipTests: false,
    forceDesktop: false,
    forceNative: false,
    checkMobile: false,
    markMobileDeployed: false,
    markMobileSha: "",
    dryRun: false,
    help: false,
  };

  const requireValue = (i, flag) => {
    const val = argv[i + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Option ${flag} requires a value`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--mac-host":
        opts.macHost = requireValue(i, arg);
        i += 1;
        break;
      case "--mac-build-dir":
        opts.macBuildDir = requireValue(i, arg);
        i += 1;
        break;
      case "--app-name":
        opts.appName = requireValue(i, arg);
        i += 1;
        break;
      case "--apps-dir":
        opts.appsDir = requireValue(i, arg);
        i += 1;
        break;
      case "--fkd-url":
        opts.fkdUrl = requireValue(i, arg).replace(/\/+$/, "");
        i += 1;
        break;
      case "--fkd-token-file":
        opts.fkdTokenFile = requireValue(i, arg);
        i += 1;
        break;
      case "--state-dir":
        opts.stateDir = requireValue(i, arg);
        i += 1;
        break;
      case "--fk":
        opts.fkBin = requireValue(i, arg);
        i += 1;
        break;
      case "--skip-tests":
        opts.skipTests = true;
        break;
      case "--force-desktop":
        opts.forceDesktop = true;
        break;
      case "--force-native":
        opts.forceNative = true;
        break;
      case "--check-mobile":
        opts.checkMobile = true;
        break;
      case "--mark-mobile-deployed": {
        opts.markMobileDeployed = true;
        const next = argv[i + 1];
        if (next && !next.startsWith("-")) {
          opts.markMobileSha = next;
          i += 1;
        }
        break;
      }
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "-h":
      case "--help":
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!SAFE_APP_NAME_RE.test(opts.appName)) {
    throw new Error(`Unsafe --app-name value: ${opts.appName}`);
  }

  return opts;
}

function normalizePosix(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isTestPath(norm) {
  return (
    /(?:^|\/)test\//.test(norm) ||
    /(?:^|\/)tests\//.test(norm) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(norm)
  );
}

/**
 * Classifies changed repo-relative paths into deployment buckets.
 */
export function classifyChangedPaths(rawPaths) {
  const nativeFiles = [];
  const frontendFiles = [];
  const packageFiles = [];
  const mobileFiles = [];

  for (const raw of rawPaths) {
    const norm = normalizePosix(String(raw).trim());
    if (!norm) continue;
    if (norm.startsWith("apps/desktop/src-tauri/")) {
      nativeFiles.push(norm);
      continue;
    }
    if (norm.startsWith("apps/mobile/")) {
      mobileFiles.push(norm);
      continue;
    }
    if (norm.startsWith("apps/desktop/")) {
      if (!isTestPath(norm)) frontendFiles.push(norm);
      continue;
    }
    if (norm.startsWith("packages/")) {
      if (!isTestPath(norm)) {
        packageFiles.push(norm);
        if (norm.startsWith("packages/core/src/")) {
          frontendFiles.push(norm);
        }
      }
    }
  }

  return {
    nativeChanged: nativeFiles.length > 0,
    frontendChanged: frontendFiles.length > 0,
    packagesChanged: packageFiles.length > 0,
    mobileChanged: mobileFiles.length > 0,
    matched: {
      nativeFiles: [...new Set(nativeFiles)].sort(),
      frontendFiles: [...new Set(frontendFiles)].sort(),
      packageFiles: [...new Set(packageFiles)].sort(),
      mobileFiles: [...new Set(mobileFiles)].sort(),
    },
  };
}

/**
 * Computes a deterministic SHA-256 hash over `apps/desktop/src-tauri/` inputs.
 * Skips build outputs (`target/`, `gen/`).
 */
export function computeNativeInputHash(repoRoot) {
  const tauriDir = path.join(repoRoot, "apps", "desktop", "src-tauri");
  if (!fs.existsSync(tauriDir)) return null;

  const files = [];
  const walk = (absDir, relPrefix) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "target" || entry.name === "gen" || entry.name === ".DS_Store") continue;
      if (entry.isSymbolicLink()) continue;
      const absChild = path.join(absDir, entry.name);
      const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(absChild, relChild);
      } else if (entry.isFile()) {
        const bytes = fs.readFileSync(absChild);
        const sha = crypto.createHash("sha256").update(bytes).digest("hex");
        files.push(`${relChild}:${bytes.byteLength}:${sha}`);
      }
    }
  };
  walk(tauriDir, "");
  files.sort();
  return crypto
    .createHash("sha256")
    .update(`${files.join("\n")}\n`)
    .digest("hex");
}

function gitOutputRaw(repoRoot, args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitOutput(repoRoot, args) {
  return gitOutputRaw(repoRoot, args).trim();
}

export function resolveHeadSha(repoRoot) {
  return gitOutput(repoRoot, ["rev-parse", "HEAD"]);
}

/**
 * Parses `git status --porcelain` without trimming leading spaces on line 1
 * (e.g. `" M packages/cli/src/file.ts"` must keep its 2-column status prefix intact).
 */
export function parsePorcelainPaths(rawOutput) {
  const paths = [];
  if (!rawOutput) return paths;
  const lines = rawOutput.replace(/\r?\n$/, "").split(/\r?\n/);
  for (const line of lines) {
    if (line.length < 4) continue;
    const tail = line.slice(3).trim();
    if (!tail) continue;
    const arrow = tail.indexOf(" -> ");
    paths.push(arrow >= 0 ? tail.slice(arrow + 4).trim() : tail);
  }
  return paths;
}

export function collectChangedPathsSince(repoRoot, baseSha) {
  const paths = new Set();
  if (baseSha) {
    try {
      const committed = gitOutput(repoRoot, ["diff", "--name-only", `${baseSha}..HEAD`]);
      for (const line of committed.split(/\r?\n/)) {
        if (line.trim()) paths.add(line.trim());
      }
    } catch {
      // Base SHA not reachable; caller falls back to hash checks.
    }
  }
  try {
    const status = gitOutputRaw(repoRoot, ["status", "--porcelain"]);
    for (const rel of parsePorcelainPaths(status)) {
      paths.add(rel);
    }
  } catch {
    // ignore
  }
  return [...paths].sort();
}

export function resolveMobileDrift(repoRoot, stampSha) {
  if (!stampSha || !/^[0-9a-f]{7,64}$/i.test(stampSha.trim())) {
    return {
      stamped: false,
      stampSha: null,
      commits: [],
      hasDrift: false,
    };
  }
  const cleanStamp = stampSha.trim();
  try {
    execFileSync("git", ["cat-file", "-e", `${cleanStamp}^{commit}`], {
      cwd: repoRoot,
      stdio: "ignore",
    });
  } catch {
    return {
      stamped: false,
      stampSha: cleanStamp,
      commits: [],
      hasDrift: false,
    };
  }
  const out = gitOutput(repoRoot, ["log", "--oneline", `${cleanStamp}..HEAD`, "--", "apps/mobile"]);
  const commits = out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    stamped: true,
    stampSha: cleanStamp,
    commits,
    hasDrift: commits.length > 0,
  };
}

export function decideDeployPlan({
  classification,
  previousNativeHash,
  currentNativeHash,
  forceDesktop = false,
  forceNative = false,
  mobileDrift,
}) {
  const nativeHashChanged =
    Boolean(currentNativeHash) &&
    Boolean(previousNativeHash) &&
    currentNativeHash !== previousNativeHash;
  const nativeUnknown = Boolean(currentNativeHash) && !previousNativeHash;
  const needsNativeBuild = Boolean(
    forceNative || classification.nativeChanged || nativeHashChanged || nativeUnknown,
  );
  const needsDaemonRestart = classification.packagesChanged;
  const publishDesktopBundle = Boolean(forceDesktop || classification.frontendChanged);

  let reason = "no-op";
  if (forceNative) reason = "forced-native";
  else if (classification.nativeChanged || nativeHashChanged) reason = "native-src-tauri-changed";
  else if (nativeUnknown) reason = "initial-native-stamp";
  else if (needsDaemonRestart && publishDesktopBundle) reason = "packages-and-frontend-changed";
  else if (needsDaemonRestart) reason = "daemon-only";
  else if (forceDesktop) reason = "forced-desktop";
  else if (publishDesktopBundle) reason = "frontend-only";

  return {
    reason,
    needsDaemonRestart,
    publishDesktopBundle,
    needsNativeBuild,
    nativeHashChanged,
    mobileHasDrift: Boolean(mobileDrift?.hasDrift || classification.mobileChanged),
  };
}

/**
 * Generates a portable macOS build + strict ad-hoc codesign + atomic swap script.
 * Dynamically resolves a working Node >=20 binary without hardcoded user paths.
 */
export function buildMacDeployScript({
  buildDir,
  appName = "Pitchfork",
  appsDir = "/Applications",
}) {
  if (!SAFE_APP_NAME_RE.test(appName)) {
    throw new Error(`Unsafe appName: ${appName}`);
  }
  const qBuildDir = shellQuote(buildDir);
  const qAppName = shellQuote(appName);
  const qAppsDir = shellQuote(appsDir);

  return `set -euo pipefail
BUILD_DIR=${qBuildDir}
APP_NAME=${qAppName}
APPS_DIR=${qAppsDir}

export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$HOME/.local/share/pnpm:$PATH"

find_node20() {
  local candidates=()
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  if command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --shell bash 2>/dev/null || true)" || true
    if command -v node >/dev/null 2>&1; then
      candidates+=("$(command -v node)")
    fi
  fi
  if [ -d "$HOME/.nvm/versions/node" ]; then
    for bin in "$HOME"/.nvm/versions/node/*/bin/node; do
      [ -x "$bin" ] && candidates+=("$bin")
    done
  fi
  if [ -d "$HOME/.local/share/fnm/node-versions" ]; then
    for bin in "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node; do
      [ -x "$bin" ] && candidates+=("$bin")
    done
  fi
  for bin in /opt/homebrew/opt/node@24/bin/node /opt/homebrew/opt/node@22/bin/node /opt/homebrew/opt/node@20/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$bin" ] && candidates+=("$bin")
  done

  for bin in "\${candidates[@]}"; do
    local major
    major="$("$bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if [ "$major" -ge 20 ] 2>/dev/null; then
      printf '%s' "$bin"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node20 || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: could not locate Node >= 20 on remote macOS host." >&2
  exit 1
fi
export PATH="$(dirname "$NODE_BIN"):$PATH"
echo "Using Node: $("$NODE_BIN" -v) ($NODE_BIN)"

if ! command -v pnpm >/dev/null 2>&1; then
  if command -v corepack >/dev/null 2>&1; then
    corepack enable >/dev/null 2>&1 || true
  fi
fi
if ! command -v pnpm >/dev/null 2>&1; then
  echo "Error: pnpm not found on remote macOS host." >&2
  exit 1
fi

cd "$BUILD_DIR/apps/desktop"
pnpm install --frozen-lockfile
pnpm tauri build --bundles app

BUILT_APP="$BUILD_DIR/apps/desktop/src-tauri/target/release/bundle/macos/\${APP_NAME}.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Error: built app bundle not found at $BUILT_APP" >&2
  exit 1
fi

STAGE_DIR="$(mktemp -d "\${TMPDIR:-/tmp}/pitchfork-stage.XXXXXX")"
cleanup() { rm -rf "$STAGE_DIR"; }
trap cleanup EXIT

STAGED_APP="$STAGE_DIR/\${APP_NAME}.app"
ditto "$BUILT_APP" "$STAGED_APP"
codesign --force --deep --sign - "$STAGED_APP"
codesign --verify --deep --strict "$STAGED_APP"

DEST_APP="$APPS_DIR/\${APP_NAME}.app"
BACKUP_APP="$APPS_DIR/.\${APP_NAME}.app.bak"
rm -rf "$BACKUP_APP"
if [ -d "$DEST_APP" ]; then
  mv "$DEST_APP" "$BACKUP_APP"
fi
if mv "$STAGED_APP" "$DEST_APP"; then
  rm -rf "$BACKUP_APP"
else
  if [ -d "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$DEST_APP"
  fi
  exit 1
fi
echo "Installed and verified: $DEST_APP"
`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function readStamp(stateDir, name) {
  const file = path.join(stateDir, name);
  try {
    const val = fs.readFileSync(file, "utf8").trim();
    return val || null;
  } catch {
    return null;
  }
}

function writeStamp(stateDir, name, value) {
  fs.mkdirSync(stateDir, { recursive: true });
  const target = path.join(stateDir, name);
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${value}\n`, "utf8");
  fs.renameSync(tmp, target);
}

function readBearerToken(opts) {
  const inline = process.env.PITCHFORK_API_TOKEN?.trim();
  if (inline) return inline;
  if (opts.fkdTokenFile && fs.existsSync(opts.fkdTokenFile)) {
    const content = fs.readFileSync(opts.fkdTokenFile, "utf8").trim();
    if (content) return content;
  }
  return "";
}

function runLocal(cmd, args, cwd, extraEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status ?? 1}): ${cmd} ${args.join(" ")}`);
  }
}

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Strictly parses an ISO-8601 timestamp without JS Date rollover
 * (e.g. rejects `"2026-02-30T00:00:00Z"` instead of rolling it into March 2).
 */
export function parseStrictIsoTimestampMs(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }
  if (match[8] !== "Z") {
    const offHour = Number(match[10]);
    const offMin = Number(match[11]);
    if (offHour < 0 || offHour > 23 || offMin < 0 || offMin > 59) {
      return null;
    }
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function hasValidDaemonBaseline(identity) {
  if (!identity || typeof identity !== "object") return false;
  if (typeof identity.pid !== "number" || !Number.isInteger(identity.pid) || identity.pid <= 0) {
    return false;
  }
  return parseStrictIsoTimestampMs(identity.startedAt) !== null;
}

export async function fetchDaemonIdentity(fkdUrl, token, fetchImpl = fetch) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${fkdUrl}/api/v1/status`, {
    headers,
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const pid =
    typeof body?.pid === "number" && Number.isInteger(body.pid) && body.pid > 0 ? body.pid : null;
  const rawStartedAt = typeof body?.startedAt === "string" ? body.startedAt.trim() : "";
  const startedAt = parseStrictIsoTimestampMs(rawStartedAt) !== null ? rawStartedAt : null;
  return { pid, startedAt };
}

export function isNewDaemonInstance(before, after) {
  if (!hasValidDaemonBaseline(before) || !after) return false;
  if (typeof after.pid === "number" && Number.isInteger(after.pid) && after.pid > 0) {
    if (after.pid !== before.pid) return true;
  }
  const beforeMs = parseStrictIsoTimestampMs(before.startedAt);
  const afterMs = parseStrictIsoTimestampMs(after.startedAt);
  if (beforeMs !== null && afterMs !== null && afterMs > beforeMs) {
    return true;
  }
  return false;
}

export async function waitForDaemonRestart(
  fkdUrl,
  token,
  beforeIdentity,
  { timeoutMs = 25_000, pollMs = 400, fetchImpl = fetch } = {},
) {
  if (!hasValidDaemonBaseline(beforeIdentity)) {
    throw new Error(
      "Cannot verify daemon restart without a valid baseline pid and startedAt from /api/v1/status",
    );
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const current = await fetchDaemonIdentity(fkdUrl, token, fetchImpl);
      if (isNewDaemonInstance(beforeIdentity, current)) {
        return current;
      }
    } catch {
      // Daemon is restarting or closing its listening socket; keep polling.
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return null;
}

async function postJson(url, token, body = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, body: json };
}

function printMobileDriftReport(drift) {
  if (!drift.stamped) {
    console.log(
      "Mobile drift: no valid .mobile-deploy-sha stamp recorded (run --mark-mobile-deployed after uploading to TestFlight).",
    );
    return;
  }
  if (!drift.hasDrift) {
    console.log(`Mobile drift: up to date with ${drift.stampSha.slice(0, 10)}.`);
    return;
  }
  console.log(
    `Mobile drift: ${drift.commits.length} commit(s) touching apps/mobile since ${drift.stampSha.slice(0, 10)} (manual TestFlight opt-in required):`,
  );
  for (const line of drift.commits) {
    console.log(`  - ${line}`);
  }
}

async function main() {
  const opts = parseDeployArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usageText());
    return;
  }

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  if (opts.markMobileDeployed) {
    const sha = opts.markMobileSha || resolveHeadSha(repoRoot);
    writeStamp(opts.stateDir, MOBILE_STAMP_FILE, sha);
    console.log(`Recorded mobile deploy stamp: ${sha}`);
    return;
  }

  const mobileStamp = readStamp(opts.stateDir, MOBILE_STAMP_FILE);
  const mobileDrift = resolveMobileDrift(repoRoot, mobileStamp);

  if (opts.checkMobile) {
    printMobileDriftReport(mobileDrift);
    return;
  }

  const previousNativeHash = readStamp(opts.stateDir, NATIVE_HASH_FILE);
  const previousDaemonSha = readStamp(opts.stateDir, DAEMON_SHA_FILE);
  const currentNativeHash = computeNativeInputHash(repoRoot);
  const changedPaths = collectChangedPathsSince(repoRoot, previousDaemonSha);
  const classification = classifyChangedPaths(changedPaths);
  const plan = decideDeployPlan({
    classification,
    previousNativeHash,
    currentNativeHash,
    forceDesktop: opts.forceDesktop,
    forceNative: opts.forceNative,
    mobileDrift,
  });

  console.log("==> Pitchfork Deploy Plan");
  console.log(`    Reason:          ${plan.reason}`);
  console.log(`    Restart fkd:     ${plan.needsDaemonRestart ? "yes" : "no"}`);
  console.log(`    Publish UI:      ${plan.publishDesktopBundle ? "yes" : "no"}`);
  console.log(`    Native Mac app:  ${plan.needsNativeBuild ? "yes" : "no"}`);
  printMobileDriftReport(mobileDrift);

  if (opts.dryRun) {
    console.log("==> Dry run complete (no changes applied).");
    return;
  }

  if (!opts.skipTests) {
    console.log("==> Running tests");
    runLocal("pnpm", ["typecheck"], repoRoot);
    runLocal("pnpm", ["test"], repoRoot, { FK_TEST_PI_OFFLINE: "1" });
    if (plan.publishDesktopBundle || plan.needsNativeBuild) {
      runLocal("pnpm", ["--dir", "apps/desktop", "typecheck"], repoRoot);
      runLocal(
        "pnpm",
        ["--dir", "apps/desktop", "exec", "vitest", "run", "--no-file-parallelism"],
        repoRoot,
      );
    }
  }

  if (plan.needsDaemonRestart || plan.publishDesktopBundle) {
    console.log("==> Building packages");
    runLocal("pnpm", ["build"], repoRoot);
  }
  if (plan.publishDesktopBundle) {
    console.log("==> Building Desktop frontend");
    runLocal("pnpm", ["--dir", "apps/desktop", "build"], repoRoot);
  }

  const token = readBearerToken(opts);
  if (plan.needsDaemonRestart) {
    console.log(`==> Reading running fkd identity at ${opts.fkdUrl}/api/v1/status`);
    let beforeIdentity;
    try {
      beforeIdentity = await fetchDaemonIdentity(opts.fkdUrl, token);
    } catch (err) {
      throw new Error(
        `Failed to fetch pre-restart baseline from ${opts.fkdUrl}/api/v1/status: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!hasValidDaemonBaseline(beforeIdentity)) {
      throw new Error(
        `Pre-restart /api/v1/status at ${opts.fkdUrl} did not return a valid pid and finite startedAt timestamp; aborting restart.`,
      );
    }
    console.log(
      `==> Requesting graceful fkd restart at ${opts.fkdUrl} (previous pid=${beforeIdentity.pid}, startedAt=${beforeIdentity.startedAt})`,
    );
    const restartRes = await postJson(`${opts.fkdUrl}/api/v1/daemon/restart`, token, {
      whenIdle: true,
      waitForWorkers: true,
    });
    if (!restartRes.ok) {
      throw new Error(
        `fkd restart failed (${restartRes.status}): ${JSON.stringify(restartRes.body)}`,
      );
    }
    const nextIdentity = await waitForDaemonRestart(opts.fkdUrl, token, beforeIdentity, {
      timeoutMs: 25_000,
    });
    if (!nextIdentity) {
      throw new Error(
        `fkd did not restart into a new process within 25s at ${opts.fkdUrl} (previous pid=${beforeIdentity?.pid ?? "unknown"})`,
      );
    }
    console.log(
      `    Restarted cleanly: pid=${nextIdentity.pid ?? "unknown"} startedAt=${nextIdentity.startedAt ?? "unknown"}`,
    );
  }

  if (plan.publishDesktopBundle) {
    console.log(`==> Publishing Desktop UI bundle via ${opts.fkdUrl}`);
    const pubRes = await postJson(`${opts.fkdUrl}/api/v1/desktop-bundle/publish`, token, {});
    if (!pubRes.ok) {
      throw new Error(`Bundle publish failed (${pubRes.status}): ${JSON.stringify(pubRes.body)}`);
    }
    console.log(
      `    Published hash=${pubRes.body.hash} files=${pubRes.body.fileCount} changed=${pubRes.body.changed}`,
    );
  } else {
    console.log("==> Skipping Desktop frontend build & bundle publish (daemon-only change).");
  }

  if (plan.needsNativeBuild) {
    if (!opts.macHost || !opts.macBuildDir) {
      throw new Error(
        "Native apps/desktop/src-tauri/ build required, but --mac-host and --mac-build-dir were not provided.",
      );
    }
    console.log(`==> Syncing Desktop & core to ${opts.macHost}:${opts.macBuildDir}`);
    runLocal(
      opts.fkBin,
      [
        "host",
        "sync",
        opts.macHost,
        repoRoot,
        opts.macBuildDir,
        "--exclude",
        ".git",
        "--exclude",
        "node_modules",
        "--exclude",
        "target",
        "--exclude",
        "apps/mobile",
        "--exclude",
        "apps/rex",
      ],
      repoRoot,
    );
    console.log(`==> Building, codesigning, and swapping ${opts.appName}.app on ${opts.macHost}`);
    const script = buildMacDeployScript({
      buildDir: opts.macBuildDir,
      appName: opts.appName,
      appsDir: opts.appsDir,
    });
    const execRes = spawnSync(
      opts.fkBin,
      ["host", "exec", opts.macHost, "--cwd", opts.macBuildDir, "--script", "-"],
      { cwd: repoRoot, input: script, stdio: ["pipe", "inherit", "inherit"] },
    );
    if (execRes.status !== 0) {
      throw new Error(`Remote macOS build failed (${execRes.status ?? 1})`);
    }
    if (currentNativeHash) {
      writeStamp(opts.stateDir, NATIVE_HASH_FILE, currentNativeHash);
    }
  }

  try {
    writeStamp(opts.stateDir, DAEMON_SHA_FILE, resolveHeadSha(repoRoot));
  } catch {
    // Non-fatal in non-git environments.
  }

  console.log("==> Deploy complete.");
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
