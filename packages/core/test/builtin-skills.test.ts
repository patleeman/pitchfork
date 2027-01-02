import { describe, expect, it } from "vitest";
import {
  BUILTIN_SKILLS,
  PITCHFORK_DELEGATION_SKILL_SLUG,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
  PITCHFORK_MAIN_SKILL_SLUG,
  PITCHFORK_MONOLOGUE_SKILL_SLUG,
  PITCHFORK_SKILL_SLUG,
  PITCHFORK_TOOLS_SKILL_SLUG,
  PITCHFORK_VISUAL_QA_SKILL_SLUG,
  PITCHFORK_WIKI_SKILL_SLUG,
} from "../src/builtin-skills.js";

const EXPECTED_SLUGS = [
  PITCHFORK_SKILL_SLUG,
  PITCHFORK_TOOLS_SKILL_SLUG,
  PITCHFORK_MAIN_SKILL_SLUG,
  PITCHFORK_DELEGATION_SKILL_SLUG,
  PITCHFORK_MONOLOGUE_SKILL_SLUG,
  PITCHFORK_WIKI_SKILL_SLUG,
  PITCHFORK_VISUAL_QA_SKILL_SLUG,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
];

const PERSONAL_IDENTIFIER_RE = new RegExp(
  [
    "\\/(?:home|Users)\\/[a-z]",
    "\\/data\\/(?:s[r]c|bb-[s]tudio)\\b",
    "\\b(?:pat[r]ick|r[e]d[45]|mega[m]ac|llm[g]w|q[w]en4|j[e]v-1\\.14|bb-[s]tudio)\\b",
    "\\b(?:ple[e]\\.nyc|slop[f]luencer|ken[s]ico|bufo\\.ca[r]ds|lake[n]ridge)\\b",
  ].join("|"),
  "i",
);

const CANONICAL_CAPABILITIES = [
  "tools:mcp",
  "hooks:runtime",
  "attention:write",
  "sqlite:local",
  "settings:own",
  "routes:private",
  "routes:public",
  "services:background",
  "providers:register",
  "decision:register",
  "ai:register",
  "ui:web-panel",
  "ui:slots",
  "themes:register",
  "network:outbound",
  "secrets:request",
];

const HOOK_NAMES = [
  "turn.before_dispatch",
  "turn.after_finish",
  "thread.before_fork",
  "thread.before_land",
  "thread.after_seal",
  "hydration.extend",
  "tool.before_call",
];

describe("BUILTIN_SKILLS (starter wiki skill templates)", () => {
  it("exports focused runtime-scenario starter skills with valid Agent Skills and Tree Wiki content", () => {
    const slugs = BUILTIN_SKILLS.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs).toEqual(EXPECTED_SLUGS);

    for (const skill of BUILTIN_SKILLS) {
      expect(skill.slug).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
      expect(skill.content.startsWith("---\n")).toBe(true);
      expect(skill.content).toContain(`name: ${skill.slug}\n`);
      expect(skill.content).toContain(`description: ${JSON.stringify(skill.description)}\n`);
      expect(skill.sourcePath).toBe(`/skills/${skill.slug}.md`);
      expect(skill.wikiContent.startsWith("---\n")).toBe(true);
      expect(skill.wikiContent).toContain(`title: ${skill.title}\n`);
      expect(skill.wikiContent).toContain(`summary: ${skill.description}\n`);
      expect(skill.wikiContent).not.toMatch(/^#\s+/m);
      expect(skill.wikiContent.length).toBeLessThanOrEqual(3500);
      expect(skill.wikiContent.split("\n").length).toBeLessThanOrEqual(80);
    }
  });

  it("cross-links every scenario skill from the overview pitchfork skill", () => {
    const overview = BUILTIN_SKILLS.find((s) => s.slug === PITCHFORK_SKILL_SLUG)!;
    for (const slug of EXPECTED_SLUGS) {
      if (slug === PITCHFORK_SKILL_SLUG) continue;
      expect(overview.body).toContain(`/skills/${slug}.md`);
    }
  });

  it("documents accurate SDK, manifest, capability, hook, and safety guidance in pitchfork-extension-authoring", () => {
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).toContain(
      `description: ${JSON.stringify(PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION)}`,
    );

    for (const phrase of [
      "fk ext new my-ext --template tool",
      "fk ext install ./my-ext",
      "fk ext approve my-ext",
      "fk ext enable my-ext",
      "fk ext reload",
      "fk ext doctor",
      "pitchfork.json",
      "@pitchfork/sdk",
      "@pitchfork/sdk/testing",
      "createFakeExtensionApi",
      "api.registerProvider",
      "api.unregisterProvider",
      "defineProvider",
      "api.registerDecisionProvider",
      "defineDecisionProvider",
      "EXTENSION_ID_RE",
      "fk providers update <id>|--all|--check",
      "supervisorOnly",
      "SHA-256",
      "409 Conflict",
      "`Entry`",
    ]) {
      expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY).toContain(phrase);
    }

    for (const cap of CANONICAL_CAPABILITIES) {
      expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY).toContain(`\`${cap}\``);
    }

    for (const hook of HOOK_NAMES) {
      expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY).toContain(`\`${hook}\``);
    }
  });

  it("keeps every starter skill strictly portable and free of retired tool names", () => {
    for (const skill of BUILTIN_SKILLS) {
      for (const text of [skill.content, skill.wikiContent]) {
        expect(text, skill.slug).not.toMatch(PERSONAL_IDENTIFIER_RE);
        expect(text, skill.slug).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
        expect(text, skill.slug).not.toMatch(/\.(?:ts\.net|local)\b/i);
        expect(text, skill.slug).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
        expect(text, skill.slug).not.toMatch(/\bgit[- ]backed\b/i);
        expect(text, skill.slug).not.toMatch(/\btasks_[a-z_]+/);
        expect(text, skill.slug).not.toMatch(/::next\{(?:reply|do)\b/);
      }
    }
  });
});
