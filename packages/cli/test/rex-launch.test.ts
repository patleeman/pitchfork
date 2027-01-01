import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  buildRexArgs,
  FK_REX_BUILD_HINT,
  launchRexClient,
  missingRexHint,
  resolveRexBinary,
} from "../src/rex.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-rex-launch-"));
  tempDirs.push(dir);
  return dir;
}

function writeFakeBin(filePath: string, script: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, script, { encoding: "utf8", mode: 0o755 });
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("fk-rex discovery and launching", () => {
  test("resolves PITCHFORK_REX_BIN before repo targets and PATH", () => {
    const root = makeTempDir();
    const explicit = writeFakeBin(path.join(root, "custom", "fk-rex"), "#!/bin/sh\nexit 0\n");
    writeFakeBin(path.join(root, "apps/rex/target/release/fk-rex"), "#!/bin/sh\nexit 0\n");
    writeFakeBin(path.join(root, "apps/rex/target/debug/fk-rex"), "#!/bin/sh\nexit 0\n");
    const pathDir = path.join(root, "bin");
    writeFakeBin(path.join(pathDir, "fk-rex"), "#!/bin/sh\nexit 0\n");

    const found = resolveRexBinary({
      env: { PITCHFORK_REX_BIN: explicit, PATH: pathDir },
      repoRoot: root,
    });
    expect(found).toEqual({ path: explicit, source: "env" });
  });

  test("falls back from repo release to repo debug to PATH", () => {
    const root = makeTempDir();
    const pathDir = path.join(root, "bin");
    const onPath = writeFakeBin(path.join(pathDir, "fk-rex"), "#!/bin/sh\nexit 0\n");

    expect(resolveRexBinary({ env: { PATH: pathDir }, repoRoot: root })).toEqual({
      path: onPath,
      source: "path",
    });

    const debug = writeFakeBin(
      path.join(root, "apps/rex/target/debug/fk-rex"),
      "#!/bin/sh\nexit 0\n",
    );
    expect(resolveRexBinary({ env: { PATH: pathDir }, repoRoot: root })).toEqual({
      path: debug,
      source: "repo-debug",
    });

    const release = writeFakeBin(
      path.join(root, "apps/rex/target/release/fk-rex"),
      "#!/bin/sh\nexit 0\n",
    );
    expect(resolveRexBinary({ env: { PATH: pathDir }, repoRoot: root })).toEqual({
      path: release,
      source: "repo-release",
    });
  });

  test("returns null and prints actionable build hint when binary is missing", async () => {
    const empty = makeTempDir();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(resolveRexBinary({ env: { PATH: empty }, repoRoot: empty })).toBeNull();
    const code = await launchRexClient({ demo: true }, { env: { PATH: empty }, repoRoot: empty });
    expect(code).toBe(1);
    expect(missingRexHint({ PATH: empty })).toContain(FK_REX_BUILD_HINT);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(FK_REX_BUILD_HINT));
  });

  test("fails cleanly if explicit PITCHFORK_REX_BIN does not exist", async () => {
    const empty = makeTempDir();
    const missing = path.join(empty, "does-not-exist");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    expect(
      resolveRexBinary({ env: { PITCHFORK_REX_BIN: missing, PATH: empty }, repoRoot: empty }),
    ).toBeNull();
    const code = await launchRexClient(
      {},
      { env: { PITCHFORK_REX_BIN: missing, PATH: empty }, repoRoot: empty },
    );
    expect(code).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("PITCHFORK_REX_BIN"));
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(FK_REX_BUILD_HINT));
  });

  test("forwards flags without leaking token in argv and propagates child exit code", async () => {
    const root = makeTempDir();
    const outFile = path.join(root, "argv.txt");
    const envFile = path.join(root, "token.txt");
    const bin = writeFakeBin(
      path.join(root, "fake-rex"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${outFile}"\nprintf '%s' "$PITCHFORK_API_TOKEN" > "${envFile}"\nexit 7\n`,
    );

    const args = buildRexArgs({
      demo: true,
      url: "http://127.0.0.1:4790",
      token: "tok_abc",
      dataDir: "/tmp/demo-data",
      theme: "light",
      passthroughArgs: ["doctor"],
    });
    expect(args).toEqual([
      "--demo",
      "--url",
      "http://127.0.0.1:4790",
      "--data-dir",
      "/tmp/demo-data",
      "--theme",
      "light",
      "doctor",
    ]);
    expect(args).not.toContain("--token");
    expect(args).not.toContain("tok_abc");

    const code = await launchRexClient(
      {
        demo: true,
        url: "http://127.0.0.1:4790",
        token: "tok_abc",
        dataDir: "/tmp/demo-data",
        theme: "light",
        passthroughArgs: ["doctor"],
      },
      { env: { PITCHFORK_REX_BIN: bin } },
    );
    expect(code).toBe(7);
    const writtenArgs = fs.readFileSync(outFile, "utf8").trim().split("\n");
    expect(writtenArgs).toEqual(args);
    expect(writtenArgs).not.toContain("--token");
    expect(writtenArgs).not.toContain("tok_abc");
    expect(fs.readFileSync(envFile, "utf8")).toBe("tok_abc");
  });
});
