import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyExternalLink, handleExternalLinkClick, openExternalUrl } from "../src/lib/native";

const mockInvoke = vi.fn().mockResolvedValue(undefined);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

afterEach(() => {
  mockInvoke.mockClear();
  vi.unstubAllGlobals();
});

function makeClick(overrides: Partial<Parameters<typeof handleExternalLinkClick>[0]> = {}) {
  let prevented = false;
  return {
    event: {
      href: "https://example.com/docs",
      defaultPrevented: false,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault: () => {
        prevented = true;
      },
      ...overrides,
    },
    wasPrevented: () => prevented,
  };
}

describe("classifyExternalLink", () => {
  const opts = {
    baseUrl: "http://localhost:1420/index.html",
    appOrigin: "http://localhost:1420",
  };

  it("treats external http, https, and mailto URLs as external", () => {
    expect(classifyExternalLink("https://github.com/pitchfork", opts)).toEqual({
      kind: "external",
      url: "https://github.com/pitchfork",
      protocol: "https:",
    });
    expect(classifyExternalLink("http://localhost:5173/preview", opts)).toEqual({
      kind: "external",
      url: "http://localhost:5173/preview",
      protocol: "http:",
    });
    expect(classifyExternalLink("mailto:team@example.com?subject=Hi", opts)).toEqual({
      kind: "external",
      url: "mailto:team@example.com?subject=Hi",
      protocol: "mailto:",
    });
  });

  it("keeps hash links, empty hrefs, and same-origin links internal", () => {
    expect(classifyExternalLink("", opts)).toEqual({ kind: "internal" });
    expect(classifyExternalLink("#section-2", opts)).toEqual({ kind: "internal" });
    expect(classifyExternalLink("/wiki/root.md", opts)).toEqual({ kind: "internal" });
    expect(classifyExternalLink("http://localhost:1420/other#top", opts)).toEqual({
      kind: "internal",
    });
  });

  it("blocks file, javascript, vbscript, data, empty mailto, and control characters", () => {
    expect(classifyExternalLink("file:///etc/passwd", opts).kind).toBe("blocked");
    expect(classifyExternalLink("javascript:alert(1)", opts).kind).toBe("blocked");
    expect(classifyExternalLink("vbscript:msgbox(1)", opts).kind).toBe("blocked");
    expect(classifyExternalLink("data:text/html,<h1>hi</h1>", opts).kind).toBe("blocked");
    expect(classifyExternalLink("mailto:", opts).kind).toBe("blocked");
    expect(classifyExternalLink("https://example.com/\nline", opts).kind).toBe("blocked");
  });
});

describe("handleExternalLinkClick", () => {
  const opts = {
    baseUrl: "http://localhost:1420/",
    appOrigin: "http://localhost:1420",
  };

  it("opens http(s) links in the built-in Browser tab on normal left-click", () => {
    const openExternal = vi.fn();
    const openInBrowser = vi.fn();
    const { event, wasPrevented } = makeClick({ href: "https://example.com/guide" });
    const handled = handleExternalLinkClick(event, { ...opts, openExternal, openInBrowser });
    expect(handled).toBe(true);
    expect(wasPrevented()).toBe(true);
    expect(openInBrowser).toHaveBeenCalledWith("https://example.com/guide");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("opens http(s) links externally on Cmd, Ctrl, Shift, Alt, or middle-click", () => {
    const cases: Array<[string, Partial<Parameters<typeof handleExternalLinkClick>[0]>]> = [
      ["metaKey", { href: "https://example.com/docs", metaKey: true }],
      ["ctrlKey", { href: "https://example.com/docs", ctrlKey: true }],
      ["shiftKey", { href: "http://127.0.0.1:3000/app", shiftKey: true }],
      ["altKey", { href: "https://example.com/docs", altKey: true }],
      ["middle-click", { href: "https://example.com/docs", button: 1 }],
    ];
    for (const [label, overrides] of cases) {
      const openExternal = vi.fn();
      const openInBrowser = vi.fn();
      const click = makeClick(overrides);
      expect(
        handleExternalLinkClick(click.event, { ...opts, openExternal, openInBrowser }),
        label,
      ).toBe(true);
      expect(click.wasPrevented(), label).toBe(true);
      expect(openExternal, label).toHaveBeenCalledTimes(1);
      expect(openInBrowser, label).not.toHaveBeenCalled();
    }
  });

  it("always opens mailto links externally even on normal left-click", () => {
    const openExternal = vi.fn();
    const openInBrowser = vi.fn();
    const mail = makeClick({ href: "mailto:hello@example.com" });
    expect(handleExternalLinkClick(mail.event, { ...opts, openExternal, openInBrowser })).toBe(
      true,
    );
    expect(mail.wasPrevented()).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("mailto:hello@example.com");
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("falls back to openExternal on left-click when no openInBrowser handler is provided", () => {
    const openExternal = vi.fn();
    const { event, wasPrevented } = makeClick({ href: "https://example.com/guide" });
    const handled = handleExternalLinkClick(event, { ...opts, openExternal });
    expect(handled).toBe(true);
    expect(wasPrevented()).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://example.com/guide");
  });

  it("leaves internal links, already-prevented events, and secondary clicks alone", () => {
    const openExternal = vi.fn();
    const openInBrowser = vi.fn();
    const hash = makeClick({ href: "#intro" });
    expect(handleExternalLinkClick(hash.event, { ...opts, openExternal, openInBrowser })).toBe(
      false,
    );
    expect(hash.wasPrevented()).toBe(false);

    const middleHash = makeClick({ href: "#intro", button: 1 });
    expect(
      handleExternalLinkClick(middleHash.event, { ...opts, openExternal, openInBrowser }),
    ).toBe(false);
    expect(middleHash.wasPrevented()).toBe(false);

    const right = makeClick({ href: "https://example.com", button: 2 });
    expect(handleExternalLinkClick(right.event, { ...opts, openExternal, openInBrowser })).toBe(
      false,
    );

    const already = makeClick({ href: "https://example.com", defaultPrevented: true });
    expect(handleExternalLinkClick(already.event, { ...opts, openExternal, openInBrowser })).toBe(
      false,
    );
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
  });

  it("blocks file:// links cleanly without navigating", () => {
    const openExternal = vi.fn();
    const openInBrowser = vi.fn();
    const onBlocked = vi.fn();
    const click = makeClick({ href: "file:///tmp/notes.md" });
    expect(
      handleExternalLinkClick(click.event, { ...opts, openExternal, openInBrowser, onBlocked }),
    ).toBe(true);
    expect(click.wasPrevented()).toBe(true);
    expect(openExternal).not.toHaveBeenCalled();
    expect(openInBrowser).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it("uses window.open outside Tauri when falling back to external", () => {
    const windowOpen = vi.fn();
    const click = makeClick({ href: "https://example.com" });
    handleExternalLinkClick(click.event, {
      ...opts,
      isTauriRuntime: false,
      windowOpen,
    });
    expect(windowOpen).toHaveBeenCalledWith(
      "https://example.com/",
      "_blank",
      "noopener,noreferrer",
    );
  });
});

describe("openExternalUrl", () => {
  it("invokes Tauri open_external_url inside Tauri runtime", async () => {
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      location: { href: "tauri://localhost/index.html", origin: "tauri://localhost" },
      open: vi.fn(),
    });
    await openExternalUrl("https://example.com/docs");
    expect(mockInvoke).toHaveBeenCalledWith("open_external_url", {
      url: "https://example.com/docs",
    });

    mockInvoke.mockClear();
    await openExternalUrl("mailto:team@example.com");
    expect(mockInvoke).toHaveBeenCalledWith("open_external_url", {
      url: "mailto:team@example.com",
    });
  });

  it("falls back to window.open in web preview", async () => {
    const winOpen = vi.fn();
    vi.stubGlobal("window", {
      location: { href: "http://localhost:4173/", origin: "http://localhost:4173" },
      open: winOpen,
    });
    await openExternalUrl("https://example.com/preview");
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(winOpen).toHaveBeenCalledWith(
      "https://example.com/preview",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("rejects blocked and internal URLs before calling native or window.open", async () => {
    const winOpen = vi.fn();
    vi.stubGlobal("window", {
      location: { href: "http://localhost:4173/", origin: "http://localhost:4173" },
      open: winOpen,
    });
    await expect(openExternalUrl("file:///etc/passwd")).rejects.toThrow();
    await expect(openExternalUrl("#anchor")).rejects.toThrow();
    expect(winOpen).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});
