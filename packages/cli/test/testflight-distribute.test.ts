import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAscClient,
  distributeBuild,
  fetchPaginated,
  findOrCreateBetaGroup,
  isMainModule,
  parseArgs,
  parseEnvText,
  redactSensitive,
  resolveAppId,
  resolveConfig,
  signAscJwt,
  waitForBuild,
} from "../../../apps/mobile/scripts/testflight-distribute.mjs";

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-tf-dist-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTestKeyPem() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("testflight-distribute.mjs", () => {
  it("parses dotenv files with quotes, escaped quotes, export prefixes, and inline comments", () => {
    const parsed = parseEnvText(`
      # comment
      ASC_KEY_ID="KEY123" # trailing comment
      export ASC_ISSUER_ID='issuer-#456'
      ASC_KEY_PATH=~/keys/AuthKey_TEST.p8 # unquoted note
      ASC_EXTERNAL_GROUP="Public # Beta"
      ESCAPED="say \\"hi\\" # keep"
      EMPTY=
    `);
    expect(parsed).toEqual({
      ASC_KEY_ID: "KEY123",
      ASC_ISSUER_ID: "issuer-#456",
      ASC_KEY_PATH: "~/keys/AuthKey_TEST.p8",
      ASC_EXTERNAL_GROUP: "Public # Beta",
      ESCAPED: 'say "hi" # keep',
      EMPTY: "",
    });
  });

  it("parses CLI flags and rejects unknown options, missing values, and flag-like values", () => {
    const parsed = parseArgs([
      "--build",
      "20270102.1225",
      "--version",
      "0.1.0",
      "--group",
      "Public Beta",
      "--ensure-group",
      "--submit-review",
      "--timeout-minutes",
      "30",
      "--poll-interval-seconds",
      "10",
      "--dry-run",
    ]);
    expect(parsed.build).toBe("20270102.1225");
    expect(parsed.version).toBe("0.1.0");
    expect(parsed.group).toBe("Public Beta");
    expect(parsed.ensureGroup).toBe(true);
    expect(parsed.submitReview).toBe(true);
    expect(parsed.timeoutMinutes).toBe(30);
    expect(parsed.pollIntervalSeconds).toBe(10);
    expect(parsed.dryRun).toBe(true);

    expect(() => parseArgs(["--unknown"])).toThrow(/Unknown argument/);
    expect(() => parseArgs(["--group"])).toThrow(/non-flag value/);
    expect(() => parseArgs(["--group", "--dry-run"])).toThrow(/non-flag value/);
    expect(() => parseArgs(["--group", "-h"])).toThrow(/non-flag value/);
    expect(() => parseArgs(["--build", "-1"])).toThrow(/non-flag value/);
  });

  it("resolves config with CLI > env > TESTFLIGHT_ENV precedence and enforces bounded timeout", () => {
    const dir = makeTempDir();
    const envFile = path.join(dir, "testflight.env");
    const keyFile = path.join(dir, "AuthKey.p8");
    fs.writeFileSync(
      envFile,
      [
        "ASC_KEY_ID=FILE_KEY",
        "ASC_ISSUER_ID=FILE_ISSUER",
        `ASC_KEY_PATH=${keyFile}`,
        "BUNDLE_ID=com.example.fromfile # inline comment",
      ].join("\n"),
    );
    fs.writeFileSync(keyFile, "dummy-key");

    const cfg = resolveConfig(
      parseArgs(["--build", "20270102.1225", "--group", "Beta Club", "--env-file", envFile]),
      { ASC_KEY_ID: "ENV_KEY" },
    );
    expect(cfg.keyId).toBe("ENV_KEY");
    expect(cfg.issuerId).toBe("FILE_ISSUER");
    expect(cfg.bundleId).toBe("com.example.fromfile");
    expect(cfg.group).toBe("Beta Club");
    expect(cfg.keyPath).toBe(keyFile);

    expect(() => resolveConfig(parseArgs(["--build", "not-a-build"]), {})).toThrow(/--build/);
    expect(() =>
      resolveConfig(parseArgs(["--build", "123", "--version", "1.2", "--bundle-id", "x.y"]), {}),
    ).toThrow(/--version/);
    expect(() => resolveConfig(parseArgs(["--build", "123"]), {})).toThrow(/ASC_APP_ID|BUNDLE_ID/);
    expect(() =>
      resolveConfig(parseArgs(["--build", "123", "--bundle-id", "com.example.app"]), {}),
    ).toThrow(/ASC_KEY_ID/);
    expect(() =>
      resolveConfig(
        parseArgs([
          "--build",
          "123",
          "--bundle-id",
          "com.example.app",
          "--key-id",
          "K",
          "--issuer-id",
          "I",
          "--key-path",
          keyFile,
          "--timeout-minutes",
          "0",
        ]),
        {},
      ),
    ).toThrow(/between 1 and 120/);
    expect(() =>
      resolveConfig(
        parseArgs([
          "--build",
          "123",
          "--bundle-id",
          "com.example.app",
          "--key-id",
          "K",
          "--issuer-id",
          "I",
          "--key-path",
          keyFile,
          "--timeout-minutes",
          "121",
        ]),
        {},
      ),
    ).toThrow(/between 1 and 120/);
    expect(() =>
      resolveConfig(
        parseArgs([
          "--build",
          "123",
          "--bundle-id",
          "com.example.app",
          "--key-id",
          "K",
          "--issuer-id",
          "I",
          "--key-path",
          path.join(dir, "missing.p8"),
        ]),
        {},
      ),
    ).toThrow(/does not exist/);
  });

  it("supports --dry-run without requiring the .p8 file on disk", async () => {
    const logs: string[] = [];
    const cfg = resolveConfig(
      parseArgs([
        "--build",
        "20270102.1225",
        "--bundle-id",
        "com.example.app",
        "--key-id",
        "KEYID",
        "--issuer-id",
        "ISSUER",
        "--key-path",
        "/nonexistent/AuthKey.p8",
        "--dry-run",
      ]),
      {},
    );
    const result = await distributeBuild(cfg, { log: (m: string) => logs.push(m) });
    expect(result.dryRun).toBe(true);
    expect(result.group).toBe("Public Beta");
    expect(logs[0]).not.toContain("KEYID");
    expect(logs[0]).not.toContain("ISSUER");
    expect(logs[0]).not.toContain("com.example.app");
  });

  it("signs a valid ES256 JWT with IEEE-P1363 signature length", () => {
    const pem = makeTestKeyPem();
    const jwt = signAscJwt({
      keyId: "TESTKEY1",
      issuerId: "issuer-uuid",
      privateKey: pem,
      nowSeconds: 1_700_000_000,
    });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "ES256", kid: "TESTKEY1", typ: "JWT" });
    expect(payload).toEqual({
      iss: "issuer-uuid",
      iat: 1_700_000_000,
      exp: 1_700_000_900,
      aud: "appstoreconnect-v1",
    });
    expect(Buffer.from(parts[2], "base64url")).toHaveLength(64);
  });

  it("redacts echoed Authorization Bearer JWTs and raw JWTs in client errors", async () => {
    const pem = makeTestKeyPem();
    let echoedAuth = "";
    const client = createAscClient(
      { keyId: "SECRETKEY9", issuerId: "issuer-secret-123", privateKey: pem },
      {
        fetch: async (_url: string, init: RequestInit) => {
          echoedAuth = String((init.headers as Record<string, string>).authorization ?? "");
          return new Response(`Rejected header: ${echoedAuth} and raw=${echoedAuth.slice(7)}`, {
            status: 401,
          });
        },
        maxRetries: 0,
      },
    );
    await expect(client("GET", "/v1/apps")).rejects.toThrow(/Bearer <redacted>/);
    try {
      await client("GET", "/v1/apps");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rawJwt = echoedAuth.slice(7);
      expect(rawJwt.startsWith("eyJ")).toBe(true);
      expect(msg).not.toContain(rawJwt);
      expect(msg).not.toContain("eyJ");
      expect(msg).not.toContain("SECRETKEY9");
      expect(msg).not.toContain("issuer-secret-123");
    }
    expect(
      redactSensitive("error with Bearer eyJhbGciOi.payload.sig and SECRET_KEY", ["SECRET_KEY"]),
    ).toBe("error with Bearer <redacted> and <redacted>");
  });

  it("passes AbortSignal, retries transient 429/5xx with backoff, and respects deadlines", async () => {
    const pem = makeTestKeyPem();
    const signals: Array<AbortSignal | undefined> = [];
    const sleeps: number[] = [];
    let attempts = 0;

    const client = createAscClient(
      { keyId: "K1234", issuerId: "I1234", privateKey: pem },
      {
        baseBackoffMs: 100,
        maxRetries: 3,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        fetch: async (_url: string, init: RequestInit) => {
          signals.push(init.signal ?? undefined);
          attempts += 1;
          if (attempts === 1) return new Response("rate limited", { status: 429 });
          if (attempts === 2) return new Response("server error", { status: 503 });
          return new Response(JSON.stringify({ data: [{ id: "ok" }] }), { status: 200 });
        },
      },
    );

    const res = await client("GET", "/v1/apps");
    expect(res).toEqual({ data: [{ id: "ok" }] });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);

    // Stops immediately when already past deadlineMs
    await expect(
      client("GET", "/v1/apps", undefined, { deadlineMs: Date.now() - 1 }),
    ).rejects.toThrow(/Deadline exceeded/);
  });

  it("follows bounded ASC pagination and rejects cross-origin links.next", async () => {
    const pages: Record<string, unknown> = {
      "/v1/items?limit=1": {
        data: [{ id: "1" }],
        included: [{ id: "inc-1" }],
        links: { next: "https://api.appstoreconnect.apple.com/v1/items?cursor=2" },
      },
      "/v1/items?cursor=2": {
        data: [{ id: "2" }],
        included: [{ id: "inc-2" }],
        links: {},
      },
    };
    const merged = await fetchPaginated(
      async (_m: string, p: string) => pages[p],
      "/v1/items?limit=1",
    );
    expect(merged.data).toEqual([{ id: "1" }, { id: "2" }]);
    expect(merged.included).toEqual([{ id: "inc-1" }, { id: "inc-2" }]);

    await expect(
      fetchPaginated(
        async () => ({
          data: [],
          links: { next: "https://evil.example/v1/items?cursor=2" },
        }),
        "/v1/items",
      ),
    ).rejects.toThrow(/outside https:\/\/api\.appstoreconnect\.apple\.com/);

    await expect(
      fetchPaginated(
        async () => ({
          data: [{ id: "loop" }],
          links: { next: "https://api.appstoreconnect.apple.com/v1/items?cursor=loop" },
        }),
        "/v1/items",
        { maxPages: 2 },
      ),
    ).rejects.toThrow(/exceeded 2 pages/);
  });

  it("rejects internal groups, duplicate external groups, and ambiguous apps/builds", async () => {
    await expect(
      findOrCreateBetaGroup(
        async () => ({
          data: [
            { id: "g-ext", attributes: { name: "Public Beta", isInternalGroup: false } },
            { id: "g-int", attributes: { name: "Public Beta", isInternalGroup: true } },
          ],
        }),
        "999",
        "Public Beta",
        true,
      ),
    ).rejects.toThrow(/internal group/);

    await expect(
      findOrCreateBetaGroup(
        async () => ({
          data: [{ id: "g-int", attributes: { name: "Public Beta", isInternalGroup: true } }],
        }),
        "999",
        "Public Beta",
        true,
      ),
    ).rejects.toThrow(/internal group/);

    await expect(
      findOrCreateBetaGroup(
        async () => ({
          data: [
            { id: "g1", attributes: { name: "Public Beta", isInternalGroup: false } },
            { id: "g2", attributes: { name: "Public Beta", isInternalGroup: false } },
          ],
        }),
        "999",
        "Public Beta",
        false,
      ),
    ).rejects.toThrow(/Multiple external beta groups/);

    await expect(
      resolveAppId(async () => ({ data: [{ id: "111" }, { id: "222" }] }), {
        appId: "",
        bundleId: "com.example.dup",
      }),
    ).rejects.toThrow(/Multiple App Store Connect apps/);

    await expect(
      waitForBuild(
        async () => ({
          data: [
            { id: "b1", attributes: { processingState: "VALID", expired: false } },
            { id: "b2", attributes: { processingState: "VALID", expired: false } },
          ],
        }),
        {
          appId: "999",
          build: "20270102.1225",
          version: "",
          timeoutMinutes: 1,
          pollIntervalSeconds: 1,
        },
        { sleep: async () => {}, log: () => {} },
      ),
    ).rejects.toThrow(/Multiple unexpired builds/);
  });

  it("stops waitForBuild once deadline expires without accepting late VALID responses", async () => {
    let nowMs = 1_000_000;
    let calls = 0;
    await expect(
      waitForBuild(
        async () => {
          calls += 1;
          // Simulate slow response crossing the deadline
          nowMs += 70_000;
          return {
            data: [{ id: "late", attributes: { processingState: "VALID", expired: false } }],
          };
        },
        {
          appId: "999",
          build: "20270102.1225",
          version: "",
          timeoutMinutes: 1,
          pollIntervalSeconds: 30,
        },
        { now: () => nowMs, sleep: async () => {}, log: () => {} },
      ),
    ).rejects.toThrow(/did not become VALID within 1m/);
    expect(calls).toBe(1);
  });

  it("creates an external group when ensureGroup=true and attaches + submits build", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    let buildPollCount = 0;
    const fakeRequest = async (method: string, urlPath: string, body?: unknown) => {
      calls.push({ method, path: urlPath, body });
      if (method === "GET" && urlPath.startsWith("/v1/apps?")) {
        return { data: [{ id: "123456" }] };
      }
      if (method === "GET" && urlPath.startsWith("/v1/betaGroups?")) {
        return { data: [{ id: "g-int", attributes: { name: "Internal", isInternalGroup: true } }] };
      }
      if (method === "POST" && urlPath === "/v1/betaGroups") {
        return {
          data: {
            id: "g-ext",
            attributes: {
              name: "Public Beta",
              isInternalGroup: false,
              publicLinkEnabled: true,
              publicLink: "https://testflight.apple.com/join/EXAMPLE",
            },
          },
        };
      }
      if (method === "GET" && urlPath.startsWith("/v1/builds?")) {
        buildPollCount += 1;
        if (buildPollCount === 1) {
          return {
            data: [{ id: "b-1", attributes: { processingState: "PROCESSING", expired: false } }],
          };
        }
        return {
          data: [
            {
              id: "b-1",
              attributes: { processingState: "VALID", expired: false },
              relationships: { betaAppReviewSubmission: { data: null }, betaGroups: { data: [] } },
            },
          ],
          included: [],
        };
      }
      return null;
    };

    const logs: string[] = [];
    const result = await distributeBuild(
      {
        version: "0.1.0",
        build: "20270102.1225",
        group: "Public Beta",
        appId: "",
        bundleId: "com.example.app",
        keyId: "K",
        issuerId: "I",
        keyPath: "unused",
        ensureGroup: true,
        submitReview: true,
        timeoutMinutes: 5,
        pollIntervalSeconds: 0.01,
        dryRun: false,
      },
      { request: fakeRequest, sleep: async () => {}, log: (m: string) => logs.push(m) },
    );

    expect(result.groupCreated).toBe(true);
    expect(result.attached).toBe(true);
    expect(result.submittedReview).toBe(true);
    expect(result.publicLink).toBe("https://testflight.apple.com/join/EXAMPLE");
    expect(
      calls.some(
        (c) => c.method === "POST" && c.path === "/v1/betaGroups/g-ext/relationships/builds",
      ),
    ).toBe(true);
    expect(
      calls.some((c) => c.method === "POST" && c.path === "/v1/betaAppReviewSubmissions"),
    ).toBe(true);
  });

  it("handles missing external group without ensureGroup and INVALID builds", async () => {
    await expect(
      findOrCreateBetaGroup(
        async () => ({
          data: [{ id: "g1", attributes: { name: "Internal", isInternalGroup: true } }],
        }),
        "999",
        "Public Beta",
        false,
      ),
    ).rejects.toThrow(/External beta group 'Public Beta' not found/);

    await expect(
      waitForBuild(
        async () => ({
          data: [{ id: "b-bad", attributes: { processingState: "INVALID", expired: false } }],
        }),
        {
          appId: "999",
          build: "20270102.1225",
          version: "",
          timeoutMinutes: 1,
          pollIntervalSeconds: 1,
        },
        { sleep: async () => {}, log: () => {} },
      ),
    ).rejects.toThrow(/INVALID/);
  });

  it("resolves symlinked CLI entry paths via realpathSync", () => {
    const dir = makeTempDir();
    const scriptPath = path.resolve("apps/mobile/scripts/testflight-distribute.mjs");
    const linkPath = path.join(dir, "tf-dist-link.mjs");
    fs.symlinkSync(scriptPath, linkPath);
    const scriptUrl = new URL(`file://${scriptPath}`).href;
    expect(isMainModule(scriptUrl, linkPath)).toBe(true);
    expect(isMainModule(scriptUrl, path.join(dir, "other.mjs"))).toBe(false);
  });
});

describe("testflight.sh hardening", () => {
  const scriptPath = path.resolve("apps/mobile/scripts/testflight.sh");

  it("rejects missing or flag-like operands for --external-group and --timeout-minutes", () => {
    for (const argv of [
      ["--external-group", "--dry-run"],
      ["--external-group"],
      ["--timeout-minutes", "--dry-run"],
      ["--timeout-minutes", "0"],
      ["--timeout-minutes", "121"],
      ["--timeout-minutes", "18446744073709551617"],
      ["--timeout-minutes", "001"],
      ["--timeout-minutes", "abc"],
    ]) {
      const res = spawnSync("bash", [scriptPath, ...argv], { encoding: "utf8" });
      expect(res.status, `argv=${argv.join(" ")}`).toBe(2);
    }
  });

  it("exits 0 under set -euo pipefail when the last TESTFLIGHT_ENV key is already set in env", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    const envFile = path.join(dir, "testflight.env");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "xcodegen"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(binDir, "xcodebuild"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    });
    fs.writeFileSync(envFile, "TEAM_ID=FROM_FILE\nBUNDLE_ID=com.example.fromfile");

    const res = spawnSync("bash", [scriptPath, "--dry-run"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TESTFLIGHT_ENV: envFile,
        TEAM_ID: "FROM_ENV",
        BUNDLE_ID: "com.example.fromenv",
      },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("bundle: com.example.fromenv");
  });

  it("parses TESTFLIGHT_ENV safely without executing shell commands", () => {
    const dir = makeTempDir();
    const binDir = path.join(dir, "bin");
    const marker = path.join(dir, "pwned");
    const envFile = path.join(dir, "testflight.env");
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, "xcodegen"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(binDir, "xcodebuild"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    });
    fs.writeFileSync(
      envFile,
      [
        `$(touch ${marker})`,
        `TEAM_ID="TEAM001" # inline comment`,
        `BUNDLE_ID=com.example.safe # strip comment`,
        `EVIL_CMD="$(touch ${marker})"`,
        `ASC_EXTERNAL_GROUP='Beta # Club'`,
      ].join("\n"),
    );

    const res = spawnSync("bash", [scriptPath, "--dry-run"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TESTFLIGHT_ENV: envFile,
      },
    });
    expect(res.status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(res.stdout).toContain("bundle: com.example.safe");
  });
});
