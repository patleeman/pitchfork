import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newEntryId, newProposalId } from "@pitchfork/core";
import {
  GitWikiStore,
  isValidWikiMount,
  lintWikiNode,
  MAX_MOUNT_DEPTH,
  MAX_MOUNTED_NODES,
  migrateWikiFrontmatter,
  normalizeWikiMount,
  normalizeWikiPath,
} from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-wiki-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@pitchfork/wiki", () => {
  it("bootstraps a clean Git wiki with roles and monologue scratchpads passing every lint rule", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    expect(wiki.listPaths()).toEqual([
      "/root.md",
      "/roles/reviewer.md",
      "/roles/supervisor.md",
      "/roles/worker.md",
      "/domains/engineering.md",
      "/domains/writing-style.md",
      "/skills/pitchfork-delegation.md",
      "/skills/pitchfork-extension-authoring.md",
      "/skills/pitchfork-main.md",
      "/skills/pitchfork-monologue.md",
      "/skills/pitchfork-tools.md",
      "/skills/pitchfork-visual-qa.md",
      "/skills/pitchfork-wiki.md",
      "/skills/pitchfork.md",
      "/monologue/notes.md",
      "/monologue/roster.md",
    ]);
    expect(wiki.getHeadCommit()).toMatch(/^[0-9a-f]{40}$/);

    const lintAll = wiki.lintAll();
    for (const [nodePath, result] of lintAll.entries()) {
      expect(result.ok, `${nodePath} failed lint: ${JSON.stringify(result.errors)}`).toBe(true);
      expect(result.warnings, `${nodePath} emitted warnings`).toHaveLength(0);
    }

    const treeMap = wiki.formatTreeMap();
    expect(treeMap).toContain("/root.md");
    expect(treeMap).toContain("/roles/supervisor.md");
    expect(treeMap).not.toContain("verified");
  });

  it("enforces path hygiene, minimal frontmatter, size caps, secrets, and diary entries", () => {
    expect(normalizeWikiPath("projects/pitchfork/deploy.md")).toBe("/projects/pitchfork/deploy.md");
    expect(() => normalizeWikiPath("/projects/Pitchfork/Deploy.md")).toThrow(/kebab-case/);
    expect(() => normalizeWikiPath("/../etc/passwd.md")).toThrow(/Invalid path segment/);

    const badNode = `---
title: Bad Node
summary: ${"x".repeat(130)}
approval_policy: supervisor-auto
involvement: yolo
sources:
  - ledger:ent_bad
unknown_key: true
---

# Duplicate Heading

## Context
One. Two. Three. Four.

## RandomSection
- Something

## Rules
- Normal rule
  - Nested sub-bullet forbidden
- On 24 Dec we fixed a bug using sk-1234567890abcdefghijklmnop
`;

    const lint = lintWikiNode("/projects/bad.md", badNode);
    expect(lint.ok).toBe(false);
    const codes = new Set(lint.errors.map((e) => e.code));
    expect(codes.has("summary_too_long")).toBe(true);
    expect(codes.has("invalid_involvement")).toBe(true);
    expect(codes.has("unknown_frontmatter_key")).toBe(true);
    expect(codes.has("disallowed_h1")).toBe(true);
    expect(codes.has("context_too_long")).toBe(true);
    expect(codes.has("disallowed_section")).toBe(true);
    expect(codes.has("nested_bullets")).toBe(true);
    expect(codes.has("episodic_diary_entry")).toBe(true);
    expect(codes.has("secret_detected")).toBe(true);

    // Oversized node (> 80 lines) must fail and ask for splitting.
    const hugeLines = [
      "---",
      "title: Too Big",
      "summary: Way too many rules in one page.",
      "---",
      "",
      "## Rules",
      ...Array.from({ length: 85 }, (_, i) => `- Rule number ${i + 1}.`),
    ].join("\n");
    const sizeLint = lintWikiNode("/domains/huge.md", hugeLines);
    expect(sizeLint.ok).toBe(false);
    expect(sizeLint.errors.some((e) => e.code === "node_too_long")).toBe(true);
  });

  it("resolves ancestor inheritance, precedence, and stores provenance strictly in Git commits", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const sourceEntry = newEntryId();

    wiki.applyCommit(
      "upsert",
      "/projects/pitchfork/index.md",
      `---
title: Pitchfork Project
summary: Core architecture invariants for Pitchfork.
involvement: deep-pair
---

## Rules
- Keep core free of IO dependencies.
`,
      { reason: "Add Pitchfork project index", sourceEntries: [`ledger:${sourceEntry}`] },
    );

    const proposalId = newProposalId();
    const deployContent = `---
title: Pitchfork Deploy
summary: Safe deployment checklist for fkd on box5.
involvement: hands-off
---

## Rules
- Back up ledger.db before migrations.

## Verification
- Run pnpm test with zero failures before landing.
`;

    // Preview produces unified diff without mutating Git working tree.
    const preview = wiki.previewProposal("upsert", "/projects/pitchfork/deploy.md", deployContent);
    expect(preview.ok).toBe(true);
    expect(preview.effectiveApprovalPolicy).toBe("supervisor-auto");
    expect(preview.diffText).toContain("+++ b/projects/pitchfork/deploy.md");
    expect(wiki.readNode("/projects/pitchfork/deploy.md")).toBeNull();

    // Commit embeds proposal ID and provenance into Git commit message, not frontmatter.
    const commit = wiki.applyCommit("upsert", "/projects/pitchfork/deploy.md", deployContent, {
      proposalId,
      reason: "Add Pitchfork deploy rules",
      sourceEntries: [`ledger:${sourceEntry}`],
    });
    expect(commit.gitCommit).toMatch(/^[0-9a-f]{40}$/);

    const gitLog = execFileSync("git", ["log", "-1", "--pretty=%B"], {
      cwd: wiki.repoDir,
      encoding: "utf8",
    });
    expect(gitLog).toContain(`Proposal: ${proposalId}`);
    expect(gitLog).toContain(`Sources: ledger:${sourceEntry}`);

    const bundle = wiki.composeMountedNodes(["/projects/pitchfork/deploy.md"]);
    expect(bundle.nodes.map((n) => n.path)).toEqual([
      "/root.md",
      "/domains/engineering.md",
      "/domains/writing-style.md",
      "/projects/pitchfork/index.md",
      "/projects/pitchfork/deploy.md",
    ]);
    // Leaf `/projects/pitchfork/deploy.md` overrides project `deep-pair` back to `hands-off`.
    expect(bundle.effectiveInvolvement).toBe("hands-off");
    expect(bundle.requiresVerification).toBe(true);

    // Deleting /root.md is rejected; deleting a child node commits cleanly.
    expect(wiki.previewProposal("delete", "/root.md", undefined).ok).toBe(false);
    wiki.applyCommit("delete", "/projects/pitchfork/deploy.md", undefined, {
      reason: "Clean up test page",
      sourceEntries: [`ledger:${sourceEntry}`],
    });
    expect(wiki.readNode("/projects/pitchfork/deploy.md")).toBeNull();
  });

  it("idempotently migrates deprecated YAML frontmatter keys on temp copies", () => {
    const dir = makeTempDir();
    const wikiDir = path.join(dir, "wiki");
    fs.mkdirSync(path.join(wikiDir, "projects"), { recursive: true });
    const legacy = `---
title: Legacy Note
summary: Old node with dead metadata keys.
approval_policy: supervisor-auto
involvement: check-in
expires_at: 2027-01-01
provider: pi
model: test-model
host: local
mounts:
  - /root.md
sources:
  - ledger:ent_0123456789ABCDEF0123456789
  - thread:thr_0123456789ABCDEF0123456789
---

## Rules
- Keep body intact.
`;
    const filePath = path.join(wikiDir, "projects", "legacy.md");
    fs.writeFileSync(filePath, legacy, "utf8");

    const dry = migrateWikiFrontmatter(wikiDir, { dryRun: true });
    expect(dry.modified).toBe(1);
    expect(fs.readFileSync(filePath, "utf8")).toBe(legacy);

    const first = migrateWikiFrontmatter(wikiDir);
    expect(first.modified).toBe(1);
    expect(first.errors).toBe(0);
    const updated = fs.readFileSync(filePath, "utf8");
    expect(updated).toContain("title: Legacy Note");
    expect(updated).toContain("summary: Old node with dead metadata keys.");
    expect(updated).toContain("involvement: check-in");
    expect(updated).toContain("mounts:");
    expect(updated).toContain("  - /root.md");
    expect(updated).toContain("- Keep body intact.");
    expect(updated).not.toContain("sources:");
    expect(updated).not.toContain("approval_policy:");
    expect(updated).not.toContain("expires_at:");
    expect(updated).not.toContain("provider:");
    expect(updated).not.toContain("model:");
    expect(updated).not.toContain("host:");

    const second = migrateWikiFrontmatter(wikiDir);
    expect(second.modified).toBe(0);
    expect(second.skipped).toBe(1);
    expect(lintWikiNode("/projects/legacy.md", updated).ok).toBe(true);
  });

  it("checks broken markdown and backticked internal wiki links while ignoring external paths, placeholders, and code blocks", () => {
    const existingPaths = new Set([
      "/root.md",
      "/skills/wiki-maintenance.md",
      "/domains/existing.md",
      "/projects/alpha/index.md",
    ]);

    const content = `---
title: Link Audit
summary: Verifies internal wiki link diagnostics and exclusions.
---

## Rules
- Valid markdown link [Existing](/domains/existing.md) and valid backtick \`/projects/alpha/index.md\`.
- Self reference [Self](/projects/alpha/notes.md) and \`/projects/alpha/notes.md\`.
- External markdown link [Spec](/data/repos/repo/docs/spec.md) and [Skill](/home/example/.agents/skills/demo/SKILL.md).
- External backtick \`/Users/example/notes.md\` and \`/tmp/scratch.md\` and placeholder \`/projects/<slug>/index.md\` and \`/domains/...md\`.
- Broken markdown link [Gone](/skills/deleted-skill.md) and duplicate backtick \`/skills/deleted-skill.md\`.
- Broken backtick only \`/roles/retired-role.md\`.
- Non-wiki filename backtick \`/skills/demo/SKILL.md\` is skipped.
\`\`\`md
[Ignored](/skills/in-code-block.md)
\`/domains/in-code-block.md\`
\`\`\`
`;

    const result = lintWikiNode("/projects/alpha/notes.md", content, { existingPaths });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "broken_internal_link",
        line: 11,
        message: expect.stringContaining("/skills/deleted-skill.md"),
      }),
    ]);
    expect(result.warnings).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "broken_internal_link",
        line: 12,
        message: expect.stringContaining("/roles/retired-role.md"),
      }),
    ]);
  });

  it("handles tilde fences, inline-code markdown examples, placeholders, order-independent dedupe, and extra OS roots", () => {
    const existingPaths = new Set(["/root.md", "/skills/wiki-maintenance.md"]);

    const content = `---
title: Link Edge Cases
summary: Regression tests for CommonMark fences, inline examples, dedupe, and OS paths.
---

## Rules
- Backtick before markdown \`/skills/order-test.md\` should only emit the markdown error.
- Markdown later [Order](/skills/order-test.md) still errors cleanly.
- Inline code example \`[example](/projects/missing-example.md)\` and multi-tick \`\`[multi](/domains/missing-multi.md)\`\` are ignored.
- Placeholder markdown link [Project](/projects/<slug>/index.md) and [Ellipsis](/domains/...md) are ignored.
- Extra OS paths [Vol](/Volumes/test/x.md), [App](/Applications/Demo/README.md), [Lib](/Library/Docs/a.md), [Srv](/srv/notes/b.md), [Proc](/proc/doc.md), [Dev](/dev/doc.md) are ignored.
~~~md
[Ignored](/skills/in-tilde-block.md)
\`/domains/in-tilde-block.md\`
~~~
~~~~md
~~~
[Still ignored](/skills/in-nested-tilde.md)
~~~~
- Traversal link [Bad](/projects/../secret.md) is still caught.
`;

    const result = lintWikiNode("/projects/alpha/edges.md", content, { existingPaths });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "broken_internal_link",
        line: 8,
        message: expect.stringContaining("/skills/order-test.md"),
      }),
      expect.objectContaining({
        severity: "error",
        code: "invalid_internal_link",
        line: 20,
        message: expect.stringContaining("/projects/../secret.md"),
      }),
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("ignores headings inside tilde/nested-backtick fences and masks multiline inline code spans", () => {
    const existingPaths = new Set(["/root.md", "/skills/wiki-maintenance.md"]);

    const fencedHeadings = `---
title: Fenced Headings
summary: Ensures parser and linter share CommonMark fence handling.
---

## Rules
- Keep examples intact.
~~~md
## Not a real section
# Not an H1
[Ignored](/skills/missing-in-tilde.md)
~~~
\`\`\`\`md
\`\`\`
## Also not a section
\`\`\`
\`\`\`\`
`;
    const fenceResult = lintWikiNode("/projects/alpha/fences.md", fencedHeadings, {
      existingPaths,
    });
    expect(fenceResult.errors).toEqual([]);
    expect(fenceResult.warnings).toEqual([]);

    const multilineCode = `---
title: Multiline Code Span
summary: Ensures multiline inline code spans do not emit false broken link errors.
---

## Context
Start code \`first line
[Ignored](/skills/missing-in-multiline-span.md)
end code\`.

## Rules
- Unmatched \`backtick does not bleed

- [Still Caught](/skills/real-missing.md) with a later \`backtick.
`;
    const multilineResult = lintWikiNode("/projects/alpha/multiline.md", multilineCode, {
      existingPaths,
    });
    expect(multilineResult.ok).toBe(false);
    expect(multilineResult.errors).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "broken_internal_link",
        line: 14,
        message: expect.stringContaining("/skills/real-missing.md"),
      }),
    ]);
    expect(multilineResult.warnings).toEqual([]);
  });

  it("flushes prose blocks at list, heading, blockquote, and thematic break boundaries", () => {
    const existingPaths = new Set(["/root.md", "/skills/wiki-maintenance.md"]);

    const content = `---
title: Block Boundaries
summary: Prevents unmatched backticks from hiding broken links across adjacent blocks.
---

## Context
### Heading \`unmatched
[Heading Followup](/skills/after-heading.md) end\`

## Rules
- unmatched \`start
- [Missing](/skills/missing-next-bullet.md) end\`
- Valid multiline \`code
  [Ignored](/skills/inside-item-span.md)
  done\`
`;

    const result = lintWikiNode("/projects/alpha/blocks.md", content, { existingPaths });
    const linkErrors = result.errors.filter((e) => e.code === "broken_internal_link");
    expect(linkErrors).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "broken_internal_link",
        line: 8,
        message: expect.stringContaining("/skills/after-heading.md"),
      }),
      expect.objectContaining({
        severity: "error",
        code: "broken_internal_link",
        line: 12,
        message: expect.stringContaining("/skills/missing-next-bullet.md"),
      }),
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("allows flat bullets under ## Sensors and rejects prose or nested bullets", () => {
    const valid = `---
title: Service Alpha
summary: Runtime rules and live sensor pointers for Service Alpha.
---

## Sensors
- Health endpoint returns 200 with zero 5xx spikes.
- Daemon error log shows zero unhandled rejections.
`;
    const validResult = lintWikiNode("/projects/service-alpha/index.md", valid);
    expect(validResult.ok).toBe(true);
    expect(validResult.errors).toEqual([]);
    expect(validResult.warnings).toEqual([]);

    const invalid = `---
title: Service Alpha
summary: Invalid Sensors section formatting.
---

## Sensors
Check health manually every morning.
- Queue depth stays under 50
  - Sub-bullet disallowed
`;
    const invalidResult = lintWikiNode("/projects/service-alpha/index.md", invalid);
    expect(invalidResult.ok).toBe(false);
    const codes = new Set(invalidResult.errors.map((e) => e.code));
    expect(codes.has("expected_bullet")).toBe(true);
    expect(codes.has("nested_bullets")).toBe(true);
  });

  it("validates frontmatter mounts for exact paths, /dir/* globs, self-mounts, traversal, and existence", () => {
    expect(normalizeWikiMount("domains/ui/index.md")).toBe("/domains/ui/index.md");
    expect(normalizeWikiMount("domains/ui/*")).toBe("/domains/ui/*");
    expect(normalizeWikiMount("/domains/ui/sub/*")).toBe("/domains/ui/sub/*");
    for (const bad of [
      "",
      "/*",
      "/domains/**",
      "/domains/*.md",
      "/domains/*/index.md",
      "/domains/ui/*/",
      "/domains/../other/*",
      "/Domains/UI/*",
      "/domains/ui",
      "/domains\\ui/*",
      "/domains//ui/*",
    ]) {
      expect(isValidWikiMount(bad), `expected invalid mount: ${bad}`).toBe(false);
      expect(() => normalizeWikiMount(bad)).toThrow();
    }

    const existingPaths = new Set([
      "/root.md",
      "/domains/ui/index.md",
      "/domains/ui/craft.md",
      "/domains/writing/index.md",
    ]);

    const validBlock = `---
title: App UI
summary: UI project rules inheriting shared domain chapters.
mounts:
  - /domains/ui/*
  - domains/writing/index.md
---

## Rules
- Keep UI crisp.
`;
    const blockLint = lintWikiNode("/projects/app/index.md", validBlock, { existingPaths });
    expect(blockLint.ok).toBe(true);
    expect(blockLint.errors).toEqual([]);
    expect(blockLint.warnings).toEqual([]);

    const validInline = `---
title: App Inline
summary: Inline mounts list syntax check.
mounts: [/domains/ui/index.md, /domains/ui/*]
---

## Rules
- Inline array works.
`;
    const inlineLint = lintWikiNode("/projects/app/inline.md", validInline, { existingPaths });
    expect(inlineLint.ok).toBe(true);
    expect(inlineLint.warnings).toEqual([]);

    const scalarMounts = `---
title: Scalar Mounts
summary: Rejects non-list mounts value.
mounts: /domains/ui/*
---

## Rules
- Bad scalar.
`;
    expect(lintWikiNode("/projects/app/scalar.md", scalarMounts).errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid_mounts" })]),
    );

    const selfAndBroken = `---
title: Self And Broken
summary: Rejects self mounts, missing targets, empty globs, and traversal.
mounts:
  - /domains/ui/index.md
  - /domains/ui/*
  - /domains/missing.md
  - /domains/empty/*
  - /domains/../secret/*
  - /domains/ui/craft.md
  - domains/ui/craft.md
---

## Rules
- Should fail lint.
`;
    const badLint = lintWikiNode("/domains/ui/index.md", selfAndBroken, { existingPaths });
    expect(badLint.ok).toBe(false);
    const errorCodes = badLint.errors.map((e) => e.code);
    expect(errorCodes.filter((c) => c === "self_mount")).toHaveLength(2);
    expect(errorCodes.filter((c) => c === "broken_mount")).toHaveLength(2);
    expect(errorCodes.filter((c) => c === "invalid_mount_path")).toHaveLength(1);
    expect(badLint.warnings).toEqual([
      expect.objectContaining({
        code: "duplicate_mount",
        message: expect.stringContaining("craft"),
      }),
    ]);

    // Without existingPaths, valid formats still pass while self-mount/format rules stay enforced.
    const noStoreLint = lintWikiNode(
      "/projects/app/index.md",
      `---
title: Portable Draft
summary: Valid mount target unchecked without store.
mounts:
  - /domains/future/*
  - /domains/future/index.md
---

## Rules
- Draft rule.
`,
    );
    expect(noStoreLint.ok).toBe(true);
  });

  it("resolves exact, glob, transitive, and cyclic mounts deterministically without duplicates", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const src = [`ledger:${newEntryId()}`];

    wiki.applyCommit(
      "upsert",
      "/domains/writing/index.md",
      `---
title: Writing Domain
summary: Shared plain prose rules.
---

## Rules
- Use short active sentences.
`,
      { reason: "Seed writing domain", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/ui/index.md",
      `---
title: UI Domain
summary: Shared UI rules.
involvement: check-in
mounts:
  - /domains/writing/index.md
---

## Rules
- Shared UI rule.
`,
      { reason: "Seed UI domain", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/ui/layout.md",
      `---
title: UI Layout
summary: Layout rhythm rules.
---

## Rules
- Keep rhythm consistent.
`,
      { reason: "Seed UI layout", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/ui/nested/tables.md",
      `---
title: UI Tables
summary: Nested table density rules.
---

## Rules
- Keep tables scannable.
`,
      { reason: "Seed UI nested tables", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/writing/index.md",
      `---
title: Writing Domain
summary: Shared plain prose rules.
mounts:
  - /domains/ui/*
---

## Rules
- Use short active sentences.
`,
      { reason: "Add intentional cycle back to UI", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/demo/index.md",
      `---
title: Demo App
summary: Demo project auto-mounting UI domain.
involvement: hands-off
mounts:
  - /domains/ui/*
  - /domains/ui/layout.md
---

## Rules
- Demo project rule.
`,
      { reason: "Seed demo project", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/demo/screens.md",
      `---
title: Demo Screens
summary: Child page inheriting ancestor project mounts.
---

## Rules
- Screen-specific rule.
`,
      { reason: "Seed demo screens", sourceEntries: src },
    );

    const expectedPaths = [
      "/root.md",
      "/domains/engineering.md",
      "/domains/writing-style.md",
      "/domains/ui/index.md",
      "/domains/writing/index.md",
      "/domains/ui/layout.md",
      "/domains/ui/nested/tables.md",
      "/projects/demo/index.md",
      "/projects/demo/screens.md",
    ];

    const bundle = wiki.composeMountedNodes(["/projects/demo/screens.md"]);
    expect(bundle.nodes.map((n) => n.path)).toEqual(expectedPaths);
    // Auto-mounted `check-in` domain tightens project's `hands-off` involvement.
    expect(bundle.effectiveInvolvement).toBe("check-in");

    // readChain (used by wiki_read inherit=true paths) matches composeMountedNodes deterministically.
    expect(wiki.readChain("/projects/demo/screens.md").map((n) => n.path)).toEqual(expectedPaths);
    expect(bundle.formattedPrompt).toContain("<!-- wiki:/domains/ui/index.md -->");
    expect(bundle.formattedPrompt).toContain("<!-- wiki:/domains/ui/nested/tables.md -->");
    expect(bundle.formattedPrompt).toContain("<!-- wiki:/domains/writing/index.md -->");

    // Calling in reverse order with redundant inputs produces the exact same deduplicated order.
    const reordered = wiki.composeMountedNodes([
      "/domains/writing/index.md",
      "/projects/demo/screens.md",
      "/domains/ui/layout.md",
    ]);
    expect(reordered.nodes.map((n) => n.path)).toEqual(expectedPaths);

    // Invalid mount written directly to disk is ignored safely during hydration.
    const badPath = path.join(wiki.repoDir, "projects", "demo", "legacy-bad.md");
    fs.writeFileSync(
      badPath,
      `---
title: Legacy Bad Mount
summary: File edited outside linter.
mounts:
  - /domains/../escape/*
  - /domains/writing/index.md
---

## Rules
- Still hydrates valid mounts.
`,
      "utf8",
    );
    const partial = wiki.composeMountedNodes(["/projects/demo/legacy-bad.md"]);
    expect(partial.nodes.map((n) => n.path)).toContain("/domains/writing/index.md");
    expect(partial.nodes.map((n) => n.path)).toContain("/domains/ui/layout.md");
  });

  it("never lets auto-mounted pages downgrade involvement (only tighten)", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const src = [`ledger:${newEntryId()}`];

    wiki.applyCommit(
      "upsert",
      "/domains/z.md",
      `---
title: Relaxed Domain
summary: Hands-off shared rules.
involvement: hands-off
---

## Rules
- Relaxed rule.
`,
      { reason: "Seed relaxed domain", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/strict.md",
      `---
title: Strict Domain
summary: Deep-pair shared rules.
involvement: deep-pair
---

## Rules
- Strict rule.
`,
      { reason: "Seed strict domain", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/a.md",
      `---
title: Checked Domain
summary: Check-in domain mounting a hands-off domain.
involvement: check-in
mounts:
  - /domains/z.md
---

## Rules
- Checked rule.
`,
      { reason: "Seed check-in domain mounting hands-off", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/b.md",
      `---
title: Tightened Domain
summary: Check-in domain mounting a deep-pair domain.
involvement: check-in
mounts:
  - /domains/strict.md
---

## Rules
- Tightened rule.
`,
      { reason: "Seed check-in domain mounting deep-pair", sourceEntries: src },
    );

    const preserved = wiki.composeMountedNodes(["/domains/a.md"]);
    expect(preserved.nodes.map((n) => n.path)).toContain("/domains/z.md");
    expect(preserved.effectiveInvolvement).toBe("check-in");

    const tightened = wiki.composeMountedNodes(["/domains/b.md"]);
    expect(tightened.nodes.map((n) => n.path)).toContain("/domains/strict.md");
    expect(tightened.effectiveInvolvement).toBe("deep-pair");
  });

  it("rejects filesystem symlinks escaping the wiki root on reads and mounts", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const externalSecret = path.join(dir, "external-secret.md");
    fs.writeFileSync(
      externalSecret,
      `---
title: External Secret
summary: Must never be read.
---

## Rules
- TOP_SECRET_CANARY
`,
      "utf8",
    );

    const domainsDir = path.join(wiki.repoDir, "domains");
    fs.mkdirSync(domainsDir, { recursive: true });
    fs.symlinkSync(externalSecret, path.join(domainsDir, "escape.md"));

    expect(() => wiki.readRaw("/domains/escape.md")).toThrow(/symlink/i);
    expect(() => wiki.readNode("/domains/escape.md")).toThrow(/symlink/i);

    const linkerPath = path.join(wiki.repoDir, "projects", "link-test.md");
    fs.mkdirSync(path.dirname(linkerPath), { recursive: true });
    fs.writeFileSync(
      linkerPath,
      `---
title: Linker
summary: Points at a symlinked external file.
mounts:
  - /domains/escape.md
---

## Rules
- Should reject symlink.
`,
      "utf8",
    );
    expect(() => wiki.composeMountedNodes(["/projects/link-test.md"])).toThrow(/symlink/i);

    // Symlinked intermediate directory must also be rejected.
    const externalDir = path.join(dir, "external-dir");
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, "nested.md"), "secret\n", "utf8");
    fs.symlinkSync(externalDir, path.join(domainsDir, "linkdir"));
    expect(() => wiki.readRaw("/domains/linkdir/nested.md")).toThrow(/symlink/i);
  });

  it("bounds transitive mount depth and total mounted node count cleanly", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const src = [`ledger:${newEntryId()}`];

    // Deep chain of 60 pages: commit in reverse order so each exact mount target exists.
    for (let i = 59; i >= 0; i--) {
      const mountBlock = i < 59 ? `mounts:\n  - /domains/chain-${i + 1}.md\n` : "";
      wiki.applyCommit(
        "upsert",
        `/domains/chain-${i}.md`,
        `---
title: Chain ${i}
summary: Transitive chain node ${i}.
${mountBlock}---

## Rules
- Node ${i}.
`,
        { reason: `Seed chain-${i}`, sourceEntries: src },
      );
    }

    const deepBundle = wiki.composeMountedNodes(["/domains/chain-0.md"]);
    const chainNodes = deepBundle.nodes.filter((n) => n.path.startsWith("/domains/chain-"));
    // depth 0 (chain-0) through depth MAX_MOUNT_DEPTH (chain-4).
    expect(chainNodes).toHaveLength(MAX_MOUNT_DEPTH + 1);
    expect(chainNodes.map((n) => n.path)).toEqual([
      "/domains/chain-0.md",
      "/domains/chain-1.md",
      "/domains/chain-2.md",
      "/domains/chain-3.md",
      "/domains/chain-4.md",
    ]);

    // Wide glob fan-out of 60 pages stays capped at MAX_MOUNTED_NODES.
    for (let i = 0; i < 60; i++) {
      wiki.applyCommit(
        "upsert",
        `/skills/fan-${i}.md`,
        `---
title: Fan ${i}
summary: Fan-out node ${i}.
---

## Rules
- Fan ${i}.
`,
        { reason: `Seed fan-${i}`, sourceEntries: src },
      );
    }
    wiki.applyCommit(
      "upsert",
      "/projects/wide/index.md",
      `---
title: Wide Project
summary: Mounts a huge directory.
mounts:
  - /skills/*
---

## Rules
- Wide rule.
`,
      { reason: "Seed wide project", sourceEntries: src },
    );

    const wideBundle = wiki.composeMountedNodes(["/projects/wide/index.md"]);
    expect(wideBundle.nodes.length).toBe(MAX_MOUNTED_NODES);
    expect(wideBundle.nodes.map((n) => n.path)).toContain("/projects/wide/index.md");
  });

  it("blocks deleting nodes that would leave dangling exact or glob mounts", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const src = [`ledger:${newEntryId()}`];

    wiki.applyCommit(
      "upsert",
      "/domains/exact/target.md",
      `---
title: Exact Target
summary: Mounted directly.
---

## Rules
- Keep me.
`,
      { reason: "Seed exact target", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/solo/only.md",
      `---
title: Solo Node
summary: Only node under glob.
---

## Rules
- Only match.
`,
      { reason: "Seed solo node", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/pair/one.md",
      `---
title: Pair One
summary: First node under glob.
---

## Rules
- One.
`,
      { reason: "Seed pair one", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/pair/two.md",
      `---
title: Pair Two
summary: Second node under glob.
---

## Rules
- Two.
`,
      { reason: "Seed pair two", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/consumer/index.md",
      `---
title: Consumer
summary: Mounts exact, solo glob, and pair glob.
mounts:
  - /domains/exact/target.md
  - /domains/solo/*
  - /domains/pair/*
---

## Rules
- Consumes domains.
`,
      { reason: "Seed consumer", sourceEntries: src },
    );

    const exactDelete = wiki.previewProposal("delete", "/domains/exact/target.md", undefined);
    expect(exactDelete.ok).toBe(false);
    expect(exactDelete.lint.errors).toEqual([
      expect.objectContaining({
        code: "dangling_mount",
        message: expect.stringContaining("/projects/consumer/index.md"),
      }),
    ]);

    const soloDelete = wiki.previewProposal("delete", "/domains/solo/only.md", undefined);
    expect(soloDelete.ok).toBe(false);
    expect(soloDelete.lint.errors).toEqual([
      expect.objectContaining({
        code: "dangling_mount",
        message: expect.stringContaining("/domains/solo/*"),
      }),
    ]);

    // Deleting one node when another valid match remains under the glob is allowed.
    const pairDelete = wiki.previewProposal("delete", "/domains/pair/one.md", undefined);
    expect(pairDelete.ok).toBe(true);
  });

  it("skips malformed filenames under glob mounts gracefully instead of crashing hydration", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const src = [`ledger:${newEntryId()}`];

    wiki.applyCommit(
      "upsert",
      "/big/good.md",
      `---
title: Good Node
summary: Valid node in glob directory.
---

## Rules
- Valid rule.
`,
      { reason: "Seed valid node", sourceEntries: src },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/glob-safe/index.md",
      `---
title: Glob Safe
summary: Mounts directory containing a malformed filename.
mounts:
  - /big/*
---

## Rules
- Safe hydration.
`,
      { reason: "Seed glob-safe project", sourceEntries: src },
    );

    // Stray uppercase filename written directly on disk outside linter.
    fs.writeFileSync(path.join(wiki.repoDir, "big", "Bad.md"), "# Not valid\n", "utf8");

    expect(wiki.listPaths()).not.toContain("/big/Bad.md");
    expect(wiki.buildTreeMap().map((entry) => entry.path)).toEqual(
      expect.arrayContaining(["/big/good.md", "/projects/glob-safe/index.md"]),
    );
    expect(wiki.buildTreeMap().map((entry) => entry.path)).not.toContain("/big/Bad.md");

    const bundle = wiki.composeMountedNodes(["/projects/glob-safe/index.md"]);
    const paths = bundle.nodes.map((n) => n.path);
    expect(paths).toContain("/big/good.md");
    expect(paths).not.toContain("/big/Bad.md");
    expect(paths).toContain("/projects/glob-safe/index.md");
  });

  it("preserves pre-existing files in uninitialized or unborn wiki directories without overwriting", () => {
    // 1. Populated non-Git directory
    const nonGitDir = makeTempDir();
    const customRoot =
      "---\ntitle: User Root\nsummary: Do not overwrite me.\n---\n\n## Rules\n- Keep my rules.\n";
    fs.writeFileSync(path.join(nonGitDir, "root.md"), customRoot, "utf8");
    const nonGitWiki = new GitWikiStore(nonGitDir);
    expect(nonGitWiki.readRaw("/root.md")).toBe(customRoot);
    // Missing starter nodes were still seeded cleanly alongside the untouched user file.
    expect(nonGitWiki.readRaw("/roles/worker.md")).not.toBeNull();

    // 2. Unborn Git repo (git init with zero commits and pre-existing root.md)
    const unbornDir = makeTempDir();
    execFileSync("git", ["init", "-b", "main"], { cwd: unbornDir, stdio: "ignore" });
    fs.writeFileSync(path.join(unbornDir, "root.md"), customRoot, "utf8");
    const unbornWiki = new GitWikiStore(unbornDir);
    expect(unbornWiki.readRaw("/root.md")).toBe(customRoot);
    expect(unbornWiki.readRaw("/roles/worker.md")).not.toBeNull();

    // 3. Existing repo with commits whose HEAD is broken/corrupt MUST throw instead of bootstrapping
    const corruptDir = makeTempDir();
    const initial = new GitWikiStore(corruptDir);
    const beforeHead = execFileSync("git", ["rev-parse", "refs/heads/main"], {
      cwd: corruptDir,
      encoding: "utf8",
    }).trim();
    expect(beforeHead).toMatch(/^[0-9a-f]{40}$/);
    // Point HEAD to a nonexistent branch while refs/heads/main still holds commits.
    fs.writeFileSync(path.join(corruptDir, ".git", "HEAD"), "ref: refs/heads/missing-head\n");
    expect(() => new GitWikiStore(corruptDir)).toThrow();
    // Corrupt HEAD directly with garbage bytes.
    fs.writeFileSync(path.join(corruptDir, ".git", "HEAD"), "not-a-valid-ref\n");
    expect(() => new GitWikiStore(corruptDir)).toThrow();
    expect(initial.repoDir).toBe(path.resolve(corruptDir));
  });

  it("commits strictly seeded paths in ensureMissingNodes and ensureRootMounts without touching unrelated staged files", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));

    // Stage an unrelated user file in the Git index before calling upgrade helpers.
    const stagedRel = "projects/user-wip.md";
    const stagedAbs = path.join(wiki.repoDir, stagedRel);
    fs.mkdirSync(path.dirname(stagedAbs), { recursive: true });
    fs.writeFileSync(
      stagedAbs,
      "---\ntitle: WIP\nsummary: Uncommitted work.\n---\n\n## Rules\n- Draft.\n",
      "utf8",
    );
    execFileSync("git", ["add", "--", stagedRel], { cwd: wiki.repoDir, stdio: "ignore" });

    const created = wiki.ensureMissingNodes(
      [
        {
          path: "/domains/extra.md",
          content: "---\ntitle: Extra\nsummary: Extra domain.\n---\n\n## Rules\n- Keep.\n",
        },
      ],
      "Seed extra domain",
      { skipPreviouslyDeleted: true },
    );
    expect(created).toEqual(["/domains/extra.md"]);
    const lastFiles = execFileSync("git", ["show", "--name-only", "--pretty=", "HEAD"], {
      cwd: wiki.repoDir,
      encoding: "utf8",
    })
      .trim()
      .split("\n");
    expect(lastFiles).toEqual(["domains/extra.md"]);

    const mounted = wiki.ensureRootMounts(["/domains/extra.md"], "Mount extra domain");
    expect(mounted).toBe(true);
    const mountFiles = execFileSync("git", ["show", "--name-only", "--pretty=", "HEAD"], {
      cwd: wiki.repoDir,
      encoding: "utf8",
    })
      .trim()
      .split("\n");
    expect(mountFiles).toEqual(["root.md"]);

    // Unrelated staged file MUST still be staged and uncommitted!
    const stagedAfter = execFileSync("git", ["diff", "--cached", "--name-only"], {
      cwd: wiki.repoDir,
      encoding: "utf8",
    }).trim();
    expect(stagedAfter).toBe(stagedRel);
  });

  it("ensureRootMounts handles missing, block, inline, and glob mounts safely", () => {
    const dir = makeTempDir();
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    wiki.applyCommit(
      "upsert",
      "/domains/one.md",
      "---\ntitle: One\nsummary: One.\n---\n\n## Rules\n- One.\n",
      { reason: "Add one", sourceEntries: ["system:test"] },
    );
    wiki.applyCommit(
      "upsert",
      "/domains/two.md",
      "---\ntitle: Two\nsummary: Two.\n---\n\n## Rules\n- Two.\n",
      { reason: "Add two", sourceEntries: ["system:test"] },
    );

    // Inline mounts list
    wiki.applyCommit(
      "upsert",
      "/root.md",
      "---\ntitle: Root\nsummary: Custom.\nmounts: [/domains/one.md]\n---\n\n## Rules\n- Custom body.\n",
      { reason: "Inline mounts", sourceEntries: ["system:test"] },
    );
    expect(wiki.ensureRootMounts(["/domains/one.md", "/domains/two.md"])).toBe(true);
    const rootAfter = wiki.readNode("/root.md")!;
    expect(rootAfter.frontmatter.mounts).toEqual(["/domains/one.md", "/domains/two.md"]);
    expect(rootAfter.raw).toContain("Custom body.");

    // Glob mount already covers new domain -> no-op
    wiki.applyCommit(
      "upsert",
      "/root.md",
      "---\ntitle: Root\nsummary: Custom.\nmounts:\n  - /domains/*\n---\n\n## Rules\n- Custom body.\n",
      { reason: "Glob mount", sourceEntries: ["system:test"] },
    );
    expect(wiki.ensureRootMounts(["/domains/one.md"])).toBe(false);

    // No mounts key yet
    wiki.applyCommit(
      "upsert",
      "/root.md",
      "---\ntitle: Root\nsummary: Custom.\n---\n\n## Rules\n- Custom body.\n",
      { reason: "No mounts", sourceEntries: ["system:test"] },
    );
    expect(wiki.ensureRootMounts(["/domains/one.md"])).toBe(true);
    expect(wiki.readNode("/root.md")!.frontmatter.mounts).toEqual(["/domains/one.md"]);
  });
});
