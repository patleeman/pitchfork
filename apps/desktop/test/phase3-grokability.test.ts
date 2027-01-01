import { describe, expect, it } from "vitest";
import benchHeaderSrc from "../src/components/BenchHeader.tsx?raw";
import leftRailSrc from "../src/components/EaLeftRail.tsx?raw";
import transcriptSrc from "../src/components/Transcript.tsx?raw";
import {
  applySystemSurfaceSlot,
  closeFinishedWorkers,
  data,
  isFinishedWorkerTab,
  isSystemSlotKind,
  openSystemSurface,
  type Tab,
  ui,
} from "../src/lib/app";
import type { ThreadRecord, Topic } from "../src/lib/types";
import shellCss from "../src/styles/shell.css?raw";
import libraryTabSrc from "../src/tabs/LibraryTab.tsx?raw";
import newTabPageSrc from "../src/tabs/NewTabPage.tsx?raw";
import threadTabSrc from "../src/tabs/ThreadTab.tsx?raw";
import wikiTabSrc from "../src/tabs/WikiTab.tsx?raw";
import { filterSwitcherTabs, groupOpenTabsByTopic } from "../src/components/BenchHeader";

const TOPICS: Topic[] = [
  {
    id: "top_desktop",
    title: "Pitchfork Desktop",
    status: "active",
    summary: "Five-concept shell",
    threadIds: ["thr_run", "thr_done"],
    pageIds: [],
  },
  {
    id: "top_llm",
    title: "Local LLM",
    status: "active",
    summary: "Routing checks",
    threadIds: ["thr_llm"],
    pageIds: [],
  },
];

function makeThread(
  overrides: Partial<ThreadRecord> & { id: string; title: string },
): ThreadRecord {
  return {
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "seq:1",
    goal: "Test goal",
    role: "worker",
    status: "active",
    host: "local",
    wikiCommit: "abc",
    wikiPaths: [],
    createdAt: "2026-12-27T19:00:00.000Z",
    updatedAt: "2026-12-27T19:30:00.000Z",
    ...overrides,
  };
}

describe("Five-concept Workbench tab hygiene & singleton system slot", () => {
  it("classifies system/reference surfaces vs dedicated item tabs", () => {
    expect(isSystemSlotKind("wiki")).toBe(true);
    expect(isSystemSlotKind("library")).toBe(true);
    expect(isSystemSlotKind("browser")).toBe(true);
    expect(isSystemSlotKind("settings")).toBe(true);
    expect(isSystemSlotKind("page", "pg_123")).toBe(false);
    expect(isSystemSlotKind("design", "dsn_123")).toBe(false);
    expect(isSystemSlotKind("thread", "thr_1")).toBe(false);
    expect(isSystemSlotKind("file", "/tmp/a.ts")).toBe(false);
  });

  it("reuses a single system slot tab across Wiki, Library, Browser, and Settings", () => {
    const start: Tab[] = [{ id: "t_w1", kind: "thread", title: "Worker 1", ref: "thr_run" }];
    const r1 = applySystemSurfaceSlot(start, "wiki");
    expect(r1.tabs).toHaveLength(2);
    const slotId = r1.activeTab;
    expect(r1.tabs.find((t) => t.id === slotId)?.systemSlot).toBe(true);

    const r2 = applySystemSurfaceSlot(r1.tabs, "library");
    expect(r2.tabs).toHaveLength(2);
    expect(r2.activeTab).toBe(slotId);
    expect(r2.tabs.find((t) => t.id === slotId)).toMatchObject({
      kind: "library",
      title: "Library",
      systemSlot: true,
    });

    const r3 = applySystemSurfaceSlot(r2.tabs, "browser", "https://example.com", "Preview");
    expect(r3.tabs).toHaveLength(2);
    const r4 = applySystemSurfaceSlot(r3.tabs, "settings");
    expect(r4.tabs).toHaveLength(2);
    expect(r4.closedBrowserId).toBe(slotId);
    expect(r4.tabs.find((t) => t.id === slotId)?.kind).toBe("settings");
  });

  it("closes finished Workers and groups open tabs by Project", () => {
    const threads: Record<string, ThreadRecord> = {
      thr_run: makeThread({ id: "thr_run", title: "Active worker", status: "active" }),
      thr_done: makeThread({
        id: "thr_done",
        title: "Landed worker",
        status: "landed",
        sealedAt: "2026-12-27T19:40:00.000Z",
      }),
      thr_llm: makeThread({ id: "thr_llm", title: "LLM worker", status: "active" }),
    };
    const tabs: Tab[] = [
      { id: "t_run", kind: "thread", title: "Active worker", ref: "thr_run" },
      { id: "t_done", kind: "thread", title: "Landed worker", ref: "thr_done" },
      { id: "t_llm", kind: "thread", title: "LLM worker", ref: "thr_llm" },
      { id: "t_sys", kind: "wiki", title: "Wiki", systemSlot: true },
    ];

    expect(isFinishedWorkerTab(tabs[0] as Tab, threads)).toBe(false);
    expect(isFinishedWorkerTab(tabs[1] as Tab, threads)).toBe(true);

    const groups = groupOpenTabsByTopic(tabs, TOPICS, threads);
    expect(groups.map((g) => g.label)).toEqual(["Pitchfork Desktop", "Local LLM"]);
    expect(filterSwitcherTabs(tabs, "local llm", TOPICS).map((t) => t.id)).toEqual(["t_llm"]);

    data.set({ threads });
    ui.set({ tabs, activeTab: "t_done", bench: "docked" });

    const closed = closeFinishedWorkers();
    expect(closed).toBe(1);
    expect(ui.get().tabs.some((t) => t.id === "t_done")).toBe(false);
    expect(ui.get().tabs.some((t) => t.id === "t_run")).toBe(true);

    openSystemSurface("library");
    expect(ui.get().tabs.filter((t) => t.systemSlot)).toHaveLength(1);
    expect(ui.get().tabs.find((t) => t.systemSlot)?.kind).toBe("library");
  });

  it("keeps macOS connected tab shape, grouped '+', and N▾ switcher without pinned Feed tab", () => {
    expect(benchHeaderSrc).not.toContain("data-pinned-status-tab");
    expect(benchHeaderSrc).toContain("data-new-tab-btn");
    expect(benchHeaderSrc).toContain("data-tab-switcher-btn");
    expect(benchHeaderSrc).toContain("Close finished Workers");
    expect(benchHeaderSrc).toContain('openTab("newtab")');
    const plusIdx = benchHeaderSrc.indexOf("data-new-tab-btn");
    const spacerIdx = benchHeaderSrc.indexOf("min-w-3 flex-1");
    expect(plusIdx).toBeGreaterThan(0);
    expect(spacerIdx).toBeGreaterThan(plusIdx);
  });
});

describe("Five-concept visual restraint rules", () => {
  it("keeps NewTabPage clean with unified search/URL, New Page, New Design, Browser", () => {
    expect(newTabPageSrc).toContain("New Page");
    expect(newTabPageSrc).toContain("New Design");
    expect(newTabPageSrc).toContain("Open URL in Browser");
    expect(newTabPageSrc).toContain("Search Pages, Designs, or enter a URL");
    expect(newTabPageSrc).not.toMatch(/\bborder-l-\[?\d/);
    expect(newTabPageSrc).not.toContain("transition-all");
  });

  it("has zero colored left-border stripes across shell, Transcript, Library, Wiki, Rail, and ThreadTab", () => {
    const needRule = shellCss.slice(shellCss.indexOf(".pf-need-card {"));
    expect(needRule.slice(0, needRule.indexOf("}"))).not.toContain("border-left");
    expect(transcriptSrc).not.toContain("border-l-2");
    expect(transcriptSrc).not.toContain("border-l-[3px]");
    expect(libraryTabSrc).not.toContain("border-l-");
    expect(wikiTabSrc).not.toContain("border-l-");
    expect(leftRailSrc).not.toContain("border-l-");
    expect(threadTabSrc).not.toContain("border-l-");
  });
});
