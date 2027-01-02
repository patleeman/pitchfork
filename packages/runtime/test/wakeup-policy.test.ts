import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSupervisorWakeupPromptText,
  isBlockingInboxItem,
  isPotentialSilentOutputPrefix,
  MAX_SILENT_OUTPUT_PREFIX_LENGTH,
  PitchforkRuntime,
  ProviderRegistry,
  parseSilentOutput,
  type RuntimeEvent,
  resolveRuntimeConfig,
  SILENT_OUTPUT_TAG,
  shouldSuppressWakeupAssistantMessage,
  stripSilentDirectives,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-wakeup-policy-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("blocking inbox eligibility and silent XML output policy", () => {
  it("allows only blocking approvals, blocking questions, and explicit urgent escalations", () => {
    const base = {
      id: "inb_1",
      ownerId: "main" as const,
      sourceVersion: "1",
      priority: 10 as const,
      title: "Item",
      body: "",
      payload: {},
      status: "queued" as const,
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    expect(isBlockingInboxItem({ ...base, sourceKind: "thread", wakeTier: "batched" })).toBe(false);
    expect(isBlockingInboxItem({ ...base, sourceKind: "thread", wakeTier: "urgent" })).toBe(false);
    expect(isBlockingInboxItem({ ...base, sourceKind: "wiki", wakeTier: "batched" })).toBe(false);
    expect(isBlockingInboxItem({ ...base, sourceKind: "wiki", wakeTier: "urgent" })).toBe(false);
    expect(isBlockingInboxItem({ ...base, sourceKind: "alert", wakeTier: "batched" })).toBe(false);
    expect(isBlockingInboxItem({ ...base, sourceKind: "task", wakeTier: "batched" })).toBe(false);
    expect(isBlockingInboxItem({ ...base, sourceKind: "extension", wakeTier: "batched" })).toBe(
      false,
    );
    expect(
      isBlockingInboxItem({
        ...base,
        sourceKind: "ask_human",
        wakeTier: "batched",
        payload: { request: { blocking: false } },
      }),
    ).toBe(false);

    expect(isBlockingInboxItem({ ...base, sourceKind: "approval", wakeTier: "batched" })).toBe(
      true,
    );
    expect(isBlockingInboxItem({ ...base, sourceKind: "ask_human", wakeTier: "batched" })).toBe(
      true,
    );
    expect(isBlockingInboxItem({ ...base, sourceKind: "alert", wakeTier: "urgent" })).toBe(true);
    expect(
      isBlockingInboxItem({
        ...base,
        sourceKind: "ask_human",
        wakeTier: "urgent",
        payload: { request: { blocking: false } },
      }),
    ).toBe(true);
    expect(isBlockingInboxItem({ ...base, sourceKind: "approval", wakeTier: "silent" })).toBe(
      false,
    );
  });

  it("parses <silent/>, <silent />, and <silent>note</silent> strictly", () => {
    expect(parseSilentOutput("<silent/>")).toEqual({ silent: true });
    expect(parseSilentOutput("<silent />")).toEqual({ silent: true });
    expect(parseSilentOutput("  <SILENT />  ")).toEqual({ silent: true });
    expect(parseSilentOutput("<silent></silent>")).toEqual({ silent: true });
    expect(parseSilentOutput("<silent>   </silent>")).toEqual({ silent: true });
    expect(parseSilentOutput("<silent>waiting on sibling</silent>")).toEqual({
      silent: true,
      note: "waiting on sibling",
    });
    expect(parseSilentOutput("  <SILENT>\n  waiting on sibling  \n</SILENT>  ")).toEqual({
      silent: true,
      note: "waiting on sibling",
    });

    expect(parseSilentOutput("<silent/> extra")).toEqual({ silent: false });
    expect(parseSilentOutput("hello <silent/>")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent>foo</silent> extra")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent>foo")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent>a</silent><silent>b</silent>")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent>a<silent>b</silent>")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent>a<silent/>b</silent>")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent>a</silent")).toEqual({ silent: false });
    expect(parseSilentOutput("<silent >foo</silent>")).toEqual({ silent: false });
    expect(parseSilentOutput("Done.")).toEqual({ silent: false });

    // Angle brackets and arrows inside the silent note are allowed (e.g. perf/contrast metrics).
    expect(
      parseSilentOutput("<silent>Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast</silent>"),
    ).toEqual({
      silent: true,
      note: "Codex v2 confirmed <16ms perf PASS and >=4.5:1 contrast",
    });
    expect(parseSilentOutput("<silent>a -> b, x > y, z < w</silent>")).toEqual({
      silent: true,
      note: "a -> b, x > y, z < w",
    });

    const exactCap = `<silent>${"a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent></silent>".length)}</silent>`;
    expect(exactCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH);
    expect(parseSilentOutput(exactCap)).toEqual({
      silent: true,
      note: "a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent></silent>".length),
    });
    const overCap = `<silent>${"a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent></silent>".length + 1)}</silent>`;
    expect(overCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH + 1);
    expect(parseSilentOutput(overCap)).toEqual({ silent: false });

    const exactWsCap = `${" ".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent/>".length)}<silent/>`;
    expect(exactWsCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH);
    expect(parseSilentOutput(exactWsCap)).toEqual({ silent: true });
    expect(parseSilentOutput(` ${exactWsCap}`)).toEqual({ silent: false });
  });

  it("buffers streaming prefixes that could still complete as silent XML and releases immediately on divergence", () => {
    expect(isPotentialSilentOutputPrefix("")).toBe(true);
    expect(isPotentialSilentOutputPrefix("   ")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<sil")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent/")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent /")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent/>")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent />  ")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>note")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>note</sil")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>note</silent>")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>note</silent>  ")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>Codex v2 <16ms")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>Codex v2 <16ms and >=4.5:1 -> ok")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>Codex v2 <16ms</sil")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>Codex v2 <16ms</silent")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>Codex v2 <16ms</silent>")).toBe(true);
    expect(isPotentialSilentOutputPrefix("<silent>Codex v2 <16ms</silent>  ")).toBe(true);

    expect(isPotentialSilentOutputPrefix("<summary>")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent >")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent/> extra")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>note</silent> extra")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>a</silent><silent>b</silent>")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>a<silent>b</silent>")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>a<silent")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>a<SILENT")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>a</silent ")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>a</silentx")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>İ</silent>X")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<silent>İ</silent>  ")).toBe(true);
    expect(isPotentialSilentOutputPrefix("Done.")).toBe(false);

    // An unclosed 512-unit prefix can never legally close inside MAX_SILENT_OUTPUT_PREFIX_LENGTH.
    const unclosedCap = `<silent>${"a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent>".length)}`;
    expect(unclosedCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH);
    expect(isPotentialSilentOutputPrefix(unclosedCap)).toBe(false);

    const exactPairedCap = `<silent>${"a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent></silent>".length)}</silent>`;
    expect(exactPairedCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH);
    expect(isPotentialSilentOutputPrefix(exactPairedCap)).toBe(true);
    expect(isPotentialSilentOutputPrefix(`${exactPairedCap}x`)).toBe(false);

    const exactPartialCloseCap = `<silent>${"a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent></silent>".length)}</sil`;
    expect(exactPartialCloseCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH - 4);
    expect(isPotentialSilentOutputPrefix(exactPartialCloseCap)).toBe(true);
    const overPartialCloseCap = `<silent>${"a".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent></silent>".length + 1)}</sil`;
    expect(isPotentialSilentOutputPrefix(overPartialCloseCap)).toBe(false);

    const exactWsCap = `${" ".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH - "<silent/>".length)}<silent/>`;
    expect(exactWsCap.length).toBe(MAX_SILENT_OUTPUT_PREFIX_LENGTH);
    expect(isPotentialSilentOutputPrefix(exactWsCap)).toBe(true);
    expect(isPotentialSilentOutputPrefix(` ${exactWsCap}`)).toBe(false);

    // Early-return branches must reserve minimum chars needed to close (`::silent` is 8 chars; `<silent/>` is 9 chars).
    expect(isPotentialSilentOutputPrefix(`<silent${" ".repeat(504)}/`)).toBe(false);
    expect(isPotentialSilentOutputPrefix(" ".repeat(505))).toBe(false);
    expect(isPotentialSilentOutputPrefix(`<silent${" ".repeat(503)}/`)).toBe(true);
    expect(isPotentialSilentOutputPrefix(" ".repeat(504))).toBe(true);
    expect(isPotentialSilentOutputPrefix(`${" ".repeat(504)}<sil`)).toBe(false);
    expect(isPotentialSilentOutputPrefix(`${" ".repeat(503)}<sil`)).toBe(true);
    expect(isPotentialSilentOutputPrefix(`${" ".repeat(504)}<silent`)).toBe(false);
    expect(isPotentialSilentOutputPrefix(`${" ".repeat(503)}<silent`)).toBe(true);
    expect(isPotentialSilentOutputPrefix(`<silent${" ".repeat(504)}`)).toBe(false);
    expect(isPotentialSilentOutputPrefix(`<silent${" ".repeat(503)}`)).toBe(true);
  });

  it("suppresses XML silent wakeup messages while preserving blocking turns and uses <silent/> in wakeup prompts", () => {
    expect(
      shouldSuppressWakeupAssistantMessage({
        isBundle: false,
        isErrorRecovery: false,
        finalText: SILENT_OUTPUT_TAG,
        toolCallCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldSuppressWakeupAssistantMessage({
        isBundle: false,
        isErrorRecovery: false,
        finalText: "<silent>still waiting</silent>",
        toolCallCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldSuppressWakeupAssistantMessage({
        isBundle: true,
        isErrorRecovery: false,
        finalText: SILENT_OUTPUT_TAG,
        toolCallCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldSuppressWakeupAssistantMessage({
        isBundle: false,
        isErrorRecovery: true,
        finalText: "<silent>skip</silent>",
        toolCallCount: 0,
      }),
    ).toBe(false);

    const prompt = buildSupervisorWakeupPromptText({
      parentId: "main",
      children: [],
      runningSiblings: [],
    });
    expect(prompt).toContain(SILENT_OUTPUT_TAG);
  });

  it("suppresses <silent>note</silent> end-to-end on Main internal wakeups and regular turns without leaking deltas or piggybacking pills", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const responses = [
      ["<sil", "ent>waiting on build</sil", "ent>"],
      ["<silent/>"],
      ["All ", "done."],
    ];
    let turnIdx = 0;

    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      const chunks = responses[turnIdx++] ?? ["<silent/>"];
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      for (const chunk of chunks) {
        yield { kind: "text_delta", text: chunk };
      }
      yield { kind: "turn_completed", status: "completed", finalText: chunks.join("") };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir: path.join(dir, "data"), defaultProvider: "mock" }),
    });

    const deltas: string[] = [];
    const unsubscribe = runtime.onEvent((ev: RuntimeEvent) => {
      if (ev.type === "text_delta" && ev.ownerId === "main") {
        deltas.push(ev.text);
      }
    });

    try {
      runtime.recoverOnStartup();

      // 1. Internal wakeup returning <silent>waiting on build</silent>
      await runtime.wakeMainInternal("[Internal check] Verify build status");
      expect(deltas).toEqual([]);
      expect(store.ledger.readTail(20).filter((e) => e.kind === "message")).toEqual([]);

      // 2. Regular turn returning <silent/>
      await runtime.sendMainMessage("Silent ack");
      expect(deltas).toEqual([]);
      const messagesAfterSilent = store.ledger.readTail(20).filter((e) => e.kind === "message");
      expect(messagesAfterSilent).toHaveLength(1);
      expect(messagesAfterSilent[0]?.role).toBe("human");

      // Verify both internal prompt and silent notes were recorded in segment trace.
      const seg = store.ledger.getActiveSegment("main");
      expect(seg).not.toBeNull();
      const tracePath = store.threadLogs.allocateLogPath("main", seg!.id);
      const traceEvents = store.threadLogs.readEvents(tracePath);
      expect(traceEvents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "message",
            actor: "system",
            text: "[Internal check] Verify build status",
          }),
          expect.objectContaining({
            kind: "message",
            actor: "assistant",
            text: "<silent>waiting on build</silent>",
          }),
          expect.objectContaining({
            kind: "message",
            actor: "assistant",
            text: "<silent/>",
          }),
        ]),
      );

      // 3. Regular non-silent turn streams normally without proactive pill piggybacking.
      const reply = await runtime.sendMainMessage("Give me status");
      expect(reply.kind === "message" && reply.role === "assistant").toBe(true);
      expect(deltas.join("")).toBe("All done.");
      expect(reply.kind === "message" ? reply.proactivePill : undefined).toBeUndefined();
    } finally {
      unsubscribe();
      await runtime.shutdown();
      store.close();
    }
  });

  it("never retroactively suppresses after flushing, flushes buffered prefixes on throw, and emits text_delta before turn_finished", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const longSilent = `<silent>${"x".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH)}</silent>`;
    let scenario = 0;

    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      const current = scenario++;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (current === 0) {
        // >512-char silent tag must stream out AND stay recorded (not suppressed).
        yield { kind: "text_delta", text: longSilent };
        yield { kind: "turn_completed", status: "completed", finalText: longSilent };
        return;
      }
      if (current === 1) {
        // Once a visible delta has flushed, a contradictory finalText "<silent/>" must NOT suppress it.
        yield { kind: "text_delta", text: "Visible start" };
        yield { kind: "turn_completed", status: "completed", finalText: "<silent/>" };
        return;
      }
      if (current === 2) {
        // Incomplete non-silent prefix must flush text_delta BEFORE turn_finished -> ledger_entry.
        yield { kind: "text_delta", text: "<sil" };
        yield { kind: "turn_completed", status: "completed", finalText: "<sil" };
        return;
      }
      // Provider exception after partial "<sil" must flush text_delta before turn_finished.
      yield { kind: "text_delta", text: "<sil" };
      throw new Error("boom mid-stream");
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir: path.join(dir, "data"), defaultProvider: "mock" }),
    });

    const timeline: string[] = [];
    const unsubscribe = runtime.onEvent((ev: RuntimeEvent) => {
      if (ev.type === "text_delta" && ev.ownerId === "main") {
        timeline.push(`text_delta:${ev.text}`);
      } else if (ev.type === "turn_finished" && ev.ownerId === "main") {
        timeline.push(`turn_finished:${ev.status}`);
      } else if (
        ev.type === "ledger_entry" &&
        ev.entry.kind === "message" &&
        ev.entry.role === "assistant"
      ) {
        timeline.push(`ledger_entry:${ev.entry.text}`);
      }
    });

    try {
      runtime.recoverOnStartup();

      // Scenario 0: >512-char silent tag is NOT suppressed.
      const longReply = await runtime.sendMainMessage("Long silent");
      expect(longReply.kind === "message" && longReply.role === "assistant").toBe(true);
      expect(timeline).toEqual([
        `text_delta:${longSilent}`,
        "turn_finished:completed",
        `ledger_entry:${longSilent}`,
      ]);

      // Scenario 1: Visible delta already flushed -> NOT retroactively suppressed by finalText "<silent/>".
      timeline.length = 0;
      const flushedReply = await runtime.sendMainMessage("Contradictory finalText");
      expect(flushedReply.kind === "message" && flushedReply.role === "assistant").toBe(true);
      expect(timeline).toEqual([
        "text_delta:Visible start",
        "turn_finished:completed",
        "ledger_entry:<silent/>",
      ]);

      // Scenario 2: Incomplete prefix emits text_delta -> turn_finished -> ledger_entry.
      timeline.length = 0;
      const partialReply = await runtime.sendMainMessage("Incomplete prefix");
      expect(partialReply.kind === "message" && partialReply.role === "assistant").toBe(true);
      expect(timeline).toEqual(["text_delta:<sil", "turn_finished:completed", "ledger_entry:<sil"]);

      // Scenario 3: Exception mid-stream flushes "<sil" before turn_finished.
      timeline.length = 0;
      await expect(runtime.sendMainMessage("Throw mid-stream")).rejects.toThrow("boom mid-stream");
      expect(timeline).toEqual(["text_delta:<sil", "turn_finished:failed"]);
    } finally {
      unsubscribe();
      await runtime.shutdown();
      store.close();
    }
  });

  it("does not suppress leading-whitespace >512-char <silent/> on internal wakeups", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    const paddedSilent = `${" ".repeat(504)}<silent/>`;
    expect(paddedSilent.length).toBe(513);

    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: paddedSilent };
      yield { kind: "turn_completed", status: "completed", finalText: paddedSilent };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir: path.join(dir, "data"), defaultProvider: "mock" }),
    });

    const timeline: string[] = [];
    const unsubscribe = runtime.onEvent((ev: RuntimeEvent) => {
      if (ev.type === "text_delta" && ev.ownerId === "main") {
        timeline.push(`text_delta:${ev.text.length}`);
      } else if (ev.type === "turn_finished" && ev.ownerId === "main") {
        timeline.push(`turn_finished:${ev.status}`);
      } else if (
        ev.type === "ledger_entry" &&
        ev.entry.kind === "message" &&
        ev.entry.role === "assistant"
      ) {
        timeline.push(`ledger_entry:${ev.entry.text}`);
      }
    });

    try {
      runtime.recoverOnStartup();
      await runtime.wakeMainInternal("[Internal check] Padded silent");
      expect(timeline).toEqual([
        `text_delta:${paddedSilent.length}`,
        "ledger_entry:<silent/>",
        "turn_finished:completed",
      ]);
      const msgs = store.ledger.readTail(20).filter((e) => e.kind === "message");
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({ role: "assistant", text: "<silent/>" });
    } finally {
      unsubscribe();
      await runtime.shutdown();
      store.close();
    }
  });

  it("strips stray leading and standalone ::silent and <silent> directives while preserving code spans and fences", () => {
    expect(
      stripSilentDirectives(
        '::silent{reason="Building packages/cli..."} Everything from this morning is now shipped.',
      ),
    ).toBe("Everything from this morning is now shipped.");
    expect(
      stripSilentDirectives(
        '::silent{reason="Building packages/cli..."}\n\nEverything from this morning is now shipped.',
      ),
    ).toBe("Everything from this morning is now shipped.");
    expect(
      stripSilentDirectives('::silent{reason="Building packages/cli..."}Everything shipped.'),
    ).toBe("Everything shipped.");
    expect(stripSilentDirectives("::silent Done.")).toBe("Done.");
    expect(stripSilentDirectives("::silent{}\nDone.")).toBe("Done.");
    expect(stripSilentDirectives('  ::silent{reason="a"}\n  ::silent{reason="b"}\n  Done!')).toBe(
      "Done!",
    );
    expect(stripSilentDirectives("<silent/> Everything shipped.")).toBe("Everything shipped.");
    expect(stripSilentDirectives("<silent>waiting</silent>\n\nEverything shipped.")).toBe(
      "Everything shipped.",
    );
    expect(stripSilentDirectives('::silent{reason="Wait for \\"build\\" {cli}"} Ready.')).toBe(
      "Ready.",
    );
    expect(stripSilentDirectives('::silent{reason="only silent"}')).toBe("");

    // Standalone middle/trailing lines collapse blank lines cleanly.
    expect(
      stripSilentDirectives('First part.\n\n::silent{reason="checking tests"}\n\nSecond part.'),
    ).toBe("First part.\n\nSecond part.");
    expect(stripSilentDirectives('First part.\n\n::silent{reason="done"}')).toBe("First part.");

    // Inline code spans, mid-sentence prose, identifiers, and fenced code blocks stay untouched.
    const inlineCode = 'Use `::silent{reason="brief reason"}` or `<silent/>` when nothing changed.';
    expect(stripSilentDirectives(inlineCode)).toBe(inlineCode);
    expect(stripSilentDirectives("Done! ::silent")).toBe("Done! ::silent");
    expect(stripSilentDirectives("::silentfoo bar")).toBe("::silentfoo bar");
    expect(stripSilentDirectives(':::silent{reason="x"} bar')).toBe(':::silent{reason="x"} bar');

    const fenced = [
      "Example:",
      "",
      "```md",
      '::silent{reason="example"}',
      "::silent",
      "<silent/>",
      "<silent>note</silent>",
      "```",
    ].join("\n");
    expect(stripSilentDirectives(fenced)).toBe(fenced);

    // Overall message may exceed 512 chars when a bounded leading marker precedes real prose.
    const longProse = `Shipped details: ${"a".repeat(700)}.`;
    expect(stripSilentDirectives(`::silent{reason="Building..."} ${longProse}`)).toBe(longProse);

    // Over-cap individual markers (>512 chars) are left untouched (fail closed).
    const overCapMarker = `<silent>${"x".repeat(MAX_SILENT_OUTPUT_PREFIX_LENGTH)}</silent>`;
    expect(stripSilentDirectives(overCapMarker)).toBe(overCapMarker);
    expect(stripSilentDirectives(`${overCapMarker} trailing`)).toBe(`${overCapMarker} trailing`);
  });

  it("strips leading ::silent{reason=...} emitted before prose in one turn without flashing or leaking", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    let turnIdx = 0;
    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      const current = turnIdx++;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (current === 0) {
        const chunks = [
          "::sil",
          'ent{reason="Building packages/cli..."}',
          " Everything from this morning is now shipped.",
        ];
        for (const chunk of chunks) {
          yield { kind: "text_delta", text: chunk };
        }
        yield { kind: "turn_completed", status: "completed", finalText: chunks.join("") };
        return;
      }
      if (current === 1) {
        // Consecutive silent markers before prose in a single turn.
        const chunks = [
          '::silent{reason="Step 1"}',
          ' ::silent{reason="Step 2"}',
          " Final update.",
        ];
        for (const chunk of chunks) {
          yield { kind: "text_delta", text: chunk };
        }
        yield { kind: "turn_completed", status: "completed", finalText: chunks.join("") };
        return;
      }
      // Internal wakeup with multi-step ::silent prefix followed by real prose.
      const wakeChunks = ['::silent{reason="Checking tests..."}', " Build is green and ready."];
      for (const chunk of wakeChunks) {
        yield { kind: "text_delta", text: chunk };
      }
      yield { kind: "turn_completed", status: "completed", finalText: wakeChunks.join("") };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir: path.join(dir, "data"), defaultProvider: "mock" }),
    });

    const streamed: string[] = [];
    const unsubscribe = runtime.onEvent((ev: RuntimeEvent) => {
      if (ev.type === "text_delta" && ev.ownerId === "main") {
        streamed.push(ev.text);
      }
    });

    try {
      runtime.recoverOnStartup();

      const first = await runtime.sendMainMessage("Ship it");
      expect(first.kind === "message" && first.role === "assistant").toBe(true);
      expect(first.kind === "message" ? first.text : "").toBe(
        "Everything from this morning is now shipped.",
      );
      expect(streamed.join("")).toBe("Everything from this morning is now shipped.");

      streamed.length = 0;
      const second = await runtime.sendMainMessage("Status?");
      expect(second.kind === "message" && second.role === "assistant").toBe(true);
      expect(second.kind === "message" ? second.text : "").toBe("Final update.");
      expect(streamed.join("")).toBe("Final update.");

      streamed.length = 0;
      await runtime.wakeMainInternal("[Internal check] Build");
      expect(streamed.join("")).toBe("Build is green and ready.");
      const latest = store.ledger
        .readTail(10)
        .filter((e) => e.kind === "message")
        .at(-1);
      expect(latest).toMatchObject({ role: "assistant", text: "Build is green and ready." });
    } finally {
      unsubscribe();
      await runtime.shutdown();
      store.close();
    }
  });

  it("handles quote/brace split, indented code, multiline backtick spans, multiline <silent>, and O(n) malformed input", async () => {
    // 1. Premature-release guard across EVERY split boundary inside `::silent{reason="ok"}`.
    const partialBoundaries = [
      "::silent{",
      "::silent{r",
      "::silent{reason",
      "::silent{reason ",
      "::silent{reason=",
      "::silent{reason= ",
      '::silent{reason="ok"',
      '::silent{reason="ok" ',
      '::silent{reason="a\\',
    ];
    for (const partial of partialBoundaries) {
      expect(isPotentialSilentOutputPrefix(partial), partial).toBe(true);
    }
    expect(isPotentialSilentOutputPrefix('::silent{reason="ok" x')).toBe(false);
    expect(isPotentialSilentOutputPrefix("::silent{r e")).toBe(false);

    // 2. O(n) linear runtime on 5,000 repeated malformed `::silent{reason="...` lines.
    const pathological = Array.from({ length: 5_000 }, (_, i) => `::silent{reason="line ${i}`).join(
      "\n",
    );
    const startMs = performance.now();
    expect(stripSilentDirectives(pathological)).toBe(pathological);
    expect(performance.now() - startMs).toBeLessThan(500);

    // 3. Indented Markdown code blocks (>=4 spaces or tab) stay verbatim at start and mid-message.
    expect(stripSilentDirectives("    ::silent\n    code")).toBe("    ::silent\n    code");
    expect(stripSilentDirectives("\t::silent\n\tcode")).toBe("\t::silent\n\tcode");
    expect(stripSilentDirectives('::silent{reason="a"}\n    code')).toBe("    code");
    expect(stripSilentDirectives("Intro\n\n    ::silent\n    code")).toBe(
      "Intro\n\n    ::silent\n    code",
    );
    expect(stripSilentDirectives("Intro\n\n \t::silent\n \tcode")).toBe(
      "Intro\n\n \t::silent\n \tcode",
    );

    // Multiline backtick code spans stay completely untouched.
    const multiSpan = "Here is `open\n::silent\nclose` after.";
    expect(stripSilentDirectives(multiSpan)).toBe(multiSpan);
    const doubleSpan = 'Here is ``open `\n::silent{reason="x"}\nclose`` after.';
    expect(stripSilentDirectives(doubleSpan)).toBe(doubleSpan);

    // 5. Multiline legacy `<silent>...\n...</silent>` between prose is stripped cleanly.
    expect(
      stripSilentDirectives("Before.\n\n<silent>\nline one\nline two\n</silent>\n\nAfter."),
    ).toBe("Before.\n\nAfter.");
    // 6. Malformed nested `<silent>\n<silent>x</silent>\n</silent>` keeps inner tags verbatim.
    expect(
      stripSilentDirectives(
        "Before.\n\n<silent>\nnested <silent>tag</silent>\n</silent>\n\nAfter.",
      ),
    ).toBe("Before.\n\n<silent>\nnested <silent>tag</silent>\n</silent>\n\nAfter.");
    expect(
      stripSilentDirectives("Before.\n\n<silent>\n<silent>x</silent>\n</silent>\n\nAfter."),
    ).toBe("Before.\n\n<silent>\n<silent>x</silent>\n</silent>\n\nAfter.");
    expect(stripSilentDirectives("<silent>\n<silent>x</silent>\n</silent>")).toBe(
      "<silent>\n<silent>x</silent>\n</silent>",
    );

    // Leading blank line(s) before indented code preserve both blank line and indentation verbatim.
    expect(stripSilentDirectives("\n    ::silent\n    code")).toBe("\n    ::silent\n    code");
    expect(stripSilentDirectives("\n\n\t::silent\n\tcode")).toBe("\n\n\t::silent\n\tcode");

    // Unclosed outer `<silent>` containing a balanced inner `<silent>x</silent>` stays intact.
    expect(stripSilentDirectives("<silent>\nhello\n<silent>x</silent>")).toBe(
      "<silent>\nhello\n<silent>x</silent>",
    );

    // 8,000 repeated unclosed `<silent>` lines run strictly in O(n) (< 250ms).
    const unclosed8k = Array.from({ length: 8_000 }, () => "<silent>").join("\n");
    const unclosedStart = performance.now();
    expect(stripSilentDirectives(unclosed8k)).toBe(unclosed8k);
    expect(performance.now() - unclosedStart).toBeLessThan(250);

    // End-to-end streaming test splitting right after `reason ` AND after closing quote before `}`.
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));
    let turnNum = 0;
    const adapter = new MockProviderAdapter("mock", async function* ({ input }) {
      const chunks =
        turnNum++ === 0
          ? ['::silent{reason="ok"', "} ", "Clean update."]
          : ["::silent{reason ", '= "ok"', "} ", "Second update."];
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      for (const chunk of chunks) {
        yield { kind: "text_delta", text: chunk };
      }
      yield { kind: "turn_completed", status: "completed", finalText: chunks.join("") };
    });
    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ dataDir: path.join(dir, "data"), defaultProvider: "mock" }),
    });
    const streamed: string[] = [];
    const unsubscribe = runtime.onEvent((ev: RuntimeEvent) => {
      if (ev.type === "text_delta" && ev.ownerId === "main") streamed.push(ev.text);
    });
    try {
      runtime.recoverOnStartup();
      const reply = await runtime.sendMainMessage("Check split");
      expect(streamed.join("")).toBe("Clean update.");
      expect(reply.kind === "message" ? reply.text : "").toBe("Clean update.");

      streamed.length = 0;
      const reply2 = await runtime.sendMainMessage("Check space after reason");
      expect(streamed.join("")).toBe("Second update.");
      expect(reply2.kind === "message" ? reply2.text : "").toBe("Second update.");
    } finally {
      unsubscribe();
      await runtime.shutdown();
      store.close();
    }
  });
});
