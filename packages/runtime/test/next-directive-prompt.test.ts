import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSystemInstructions,
  formatBlockingInboxPrompt,
  NEXT_DIRECTIVE_INSTRUCTION,
  RICH_CHAT_FORMATTING_INSTRUCTION,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function createTempWiki(): GitWikiStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-next-prompt-"));
  tempDirs.push(dir);
  return new GitWikiStore(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("next directive prompt injection", () => {
  it("defaults agentReplies.nextRow to true in resolveRuntimeConfig", () => {
    expect(resolveRuntimeConfig({ defaultProvider: "pi" }).agentReplies.nextRow).toBe(true);
    expect(
      resolveRuntimeConfig({ defaultProvider: "pi", agentReplies: { nextRow: false } }).agentReplies
        .nextRow,
    ).toBe(false);
  });

  it("includes ::next instruction for Main by default and omits when disabled", () => {
    const wiki = createTempWiki();

    const enabledDefault = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    });
    expect(enabledDefault.instructions).toContain(NEXT_DIRECTIVE_INSTRUCTION);

    const enabledExplicit = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
      nextRow: true,
    });
    expect(enabledExplicit.instructions).toContain(NEXT_DIRECTIVE_INSTRUCTION);

    const disabled = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
      nextRow: false,
    });
    expect(disabled.instructions).not.toContain(NEXT_DIRECTIVE_INSTRUCTION);
    expect(disabled.instructions).toContain(RICH_CHAT_FORMATTING_INSTRUCTION);
  });

  it("includes ::next instruction for interactive Branches when enabled and omits for workers or reflections", () => {
    const wiki = createTempWiki();

    const branchOn = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTBRANCH00000000000000" as never,
      role: "supervisor",
      wikiPaths: ["/root.md"],
      interactive: true,
      nextRow: true,
    });
    expect(branchOn.instructions).toContain(NEXT_DIRECTIVE_INSTRUCTION);
    expect(branchOn.instructions).toContain(RICH_CHAT_FORMATTING_INSTRUCTION);

    const branchOff = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTBRANCH00000000000000" as never,
      role: "supervisor",
      wikiPaths: ["/root.md"],
      interactive: true,
      nextRow: false,
    });
    expect(branchOff.instructions).not.toContain(NEXT_DIRECTIVE_INSTRUCTION);
    expect(branchOff.instructions).toContain(RICH_CHAT_FORMATTING_INSTRUCTION);

    const worker = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTWORKER00000000000000" as never,
      role: "worker",
      wikiPaths: ["/root.md"],
      nextRow: true,
    });
    expect(worker.instructions).not.toContain(NEXT_DIRECTIVE_INSTRUCTION);
    expect(worker.instructions).not.toContain(RICH_CHAT_FORMATTING_INSTRUCTION);

    const reflection = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
      readOnlyReflection: true,
      nextRow: true,
    });
    expect(reflection.instructions).not.toContain(NEXT_DIRECTIVE_INSTRUCTION);
    expect(reflection.instructions).not.toContain(RICH_CHAT_FORMATTING_INSTRUCTION);
  });

  it("keeps ::next concise, retires ::next{reply}/{do}, and reserves btw for reversible UX/product calls", () => {
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("Omit `::next` on most turns");
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("Tier-1 reversible UX, product, or design calls");
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("Never use `::next{reply}` or `::next{do}`");
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("::ask{");
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("ask_human");
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("-> Alt 1 ; Alt 2");
    expect(NEXT_DIRECTIVE_INSTRUCTION).toContain("verbose RFCs");
  });

  it("enforces plain conversational prose, single ::visual card cap, and ::silent wakeups", () => {
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("sharp, calm collaborator in plain prose");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("Never open with an all-bold headline");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain(
      "Do not append `<details>` changelogs by default",
    );
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("commit SHAs");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("attention IDs (`att_...`)");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).not.toContain("inbox IDs");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("PIDs");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("byte counts");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("passing test counts");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("at most one compact `::visual` card");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain("`::silent`");
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).toContain('`::silent{reason="brief reason"}`');
    expect(RICH_CHAT_FORMATTING_INSTRUCTION).not.toContain("<silent/>");
  });

  it("aligns Main, supervisor, worker, and reviewer prompts with the Attention Queue contract and zero retired tools", () => {
    const wiki = createTempWiki();

    const main = buildSystemInstructions(wiki, {
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(main).toContain("unified Attention Queue");
    expect(main).toContain("Attention Dock");
    expect(main).toContain("`decision`, `notice`, `approval`, `secret`");
    expect(main).toContain("::ask{");
    expect(main).toContain("ask_human");
    expect(main).toContain("`::silent`");
    expect(main).toContain("`notify_send`");
    expect(main).toContain("`secrets_list`");
    expect(main).not.toContain("<silent/>");

    const supervisor = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTSUP0000000000000000" as never,
      role: "supervisor",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(supervisor).toContain("`ask_human`");
    expect(supervisor).toContain("`topic_id`");

    const worker = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTWORKER00000000000000" as never,
      role: "worker",
      wikiPaths: ["/root.md"],
    }).instructions;
    expect(worker).toContain("call `ask_human`");
    expect(worker).toContain("open questions, blockers, or required secrets in your final summary");

    const reviewer = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTREV00000000000000000" as never,
      role: "reviewer",
      wikiPaths: ["/root.md"],
    }).instructions;

    for (const instructions of [main, supervisor, worker, reviewer]) {
      expect(instructions).not.toMatch(/\btasks_[a-z_*]*/);
      expect(instructions).not.toMatch(/\binbox_[a-z_*]*/);
      expect(instructions).not.toMatch(/\balerts_[a-z_*]*/);
      expect(instructions).not.toContain("monologue_escalate");
      expect(instructions).not.toContain("secrets_request");
      expect(instructions).not.toContain("inbox IDs");
      expect(instructions).not.toContain("global task pool");
    }

    const attentionPrompt = formatBlockingInboxPrompt([]);
    expect(attentionPrompt).toContain("Attention presentation");
    expect(attentionPrompt).not.toContain("Inbox presentation");
  });

  it("asks workers and supervisors to report unprompted taste/design decisions in their final message", () => {
    const wiki = createTempWiki();

    const worker = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTWORKER00000000000000" as never,
      role: "worker",
      wikiPaths: ["/root.md"],
    });
    expect(worker.instructions).toContain(
      "briefly note any meaningful unprompted taste or design decisions you made, plus the alternatives considered",
    );

    const supervisor = buildSystemInstructions(wiki, {
      ownerId: "thr_01TESTSUP0000000000000000" as never,
      role: "supervisor",
      wikiPaths: ["/root.md"],
    });
    expect(supervisor.instructions).toContain(
      "briefly note any meaningful unprompted taste or design decisions",
    );
  });
});
