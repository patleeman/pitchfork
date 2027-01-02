import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_SKILLS,
  newSegmentId,
  PITCHFORK_SKILL_SLUG,
  PITCHFORK_TOOLS_SKILL_BODY,
  type SegmentConfig,
} from "@pitchfork/core";
import {
  CodexProviderAdapter,
  OpencodeProviderAdapter,
  PiProviderAdapter,
  prepareAgyMcpPluginDir,
} from "@pitchfork/providers";
import {
  buildSystemInstructions,
  buildWikiSkillDescriptors,
  listInstalledSkills,
  ProviderRegistry,
  parseSkillSlashInvocation,
  syncWikiSkills,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { BOOTSTRAP_WIKI_FILES, GitWikiStore, lintWikiNode } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import { startPitchforkDaemon } from "../src/server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-starter-skill-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSegmentConfig(overrides: Partial<SegmentConfig> = {}): SegmentConfig {
  return {
    ownerId: "main",
    segmentId: newSegmentId(),
    role: "supervisor",
    systemInstructions: "# Test\n",
    mcpServer: {
      name: "pitchfork",
      url: "http://127.0.0.1:4790/mcp",
      bearerToken: "test-token",
    },
    options: { permissionMode: "full" },
    ...overrides,
  };
}

function extractDocumentedTools(body: string): string[] {
  const tools = new Set<string>();
  for (const line of body.split("\n")) {
    if (!line.startsWith("- ")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const rest = line.slice(colonIdx + 1);
    for (const match of rest.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
      tools.add(match[1]!);
    }
  }
  return [...tools].sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Transparent editable starter wiki skills", () => {
  it("seeds every starter skill under /skills/*.md passing lintWikiNode cleanly", () => {
    const existing = new Set(BOOTSTRAP_WIKI_FILES.map((f) => f.path));
    for (const builtin of BUILTIN_SKILLS) {
      const seed = BOOTSTRAP_WIKI_FILES.find((f) => f.path === `/skills/${builtin.slug}.md`);
      expect(seed, builtin.slug).toBeDefined();
      const lint = lintWikiNode(seed!.path, seed!.content, { existingPaths: existing });
      expect(lint.errors, `${seed!.path}: ${JSON.stringify(lint.errors)}`).toEqual([]);
      expect(lint.warnings, `${seed!.path}: ${JSON.stringify(lint.warnings)}`).toEqual([]);
    }
  });

  it("documents only real MCP tools registered on a live Pitchfork daemon", async () => {
    const dir = makeTempDir("pf-skill-mcp-");
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "skill-verify-tok",
        defaultProvider: "mock",
      }),
      providers,
    });

    try {
      const supToken = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const resp = await fetch(`${daemon.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${supToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(resp.ok).toBe(true);
      const body = (await resp.json()) as { result?: { tools?: { name: string }[] } };
      const registered = new Set((body.result?.tools ?? []).map((t) => t.name));

      const documented = extractDocumentedTools(PITCHFORK_TOOLS_SKILL_BODY);
      expect(documented.length).toBeGreaterThanOrEqual(40);
      expect(documented.filter((name) => !registered.has(name))).toEqual([]);

      for (const required of [
        "thread_fork",
        "thread_read",
        "thread_land",
        "wiki_propose",
        "wiki_cull_apply",
        "topics_upsert",
        "ask_human",
        "schedule_message",
        "automation_create",
        "pages_create",
        "designs_write_screen",
        "visual_store",
        "audio_store",
        "monologue_status",
        "skills_import",
      ]) {
        expect(documented).toContain(required);
      }

      const httpSkillsRes = await fetch(`${daemon.baseUrl}/api/v1/skills`, {
        headers: { Authorization: "Bearer skill-verify-tok" },
      });
      expect(httpSkillsRes.ok).toBe(true);
      const httpSkillsBody = (await httpSkillsRes.json()) as {
        skills: { slug: string; source: string; path: string }[];
      };
      expect(httpSkillsBody.skills.every((s) => s.source === "wiki")).toBe(true);
      expect(httpSkillsBody.skills.find((s) => s.slug === "pitchfork")).toMatchObject({
        slug: "pitchfork",
        source: "wiki",
        path: "/skills/pitchfork.md",
      });

      const extraDir = path.join(dir, "view-extra-skills");
      fs.mkdirSync(path.join(extraDir, "custom-check"), { recursive: true });
      fs.writeFileSync(
        path.join(extraDir, "custom-check", "SKILL.md"),
        "---\nname: Custom Check\ndescription: External test skill.\n---\n\nRun custom check.\n",
        "utf8",
      );
      daemon.runtime.setExtraSkillDirs([extraDir]);

      const viewRes = await fetch(`${daemon.baseUrl}/api/v1/ext/skills/views/main`, {
        headers: { Authorization: "Bearer skill-verify-tok" },
      });
      expect(viewRes.ok).toBe(true);
      const viewPayload = (await viewRes.json()) as {
        summary?: string;
        items?: { id: string; badge?: string }[];
      };
      expect(viewPayload.summary).toBe(
        `${BUILTIN_SKILLS.length + 1} skill(s) (${BUILTIN_SKILLS.length} wiki, 1 external)`,
      );
      expect(viewPayload.items?.find((i) => i.id === "/skills/pitchfork.md")).toBeDefined();
      expect(viewPayload.items?.find((i) => i.id === "/skills/pitchfork-wiki.md")).toBeDefined();
      expect(
        viewPayload.items?.find((i) => i.id === path.join(extraDir, "custom-check", "SKILL.md")),
      ).toMatchObject({ badge: "dir" });
    } finally {
      await daemon.close();
    }
  });

  it("uses the wiki as single source of truth: edits win, deletions stick with no ghost fallback", () => {
    const dir = makeTempDir("pf-skill-delete-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    // Extra directory cannot shadow an existing wiki skill.
    const extraDir = path.join(dir, "extra-skills");
    fs.mkdirSync(path.join(extraDir, "pitchfork"), { recursive: true });
    fs.writeFileSync(
      path.join(extraDir, "pitchfork", "SKILL.md"),
      "---\nname: Extra Pitchfork\ndescription: Extra override.\n---\n\nExtra body.\n",
      "utf8",
    );

    const initialList = listInstalledSkills(wiki, [extraDir]);
    expect(initialList.find((s) => s.slug === PITCHFORK_SKILL_SLUG)).toMatchObject({
      slug: PITCHFORK_SKILL_SLUG,
      source: "wiki",
      path: "/skills/pitchfork.md",
    });

    for (const builtin of BUILTIN_SKILLS) {
      const invoked = parseSkillSlashInvocation(`/${builtin.slug} check this`, initialList);
      expect(invoked?.slug).toBe(builtin.slug);
      expect(invoked?.args).toBe("check this");
    }

    // Editing /skills/pitchfork.md updates the materialized bundle.
    wiki.applyCommit(
      "upsert",
      "/skills/pitchfork.md",
      "---\ntitle: Custom Pitchfork\nsummary: Team override.\n---\n\n## Rules\n- Check release checklist.\n",
      { reason: "Edit pitchfork skill", sourceEntries: ["system:test"] },
    );
    const syncedEdit = syncWikiSkills(wiki, dir);
    expect(
      fs.readFileSync(path.join(syncedEdit.rootDir!, "pitchfork", "SKILL.md"), "utf8"),
    ).toContain("Check release checklist.");

    // Deleting /skills/pitchfork.md removes it cleanly with NO ghost built-in resurrection!
    wiki.applyCommit("delete", "/skills/pitchfork.md", undefined, {
      reason: "Delete pitchfork skill",
      sourceEntries: ["system:test"],
    });
    const afterDelete = buildWikiSkillDescriptors(wiki);
    expect(afterDelete.some((s) => s.slug === "pitchfork")).toBe(false);
    const syncedDelete = syncWikiSkills(wiki, dir);
    expect(fs.existsSync(path.join(syncedDelete.rootDir!, "pitchfork", "SKILL.md"))).toBe(false);
    // Without the wiki page, extraDir is free to provide its own `pitchfork` skill.
    expect(listInstalledSkills(wiki, [extraDir]).find((s) => s.slug === "pitchfork")?.source).toBe(
      "dir",
    );

    // Upgrade seeding with skipPreviouslyDeleted: true NEVER resurrects the deleted skill,
    // and DOES seed a genuinely new starter skill path that never existed in Git history.
    const seeded = wiki.ensureMissingNodes(
      [
        { path: "/skills/pitchfork.md", content: BUILTIN_SKILLS[0]!.wikiContent },
        {
          path: "/skills/new-starter.md",
          content:
            "---\ntitle: New Starter\nsummary: Added in upgrade.\n---\n\n## Rules\n- Helpful.\n",
        },
      ],
      "Test upgrade seed",
      { skipPreviouslyDeleted: true },
    );
    expect(seeded).toEqual(["/skills/new-starter.md"]);
    expect(wiki.readRaw("/skills/pitchfork.md")).toBeNull();
    expect(wiki.readRaw("/skills/new-starter.md")).toContain("Added in upgrade.");
  });

  it("injects materialized wiki skills across Antigravity, Codex, Pi, and OpenCode adapters", async () => {
    const dir = makeTempDir("pf-skill-providers-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const synced = syncWikiSkills(wiki, dir);
    const pitchforkDesc = synced.skills.find((s) => s.slug === "pitchfork")!;
    expect(pitchforkDesc).toBeDefined();

    const agyFromDir = prepareAgyMcpPluginDir(
      makeSegmentConfig({ ownerId: "thr_agy_dir" as never, skillDirs: [synced.rootDir!] }),
    );
    expect(
      fs.readFileSync(
        path.join(
          agyFromDir!,
          ".agents",
          "plugins",
          "pitchfork",
          "skills",
          "pitchfork",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toBe(pitchforkDesc.content);
    tempDirs.push(agyFromDir!);

    const agyFromPortable = prepareAgyMcpPluginDir(
      makeSegmentConfig({ ownerId: "thr_agy_port" as never, skills: [pitchforkDesc] }),
    );
    expect(
      fs.readFileSync(
        path.join(
          agyFromPortable!,
          ".agents",
          "plugins",
          "pitchfork",
          "skills",
          "pitchfork",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toBe(pitchforkDesc.content);
    tempDirs.push(agyFromPortable!);

    const codexLog = path.join(dir, "codex.jsonl");
    const fakeCodex = path.join(dir, "fake-codex.mjs");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const logFile = ${JSON.stringify(codexLog)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify(msg) + "\\n");
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: {} });
  else if (msg.method === "skills/extraRoots/set") send({ jsonrpc: "2.0", id: msg.id, result: {} });
  else if (msg.method === "thread/start") send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "cx_1" } } });
});
`,
      { mode: 0o755 },
    );
    const codexAdapter = new CodexProviderAdapter({ executable: fakeCodex });
    const codexSeg = await codexAdapter.startSegment(
      makeSegmentConfig({ cwd: dir, skills: [pitchforkDesc] }),
    );
    const codexMsgs = fs
      .readFileSync(codexLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const codexExtraRoots = (
      codexMsgs.find((m) => m["method"] === "skills/extraRoots/set")?.["params"] as
        | { extraRoots?: string[] }
        | undefined
    )?.extraRoots;
    expect(codexExtraRoots).toHaveLength(1);
    const codexRoot = codexExtraRoots?.[0] ?? "";
    expect(fs.readFileSync(path.join(codexRoot, "pitchfork", "SKILL.md"), "utf8")).toBe(
      pitchforkDesc.content,
    );
    await codexAdapter.stopSegment(codexSeg, "release");
    expect(fs.existsSync(codexRoot)).toBe(false);

    const piLog = path.join(dir, "pi.json");
    const fakePi = path.join(dir, "fake-pi.mjs");
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
const args = process.argv.slice(2);
const skillDirs = [];
for (let i = 0; i < args.length; i++) if (args[i] === "--skill") skillDirs.push(args[i + 1]);
const content = skillDirs[0] ? fs.readFileSync(skillDirs[0] + "/pitchfork/SKILL.md", "utf8") : "";
fs.writeFileSync(${JSON.stringify(piLog)}, JSON.stringify({ skillDirs, content }));
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "pi_1" } }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: "prompt", success: true }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, command: msg.type, success: true, data: {} }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );
    const piAdapter = new PiProviderAdapter({ executable: fakePi });
    const piSeg = await piAdapter.startSegment(
      makeSegmentConfig({ cwd: dir, skills: [pitchforkDesc] }),
    );
    for await (const _ev of piAdapter.sendTurn(piSeg, { clientRequestId: "r1", text: "hi" })) {
      // drain
    }
    await piAdapter.stopSegment(piSeg, "release");
    const piSeen = JSON.parse(fs.readFileSync(piLog, "utf8")) as {
      skillDirs: string[];
      content: string;
    };
    expect(piSeen.skillDirs).toHaveLength(1);
    expect(piSeen.content).toBe(pitchforkDesc.content);

    const ocLog = path.join(dir, "opencode.json");
    const fakeOc = path.join(dir, "fake-opencode.mjs");
    fs.writeFileSync(
      fakeOc,
      `#!/usr/bin/env node
import fs from "node:fs";
const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");
const skillsRoot = cfg.skills?.paths?.[0] ?? "";
const content = skillsRoot ? fs.readFileSync(skillsRoot + "/pitchfork/SKILL.md", "utf8") : "";
fs.writeFileSync(${JSON.stringify(ocLog)}, JSON.stringify({ skillsRoot, content }));
process.stdout.write(JSON.stringify({ type: "step_finish", part: { reason: "stop" }, sessionID: "oc_1" }) + "\\n");
`,
      { mode: 0o755 },
    );
    const ocAdapter = new OpencodeProviderAdapter({ executable: fakeOc });
    const ocSeg = await ocAdapter.startSegment(
      makeSegmentConfig({ cwd: dir, skills: [pitchforkDesc] }),
    );
    for await (const _ev of ocAdapter.sendTurn(ocSeg, { clientRequestId: "r2", text: "hi" })) {
      // drain
    }
    await ocAdapter.stopSegment(ocSeg, "release");
    const ocSeen = JSON.parse(fs.readFileSync(ocLog, "utf8")) as {
      skillsRoot: string;
      content: string;
    };
    expect(ocSeen.skillsRoot.length).toBeGreaterThan(0);
    expect(ocSeen.content).toBe(pitchforkDesc.content);
  });

  it("points agents to editable /skills/<slug>.md pages and omits opinionated rules when removed from the Wiki", () => {
    const dir = makeTempDir("pf-skill-hydration-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    for (const cfg of [
      {
        ownerId: "main" as const,
        role: "supervisor" as const,
        expected: [
          "/skills/pitchfork.md",
          "/skills/pitchfork-main.md",
          "/skills/pitchfork-delegation.md",
          "/skills/pitchfork-wiki.md",
          "/skills/pitchfork-visual-qa.md",
          "/skills/pitchfork-monologue.md",
          "/skills/pitchfork-extension-authoring.md",
          "/skills/pitchfork-tools.md",
        ],
      },
      {
        ownerId: "thr_sup" as const,
        role: "supervisor" as const,
        expected: [
          "/skills/pitchfork.md",
          "/skills/pitchfork-delegation.md",
          "/skills/pitchfork-wiki.md",
          "/skills/pitchfork-visual-qa.md",
          "/skills/pitchfork-extension-authoring.md",
          "/skills/pitchfork-tools.md",
        ],
      },
      {
        ownerId: "thr_wrk" as const,
        role: "worker" as const,
        expected: [
          "/skills/pitchfork.md",
          "/skills/pitchfork-delegation.md",
          "/skills/pitchfork-visual-qa.md",
          "/skills/pitchfork-extension-authoring.md",
        ],
      },
      {
        ownerId: "thr_rev" as const,
        role: "reviewer" as const,
        expected: [
          "/skills/pitchfork.md",
          "/skills/pitchfork-delegation.md",
          "/skills/pitchfork-visual-qa.md",
        ],
      },
    ]) {
      const { instructions } = buildSystemInstructions(wiki, {
        ownerId: cfg.ownerId,
        role: cfg.role,
        wikiPaths: ["/root.md"],
      });
      for (const p of cfg.expected) {
        expect(instructions).toContain(p);
      }
      // Opinionated rules appear because they are mounted transparently from /root.md & /domains/*.md.
      expect(instructions).toContain("stronger or newer alternatives");
      expect(instructions).toContain("Write in clear Simple English");
      expect(instructions).toContain("Complexity has a cost");
    }

    // Unmounting and removing /domains/writing-style.md genuinely removes Simple English rules from hydration!
    const rootRaw = wiki.readRaw("/root.md")!;
    wiki.applyCommit("upsert", "/root.md", rootRaw.replace("  - /domains/writing-style.md\n", ""), {
      reason: "Unmount writing style",
      sourceEntries: ["system:test"],
    });
    wiki.applyCommit("delete", "/domains/writing-style.md", undefined, {
      reason: "User deletes default style rules",
      sourceEntries: ["system:test"],
    });
    const afterDelete = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(afterDelete).not.toContain("Write in clear Simple English");

    const reflection = buildSystemInstructions(wiki, {
      ownerId: "thr_ref" as const,
      role: "worker",
      wikiPaths: ["/root.md"],
      readOnlyReflection: true,
    });
    expect(reflection.instructions).not.toContain("Starter skills live in your Wiki");
  });

  it("omits deleted starter skills from hydration and Monologue prompts, and upgrades legacy wikis with domains + mounts safely", async () => {
    const dir = makeTempDir("pf-skill-upgrade-");
    const wikiDir = path.join(dir, "wiki");
    fs.mkdirSync(wikiDir, { recursive: true });
    const legacyRoot =
      "---\ntitle: My Legacy Root\nsummary: User customized root.\n---\n\n## Rules\n- Keep my personal rule.\n";
    fs.writeFileSync(path.join(wikiDir, "root.md"), legacyRoot, "utf8");
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-b", "main"], { cwd: wikiDir, stdio: "ignore" });
    execFileSync("git", ["add", "--", "root.md"], { cwd: wikiDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "legacy"],
      { cwd: wikiDir, stdio: "ignore" },
    );

    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* () {
        yield { kind: "turn_completed", status: "completed", finalText: "::silent" };
      }),
    );

    const daemon1 = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "upgrade-tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    try {
      // Upgrade seeded starter domains + skills and mounted them on /root.md while keeping user body.
      expect(daemon1.runtime.wiki.readRaw("/domains/engineering.md")).not.toBeNull();
      expect(daemon1.runtime.wiki.readRaw("/domains/writing-style.md")).not.toBeNull();
      expect(daemon1.runtime.wiki.readRaw("/skills/pitchfork-monologue.md")).not.toBeNull();
      const rootNode = daemon1.runtime.wiki.readNode("/root.md")!;
      expect(rootNode.frontmatter.mounts).toEqual([
        "/domains/engineering.md",
        "/domains/writing-style.md",
      ]);
      expect(rootNode.raw).toContain("Keep my personal rule.");

      // Delete a starter skill and confirm hydration stops advertising it.
      daemon1.runtime.wiki.applyCommit("delete", "/skills/pitchfork-visual-qa.md", undefined, {
        reason: "User deletes visual QA skill",
        sourceEntries: ["system:test"],
      });
      const mainSys = buildSystemInstructions(daemon1.runtime.wiki, {
        ownerId: "main",
        role: "supervisor",
        wikiPaths: ["/root.md"],
      }).instructions;
      const pointerLine = mainSys
        .split("\n")
        .find((l) => l.startsWith("- Starter skills live in your Wiki"))!;
      expect(pointerLine).toBeDefined();
      expect(pointerLine).not.toContain("/skills/pitchfork-visual-qa.md");
      expect(pointerLine).toContain("/skills/pitchfork.md");

      // Unmount and delete /domains/writing-style.md.
      const updatedRoot = daemon1.runtime.wiki
        .readRaw("/root.md")!
        .replace("  - /domains/writing-style.md\n", "");
      daemon1.runtime.wiki.applyCommit("upsert", "/root.md", updatedRoot, {
        reason: "Unmount writing style",
        sourceEntries: ["system:test"],
      });
      daemon1.runtime.wiki.applyCommit("delete", "/domains/writing-style.md", undefined, {
        reason: "Delete writing style",
        sourceEntries: ["system:test"],
      });
    } finally {
      await daemon1.close();
    }

    // Restarting daemon MUST NOT resurrect or re-mount the deleted domain or skill.
    const daemon2 = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "upgrade-tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    try {
      expect(daemon2.runtime.wiki.readRaw("/domains/writing-style.md")).toBeNull();
      expect(daemon2.runtime.wiki.readRaw("/skills/pitchfork-visual-qa.md")).toBeNull();
      expect(daemon2.runtime.wiki.readNode("/root.md")!.frontmatter.mounts).toEqual([
        "/domains/engineering.md",
      ]);
    } finally {
      await daemon2.close();
    }
  });
});
