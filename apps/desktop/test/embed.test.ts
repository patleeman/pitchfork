import { afterEach, describe, expect, it, vi } from "vitest";
import { FkdClient } from "../src/lib/api";
import { saveConnection, testConnection } from "../src/lib/app/connection";
import { readDraft, readReplyTargetDraft, writeDraft } from "../src/lib/composer-draft";
import { createDemoBackend } from "../src/lib/demo";
import { readDictationDeviceId, writeDictationDeviceId } from "../src/lib/dictation";
import {
  EMBED_SCENARIO_IDS,
  EMBED_THEME_IDS,
  type EmbedBridge,
  type EmbedScenario,
  embedThemeFromSearch,
  isEmbedRequest,
  mountEmbedBridge,
  parseEmbedCommand,
  wantsDemoMode,
} from "../src/lib/embed";
import { loadPrefs, savePrefs } from "../src/lib/prefs";
import { readSavedDrafts, writeSavedDrafts } from "../src/lib/saved-drafts";
import type { ServerEvent } from "../src/lib/types";
import { hasUnsentComposerDraft } from "../src/lib/ui-bundle";
import { readCollapsedWikiSections, writeCollapsedWikiSections } from "../src/lib/wiki-tree";

interface WindowDouble {
  location: { search: string; origin: string };
  parent: { postMessage: ReturnType<typeof vi.fn> };
  addEventListener: (type: string, listener: (event: unknown) => void) => () => void;
  removeEventListener: (type: string, listener: (event: unknown) => void) => void;
  dispatch: (event: unknown) => void;
}

function installWindow(search: string): WindowDouble {
  const listeners = new Set<(event: unknown) => void>();
  const windowDouble: WindowDouble = {
    location: { search, origin: "https://app.test" },
    parent: { postMessage: vi.fn() },
    addEventListener(_type, listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
    dispatch(event) {
      for (const listener of [...listeners]) listener(event);
    },
  };
  Object.defineProperty(globalThis, "window", { value: windowDouble, configurable: true });
  globalThis.requestAnimationFrame = ((callback: () => void) => {
    callback();
    return 1;
  }) as unknown as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = vi.fn();
  return windowDouble;
}

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "localStorage");
});

describe("embed URL bootstrap", () => {
  it("forces demo mode for embed=1 and preserves regular demo and live behavior", () => {
    expect(isEmbedRequest("?embed=1")).toBe(true);
    expect(wantsDemoMode("?embed=1")).toBe(true);
    expect(wantsDemoMode("?demo=1")).toBe(true);
    expect(wantsDemoMode("?fixture=stress")).toBe(false);
    expect(wantsDemoMode("?embed=0&demo=0")).toBe(false);
  });

  it("validates all five initial themes and rejects unsupported parameters", () => {
    for (const theme of EMBED_THEME_IDS) {
      expect(embedThemeFromSearch(`?embed=1&theme=${theme}`)).toBe(theme);
    }
    expect(embedThemeFromSearch("?embed=1&theme=unknown")).toBeNull();
    expect(embedThemeFromSearch("?theme=mist")).toBeNull();
    expect(embedThemeFromSearch("?embed=1")).toBeNull();
  });
});

describe("embed preference isolation", () => {
  it("never reads or writes localStorage in an embedded session", async () => {
    const getItem = vi.fn(() => JSON.stringify({ theme: "cobalt" }));
    const setItem = vi.fn();
    const removeItem = vi.fn();
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem, setItem, removeItem },
      configurable: true,
    });
    installWindow("?embed=1&theme=mist");

    const loaded = loadPrefs(false);
    savePrefs({ ...loaded, theme: "alabaster" }, false);
    expect(loaded.theme).toBe("mineral");
    expect(readDraft("pitchfork:draft:main")).toBe("");
    writeDraft("pitchfork:draft:main", "hello");
    expect(readReplyTargetDraft()).toBeNull();
    expect(readSavedDrafts("main")).toEqual([]);
    expect(writeSavedDrafts("main", [])).toEqual({ ok: true });
    expect(readDictationDeviceId()).toBe("");
    writeDictationDeviceId("mic-1");
    expect(readCollapsedWikiSections().size).toBe(0);
    writeCollapsedWikiSections(new Set(["/domains"]));
    expect(
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
      }),
    ).toBe(false);
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();

    installWindow("?demo=1");
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem, setItem, removeItem },
      configurable: true,
    });
    expect(loadPrefs(false).theme).toBe("cobalt");
  });

  it("short-circuits Settings connection probes and saves in an embedded session", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("fetch must not run in embed mode");
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      installWindow("?embed=1&theme=mineral");
      const result = await testConnection("https://evil.example:9999", "secret");
      expect(result.ok).toBe(true);
      await expect(saveConnection("https://evil.example:9999", "secret")).resolves.toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("same-origin embed bridge", () => {
  it("accepts only validated same-origin commands", () => {
    const windowDouble = installWindow("?embed=1");
    const onTheme = vi.fn();
    const onScenario = vi.fn();
    const bridge = mountEmbedBridge({ getTheme: () => "mineral", onTheme, onScenario });

    expect(parseEmbedCommand(null)).toBeNull();
    expect(parseEmbedCommand("pitchfork:embed-theme")).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-theme", theme: "unknown" })).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-scenario", scenario: "unknown" })).toBeNull();
    expect(parseEmbedCommand({ type: "pitchfork:embed-theme", theme: "mist" })).toEqual({
      type: "pitchfork:embed-theme",
      theme: "mist",
    });

    windowDouble.dispatch({
      origin: "https://evil.test",
      source: windowDouble.parent,
      data: { type: "pitchfork:embed-theme", theme: "alabaster" },
    });
    windowDouble.dispatch({
      origin: "https://app.test",
      source: null,
      data: { type: "pitchfork:embed-theme", theme: "spruce" },
    });
    windowDouble.dispatch({
      origin: "https://app.test",
      source: {},
      data: { type: "pitchfork:embed-theme", theme: "cobalt" },
    });
    windowDouble.dispatch({
      origin: "https://app.test",
      source: windowDouble.parent,
      data: null,
    });
    windowDouble.dispatch({
      origin: "https://app.test",
      source: windowDouble.parent,
      data: "bad",
    });
    windowDouble.dispatch({
      origin: "https://app.test",
      source: windowDouble.parent,
      data: { type: "pitchfork:embed-theme", theme: "mist" },
    });
    windowDouble.dispatch({
      origin: "https://app.test",
      source: windowDouble.parent,
      data: { type: "pitchfork:embed-scenario", scenario: "wiki" },
    });
    expect(onTheme).toHaveBeenCalledTimes(1);
    expect(onTheme).toHaveBeenCalledWith("mist");
    expect(onScenario).toHaveBeenCalledTimes(1);
    expect(onScenario).toHaveBeenCalledWith("wiki");

    bridge.destroy();
    windowDouble.dispatch({
      origin: "https://app.test",
      source: windowDouble.parent,
      data: { type: "pitchfork:embed-theme", theme: "cobalt" },
    });
    expect(onTheme).toHaveBeenCalledTimes(1);
  });

  it("runs every guided scenario through the host callback", async () => {
    const windowDouble = installWindow("?embed=1");
    const scenarios: EmbedScenario[] = [];
    const bridge = mountEmbedBridge({
      getTheme: () => "mist",
      onTheme: vi.fn(),
      onScenario: vi.fn((scenario) => {
        scenarios.push(scenario);
      }),
    });
    for (const scenario of EMBED_SCENARIO_IDS) {
      windowDouble.dispatch({
        origin: "https://app.test",
        source: windowDouble.parent,
        data: { type: "pitchfork:embed-scenario", scenario },
      });
    }
    await Promise.resolve();
    expect(scenarios).toEqual(EMBED_SCENARIO_IDS);
    bridge.destroy();
  });

  it("emits one ready message with the current theme and same-origin target", () => {
    const windowDouble = installWindow("?embed=1&theme=mist");
    let bridge: EmbedBridge | null = null;
    bridge = mountEmbedBridge({
      getTheme: () => "mist",
      onTheme: vi.fn(),
      onScenario: vi.fn(),
    });
    bridge.notifyReady();
    bridge.notifyReady();
    expect(windowDouble.parent.postMessage).toHaveBeenCalledTimes(1);
    expect(windowDouble.parent.postMessage).toHaveBeenCalledWith(
      { type: "pitchfork:embed-ready", theme: "mist" },
      "https://app.test",
    );
    bridge.destroy();
    bridge.notifyReady();
    expect(windowDouble.parent.postMessage).toHaveBeenCalledTimes(1);
  });
});

describe("interactive demo replies", () => {
  it("forks a real Worker, streams tool events, and posts a Main summary", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));
    await expect(
      client.sendMessage("main", "Fork a worker and audit the build"),
    ).resolves.toMatchObject({
      accepted: true,
      action: "dispatched",
    });
    await vi.advanceTimersByTimeAsync(1600);

    const forked = events.find(
      (event) => event.type === "thread_updated" && event.thread.role === "worker",
    );
    expect(forked?.type === "thread_updated" && forked.thread.status).toBe("active");
    const workerId = forked?.type === "thread_updated" ? forked.thread.id : "";
    expect(events.some((event) => event.type === "tool_call" && event.tool === "read_file")).toBe(
      true,
    );
    expect(events.some((event) => event.type === "tool_call" && event.tool === "run_tests")).toBe(
      true,
    );
    expect(
      events.some(
        (event) =>
          event.type === "thread_event" &&
          event.threadId === workerId &&
          event.event.kind === "tool_call" &&
          ["read_file", "run_tests"].includes(event.event.tool),
      ),
    ).toBe(true);
    expect(workerId).not.toBe("");
    const detail = await client.thread(workerId);
    expect(detail.thread?.status).toBe("ready_to_land");
    expect(
      events
        .filter((event) => event.type === "thread_updated")
        .map((event) => event.type === "thread_updated" && [event.thread.id, event.thread.status]),
    ).toContainEqual([workerId, "ready_to_land"]);
    const summary = events.find(
      (event) =>
        event.type === "ledger_entry" &&
        event.entry.kind === "message" &&
        event.entry.role === "assistant" &&
        event.entry.text.includes("Worker **Live worker audit**"),
    );
    expect(summary).toBeTruthy();
    subscription.close();
  });

  it("creates an inspectable Wiki proposal and serves it in the inbox", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));
    await client.sendMessage("main", "Remember this interface preference");
    await vi.advanceTimersByTimeAsync(900);

    const created = events.find((event) => event.type === "wiki_proposal_created");
    expect(created?.type === "wiki_proposal_created" && created.proposal.diffText).toContain(
      "Keep interactive demos",
    );
    const inbox = await client.inbox();
    expect(inbox.proposals).toHaveLength(2);
    expect(inbox.proposals[0]?.status).toBe("pending");
    subscription.close();
  });

  it("returns clickable Page, Design, and helpful general replies", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));
    await client.sendMessage("main", "Open the spec");
    await vi.advanceTimersByTimeAsync(900);
    expect(
      events.some(
        (event) =>
          event.type === "ledger_entry" &&
          event.entry.kind === "message" &&
          event.entry.text?.includes("::page{"),
      ),
    ).toBe(true);

    await client.sendMessage("main", "Show the prototype");
    await vi.advanceTimersByTimeAsync(900);
    expect(
      events.some(
        (event) =>
          event.type === "ledger_entry" &&
          event.entry.kind === "message" &&
          event.entry.text?.includes("::design{"),
      ),
    ).toBe(true);

    await client.sendMessage("main", "What can I do here?");
    await vi.advanceTimersByTimeAsync(900);
    const general = events.find(
      (event) =>
        event.type === "ledger_entry" &&
        event.entry.kind === "message" &&
        event.entry.text?.includes("This is a live Pitchfork workspace"),
    );
    expect(
      general?.type === "ledger_entry" && general.entry.kind === "message" && general.entry.text,
    ).toContain("Cmd+K");
    subscription.close();
  });

  it("cancels every simulated timer when the backend subscription closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));
    await client.sendMessage("main", "Build and benchmark a worker");
    await vi.advanceTimersByTimeAsync(250);
    const countBeforeClose = events.length;
    subscription.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(events).toHaveLength(countBeforeClose);

    // Re-subscribing after a full close must resume simulated replies.
    const resumed: ServerEvent[] = [];
    const nextSub = backend.subscribe((event) => resumed.push(event));
    await client.sendMessage("main", "What can I do here?");
    await vi.advanceTimersByTimeAsync(1000);
    expect(resumed.some((event) => event.type === "turn_finished")).toBe(true);
    nextSub.close();
  });

  it("completes forked worker tool steps and keeps supervisor replies off Main", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));

    const worker = await client.forkBranch({
      title: "Live worker audit",
      prompt: "Audit the live workspace",
      role: "worker",
    });
    expect(worker.interactive).toBe(false);
    await vi.advanceTimersByTimeAsync(1600);

    const detail = await client.thread(worker.id);
    expect(detail.thread?.status).toBe("ready_to_land");
    expect(
      detail.events.some((event) => event.kind === "tool_call" && event.tool === "read_file"),
    ).toBe(true);
    expect(
      detail.events.some((event) => event.kind === "tool_result" && event.tool === "run_tests"),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "ledger_entry" &&
          event.entry.kind === "message" &&
          event.entry.actor === "main" &&
          event.entry.text.includes("Worker **Live worker audit**"),
      ),
    ).toBe(true);

    const supervisor = await client.forkBranch({
      title: "Side branch",
      prompt: "Check layout ideas",
      role: "supervisor",
    });
    expect(supervisor.interactive).toBe(true);
    const mainCountBefore = events.filter(
      (event) =>
        event.type === "ledger_entry" &&
        event.entry.kind === "message" &&
        event.entry.actor === "main",
    ).length;
    await vi.advanceTimersByTimeAsync(1000);
    const mainCountAfter = events.filter(
      (event) =>
        event.type === "ledger_entry" &&
        event.entry.kind === "message" &&
        event.entry.actor === "main",
    ).length;
    expect(mainCountAfter).toBe(mainCountBefore);
    subscription.close();
  });

  it("never resurrects a discarded worker or posts a stale Main summary", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));

    // Direct forked worker discarded mid-run
    const worker = await client.forkBranch({
      title: "Discard mid-run",
      prompt: "Audit the live workspace",
      role: "worker",
    });
    await vi.advanceTimersByTimeAsync(300);
    await client.discard(worker.id, "Cancelled by user");
    const toolCountAtDiscard = events.filter((e) => e.type === "tool_call").length;
    const mainSummaryBefore = events.filter(
      (e) =>
        e.type === "ledger_entry" &&
        e.entry.kind === "message" &&
        e.entry.actor === "main" &&
        e.entry.text.includes("Discard mid-run"),
    ).length;

    await vi.advanceTimersByTimeAsync(3000);
    const detail = await client.thread(worker.id);
    expect(detail.thread?.status).toBe("discarded");
    expect(events.filter((e) => e.type === "tool_call").length).toBe(toolCountAtDiscard);
    expect(
      events.filter(
        (e) =>
          e.type === "ledger_entry" &&
          e.entry.kind === "message" &&
          e.entry.actor === "main" &&
          e.entry.text.includes("Discard mid-run"),
      ).length,
    ).toBe(mainSummaryBefore);
    expect(
      events.some(
        (e) =>
          e.type === "thread_updated" &&
          e.thread.id === worker.id &&
          e.thread.status === "ready_to_land",
      ),
    ).toBe(false);

    // Main-spawned worker discarded mid-run interrupts Main cleanly without resurrecting
    await client.sendMessage("main", "Fork a worker to audit");
    await vi.advanceTimersByTimeAsync(300);
    const spawned = events.find(
      (e) => e.type === "thread_updated" && e.thread.id !== worker.id && e.thread.role === "worker",
    );
    const spawnedId = spawned?.type === "thread_updated" ? spawned.thread.id : "";
    expect(spawnedId).not.toBe("");
    await client.discard(spawnedId, "Stop worker");
    await vi.advanceTimersByTimeAsync(3000);
    const spawnedDetail = await client.thread(spawnedId);
    expect(spawnedDetail.thread?.status).toBe("discarded");
    expect(
      events.some(
        (e) => e.type === "turn_finished" && e.ownerId === "main" && e.status === "interrupted",
      ),
    ).toBe(true);
    subscription.close();
  });

  it("never throws when accessing localStorage throws SecurityError in ?embed=1", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    installWindow("?embed=1&theme=mineral");

    expect(() => loadPrefs(false)).not.toThrow();
    expect(() => savePrefs(loadPrefs(false), false)).not.toThrow();
    expect(() => readDraft("pitchfork:draft:main")).not.toThrow();
    expect(() => writeDraft("pitchfork:draft:main", "hi")).not.toThrow();
    expect(() => readReplyTargetDraft()).not.toThrow();
    expect(() => readSavedDrafts("main")).not.toThrow();
    expect(() => writeSavedDrafts("main", [])).not.toThrow();
    expect(() => readDictationDeviceId()).not.toThrow();
    expect(() => writeDictationDeviceId("mic-1")).not.toThrow();
    expect(() => readCollapsedWikiSections()).not.toThrow();
    expect(() => writeCollapsedWikiSections(new Set(["/domains"]))).not.toThrow();
    expect(() =>
      hasUnsentComposerDraft({
        branchId: null,
        attachmentCount: 0,
        hasReplyTarget: false,
        reviewDraftCount: 0,
      }),
    ).not.toThrow();
  });

  it("assigns strictly increasing seq above seeded notices for fork-worker and Main chat", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));

    const snap = await client.ledger({ limit: 500 });
    const maxSeededSeq = snap.entries.reduce((max, entry) => Math.max(max, entry.seq), 0);
    expect(maxSeededSeq).toBe(19082);
    expect(snap.latestSeq).toBe(maxSeededSeq);

    await client.forkBranch({
      title: "Live worker audit",
      prompt: "Audit the live workspace",
      role: "worker",
    });
    await vi.advanceTimersByTimeAsync(1600);
    await client.sendMessage("main", "What can I do here?");
    await vi.advanceTimersByTimeAsync(1000);

    const newEntries = events
      .filter((e): e is Extract<ServerEvent, { type: "ledger_entry" }> => e.type === "ledger_entry")
      .map((e) => e.entry);
    const seqs = newEntries.map((entry) => entry.seq);
    expect(seqs.length).toBeGreaterThanOrEqual(4);
    expect(Math.min(...seqs)).toBeGreaterThan(maxSeededSeq);
    expect(new Set(seqs).size).toBe(seqs.length);
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i] ?? 0).toBeGreaterThan(seqs[i - 1] ?? 0);
    }
    expect(newEntries.some((entry) => entry.kind === "thread_fork")).toBe(true);
    expect(
      newEntries.some(
        (entry) =>
          entry.kind === "message" &&
          entry.role === "assistant" &&
          entry.text.includes("Worker **Live worker audit**"),
      ),
    ).toBe(true);
    expect(newEntries.some((entry) => entry.kind === "message" && entry.role === "human")).toBe(
      true,
    );
    subscription.close();
  });

  it("does not interrupt a newer Main turn when discarding an older worker", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const backend = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: backend.transport });
    const events: ServerEvent[] = [];
    const subscription = backend.subscribe((event) => events.push(event));

    // Turn 1 on Main spawns a worker.
    await client.sendMessage("main", "Fork a worker to audit");
    await vi.advanceTimersByTimeAsync(200);
    const oldWorker = events.find((e) => e.type === "thread_updated" && e.thread.role === "worker");
    const oldWorkerId = oldWorker?.type === "thread_updated" ? oldWorker.thread.id : "";
    expect(oldWorkerId).not.toBe("");

    // Interrupt Turn 1 and immediately start Turn 2 on Main.
    await client.interrupt("main");
    await client.sendMessage("main", "What can I do here?");
    await vi.advanceTimersByTimeAsync(100);
    const interruptedBefore = events.filter(
      (e) => e.type === "turn_finished" && e.ownerId === "main" && e.status === "interrupted",
    ).length;

    // Discarding the stale worker from Turn 1 must NOT interrupt Turn 2.
    await client.discard(oldWorkerId, "Stale worker");
    await vi.advanceTimersByTimeAsync(1000);

    const interruptedAfter = events.filter(
      (e) => e.type === "turn_finished" && e.ownerId === "main" && e.status === "interrupted",
    ).length;
    expect(interruptedAfter).toBe(interruptedBefore);
    expect(
      events.some(
        (e) => e.type === "turn_finished" && e.ownerId === "main" && e.status === "completed",
      ),
    ).toBe(true);
    const staleDetail = await client.thread(oldWorkerId);
    expect(staleDetail.thread?.status).toBe("discarded");
    subscription.close();
  });
});
