import { describe, expect, it, vi } from "vitest";
import appSource from "../src/App.tsx?raw";
import benchHeaderSource from "../src/components/BenchHeader.tsx?raw";
import connectionSettingsSource from "../src/components/ConnectionSettingsSection.tsx?raw";
import {
  formatHostTooltip,
  hostStatusCue,
  hostStatusTone,
  isDelegatedProject,
  latestProjectActivityIso,
  projectRowBlurb,
} from "../src/components/EaLeftRail";
import leftRailSource from "../src/components/EaLeftRail.tsx?raw";
import {
  canRenderPairingCard,
  copyPairingValueWithGuard,
  createPairingRequestGuard,
  makePairingConnectionKey,
} from "../src/components/PairMobileCard";
import pairMobileSource from "../src/components/PairMobileCard.tsx?raw";
import serverSwitcherSource from "../src/components/ServerSwitcherPopover.tsx?raw";
import titlebarSource from "../src/components/Titlebar.tsx?raw";
import {
  api,
  applyMonologueEnabledIfLatest,
  claimMonologueStatusSeq,
  connRef,
  data,
  enableMonologue,
  refreshTopics,
  resetServerScopedState,
} from "../src/lib/app";
import connectionSource from "../src/lib/app/connection.ts?raw";
import { buildMainTimeline } from "../src/lib/timeline";
import type { LedgerEntry, LedgerTag, Topic } from "../src/lib/types";
import { createSectionScrollSettler } from "../src/tabs/SettingsTab";
import settingsSource from "../src/tabs/SettingsTab.tsx?raw";

const TOPICS: Topic[] = [
  {
    id: "top_pf",
    title: "Pitchfork",
    status: "active",
    ownershipMode: "delegated",
    delegationState: "moving",
    summary: "Ship Desktop EA",
    threadIds: [],
    pageIds: [],
  },
  {
    id: "top_docs",
    title: "Docs",
    status: "active",
    ownershipMode: "delegated",
    delegationState: "healthy",
    summary: "Nightly green",
    threadIds: [],
    pageIds: [],
  },
  {
    id: "top_jobs",
    title: "Job search",
    status: "active",
    ownershipMode: "pairing",
    delegationState: "waiting_on_you",
    summary: "Draft ready",
    threadIds: [],
    pageIds: [],
  },
];

function makeMsg(seq: number, role: "human" | "assistant", text: string): LedgerEntry {
  return {
    seq,
    id: `ent_${seq}`,
    actor: role,
    createdAt: new Date(Date.UTC(2026, 11, 30, 12, seq)).toISOString(),
    refs: [],
    kind: "message",
    role,
    text,
  };
}

describe("EA Desktop 1-line seams & state helpers", () => {
  it("collapses contiguous unrelated runs into clickable 1-line seams and expands inline", () => {
    const ledger: LedgerEntry[] = [
      makeMsg(1, "human", "PF start"),
      makeMsg(2, "assistant", "PF reply"),
      makeMsg(3, "human", "Docs check"),
      makeMsg(4, "assistant", "Docs green"),
      makeMsg(5, "human", "Job draft"),
      makeMsg(6, "human", "PF followup"),
    ];
    const ledgerTags: Record<number, LedgerTag> = {
      1: {
        ledgerSeq: 1,
        topicId: "top_pf",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "",
      },
      2: {
        ledgerSeq: 2,
        topicId: "top_pf",
        routing: "stay_main",
        confidence: 1,
        source: "decision",
        updatedAt: "",
      },
      3: {
        ledgerSeq: 3,
        topicId: "top_docs",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "",
      },
      4: {
        ledgerSeq: 4,
        topicId: "top_docs",
        routing: "stay_main",
        confidence: 1,
        source: "decision",
        updatedAt: "",
      },
      5: {
        ledgerSeq: 5,
        topicId: "top_jobs",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "",
      },
      6: {
        ledgerSeq: 6,
        topicId: "top_pf",
        routing: "stay_main",
        confidence: 1,
        source: "human",
        updatedAt: "",
      },
    };

    const collapsed = buildMainTimeline({
      ledger,
      threads: {},
      topics: TOPICS,
      topicFilter: "top_pf",
      ledgerTags,
      collapseSeams: true,
      expandedSeams: {},
      now: new Date(Date.UTC(2026, 11, 31)),
    });

    const seams = collapsed.filter((i) => i.type === "seam");
    expect(seams).toHaveLength(1);
    expect(seams[0]).toMatchObject({
      type: "seam",
      seamKey: "seam:3-5",
      count: 3,
      expanded: false,
      topicNames: "Docs, Job search",
    });
    expect(collapsed.some((i) => i.type === "user" && i.text === "Docs check")).toBe(false);

    const expanded = buildMainTimeline({
      ledger,
      threads: {},
      topics: TOPICS,
      topicFilter: "top_pf",
      ledgerTags,
      collapseSeams: true,
      expandedSeams: { "seam:3-5": true },
      now: new Date(Date.UTC(2026, 11, 31)),
    });
    expect(expanded.some((i) => i.type === "user" && i.text === "Docs check")).toBe(true);
    expect(expanded.some((i) => i.type === "user" && i.text === "Job draft")).toBe(true);
  });

  it("handles 5,000 ledger entries with seam grouping well under 250ms", () => {
    const ledger: LedgerEntry[] = [];
    const ledgerTags: Record<number, LedgerTag> = {};
    for (let i = 1; i <= 5000; i++) {
      ledger.push(makeMsg(i, i % 2 === 0 ? "assistant" : "human", `Entry ${i}`));
      ledgerTags[i] = {
        ledgerSeq: i,
        topicId: i % 17 === 0 ? "top_pf" : i % 2 === 0 ? "top_docs" : "top_jobs",
        routing: "stay_main",
        confidence: 1,
        source: "decision",
        updatedAt: "",
      };
    }

    const start = performance.now();
    const out = buildMainTimeline({
      ledger,
      threads: {},
      topics: TOPICS,
      topicFilter: "top_pf",
      ledgerTags,
      collapseSeams: true,
      expandedSeams: {},
      now: new Date(Date.UTC(2026, 11, 31)),
    });
    const elapsedMs = performance.now() - start;
    expect(out.some((i) => i.type === "seam")).toBe(true);
    expect(elapsedMs).toBeLessThan(250);
  });

  it("maps binary delegation states and filters active delegated projects", () => {
    const base: Topic = {
      id: "top_test",
      title: "Release signing",
      status: "active",
      ownershipMode: "delegated",
      summary: "Signing pipeline check",
      nextAction: "Verify notarization",
      threadIds: ["thr_1"],
      pageIds: [],
      updatedAt: "2026-12-30T20:00:00.000Z",
    };

    expect(isDelegatedProject(base)).toBe(true);
    expect(isDelegatedProject({ ...base, ownershipMode: "pairing" })).toBe(false);
    expect(isDelegatedProject({ ...base, ownershipMode: undefined })).toBe(false);
    expect(isDelegatedProject({ ...base, status: "parked" })).toBe(false);
    expect(isDelegatedProject({ ...base, status: "done" })).toBe(false);
    expect(isDelegatedProject({ ...base, status: "dropped" })).toBe(false);
    expect(isDelegatedProject({ ...base, status: "archived" })).toBe(false);

    const threads = {
      thr_1: {
        id: "thr_1",
        parentId: "main",
        rootAncestorId: "main",
        depth: 1,
        forkRef: "seq:1",
        title: "Notarizer worker",
        goal: "Sign build",
        role: "worker" as const,
        status: "active" as const,
        host: "local",
        wikiCommit: "abc",
        wikiPaths: [],
        createdAt: "2026-12-30T19:50:00.000Z",
        updatedAt: "2026-12-30T20:12:00.000Z",
      },
    };

    expect(latestProjectActivityIso(base, threads)).toBe("2026-12-30T20:12:00.000Z");
    expect(
      latestProjectActivityIso({ ...base, lastTouchedAt: "2026-12-30T20:20:00.000Z" }, threads),
    ).toBe("2026-12-30T20:20:00.000Z");

    expect(projectRowBlurb(base, threads)).toEqual({
      text: "Verify notarization",
      tone: "default",
    });
    expect(projectRowBlurb({ ...base, nextAction: null }, threads)).toEqual({
      text: "Signing pipeline check",
      tone: "default",
    });
    expect(projectRowBlurb({ ...base, delegationState: "waiting_on_you" }, threads)).toEqual({
      text: "Verify notarization",
      tone: "warning",
    });
  });

  it("renders the five-concept left rail (Main, Library, Wiki, Projects, Settings) with zero colored left borders", () => {
    expect(appSource).not.toContain("StatusBar");
    expect(leftRailSource).not.toContain("<StatusBar");
    const stripMatch = leftRailSource.match(/h-\[(\d+)px\]/);
    expect(stripMatch).not.toBeNull();
    expect(Number(stripMatch?.[1])).toBeGreaterThanOrEqual(38);
    expect(leftRailSource).toContain("data-tauri-drag-region");
    expect(titlebarSource).toContain("h-[40px]");
    expect(benchHeaderSource).toContain("h-[40px]");
    expect(benchHeaderSource).toContain('const ownsLeftEdge = bench === "full";');

    expect(leftRailSource).toContain(">Main</span>");
    expect(leftRailSource).toContain(">Library</span>");
    expect(leftRailSource).toContain(">Wiki</span>");
    expect(leftRailSource).toContain(">Settings</span>");
    expect(leftRailSource).toContain(
      'openSettings(providerUpdateCount > 0 ? "providers" : undefined)',
    );
    expect(leftRailSource).toContain("data-provider-update-dot");
    expect(leftRailSource).not.toContain('data-nav-item="inbox"');
    expect(leftRailSource).not.toContain('data-nav-item="delegated"');
    expect(leftRailSource).not.toMatch(/\bborder-l-\[?\d/);
    expect(leftRailSource).not.toContain("transition-all");
  });

  it("uses the compact Server Switcher popover in the rail footer and routes management to Settings Connection + Pair mobile", () => {
    expect(hostStatusTone("demo", "open")).toBe("info");
    expect(hostStatusTone("live", "open")).toBe("success");
    expect(hostStatusTone("live", "connecting")).toBe("warning");
    expect(hostStatusTone("live", "closed")).toBe("danger");

    // Status cue stays quiet when live and healthy, surfaces text otherwise.
    expect(hostStatusCue("live", "open")).toBeNull();
    expect(hostStatusCue("demo", "open")).toBe("Demo");
    expect(hostStatusCue("live", "connecting")).toBe("Connecting…");
    expect(hostStatusCue("connecting", "closed")).toBe("Connecting…");
    expect(hostStatusCue("live", "closed")).toBe("Offline");

    expect(
      formatHostTooltip({
        hostLabel: "atlas",
        mode: "live",
        baseUrl: "http://127.0.0.1:4790",
        latencyMs: 12,
        latestSeq: 420,
      }),
    ).toBe(
      "Host: atlas · http://127.0.0.1:4790 · 12ms · ledger #420 — Switch server or open Connection settings",
    );

    expect(
      formatHostTooltip({
        hostLabel: "demo",
        mode: "demo",
        baseUrl: "",
        latencyMs: null,
        latestSeq: 0,
      }),
    ).toBe("Host: demo · demo · ledger #0 — Switch server or open Connection settings");

    // Left rail stays sparse with zero QR pairing state, uses a contained two-row footer,
    // and places ServerSwitcherPopover full-width above Settings + ThemePopoverTrigger.
    expect(leftRailSource).not.toContain("PairMobileCard");
    expect(leftRailSource).toContain("ServerSwitcherPopover");
    expect(leftRailSource).toContain("overflow-hidden border-r border-border-seam bg-sidebar");
    const footerIdx = leftRailSource.indexOf("data-rail-footer");
    const footerSlice = leftRailSource.slice(footerIdx);
    const switcherIdx = footerSlice.indexOf("<ServerSwitcherPopover />");
    const settingsIdx = footerSlice.indexOf(
      'openSettings(providerUpdateCount > 0 ? "providers" : undefined)',
    );
    const themeIdx = footerSlice.indexOf("<ThemePopoverTrigger />");
    expect(footerIdx).toBeGreaterThan(-1);
    expect(switcherIdx).toBeGreaterThan(-1);
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(switcherIdx).toBeLessThan(settingsIdx);
    expect(settingsIdx).toBeLessThan(themeIdx);
    expect(footerSlice.match(/border-t border-border-seam/g)).toHaveLength(1);
    expect(footerSlice).toContain("min-w-0 flex-col");

    expect(serverSwitcherSource).not.toContain("PairMobileCard");
    expect(serverSwitcherSource).not.toContain('role="menu"');
    expect(serverSwitcherSource).not.toContain('role="menuitemradio"');
    expect(serverSwitcherSource).toContain('aria-haspopup="dialog"');
    expect(serverSwitcherSource).toContain('aria-current={isActive ? "true" : undefined}');
    expect(serverSwitcherSource).toContain("max-md:min-h-[44px]");
    expect(serverSwitcherSource).toContain("[@media(pointer:coarse)]:min-h-[44px]");
    expect(serverSwitcherSource).toContain("text-foreground/80");
    expect(serverSwitcherSource).toContain("data-host-status-btn");
    expect(serverSwitcherSource).toContain("data-server-switcher-popover");
    expect(serverSwitcherSource).toContain("formatServerDisplayName");
    expect(serverSwitcherSource).toContain("ChevronsUpDown");
    expect(serverSwitcherSource).toContain('side="top"');
    expect(serverSwitcherSource).toContain('align="start"');
    expect(serverSwitcherSource).toContain("w-full min-w-0");
    expect(serverSwitcherSource).toContain("min-w-0 flex-1 truncate");
    expect(serverSwitcherSource).toContain('openSettings("connection")');

    // ConnectionSettingsSection unifies saved servers + live status + single expandable Pair mobile flow.
    expect(settingsSource).toContain("<ConnectionSettingsSection");
    expect(connectionSettingsSource).toContain("formatServerDisplayName");
    expect(connectionSettingsSource).toContain("serverActionAriaLabel");
    expect(connectionSettingsSource).toContain('id="settings-connection"');
    expect(connectionSettingsSource).toContain("data-connection-status-strip");
    expect(connectionSettingsSource).toContain("data-saved-servers-list");
    expect(connectionSettingsSource).toContain("data-pair-mobile-toggle");
    expect(connectionSettingsSource).toContain("aria-expanded={pairOpen}");
    expect(connectionSettingsSource).toContain("PairMobileCard");
    expect(connectionSettingsSource.match(/<PairMobileCard\b/g)).toHaveLength(1);

    // PairMobileCard wraps cleanly in narrow docked panes instead of forcing viewport sm:flex-row.
    expect(pairMobileSource).toContain("flex-wrap");
    expect(pairMobileSource).not.toContain("sm:flex-row");
    expect(pairMobileSource).toContain("Requires Tailscale on your phone.");
  });

  it("discards stale pairing responses and clears state across host switches", () => {
    const keyA = makePairingConnectionKey({
      mode: "live",
      baseUrl: "https://host-a.example.ts.net:4790",
      host: "host-a",
      token: "tok-a",
    });
    const keyB = makePairingConnectionKey({
      mode: "live",
      baseUrl: "https://host-b.example.ts.net:4790",
      host: "host-b",
      token: "tok-b",
    });
    const keyATokenRotated = makePairingConnectionKey({
      mode: "live",
      baseUrl: "https://host-a.example.ts.net:4790",
      host: "host-a",
      token: "tok-a2",
    });
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyATokenRotated);

    const guard = createPairingRequestGuard(keyA);
    const reqA1 = guard.begin();
    const reqA2 = guard.begin();
    expect(guard.isCurrent(reqA1)).toBe(false);
    expect(guard.isCurrent(reqA2)).toBe(true);
    expect(guard.hasActiveKey(keyA)).toBe(true);

    // Switching to Host B immediately invalidates in-flight Host A responses.
    guard.setActiveKey(keyB);
    expect(guard.isCurrent(reqA2)).toBe(false);
    expect(guard.hasActiveKey(keyA)).toBe(false);
    expect(guard.hasActiveKey(keyB)).toBe(true);

    const reqB1 = guard.begin();
    expect(guard.isCurrent(reqB1)).toBe(true);
    guard.invalidate();
    expect(guard.isCurrent(reqB1)).toBe(false);

    // Behavioral verification: resetServerScopedState synchronously transitions to
    // "connecting", bumps secretsRev, and swaps out api() so PairMobileCard blocks QR
    // rendering/fetching immediately during a host switch.
    data.set({ mode: "live", connError: "" });
    const prevSecretsRev = data.get().secretsRev;
    resetServerScopedState("https://host-b.example:4790");
    expect(data.get().mode).toBe("connecting");
    expect(data.get().secretsRev).toBeGreaterThan(prevSecretsRev);
    expect(api().baseUrl).toBe("https://host-b.example:4790");
    expect(api().token).toBe("");
    expect(
      canRenderPairingCard({
        mode: data.get().mode,
        baseUrl: data.get().baseUrl,
        connError: data.get().connError,
      }),
    ).toBe(false);
    expect(connectionSource).toContain(
      'data.set({ mode: "connecting", hydrated: false, baseUrl: targetUrl, host: "", connError: "" })',
    );
    expect(pairMobileSource).toContain("data-pair-mobile-pending");
    expect(pairMobileSource).toContain("guardRef.current.setActiveKey(connectionKey)");
  });

  it("keeps Settings section scroll aligned across async layout growth and cancels on user input", () => {
    const origResizeObserver = globalThis.ResizeObserver;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    const origGetComputedStyle = globalThis.getComputedStyle;

    let targetTop = 620;
    const listeners = new Map<string, Set<(ev?: unknown) => void>>();
    const resizeRef: { cb: (() => void) | null } = { cb: null };
    let disconnected = false;
    let nextRafId = 1;
    const rafQueue = new Map<number, FrameRequestCallback>();

    const scroller = {
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 40 }) as DOMRect,
      addEventListener: (type: string, fn: (ev?: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as HTMLElement;

    const target = {
      getBoundingClientRect: () => ({ top: targetTop - scroller.scrollTop }) as DOMRect,
    } as unknown as HTMLElement;

    const content = {} as HTMLElement;

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeRef.cb = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    }

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafQueue.delete(id);
    }) as typeof cancelAnimationFrame;
    globalThis.getComputedStyle = (() =>
      ({ scrollMarginTop: "16px" }) as CSSStyleDeclaration) as typeof getComputedStyle;

    const flushRaf = () => {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) cb(0);
    };

    try {
      const cancel = createSectionScrollSettler(target, scroller, content, { settleMs: 10_000 });
      // Initial align: 620 - 40 - 16 = 564.
      expect(scroller.scrollTop).toBe(564);

      // Simulate async section expanding above Connection (pushing target down by 300px).
      targetTop = 920;
      resizeRef.cb?.();
      flushRaf();
      expect(scroller.scrollTop).toBe(864);

      // User scrolls manually -> settler cancels and stops fighting layout changes.
      for (const fn of listeners.get("wheel") ?? []) fn({});
      expect(disconnected).toBe(true);
      expect(listeners.get("wheel")?.size ?? 0).toBe(0);

      targetTop = 1200;
      resizeRef.cb?.();
      flushRaf();
      expect(scroller.scrollTop).toBe(864);

      cancel(); // idempotent
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
      globalThis.getComputedStyle = origGetComputedStyle;
    }
  });

  it("keeps Settings scroll settler in a ref across settingsSection reset, guards clipboard rejections, and gates demo-fallback errors", async () => {
    // 1. SettingsTab stores settler in scrollSettlerRef and only disposes on unmount or next section.
    expect(settingsSource).toContain("scrollSettlerRef = useRef");
    expect(settingsSource).toContain("scrollSettlerRef.current = createSectionScrollSettler(");
    expect(settingsSource).not.toContain("return createSectionScrollSettler(");
    expect(settingsSource).toMatch(
      /useEffect\(\s*\(\)\s*=>\s*\(\)\s*=>\s*\{\s*scrollSettlerRef\.current\?\.\(\);/,
    );

    // 2. Demo fallback with non-empty connError must NOT render pairing/QR UI.
    expect(canRenderPairingCard({ mode: "demo", baseUrl: "demo", connError: "" })).toBe(true);
    expect(
      canRenderPairingCard({
        mode: "demo",
        baseUrl: "https://old.example.ts.net:4790",
        connError: "ECONNREFUSED",
      }),
    ).toBe(false);
    expect(
      canRenderPairingCard({
        mode: "live",
        baseUrl: "https://ok.example.ts.net:4790",
        connError: "",
      }),
    ).toBe(true);
    expect(
      canRenderPairingCard({
        mode: "live",
        baseUrl: "https://ok.example.ts.net:4790",
        connError: "Authentication failed (401)",
      }),
    ).toBe(false);
    expect(
      canRenderPairingCard({
        mode: "connecting",
        baseUrl: "https://next.example.ts.net:4790",
        connError: "",
      }),
    ).toBe(false);

    // 3. Rejected clipboard write after host switch or unmount must not call notify or onCopied.
    const guard = createPairingRequestGuard("key-a");
    let mounted = true;
    const copied: string[] = [];
    const notified: string[] = [];

    let rejectWrite: ((err: Error) => void) | undefined;
    const pendingSwitch = copyPairingValueWithGuard({
      value: "pitchfork://pair?url=https%3A%2F%2Fhost-a&token=secret-a",
      field: "uri",
      key: "key-a",
      writeText: () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite = reject;
        }),
      isStillActive: () => mounted && guard.hasActiveKey("key-a"),
      onCopied: () => copied.push("switch"),
      onFallbackNotify: (msg) => notified.push(msg),
    });
    // Switch host BEFORE clipboard promise rejects.
    guard.setActiveKey("key-b");
    rejectWrite?.(new Error("Clipboard denied"));
    expect(await pendingSwitch).toBe(false);
    expect(copied).toHaveLength(0);
    expect(notified).toHaveLength(0);

    // Unmount BEFORE clipboard promise rejects.
    const guard2 = createPairingRequestGuard("key-a");
    let rejectWrite2: ((err: Error) => void) | undefined;
    const pendingUnmount = copyPairingValueWithGuard({
      value: "pitchfork://pair?url=https%3A%2F%2Fhost-a&token=secret-a",
      field: "uri",
      key: "key-a",
      writeText: () =>
        new Promise<void>((_resolve, reject) => {
          rejectWrite2 = reject;
        }),
      isStillActive: () => mounted && guard2.hasActiveKey("key-a"),
      onCopied: () => copied.push("unmount"),
      onFallbackNotify: (msg) => notified.push(msg),
    });
    mounted = false;
    rejectWrite2?.(new Error("Clipboard denied"));
    expect(await pendingUnmount).toBe(false);
    expect(copied).toHaveLength(0);
    expect(notified).toHaveLength(0);

    // Still-active rejection DOES surface fallback notification cleanly.
    mounted = true;
    const guard3 = createPairingRequestGuard("key-a");
    const activeReject = await copyPairingValueWithGuard({
      value: "https://host-a.example.ts.net:4790",
      field: "url",
      key: "key-a",
      writeText: () => Promise.reject(new Error("Clipboard denied")),
      isStillActive: () => mounted && guard3.hasActiveKey("key-a"),
      onCopied: () => copied.push("active"),
      onFallbackNotify: (msg) => notified.push(msg),
    });
    expect(activeReject).toBe(false);
    expect(notified).toEqual(["URL: https://host-a.example.ts.net:4790"]);
  });

  it("ignores stale monologueEnabled responses across overlapping topics/status/enable requests", () => {
    const gen = connRef.connectGeneration;
    data.set({ monologueEnabled: false });

    const staleTopicsSeq = claimMonologueStatusSeq();
    const newerEnableSeq = claimMonologueStatusSeq();

    expect(applyMonologueEnabledIfLatest(gen, newerEnableSeq, true)).toBe(true);
    expect(data.get().monologueEnabled).toBe(true);

    // Stale refreshTopics() returning false MUST NOT clobber newer enableMonologue() true.
    expect(applyMonologueEnabledIfLatest(gen, staleTopicsSeq, false)).toBe(false);
    expect(data.get().monologueEnabled).toBe(true);

    // A genuinely newer false update DOES apply cleanly.
    const latestFalseSeq = claimMonologueStatusSeq();
    expect(applyMonologueEnabledIfLatest(gen, latestFalseSeq, false)).toBe(true);
    expect(data.get().monologueEnabled).toBe(false);

    // Wrong generation is ignored even with a newer seq.
    const nextSeq = claimMonologueStatusSeq();
    expect(applyMonologueEnabledIfLatest(gen - 1, nextSeq, true)).toBe(false);
    expect(data.get().monologueEnabled).toBe(false);
  });

  it("confirms enableMonologue even when refreshTopics returns false while PATCH is pending", async () => {
    data.set({ monologueEnabled: false });
    let resolvePatch!: () => void;
    const patchPromise = new Promise<{ settings: Record<string, unknown> }>((resolve) => {
      resolvePatch = () => resolve({ settings: {} });
    });
    const client = api();
    const patchSpy = vi.spyOn(client, "updateMonologueConfig").mockReturnValue(patchPromise);
    const topicsSpy = vi
      .spyOn(client, "topicsWithMeta")
      .mockResolvedValue({ topics: [], monologueEnabled: false });
    const statusSpy = vi
      .spyOn(client, "monologueStatus")
      .mockResolvedValue({ enabled: true } as Awaited<ReturnType<typeof client.monologueStatus>>);

    try {
      const enablePromise = enableMonologue();
      // refreshTopics starts and resolves false while PATCH is still in flight.
      await refreshTopics();
      expect(data.get().monologueEnabled).toBe(false);

      resolvePatch();
      const ok = await enablePromise;
      expect(ok).toBe(true);
      expect(statusSpy).toHaveBeenCalledTimes(1);
      expect(data.get().monologueEnabled).toBe(true);
    } finally {
      patchSpy.mockRestore();
      topicsSpy.mockRestore();
      statusSpy.mockRestore();
    }
  });
});
