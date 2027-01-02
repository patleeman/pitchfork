import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  formatInvokedSkillBlock,
  isBareBuiltinSlashCommand,
  listInstalledSkills,
  parseSkillSlashInvocation,
  ProviderRegistry,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import { topicsStoreFor } from "../src/extensions/topics.js";
import { wikiCullStoreFor } from "../src/extensions/wiki-cull.js";
import { startPitchforkDaemon } from "../src/server.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Skill slash commands (/<skill-slug> [prompt])", () => {
  it("lists wiki and extra-dir skills with wiki precedence and parses slash invocations cleanly", () => {
    const dir = makeTempDir("pf-skill-slash-unit-");
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    wiki.applyCommit(
      "upsert",
      "/skills/swarm.md",
      `---\ntitle: Swarm Playbook\nsummary: Fan out tasks across Qwen workers.\n---\n\n## Procedure\n1. Fork workers in parallel.\n`,
      { reason: "Add swarm skill", sourceEntries: ["system:bootstrap"] },
    );

    const extraDir = path.join(dir, "extra-skills");
    fs.mkdirSync(path.join(extraDir, "custom-audit"), { recursive: true });
    fs.writeFileSync(
      path.join(extraDir, "custom-audit", "SKILL.md"),
      `---\nname: Custom Audit\ndescription: Audit repo hygiene.\n---\n\nRun lint and check dead code.\n`,
      "utf8",
    );
    // Duplicate slug should yield to wiki version.
    fs.mkdirSync(path.join(extraDir, "swarm"), { recursive: true });
    fs.writeFileSync(
      path.join(extraDir, "swarm", "SKILL.md"),
      `---\nname: Duplicate Swarm\ndescription: Should not shadow wiki.\n---\n\nShadow body.\n`,
      "utf8",
    );

    const skills = listInstalledSkills(wiki, [extraDir]);
    expect(skills.map((s) => s.slug)).toEqual([
      "custom-audit",
      "pitchfork",
      "pitchfork-delegation",
      "pitchfork-extension-authoring",
      "pitchfork-main",
      "pitchfork-monologue",
      "pitchfork-tools",
      "pitchfork-visual-qa",
      "pitchfork-wiki",
      "swarm",
    ]);
    expect(skills.find((s) => s.slug === "swarm")).toMatchObject({
      source: "wiki",
      path: "/skills/swarm.md",
      title: "Swarm Playbook",
    });
    expect(skills.find((s) => s.slug === "custom-audit")).toMatchObject({
      source: "dir",
      title: "Custom Audit",
      summary: "Audit repo hygiene.",
    });

    const invoked = parseSkillSlashInvocation("/swarm refactor the auth flow", skills);
    expect(invoked?.slug).toBe("swarm");
    expect(invoked?.args).toBe("refactor the auth flow");
    expect(formatInvokedSkillBlock(invoked!)).toContain('<invoked_skill slug="swarm"');
    expect(formatInvokedSkillBlock(invoked!)).toContain("Fork workers in parallel.");

    expect(parseSkillSlashInvocation("/help", skills)).toBeNull();
    expect(isBareBuiltinSlashCommand("/help", skills)).toBe(true);
    expect(isBareBuiltinSlashCommand("/status now", skills)).toBe(true);
    expect(isBareBuiltinSlashCommand("/swarm", skills)).toBe(true);
    expect(isBareBuiltinSlashCommand("/swarm refactor the auth flow", skills)).toBe(false);
  });

  it("exposes GET /api/v1/skills, injects <invoked_skill> on Main turns, records usage telemetry, and routes /<skill> <prompt> through triage", async () => {
    const dir = makeTempDir("pf-skill-slash-e2e-");
    const seenTriageStates: string[] = [];
    const seenPrompts: string[] = [];

    let projectId = "none";
    const mockTriage = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        if (req.url === "/v1/systemone") {
          const qs = (body["questions"] ?? {}) as Record<
            string,
            { criteria?: Record<string, string> }
          >;
          const state = String(body["state"] ?? "");
          if (!qs["needs_attention"]) {
            seenTriageStates.push(state);
          }
          const answers: Record<string, unknown> = {};
          if (qs["project"]) {
            answers["project"] = {
              type: "choice",
              choice: projectId,
              confidence: 0.94,
              probabilities: { [projectId]: 0.94, none: 0.06 },
            };
          }
          if (qs["routing"]) {
            answers["routing"] = {
              type: "choice",
              choice: "stay_main",
              confidence: 0.99,
              probabilities: { stay_main: 0.99 },
            };
          }
          if (qs["wiki"]) {
            answers["wiki"] = {
              type: "choice",
              choice: "none",
              confidence: 0.8,
              probabilities: { none: 0.8 },
            };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ model: "winnow:e4b", answers }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    servers.push(mockTriage);
    await new Promise<void>((resolve) => mockTriage.listen(0, "127.0.0.1", () => resolve()));
    const port = (mockTriage.address() as { port: number }).port;

    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        seenPrompts.push(input.text);
        yield { kind: "turn_completed", status: "completed", finalText: "Swarm started." };
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "skill-tok",
        defaultProvider: "mock",
      }),
      providers,
    });
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer skill-tok",
    };

    try {
      daemon.runtime.wiki.applyCommit(
        "upsert",
        "/skills/swarm.md",
        `---\ntitle: Swarm Playbook\nsummary: Fan out tasks across Qwen workers.\n---\n\n## Procedure\n1. Fork workers in parallel.\n`,
        { reason: "Seed swarm skill", sourceEntries: ["system:bootstrap"] },
      );

      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          triage: {
            enabled: true,
            mode: "tag_only",
            provider: "jev",
            protocol: "systemone",
            endpoint: `http://127.0.0.1:${port}/v1/systemone`,
            model: "jev-1.14",
            minConfidence: 0.85,
          },
        }),
      });

      const topics = topicsStoreFor(daemon.runtime)!;
      const proj = topics.upsertTopic({ title: "Pitchfork", status: "active" });
      projectId = proj.id;

      // 1. GET /api/v1/skills exposes installed skills cleanly for composer autocomplete.
      const listRes = await fetch(`${daemon.baseUrl}/api/v1/skills`, { headers });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        skills: { slug: string; title: string; summary: string; source: string; path: string }[];
      };
      expect(listJson.skills.some((s) => s.slug === "swarm" && s.title === "Swarm Playbook")).toBe(
        true,
      );

      // 2. Sending `/swarm refactor auth` injects `<invoked_skill>`, keeps ledger verbatim, records telemetry, AND runs triage!
      const msgRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "/swarm refactor auth" }),
      });
      expect(msgRes.status).toBe(200);

      expect(seenPrompts[0]).toContain('<invoked_skill slug="swarm" path="/skills/swarm.md"');
      expect(seenPrompts[0]).toContain("Fork workers in parallel.");
      expect(seenPrompts[0]).toContain("/swarm refactor auth");

      const human = daemon.runtime.store.ledger
        .readRange({ limit: 10, kinds: ["message"] })
        .find((e) => e.kind === "message" && e.role === "human")!;
      expect(human.kind === "message" && human.text).toBe("/swarm refactor auth");

      await expect.poll(() => topics.getLedgerTag(human.seq)).not.toBeNull();
      expect(topics.getLedgerTag(human.seq)?.topicId).toBe(proj.id);
      expect(topics.getLedgerTag(human.seq)?.reason).not.toBe("slash command");
      expect(seenTriageStates.some((s) => s.includes("/swarm refactor auth"))).toBe(true);

      const usage = wikiCullStoreFor(daemon.runtime)!.getUsageMap()["/skills/swarm.md"];
      expect(usage?.reads).toBeGreaterThanOrEqual(1);

      // 3. Built-in slash command `/help` still short-circuits cleanly without calling triage.
      const beforeStates = seenTriageStates.length;
      await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "/help" }),
      });
      const helpEntry = daemon.runtime.store.ledger
        .readRange({ limit: 10, kinds: ["message"] })
        .filter((e) => e.kind === "message" && e.role === "human")
        .pop()!;
      await expect.poll(() => topics.getLedgerTag(helpEntry.seq)).not.toBeNull();
      expect(topics.getLedgerTag(helpEntry.seq)?.reason).toBe("slash command");
      expect(seenTriageStates.length).toBe(beforeStates);
    } finally {
      await daemon.close();
    }
  });
});
