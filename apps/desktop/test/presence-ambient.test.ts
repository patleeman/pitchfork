import { afterEach, describe, expect, it, vi } from "vitest";
import { FkdClient } from "../src/lib/api";
import { data, setClient } from "../src/lib/app/state";
import {
  actOnProactivePill,
  attentionStore,
  computePresenceSnapshot,
  getProactivePillGeneration,
  recordComposerDictating,
  recordComposerTyping,
  resetAttentionState,
  setProactivePill,
  startPresenceTracker,
} from "../src/lib/presence";
import type { ClientPresenceReport, ProactiveMonologuePill } from "../src/lib/types";

const SAMPLE_PILL: ProactiveMonologuePill = {
  id: "pill_test_01",
  kind: "discovery",
  label: "2 stale PRs ready for review",
  prompt: "Summarize the 2 stale open PRs.",
  status: "surfaced",
  createdAt: "2026-12-31T13:00:00.000Z",
  expiresAt: "2027-01-01T13:00:00.000Z",
  surfacedAt: "2026-12-31T13:55:00.000Z",
};

function makeFakeTarget() {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      for (const listener of listeners.get(type) ?? []) {
        if (typeof listener === "function") listener({ type } as Event);
        else listener.handleEvent({ type } as Event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetAttentionState();
  data.set({ notice: null });
});

describe("presence tracking", () => {
  it("computes appFocused and non-negative clientIdleMs accurately", () => {
    expect(
      computePresenceSnapshot({
        visibilityState: "visible",
        hasFocus: true,
        lastActivityMs: 1_000,
        nowMs: 4_500,
      }),
    ).toEqual({
      appFocused: true,
      clientIdleMs: 3_500,
      at: new Date(4_500).toISOString(),
    });

    expect(
      computePresenceSnapshot({
        visibilityState: "hidden",
        hasFocus: true,
        lastActivityMs: 5_000,
        nowMs: 4_000,
      }).appFocused,
    ).toBe(false);
    expect(
      computePresenceSnapshot({
        visibilityState: "visible",
        hasFocus: false,
        lastActivityMs: 5_000,
        nowMs: 4_000,
      }).clientIdleMs,
    ).toBe(0);
  });

  it("sends immediately, on focus/blur transitions, on interval, ignores offline errors, and cleans up", async () => {
    vi.useFakeTimers();
    let clock = 10_000;
    const win = makeFakeTarget();
    const docTarget = makeFakeTarget();
    let visibilityState: DocumentVisibilityState = "visible";
    let focused = true;
    const sent: ClientPresenceReport[] = [];

    const stop = startPresenceTracker({
      intervalMs: 18_000,
      now: () => clock,
      win,
      doc: {
        get visibilityState() {
          return visibilityState;
        },
        hasFocus: () => focused,
        addEventListener: docTarget.addEventListener.bind(docTarget),
        removeEventListener: docTarget.removeEventListener.bind(docTarget),
      },
      sendPresence: async (body) => {
        sent.push(body);
        if (sent.length === 2) throw new Error("offline");
        return { ok: true, attention: {}, presentAndIdle: body.appFocused, pill: null };
      },
    });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.appFocused).toBe(true);
    expect(sent[0]?.clientIdleMs).toBe(0);

    // Advance time without activity -> idleMs climbs.
    clock += 18_000;
    await vi.advanceTimersByTimeAsync(18_000);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.clientIdleMs).toBe(18_000);

    // Pointer activity resets idle clock, blur sends unfocused.
    clock += 2_000;
    win.dispatch("keydown");
    clock += 500;
    focused = false;
    win.dispatch("blur");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(3);
    expect(sent[2]?.appFocused).toBe(false);
    expect(sent[2]?.clientIdleMs).toBe(500);

    visibilityState = "hidden";
    docTarget.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(4);
    expect(sent[3]?.appFocused).toBe(false);

    // Back-to-back blur + visibilitychange queues a trailing flush rather than dropping.
    focused = true;
    visibilityState = "visible";
    win.dispatch("focus");
    docTarget.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.length).toBeGreaterThanOrEqual(5);
    expect(sent[sent.length - 1]?.appFocused).toBe(true);

    stop();
    expect(win.listenerCount("keydown")).toBe(0);
    expect(win.listenerCount("focus")).toBe(0);
    expect(win.listenerCount("blur")).toBe(0);
    expect(docTarget.listenerCount("visibilitychange")).toBe(0);

    const afterStopCount = sent.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(afterStopCount);
  });

  it("tracks typing cooldown and dictation state cleanly", async () => {
    vi.useFakeTimers();
    const activities: string[] = [];
    setClient(
      new FkdClient({
        baseUrl: "http://127.0.0.1:4790",
        transport: {
          async request(req) {
            const parsed = JSON.parse(String(req.body ?? "{}")) as { state?: string };
            activities.push(parsed.state ?? "unknown");
            return { status: 200, contentType: "application/json", body: '{"ok":true}' };
          },
        },
      }),
    );

    recordComposerTyping(true, 1_000);
    expect(attentionStore.get().isTyping).toBe(true);
    await vi.advanceTimersByTimeAsync(4_100);
    expect(attentionStore.get().isTyping).toBe(false);

    recordComposerDictating(true, 6_000);
    expect(attentionStore.get().isDictating).toBe(true);
    recordComposerDictating(false, 7_000);
    expect(attentionStore.get().isDictating).toBe(false);
    expect(activities).toEqual(["typing", "idle", "typing", "idle"]);
  });

  it("keeps activity active when typing cooldown expires during ongoing dictation", async () => {
    vi.useFakeTimers();
    const activities: string[] = [];
    setClient(
      new FkdClient({
        baseUrl: "http://127.0.0.1:4790",
        transport: {
          async request(req) {
            const parsed = JSON.parse(String(req.body ?? "{}")) as { state?: string };
            activities.push(parsed.state ?? "unknown");
            return { status: 200, contentType: "application/json", body: '{"ok":true}' };
          },
        },
      }),
    );

    recordComposerDictating(true, 1_000);
    recordComposerTyping(true, 1_500);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(attentionStore.get().isTyping).toBe(false);
    expect(attentionStore.get().isDictating).toBe(true);
    expect(activities).not.toContain("idle");

    // Clearing typing text while dictating also keeps daemon active.
    recordComposerTyping(true, 7_000);
    recordComposerTyping(false, 7_200);
    expect(activities).not.toContain("idle");

    recordComposerDictating(false, 8_000);
    expect(activities.at(-1)).toBe("idle");
  });
});

describe("Proactive pill store rollback & actions (legacy helpers)", () => {
  it("handles accept, dismiss, not_relevant, and rolls back with an error notice on API failure", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    let shouldFail = false;

    setClient(
      new FkdClient({
        baseUrl: "http://127.0.0.1:4790",
        transport: {
          async request(req) {
            if (shouldFail) {
              return {
                status: 500,
                contentType: "application/json",
                body: JSON.stringify({ error: "Server exploded" }),
              };
            }
            const parsed = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
            sentBodies.push(parsed);
            return {
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ ok: true, pill: { ...SAMPLE_PILL, status: "dismissed" } }),
            };
          },
        },
      }),
    );

    const acceptedPrompts: string[] = [];
    const pillAccept = { ...SAMPLE_PILL, id: "pill_accept" };
    const pillNotRel = { ...SAMPLE_PILL, id: "pill_not_rel" };
    const pillDismiss = { ...SAMPLE_PILL, id: "pill_dismiss" };
    const pillFail = { ...SAMPLE_PILL, id: "pill_fail" };

    setProactivePill(pillAccept, true);
    const okAccept = await actOnProactivePill(pillAccept, "act", (p) => acceptedPrompts.push(p));
    expect(okAccept).toBe(true);
    expect(acceptedPrompts).toEqual([pillAccept.prompt]);
    expect(attentionStore.get().pill).toBeNull();
    expect(sentBodies[0]).toEqual({ id: pillAccept.id, action: "act", reason: "acted" });

    setProactivePill(pillNotRel, true);
    const okNotRel = await actOnProactivePill(pillNotRel, "not_relevant");
    expect(okNotRel).toBe(true);
    expect(sentBodies[1]).toEqual({
      id: pillNotRel.id,
      action: "not_relevant",
      reason: "not_relevant",
    });

    setProactivePill(pillDismiss, true);
    const okDismiss = await actOnProactivePill(pillDismiss, "dismiss");
    expect(okDismiss).toBe(true);
    expect(sentBodies[2]).toEqual({ id: pillDismiss.id, action: "dismiss", reason: "not_now" });

    shouldFail = true;
    setProactivePill(pillFail, true);
    const failed = await actOnProactivePill(pillFail, "dismiss");
    expect(failed).toBe(false);
    expect(attentionStore.get().pill?.id).toBe(pillFail.id);
    expect(data.get().notice?.tone).toBe("error");
    expect(data.get().notice?.text).toContain("Server exploded");
  });

  it("drops stale poll/presence responses and never rolls back over a newer pill", async () => {
    const pill2: ProactiveMonologuePill = {
      ...SAMPLE_PILL,
      id: "pill_newer_02",
      label: "Newer discovery",
    };

    let resolveAct!: (status: number, body: string) => void;

    setClient(
      new FkdClient({
        baseUrl: "http://127.0.0.1:4790",
        transport: {
          request(req) {
            const path = new URL(req.url).pathname;
            if (path === "/api/v1/attention/proactive" && req.method === "POST") {
              return new Promise((resolve) => {
                resolveAct = (status, body) =>
                  resolve({ status, contentType: "application/json", body });
              });
            }
            return Promise.resolve({
              status: 200,
              contentType: "application/json",
              body: '{"ok":true}',
            });
          },
        },
      }),
    );

    // 1. Stale presence response started before dismissal must not resurrect SAMPLE_PILL.
    setProactivePill(SAMPLE_PILL, true);
    const stalePresenceGen = getProactivePillGeneration();
    const actPromise = actOnProactivePill(SAMPLE_PILL, "dismiss");
    resolveAct(200, JSON.stringify({ ok: true, pill: { ...SAMPLE_PILL, status: "dismissed" } }));
    await actPromise;
    expect(attentionStore.get().pill).toBeNull();

    // Stale presence response with old generation is ignored.
    setProactivePill(SAMPLE_PILL, true, stalePresenceGen);
    expect(attentionStore.get().pill).toBeNull();

    // 2. Failed dismiss rollback must never overwrite pill2 installed by a live
    // generation-tagged presence response while dismiss was in flight.
    const pillFailRace = { ...SAMPLE_PILL, id: "pill_fail_race" };
    setProactivePill(pillFailRace, true);
    const failedDismiss = actOnProactivePill(pillFailRace, "dismiss");
    const livePresenceGen = getProactivePillGeneration();
    setProactivePill(pill2, true, livePresenceGen);
    expect(getProactivePillGeneration()).toBeGreaterThan(livePresenceGen);
    expect(attentionStore.get().pill?.id).toBe("pill_newer_02");
    resolveAct(500, JSON.stringify({ error: "Dismiss failed" }));
    const ok = await failedDismiss;
    expect(ok).toBe(false);
    expect(attentionStore.get().pill?.id).toBe("pill_newer_02");
    expect(data.get().notice?.text).toContain("Dismiss failed");
  });
});
