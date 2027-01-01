import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMacDeployScript,
  classifyChangedPaths,
  computeNativeInputHash,
  decideDeployPlan,
  hasValidDaemonBaseline,
  isNewDaemonInstance,
  parseDeployArgs,
  parsePorcelainPaths,
  parseStrictIsoTimestampMs,
  resolveMobileDrift,
  waitForDaemonRestart,
} from "../../../scripts/deploy.mjs";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-deploy-test-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function commitFile(repo: string, relPath: string, content: string, message: string): string {
  const full = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  execFileSync("git", ["add", relPath], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message], { cwd: repo, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("deploy.mjs change classification and planning", () => {
  it("classifies frontend-only, daemon-only, native src-tauri, and mobile changes", () => {
    expect(
      classifyChangedPaths(["apps/desktop/src/App.tsx", "apps/desktop/test/a.test.ts"]),
    ).toEqual({
      nativeChanged: false,
      frontendChanged: true,
      packagesChanged: false,
      mobileChanged: false,
      matched: {
        nativeFiles: [],
        frontendFiles: ["apps/desktop/src/App.tsx"],
        packageFiles: [],
        mobileFiles: [],
      },
    });

    expect(
      classifyChangedPaths(["packages/cli/src/server.ts", "packages/cli/test/x.test.ts"]),
    ).toEqual({
      nativeChanged: false,
      frontendChanged: false,
      packagesChanged: true,
      mobileChanged: false,
      matched: {
        nativeFiles: [],
        frontendFiles: [],
        packageFiles: ["packages/cli/src/server.ts"],
        mobileFiles: [],
      },
    });

    expect(
      classifyChangedPaths([
        "packages/core/src/settings.ts",
        "apps/desktop/src-tauri/src/lib.rs",
        "apps/mobile/App.swift",
      ]),
    ).toEqual({
      nativeChanged: true,
      frontendChanged: true,
      packagesChanged: true,
      mobileChanged: true,
      matched: {
        nativeFiles: ["apps/desktop/src-tauri/src/lib.rs"],
        frontendFiles: ["packages/core/src/settings.ts"],
        packageFiles: ["packages/core/src/settings.ts"],
        mobileFiles: ["apps/mobile/App.swift"],
      },
    });
  });

  it("plans hot bundle publish without restart or native build on frontend-only diffs", () => {
    const plan = decideDeployPlan({
      classification: classifyChangedPaths(["apps/desktop/src/components/UpdateReadyPill.tsx"]),
      previousNativeHash: "a".repeat(64),
      currentNativeHash: "a".repeat(64),
      forceNative: false,
      mobileDrift: { stamped: true, stampSha: "1234567", commits: [], hasDrift: false },
    });
    expect(plan).toEqual({
      reason: "frontend-only",
      needsDaemonRestart: false,
      publishDesktopBundle: true,
      needsNativeBuild: false,
      nativeHashChanged: false,
      mobileHasDrift: false,
    });
  });

  it("skips Desktop build/publish on daemon-only changes unless --force-desktop is passed", () => {
    const daemonPlan = decideDeployPlan({
      classification: classifyChangedPaths(["packages/cli/src/routes/desktop-bundle.ts"]),
      previousNativeHash: "a".repeat(64),
      currentNativeHash: "a".repeat(64),
      forceNative: false,
      mobileDrift: { stamped: true, stampSha: "1234567", commits: [], hasDrift: false },
    });
    expect(daemonPlan.needsDaemonRestart).toBe(true);
    expect(daemonPlan.publishDesktopBundle).toBe(false);
    expect(daemonPlan.needsNativeBuild).toBe(false);
    expect(daemonPlan.reason).toBe("daemon-only");

    const forcedDesktop = decideDeployPlan({
      classification: classifyChangedPaths(["packages/cli/src/routes/desktop-bundle.ts"]),
      previousNativeHash: "a".repeat(64),
      currentNativeHash: "a".repeat(64),
      forceDesktop: true,
      forceNative: false,
      mobileDrift: { stamped: true, stampSha: "1234567", commits: [], hasDrift: false },
    });
    expect(forcedDesktop.needsDaemonRestart).toBe(true);
    expect(forcedDesktop.publishDesktopBundle).toBe(true);

    const corePlan = decideDeployPlan({
      classification: classifyChangedPaths(["packages/core/src/settings.ts"]),
      previousNativeHash: "a".repeat(64),
      currentNativeHash: "a".repeat(64),
      mobileDrift: { stamped: true, stampSha: "1234567", commits: [], hasDrift: false },
    });
    expect(corePlan.needsDaemonRestart).toBe(true);
    expect(corePlan.publishDesktopBundle).toBe(true);
    expect(corePlan.reason).toBe("packages-and-frontend-changed");

    const nativePlan = decideDeployPlan({
      classification: classifyChangedPaths(["apps/desktop/src/App.tsx"]),
      previousNativeHash: "a".repeat(64),
      currentNativeHash: "b".repeat(64),
      forceNative: false,
      mobileDrift: { stamped: true, stampSha: "1234567", commits: [], hasDrift: false },
    });
    expect(nativePlan.needsNativeBuild).toBe(true);
    expect(nativePlan.nativeHashChanged).toBe(true);
    expect(nativePlan.reason).toBe("native-src-tauri-changed");

    const forcedPlan = decideDeployPlan({
      classification: classifyChangedPaths([]),
      previousNativeHash: "a".repeat(64),
      currentNativeHash: "a".repeat(64),
      forceNative: true,
      mobileDrift: { stamped: true, stampSha: "1234567", commits: [], hasDrift: false },
    });
    expect(forcedPlan.needsNativeBuild).toBe(true);
    expect(forcedPlan.reason).toBe("forced-native");
  });

  it("hashes native inputs deterministically and detects mobile drift in temp git repo", () => {
    const repo = makeTempRepo();
    const baseSha = commitFile(
      repo,
      "apps/desktop/src-tauri/src/lib.rs",
      "fn main() {}",
      "init native",
    );
    commitFile(repo, "apps/desktop/src-tauri/target/ignored.txt", "ignore", "add target artifact");

    const h1 = computeNativeInputHash(repo);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);

    // Modifying target/ does not change native hash.
    fs.writeFileSync(
      path.join(repo, "apps/desktop/src-tauri/target/ignored.txt"),
      "changed",
      "utf8",
    );
    expect(computeNativeInputHash(repo)).toBe(h1);

    // Modifying src-tauri/src/ changes native hash.
    commitFile(
      repo,
      "apps/desktop/src-tauri/src/lib.rs",
      "fn main() { let _ = 1; }",
      "edit native",
    );
    expect(computeNativeInputHash(repo)).not.toBe(h1);

    // No mobile commits yet.
    expect(resolveMobileDrift(repo, baseSha).hasDrift).toBe(false);

    // Adding an apps/mobile commit flags drift.
    commitFile(repo, "apps/mobile/Sources/App.swift", "struct App {}", "feat(mobile): add view");
    const drift = resolveMobileDrift(repo, baseSha);
    expect(drift.hasDrift).toBe(true);
    expect(drift.commits.length).toBe(1);
    expect(drift.commits[0]).toContain("feat(mobile): add view");
  });

  it("parses flags portably and generates a safe macOS build script without personal paths", () => {
    const opts = parseDeployArgs(
      [
        "--mac-host",
        "build-mac",
        "--mac-build-dir",
        "/tmp/pf-desktop-build",
        "--skip-tests",
        "--force-native",
        "--dry-run",
      ],
      {},
    );
    expect(opts.macHost).toBe("build-mac");
    expect(opts.macBuildDir).toBe("/tmp/pf-desktop-build");
    expect(opts.skipTests).toBe(true);
    expect(opts.forceNative).toBe(true);
    expect(opts.dryRun).toBe(true);

    const script = buildMacDeployScript({
      buildDir: "/tmp/pf-desktop-build",
      appName: "Pitchfork",
    });
    expect(script).toContain("find_node20");
    expect(script).toContain("codesign --force --deep --sign -");
    expect(script).toContain("codesign --verify --deep --strict");
    expect(script).toContain("ditto");
    expect(script).not.toMatch(/\/Users\/[A-Za-z0-9._-]+/);
    expect(script).not.toContain("mobile-build");

    expect(() => buildMacDeployScript({ buildDir: "/tmp/x", appName: "Bad;rm -rf /" })).toThrow();
  });

  it("preserves leading space in first line of git status --porcelain", () => {
    const raw = " M packages/cli/src/file.ts\nR  old.ts -> apps/desktop/src/new.tsx\n";
    const parsed = parsePorcelainPaths(raw);
    expect(parsed).toEqual(["packages/cli/src/file.ts", "apps/desktop/src/new.tsx"]);
    const cls = classifyChangedPaths(parsed);
    expect(cls.packagesChanged).toBe(true);
    expect(cls.frontendChanged).toBe(true);
  });

  it("waits past old daemon pid/startedAt until a new instance responds after restart", async () => {
    const before = { pid: 100, startedAt: "2026-12-31T10:00:00.000Z" };
    expect(isNewDaemonInstance(before, { pid: 100, startedAt: "2026-12-31T10:00:00.000Z" })).toBe(
      false,
    );
    expect(isNewDaemonInstance(before, { pid: 200, startedAt: "2026-12-31T10:00:05.000Z" })).toBe(
      true,
    );
    expect(isNewDaemonInstance(before, { pid: 100, startedAt: "2026-12-31T10:00:05.000Z" })).toBe(
      true,
    );

    const replies = [
      { ok: true, json: async () => ({ pid: 100, startedAt: "2026-12-31T10:00:00.000Z" }) },
      { ok: true, json: async () => ({ pid: 100, startedAt: "2026-12-31T10:00:00.000Z" }) },
      null, // simulated connection reset while restarting
      { ok: true, json: async () => ({ pid: 200, startedAt: "2026-12-31T10:00:05.000Z" }) },
    ];
    let calls = 0;
    const fetchMock = async () => {
      const next = replies[calls++];
      if (!next) throw new Error("ECONNRESET");
      return next;
    };

    const next = await waitForDaemonRestart("http://127.0.0.1:4790", "tok", before, {
      timeoutMs: 2000,
      pollMs: 5,
      fetchImpl: fetchMock,
    });
    expect(calls).toBe(4);
    expect(next).toEqual({ pid: 200, startedAt: "2026-12-31T10:00:05.000Z" });

    // Never treats stuck old daemon as restarted.
    const stuck = await waitForDaemonRestart("http://127.0.0.1:4790", "tok", before, {
      timeoutMs: 40,
      pollMs: 10,
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ pid: 100, startedAt: "2026-12-31T10:00:00.000Z" }),
      }),
    });
    expect(stuck).toBeNull();

    // Fail closed when baseline is missing or timestamps are malformed.
    expect(hasValidDaemonBaseline(null)).toBe(false);
    expect(hasValidDaemonBaseline({ pid: 0, startedAt: "2026-12-31T10:00:00.000Z" })).toBe(false);
    expect(hasValidDaemonBaseline({ pid: 100, startedAt: "not-a-timestamp" })).toBe(false);
    expect(isNewDaemonInstance(null, { pid: 200, startedAt: "2026-12-31T10:00:05.000Z" })).toBe(
      false,
    );
    expect(isNewDaemonInstance(before, { pid: 100, startedAt: "not-a-valid-date" })).toBe(false);
    await expect(
      waitForDaemonRestart(
        "http://127.0.0.1:4790",
        "tok",
        { pid: 100, startedAt: "bad" },
        {
          timeoutMs: 20,
          pollMs: 5,
        },
      ),
    ).rejects.toThrow("valid baseline");

    // Reject impossible calendar dates (JS Date.parse would roll Feb 30 to Mar 2).
    expect(parseStrictIsoTimestampMs("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestampMs("2026-13-01T00:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestampMs("2026-12-31T24:00:00Z")).toBeNull();
    expect(parseStrictIsoTimestampMs("2026-12-31T10:00:00+24:00")).toBeNull();
    expect(parseStrictIsoTimestampMs("2026-12-31T10:00:00.123Z")).not.toBeNull();
    expect(hasValidDaemonBaseline({ pid: 100, startedAt: "2026-02-30T00:00:00Z" })).toBe(false);

    const feb30 = await waitForDaemonRestart(
      "http://127.0.0.1:4790",
      "tok",
      { pid: 100, startedAt: "2026-02-01T00:00:00Z" },
      {
        timeoutMs: 40,
        pollMs: 10,
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ pid: 100, startedAt: "2026-02-30T00:00:00Z" }),
        }),
      },
    );
    expect(feb30).toBeNull();
  });
});
