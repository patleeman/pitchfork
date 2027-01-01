import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyCssHighlights,
  benchTabFindKey,
  clearCssHighlights,
  closeDocumentFind,
  DOC_FIND_HIGHLIGHT_ACTIVE,
  DOC_FIND_HIGHLIGHT_ALL,
  documentFindStore,
  findCaseInsensitiveSpans,
  findTextareaMatches,
  findTextRanges,
  isDocumentFindOpen,
  isSearchableFindTarget,
  MAIN_WIKI_FIND_KEY,
  openDocumentFind,
  registerSearchableFindTarget,
  requestChatFindFocus,
  resetDocumentFindState,
  resolveFindTarget,
  setActiveFindPane,
  stepMatchIndex,
} from "../src/lib/document-find";

const SRC_ROOT = path.resolve(import.meta.dirname, "../src");

function readSrc(rel: string): string {
  return readFileSync(path.join(SRC_ROOT, rel), "utf8");
}

afterEach(() => {
  resetDocumentFindState();
  clearCssHighlights();
  vi.unstubAllGlobals();
});

describe("resolveFindTarget (focus-aware Cmd+F routing)", () => {
  it("targets active Page/Wiki/File tab when bench is full", () => {
    expect(
      resolveFindTarget({
        bench: "full",
        lastActivePane: "main",
        mainSurface: "main",
        mainViewMode: "chat",
        activeTab: { id: "tab_1", kind: "page" },
      }),
    ).toEqual({
      kind: "bench-tab",
      key: benchTabFindKey("tab_1"),
      tabId: "tab_1",
      tabKind: "page",
    });

    expect(
      resolveFindTarget({
        bench: "full",
        lastActivePane: "main",
        mainSurface: "main",
        mainViewMode: "chat",
        activeTab: { id: "tab_2", kind: "wiki" },
      }),
    )?.toMatchObject({ kind: "bench-tab", tabId: "tab_2", tabKind: "wiki" });

    expect(
      resolveFindTarget({
        bench: "full",
        lastActivePane: "main",
        mainSurface: "main",
        mainViewMode: "chat",
        activeTab: { id: "tab_3", kind: "file" },
      }),
    )?.toMatchObject({ kind: "bench-tab", tabId: "tab_3", tabKind: "file" });
  });

  it("never steals Cmd+F into hidden Main Chat when bench is full on an unsupported tab", () => {
    expect(
      resolveFindTarget({
        bench: "full",
        lastActivePane: "main",
        mainSurface: "main",
        mainViewMode: "chat",
        activeTab: { id: "tab_s", kind: "settings" },
      }),
    ).toBeNull();
  });

  it("targets the bench tab in docked split view when lastActivePane is bench", () => {
    expect(
      resolveFindTarget({
        bench: "docked",
        lastActivePane: "bench",
        mainSurface: "main",
        mainViewMode: "chat",
        activeTab: { id: "tab_pg", kind: "page" },
      }),
    ).toEqual({
      kind: "bench-tab",
      key: benchTabFindKey("tab_pg"),
      tabId: "tab_pg",
      tabKind: "page",
    });
  });

  it("targets Main Chat in docked split view when lastActivePane is main", () => {
    expect(
      resolveFindTarget({
        bench: "docked",
        lastActivePane: "main",
        mainSurface: "main",
        mainViewMode: "chat",
        activeTab: { id: "tab_pg", kind: "page" },
      }),
    ).toEqual({ kind: "chat" });
  });

  it("targets Main Wiki when mainSurface is wiki", () => {
    expect(
      resolveFindTarget({
        bench: "closed",
        lastActivePane: "bench",
        mainSurface: "wiki",
        mainViewMode: "chat",
        activeTab: null,
      }),
    ).toEqual({ kind: "main-wiki", key: MAIN_WIKI_FIND_KEY });

    expect(
      resolveFindTarget({
        bench: "docked",
        lastActivePane: "main",
        mainSurface: "wiki",
        mainViewMode: "ledger",
        activeTab: { id: "tab_pg", kind: "page" },
      }),
    ).toEqual({ kind: "main-wiki", key: MAIN_WIKI_FIND_KEY });
  });

  it("returns null on Main surfaces without in-document find (library / ledger)", () => {
    expect(
      resolveFindTarget({
        bench: "closed",
        lastActivePane: "main",
        mainSurface: "library",
        mainViewMode: "chat",
        activeTab: null,
      }),
    ).toBeNull();

    expect(
      resolveFindTarget({
        bench: "closed",
        lastActivePane: "main",
        mainSurface: "main",
        mainViewMode: "ledger",
        activeTab: null,
      }),
    ).toBeNull();
  });

  it("manages openTargetKey, focusNonce, searchable registration, and clean pane switching", () => {
    setActiveFindPane("bench");
    const tabKey = benchTabFindKey("tab_a");

    // Unregistered targets (loading/binary/error FileTab) are rejected cleanly so
    // isDocumentFindOpen() can never stay stuck true.
    expect(openDocumentFind(tabKey)).toBe(false);
    expect(isDocumentFindOpen()).toBe(false);

    const unregister = registerSearchableFindTarget(tabKey);
    expect(isSearchableFindTarget(tabKey)).toBe(true);
    expect(openDocumentFind(tabKey)).toBe(true);
    expect(isDocumentFindOpen()).toBe(true);
    expect(documentFindStore.get().openTargetKey).toBe("bench-tab:tab_a");
    const firstNonce = documentFindStore.get().focusNonce;

    // Re-invoking Cmd+F in same open target bumps focusNonce to re-select input.
    expect(openDocumentFind(tabKey)).toBe(true);
    expect(documentFindStore.get().focusNonce).toBe(firstNonce + 1);

    // Closing a different target key is a no-op.
    closeDocumentFind(benchTabFindKey("tab_other"));
    expect(isDocumentFindOpen()).toBe(true);

    // Switching to Chat closes doc find and bumps chatFocusNonce.
    requestChatFindFocus();
    expect(isDocumentFindOpen()).toBe(false);
    expect(documentFindStore.get().chatFocusNonce).toBe(1);

    // Unregistering while open closes doc find immediately.
    expect(openDocumentFind(tabKey)).toBe(true);
    expect(isDocumentFindOpen()).toBe(true);
    unregister();
    expect(isSearchableFindTarget(tabKey)).toBe(false);
    expect(isDocumentFindOpen()).toBe(false);
  });
});

describe("findCaseInsensitiveSpans (Unicode offset safety)", () => {
  it("maps expanding lowercase characters like İ accurately without dropping matches", () => {
    expect(findCaseInsensitiveSpans("İ", "i")).toEqual([[0, 1]]);
    expect(findCaseInsensitiveSpans("AİB", "i")).toEqual([[1, 2]]);
    expect(findCaseInsensitiveSpans("AİB", "a")).toEqual([[0, 1]]);
    expect(findCaseInsensitiveSpans("AİB", "b")).toEqual([[2, 3]]);
  });
});

describe("stepMatchIndex", () => {
  it("wraps forward and backward cleanly", () => {
    expect(stepMatchIndex(0, 0, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(1, 3, -1)).toBe(0);
  });
});

describe("findTextareaMatches", () => {
  it("finds case-insensitive matches with accurate line numbers without mutating input", () => {
    const source = "Alpha line\nbeta ALPHA\ngamma\nalpha!";
    const matches = findTextareaMatches(source, "alpha");
    expect(matches).toEqual([
      { start: 0, end: 5, line: 0 },
      { start: 16, end: 21, line: 1 },
      { start: 28, end: 33, line: 3 },
    ]);
    expect(findTextareaMatches(source, "   ")).toEqual([]);
  });
});

describe("CSS Custom Highlight ownership & cleanup", () => {
  it("splits active and inactive matches into separate highlights and clears safely by owner", () => {
    const stored = new Map<string, { ranges: unknown[]; priority?: number }>();
    class MockHighlight {
      ranges: unknown[];
      priority?: number;
      constructor(...ranges: unknown[]) {
        this.ranges = ranges;
      }
      add(range: unknown) {
        this.ranges.push(range);
        return this;
      }
    }
    vi.stubGlobal("Highlight", MockHighlight);
    vi.stubGlobal("CSS", {
      highlights: {
        set(name: string, hl: { ranges: unknown[]; priority?: number }) {
          stored.set(name, hl);
        },
        delete(name: string) {
          return stored.delete(name);
        },
      },
    });

    const r1 = { id: 1 } as unknown as Range;
    const r2 = { id: 2 } as unknown as Range;
    const r3 = { id: 3 } as unknown as Range;

    expect(applyCssHighlights("owner-a", [r1, r2, r3], 1)).toBe(true);
    expect(stored.get(DOC_FIND_HIGHLIGHT_ALL)?.ranges).toEqual([r1, r3]);
    expect(stored.get(DOC_FIND_HIGHLIGHT_ALL)?.priority).toBe(1);
    expect(stored.get(DOC_FIND_HIGHLIGHT_ACTIVE)?.ranges).toEqual([r2]);
    expect(stored.get(DOC_FIND_HIGHLIGHT_ACTIVE)?.priority).toBe(2);

    // Unmounting a different owner must NOT wipe owner-a's highlights.
    clearCssHighlights("owner-b");
    expect(stored.size).toBe(2);

    // Clearing the owning key removes both highlights.
    clearCssHighlights("owner-a");
    expect(stored.size).toBe(0);
  });

  it("returns false gracefully when CSS.highlights is unavailable", () => {
    vi.stubGlobal("CSS", {});
    expect(applyCssHighlights("owner-a", [{} as Range], 0)).toBe(false);
  });

  it("handles 150,000+ matches without spreading into constructor (no call stack overflow)", () => {
    const stored = new Map<string, { ranges: unknown[]; priority?: number }>();
    class MockHighlight {
      ranges: unknown[];
      priority?: number;
      constructor(...ranges: unknown[]) {
        this.ranges = ranges;
      }
      add(range: unknown) {
        this.ranges.push(range);
        return this;
      }
    }
    vi.stubGlobal("Highlight", MockHighlight);
    vi.stubGlobal("CSS", {
      highlights: {
        set(name: string, hl: { ranges: unknown[]; priority?: number }) {
          stored.set(name, hl);
        },
        delete(name: string) {
          return stored.delete(name);
        },
      },
    });

    const count = 150_000;
    const ranges = Array.from({ length: count }, (_, i) => ({ id: i }) as unknown as Range);
    expect(applyCssHighlights("owner-big", ranges, 42)).toBe(true);
    expect(stored.get(DOC_FIND_HIGHLIGHT_ALL)?.ranges).toHaveLength(count - 1);
    expect(stored.get(DOC_FIND_HIGHLIGHT_ACTIVE)?.ranges).toHaveLength(1);
  });
});

describe("findTextRanges (non-mutating DOM range search)", () => {
  it("matches across inline nodes within a block, skips excluded/hidden/svg chrome, and does not cross block boundaries", () => {
    type FakeNode = FakeText | FakeElement;

    class FakeText {
      nodeType = 3;
      data: string;
      parentElement: FakeElement | null = null;
      constructor(data: string) {
        this.data = data;
      }
      get textContent() {
        return this.data;
      }
    }

    class FakeElement {
      nodeType = 1;
      tagName: string;
      attrs: Record<string, string>;
      children: FakeNode[] = [];
      parentElement: FakeElement | null = null;
      ownerDocument: FakeDocument;
      style: { display?: string; visibility?: string } = {};
      constructor(
        tag: string,
        ownerDocument: FakeDocument,
        attrs: Record<string, string> = {},
        children: FakeNode[] = [],
      ) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = ownerDocument;
        this.attrs = attrs;
        for (const ch of children) {
          ch.parentElement = this;
          this.children.push(ch);
        }
      }
      hasAttribute(name: string) {
        return name in this.attrs;
      }
      getAttribute(name: string) {
        return this.attrs[name] ?? null;
      }
      matchesSimple(sel: string): boolean {
        const s = sel.trim();
        if (s.startsWith(".")) return (this.attrs.class ?? "").split(/\s+/).includes(s.slice(1));
        if (s.startsWith("[")) {
          const m = /^\[([\w-]+)(?:='([^']*)')?\]$/.exec(s);
          if (!m) return false;
          const [, k, v] = m;
          if (!k) return false;
          return v === undefined ? k in this.attrs : this.attrs[k] === v;
        }
        return this.tagName === s.toUpperCase();
      }
      closest(selectorList: string): FakeElement | null {
        const sels = selectorList.split(",");
        let cur: FakeElement | null = this;
        while (cur) {
          const el: FakeElement = cur;
          if (sels.some((s) => el.matchesSimple(s))) return el;
          cur = el.parentElement;
        }
        return null;
      }
    }

    class FakeDocument {
      createRange() {
        const range = {
          startContainer: null as FakeText | null,
          startOffset: 0,
          endContainer: null as FakeText | null,
          endOffset: 0,
          setStart(n: FakeText, o: number) {
            range.startContainer = n;
            range.startOffset = o;
          },
          setEnd(n: FakeText, o: number) {
            range.endContainer = n;
            range.endOffset = o;
          },
        };
        return range;
      }
      createTreeWalker(
        root: FakeElement,
        _what: number,
        filter: { acceptNode: (n: FakeNode) => number },
      ) {
        const nodes: FakeText[] = [];
        const walk = (el: FakeNode) => {
          if (el instanceof FakeText) {
            if (filter.acceptNode(el) === 1) nodes.push(el);
            return;
          }
          for (const ch of el.children) walk(ch);
        };
        walk(root);
        let idx = -1;
        return {
          nextNode() {
            idx += 1;
            return nodes[idx] ?? null;
          },
        };
      }
    }

    vi.stubGlobal("Text", FakeText);
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 });

    const doc = new FakeDocument();
    const inlineA = new FakeText("Desktop ");
    const inlineB = new FakeText("Work");
    const inlineC = new FakeText("bench");
    const block1 = new FakeText("Foo");
    const block2 = new FakeText("Bar");
    const hiddenText = new FakeText("Workbench hidden");
    const svgText = new FakeText("Workbench svg");
    const btnText = new FakeText("Workbench button");
    const lineNumText = new FakeText("42");

    const root = new FakeElement("div", doc, {}, [
      new FakeElement("p", doc, {}, [
        inlineA,
        new FakeElement("strong", doc, {}, [inlineB]),
        inlineC,
      ]),
      new FakeElement("p", doc, {}, [block1]),
      new FakeElement("p", doc, {}, [block2]),
      new FakeElement("div", doc, { hidden: "" }, [hiddenText]),
      new FakeElement("svg", doc, {}, [svgText]),
      new FakeElement("button", doc, {}, [btnText]),
      new FakeElement("td", doc, { "data-find-exclude": "" }, [lineNumText]),
    ]);

    const ranges = findTextRanges(root as unknown as Element, "workbench");
    expect(ranges).toHaveLength(1);
    expect(ranges[0]).toMatchObject({
      startContainer: inlineB,
      startOffset: 0,
      endContainer: inlineC,
      endOffset: 5,
    });

    // Must not match across separate <p> blocks.
    expect(findTextRanges(root as unknown as Element, "foobar")).toHaveLength(0);

    // Must skip [data-find-exclude] line number cells.
    expect(findTextRanges(root as unknown as Element, "42")).toHaveLength(0);

    // DOM nodes remain completely untouched (zero <mark> insertion).
    expect(root.children.length).toBe(7);
    expect(inlineB.data).toBe("Work");
    expect(inlineC.data).toBe("bench");
  });
});

describe("integration wiring contracts", () => {
  it("keeps PageTab, WikiTab, FileTab, and App wired cleanly onto one reusable DocumentFindBar", () => {
    const appSrc = readSrc("App.tsx");
    const pageSrc = readSrc("tabs/PageTab.tsx");
    const wikiSrc = readSrc("tabs/WikiTab.tsx");
    const fileSrc = readSrc("tabs/FileTab.tsx");
    const findBarSrc = readSrc("components/DocumentFindBar.tsx");
    const inlineFindSrc = readSrc("components/transcript/InlineFindBar.tsx");
    const transcriptSrc = readSrc("components/Transcript.tsx");
    const shellCss = readSrc("styles/shell.css");

    expect(appSrc).toContain("resolveFindTarget");
    expect(appSrc).toContain("inferFindPaneFromTarget");
    expect(appSrc).toContain("focusin");
    expect(appSrc).toContain("pointerdown");
    expect(appSrc).toContain("MAIN_WIKI_FIND_KEY");

    expect(pageSrc).toContain("<DocumentFindBar");
    expect(pageSrc).toContain("benchTabFindKey(tab.id)");

    expect(wikiSrc).toContain("<DocumentFindBar");
    expect(wikiSrc).toContain("findTargetKey");

    expect(fileSrc).toContain("<DocumentFindBar");
    expect(fileSrc).toContain("data-find-exclude");

    expect(findBarSrc).toContain("setOverlayOpen");
    expect(findBarSrc).toContain("isComposing");
    expect(findBarSrc).toContain("MutationObserver");
    expect(inlineFindSrc).toContain("chatFocusNonce");
    expect(inlineFindSrc).toContain("isComposing");
    expect(transcriptSrc).toContain("isDocumentFindOpen()");

    expect(shellCss).toContain("::highlight(pf-doc-find)");
    expect(shellCss).toContain("::highlight(pf-doc-find-active)");
  });
});
