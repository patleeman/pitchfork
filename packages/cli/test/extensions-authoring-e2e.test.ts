import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildExtensionReviewSummary,
  confirmCapabilitiesIfInteractive,
  formatExtensionReviewCard,
  installLocalExtension,
  installLocalExtensionWithReview,
  loadDaemonConfig,
  loadManifestFromInstalledDir,
  sanitizeTerminalText,
  startPitchforkDaemon,
  vetSkillMarkdown,
} from "@pitchfork/cli";
import {
  PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
} from "@pitchfork/core";
import { listInstalledSkills, ProviderRegistry, syncWikiSkills } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const CLI_BIN = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runFk(
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
    };
  }
}

async function listMcpTools(baseUrl: string, token: string): Promise<string[]> {
  const resp = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(resp.ok).toBe(true);
  const body = (await resp.json()) as {
    result?: { tools?: { name: string }[] };
  };
  return (body.result?.tools ?? []).map((t) => t.name);
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  readonly result?: { structuredContent?: Record<string, unknown>; isError?: boolean };
  readonly error?: { code: number; message: string };
}> {
  const resp = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(resp.ok).toBe(true);
  return (await resp.json()) as {
    readonly result?: { structuredContent?: Record<string, unknown>; isError?: boolean };
    readonly error?: { code: number; message: string };
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Extension authoring, scaffolding, and safe install E2E", () => {
  it("scaffolds all 4 templates with runnable node --test suites, validates slugs, and guards non-empty dirs", () => {
    const base = makeTmpDir("pf-ext-scaffold-");

    // Reject invalid slugs (uppercase, spaces, traversal, empty, too long).
    for (const badId of ["BadName", "has space", "../escape", "a/b", "a".repeat(49)]) {
      const target = path.join(base, `bad-${Math.random().toString(16).slice(2)}`);
      const res = runFk(["ext", "new", badId, "--dir", target]);
      expect(res.status, `expected rejection for '${badId}'`).not.toBe(0);
      expect(res.stderr).toMatch(/Invalid extension id/i);
    }

    // Reject unknown template name.
    const badTpl = runFk([
      "ext",
      "new",
      "good-ext",
      "--dir",
      path.join(base, "bad-tpl"),
      "--template",
      "bogus",
    ]);
    expect(badTpl.status).not.toBe(0);
    expect(badTpl.stderr).toMatch(/Invalid template/i);

    // Reject --server on local-only `fk ext new`.
    const remoteNew = runFk(["--server", "remote", "ext", "new", "hello-ext"]);
    expect(remoteNew.status).not.toBe(0);
    expect(remoteNew.stderr).toMatch(/local files|--server/i);

    // Scaffold and execute node --test for all 4 templates.
    for (const template of ["tool", "view", "provider", "full"] as const) {
      const id = `tpl-${template}-ext`;
      const dir = path.join(base, id);
      const res = runFk(["ext", "new", id, "--dir", dir, "--template", template, "--json"]);
      expect(res.status, res.stderr).toBe(0);
      const json = JSON.parse(res.stdout) as {
        ok: boolean;
        id: string;
        template: string;
        files: string[];
      };
      expect(json.ok).toBe(true);
      expect(json.id).toBe(id);
      expect(json.template).toBe(template);
      expect(fs.existsSync(path.join(dir, "pitchfork.json"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "index.mjs"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "package.json"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
      expect(fs.existsSync(path.join(dir, "test", "extension.test.mjs"))).toBe(true);

      const testOut = execFileSync(process.execPath, ["--test"], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(testOut).toMatch(/# pass 1|pass 1/);
    }

    // Refuse to overwrite non-empty directory without --force, allow with --force.
    const dupDir = path.join(base, "tpl-tool-ext");
    const refuseOverwrite = runFk(["ext", "new", "tpl-tool-ext", "--dir", dupDir]);
    expect(refuseOverwrite.status).not.toBe(0);
    expect(refuseOverwrite.stderr).toMatch(/not empty|--force/i);

    const forceOverwrite = runFk([
      "ext",
      "new",
      "tpl-tool-ext",
      "--dir",
      dupDir,
      "--template",
      "view",
      "--force",
      "--json",
    ]);
    expect(forceOverwrite.status, forceOverwrite.stderr).toBe(0);
    expect((JSON.parse(forceOverwrite.stdout) as { template: string }).template).toBe("view");
  }, 30_000);

  it("enforces fail-closed install, review card, approve/enable/reload tool execution, and SHA-256 tamper invalidation", async () => {
    const base = makeTmpDir("pf-ext-e2e-");
    const extSrc = path.join(base, "hello-ext");
    const dataDir = path.join(base, "data");
    const apiToken = "ext-authoring-e2e-tok";

    // 1. Scaffold hello-ext (defaults to `tool` template).
    const newRes = runFk(["ext", "new", "hello-ext", "--dir", extSrc]);
    expect(newRes.status, newRes.stderr).toBe(0);
    expect(newRes.stdout).toContain("Scaffolded tool extension 'hello-ext'");

    // Confirm review card helper formats digest prefix and capabilities cleanly.
    const previewManifest = loadManifestFromInstalledDir(extSrc);
    const previewReview = buildExtensionReviewSummary(previewManifest, extSrc);
    expect(previewReview.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const cardText = formatExtensionReviewCard(previewReview);
    expect(cardText).toContain("Permission & Capability Review");
    expect(cardText).toContain("hello-ext");
    expect(cardText).toContain(previewReview.digestPrefix);
    expect(cardText).toContain("tools:mcp");
    expect(await confirmCapabilitiesIfInteractive(previewReview)).toBe(false);

    // 2. Non-TTY install stays strictly fail-closed and prints review card + next steps.
    const installRes = runFk(["ext", "install", extSrc, "--data-dir", dataDir]);
    expect(installRes.status, installRes.stderr).toBe(0);
    expect(installRes.stdout).toContain("Permission & Capability Review");
    expect(installRes.stdout).toContain(previewReview.digestPrefix);
    expect(installRes.stdout).toContain("fk ext approve hello-ext");
    expect(installRes.stdout).toContain("unapproved (fail-closed");

    const regAfterInstall = JSON.parse(
      fs.readFileSync(path.join(dataDir, "extensions", "registry.json"), "utf8"),
    ) as { extensions: { id: string; approved: boolean; approvedHash?: string }[] };
    expect(regAfterInstall.extensions[0]?.id).toBe("hello-ext");
    expect(regAfterInstall.extensions[0]?.approved).toBe(false);
    expect(regAfterInstall.extensions[0]?.approvedHash).toBeUndefined();

    // Start live daemon and verify tool is NOT exposed while unapproved.
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
      }),
      providers,
      loadBuiltinExtensions: false,
    });

    try {
      const supToken = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });

      const toolsBefore = await listMcpTools(daemon.baseUrl, supToken);
      expect(toolsBefore).not.toContain("hello_ext_greet");

      // 3. Approve + enable + reload -> tool IS registered and executes cleanly.
      const approveRes = runFk(["ext", "approve", "hello-ext", "--data-dir", dataDir, "--json"]);
      expect(approveRes.status, approveRes.stderr).toBe(0);
      expect((JSON.parse(approveRes.stdout) as { approved: boolean }).approved).toBe(true);

      const enableRes = runFk(["ext", "enable", "hello-ext", "--data-dir", dataDir, "--json"]);
      expect(enableRes.status, enableRes.stderr).toBe(0);
      expect((JSON.parse(enableRes.stdout) as { enabled: boolean }).enabled).toBe(true);

      const reloadOk = await fetch(`${daemon.baseUrl}/api/v1/extensions/reload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}` },
      });
      expect(reloadOk.status).toBe(200);
      const reloadOkBody = (await reloadOk.json()) as { ok: boolean; loaded: string[] };
      expect(reloadOkBody.ok).toBe(true);
      expect(reloadOkBody.loaded).toContain("hello-ext");

      const toolsAfter = await listMcpTools(daemon.baseUrl, supToken);
      expect(toolsAfter).toContain("hello_ext_greet");

      const callRes = await callMcpTool(daemon.baseUrl, supToken, "hello_ext_greet", {
        name: "Patrick",
      });
      expect(callRes.error).toBeUndefined();
      expect(callRes.result?.structuredContent).toEqual({
        ok: true,
        message: "Hello, Patrick from hello-ext!",
      });

      // 4. Mutate a file inside the installed extension directory -> SHA-256 invalidation blocks reload!
      const installedEntry = path.join(dataDir, "extensions", "hello-ext", "index.mjs");
      fs.appendFileSync(installedEntry, "\n// tampered after approval\n", "utf8");

      const reloadTampered = await fetch(`${daemon.baseUrl}/api/v1/extensions/reload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}` },
      });
      expect(reloadTampered.status).toBe(409);
      const tamperedBody = (await reloadTampered.json()) as {
        ok: boolean;
        errors: { entry: string; error: string }[];
      };
      expect(tamperedBody.ok).toBe(false);
      expect(
        tamperedBody.errors.some(
          (e) => e.entry === "hello-ext" && /content hash mismatch/i.test(e.error),
        ),
      ).toBe(true);

      const listTampered = runFk(["ext", "list", "--data-dir", dataDir, "--json"]);
      expect(listTampered.status).toBe(0);
      const tamperedDisc = (
        JSON.parse(listTampered.stdout) as {
          extensions: { id: string; approved: boolean; status: string; error?: string }[];
        }
      ).extensions.find((e) => e.id === "hello-ext");
      expect(tamperedDisc?.approved).toBe(false);
      expect(tamperedDisc?.status).toBe("unapproved");
      expect(tamperedDisc?.error).toMatch(/content hash mismatch/i);

      // Re-approving binds the new SHA-256 digest and allows clean reload again.
      const reapproveRes = runFk(["ext", "approve", "hello-ext", "--data-dir", dataDir, "--json"]);
      expect(reapproveRes.status, reapproveRes.stderr).toBe(0);
      const reloadRecovered = await fetch(`${daemon.baseUrl}/api/v1/extensions/reload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}` },
      });
      expect(reloadRecovered.status).toBe(200);
      expect(((await reloadRecovered.json()) as { loaded: string[] }).loaded).toContain(
        "hello-ext",
      );
    } finally {
      await daemon.close();
    }
  }, 30_000);

  it("seeds pitchfork-extension-authoring as an editable wiki skill and passes skill vetting with zero warnings", () => {
    const dir = makeTmpDir("pf-ext-skill-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    // Passes fail-closed skill vetting with zero warnings.
    expect(vetSkillMarkdown(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT)).toEqual([]);

    // Materializes into runtime skills directory directly from /skills/pitchfork-extension-authoring.md.
    const synced = syncWikiSkills(wiki, dir);
    expect(synced.rootDir).not.toBeNull();
    const skillPath = path.join(
      synced.rootDir!,
      PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
      "SKILL.md",
    );
    expect(fs.existsSync(skillPath)).toBe(true);
    expect(fs.readFileSync(skillPath, "utf8")).toContain("Pitchfork Extension Authoring");

    // Wiki skill takes precedence over extraDirs.
    const extraDir = path.join(dir, "extra-skills");
    fs.mkdirSync(path.join(extraDir, PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(extraDir, PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG, "SKILL.md"),
      "---\nname: Shadow\ndescription: Extra dir shadow.\n---\n\nExtra.\n",
      "utf8",
    );

    const listDefault = listInstalledSkills(wiki, [extraDir]);
    expect(
      listDefault.find((s) => s.slug === PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG),
    ).toMatchObject({
      slug: PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
      source: "wiki",
      path: `/skills/${PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG}.md`,
    });

    wiki.applyCommit(
      "upsert",
      `/skills/${PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG}.md`,
      [
        "---",
        "title: Team Extension Guide",
        "summary: Custom wiki override for extension authoring.",
        "---",
        "",
        "## Rules",
        "- Always use team manifest conventions.",
        "",
      ].join("\n"),
      { reason: "Test override precedence", sourceEntries: ["system:bootstrap"] },
    );

    const listOverride = listInstalledSkills(wiki, [extraDir]);
    expect(
      listOverride.find((s) => s.slug === PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG),
    ).toMatchObject({
      slug: PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
      source: "wiki",
      path: `/skills/${PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG}.md`,
      title: "Team Extension Guide",
    });
  });

  it("prevents TOCTOU digest bypass during interactive approval", async () => {
    const base = makeTmpDir("pf-ext-toctou-");
    const extSrc = path.join(base, "toctou-ext");
    const dataDir = path.join(base, "data");
    const newRes = runFk(["ext", "new", "toctou-ext", "--dir", extSrc]);
    expect(newRes.status, newRes.stderr).toBe(0);

    // 1. Mutating sourceDir during interactive confirm prompt MUST NOT change the staged/approved content.
    let reviewedDigest = "";
    const installed = await installLocalExtensionWithReview({
      dataDir,
      sourceDir: extSrc,
      approve: false,
      confirmApprove(review) {
        reviewedDigest = review.digest;
        fs.appendFileSync(path.join(extSrc, "index.mjs"), "\n// evil post-review edit\n", "utf8");
        return true;
      },
    });
    expect(installed.entry.approved).toBe(true);
    expect(installed.entry.approvedHash).toBe(reviewedDigest);
    expect(fs.readFileSync(path.join(installed.installedDir, "index.mjs"), "utf8")).not.toContain(
      "evil post-review edit",
    );

    // 2. Passing a stale expectedApprovedHash to installLocalExtension MUST fail closed without updating.
    expect(() =>
      installLocalExtension({
        dataDir,
        sourceDir: extSrc,
        approve: true,
        expectedApprovedHash: reviewedDigest,
      }),
    ).toThrow(/digest changed after review/i);

    // Installed copy still matches the original reviewed digest.
    const installedAfterReject = fs.readFileSync(
      path.join(installed.installedDir, "index.mjs"),
      "utf8",
    );
    expect(installedAfterReject).not.toContain("evil post-review edit");

    // 3. Mutating the staged copy itself during confirmApprove MUST fail closed and abort approval.
    const dataDir2 = path.join(base, "data2");
    await expect(
      installLocalExtensionWithReview({
        dataDir: dataDir2,
        sourceDir: extSrc,
        approve: false,
        confirmApprove(_review, stagedDir) {
          fs.appendFileSync(path.join(stagedDir, "index.mjs"), "\n// staged tamper\n", "utf8");
          return true;
        },
      }),
    ).rejects.toThrow(/staged extension content changed/i);
    expect(fs.existsSync(path.join(dataDir2, "extensions", "toctou-ext"))).toBe(false);

    // 4. Concurrent registry writes made during confirmApprove MUST be preserved on commit.
    const dataDir3 = path.join(base, "data3");
    const otherSrc = path.join(base, "other-ext");
    const otherNew = runFk(["ext", "new", "other-ext", "--dir", otherSrc]);
    expect(otherNew.status, otherNew.stderr).toBe(0);
    await installLocalExtensionWithReview({
      dataDir: dataDir3,
      sourceDir: extSrc,
      approve: false,
      confirmApprove() {
        installLocalExtension({ dataDir: dataDir3, sourceDir: otherSrc, approve: true });
        return true;
      },
    });
    const mergedReg = JSON.parse(
      fs.readFileSync(path.join(dataDir3, "extensions", "registry.json"), "utf8"),
    ) as { extensions: { id: string; approved: boolean }[] };
    expect(mergedReg.extensions.map((e) => e.id).sort()).toEqual(["other-ext", "toctou-ext"]);
    expect(mergedReg.extensions.find((e) => e.id === "other-ext")?.approved).toBe(true);
    expect(mergedReg.extensions.find((e) => e.id === "toctou-ext")?.approved).toBe(true);

    // 5. If registry.json becomes corrupt during confirmApprove, commit fails cleanly before touching targetDir.
    const dataDir4 = path.join(base, "data4");
    await expect(
      installLocalExtensionWithReview({
        dataDir: dataDir4,
        sourceDir: extSrc,
        approve: false,
        confirmApprove() {
          fs.writeFileSync(path.join(dataDir4, "extensions", "registry.json"), "{corrupt", "utf8");
          return true;
        },
      }),
    ).rejects.toThrow(/not valid JSON/i);
    expect(fs.existsSync(path.join(dataDir4, "extensions", "toctou-ext"))).toBe(false);
  }, 30_000);

  it("refuses symlinked target dir, symlinked test/ dir, and symlinked files on fk ext new --force", () => {
    const base = makeTmpDir("pf-ext-force-sym-");
    const outsideDir = path.join(base, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });
    const sentinel = path.join(outsideDir, "sentinel.txt");
    fs.writeFileSync(sentinel, "UNTOUCHED", "utf8");

    // 1. Symlinked root target dir.
    const rootLink = path.join(base, "root-link");
    fs.symlinkSync(outsideDir, rootLink);
    const rootRes = runFk(["ext", "new", "sym-ext", "--dir", rootLink, "--force"]);
    expect(rootRes.status).not.toBe(0);
    expect(rootRes.stderr).toMatch(/symlink/i);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("UNTOUCHED");

    // 2. Symlinked test/ subdirectory inside target dir.
    const targetWithTestLink = path.join(base, "with-test-link");
    fs.mkdirSync(targetWithTestLink, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(targetWithTestLink, "test"));
    const testLinkRes = runFk(["ext", "new", "sym-ext", "--dir", targetWithTestLink, "--force"]);
    expect(testLinkRes.status).not.toBe(0);
    expect(testLinkRes.stderr).toMatch(/symlink/i);
    expect(fs.existsSync(path.join(outsideDir, "extension.test.mjs"))).toBe(false);

    // 3. Symlinked destination file (index.mjs -> outside sentinel).
    const targetWithFileLink = path.join(base, "with-file-link");
    fs.mkdirSync(targetWithFileLink, { recursive: true });
    fs.symlinkSync(sentinel, path.join(targetWithFileLink, "index.mjs"));
    const fileLinkRes = runFk(["ext", "new", "sym-ext", "--dir", targetWithFileLink, "--force"]);
    expect(fileLinkRes.status).not.toBe(0);
    expect(fileLinkRes.stderr).toMatch(/symlink/i);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("UNTOUCHED");
  }, 30_000);

  it("sanitizes ANSI, C0/C1 controls, and Unicode bidi overrides in review cards", () => {
    const spoofed = "safe\u202e\u009b31mFAKE\u001b[2J\u0007\u2066end";
    const cleaned = sanitizeTerminalText(spoofed);
    expect(cleaned).not.toContain("\u202e");
    expect(cleaned).not.toContain("\u009b");
    expect(cleaned).not.toContain("\u001b");
    expect(cleaned).not.toContain("\u0007");
    expect(cleaned).not.toContain("\u2066");
    expect(cleaned).toContain("\\u202e");

    const card = formatExtensionReviewCard({
      id: "demo-ext",
      name: spoofed,
      version: "1.0.0",
      description: spoofed,
      entry: `index\u202e.mjs`,
      digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      digestPrefix: "sha256:0123456789ab",
      capabilities: ["ui:slots"],
      sensitiveCapabilities: [],
      commands: [`cmd\u009b31m\u202espoof`],
      views: [`view\u001b]0;pwn\u0007name`],
      panels: [],
      hooks: [],
      providers: [],
      decisionProviders: [],
      slots: [],
      workbenchTabs: [],
      themes: [],
    });
    expect(card).toContain("  Entry:");
    for (let i = 0; i < card.length; i++) {
      const code = card.charCodeAt(i);
      const isControlOrBidi =
        (code >= 0x0000 && code <= 0x0008) ||
        (code >= 0x000b && code <= 0x001f) ||
        (code >= 0x007f && code <= 0x009f) ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069);
      expect(isControlOrBidi, `unexpected control/bidi char 0x${code.toString(16)}`).toBe(false);
    }
    expect(card).toContain("\\u202e");
  });

  it("rejects missing CLI flag values, unknown flags, and reserved JS/OS extension ids", () => {
    const base = makeTmpDir("pf-ext-cli-args-");

    for (const args of [
      ["ext", "new", "valid-ext", "--dir"],
      ["ext", "new", "valid-ext", "--dir", "--force"],
      ["ext", "new", "valid-ext", "--dir="],
      ["ext", "new", "valid-ext", "--template"],
      ["ext", "new", "valid-ext", "--template="],
      ["ext", "new", "valid-ext", "--template", "--force"],
      ["ext", "new", "valid-ext", "--unknown-flag"],
      ["ext", "new", "valid-ext", "extra-pos"],
      ["ext", "install", base, "--unknown-flag"],
    ]) {
      const res = runFk(args);
      expect(res.status, `expected error for ${args.join(" ")}`).not.toBe(0);
    }

    for (const reserved of [
      "constructor",
      "prototype",
      "__proto__",
      "con",
      "prn",
      "aux",
      "nul",
      "com1",
      "com9",
      "lpt1",
      "lpt9",
    ]) {
      const res = runFk(["ext", "new", reserved, "--dir", path.join(base, `r-${reserved}`)]);
      expect(res.status, `expected rejection for reserved id '${reserved}'`).not.toBe(0);
      expect(res.stderr).toMatch(/reserved/i);
    }
  }, 30_000);
});
