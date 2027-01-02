import { afterEach, describe, expect, it, vi } from "vitest";
import { FkdClient, FkdError } from "../src/lib/api";
import { createDemoBackend } from "../src/lib/demo";
import { mountEmbedBridge, parseEmbedCommand, type TourStatePayload } from "../src/lib/embed";
import {
  TOUR_ATTENTION_DECISION_ID,
  TOUR_WIKI_CHECKOUT_PATH,
  TOUR_WORKER_IDS,
} from "../src/lib/tour-fixture";
import {
  BEAT_DURATION_MS,
  createTourPlayer,
  type TourBackendAdapter,
  type TourPlayerState,
} from "../src/lib/tour-player";
import type {
  AttentionItem,
  LedgerEntry,
  ThreadEvent,
  ThreadRecord,
  Topic,
} from "../src/lib/types";

function makeHarness(opts?: { reducedMotion?: boolean; autoAdvanceBeats?: boolean }) {
  const ledger: LedgerEntry[] = [];
  const threads = new Map<string, ThreadRecord>();
  const threadEvents = new Map<string, ThreadEvent[]>();
  let attention: AttentionItem[] = [];
  let topics: Topic[] = [];
  let latestSeq = 0;
  let wikiOpened: { path: string; title: string } | null = null;
  let benchClosedCount = 0;
  let mainChatShownCount = 0;
  const states: TourPlayerState[] = [];

  const backend: TourBackendAdapter = {
    resetTourState(_beat, empty) {
      if (empty) {
        ledger.length = 0;
        threads.clear();
        threadEvents.clear();
        attention = [];
        latestSeq = 0;
      }
    },
    pushLedgerEntry(entry) {
      if (entry.seq > latestSeq) latestSeq = entry.seq;
      ledger.push(entry);
    },
    upsertThread(thread, events) {
      threads.set(thread.id, thread);
      if (events) threadEvents.set(thread.id, [...events]);
    },
    appendThreadEvent(threadId, event) {
      const list = threadEvents.get(threadId) ?? [];
      list.push(event);
      threadEvents.set(threadId, list);
    },
    setAttention(items) {
      attention = [...items];
    },
    setTopics(nextTopics) {
      topics = [...nextTopics];
    },
    getLatestSeq: () => latestSeq,
  };

  const player = createTourPlayer({
    backend,
    ui: {
      openWiki(path, title) {
        wikiOpened = { path, title };
      },
      closeBench() {
        benchClosedCount += 1;
      },
      showMainChat() {
        mainChatShownCount += 1;
      },
      onStateChange(next) {
        states.push(next);
      },
    },
    nowIso: () => "2027-01-02T03:40:00.000Z",
    reducedMotion: opts?.reducedMotion ?? false,
    autoAdvanceBeats: opts?.autoAdvanceBeats ?? true,
  });

  return {
    player,
    ledger,
    threads,
    threadEvents,
    getAttention: () => attention,
    getTopics: () => topics,
    getWikiOpened: () => wikiOpened,
    getBenchClosedCount: () => benchClosedCount,
    getMainChatShownCount: () => mainChatShownCount,
    states,
  };
}

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, "window");
});

describe("tour simulation player choreography", () => {
  it("starts on idle peak state with 3 active agents ready", () => {
    const h = makeHarness();
    expect(h.player.getState().beat).toBe("tour-fork");
    expect(h.player.getState().status).toBe("idle");
    expect(h.player.getState().activeWorkers).toBe(3);
    expect(h.player.getPendingTimerCount()).toBe(0);
    h.player.destroy();
  });

  it("plays 0 -> 1 -> 2 -> 3 simultaneous active agents, instant Main reply, staggered merges, then Beat 2 & Beat 3", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ autoAdvanceBeats: true });
    const activeSnapshots: number[] = [];

    h.player.play("tour-fork");
    expect(h.player.getState().status).toBe("playing");

    // t=0..1600ms -> Worker 1 active
    await vi.advanceTimersByTimeAsync(1600);
    activeSnapshots.push([...h.threads.values()].filter((t) => t.status === "active").length);
    expect(h.threads.get(TOUR_WORKER_IDS.promo)?.status).toBe("active");

    // t=5550ms -> Workers 1 & 2 active simultaneously
    await vi.advanceTimersByTimeAsync(3950);
    activeSnapshots.push([...h.threads.values()].filter((t) => t.status === "active").length);
    expect(h.threads.get(TOUR_WORKER_IDS.copy)?.status).toBe("active");

    // t=9500ms -> ALL 3 workers active simultaneously
    await vi.advanceTimersByTimeAsync(3950);
    activeSnapshots.push([...h.threads.values()].filter((t) => t.status === "active").length);
    expect(h.threads.get(TOUR_WORKER_IDS.webhook)?.status).toBe("active");
    expect(activeSnapshots).toEqual([1, 2, 3]);

    // t=16450ms -> Main answers quick check INSTANTLY while all 3 workers remain active
    await vi.advanceTimersByTimeAsync(6950);
    expect([...h.threads.values()].filter((t) => t.status === "active")).toHaveLength(3);
    expect(h.ledger.some((e) => e.kind === "message" && e.text.includes("14 days max"))).toBe(true);
    // Live tool calls streamed into all 3 workers
    expect(
      (h.threadEvents.get(TOUR_WORKER_IDS.promo) ?? []).some((e) => e.kind === "tool_result"),
    ).toBe(true);
    expect(
      (h.threadEvents.get(TOUR_WORKER_IDS.copy) ?? []).some((e) => e.kind === "tool_result"),
    ).toBe(true);
    expect(
      (h.threadEvents.get(TOUR_WORKER_IDS.webhook) ?? []).some((e) => e.kind === "tool_result"),
    ).toBe(true);

    // t=21650ms -> Worker 2 (copy) lands first
    await vi.advanceTimersByTimeAsync(5200);
    expect(h.threads.get(TOUR_WORKER_IDS.copy)?.status).toBe("landed");
    expect(h.threads.get(TOUR_WORKER_IDS.promo)?.status).toBe("active");
    expect(h.threads.get(TOUR_WORKER_IDS.webhook)?.status).toBe("active");

    // t=24150ms -> Worker 1 (promo) lands second
    await vi.advanceTimersByTimeAsync(2500);
    expect(h.threads.get(TOUR_WORKER_IDS.promo)?.status).toBe("landed");
    expect(h.threads.get(TOUR_WORKER_IDS.webhook)?.status).toBe("active");

    // t=27850ms -> Worker 3 (webhook) lands last + summary posts at 27800ms
    await vi.advanceTimersByTimeAsync(3700);
    expect(h.threads.get(TOUR_WORKER_IDS.webhook)?.status).toBe("landed");
    expect(
      h.ledger.some((e) => e.kind === "message" && e.text.includes("All 3 agents merged:")),
    ).toBe(true);

    // Advance past Beat 1 end -> auto-advances to Beat 2 (Wiki)
    await vi.advanceTimersByTimeAsync(BEAT_DURATION_MS["tour-fork"] - 27850 + 100);
    expect(h.player.getState().beat).toBe("tour-wiki");

    // Advance into Beat 2 Wiki reveal (at 6400ms)
    await vi.advanceTimersByTimeAsync(6600);
    expect(h.getWikiOpened()).toEqual({
      path: TOUR_WIKI_CHECKOUT_PATH,
      title: "Checkout Pricing Doctrine",
    });

    // Advance into Beat 3 (Monologue) and end
    await vi.advanceTimersByTimeAsync(
      BEAT_DURATION_MS["tour-wiki"] + BEAT_DURATION_MS["tour-monologue"],
    );
    expect(h.player.getState().beat).toBe("tour-monologue");
    expect(h.player.getState().status).toBe("ended");
    expect(h.getAttention()).toHaveLength(1);
    expect(h.getAttention()[0]?.id).toBe(TOUR_ATTENTION_DECISION_ID);
    expect(h.player.getPendingTimerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    h.player.destroy();
  });

  it("cancels every timer on pause, beat switch, and destroy without duplicating entries on resume", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ autoAdvanceBeats: false });

    h.player.play("tour-fork");
    await vi.advanceTimersByTimeAsync(5600);
    const countAtPause = h.ledger.length;
    h.player.pause();
    expect(h.player.getState().status).toBe("paused");
    expect(h.player.getPendingTimerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // No events fire while paused
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.ledger).toHaveLength(countAtPause);

    // Resume continues cleanly without duplicating earlier entries
    h.player.resume();
    expect(h.player.getState().status).toBe("playing");
    await vi.advanceTimersByTimeAsync(4000);
    const ids = h.ledger.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(h.threads.get(TOUR_WORKER_IDS.webhook)?.status).toBe("active");

    // Switching beats clears every pending timer
    h.player.selectBeat("tour-wiki");
    expect(h.player.getState().status).toBe("idle");
    expect(h.player.getPendingTimerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Destroy during active play clears every timer
    h.player.play("tour-monologue");
    expect(h.player.getPendingTimerCount()).toBeGreaterThan(0);
    h.player.destroy();
    expect(h.player.getPendingTimerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips per-char typing timers under prefers-reduced-motion", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ reducedMotion: true, autoAdvanceBeats: false });
    h.player.play("tour-fork");
    await vi.advanceTimersByTimeAsync(10);
    expect(h.player.getState().typingText).toBe("Fix the checkout promo code bug on annual plans.");
    expect(h.player.getPendingTimerCount()).toBe(1);
    h.player.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes typing animation cleanly after pausing mid-prompt", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ autoAdvanceBeats: false });
    h.player.play("tour-fork");
    await vi.advanceTimersByTimeAsync(500);
    const typedAtPause = h.player.getState().typingText;
    expect(typedAtPause.length).toBeGreaterThan(0);
    expect(typedAtPause.length).toBeLessThan(
      "Fix the checkout promo code bug on annual plans.".length,
    );

    h.player.pause();
    expect(h.player.getPendingTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.player.getState().typingText).toBe(typedAtPause);

    h.player.resume();
    await vi.advanceTimersByTimeAsync(950);
    expect(h.player.getState().typingText).toBe("Fix the checkout promo code bug on annual plans.");
    h.player.destroy();
  });

  it("clears the Ship now hint after either Ship now or Hold for Monday is chosen", async () => {
    vi.useFakeTimers();
    const h = makeHarness({ autoAdvanceBeats: false });
    h.player.play("tour-monologue");
    await vi.advanceTimersByTimeAsync(BEAT_DURATION_MS["tour-monologue"] + 50);
    expect(h.player.getState().status).toBe("ended");
    expect(h.player.getState().stepLabel).toContain("Ship now");

    h.player.markDecisionResolved("Hold for Monday");
    expect(h.player.getState().stepLabel).not.toContain("try clicking Ship now");
    expect(h.player.getState().stepLabel).toContain("Hold for Monday");

    h.player.selectBeat("tour-monologue");
    expect(h.player.getState().stepLabel).toContain("try clicking Ship now");
    h.player.markDecisionResolved("Ship now");
    expect(h.player.getState().stepLabel).not.toContain("try clicking Ship now");
    expect(h.player.getState().stepLabel).toContain("Ship now");
    h.player.destroy();
  });
});

describe("tour backend read-only guardrails", () => {
  it("blocks arbitrary free-text messages, forks, steers, and review sends in tour mode while keeping ?demo=1 editable", async () => {
    const tourBackend = createDemoBackend({ fixture: "tour" });
    const tourClient = new FkdClient({
      baseUrl: "http://demo.fkd",
      transport: tourBackend.transport,
    });

    await expect(tourClient.sendMessage("main", "hello world")).rejects.toThrow(FkdError);
    await expect(
      tourClient.forkBranch({ title: "Sneaky", prompt: "do something", role: "worker" }),
    ).rejects.toThrow(FkdError);

    const directRes = await tourBackend.transport.request({
      method: "POST",
      url: "http://demo.fkd/api/v1/threads/thr_tour_promo/message",
      headers: [["content-type", "application/json"]],
      body: JSON.stringify({ text: "free text" }),
    });
    expect(directRes.status).toBe(403);

    const steerRes = await tourBackend.transport.request({
      method: "POST",
      url: "http://demo.fkd/api/v1/threads/thr_tour_promo/steer",
      headers: [["content-type", "application/json"]],
      body: JSON.stringify({ message: "override" }),
    });
    expect(steerRes.status).toBe(403);

    const reviewRes = await tourBackend.transport.request({
      method: "POST",
      url: "http://demo.fkd/api/v1/reviews/send",
      headers: [["content-type", "application/json"]],
      body: JSON.stringify({ items: [] }),
    });
    expect(reviewRes.status).toBe(403);

    // Regular ?demo=1 backend remains fully interactive
    const demoBackend = createDemoBackend({ fixture: "default" });
    const demoClient = new FkdClient({
      baseUrl: "http://demo.fkd",
      transport: demoBackend.transport,
    });
    await expect(demoClient.sendMessage("main", "What can I do here?")).resolves.toMatchObject({
      accepted: true,
    });
  });
});

describe("embed tour playback postMessage protocol", () => {
  it("parses play/pause/replay/autoplay commands and rejects malformed payloads", () => {
    expect(parseEmbedCommand({ type: "pitchfork:embed-play" })).toEqual({
      type: "pitchfork:embed-play",
    });
    expect(parseEmbedCommand({ type: "pitchfork:embed-play", beat: "tour-wiki" })).toEqual({
      type: "pitchfork:embed-play",
      beat: "tour-wiki",
    });
    expect(parseEmbedCommand({ type: "pitchfork:embed-play", beat: "invalid" })).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-pause" })).toEqual({
      type: "pitchfork:embed-pause",
    });
    expect(parseEmbedCommand({ type: "pitchfork:embed-replay", beat: "tour-fork" })).toEqual({
      type: "pitchfork:embed-replay",
      beat: "tour-fork",
    });
    expect(parseEmbedCommand({ type: "pitchfork:embed-replay", beat: 123 })).toBeNull();
    expect(
      parseEmbedCommand({
        type: "pitchfork:embed-scenario",
        scenario: "tour-fork",
        autoplay: true,
      }),
    ).toEqual({
      type: "pitchfork:embed-scenario",
      scenario: "tour-fork",
      autoplay: true,
    });
    // Reject non-boolean autoplay and unknown/extra keys strictly
    expect(
      parseEmbedCommand({
        type: "pitchfork:embed-scenario",
        scenario: "tour-fork",
        autoplay: "yes",
      }),
    ).toBeNull();
    expect(
      parseEmbedCommand({
        type: "pitchfork:embed-scenario",
        scenario: "tour-fork",
        extra: true,
      }),
    ).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-pause", beat: "tour-fork" })).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-play", extra: 1 })).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-replay", extra: 1 })).toBeNull();
    expect(
      parseEmbedCommand({ type: "pitchfork:embed-theme", theme: "mist", extra: 1 }),
    ).toBeNull();
  });

  it("dispatches inbound tour commands and emits outbound pitchfork:tour-state", async () => {
    const listeners = new Set<(event: unknown) => void>();
    const postMessage = vi.fn();
    const parent = { postMessage };
    const win = {
      location: { search: "?embed=1&tour=1", origin: "https://app.test" },
      parent,
      addEventListener: (_t: string, fn: (e: unknown) => void) => listeners.add(fn),
      removeEventListener: (_t: string, fn: (e: unknown) => void) => listeners.delete(fn),
    };
    Object.defineProperty(globalThis, "window", { value: win, configurable: true });

    const onTourPlay = vi.fn();
    const onTourPause = vi.fn();
    const onTourReplay = vi.fn();
    const onScenario = vi.fn();

    const bridge = mountEmbedBridge({
      getTheme: () => "mineral",
      onTheme: vi.fn(),
      onScenario,
      onTourPlay,
      onTourPause,
      onTourReplay,
    });

    const send = (data: unknown) => {
      for (const fn of listeners) fn({ origin: "https://app.test", source: parent, data });
    };

    send({ type: "pitchfork:embed-play", beat: "tour-fork" });
    send({ type: "pitchfork:embed-pause" });
    send({ type: "pitchfork:embed-replay", beat: "tour-wiki" });
    send({ type: "pitchfork:embed-scenario", scenario: "tour-monologue", autoplay: true });
    await Promise.resolve();

    expect(onTourPlay).toHaveBeenCalledWith("tour-fork");
    expect(onTourPause).toHaveBeenCalledTimes(1);
    expect(onTourReplay).toHaveBeenCalledWith("tour-wiki");
    expect(onScenario).toHaveBeenCalledWith("tour-monologue", { autoplay: true });

    bridge.notifyTourState({
      beat: "tour-fork",
      status: "playing",
      activeWorkers: 3,
      stepLabel: "3 agents working simultaneously",
    });
    const expected: TourStatePayload = {
      type: "pitchfork:tour-state",
      beat: "tour-fork",
      status: "playing",
      activeWorkers: 3,
      stepLabel: "3 agents working simultaneously",
    };
    expect(postMessage).toHaveBeenCalledWith(expected, "https://app.test");
    bridge.destroy();
  });
});
