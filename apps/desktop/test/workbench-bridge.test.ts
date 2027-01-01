import { beforeEach, describe, expect, it, vi } from "vitest";
import { data, openThreadTab, setActiveTab, stepIntoBranch, ui } from "../src/lib/app";
import type { ThreadRecord } from "../src/lib/types";
import {
  applyWorkbenchCommand,
  type BrowserController,
  type BrowserStateSnapshot,
  buildWorkbenchContextState,
  type ClientRpcDeps,
  handleClientRpcRequest,
  MAX_SELECTION_TEXT_CHARS,
  truncateSelectionText,
  type WorkbenchCommandDeps,
} from "../src/lib/workbench-bridge";

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: "thr_abc",
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: "ledger#845",
    title: "Fix bridge overflow",
    goal: "Keep banner text inside rounded border",
    role: "worker",
    status: "active",
    host: "local",
    wikiCommit: "abc1234",
    wikiPaths: [],
    createdAt: "2026-12-26T12:00:00Z",
    updatedAt: "2026-12-26T12:01:00Z",
    ...overrides,
  };
}

function makeBrowserController(overrides: Partial<BrowserStateSnapshot> = {}): BrowserController {
  let state: BrowserStateSnapshot = {
    open: true,
    tabId: "tab_browser_1",
    url: "https://example.com",
    title: "Example",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    ...overrides,
  };
  return {
    tabId: state.tabId ?? "tab_browser_1",
    getState: () => ({ ...state }),
    navigate: vi.fn(async (url: string) => {
      state = { ...state, url, loading: false };
      return { ...state };
    }),
    back: vi.fn(async () => ({ ...state, url: "https://prev.example" })),
    forward: vi.fn(async () => ({ ...state, url: "https://next.example" })),
    reload: vi.fn(async () => ({ ...state, loading: true })),
  };
}

describe("workbench-bridge context building", () => {
  it("maps tab refs to path, url, and artifactId accurately", () => {
    const state = buildWorkbenchContextState(
      {
        bench: "docked",
        side: "right",
        activeTab: "t_page",
        tabs: [
          { id: "t_page", kind: "page", title: "Plan", ref: "pg_123" },
          { id: "t_wiki", kind: "wiki", title: "root.md", ref: "/root.md" },
          { id: "t_br", kind: "browser", title: "Browser", ref: "https://old.example" },
          { id: "t_thr", kind: "thread", title: "Worker", ref: "thr_abc" },
        ],
      },
      { threads: {} },
      { tabId: "t_br", url: "https://live.example/docs", title: "Live Docs" },
      "  hello selection  ",
      "2026-12-26T12:00:00.000Z",
    );

    expect(state.open).toBe(true);
    expect(state.side).toBe("right");
    expect(state.activeTab).toEqual({
      id: "t_page",
      kind: "page",
      title: "Plan",
      artifactId: "pg_123",
    });
    expect(state.tabs[1]).toEqual({
      id: "t_wiki",
      kind: "wiki",
      title: "root.md",
      path: "/root.md",
    });
    expect(state.tabs[2]).toEqual({
      id: "t_br",
      kind: "browser",
      title: "Browser",
      url: "https://live.example/docs",
    });
    expect(state.tabs[3]).toEqual({
      id: "t_thr",
      kind: "thread",
      title: "Worker",
      artifactId: "thr_abc",
    });
    expect(state.browserUrl).toBe("https://live.example/docs");
    expect(state.browserTitle).toBe("Live Docs");
    expect(state.selectionText).toBe("hello selection");
    expect(state.updatedAt).toBe("2026-12-26T12:00:00.000Z");
  });

  it("caps selectionText to MAX_SELECTION_TEXT_CHARS (2000)", () => {
    const huge = "x".repeat(MAX_SELECTION_TEXT_CHARS + 500);
    const truncated = truncateSelectionText(huge);
    expect(truncated).toHaveLength(MAX_SELECTION_TEXT_CHARS);
    expect(truncateSelectionText("   ")).toBeUndefined();
    expect(truncateSelectionText(null)).toBeUndefined();
  });
});

describe("applyWorkbenchCommand", () => {
  function makeDeps(): WorkbenchCommandDeps {
    return {
      openTab: vi.fn(),
      openArtifact: vi.fn(),
      openThreadTab: vi.fn(),
      setActiveTab: vi.fn(),
      closeTab: vi.fn(),
      setBenchSide: vi.fn(),
      setBenchOpen: vi.fn(),
      navigateBrowser: vi.fn(),
    };
  }

  it("opens artifacts, threads, and browser URLs", () => {
    const deps = makeDeps();

    expect(
      applyWorkbenchCommand(
        { action: "open", tabKind: "page", artifactId: "pg_1", title: "Spec", side: "left" },
        deps,
      ),
    ).toEqual({ ok: true });
    expect(deps.setBenchSide).toHaveBeenCalledWith("left");
    expect(deps.openArtifact).toHaveBeenCalledWith("page", "pg_1", "Spec");

    expect(
      applyWorkbenchCommand(
        { action: "open", tabKind: "thread", artifactId: "thr_1", title: "My Branch" },
        deps,
      ),
    ).toEqual({ ok: true });
    expect(deps.openThreadTab).toHaveBeenCalledWith("thr_1", "My Branch");

    expect(
      applyWorkbenchCommand(
        { action: "open", tabKind: "browser", url: "https://example.com/app" },
        deps,
      ),
    ).toEqual({ ok: true });
    expect(deps.openTab).toHaveBeenCalledWith("browser", "https://example.com/app", undefined);
    expect(deps.navigateBrowser).toHaveBeenCalledWith("https://example.com/app");
  });

  it("rejects unsupported tabKind, unsafe browser URLs, and unknown actions", () => {
    const deps = makeDeps();
    expect(applyWorkbenchCommand({ action: "open", tabKind: "bogus" }, deps).ok).toBe(false);
    expect(
      applyWorkbenchCommand(
        { action: "open", tabKind: "browser", url: "javascript:alert(1)" },
        deps,
      ).ok,
    ).toBe(false);
    expect(applyWorkbenchCommand({ action: "teleport" }, deps).ok).toBe(false);
  });

  it("handles focus and close commands", () => {
    const deps = makeDeps();
    expect(
      applyWorkbenchCommand({ action: "focus", open: true, side: "right", tabId: "tab_9" }, deps),
    ).toEqual({ ok: true });
    expect(deps.setBenchOpen).toHaveBeenCalledWith(true);
    expect(deps.setBenchSide).toHaveBeenCalledWith("right");
    expect(deps.setActiveTab).toHaveBeenCalledWith("tab_9");

    expect(applyWorkbenchCommand({ action: "close", tabId: "tab_9" }, deps)).toEqual({ ok: true });
    expect(deps.closeTab).toHaveBeenCalledWith("tab_9");
  });
});

describe("handleClientRpcRequest", () => {
  function makeDeps(ctrl: BrowserController | null = makeBrowserController()): ClientRpcDeps {
    return {
      getBrowserController: vi.fn(() => ctrl),
      waitForBrowserController: vi.fn(async () => ctrl),
      openTab: vi.fn(),
      evalJs: vi.fn(async (_tabId, script) => ({ ran: true, snippet: script.slice(0, 24) })),
      browserScreenshot: vi.fn(async () => ({
        pngBase64: "iVBORw0KGgo=",
        width: 800,
        height: 600,
      })),
      captureDesignScreenshot: vi.fn(async (designId) => ({
        pngBase64: `png_${designId ?? "active"}`,
        width: 1024,
        height: 768,
      })),
    };
  }

  it("routes browser.state, browser.navigate, browser.snapshot, click, type, eval, screenshot", async () => {
    const ctrl = makeBrowserController();
    const deps = makeDeps(ctrl);

    const stateRes = await handleClientRpcRequest({ id: "1", method: "browser.state" }, deps);
    expect(stateRes.ok).toBe(true);
    expect((stateRes.result as BrowserStateSnapshot).url).toBe("https://example.com");

    const navRes = await handleClientRpcRequest(
      { id: "2", method: "browser.navigate", params: { url: "http://127.0.0.1:5173" } },
      deps,
    );
    expect(navRes.ok).toBe(true);
    expect(ctrl.navigate).toHaveBeenCalledWith("http://127.0.0.1:5173/");

    const snapRes = await handleClientRpcRequest(
      { id: "3", method: "browser.snapshot", params: { maxChars: 1200 } },
      deps,
    );
    expect(snapRes.ok).toBe(true);
    expect(deps.evalJs).toHaveBeenCalled();

    const clickRes = await handleClientRpcRequest(
      { id: "4", method: "browser.click", params: { ref: "e1" } },
      deps,
    );
    expect(clickRes.ok).toBe(true);

    const typeRes = await handleClientRpcRequest(
      { id: "5", method: "browser.type", params: { selector: "#q", text: "hi", submit: true } },
      deps,
    );
    expect(typeRes.ok).toBe(true);

    const evalRes = await handleClientRpcRequest(
      { id: "6", method: "browser.eval", params: { script: "document.title" } },
      deps,
    );
    expect(evalRes.ok).toBe(true);

    const shotRes = await handleClientRpcRequest({ id: "7", method: "browser.screenshot" }, deps);
    expect(shotRes).toEqual({
      type: "client_rpc_result",
      id: "7",
      ok: true,
      result: { pngBase64: "iVBORw0KGgo=", width: 800, height: 600 },
    });

    const designRes = await handleClientRpcRequest(
      { id: "8", method: "design.screenshot", params: { designId: "des_42" } },
      deps,
    );
    expect(designRes).toEqual({
      type: "client_rpc_result",
      id: "8",
      ok: true,
      result: { pngBase64: "png_des_42", width: 1024, height: 768 },
    });
  });

  it("returns crisp errors for missing browser tabs, bad params, and unknown methods", async () => {
    const emptyDeps = makeDeps(null);
    const stateRes = await handleClientRpcRequest({ id: "a", method: "browser.state" }, emptyDeps);
    expect(stateRes.ok).toBe(true);
    expect((stateRes.result as BrowserStateSnapshot).open).toBe(false);

    expect(
      (await handleClientRpcRequest({ id: "b", method: "browser.snapshot" }, emptyDeps)).ok,
    ).toBe(false);
    expect(
      (
        await handleClientRpcRequest(
          { id: "c", method: "browser.navigate", params: { url: "file:///etc/passwd" } },
          emptyDeps,
        )
      ).ok,
    ).toBe(false);

    const deps = makeDeps();
    expect(
      (await handleClientRpcRequest({ id: "d", method: "browser.click", params: {} }, deps)).ok,
    ).toBe(false);
    expect(
      (
        await handleClientRpcRequest(
          { id: "e", method: "browser.type", params: { text: "x" } },
          deps,
        )
      ).ok,
    ).toBe(false);
    expect((await handleClientRpcRequest({ id: "f", method: "unknown.method" }, deps)).ok).toBe(
      false,
    );
  });

  it("opens a Browser tab when navigating with no active controller", async () => {
    const deps = makeDeps(null);
    const res = await handleClientRpcRequest(
      { id: "nav_cold", method: "browser.navigate", params: { url: "https://pitchfork.dev" } },
      deps,
    );
    expect(res.ok).toBe(true);
    expect(deps.openTab).toHaveBeenCalledWith("browser", "https://pitchfork.dev/");
  });
});

describe("openThreadTab and setActiveTab fork-point sync", () => {
  beforeEach(() => {
    data.set({
      branchId: null,
      threads: {
        thr_abc: makeThread({ id: "thr_abc", forkRef: "ledger#845", title: "Bridge Worker" }),
        thr_xyz: makeThread({
          id: "thr_xyz",
          forkRef: "seq:1200",
          title: "Design Branch",
          interactive: true,
        }),
      },
    });
    ui.set({
      bench: "closed",
      tabs: [],
      activeTab: null,
      jump: null,
    });
  });

  it("opens a ThreadTab, keeps Main anchored, jumps to forkRef, and reuses existing tab", () => {
    openThreadTab("thr_abc");

    expect(data.get().branchId).toBeNull();
    expect(ui.get().bench).toBe("docked");
    expect(ui.get().tabs).toHaveLength(1);
    const firstTab = ui.get().tabs[0];
    expect(firstTab?.kind).toBe("thread");
    expect(firstTab?.ref).toBe("thr_abc");
    expect(firstTab?.title).toBe("Bridge Worker");
    expect(ui.get().activeTab).toBe(firstTab?.id);
    expect(ui.get().jump?.key).toBe("e-845");
    expect(ui.get().jump?.originLabel).toBe("Bridge Worker");

    // Reopening the same thread reuses the existing tab instead of duplicating.
    openThreadTab("thr_abc");
    expect(ui.get().tabs).toHaveLength(1);

    // stepIntoBranch routes through openThreadTab and never swaps out Main.
    stepIntoBranch("thr_xyz");
    expect(data.get().branchId).toBeNull();
    expect(ui.get().tabs).toHaveLength(2);
    expect(ui.get().jump?.key).toBe("e-1200");
    expect(ui.get().jump?.originLabel).toBe("Design Branch");

    // Switching back to the first thread tab re-syncs Main back to #845.
    ui.set({ jump: null });
    setActiveTab(firstTab?.id as string);
    expect(ui.get().activeTab).toBe(firstTab?.id);
    expect(ui.get().jump?.key).toBe("e-845");
    expect(ui.get().jump?.originLabel).toBe("Bridge Worker");
  });
});
