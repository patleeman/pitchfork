import { describe, expect, it } from "vitest";
import {
  BUILTIN_SKILLS,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
} from "../src/builtin-skills.js";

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

describe("BUILTIN_SKILLS", () => {
  it("exports unique built-in skills with valid frontmatter", () => {
    const slugs = BUILTIN_SKILLS.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs).toContain("pitchfork");
    expect(slugs).toContain(PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG);

    for (const skill of BUILTIN_SKILLS) {
      expect(skill.content.startsWith("---\n")).toBe(true);
      expect(skill.content).toContain(`name: ${skill.slug}\n`);
      expect(skill.content).toContain(`description: ${JSON.stringify(skill.description)}\n`);
      expect(skill.sourcePath).toBe(`builtin:${skill.slug}`);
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
      "fk providers update <id>",
      "fk providers update --all",
      "fk providers update --check",
      "supervisorOnly",
      "SHA-256",
      "409 Conflict",
      "/skills/pitchfork-extension-authoring.md",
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

  it("keeps pitchfork-extension-authoring strictly portable", () => {
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).not.toMatch(
      /\/(?:home|Users|data\/src)\//i,
    );
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).not.toMatch(/\.(?:ts\.net|local)\b/i);
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).not.toMatch(
      /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
    );
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).not.toMatch(/\bgit[- ]backed\b/i);
    expect(PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT).not.toMatch(/\btasks_[a-z_]+/);
  });
});
