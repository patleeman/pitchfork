import { describe, expect, it, vi } from "vitest";

const dompurifyState = vi.hoisted(() => ({
  mockFragment: null as unknown,
}));

vi.mock("dompurify", () => ({
  default: {
    sanitize: () => dompurifyState.mockFragment,
  },
}));

import {
  clampMermaidZoom,
  closeMermaidLightbox,
  computeFitScale,
  copyTextWithFallback,
  getVisibleFocusableElements,
  isMermaidLightboxOpen,
  MERMAID_MAX_ZOOM,
  MERMAID_MIN_ZOOM,
  mermaidThemeConfig,
  openMermaidLightbox,
  parseSvgLengthAttr,
} from "../src/lib/mermaid-lightbox";

describe("mermaid-lightbox helpers", () => {
  it("clamps zoom scale safely within interactive bounds", () => {
    expect(clampMermaidZoom(0.01)).toBe(MERMAID_MIN_ZOOM);
    expect(clampMermaidZoom(100)).toBe(MERMAID_MAX_ZOOM);
    expect(clampMermaidZoom(1.5)).toBe(1.5);
    expect(clampMermaidZoom(Number.NaN)).toBe(1);
    expect(clampMermaidZoom(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("ignores percentage SVG width/height attributes when measuring natural bounds", () => {
    expect(parseSvgLengthAttr("100%")).toBeNull();
    expect(parseSvgLengthAttr("80%")).toBeNull();
    expect(parseSvgLengthAttr("0")).toBeNull();
    expect(parseSvgLengthAttr("640px")).toBe(640);
    expect(parseSvgLengthAttr("420.5")).toBeCloseTo(420.5);
  });

  it("computes fit scale from SVG natural bounds and viewport dimensions", () => {
    // Wide 1600x400 diagram inside 896x696 stage (minus 48px padding each side -> 800x600)
    expect(computeFitScale(1600, 400, 896, 696, 48)).toBeCloseTo(0.5, 4);
    // Tall 400x1200 diagram inside 896x696 stage (800x600)
    expect(computeFitScale(400, 1200, 896, 696, 48)).toBeCloseTo(0.5, 4);
    // Small diagram caps upward fit at 2.5x instead of blowing up pixels
    expect(computeFitScale(100, 100, 1200, 900, 48)).toBe(2.5);
    // Degenerate dimensions return 1.0 safely
    expect(computeFitScale(0, 100, 800, 600)).toBe(1);
    expect(computeFitScale(400, 200, 0, 600)).toBe(1);
  });

  it("provides monochrome base theme configs with high label contrast in both modes", () => {
    const dark = mermaidThemeConfig("dark");
    const light = mermaidThemeConfig("light");

    expect(dark.theme).toBe("base");
    expect(light.theme).toBe("base");
    expect(dark.themeVariables.primaryTextColor).toBe("#eff1f6");
    expect(light.themeVariables.primaryTextColor).toBe("#1c1e22");
    expect(dark.themeVariables.actorBorder).not.toBe(light.themeVariables.actorBorder);
    expect(dark.themeCSS).toContain(".actor");
    expect(light.themeCSS).toContain(".actor");

    // Ensure actor colors stay monochrome (equal/near-equal RGB saturation, no neon teal/purple).
    const hexToSat = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      const r = ((n >> 16) & 255) / 255;
      const g = ((n >> 8) & 255) / 255;
      const b = (n & 255) / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      return max === 0 ? 0 : (max - min) / max;
    };
    expect(hexToSat(dark.themeVariables.actorBorder)).toBeLessThan(0.28);
    expect(hexToSat(light.themeVariables.actorBorder)).toBeLessThan(0.2);
    expect(hexToSat(dark.themeVariables.primaryColor)).toBeLessThan(0.25);
    expect(hexToSat(light.themeVariables.primaryColor)).toBeLessThan(0.1);
  });

  it("renders WCAG >= 4.5:1 luminance contrast for primary text on node fills", () => {
    const luminance = (hex: string) => {
      const n = Number.parseInt(hex.slice(1), 16);
      const chan = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * chan((n >> 16) & 255) + 0.7152 * chan((n >> 8) & 255) + 0.0722 * chan(n & 255)
      );
    };
    const contrast = (a: string, b: string) => {
      const la = luminance(a);
      const lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };

    const dark = mermaidThemeConfig("dark").themeVariables;
    const light = mermaidThemeConfig("light").themeVariables;

    expect(contrast(dark.primaryTextColor, dark.primaryColor)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.actorTextColor, dark.actorBkg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(dark.lineColor, dark.background)).toBeGreaterThanOrEqual(4.5);

    expect(contrast(light.primaryTextColor, light.primaryColor)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light.actorTextColor, light.actorBkg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(light.lineColor, light.background)).toBeGreaterThanOrEqual(4.5);
  });

  it("filters out hidden, inert, disabled, aria-hidden, and zero-rect elements from focus trap", () => {
    const makeBtn = (opts: {
      disabled?: boolean;
      hidden?: boolean;
      inert?: boolean;
      ariaHidden?: string;
      inHiddenParent?: boolean;
      visibility?: string;
      display?: string;
      rects?: number;
    }) => {
      const attrs = new Map<string, string>();
      if (opts.disabled) attrs.set("disabled", "");
      if (opts.hidden) attrs.set("hidden", "");
      if (opts.inert) attrs.set("inert", "");
      if (opts.ariaHidden) attrs.set("aria-hidden", opts.ariaHidden);
      return {
        hasAttribute: (k: string) => attrs.has(k),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        closest: () => (opts.inHiddenParent ? {} : null),
        getClientRects: () => new Array(opts.rects ?? 1),
        _style: {
          display: opts.display ?? "inline-block",
          visibility: opts.visibility ?? "visible",
        },
      };
    };

    const visible = makeBtn({});
    const buttons = [
      visible,
      makeBtn({ disabled: true }),
      makeBtn({ hidden: true }),
      makeBtn({ inert: true }),
      makeBtn({ ariaHidden: "true" }),
      makeBtn({ inHiddenParent: true }),
      makeBtn({ visibility: "hidden" }),
      makeBtn({ display: "none" }),
      makeBtn({ rects: 0 }),
    ];

    const root = {
      querySelectorAll: () => buttons,
    } as unknown as HTMLElement;

    const origWindow = globalThis.window;
    globalThis.window = {
      getComputedStyle: (el: { _style: { display: string; visibility: string } }) => el._style,
    } as unknown as Window & typeof globalThis;

    try {
      expect(getVisibleFocusableElements(root)).toEqual([visible]);
    } finally {
      globalThis.window = origWindow;
    }
  });

  it("falls back to textarea execCommand when clipboard.writeText rejects and cleans up on throw", async () => {
    const appended: unknown[] = [];
    let removedCount = 0;
    const origNavigator = globalThis.navigator;
    const origDocument = globalThis.document;

    const fakeTextarea = {
      value: "",
      style: { position: "", opacity: "" },
      setAttribute: vi.fn(),
      select: vi.fn(),
      remove: vi.fn(() => {
        removedCount += 1;
      }),
    };

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: vi.fn(async () => {
            throw new Error("permission denied");
          }),
        },
      },
    });

    const execCommand = vi.fn(() => true);
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        body: {
          appendChild: (el: unknown) => appended.push(el),
        },
        createElement: () => fakeTextarea,
        execCommand,
      },
    });

    try {
      // 1. writeText rejects -> falls back cleanly to execCommand("copy") and removes textarea.
      const ok = await copyTextWithFallback("flowchart LR\n  A --> B");
      expect(ok).toBe(true);
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(appended.length).toBe(1);
      expect(removedCount).toBe(1);

      // 2. execCommand throws -> still removes temporary textarea in finally and returns false.
      execCommand.mockImplementationOnce(() => {
        throw new Error("execCommand failed");
      });
      const failed = await copyTextWithFallback("flowchart LR\n  A --> C");
      expect(failed).toBe(false);
      expect(appended.length).toBe(2);
      expect(removedCount).toBe(2);
    } finally {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNavigator });
      Object.defineProperty(globalThis, "document", { configurable: true, value: origDocument });
    }
  });

  it("exposes close/open lifecycle cleanup helpers safely in non-DOM environments", () => {
    expect(isMermaidLightboxOpen()).toBe(false);
    expect(() => closeMermaidLightbox()).not.toThrow();
    expect(() =>
      openMermaidLightbox({ svg: "<svg></svg>", source: "A-->B", mode: "dark" }),
    ).not.toThrow();
    expect(isMermaidLightboxOpen()).toBe(false);
  });

  it("wraps Tab/Shift+Tab cleanly in both Diagram and Source views and cleans up on unmount/navigation", () => {
    interface FakeEl {
      tagName: string;
      type: string;
      className: string;
      textContent: string;
      title: string;
      hidden: boolean;
      inert: boolean;
      disabled: boolean;
      isConnected: boolean;
      style: Record<string, string>;
      dataset: Record<string, string>;
      attrs: Map<string, string>;
      children: FakeEl[];
      parent: FakeEl | null;
      listeners: Map<string, Array<(ev: unknown) => void>>;
      classList: {
        add: (c: string) => void;
        remove: (c: string) => void;
      };
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      hasAttribute: (k: string) => boolean;
      append: (...nodes: FakeEl[]) => void;
      appendChild: (node: FakeEl) => FakeEl;
      remove: () => void;
      addEventListener: (name: string, fn: (ev: unknown) => void) => void;
      dispatchEvent: (ev: { type: string; preventDefault?: () => void }) => void;
      click: () => void;
      focus: () => void;
      closest: (selector: string) => FakeEl | null;
      getClientRects: () => Array<object>;
      getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
      querySelector: (selector: string) => FakeEl | null;
      querySelectorAll: (selector: string) => FakeEl[];
    }

    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origHTMLElement = globalThis.HTMLElement;
    const origMutationObserver = globalThis.MutationObserver;

    class FakeHTMLElement {}
    let activeEl: FakeEl | null = null;
    const getActiveEl = (): FakeEl | null => activeEl;
    const windowListeners = new Map<string, Array<(ev: unknown) => void>>();
    const activeObservers: Array<{
      cb: () => void;
      target: FakeEl | null;
      options: MutationObserverInit | null;
      disconnected: boolean;
    }> = [];
    const containsNode = (root: FakeEl, target: FakeEl): boolean => {
      if (root === target) return true;
      return root.children.some((c) => containsNode(c, target));
    };
    const notifyObserversForParent = (formerParent: FakeEl | null) => {
      if (!formerParent) return;
      for (const rec of [...activeObservers]) {
        if (rec.disconnected || !rec.target) continue;
        const matches =
          rec.target === formerParent ||
          (Boolean(rec.options?.subtree) && containsNode(rec.target, formerParent));
        if (rec.options?.childList && matches) {
          rec.cb();
        }
      }
    };

    const makeEl = (tag: string): FakeEl => {
      const classes = new Set<string>();
      const el: FakeEl = {
        tagName: tag.toUpperCase(),
        type: "",
        className: "",
        textContent: "",
        title: "",
        hidden: false,
        inert: false,
        disabled: false,
        isConnected: false,
        style: {},
        dataset: {},
        attrs: new Map(),
        children: [],
        parent: null,
        listeners: new Map(),
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
        },
        setAttribute: (k, v) => {
          el.attrs.set(k, v);
        },
        getAttribute: (k) => {
          if (k === "data-mermaid-lb") return el.dataset.mermaidLb ?? null;
          return el.attrs.get(k) ?? null;
        },
        hasAttribute: (k) => {
          if (k === "disabled") return el.disabled;
          if (k === "hidden") return el.hidden;
          if (k === "inert") return el.inert;
          return el.attrs.has(k);
        },
        append: (...nodes) => {
          for (const n of nodes) el.appendChild(n);
        },
        appendChild: (node) => {
          node.parent = el;
          node.isConnected = true;
          el.children.push(node);
          return node;
        },
        remove: () => {
          const formerParent = el.parent;
          if (el.parent) {
            el.parent.children = el.parent.children.filter((c) => c !== el);
            el.parent = null;
          }
          el.isConnected = false;
          notifyObserversForParent(formerParent);
        },
        addEventListener: (name, fn) => {
          const list = el.listeners.get(name) ?? [];
          list.push(fn);
          el.listeners.set(name, list);
        },
        dispatchEvent: (ev) => {
          for (const fn of el.listeners.get(ev.type) ?? []) fn(ev);
        },
        click: () => {
          el.dispatchEvent({ type: "click" });
        },
        focus: () => {
          activeEl = el;
        },
        closest: (selector) => {
          let cur: FakeEl | null = el;
          while (cur) {
            if (selector.includes("[hidden]") && cur.hidden) return cur;
            if (selector.includes("[inert]") && cur.inert) return cur;
            if (
              selector.includes("[aria-hidden='true']") &&
              cur.getAttribute("aria-hidden") === "true"
            ) {
              return cur;
            }
            cur = cur.parent;
          }
          return null;
        },
        getClientRects: () => (el.hidden ? [] : [{}]),
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1024, height: 768 }),
        querySelector: (selector) => {
          if (selector === "svg") return el.querySelectorAll("svg")[0] ?? null;
          return null;
        },
        querySelectorAll: (selector) => {
          const out: FakeEl[] = [];
          const walk = (node: FakeEl) => {
            for (const child of node.children) {
              if (selector === "svg" && child.tagName === "SVG") out.push(child);
              if (
                selector.includes("button:not([disabled])") &&
                child.tagName === "BUTTON" &&
                !child.disabled
              ) {
                out.push(child);
              }
              walk(child);
            }
          };
          walk(el);
          return out;
        },
      };
      return el;
    };

    const body = makeEl("body");
    body.isConnected = true;
    body.style.overflow = "";

    const fakeSvg = makeEl("svg");
    fakeSvg.setAttribute("viewBox", "0 0 200 100");
    const fakeFragment = makeEl("fragment");
    fakeFragment.appendChild(fakeSvg);

    dompurifyState.mockFragment = fakeFragment;

    const fakeDoc = {
      body,
      get activeElement() {
        return activeEl;
      },
      createElement: makeEl,
    };

    const fakeWindow = {
      addEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = windowListeners.get(name) ?? [];
        list.push(fn);
        windowListeners.set(name, list);
      },
      removeEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = windowListeners.get(name) ?? [];
        windowListeners.set(
          name,
          list.filter((item) => item !== fn),
        );
      },
      dispatchEvent: (ev: {
        type: string;
        key?: string;
        shiftKey?: boolean;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      }) => {
        for (const fn of [...(windowListeners.get(ev.type) ?? [])]) fn(ev);
      },
      clearTimeout: (id: number) => globalThis.clearTimeout(id),
      setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
      getComputedStyle: (el: FakeEl) => ({
        display: el.hidden ? "none" : "inline-block",
        visibility: el.style.visibility ?? "visible",
      }),
    };

    class FakeMutationObserver {
      private readonly record: {
        cb: () => void;
        target: FakeEl | null;
        options: MutationObserverInit | null;
        disconnected: boolean;
      };
      constructor(cb: () => void) {
        this.record = { cb, target: null, options: null, disconnected: false };
        activeObservers.push(this.record);
      }
      observe(target: FakeEl, options?: MutationObserverInit) {
        this.record.target = target;
        this.record.options = options ?? null;
      }
      disconnect() {
        this.record.disconnected = true;
      }
    }

    Object.defineProperty(globalThis, "HTMLElement", {
      configurable: true,
      value: FakeHTMLElement,
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: fakeDoc,
    });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: fakeWindow,
    });
    Object.defineProperty(globalThis, "MutationObserver", {
      configurable: true,
      value: FakeMutationObserver,
    });

    const dispatchTab = (shiftKey: boolean) => {
      let prevented = false;
      fakeWindow.dispatchEvent({
        type: "keydown",
        key: "Tab",
        shiftKey,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {},
      });
      return { focused: getActiveEl()?.getAttribute("data-mermaid-lb") ?? null, prevented };
    };

    const listenerCount = () =>
      [...windowListeners.values()].reduce((sum, list) => sum + list.length, 0);

    try {
      const trigger = makeEl("div");
      body.appendChild(trigger);

      openMermaidLightbox({
        svg: '<svg viewBox="0 0 200 100"><rect width="200" height="100"/></svg>',
        source: "flowchart LR\n  A --> B",
        mode: "dark",
        triggerElement: trigger as unknown as HTMLElement,
      });

      expect(isMermaidLightboxOpen()).toBe(true);
      expect(body.style.overflow).toBe("hidden");
      expect(getActiveEl()?.getAttribute("data-mermaid-lb")).toBe("close");
      expect(listenerCount()).toBe(5);

      // Diagram view: Tab wraps from close -> zoom-out; Shift+Tab wraps back to close.
      expect(dispatchTab(false)).toEqual({ focused: "zoom-out", prevented: true });
      expect(dispatchTab(true)).toEqual({ focused: "close", prevented: true });

      // Toggle Source view: zoom controls become hidden, inert, and disabled;
      // Tab/Shift+Tab wrap strictly across [toggle-source, copy-source, close].
      const overlay = body.children.find((c) => c.className === "pf-mermaid-lb-backdrop");
      expect(overlay).toBeTruthy();
      const buttons = overlay?.querySelectorAll("button:not([disabled])") ?? [];
      const toggleBtn = buttons.find((b) => b.getAttribute("data-mermaid-lb") === "toggle-source");
      const zoomOutBtn = buttons.find((b) => b.getAttribute("data-mermaid-lb") === "zoom-out");
      toggleBtn?.click();
      expect(zoomOutBtn?.disabled).toBe(true);
      expect(zoomOutBtn?.parent?.hidden).toBe(true);
      expect(zoomOutBtn?.parent?.inert).toBe(true);

      toggleBtn?.focus();
      expect(dispatchTab(true)).toEqual({ focused: "close", prevented: true });
      expect(dispatchTab(false)).toEqual({ focused: "toggle-source", prevented: true });

      // Verify MutationObserver registered cleanly on document.body with childList + subtree.
      const mountObserver = activeObservers[activeObservers.length - 1];
      expect(mountObserver?.target).toBe(body);
      expect(mountObserver?.options).toEqual({ childList: true, subtree: true });
      expect(mountObserver?.disconnected).toBe(false);

      // Unmount cleanup fires automatically via trigger.remove() -> MutationObserver.
      trigger.remove();
      expect(isMermaidLightboxOpen()).toBe(false);
      expect(body.children.some((c) => c.className === "pf-mermaid-lb-backdrop")).toBe(false);
      expect(body.style.overflow).toBe("");
      expect(mountObserver?.disconnected).toBe(true);
      expect(listenerCount()).toBe(0);

      // Navigation cleanup on pagehide, popstate, and hashchange.
      for (const navEvent of ["pagehide", "popstate", "hashchange"] as const) {
        const t = makeEl("div");
        body.appendChild(t);
        openMermaidLightbox({
          svg: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
          source: "flowchart LR\n  X --> Y",
          mode: "light",
          triggerElement: t as unknown as HTMLElement,
        });
        const navObserver = activeObservers[activeObservers.length - 1];
        expect(isMermaidLightboxOpen()).toBe(true);
        expect(body.children.some((c) => c.className === "pf-mermaid-lb-backdrop")).toBe(true);
        fakeWindow.dispatchEvent({ type: navEvent });
        expect(isMermaidLightboxOpen()).toBe(false);
        expect(body.children.some((c) => c.className === "pf-mermaid-lb-backdrop")).toBe(false);
        expect(body.style.overflow).toBe("");
        expect(navObserver?.disconnected).toBe(true);
        expect(listenerCount()).toBe(0);
        t.remove();
      }
    } finally {
      closeMermaidLightbox();
      dompurifyState.mockFragment = null;
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
      Object.defineProperty(globalThis, "document", { configurable: true, value: origDocument });
      Object.defineProperty(globalThis, "HTMLElement", {
        configurable: true,
        value: origHTMLElement,
      });
      Object.defineProperty(globalThis, "MutationObserver", {
        configurable: true,
        value: origMutationObserver,
      });
    }
  });
});
