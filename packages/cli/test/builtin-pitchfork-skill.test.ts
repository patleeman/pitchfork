import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_SKILLS,
  newSegmentId,
  PITCHFORK_SKILL_BODY,
  PITCHFORK_SKILL_CONTENT,
  PITCHFORK_SKILL_DESCRIPTION,
  PITCHFORK_SKILL_SLUG,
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
  parseSkillSlashInvocation,
  ProviderRegistry,
  syncWikiSkills,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import { startPitchforkDaemon } from "../src/server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-builtin-skill-"): string {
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

function extractDocumentedPlaybookTools(body: string): string[] {
  const start = body.indexOf("## Tool Playbook");
  expect(start).toBeGreaterThanOrEqual(0);
  const after = body.slice(start);
  const nextSection = after.indexOf("\n## ", 1);
  const section = nextSection >= 0 ? after.slice(0, nextSection) : after;

  const tools = new Set<string>();
  for (const line of section.split("\n")) {
    if (!line.startsWith("- ")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const head = line.slice(2, colonIdx);
    for (const match of head.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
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

describe("Built-in portable pitchfork skill", () => {
  it("exports valid Agent Skills frontmatter and stays strictly portable", () => {
    expect(BUILTIN_SKILLS.map((s) => s.slug)).toContain(PITCHFORK_SKILL_SLUG);
    expect(PITCHFORK_SKILL_CONTENT.startsWith("---\n")).toBe(true);
    expect(PITCHFORK_SKILL_CONTENT).toContain(`name: ${PITCHFORK_SKILL_SLUG}\n`);
    expect(PITCHFORK_SKILL_CONTENT).toContain(
      `description: ${JSON.stringify(PITCHFORK_SKILL_DESCRIPTION)}\n`,
    );

    // Core philosophy headings are present.
    for (const heading of [
      "One Agent (Trunk-Based Conversation)",
      "Always Ready (Fork & Merge)",
      "Meta-Harness",
      "Self-Managing Structured Wiki",
      "Proactive Background Monologue",
      "Calm Attention & 3 Alert Tiers",
      "Extensions",
      "## Role Boundaries",
      "## Tool Playbook",
      "## Skill Precedence",
    ]) {
      expect(PITCHFORK_SKILL_BODY).toContain(heading);
    }

    // Strict portability & retired-term checks (no personal paths/hostnames or stale concepts).
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/\/(?:home|Users|data\/src)\//i);
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(
      /\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|192\.168|10\.\d{1,3})\.\d{1,3}(?:\.\d{1,3})?\b/,
    );
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/\.(?:ts\.net|local)\b/i);
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/\bgit[- ]backed\b/i);
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/\btasks_[a-z_]+/);
    expect(PITCHFORK_SKILL_CONTENT).not.toMatch(/::next\{(?:reply|do)\b/);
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
      const body = (await resp.json()) as {
        result?: { tools?: { name: string }[] };
      };
      const registered = new Set((body.result?.tools ?? []).map((t) => t.name));

      const documented = extractDocumentedPlaybookTools(PITCHFORK_SKILL_BODY);
      expect(documented.length).toBeGreaterThanOrEqual(40);

      const missing = documented.filter((name) => !registered.has(name));
      expect(missing).toEqual([]);

      // Sanity check essential tool families are documented.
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

      // Verify skills_list MCP tool aligns with GET /api/v1/skills (includes built-in pitchfork and wiki overrides).
      const callSkillsList = async () => {
        const res = await fetch(`${daemon.baseUrl}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${supToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "skills_list", arguments: {} },
          }),
        });
        expect(res.ok).toBe(true);
        const payload = (await res.json()) as {
          result?: {
            structuredContent?: {
              skills?: {
                slug: string;
                title: string;
                summary: string;
                source: string;
                path: string;
              }[];
              skillDirs?: string[];
            };
          };
        };
        return payload.result?.structuredContent ?? { skills: [], skillDirs: [] };
      };

      const httpSkillsRes = await fetch(`${daemon.baseUrl}/api/v1/skills`, {
        headers: { Authorization: "Bearer skill-verify-tok" },
      });
      expect(httpSkillsRes.ok).toBe(true);
      const httpSkillsBody = (await httpSkillsRes.json()) as {
        skills: { slug: string; title: string; summary: string; source: string; path: string }[];
      };

      const mcpSkillsDefault = await callSkillsList();
      expect(mcpSkillsDefault.skills).toEqual(httpSkillsBody.skills);
      expect(mcpSkillsDefault.skills?.find((s) => s.slug === "pitchfork")).toMatchObject({
        slug: "pitchfork",
        source: "builtin",
        path: "builtin:pitchfork",
      });

      // Verify Skills view summary accurately counts built-in, wiki, and external skills.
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
        items?: { id: string; badge?: string; label: string; detailMarkdown?: string }[];
      };
      expect(viewPayload.summary).toBe("3 skill(s) (1 built-in, 1 wiki, 1 external)");
      expect(viewPayload.items?.find((i) => i.id === "builtin:pitchfork")).toMatchObject({
        badge: "builtin",
      });
      expect(viewPayload.items?.find((i) => i.id === "/skills/wiki-maintenance.md")).toBeDefined();
      expect(
        viewPayload.items?.find((i) => i.id === path.join(extraDir, "custom-check", "SKILL.md")),
      ).toMatchObject({
        badge: "dir",
      });

      daemon.runtime.wiki.applyCommit(
        "upsert",
        "/skills/pitchfork.md",
        [
          "---",
          "title: Override Pitchfork",
          "summary: Wiki override for skills_list parity check.",
          "---",
          "",
          "## Rules",
          "- Use the wiki override.",
          "",
        ].join("\n"),
        { reason: "Override pitchfork for skills_list test", sourceEntries: ["system:bootstrap"] },
      );

      const mcpSkillsOverride = await callSkillsList();
      expect(mcpSkillsOverride.skills?.find((s) => s.slug === "pitchfork")).toMatchObject({
        slug: "pitchfork",
        source: "wiki",
        path: "/skills/pitchfork.md",
        title: "Override Pitchfork",
      });
    } finally {
      await daemon.close();
    }
  });

  it("materializes built-in skill, enforces wiki > builtin > dir precedence, and parses /pitchfork", () => {
    const dir = makeTempDir("pf-skill-prec-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    // Extra directory attempting to shadow built-in `pitchfork`.
    const extraDir = path.join(dir, "extra-skills");
    fs.mkdirSync(path.join(extraDir, "pitchfork"), { recursive: true });
    fs.writeFileSync(
      path.join(extraDir, "pitchfork", "SKILL.md"),
      "---\nname: Extra Pitchfork\ndescription: Extra override.\n---\n\nExtra body.\n",
      "utf8",
    );

    const syncedDefault = syncWikiSkills(wiki, dir);
    expect(syncedDefault.rootDir).not.toBeNull();
    const builtinSkillFile = path.join(syncedDefault.rootDir!, "pitchfork", "SKILL.md");
    expect(fs.existsSync(builtinSkillFile)).toBe(true);
    expect(fs.readFileSync(builtinSkillFile, "utf8")).toBe(PITCHFORK_SKILL_CONTENT);
    if (process.platform !== "win32") {
      expect(fs.statSync(builtinSkillFile).mode & 0o777).toBe(0o600);
    }

    const defaultList = listInstalledSkills(wiki, [extraDir]);
    const defaultEntry = defaultList.find((s) => s.slug === "pitchfork");
    expect(defaultEntry).toMatchObject({
      slug: "pitchfork",
      source: "builtin",
      path: "builtin:pitchfork",
    });

    const invoked = parseSkillSlashInvocation("/pitchfork how do I land a worktree?", defaultList);
    expect(invoked?.slug).toBe("pitchfork");
    expect(invoked?.args).toBe("how do I land a worktree?");

    // Wiki override at /skills/pitchfork.md wins over built-in everywhere.
    wiki.applyCommit(
      "upsert",
      "/skills/pitchfork.md",
      [
        "---",
        "title: Custom Pitchfork Guide",
        "summary: Team-specific Pitchfork playbook override.",
        "---",
        "",
        "## Rules",
        "- Always cite release checklists before landing.",
        "",
      ].join("\n"),
      { reason: "Override pitchfork skill", sourceEntries: ["system:bootstrap"] },
    );

    const overrideDescriptors = buildWikiSkillDescriptors(wiki);
    const overrideDesc = overrideDescriptors.find((s) => s.slug === "pitchfork")!;
    expect(overrideDesc.sourcePath).toBe("/skills/pitchfork.md");
    expect(overrideDesc.content).toContain("Always cite release checklists before landing.");

    const syncedOverride = syncWikiSkills(wiki, dir);
    expect(
      fs.readFileSync(path.join(syncedOverride.rootDir!, "pitchfork", "SKILL.md"), "utf8"),
    ).toContain("Always cite release checklists before landing.");

    const overrideList = listInstalledSkills(wiki, [extraDir]);
    expect(overrideList.find((s) => s.slug === "pitchfork")).toMatchObject({
      slug: "pitchfork",
      source: "wiki",
      path: "/skills/pitchfork.md",
      title: "Custom Pitchfork Guide",
    });

    // Deleting the wiki override cleanly restores the built-in skill.
    wiki.applyCommit("delete", "/skills/pitchfork.md", undefined, {
      reason: "Remove override",
      sourceEntries: ["system:bootstrap"],
    });
    expect(listInstalledSkills(wiki, [extraDir]).find((s) => s.slug === "pitchfork")?.source).toBe(
      "builtin",
    );
  });

  it("injects the built-in pitchfork skill across Antigravity, Codex, Pi, and OpenCode adapters", async () => {
    const dir = makeTempDir("pf-skill-providers-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const synced = syncWikiSkills(wiki, dir);
    const pitchforkDesc = synced.skills.find((s) => s.slug === "pitchfork")!;
    expect(pitchforkDesc).toBeDefined();

    // 1. Antigravity plugin dir (via skillDirs and portable skills fallback).
    const agyFromDir = prepareAgyMcpPluginDir(
      makeSegmentConfig({ ownerId: "thr_agy_dir" as never, skillDirs: [synced.rootDir!] }),
    );
    expect(agyFromDir).toBeDefined();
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
    ).toBe(PITCHFORK_SKILL_CONTENT);
    tempDirs.push(agyFromDir!);

    const agyFromPortable = prepareAgyMcpPluginDir(
      makeSegmentConfig({ ownerId: "thr_agy_port" as never, skills: [pitchforkDesc] }),
    );
    expect(agyFromPortable).toBeDefined();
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
    ).toBe(PITCHFORK_SKILL_CONTENT);
    tempDirs.push(agyFromPortable!);

    // 2. Codex adapter (portable skills fallback + cleanup).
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
    const codexSetRoots = codexMsgs.find((m) => m["method"] === "skills/extraRoots/set");
    const codexExtraRoots = (codexSetRoots?.["params"] as { extraRoots?: string[] } | undefined)
      ?.extraRoots;
    expect(codexExtraRoots).toHaveLength(1);
    const codexRoot = codexExtraRoots?.[0] ?? "";
    expect(fs.readFileSync(path.join(codexRoot, "pitchfork", "SKILL.md"), "utf8")).toBe(
      PITCHFORK_SKILL_CONTENT,
    );
    await codexAdapter.stopSegment(codexSeg, "release");
    expect(fs.existsSync(codexRoot)).toBe(false);

    // 3. Pi adapter (portable skills fallback via --skill).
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
    expect(piSeen.content).toBe(PITCHFORK_SKILL_CONTENT);

    // 4. OpenCode adapter (portable skills fallback via OPENCODE_CONFIG_CONTENT.skills.paths).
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
    expect(ocSeen.content).toBe(PITCHFORK_SKILL_CONTENT);
  });

  it("points agents to the built-in pitchfork skill in hydration across roles except readOnlyReflection", () => {
    const dir = makeTempDir("pf-skill-hydration-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    for (const cfg of [
      { ownerId: "main" as const, role: "supervisor" as const },
      { ownerId: "thr_sup" as const, role: "supervisor" as const },
      { ownerId: "thr_wrk" as const, role: "worker" as const },
      { ownerId: "thr_rev" as const, role: "reviewer" as const },
    ]) {
      const { instructions } = buildSystemInstructions(wiki, {
        ...cfg,
        wikiPaths: ["/root.md"],
      });
      expect(instructions).toContain("built-in `pitchfork` skill");
      expect(instructions).toContain("/skills/pitchfork.md");
    }

    const reflection = buildSystemInstructions(wiki, {
      ownerId: "thr_ref" as const,
      role: "worker",
      wikiPaths: ["/root.md"],
      readOnlyReflection: true,
    });
    expect(reflection.instructions).not.toContain("built-in `pitchfork` skill");
  });
});
