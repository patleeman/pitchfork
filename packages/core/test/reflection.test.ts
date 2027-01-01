import { describe, expect, it } from "vitest";
import {
  formatReflectionMarkdown,
  formatReflectionSummary,
  parseReflectionPayload,
} from "../src/index.js";

const SAMPLE_REFLECTION = JSON.stringify({
  outcome: "recommendations",
  summary:
    "Six minimal diffs across existing nodes plus one new domain node. Nothing here is a routine topic. Autonomy upgrades are NOT recommended this cycle; see note 7.",
  recommendations: [
    {
      target: "/domains/design/anti-slop.md",
      action: "patch existing rules (add 6 bullets)",
      sources: ["ledger:ent_01TEST00000000000000000001", "ledger:ent_01TEST00000000000000000002"],
      draft_rules: [
        "- Color accents earn attention; they never decorate.",
        "- AI-generated tells are hard bans: left color-border accent blocks.",
      ],
      why: "The user rejected three prototypes for AI-slop tells.",
    },
    {
      target: "/domains/hosts.md",
      action: "create new domain node",
      sources: ["ledger:ent_01TEST00000000000000000003"],
      draft_frontmatter: {
        title: "Host Facts",
        summary: "Portable host rules plus live tailnet addresses",
      },
      draft_body: {
        Context: "Split portable rules from host-bound addresses.",
        Rules: ["- Describe a capability in portable terms."],
      },
      why: "Avoid stale host facts leaking into cross-host guidance.",
    },
    {
      note: "Autonomy upgrade not recommended",
      target: "none",
      action: "noop",
      sources: [],
      why: "The three flagged threads landed in one session.",
    },
  ],
  skipped: ["#1678 post-restart setup — routine operational turn."],
});

describe("reflection formatter", () => {
  it("returns null for plain prose and unrelated JSON", () => {
    expect(parseReflectionPayload("Plain summary text.")).toBeNull();
    expect(parseReflectionPayload('{"foo":"bar"}')).toBeNull();
    expect(formatReflectionMarkdown("Plain summary text.")).toBeNull();
    expect(formatReflectionSummary('{"title":"Not reflection"}')).toBeNull();
  });

  it("formats structured reflection JSON into scannable markdown with targets, rules, why, autonomy note, and skipped items", () => {
    const md = formatReflectionMarkdown(SAMPLE_REFLECTION);
    expect(md).not.toBeNull();
    expect(md).toContain("1. **`/domains/design/anti-slop.md`** — patch existing rules");
    expect(md).toContain("Color accents earn attention; they never decorate.");
    expect(md).toContain("*Why:* The user rejected three prototypes for AI-slop tells.");
    expect(md).toContain("*Sources:* 2 ledger entries");
    expect(md).toContain("2. **`/domains/hosts.md`** — create new domain node");
    expect(md).toContain("Summary: Portable host rules plus live tailnet addresses");
    expect(md).toContain("Describe a capability in portable terms.");
    expect(md).toContain("3. **Autonomy upgrade not recommended** — The three flagged threads");
    expect(md).toContain("**Skipped**");
    expect(md).toContain("#1678 post-restart setup");
    expect(md).not.toContain('{"outcome":');
  });

  it("strips dangling 'see note N' references in concise summaries", () => {
    const summary = formatReflectionSummary(SAMPLE_REFLECTION);
    expect(summary).not.toBeNull();
    expect(summary).not.toMatch(/see note 7/i);
    expect(summary).toContain("Autonomy upgrades are NOT recommended this cycle.");
    expect(summary).toContain("Targets: /domains/design/anti-slop.md, /domains/hosts.md");
  });

  it("handles truncated reflection JSON without dumping raw JSON", () => {
    const truncated =
      '{"outcome":"recommendations","summary":"Three diffs across existing nodes; see note 4.","recommendations":[{"target":"/domains/design/anti-slop.md","action":"patch';
    const md = formatReflectionMarkdown(truncated);
    expect(md).not.toBeNull();
    expect(md).not.toContain('{"outcome":');
    expect(md).not.toMatch(/see note 4/i);
    expect(md).toContain("/domains/design/anti-slop.md");
    expect(md).toContain("truncated");
  });

  it("degrades gracefully under tight maxLength without cutting mid-JSON", () => {
    const md = formatReflectionMarkdown(SAMPLE_REFLECTION, { maxLength: 320 });
    expect(md).not.toBeNull();
    expect(md!.length).toBeLessThanOrEqual(320);
    expect(md).toContain("/domains/design/anti-slop.md");
    expect(md).not.toContain('{"outcome":');
  });

  it("formats noop reflections cleanly", () => {
    expect(formatReflectionMarkdown('{"outcome":"noop"}')).toBe("No wiki updates needed.");
    expect(formatReflectionSummary('{"outcome":"noop"}')).toBe("No wiki updates needed.");
  });
});
