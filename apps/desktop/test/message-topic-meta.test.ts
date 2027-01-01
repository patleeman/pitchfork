import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import transcriptSrc from "../src/components/Transcript.tsx?raw";
import {
  hasVisibleMessageTopicMeta,
  MessageActions,
  type MessageTopicMetaConfig,
} from "../src/components/transcript/shared";
import { DEFAULT_EMOJI_ITEMS, parseEmojiReactions } from "../src/lib/reactions";
import type { Topic } from "../src/lib/types";

const noop = () => {};

const SAMPLE_TOPICS: readonly Topic[] = [
  {
    id: "top_llm",
    title: "Local LLM",
    status: "active",
    summary: "",
    nextAction: "",
    delegationState: "healthy",
    ownershipMode: "delegated",
    priority: 1,
    threadIds: [],
    pageIds: [],
    designIds: [],
    updatedAt: "2026-12-31T20:00:00.000Z",
  },
];

describe("inline Project/Topic tag in MessageActions footer", () => {
  it("renders assistant topic tag inline beside the timestamp while keeping actions hover-revealed", () => {
    const topicMeta: MessageTopicMetaConfig = {
      seq: 3784,
      topicId: "top_llm",
      topicTitle: "Local LLM",
      topicFilter: null,
      topics: SAMPLE_TOPICS,
    };
    const html = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "start",
        timeText: "8:04 PM",
        copyText: "Hello",
        seq: 3784,
        reactions: parseEmojiReactions(DEFAULT_EMOJI_ITEMS),
        onReact: noop,
        onReply: noop,
        onFork: noop,
        topicMeta,
      }),
    );

    expect(html).toContain('data-has-topic-meta="1"');
    expect(html).toContain("opacity-100");
    expect(html).toContain("8:04 PM");
    expect(html).toContain("Local LLM");
    expect(html).toContain('title="Filter to Topic: Local LLM"');
    expect(html).toContain('data-topic-menu-trigger=""');
    expect(html).toContain("max-w-[160px] truncate");
    // Reassign trigger stays fixed-width inside controlsCluster (zero width/height shift on hover/focus).
    expect(html).not.toContain("w-0 overflow-hidden");
    expect(html).not.toContain("group-hover/message:w-5");
    expect(html.indexOf("data-topic-menu-trigger")).toBeGreaterThan(
      html.indexOf("data-message-controls"),
    );
    // Avoid stacked opacity on '#' so contrast stays >= 4.5:1.
    expect(html).not.toContain('font-mono text-[10.5px] opacity-80"');
    // Symmetrical spacing beside the preceding '·' dot without shrinking the button box.
    expect(html).toContain("-mr-1");
    expect(html).not.toContain("-mx-1");
    // Assistant footer places timestamp + topic tag before hover-revealed controls.
    expect(html.indexOf("data-message-meta")).toBeLessThan(html.indexOf("data-message-controls"));
    expect(html).toContain("group-hover/message:opacity-100");
  });

  it("anchors human timestamp + topic tag flush right with controls placed to the left", () => {
    const topicMeta: MessageTopicMetaConfig = {
      seq: 19077,
      topicId: "top_llm",
      topicTitle: "Local LLM",
      topicFilter: "top_llm",
      topics: SAMPLE_TOPICS,
    };
    const html = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "end",
        timeText: "8:01 PM",
        copyText: "Prompt",
        seq: 19077,
        onReply: noop,
        onFork: noop,
        topicMeta,
      }),
    );

    expect(html).toContain("flex-wrap-reverse justify-end");
    expect(html.indexOf("data-message-controls")).toBeLessThan(html.indexOf("data-message-meta"));
    expect(html).toContain('title="Exit Topic scope"');
    expect(html).toContain("bg-state-active font-medium text-foreground");
    expect(html).toContain("#19077");
  });

  it("renders auto_fork and capture_queued chips inline in the bottom metadata row", () => {
    const autoForkHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "end",
        timeText: "8:01 PM",
        copyText: "Check scrollbar",
        seq: 19077,
        onFork: noop,
        topicMeta: {
          seq: 19077,
          topicId: "top_llm",
          topicTitle: "Local LLM",
          topicFilter: null,
          topics: SAMPLE_TOPICS,
          tag: {
            ledgerSeq: 19077,
            topicId: "top_llm",
            routing: "auto_fork",
            confidence: 0.93,
            reason: "Auto fork",
            source: "decision",
            updatedAt: "2026-12-31T20:00:00.000Z",
          },
        },
      }),
    );
    expect(autoForkHtml).toContain("Forked → Local LLM");
    expect(autoForkHtml).toContain("Undo");

    const queuedHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "end",
        timeText: "8:01 PM",
        copyText: "Queue note",
        seq: 19076,
        onFork: noop,
        topicMeta: {
          seq: 19076,
          topicId: "top_llm",
          topicTitle: "Local LLM",
          topicFilter: null,
          topics: SAMPLE_TOPICS,
          tag: {
            ledgerSeq: 19076,
            topicId: "top_llm",
            routing: "capture_queued",
            confidence: 0.91,
            reason: "Queued",
            source: "decision",
            updatedAt: "2026-12-31T20:00:00.000Z",
          },
        },
      }),
    );
    expect(queuedHtml).toContain("Queued under Local LLM");
    expect(queuedHtml).toContain("Dismiss");
  });

  it("hides empty/undone topic metadata so untagged messages stay hover-revealed", () => {
    expect(hasVisibleMessageTopicMeta(undefined)).toBe(false);
    expect(
      hasVisibleMessageTopicMeta({
        topicTitle: "Orphan title without id",
      }),
    ).toBe(false);
    expect(
      hasVisibleMessageTopicMeta({
        tag: {
          ledgerSeq: 12,
          topicId: null,
          routing: "auto_fork",
          confidence: 0.8,
          reason: "Undone",
          source: "human",
          undone: true,
          updatedAt: "2026-12-31T20:00:00.000Z",
        },
      }),
    ).toBe(false);
    // Active auto_fork / capture_queued without seq cannot render an Undo/Dismiss chip.
    expect(
      hasVisibleMessageTopicMeta({
        tag: {
          ledgerSeq: 12,
          topicId: null,
          routing: "auto_fork",
          confidence: 0.9,
          reason: "Missing seq",
          source: "decision",
          updatedAt: "2026-12-31T20:00:00.000Z",
        },
      }),
    ).toBe(false);
    expect(
      hasVisibleMessageTopicMeta({
        tag: {
          ledgerSeq: 13,
          topicId: null,
          routing: "capture_queued",
          confidence: 0.9,
          reason: "Missing seq",
          source: "decision",
          updatedAt: "2026-12-31T20:00:00.000Z",
        },
      }),
    ).toBe(false);
    // Seq 0 is valid and still counts as present.
    expect(
      hasVisibleMessageTopicMeta({
        seq: 0,
        tag: {
          ledgerSeq: 0,
          topicId: null,
          routing: "capture_queued",
          confidence: 0.9,
          reason: "Seq zero",
          source: "decision",
          updatedAt: "2026-12-31T20:00:00.000Z",
        },
      }),
    ).toBe(true);

    const noSeqChipHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "end",
        timeText: "8:04 PM",
        copyText: "No seq",
        onFork: noop,
        topicMeta: {
          topicFilter: null,
          topics: SAMPLE_TOPICS,
          tag: {
            ledgerSeq: 12,
            topicId: null,
            routing: "auto_fork",
            confidence: 0.9,
            reason: "Missing seq",
            source: "decision",
            updatedAt: "2026-12-31T20:00:00.000Z",
          },
        },
      }),
    );
    expect(noSeqChipHtml).not.toContain("data-has-topic-meta");
    expect(noSeqChipHtml).not.toContain("·");

    const untaggedHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "start",
        timeText: "8:04 PM",
        copyText: "Plain reply",
        seq: 12,
        onFork: noop,
      }),
    );
    expect(untaggedHtml).not.toContain("data-has-topic-meta");
    expect(untaggedHtml).toContain(
      "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100",
    );
  });

  it("removes floating top MessageTopicMeta and its 24px height reservation from Transcript", () => {
    expect(transcriptSrc).not.toContain("<MessageTopicMeta");
    expect(transcriptSrc).not.toContain("item.showTopicPill ? 24 : 0");
    expect(transcriptSrc).toContain("topicMeta={userTopicMeta}");
    expect(transcriptSrc).toContain("topicMeta={assistantTopicMeta}");
  });
});
