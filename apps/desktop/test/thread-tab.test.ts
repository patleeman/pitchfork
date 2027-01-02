import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { data, turnsStore } from "../src/lib/app";
import type { ThreadEvent, ThreadRecord } from "../src/lib/types";
import {
  buildThreadTranscriptItems,
  formatTellMainDraft,
  formatThreadStatusLabel,
  formatToolDisplayName,
  isInteractiveBranch,
  isThreadRunning,
  isThreadSealed,
  parseForkRefSeq,
  ThreadTab,
  threadComposerPlaceholder,
} from "../src/tabs/ThreadTab";
import threadTabSrc from "../src/tabs/ThreadTab.tsx?raw";

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "thr_test",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "ledger#10",
    title: "Audit desktop layout",
    goal: "Keep worker tabs read-only",
    role: "worker",
    status: "active",
    host: "local",
    wikiCommit: "abc1234",
    wikiPaths: [],
    createdAt: "2026-12-27T12:00:00Z",
    updatedAt: "2026-12-27T12:01:00Z",
    ...overrides,
  };
}

afterEach(() => {
  data.set({ threads: {}, ledger: [], models: {}, status: null });
  turnsStore.set({ turns: {} });
});

describe("parseForkRefSeq", () => {
  it("parses ledger#seq, seq:N, ledger:N, #N, and plain numeric strings", () => {
    expect(parseForkRefSeq("ledger#845")).toBe(845);
    expect(parseForkRefSeq("seq:19065")).toBe(19065);
    expect(parseForkRefSeq("ledger:42")).toBe(42);
    expect(parseForkRefSeq("#7")).toBe(7);
    expect(parseForkRefSeq("128")).toBe(128);
    expect(parseForkRefSeq("  LEDGER#99  ")).toBe(99);
  });

  it("returns null for empty, zero, negative, or malformed refs", () => {
    expect(parseForkRefSeq(undefined)).toBeNull();
    expect(parseForkRefSeq("")).toBeNull();
    expect(parseForkRefSeq("   ")).toBeNull();
    expect(parseForkRefSeq("ledger#0")).toBeNull();
    expect(parseForkRefSeq("seq:-3")).toBeNull();
    expect(parseForkRefSeq("branch:abc")).toBeNull();
  });
});

describe("formatThreadStatusLabel", () => {
  it("formats canonical Pitchfork thread statuses into human labels", () => {
    expect(formatThreadStatusLabel("active")).toBe("active");
    expect(formatThreadStatusLabel("ready_to_land")).toBe("ready to land");
    expect(formatThreadStatusLabel("waiting_approval")).toBe("waiting approval");
    expect(formatThreadStatusLabel("waiting_human")).toBe("waiting human");
    expect(formatThreadStatusLabel("waiting_children")).toBe("waiting children");
    expect(formatThreadStatusLabel("landed")).toBe("landed");
    expect(formatThreadStatusLabel("discarded")).toBe("discarded");
    expect(formatThreadStatusLabel("interrupted")).toBe("interrupted");
    expect(formatThreadStatusLabel("failed")).toBe("failed");
    expect(formatThreadStatusLabel("custom_state")).toBe("custom state");
  });
});

describe("formatToolDisplayName", () => {
  it("strips Pitchfork MCP prefixes cleanly", () => {
    expect(formatToolDisplayName("mcp_pitchfork_pitchfork_pages_create")).toBe("pages_create");
    expect(formatToolDisplayName("mcp_pitchfork_wiki_read")).toBe("wiki_read");
    expect(formatToolDisplayName("run_command")).toBe("run_command");
  });
});

describe("isThreadSealed", () => {
  const baseThread: ThreadRecord = {
    id: "thr_1",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "ledger#10",
    title: "Test worker",
    goal: "Check sealing",
    role: "worker",
    status: "active",
    host: "local",
    wikiCommit: "abc1234",
    wikiPaths: [],
    createdAt: "2026-12-26T12:00:00Z",
    updatedAt: "2026-12-26T12:01:00Z",
  };

  it("treats active, ready_to_land, and interrupted threads as open", () => {
    expect(isThreadSealed(baseThread)).toBe(false);
    expect(isThreadSealed({ ...baseThread, status: "ready_to_land" })).toBe(false);
    expect(isThreadSealed({ ...baseThread, status: "interrupted" })).toBe(false);
  });

  it("treats landed, discarded, failed, or sealedAt threads as sealed", () => {
    expect(isThreadSealed({ ...baseThread, status: "landed" })).toBe(true);
    expect(isThreadSealed({ ...baseThread, status: "discarded" })).toBe(true);
    expect(isThreadSealed({ ...baseThread, status: "failed" })).toBe(true);
    expect(isThreadSealed({ ...baseThread, sealedAt: "2026-12-26T12:05:00Z" })).toBe(true);
  });
});

describe("buildThreadTranscriptItems", () => {
  it("pairs tool calls with results, strips MCP prefixes, and orders by seq", () => {
    const events: ThreadEvent[] = [
      {
        seq: 3,
        ts: "2026-12-26T12:00:03Z",
        kind: "tool_result",
        callId: "c1",
        tool: "mcp_pitchfork_pitchfork_wiki_read",
        ok: true,
        summary: "Read /root.md",
        output: "# Root",
      },
      {
        seq: 1,
        ts: "2026-12-26T12:00:01Z",
        kind: "message",
        actor: "supervisor",
        text: "Check the wiki rules.",
      },
      {
        seq: 2,
        ts: "2026-12-26T12:00:02Z",
        kind: "tool_call",
        callId: "c1",
        tool: "mcp_pitchfork_pitchfork_wiki_read",
        input: { path: "/root.md" },
      },
      {
        seq: 4,
        ts: "2026-12-26T12:00:04Z",
        kind: "message",
        actor: "assistant",
        text: "Checked `/root.md`.",
      },
    ];

    const items = buildThreadTranscriptItems(events);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ kind: "message", actor: "supervisor" });
    expect(items[1]).toMatchObject({
      kind: "tool",
      tool: "wiki_read",
      status: "success",
      summary: "Read /root.md",
      input: { path: "/root.md" },
      output: "# Root",
    });
    expect(items[2]).toMatchObject({ kind: "message", actor: "assistant" });
  });

  it("renders orphan tool results and ignores blank thinking events", () => {
    const events: ThreadEvent[] = [
      { seq: 1, ts: "2026-12-26T12:00:01Z", kind: "thinking", text: "   " },
      {
        seq: 2,
        ts: "2026-12-26T12:00:02Z",
        kind: "tool_result",
        callId: "orphan",
        tool: "mcp_pitchfork_pitchfork_board_post",
        ok: false,
        summary: "Failed",
      },
      { seq: 3, ts: "2026-12-26T12:00:03Z", kind: "error", message: "Boom" },
    ];

    const items = buildThreadTranscriptItems(events);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "tool", tool: "board_post", status: "error" });
    expect(items[1]).toMatchObject({ kind: "error", message: "Boom" });
  });
});

describe("isInteractiveBranch & threadComposerPlaceholder", () => {
  it("distinguishes interactive branches from autonomous workers, reviewers, and supervisors", () => {
    expect(isInteractiveBranch({ interactive: true, role: "supervisor" })).toBe(true);
    expect(isInteractiveBranch({ interactive: true, role: "worker" })).toBe(true);
    expect(isInteractiveBranch({ interactive: false, role: "worker" })).toBe(false);
    expect(isInteractiveBranch({ interactive: false, role: "supervisor" })).toBe(false);
    expect(isInteractiveBranch({ role: "worker" })).toBe(false);
    expect(isInteractiveBranch({ role: "reviewer" })).toBe(false);
    expect(isInteractiveBranch({ role: "supervisor" })).toBe(false);
    expect(isInteractiveBranch(undefined)).toBe(false);
  });

  it("returns branch placeholder only for interactive branches and null for read-only workers", () => {
    expect(threadComposerPlaceholder({ interactive: true, role: "supervisor" })).toBe(
      "Message this branch…",
    );
    expect(threadComposerPlaceholder({ interactive: true, role: "worker" })).toBe(
      "Message this branch…",
    );
    expect(threadComposerPlaceholder({ interactive: false, role: "worker" })).toBeNull();
    expect(threadComposerPlaceholder({ interactive: false, role: "supervisor" })).toBeNull();
    expect(threadComposerPlaceholder({ role: "supervisor" })).toBeNull();
    expect(threadComposerPlaceholder({ role: "reviewer" })).toBeNull();
    expect(threadComposerPlaceholder(undefined)).toBeNull();
  });

  it("formats Tell Main pre-filled prompt with trailing space and detects running threads", () => {
    expect(formatTellMainDraft("Fix login")).toBe('About worker "Fix login": ');
    expect(formatTellMainDraft("  ")).toBe('About worker "this worker": ');
    expect(isThreadRunning(makeThread({ status: "active" }), false)).toBe(true);
    expect(isThreadRunning(makeThread({ status: "ready_to_land" }), true)).toBe(true);
    expect(isThreadRunning(makeThread({ status: "ready_to_land" }), false)).toBe(false);
    expect(isThreadRunning(makeThread({ status: "interrupted" }), false)).toBe(false);
    expect(isThreadRunning(makeThread({ status: "landed" }), true)).toBe(false);
  });
});

describe("ThreadTab two-species rendering (read-only Worker vs interactive Branch)", () => {
  it("renders active Worker and Supervisor tabs as read-only inspectors with Stop and Tell Main", () => {
    const worker = makeThread({ id: "thr_worker", role: "worker", status: "active" });
    const supervisor = makeThread({
      id: "thr_sup",
      role: "supervisor",
      interactive: false,
      title: "Coordinate desktop redesign",
      status: "active",
    });
    data.set({ threads: { [worker.id]: worker, [supervisor.id]: supervisor } });

    for (const thread of [worker, supervisor]) {
      const html = renderToStaticMarkup(createElement(ThreadTab, { threadId: thread.id }));
      expect(html).not.toContain("<textarea");
      expect(html).not.toContain(">Land<");
      expect(html).not.toContain("Message Worker");
      expect(html).toContain(">Steer<");
      expect(html).toContain(">Stop<");
      expect(html).toContain(">Discard<");
      expect(html).toContain(">Tell Main<");
      expect(html).toContain("lucide-cpu");
    }
  });

  it("hides Stop on non-running Worker/Reviewer tabs while keeping Tell Main and zero composer", () => {
    const ready = makeThread({ id: "thr_ready", role: "worker", status: "ready_to_land" });
    const landed = makeThread({ id: "thr_landed", role: "worker", status: "landed" });
    const failed = makeThread({ id: "thr_failed", role: "worker", status: "failed" });
    const reviewer = makeThread({
      id: "thr_rev",
      role: "reviewer",
      status: "waiting_approval",
    });
    data.set({
      threads: {
        [ready.id]: ready,
        [landed.id]: landed,
        [failed.id]: failed,
        [reviewer.id]: reviewer,
      },
    });

    for (const thread of [ready, landed, failed, reviewer]) {
      const html = renderToStaticMarkup(createElement(ThreadTab, { threadId: thread.id }));
      expect(html).not.toContain("<textarea");
      expect(html).not.toContain(">Stop<");
      expect(html).toContain(">Tell Main<");
      if (thread.status === "ready_to_land") {
        expect(html).toContain(">Land<");
        expect(html).toContain(">Discard<");
      } else {
        expect(html).not.toContain(">Land<");
      }
      if (thread.status === "landed" || thread.status === "failed") {
        expect(html).not.toContain(">Discard<");
      } else {
        expect(html).toContain(">Discard<");
      }
    }
  });

  it("shows Stop on a non-active Worker when a live turn is streaming", () => {
    const worker = makeThread({ id: "thr_live", role: "worker", status: "waiting_children" });
    data.set({ threads: { [worker.id]: worker } });
    turnsStore.set({
      turns: {
        [worker.id]: {
          turnId: "t1",
          ownerId: worker.id,
          provider: "local",
          startedAt: "2026-12-27T12:02:00Z",
          text: "Working…",
          thinking: "",
          tools: [],
        },
      },
    });

    const html = renderToStaticMarkup(createElement(ThreadTab, { threadId: worker.id }));
    expect(html).not.toContain("<textarea");
    expect(html).toContain(">Stop<");
    expect(html).toContain(">Tell Main<");
  });

  it("keeps full interactive composer strictly for human-created Branches", () => {
    const branch = makeThread({
      id: "thr_branch",
      role: "supervisor",
      interactive: true,
      title: "Explore caching options",
      status: "active",
    });
    const sealedBranch = makeThread({
      id: "thr_branch_sealed",
      role: "supervisor",
      interactive: true,
      status: "landed",
    });
    data.set({ threads: { [branch.id]: branch, [sealedBranch.id]: sealedBranch } });

    const activeHtml = renderToStaticMarkup(createElement(ThreadTab, { threadId: branch.id }));
    expect(activeHtml).toContain("<textarea");
    expect(activeHtml).toContain('placeholder="Message this branch…"');
    expect(activeHtml).toContain('aria-label="Message branch"');
    expect(activeHtml).toContain("lucide-git-branch");
    expect(activeHtml).not.toContain(">Tell Main<");
    expect(activeHtml).not.toContain("ff-only");
    expect(activeHtml).not.toContain(">Land<");
    expect(activeHtml).not.toContain(">Discard<");

    const sealedHtml = renderToStaticMarkup(
      createElement(ThreadTab, { threadId: sealedBranch.id }),
    );
    expect(sealedHtml).not.toContain("<textarea");
    expect(sealedHtml).not.toContain(">Tell Main<");
  });

  it("renders rich de-boxed Worker stats line in ThreadTab header and omits local host", () => {
    const worker = makeThread({
      id: "thr_stats_header",
      role: "supervisor",
      status: "landed",
      host: "local",
      forkRef: "ledger#10",
      createdAt: "2026-12-27T12:00:00Z",
      updatedAt: "2026-12-27T12:04:34Z",
      sealedAt: "2026-12-27T12:04:34Z",
    });
    data.set({
      threads: { [worker.id]: worker },
      ledger: [
        {
          seq: 10,
          id: "ent_10",
          actor: "assistant",
          createdAt: "2026-12-27T12:00:00Z",
          refs: [],
          kind: "thread_fork",
          threadId: worker.id,
          title: worker.title,
          goal: worker.goal,
          role: "supervisor",
          provider: "antigravity",
          model: "gemini-helium-high",
          host: "local",
        },
      ],
    });

    const html = renderToStaticMarkup(createElement(ThreadTab, { threadId: worker.id }));
    expect(html).toContain("data-worker-stats");
    expect(html).toContain("Supervisor");
    expect(html).toContain("Gemini Helium (High)");
    expect(html).toContain("antigravity");
    expect(html).toContain("4m 34s");
    expect(html).toContain("Forked at #10");
    expect(html).not.toContain(">local<");
    expect(html).not.toContain("border-l-");
  });

  it("wires status-scoped steer/land/discard controls in ThreadTab while keeping workers composer-free", () => {
    expect(threadTabSrc).toContain("ff-only");
    expect(threadTabSrc).toContain("landWorker");
    expect(threadTabSrc).toContain("discardWorker");
    expect(threadTabSrc).toContain("steerWorker");
    expect(threadTabSrc).not.toContain("Message Worker");
    expect(threadTabSrc).toContain("Tell Main");
    expect(threadTabSrc).toContain("draftMainComposer");
  });

  it("formats reflection JSON messages cleanly in ThreadTab and WorkerTranscriptPeek", () => {
    expect(threadTabSrc).toContain("formatReflectionMarkdown");
    expect(threadTabSrc).toContain("Raw JSON");
  });
});
