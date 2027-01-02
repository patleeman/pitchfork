import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import composerSrc from "../src/components/Composer.tsx?raw";
import composerEditorSrc from "../src/components/composer/ComposerEditor.tsx?raw";
import transcriptSrc from "../src/components/Transcript.tsx?raw";
import { SelectionQuoteToolbar } from "../src/components/transcript/SelectionQuoteToolbar";
import { MessageActions, UserMessageBody } from "../src/components/transcript/shared";
import { ui } from "../src/lib/app";
import {
  clearDraftDoc,
  draftDocKeyForOwner,
  readDraftDoc,
  writeDraftDoc,
} from "../src/lib/composer-draft";
import {
  appendDictationTranscriptToSegments,
  type ComposerPillData,
  type ComposerSegment,
  hasInlineSerializedQuotes,
  hasOnlyComposerPills,
  hasSendableSegments,
  isImeComposingKeyEvent,
  normalizeComposerSegments,
  parseUserMessageParts,
  plainTextFromSegments,
  plainTextToTipTapContent,
  resolveFailedSendRecovery,
  resolveSingleReplyEntryId,
  segmentsToTipTapDoc,
  serializeComposerSegments,
  tipTapDocToSegments,
} from "../src/lib/composer-pills";
import {
  DEFAULT_EMOJI_ITEMS,
  DEFAULT_REACTIONS_PREFS,
  MAX_EMOJI_REACTIONS,
  normalizeReactionsPrefs,
  parseEmojiReactions,
} from "../src/lib/reactions";
import { addSavedDraftItem, readSavedDrafts, writeSavedDrafts } from "../src/lib/saved-drafts";
import { buildMainTimeline } from "../src/lib/timeline";
import type { LedgerEntry } from "../src/lib/types";
import shellCss from "../src/styles/shell.css?raw";
import settingsSrc from "../src/tabs/SettingsTab.tsx?raw";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

const noop = () => undefined;

afterEach(() => {
  ui.set({ reactions: { ...DEFAULT_REACTIONS_PREFS } });
});

describe("BB Studio-style emoji reactions parser & prefs", () => {
  it("parses default BB Studio reactions with stable unique keys", () => {
    const items = parseEmojiReactions(DEFAULT_EMOJI_ITEMS);
    expect(items).toEqual([
      { key: "👍 Agree", emoji: "👍", label: "Agree", text: "👍 Agree" },
      { key: "👎 Disagree", emoji: "👎", label: "Disagree", text: "👎 Disagree" },
      { key: "✅ Do it", emoji: "✅", label: "Do it", text: "✅ Do it" },
      { key: "❓ Clarify", emoji: "❓", label: "Clarify", text: "❓ Clarify" },
    ]);
  });

  it("supports newline-separated items, emoji-only entries, duplicate disambiguation, and caps at 8", () => {
    const raw = [
      "🚀",
      "🚀",
      "👍 Agree",
      "👎 Disagree",
      "✅ Do it",
      "❓ Clarify",
      "🔥 Ship",
      "🧪 Test",
      "🎉 Extra",
    ].join("\n");
    const items = parseEmojiReactions(raw);
    expect(items).toHaveLength(MAX_EMOJI_REACTIONS);
    expect(items[0]).toEqual({ key: "🚀", emoji: "🚀", label: "", text: "🚀" });
    expect(items[1]).toEqual({ key: "🚀#2", emoji: "🚀", label: "", text: "🚀" });
    expect(items[7]).toEqual({ key: "🧪 Test", emoji: "🧪", label: "Test", text: "🧪 Test" });
  });

  it("returns empty array when blank, normalizes malformed prefs, and drops legacy showInUserBar", () => {
    expect(parseEmojiReactions("")).toEqual([]);
    expect(parseEmojiReactions("  , \n ")).toEqual([]);
    expect(normalizeReactionsPrefs(null)).toEqual(DEFAULT_REACTIONS_PREFS);
    const normalized = normalizeReactionsPrefs({
      emojiItems: "🚀",
      showInSelectionMenu: false,
      showInUserBar: true,
    });
    expect(normalized).toEqual({
      emojiItems: "🚀",
      showInSelectionMenu: false,
      showInAssistantBar: true,
    });
    expect("showInUserBar" in normalized).toBe(false);
    const normalizedInvalidLegacy = normalizeReactionsPrefs({
      emojiItems: "🚀",
      showInUserBar: "invalid",
    });
    expect(normalizedInvalidLegacy).toEqual({
      emojiItems: "🚀",
      showInSelectionMenu: true,
      showInAssistantBar: true,
    });
    expect("showInUserBar" in normalizedInvalidLegacy).toBe(false);
  });
});

describe("inline quote & emoji-response pill model", () => {
  const quote1: ComposerPillData = {
    id: "p1",
    kind: "quote",
    entryId: "ent_10",
    seq: 10,
    snippet: "Use SQLite in WAL mode",
  };
  const emojiQuote2: ComposerPillData = {
    id: "p2",
    kind: "emoji",
    entryId: "ent_10",
    seq: 10,
    snippet: "Run vitest without parallelism",
    emoji: "✅",
    label: "Do it",
  };
  const emojiOnly3: ComposerPillData = {
    id: "p3",
    kind: "emoji",
    entryId: "ent_12",
    seq: 12,
    emoji: "👍",
    label: "Agree",
  };

  it("round-trips multi-pill + interleaved text through TipTap JSON without reordering", () => {
    const segments: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "text", text: " Good idea, and " },
      { type: "pill", pill: emojiQuote2 },
      { type: "text", text: " right after. " },
      { type: "pill", pill: emojiOnly3 },
    ];
    const doc = segmentsToTipTapDoc(segments);
    const restored = tipTapDocToSegments(doc);
    expect(restored).toEqual(segments);
  });

  it("serializes interleaved pills and typed text in exact order", () => {
    const segments: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "text", text: "Yes, keep WAL enabled." },
      { type: "pill", pill: emojiQuote2 },
      { type: "pill", pill: emojiOnly3 },
    ];
    expect(serializeComposerSegments(segments)).toBe(
      [
        "> [#10] Use SQLite in WAL mode",
        "Yes, keep WAL enabled.",
        "> [#10] Run vitest without parallelism\n✅ Do it",
        "[Re: #12] 👍 Agree",
      ].join("\n\n"),
    );
  });

  it("preserves single newlines when pasting multi-line plain text (no newline doubling)", () => {
    const singleNewline = plainTextToTipTapContent("line1\nline2");
    expect(singleNewline).toHaveLength(1);
    expect(tipTapDocToSegments({ type: "doc", content: singleNewline })).toEqual([
      { type: "text", text: "line1\nline2" },
    ]);

    const twoParagraphs = plainTextToTipTapContent("para1\n\npara2\nline2b");
    expect(twoParagraphs).toHaveLength(2);
    expect(tipTapDocToSegments({ type: "doc", content: twoParagraphs })).toEqual([
      { type: "text", text: "para1\n\npara2\nline2b" },
    ]);

    expect(composerEditorSrc).toContain("plainTextToTipTapContent(");
  });

  it("guards IME composition events so Enter never submits or fires slash actions mid-composition", () => {
    expect(isImeComposingKeyEvent({ isComposing: true })).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposingKeyEvent({ keyCode: 229 })).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(composerEditorSrc).toContain("if (isImeComposingKeyEvent(event)) return false;");
    expect(composerSrc).toContain("if (isImeComposingKeyEvent(e)) return false;");
  });

  it("recovers failed sends without clobbering newer typing or another owner's editor", () => {
    const failed: ComposerSegment[] = [{ type: "pill", pill: quote1 }];
    const newer: ComposerSegment[] = [{ type: "text", text: "brand new typing" }];

    // Same owner, empty editor -> restore live
    expect(
      resolveFailedSendRecovery({
        submitOwner: "main",
        activeOwner: "main",
        failedSegments: failed,
        currentActiveSegments: [],
        currentSubmitOwnerSegments: [],
      }),
    ).toEqual({
      targetOwner: "main",
      restoreToLiveEditor: true,
      nextOwnerSegments: failed,
      shouldWriteStorage: true,
    });

    // Same owner, user already typed newer text -> do NOT overwrite
    expect(
      resolveFailedSendRecovery({
        submitOwner: "main",
        activeOwner: "main",
        failedSegments: failed,
        currentActiveSegments: newer,
        currentSubmitOwnerSegments: newer,
      }),
    ).toEqual({
      targetOwner: "main",
      restoreToLiveEditor: false,
      nextOwnerSegments: newer,
      shouldWriteStorage: false,
    });

    // Same owner, user typed whitespace/newline only -> still preserve newer draft (never overwrite)
    const wsOnly: ComposerSegment[] = [{ type: "text", text: " \n" }];
    expect(
      resolveFailedSendRecovery({
        submitOwner: "main",
        activeOwner: "main",
        failedSegments: failed,
        currentActiveSegments: wsOnly,
        currentSubmitOwnerSegments: wsOnly,
      }),
    ).toEqual({
      targetOwner: "main",
      restoreToLiveEditor: false,
      nextOwnerSegments: wsOnly,
      shouldWriteStorage: false,
    });

    // Switched owner, original owner already has whitespace/newline draft -> do NOT overwrite
    expect(
      resolveFailedSendRecovery({
        submitOwner: "main",
        activeOwner: "thr_99",
        failedSegments: failed,
        currentActiveSegments: [],
        currentSubmitOwnerSegments: wsOnly,
      }),
    ).toEqual({
      targetOwner: "main",
      restoreToLiveEditor: false,
      nextOwnerSegments: wsOnly,
      shouldWriteStorage: false,
    });

    // Switched to another branch while original branch draft is empty -> persist only, don't touch active editor
    expect(
      resolveFailedSendRecovery({
        submitOwner: "main",
        activeOwner: "thr_99",
        failedSegments: failed,
        currentActiveSegments: [{ type: "text", text: "branch draft" }],
        currentSubmitOwnerSegments: [],
      }),
    ).toEqual({
      targetOwner: "main",
      restoreToLiveEditor: false,
      nextOwnerSegments: failed,
      shouldWriteStorage: true,
    });
  });

  it("appends dictation transcripts without hoisting earlier pills ahead of prose", () => {
    const interleaved: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "text", text: " first comment " },
      { type: "pill", pill: emojiQuote2 },
    ];
    expect(appendDictationTranscriptToSegments(interleaved, "dictated tail")).toEqual([
      { type: "pill", pill: quote1 },
      { type: "text", text: " first comment " },
      { type: "pill", pill: emojiQuote2 },
      { type: "text", text: " dictated tail" },
    ]);

    const endsWithText: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "text", text: "intro" },
    ];
    expect(appendDictationTranscriptToSegments(endsWithText, "continued")).toEqual([
      { type: "pill", pill: quote1 },
      { type: "text", text: "intro continued" },
    ]);
  });

  it("supports pill-only send checks and single vs cross-message replyToEntryId resolution", () => {
    const singleTarget: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "pill", pill: emojiQuote2 },
    ];
    expect(hasSendableSegments(singleTarget)).toBe(true);
    expect(plainTextFromSegments(singleTarget)).toBe("");
    expect(resolveSingleReplyEntryId(singleTarget)).toBe("ent_10");

    const crossTarget: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "pill", pill: emojiOnly3 },
    ];
    expect(resolveSingleReplyEntryId(crossTarget)).toBeUndefined();
    expect(hasSendableSegments([{ type: "text", text: "   " }])).toBe(false);
  });

  it("detects pill-only composer docs so the typing cue stays visible after quotes", () => {
    expect(hasOnlyComposerPills([])).toBe(false);
    expect(hasOnlyComposerPills([{ type: "text", text: "   " }])).toBe(false);
    expect(hasOnlyComposerPills([{ type: "text", text: "hello" }])).toBe(false);
    expect(hasOnlyComposerPills([{ type: "pill", pill: quote1 }])).toBe(true);
    expect(
      hasOnlyComposerPills([
        { type: "pill", pill: quote1 },
        { type: "text", text: " " },
        { type: "pill", pill: emojiQuote2 },
        { type: "text", text: " \n " },
      ]),
    ).toBe(true);
    expect(
      hasOnlyComposerPills([
        { type: "pill", pill: quote1 },
        { type: "text", text: " Looks good" },
      ]),
    ).toBe(false);
  });

  it("persists structured pill drafts, pill-only saved drafts, and preserves plain-text whitespace", () => {
    const storage = createMemoryStorage();
    const segs: ComposerSegment[] = [
      { type: "pill", pill: quote1 },
      { type: "text", text: " Follow up on compaction." },
    ];
    const key = draftDocKeyForOwner("main");
    writeDraftDoc(key, segs, storage);
    expect(readDraftDoc(key, storage)).toEqual(segs);
    clearDraftDoc(key, storage);
    expect(readDraftDoc(key, storage)).toBeNull();

    // Pill-only saved draft persists even with empty plain text input
    const pillOnly: ComposerSegment[] = [{ type: "pill", pill: emojiQuote2 }];
    const { items, added } = addSavedDraftItem([], {
      text: "",
      segments: pillOnly,
      now: "2026-12-31T14:00:00.000Z",
    });
    expect(added).not.toBeNull();
    expect(added?.text).toContain("> [#10] Run vitest without parallelism");
    writeSavedDrafts("main", items, storage);
    const restored = readSavedDrafts("main", storage);
    expect(restored[0]?.segments).toEqual(pillOnly);

    // Plain-text draft preserves intentional indentation and trailing whitespace
    const indented = "  const x = 1;  \n  return x; ";
    const ws = addSavedDraftItem([], { text: indented });
    expect(ws.added?.text).toBe(indented);
    writeSavedDrafts("main", ws.items, storage);
    expect(readSavedDrafts("main", storage)[0]?.text).toBe(indented);
  });

  it("drops invalid pills safely when normalizing stored segments", () => {
    const normalized = normalizeComposerSegments([
      { type: "text", text: "hello" },
      { type: "pill", pill: { kind: "quote", entryId: "ent_1", snippet: "" } },
      { type: "pill", pill: { kind: "emoji", entryId: "ent_1", emoji: "" } },
      { type: "pill", pill: quote1 },
    ]);
    expect(normalized).toEqual([
      { type: "text", text: "hello" },
      { type: "pill", pill: quote1 },
    ]);
  });
});

describe("timeline deduplication, fenced code protection & user-bubble rendering", () => {
  it("parses serialized inline quote and reaction blocks cleanly without touching normal prose", () => {
    const msg = [
      "> [#10] First quoted line",
      "Comment on first quote.",
      "> [#10] Second quoted line\n✅ Do it",
      "[Re: #12] 👍 Agree",
    ].join("\n\n");
    expect(hasInlineSerializedQuotes(msg)).toBe(true);
    expect(parseUserMessageParts(msg)).toEqual([
      { key: "q-0", type: "quote", seq: 10, snippet: "First quoted line" },
      { key: "t-1", type: "text", text: "Comment on first quote." },
      {
        key: "q-4",
        type: "quote",
        seq: 10,
        snippet: "Second quoted line",
        emojiReaction: "✅ Do it",
      },
      { key: "r-7", type: "reaction", seq: 12, text: "👍 Agree" },
    ]);

    const normalBlockquote = "> Regular markdown quote\n\nFollow-up text";
    expect(hasInlineSerializedQuotes(normalBlockquote)).toBe(false);
    expect(parseUserMessageParts(normalBlockquote)).toEqual([
      { key: "t-0", type: "text", text: normalBlockquote },
    ]);
  });

  it("ignores reference-shaped lines inside fenced code blocks (backtick and tilde)", () => {
    const backtickFence = "Example:\n```md\n> [#12] Not a real quote\n[Re: #12] 👍 Fake\n```";
    expect(hasInlineSerializedQuotes(backtickFence)).toBe(false);
    expect(parseUserMessageParts(backtickFence)).toEqual([
      { key: "t-0", type: "text", text: backtickFence },
    ]);

    const tildeFence = "~~~text\n> [#12] Also code\n[Re: #12] ✅ Fake\n~~~";
    expect(hasInlineSerializedQuotes(tildeFence)).toBe(false);

    // Nested/indented fenced code block inside a Markdown list item
    const nestedListFence = [
      "- Example output:",
      "  ```md",
      "  > [#12] Quoted inside list code fence",
      "  [Re: #12] 👍 Fake reaction",
      "  ```",
    ].join("\n");
    expect(hasInlineSerializedQuotes(nestedListFence)).toBe(false);
    expect(parseUserMessageParts(nestedListFence)).toEqual([
      { key: "t-0", type: "text", text: nestedListFence },
    ]);

    const bulletPrefixedFence = [
      "  - ```md",
      "    > [#12] Inside bullet-opened fence",
      "    ```",
    ].join("\n");
    expect(hasInlineSerializedQuotes(bulletPrefixedFence)).toBe(false);

    // List-nested fence containing an extra `>` before ~~~ must NOT close early
    const listFenceWithQuoteMarker = ["- ~~~", "  > ~~~", "  [Re: #12] 👍", "  ~~~"].join("\n");
    expect(hasInlineSerializedQuotes(listFenceWithQuoteMarker)).toBe(false);
    expect(parseUserMessageParts(listFenceWithQuoteMarker)).toEqual([
      { key: "t-0", type: "text", text: listFenceWithQuoteMarker },
    ]);

    // Blockquote-nested fence containing `> > ~~~` must NOT close early
    const blockquoteFenceWithNestedMarker = ["> ~~~", "> > ~~~", "> [Re: #12] 👍", "> ~~~"].join(
      "\n",
    );
    expect(hasInlineSerializedQuotes(blockquoteFenceWithNestedMarker)).toBe(false);
    expect(parseUserMessageParts(blockquoteFenceWithNestedMarker)).toEqual([
      { key: "t-0", type: "text", text: blockquoteFenceWithNestedMarker },
    ]);

    // Blockquote ending BEFORE explicit closing fence closes the fence and parses following line
    const blockquoteExitsBeforeClose = ["> ~~~", "> code inside", "[Re: #12] 👍 Agree"].join("\n");
    expect(hasInlineSerializedQuotes(blockquoteExitsBeforeClose)).toBe(true);
    expect(parseUserMessageParts(blockquoteExitsBeforeClose)).toEqual([
      { key: "t-0", type: "text", text: "> ~~~\n> code inside" },
      { key: "r-2", type: "reaction", seq: 12, text: "👍 Agree" },
    ]);

    // Mixed: real quote outside fence + fake quote inside fence
    const mixed = "> [#10] Real quote\n\n```\n> [#99] Inside fence\n```";
    expect(hasInlineSerializedQuotes(mixed)).toBe(true);
    expect(parseUserMessageParts(mixed)).toEqual([
      { key: "q-0", type: "quote", seq: 10, snippet: "Real quote" },
      { key: "t-1", type: "text", text: "```\n> [#99] Inside fence\n```" },
    ]);

    // Timeline MUST keep QuotedTether when the only > [#10] is inside a fenced code block
    const ledger: LedgerEntry[] = [
      {
        id: "ent_10",
        seq: 10,
        actor: "assistant",
        kind: "message",
        role: "assistant",
        text: "Original assistant message.",
        createdAt: "2026-12-31T14:00:00.000Z",
        refs: [],
      },
      {
        id: "ent_11",
        seq: 11,
        actor: "human",
        kind: "message",
        role: "human",
        text: backtickFence,
        replyToEntryId: "ent_10",
        createdAt: "2026-12-31T14:01:00.000Z",
        refs: [{ target: "ent_10", relation: "replies_to" }],
      },
    ];
    const timeline = buildMainTimeline({ ledger, threads: {}, topics: [] });
    const userItem = timeline.find((i) => i.type === "user");
    expect(userItem?.type).toBe("user");
    if (userItem?.type === "user") {
      expect(userItem.replyToSeq).toBe(10);
      expect(userItem.replyPreview).toBe("Original assistant message.");
    }
  });

  it("suppresses duplicate QuotedTether on human messages containing inline serialized quotes", () => {
    const ledger: LedgerEntry[] = [
      {
        id: "ent_10",
        seq: 10,
        actor: "assistant",
        kind: "message",
        role: "assistant",
        text: "Original assistant message with two ideas.",
        createdAt: "2026-12-31T14:00:00.000Z",
        refs: [],
      },
      {
        id: "ent_11",
        seq: 11,
        actor: "human",
        kind: "message",
        role: "human",
        text: "> [#10] Original assistant message\n✅ Do it\n\nGo ahead!",
        replyToEntryId: "ent_10",
        createdAt: "2026-12-31T14:01:00.000Z",
        refs: [{ target: "ent_10", relation: "replies_to" }],
      },
    ];
    const timeline = buildMainTimeline({ ledger, threads: {}, topics: [] });
    const userItem = timeline.find((i) => i.type === "user");
    expect(userItem?.type).toBe("user");
    if (userItem?.type === "user") {
      expect(userItem.replyPreview).toBeUndefined();
      expect(userItem.replyToSeq).toBeUndefined();
    }
  });

  it("renders SelectionQuoteToolbar, MessageActions reactions, and UserMessageBody cleanly", () => {
    const toolbarHtml = renderToStaticMarkup(
      createElement(SelectionQuoteToolbar, {
        quoteFloat: {
          x: 180,
          y: 120,
          wrapWidth: 720,
          entryId: "ent_10",
          seq: 10,
          snippet: "Selected text",
        },
        onClear: noop,
      }),
    );
    expect(toolbarHtml).toContain("data-selection-quote-toolbar");
    expect(toolbarHtml).toContain("Quote");
    expect(toolbarHtml).toContain('data-selection-reaction="👍"');
    expect(toolbarHtml).toContain('data-selection-reaction="❓"');

    const actionsHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "start",
        timeText: "2:14 PM",
        copyText: "Hello",
        seq: 10,
        reactions: parseEmojiReactions(DEFAULT_EMOJI_ITEMS),
        onReact: noop,
        onReply: noop,
        onFork: noop,
      }),
    );
    expect(actionsHtml).toContain("data-message-reactions");
    expect(actionsHtml).toContain('data-message-reaction="✅"');

    const userHtml = renderToStaticMarkup(
      createElement(UserMessageBody, {
        text: "> [#10] WAL mode\n✅ Do it\n\nShip this.",
        onJumpQuote: noop,
      }),
    );
    expect(userHtml).toContain("data-user-inline-quote");
    expect(userHtml).toContain("#10");
    expect(userHtml).toContain("✅ Do it");
    expect(userHtml).toContain("Ship this.");
  });

  it("removes the old single-slot Replying bar from Composer and wires Reactions settings", () => {
    expect(composerSrc).not.toContain('aria-label="Replying to message"');
    expect(composerSrc).toContain("<ComposerEditor");
    expect(composerSrc).toContain("ADD_COMPOSER_PILL_EVENT");
    expect(composerSrc).toContain("promotedLegacyReplyKeysRef");
    expect(composerEditorSrc).toContain("hasOnlyComposerPills");
    expect(composerEditorSrc).toContain("data-has-pills-only");
    expect(shellCss).toContain('.pf-composer-editor-wrap[data-has-pills-only="1"]');
    expect(shellCss).toContain("Add a message…");
    expect(shellCss).toContain(".pf-day-pill-scrim");
    expect(settingsSrc).toContain("data-reactions-settings");
    expect(settingsSrc).toContain("data-reactions-input");
    expect(settingsSrc).toContain("data-reactions-toggle");
    expect(settingsSrc).not.toContain("showInUserBar");
    expect(settingsSrc).not.toContain("Show under your messages");
    expect(transcriptSrc).not.toContain("userReactions");
    expect(transcriptSrc).not.toContain("showInUserBar");
    expect(transcriptSrc).toContain("assistantReactions");
  });
});
