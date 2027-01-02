import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build as viteBuild } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AttentionDock } from "../src/components/composer/AttentionDock";
import type { AttentionItem } from "../src/lib/types";
import {
  isNarrowViewportWidth,
  resolvePaneWidths,
  resolveRailVisibility,
} from "../src/lib/viewport";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    path.join(os.homedir(), ".cache/ms-playwright/chromium-1255/chrome-linux64/chrome"),
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class MiniCdp {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl);
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
        else entry.resolve(msg.result ?? {});
      }
    });
  }
  async ready(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("WebSocket error")), { once: true });
    });
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJs<T>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const ex = res.exceptionDetails as { text?: string } | undefined;
    if (ex) throw new Error(`Browser eval failed: ${ex.text ?? JSON.stringify(ex)}`);
    return (res.result as { value?: T } | undefined)?.value as T;
  }
  async pressKey(key: string, code: string, shift = false): Promise<void> {
    const vk = key === "Escape" ? 27 : key === "Tab" ? 9 : 0;
    const modifiers = shift ? 8 : 0;
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
    });
  }
  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("mobile narrow viewport layout helpers", () => {
  it("classifies phone viewports as narrow and desktop viewports as wide", () => {
    expect(isNarrowViewportWidth(390)).toBe(true);
    expect(isNarrowViewportWidth(466)).toBe(true);
    expect(isNarrowViewportWidth(768)).toBe(true);
    expect(isNarrowViewportWidth(769)).toBe(false);
    expect(isNarrowViewportWidth(1024)).toBe(false);
    expect(isNarrowViewportWidth(1440)).toBe(false);
  });

  it("collapses the left rail on narrow viewports until explicitly opened", () => {
    expect(resolveRailVisibility(false, false, false)).toEqual({
      mode: "inline",
      showBackdrop: false,
    });
    expect(resolveRailVisibility(true, false, false)).toEqual({
      mode: "hidden",
      showBackdrop: false,
    });
    expect(resolveRailVisibility(true, true, false)).toEqual({
      mode: "overlay",
      showBackdrop: true,
    });
    expect(resolveRailVisibility(true, true, true)).toEqual({
      mode: "hidden",
      showBackdrop: false,
    });
    expect(resolveRailVisibility(false, true, true)).toEqual({
      mode: "hidden",
      showBackdrop: false,
    });
  });

  it("gives docked workbench full width on narrow screens without changing desktop splits", () => {
    expect(resolvePaneWidths(true, false, false, 50)).toEqual({
      mainWidth: "100%",
      benchWidth: "0%",
      hideMainForBench: false,
      showResizer: false,
    });
    expect(resolvePaneWidths(true, true, false, 50)).toEqual({
      mainWidth: "0%",
      benchWidth: "100%",
      hideMainForBench: true,
      showResizer: false,
    });
    expect(resolvePaneWidths(false, true, false, 50)).toEqual({
      mainWidth: "50%",
      benchWidth: "50%",
      hideMainForBench: false,
      showResizer: true,
    });
    expect(resolvePaneWidths(false, true, true, 50)).toEqual({
      mainWidth: "0%",
      benchWidth: "100%",
      hideMainForBench: true,
      showResizer: false,
    });
  });

  it("groups Attention Dock pager arrows inside one non-wrapping span", () => {
    const base: Omit<AttentionItem, "id" | "kind" | "title"> = {
      source: "ask_human",
      threadKey: "main",
      threadId: null,
      segmentId: null,
      topicId: null,
      anchorEntryId: null,
      anchorEntrySeq: null,
      body: "",
      options: null,
      action: null,
      secretMeta: null,
      blocking: false,
      urgent: false,
      dedupeKey: null,
      cooldownUntil: null,
      occurrenceCount: 1,
      status: "open",
      resolution: null,
      legacyRef: null,
      createdAt: "2027-01-01T14:00:00Z",
      updatedAt: "2027-01-01T14:00:00Z",
      resolvedAt: null,
    };
    const items: AttentionItem[] = [
      { ...base, id: "att_1", kind: "approval", title: "Run gate?", urgent: true },
      { ...base, id: "att_2", kind: "notice", title: "Second item" },
    ];
    const html = renderToStaticMarkup(
      createElement(AttentionDock, {
        items,
        onAnswer: () => true,
        onApprove: () => true,
        onAck: () => true,
        onCancel: () => true,
        onAction: () => true,
        onSecret: () => true,
        onDiscuss: () => {},
      }),
    );
    expect(html).toMatch(
      /<span class="inline-flex shrink-0 items-center">.*?Previous item.*?Next item.*?<\/span>/s,
    );
  });
});

const chromeBin = findChrome();

describe.skipIf(!chromeBin)("mobile overlay drawer mounted DOM behavior", () => {
  let tmpDir = "";
  let outDir = "";
  let server: http.Server | null = null;
  let port = 0;
  let chromeProc: ReturnType<typeof spawn> | null = null;
  let pageCdp: MiniCdp | null = null;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-mobile-drawer-"));
    outDir = path.join(tmpDir, "dist");
    await viteBuild({
      root: desktopRoot,
      base: "./",
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });

    server = http.createServer((req, res) => {
      const reqUrl = (req.url || "/").split("?")[0] || "/";
      const rel = reqUrl === "/" ? "/index.html" : reqUrl;
      const target = path.join(outDir, rel);
      if (
        !target.startsWith(outDir) ||
        !fs.existsSync(target) ||
        fs.statSync(target).isDirectory()
      ) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(target);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(target).pipe(res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    port = typeof addr === "object" && addr ? addr.port : 0;

    const userDataDir = path.join(tmpDir, "chrome");
    fs.mkdirSync(userDataDir, { recursive: true });
    chromeProc = spawn(
      chromeBin!,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    const browserWs = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("Chrome startup timeout")), 15000);
      chromeProc!.stderr?.on("data", (chunk) => {
        buf += String(chunk);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      chromeProc!.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited (${code}): ${buf}`));
      });
    });

    const dbgPort = new URL(browserWs).port;
    const browserCdp = new MiniCdp(browserWs);
    await browserCdp.ready();
    const { targetId } = (await browserCdp.send("Target.createTarget", {
      url: "about:blank",
    })) as { targetId: string };
    const list = (await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json()) as Array<{
      id: string;
      webSocketDebuggerUrl: string;
    }>;
    const pageTarget = list.find((t) => t.id === targetId);
    browserCdp.close();
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("No CDP page target found");

    pageCdp = new MiniCdp(pageTarget.webSocketDebuggerUrl);
    await pageCdp.ready();
    await pageCdp.send("Page.enable");
    await pageCdp.send("Runtime.enable");
  }, 45000);

  afterAll(async () => {
    pageCdp?.close();
    if (chromeProc) chromeProc.kill("SIGKILL");
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("handles drawer focus, inert panes, nested checkbox Escape, and >=44px narrow targets", async () => {
    const cdp = pageCdp!;
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 360,
      height: 800,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await cdp.send("Page.navigate", {
      url: `http://127.0.0.1:${port}/index.html?embed=1&theme=spruce`,
    });
    for (let i = 0; i < 40; i++) {
      const ready = await cdp.evalJs<boolean>(
        `Boolean(document.querySelector("[data-mobile-rail-toggle]"))`,
      );
      if (ready) break;
      await sleep(150);
    }

    // 1. Open drawer -> focuses inside drawer and marks background panes inert.
    await cdp.evalJs(`document.querySelector("[data-mobile-rail-toggle]").click();`);
    await sleep(220);
    const opened = await cdp.evalJs<{
      role: string | null;
      ariaModal: string | null;
      focusInsideDrawer: boolean;
      activeLabel: string | null;
      panesInert: boolean;
      panesAriaHidden: string | null;
      settingsW: number;
      settingsH: number;
      themeW: number;
      themeH: number;
    }>(`(() => {
      const drawer = document.querySelector('[data-rail-overlay="1"]');
      const panes = document.querySelector('[data-pf-panes]');
      const settings = [...drawer.querySelectorAll('[data-rail-footer] button')].find(b => b.textContent?.includes("Settings"));
      const themeBtn = [...drawer.querySelectorAll('[data-rail-footer] button')].find(b => (b.getAttribute("aria-label") || b.getAttribute("title") || "").toLowerCase().includes("theme"));
      const sr = settings?.getBoundingClientRect();
      const tr = themeBtn?.getBoundingClientRect();
      return {
        role: drawer?.getAttribute("role") ?? null,
        ariaModal: drawer?.getAttribute("aria-modal") ?? null,
        focusInsideDrawer: Boolean(drawer && drawer.contains(document.activeElement)),
        activeLabel: document.activeElement?.getAttribute("aria-label") ?? null,
        panesInert: Boolean(panes?.hasAttribute("inert")),
        panesAriaHidden: panes?.getAttribute("aria-hidden") ?? null,
        settingsW: Math.round(sr?.width ?? 0),
        settingsH: Math.round(sr?.height ?? 0),
        themeW: Math.round(tr?.width ?? 0),
        themeH: Math.round(tr?.height ?? 0),
      };
    })()`);
    expect(opened.role).toBe("dialog");
    expect(opened.ariaModal).toBe("true");
    expect(opened.focusInsideDrawer).toBe(true);
    expect(opened.activeLabel).toBe("Close navigation");
    expect(opened.panesInert).toBe(true);
    expect(opened.panesAriaHidden).toBe("true");
    expect(opened.settingsW).toBeGreaterThanOrEqual(44);
    expect(opened.settingsH).toBeGreaterThanOrEqual(44);
    expect(opened.themeW).toBeGreaterThanOrEqual(44);
    expect(opened.themeH).toBeGreaterThanOrEqual(44);

    // 2. Open New Project, focus Delegated checkbox, press Escape -> closes ONLY form, restores focus to New Project, drawer stays open.
    await cdp.evalJs(`(() => {
      document.querySelector('[data-new-project-btn]').click();
    })()`);
    await sleep(160);
    const checkboxFocused = await cdp.evalJs<boolean>(`(() => {
      const cb = document.querySelector('[data-rail-overlay="1"] form input[type="checkbox"]');
      if (!cb) return false;
      cb.focus();
      return document.activeElement === cb;
    })()`);
    expect(checkboxFocused).toBe(true);
    await cdp.pressKey("Escape", "Escape");
    await sleep(180);
    const afterCheckboxEsc = await cdp.evalJs<{
      formOpen: boolean;
      drawerOpen: boolean;
      activeLabel: string | null;
    }>(`({
      formOpen: Boolean(document.querySelector('input[aria-label="New project name"]')),
      drawerOpen: Boolean(document.querySelector('[data-rail-overlay="1"]')),
      activeLabel: document.activeElement?.getAttribute("aria-label") ?? null,
    })`);
    expect(afterCheckboxEsc).toEqual({
      formOpen: false,
      drawerOpen: true,
      activeLabel: "New Project",
    });

    // 3. Pressing Escape outside the form closes the drawer and restores focus to Toggle navigation.
    await cdp.pressKey("Escape", "Escape");
    await sleep(200);
    const afterDrawerEsc = await cdp.evalJs<{
      drawerOpen: boolean;
      panesInert: boolean;
      activeLabel: string | null;
    }>(`({
      drawerOpen: Boolean(document.querySelector('[data-rail-overlay="1"]')),
      panesInert: Boolean(document.querySelector('[data-pf-panes]')?.hasAttribute("inert")),
      activeLabel: document.activeElement?.getAttribute("aria-label") ?? null,
    })`);
    expect(afterDrawerEsc).toEqual({
      drawerOpen: false,
      panesInert: false,
      activeLabel: "Toggle navigation",
    });

    // 4. Open Workbench at 360px -> Swap/Expand hidden, active tab close button >= 44x44px.
    await cdp.evalJs(`document.querySelector('button[aria-label="Open Workbench"]').click();`);
    await sleep(240);
    const benchState = await cdp.evalJs<{
      swapBtn: boolean;
      expandBtn: boolean;
      mainInert: boolean;
      closeLabel: string | null;
      closeW: number;
      closeH: number;
    }>(`(() => {
      const closeBtn = document.querySelector('section[data-pf-bench] [role="tab"][aria-selected="true"] [data-tab-pill-close]');
      const cr = closeBtn?.getBoundingClientRect();
      return {
        swapBtn: Boolean(document.querySelector('button[aria-label^="Swap Workbench"]')),
        expandBtn: Boolean(document.querySelector('button[aria-label="Expand Workbench"], button[aria-label="Restore Split View"]')),
        mainInert: Boolean(document.querySelector('[data-pf-main]')?.hasAttribute("inert")),
        closeLabel: closeBtn?.getAttribute("aria-label") ?? null,
        closeW: Math.round(cr?.width ?? 0),
        closeH: Math.round(cr?.height ?? 0),
      };
    })()`);
    expect(benchState.swapBtn).toBe(false);
    expect(benchState.expandBtn).toBe(false);
    expect(benchState.mainInert).toBe(true);
    expect(benchState.closeW).toBeGreaterThanOrEqual(44);
    expect(benchState.closeH).toBeGreaterThanOrEqual(44);

    // 5. Desktop 1440x900 keeps 40px header and inline non-modal rail.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(220);
    const desktopState = await cdp.evalJs<{
      headerH: number;
      overlayOpen: boolean;
      inlineRail: boolean;
    }>(`(() => {
      const h = document.querySelector('section[data-pf-main] > header');
      return {
        headerH: Math.round(h?.getBoundingClientRect().height ?? 0),
        overlayOpen: Boolean(document.querySelector('[data-rail-overlay="1"]')),
        inlineRail: Boolean(document.querySelector('aside[data-pf-rail]')),
      };
    })()`);
    expect(desktopState).toEqual({ headerH: 40, overlayOpen: false, inlineRail: true });
  }, 45000);
});
