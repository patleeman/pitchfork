import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SegmentConfig, SkillDescriptor } from "@pitchfork/core";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  CORE_SUPERVISOR_EAGER_MCP_TOOLS,
  CORE_WORKER_EAGER_MCP_TOOLS,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  buildWikiSkillDescriptors,
  computeSkillsBundleHash,
  deriveSkillSlug,
  formatAgentSkillMarkdown,
  materializeSkillDescriptors,
  resolveRuntimeConfig,
  syncWikiSkills,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-phase1-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Managed skills materializer", () => {
  it("normalizes slugs, frontmatter, deterministic hashing, atomic writes, updates, and removals", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    expect(deriveSkillSlug("/skills/wiki-maintenance.md")).toBe("wiki-maintenance");
    expect(deriveSkillSlug("/skills/design/index.md")).toBe("design");
    expect(deriveSkillSlug("/skills/design/color-check.md")).toBe("design-color-check");
    expect(deriveSkillSlug("/skills/index.md")).toBeNull();
    expect(deriveSkillSlug("/projects/pitchfork/index.md")).toBeNull();

    // Format YAML frontmatter safely when summary contains colons, quotes, and newlines.
    const formatted = formatAgentSkillMarkdown({
      slug: "release-check",
      title: "Release Check",
      summary: 'Run checks: "lint" & verify\non every PR.',
      rawBody: "---\ntitle: Release Check\nsummary: x\n---\n\n## Procedure\n1. Run `pnpm check`.\n",
    });
    expect(formatted.content).toContain("name: release-check\n");
    expect(formatted.content).toContain(
      'description: "Run checks: \\"lint\\" & verify on every PR."\n',
    );
    expect(formatted.content).toContain("# Release Check\n\n## Procedure");

    // 1. Initial sync materializes all starter wiki skills under /skills/*.md.
    const first = syncWikiSkills(wiki, dir);
    expect(first.changed).toBe(true);
    expect(first.rootDir).not.toBeNull();
    expect(first.skills.map((s) => s.slug)).toEqual([
      "pitchfork",
      "pitchfork-delegation",
      "pitchfork-extension-authoring",
      "pitchfork-main",
      "pitchfork-monologue",
      "pitchfork-tools",
      "pitchfork-visual-qa",
      "pitchfork-wiki",
    ]);
    const firstSkillFile = path.join(first.rootDir!, "pitchfork-wiki", "SKILL.md");
    expect(fs.existsSync(firstSkillFile)).toBe(true);
    expect(fs.existsSync(path.join(first.rootDir!, "pitchfork", "SKILL.md"))).toBe(true);
    const stat1 = fs.statSync(firstSkillFile);
    if (process.platform !== "win32") {
      expect(stat1.mode & 0o777).toBe(0o600);
      expect(fs.statSync(first.rootDir!).mode & 0o777).toBe(0o700);
    }

    // 2. Idempotent re-sync does not rewrite unchanged files.
    const second = syncWikiSkills(wiki, dir);
    expect(second.changed).toBe(false);
    expect(second.rootDir).toBe(first.rootDir);
    expect(second.bundleHash).toBe(first.bundleHash);
    expect(fs.statSync(firstSkillFile).ino).toBe(stat1.ino);

    // 3. Adding a new skill updates the bundle hash, writes the new skill, and prunes the old bundle dir.
    wiki.applyCommit(
      "upsert",
      "/skills/alpha-audit.md",
      [
        "---",
        "title: Alpha Audit",
        "summary: Audit repos for dead code and missing tests.",
        "---",
        "",
        "## Procedure",
        "1. Run static checks.",
        "",
      ].join("\n"),
      { reason: "Add alpha-audit skill", sourceEntries: ["system:bootstrap"] },
    );

    const third = syncWikiSkills(wiki, dir);
    expect(third.changed).toBe(true);
    expect(third.bundleHash).not.toBe(first.bundleHash);
    expect(third.skills.map((s) => s.slug)).toEqual([
      "alpha-audit",
      "pitchfork",
      "pitchfork-delegation",
      "pitchfork-extension-authoring",
      "pitchfork-main",
      "pitchfork-monologue",
      "pitchfork-tools",
      "pitchfork-visual-qa",
      "pitchfork-wiki",
    ]);
    expect(fs.existsSync(path.join(third.rootDir!, "alpha-audit", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(third.rootDir!, "pitchfork-wiki", "SKILL.md"))).toBe(true);
    // Stale bundle dir is pruned so old bundles never accumulate.
    expect(fs.existsSync(first.rootDir!)).toBe(false);

    // Bundle hash is independent of input order.
    const reversedHash = computeSkillsBundleHash([...third.skills].reverse());
    expect(reversedHash).toBe(third.bundleHash);

    // 4. Removing a skill drops it from the active bundle and cleans up the old bundle.
    wiki.applyCommit("delete", "/skills/alpha-audit.md", undefined, {
      reason: "Remove alpha-audit",
      sourceEntries: ["system:bootstrap"],
    });
    const fourth = syncWikiSkills(wiki, dir);
    expect(fourth.changed).toBe(true);
    expect(fourth.bundleHash).toBe(first.bundleHash);
    expect(fs.existsSync(path.join(fourth.rootDir!, "alpha-audit"))).toBe(false);
    expect(fs.existsSync(third.rootDir!)).toBe(false);

    // 5. Removing all skills leaves rootDir null and prunes all materialized hash directories.
    const emptyBase = path.join(dir, "runtime", "skills");
    const cleared = materializeSkillDescriptors(emptyBase, []);
    expect(cleared.rootDir).toBeNull();
    expect(cleared.bundleHash).toBe("");
    expect(cleared.changed).toBe(true);
    expect(fs.readdirSync(emptyBase)).toEqual([]);

    // 6. Invalid / traversal slugs are rejected safely.
    const evil: SkillDescriptor = {
      slug: "../escape",
      name: "../escape",
      description: "bad",
      content: "---\nname: bad\ndescription: bad\n---\n",
      sha256: "0",
    };
    expect(() => materializeSkillDescriptors(emptyBase, [evil])).toThrow(/Invalid skill slug/);
  });

  it("wires skillDirs, portable skills, worker/supervisor eagerTools, reflection isolation, and cache-safe hydrationSections", async () => {
    const dir = makeTempDir();
    const extraDirA = path.join(dir, "extra-a");
    const extraDirB = path.join(dir, "extra-b");
    fs.mkdirSync(extraDirA, { recursive: true });
    fs.mkdirSync(extraDirB, { recursive: true });

    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const seenConfigs: SegmentConfig[] = [];
    const adapter = new MockProviderAdapter("mock", async function* ({ config, input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: `ok:${config.ownerId}` };
      yield { kind: "turn_completed", status: "completed", finalText: `ok:${config.ownerId}` };
    });
    const origStart = adapter.startSegment.bind(adapter);
    adapter.startSegment = async (cfg) => {
      seenConfigs.push(cfg);
      return origStart(cfg);
    };
    const origCaps = adapter.capabilities.bind(adapter);
    adapter.capabilities = () => ({
      ...origCaps(),
      supportsToolFreeReflection: true,
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "mock", autoWakeSupervisors: false }),
    });
    const mcp = new PitchforkMcpServer(runtime);

    // Register a volatile hydrationSections hook (simulating live task queue state).
    let dynamicCounter = 1;
    runtime.onHook(
      "hydration.extend",
      () => ({
        hydrationSections: [`# Volatile Queue\n- pending=${dynamicCounter}`],
        skillDirs: [extraDirB],
      }),
      "test-volatile",
    );
    runtime.setExtraSkillDirs([extraDirA, path.join(dir, "does-not-exist")]);

    try {
      // 1. Verify worker eager tool contract invariants against Pitchfork MCP server.
      expect(CORE_WORKER_EAGER_MCP_TOOLS.length).toBeLessThanOrEqual(10);
      expect(CORE_WORKER_EAGER_MCP_TOOLS).not.toContain("ask_human");
      expect(CORE_WORKER_EAGER_MCP_TOOLS).not.toContain("thread_fork");

      // Confirm core worker eager tools are not forbidden for worker role when listed.
      const workerTok = runtime.tokens.issue({
        ownerId: "main",
        role: "worker",
        ownedWikiScopes: [],
      });
      const listed = await mcp.handleRequest(workerTok, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      const workerCoreNames = new Set(
        ((listed.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name),
      );
      for (const name of ["wiki_read", "thread_read", "thread_peers", "thread_send"]) {
        expect(CORE_WORKER_EAGER_MCP_TOOLS).toContain(name);
        expect(workerCoreNames.has(name)).toBe(true);
      }

      // 2. Main (supervisor) receives supervisor eagerTools, materialized + extra skillDirs, and dynamic hydrationSections outside static systemInstructions.
      await runtime.sendMainMessage("First main turn");
      const mainCfg1 = seenConfigs.find((c) => c.ownerId === "main")!;
      expect(mainCfg1.mcpServer.eagerTools).toEqual(CORE_SUPERVISOR_EAGER_MCP_TOOLS);
      expect(mainCfg1.skillDirs?.[0]).toContain(path.join("runtime", "skills"));
      expect(mainCfg1.skillDirs?.slice(1)).toEqual([extraDirA, extraDirB]);
      expect(mainCfg1.skills?.map((s) => s.slug)).toEqual(
        buildWikiSkillDescriptors(wiki).map((s) => s.slug),
      );
      expect(mainCfg1.systemInstructions).not.toContain("# Volatile Queue");
      expect(mainCfg1.hydrationInput?.extraSections).toEqual(["# Volatile Queue\n- pending=1"]);

      // Mutating volatile hydration state and starting a fresh main segment keeps systemInstructions byte-identical!
      dynamicCounter = 42;
      await runtime.resetSegment("main");
      await runtime.sendMainMessage("Second main turn");
      const mainCfg2 = seenConfigs.filter((c) => c.ownerId === "main")[1]!;
      expect(mainCfg2.systemInstructions).toBe(mainCfg1.systemInstructions);
      expect(mainCfg2.hydrationInput?.extraSections).toEqual(["# Volatile Queue\n- pending=42"]);

      // 3. Workers and reviewers receive CORE_WORKER_EAGER_MCP_TOOLS and materialized skillDirs.
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const worker = await runtime.forkThread(mainClaims, {
        title: "Parity Worker",
        goal: "Check worker config",
        role: "worker",
        prompt: "go",
        wikiPaths: ["/root.md"],
      });
      const reviewer = await runtime.forkThread(mainClaims, {
        title: "Parity Reviewer",
        goal: "Check reviewer config",
        role: "reviewer",
        prompt: "review",
        wikiPaths: ["/root.md"],
      });
      await waitFor(
        () =>
          seenConfigs.some((c) => c.ownerId === worker.id) &&
          seenConfigs.some((c) => c.ownerId === reviewer.id),
      );
      const workerCfg = seenConfigs.find((c) => c.ownerId === worker.id)!;
      const reviewerCfg = seenConfigs.find((c) => c.ownerId === reviewer.id)!;
      expect(workerCfg.mcpServer.eagerTools).toEqual(CORE_WORKER_EAGER_MCP_TOOLS);
      expect(reviewerCfg.mcpServer.eagerTools).toEqual(CORE_WORKER_EAGER_MCP_TOOLS);
      expect(workerCfg.skillDirs).toEqual(mainCfg1.skillDirs);
      expect(reviewerCfg.skillDirs).toEqual(mainCfg1.skillDirs);

      // 4. Restricted readOnlyReflection threads strictly omit skillDirs, skills, and eagerTools.
      const reflection = await runtime.forkThread(mainClaims, {
        title: "Reflection Worker",
        goal: "Tool-free reflection",
        role: "worker",
        origin: "reflection",
        wakeTier: "silent",
        prompt: "Reflection trigger: scheduled\nreflect",
        wikiPaths: ["/root.md"],
      });
      await waitFor(() => seenConfigs.some((c) => c.ownerId === reflection.id));
      const reflectionCfg = seenConfigs.find((c) => c.ownerId === reflection.id)!;
      expect(reflectionCfg.readOnlyReflection).toBe(true);
      expect(reflectionCfg.skillDirs).toBeUndefined();
      expect(reflectionCfg.skills).toBeUndefined();
      expect(reflectionCfg.mcpServer.eagerTools).toBeUndefined();
      expect(reflectionCfg.mcpServer.url).toBe("");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});
