import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("dompurify", () => ({
  default: { sanitize: (html: string) => html },
}));

import transcriptSrc from "../src/components/Transcript.tsx?raw";
import { LiveTurnRow } from "../src/components/transcript/LiveTurnRow";
import { ConcurrentReplyAnchor } from "../src/components/transcript/shared";
import {
  activeTurnsForOwner,
  api,
  data,
  handleEvent,
  isOwnerStreaming,
  sendMessage,
  turnsStore,
  ui,
} from "../src/lib/app";

describe("Desktop multi-stream concurrent Main turns", () => {
  beforeEach(() => {
    turnsStore.set({ turns: {} });
    data.set({
      mode: "demo",
      branchId: null,
      ledger: [],
      latestSeq: 0,
      queue: {},
      attachments: {},
      notice: null,
    });
    ui.set({ replyTo: null, topicFilter: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    turnsStore.set({ turns: {} });
  });

  it("keeps separate delta streams per turnId and does not erase a sibling Main turn on turn_finished", async () => {
    handleEvent({
      type: "turn_started",
      ownerId: "main",
      turnId: "turn_primary",
      replyToEntryId: "ent_1",
      provider: "mock",
      startedAt: "2026-12-28T10:00:00.000Z",
    });
    handleEvent({
      type: "turn_started",
      ownerId: "main",
      turnId: "turn_fork",
      replyToEntryId: "ent_2",
      concurrentFork: true,
      provider: "mock",
      startedAt: "2026-12-28T10:00:01.000Z",
    });

    handleEvent({
      type: "text_delta",
      ownerId: "main",
      turnId: "turn_primary",
      text: "Primary ",
    });
    handleEvent({
      type: "text_delta",
      ownerId: "main",
      turnId: "turn_fork",
      concurrentFork: true,
      text: "Fork ",
    });
    handleEvent({
      type: "text_delta",
      ownerId: "main",
      turnId: "turn_primary",
      text: "stream.",
    });
    handleEvent({
      type: "text_delta",
      ownerId: "main",
      turnId: "turn_fork",
      concurrentFork: true,
      text: "reply.",
    });

    // Wait for the rAF / 16ms delta flush timer.
    await new Promise((r) => setTimeout(r, 40));

    const both = activeTurnsForOwner(turnsStore.get().turns, "main");
    expect(both).toHaveLength(2);
    expect(both[0]?.turnId).toBe("turn_primary");
    expect(both[0]?.text).toBe("Primary stream.");
    expect(both[0]?.concurrentFork).toBeUndefined();
    expect(both[1]?.turnId).toBe("turn_fork");
    expect(both[1]?.text).toBe("Fork reply.");
    expect(both[1]?.concurrentFork).toBe(true);
    expect(isOwnerStreaming(turnsStore.get().turns, "main")).toBe(true);

    // Assistant ledger_entry for the fork clears ONLY the fork's buffer.
    handleEvent({
      type: "ledger_entry",
      entry: {
        seq: 3,
        id: "ent_3",
        actor: "assistant",
        createdAt: "2026-12-28T10:00:02.000Z",
        refs: [{ target: "ent_2", relation: "replies_to" }],
        kind: "message",
        role: "assistant",
        text: "Fork reply.",
      },
    });
    expect(turnsStore.get().turns["turn_primary"]?.text).toBe("Primary stream.");
    expect(turnsStore.get().turns["turn_fork"]?.text).toBe("");

    // turn_finished for turn_fork removes ONLY turn_fork.
    handleEvent({
      type: "turn_finished",
      ownerId: "main",
      turnId: "turn_fork",
      concurrentFork: true,
      status: "completed",
    });

    const remaining = activeTurnsForOwner(turnsStore.get().turns, "main");
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.turnId).toBe("turn_primary");
    expect(remaining[0]?.text).toBe("Primary stream.");
    expect(isOwnerStreaming(turnsStore.get().turns, "main")).toBe(true);

    // Finishing primary clears streaming state completely.
    handleEvent({
      type: "turn_finished",
      ownerId: "main",
      turnId: "turn_primary",
      status: "completed",
    });
    expect(activeTurnsForOwner(turnsStore.get().turns, "main")).toHaveLength(0);
    expect(isOwnerStreaming(turnsStore.get().turns, "main")).toBe(false);
  });

  it("handles concurrent_forked sendMessage response without queueing or showing a queued notice", async () => {
    vi.spyOn(api(), "sendMessage").mockResolvedValue({
      accepted: true,
      action: "concurrent_forked",
      concurrentForked: true,
      turnId: "turn_fork_99",
    });
    ui.set({ replyTo: { entryId: "ent_1", snippet: "context" } });

    const ok = await sendMessage("Quick question while busy", "main");
    expect(ok).toBe(true);
    expect(data.get().queue.main ?? []).toHaveLength(0);
    expect(data.get().notice).toBeNull();
    expect(ui.get().replyTo).toBeNull();
  });

  it("renders ConcurrentReplyAnchor as a subtle inline reply-tether chip without a card border", () => {
    const html = renderToStaticMarkup(
      createElement(ConcurrentReplyAnchor, {
        replyToSeq: 42,
        snippet: "Can you check the scroll anchor math?",
        onJumpTarget: () => undefined,
      }),
    );

    expect(html).toContain("<button");
    expect(html).toContain('data-concurrent-anchor=""');
    expect(html).toContain('title="Jump to message #42"');
    expect(html).toContain(
      'aria-label="Jump to message #42: Can you check the scroll anchor math?"',
    );
    expect(html).toContain("↳");
    expect(html).toContain("#42");
    expect(html).toContain("Can you check the scroll anchor math?");
    expect(html).toContain("inline-flex");
    expect(html).not.toContain("border ");
    expect(html).not.toContain("border-border-seam");
    expect(html).not.toContain("· live");

    const liveHtml = renderToStaticMarkup(
      createElement(ConcurrentReplyAnchor, {
        replyToSeq: 42,
        snippet: "Can you check the scroll anchor math?",
        live: true,
        onJumpTarget: () => undefined,
      }),
    );
    expect(liveHtml).toContain("· live");
    expect(liveHtml).not.toContain("· live reply");
  });

  it("renders live concurrent LiveTurnRow unboxed with data-concurrent-reply and px-2 prose", () => {
    data.set({
      ledger: [
        {
          seq: 1,
          id: "ent_1",
          actor: "human",
          createdAt: "2026-12-28T10:00:00.000Z",
          refs: [],
          kind: "message",
          role: "human",
          text: "First question about routing.",
        },
        {
          seq: 2,
          id: "ent_2",
          actor: "human",
          createdAt: "2026-12-28T10:00:01.000Z",
          refs: [],
          kind: "message",
          role: "human",
          text: "Second quick question.",
        },
      ],
    });
    turnsStore.set({
      turns: {
        turn_fork: {
          ownerId: "main",
          turnId: "turn_fork",
          replyToEntryId: "ent_1",
          concurrentFork: true,
          provider: "mock",
          startedAt: "2026-12-28T10:00:02.000Z",
          text: "Streaming unboxed reply.",
          thinking: "",
          tools: [],
        },
      },
    });

    const html = renderToStaticMarkup(
      createElement(LiveTurnRow, {
        ownerId: "main",
        turnId: "turn_fork",
        onStreamGrow: () => undefined,
        onJumpQuote: () => undefined,
      }),
    );

    expect(html).toContain('data-concurrent-reply="1"');
    expect(html).toContain('data-concurrent-anchor=""');
    expect(html).toContain("#1");
    expect(html).toContain("First question about routing.");
    expect(html).toContain("· live");
    expect(html).toContain("px-2 pt-1");
    expect(html).toContain("Streaming unboxed reply.");
    expect(html).not.toContain("border-border-seam/70");
    expect(html).not.toContain("bg-surface-recessed/50");
    expect(html).not.toContain("rounded-lg border");
  });

  it("keeps settled concurrent assistant messages unboxed in Transcript.tsx while keeping data-concurrent-reply", () => {
    const start = transcriptSrc.indexOf('case "assistant": {');
    const end = transcriptSrc.indexOf(
      "return (",
      transcriptSrc.indexOf("AssistantMessageContent", start),
    );
    expect(start).toBeGreaterThan(-1);
    const block = transcriptSrc.slice(start, end > start ? end : start + 1800);

    expect(block).toContain('data-concurrent-reply={isConcurrent ? "1" : undefined}');
    expect(block).toContain('"group/message my-3 w-full px-2"');
    expect(block).toContain("<ConcurrentReplyAnchor");
    expect(block).not.toContain("rounded-lg border border-border-seam/70");
    expect(block).not.toContain("bg-surface-recessed/50");
  });
});
