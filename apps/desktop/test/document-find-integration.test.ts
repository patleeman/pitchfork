import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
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
      const msg = JSON.parse(String(ev.data)) as CdpMessage;
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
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
  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore close errors
    }
  }
}

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CHROME_BIN = findChrome();
const DIST_DIR = path.resolve(import.meta.dirname, "../dist");
const CAN_RUN = Boolean(CHROME_BIN && fs.existsSync(path.join(DIST_DIR, "index.html")));

describe.skipIf(!CAN_RUN)("Focus-aware Cmd+F in-document find (real desktop app)", () => {
  let server: http.Server;
  let port = 0;
  let profileDir = "";
  let proc: ReturnType<typeof spawn>;
  let cdp: MiniCdp;

  beforeAll(async () => {
    const realRoot = fs.realpathSync(DIST_DIR);
    const indexPath = path.join(realRoot, "index.html");
    const resolveContained = (
      candidate: string,
    ): { ok: true; file: string } | { ok: false; status: number } => {
      const rel = path.relative(realRoot, candidate);
      if (rel.startsWith("..") || path.isAbsolute(rel)) return { ok: false, status: 403 };
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(candidate);
      } catch {
        return { ok: false, status: 404 };
      }
      const realRel = path.relative(realRoot, realTarget);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) return { ok: false, status: 403 };
      try {
        if (!fs.statSync(realTarget).isFile()) return { ok: false, status: 404 };
      } catch {
        return { ok: false, status: 404 };
      }
      return { ok: true, file: realTarget };
    };
    server = http.createServer((req, res) => {
      let reqPath: string;
      try {
        reqPath = decodeURIComponent((req.url || "/").split("?")[0] || "/");
      } catch {
        res.writeHead(400);
        res.end("bad request");
        return;
      }
      if (reqPath === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      const cleanRel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const candidate = path.resolve(realRoot, cleanRel);
      const direct = resolveContained(candidate);
      let target: string;
      if (direct.ok) {
        target = direct.file;
      } else if (direct.status === 403) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      } else {
        const fallback = resolveContained(indexPath);
        if (!fallback.ok) {
          res.writeHead(fallback.status);
          res.end("not found");
          return;
        }
        target = fallback.file;
      }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(target).pipe(res);
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });

    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-doc-find-it-"));
    const cdpPort = 9500 + Math.floor(Math.random() * 400);
    proc = spawn(
      CHROME_BIN as string,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-background-networking",
        "--disable-default-apps",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    const deadline = Date.now() + 10_000;
    let wsUrl = "";
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        if (res.ok) {
          const list = (await res.json()) as { type?: string; webSocketDebuggerUrl?: string }[];
          const page = list.find((t) => t.type === "page") ?? list[0];
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {
        // wait
      }
      await sleep(100);
    }
    if (!wsUrl) throw new Error("CDP endpoint unavailable");
    cdp = new MiniCdp(wsUrl);
    await cdp.ready();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/?demo=1&fixture=stress` });

    const readyDeadline = Date.now() + 15_000;
    while (Date.now() < readyDeadline) {
      const ok = await cdp.evalJs<boolean>(
        `Boolean(document.querySelector('[data-pf-shell]') && document.querySelectorAll('button').length > 4)`,
      );
      if (ok) break;
      await sleep(150);
    }
    await sleep(600);

    // Open Library -> Desktop Workbench Spec -> back to Main chat (split posture)
    await cdp.evalJs(
      `(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Library');
        btn?.click();
      })()`,
    );
    await sleep(500);
    await cdp.evalJs(
      `(() => {
        const card = [...document.querySelectorAll('button, [role="button"], a')].find(el =>
          (el.textContent || '').includes('Desktop Workbench Spec')
        );
        card?.click();
      })()`,
    );
    await sleep(600);
    await cdp.evalJs(
      `(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Main');
        btn?.click();
      })()`,
    );
    await sleep(350);
  }, 30_000);

  afterAll(() => {
    cdp?.close();
    proc?.kill("SIGKILL");
    server?.close();
    if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
  });

  it("routes Cmd+F to PageTab in split view, highlights non-mutatingly, steps/wraps, switches panes, works in full posture & Wiki, and cleans up on Escape", async () => {
    const beforeHtml = await cdp.evalJs<string>(
      `document.querySelector('[data-pf-bench] .ProseMirror')?.innerHTML || ''`,
    );
    expect(beforeHtml.length).toBeGreaterThan(100);

    // 1. Focus inside Page ProseMirror and press Cmd+F
    await cdp.evalJs(
      `(() => {
        const ed = document.querySelector('[data-pf-bench] .ProseMirror');
        ed.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        ed.focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(200);

    const openState = await cdp.evalJs<{
      hasDocFind: boolean;
      hasChatFind: boolean;
      focusedInDocFind: boolean;
    }>(
      `({
        hasDocFind: Boolean(document.querySelector('[data-document-find-bar]')),
        hasChatFind: Boolean(document.querySelector('[aria-label="Find in conversation"]')),
        focusedInDocFind: Boolean(document.activeElement?.closest('[data-document-find-bar]')),
      })`,
    );
    expect(openState).toEqual({ hasDocFind: true, hasChatFind: false, focusedInDocFind: true });

    // 2. Type "Workbench" -> matches > 1, CSS.highlights populated, zero DOM mutation, save button stays clean
    await cdp.evalJs(
      `(() => {
        const input = document.querySelector('[data-document-find-bar] input');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'Workbench');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`,
    );
    await sleep(250);

    const matchState = await cdp.evalJs<{
      countText: string;
      activeSize: number;
      allSize: number;
      afterHtml: string;
      saveDisabled: boolean;
      markCount: number;
    }>(
      `({
        countText: document.querySelector('[data-document-find-count]')?.textContent || '',
        activeSize: CSS.highlights?.get('pf-doc-find-active')?.size ?? -1,
        allSize: CSS.highlights?.get('pf-doc-find')?.size ?? -1,
        afterHtml: document.querySelector('[data-pf-bench] .ProseMirror')?.innerHTML || '',
        saveDisabled: Boolean(document.querySelector('[data-pf-bench] button[aria-label="Save page"]')?.disabled),
        markCount: document.querySelectorAll('[data-pf-bench] .ProseMirror mark').length,
      })`,
    );
    expect(matchState.countText).toMatch(/^1 \/ [2-9]\d*$/);
    expect(matchState.activeSize).toBe(1);
    expect(matchState.allSize).toBeGreaterThanOrEqual(1);
    expect(matchState.markCount).toBe(0);
    expect(matchState.saveDisabled).toBe(true);
    expect(matchState.afterHtml).toBe(beforeHtml);

    // 3. Step forward via Cmd+G, backward via Shift+Enter (wraps cleanly)
    const total = Number(matchState.countText.split("/")[1]?.trim() || "0");
    await cdp.evalJs(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', metaKey: true, bubbles: true, cancelable: true }))`,
    );
    await sleep(100);
    expect(
      await cdp.evalJs<string>(
        `document.querySelector('[data-document-find-count]')?.textContent || ''`,
      ),
    ).toBe(`2 / ${total}`);

    await cdp.evalJs(
      `(() => {
        const input = document.querySelector('[data-document-find-bar] input');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(100);
    expect(
      await cdp.evalJs<string>(
        `document.querySelector('[data-document-find-count]')?.textContent || ''`,
      ),
    ).toBe(`1 / ${total}`);

    await cdp.evalJs(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))`,
    );
    await sleep(100);
    expect(
      await cdp.evalJs<string>(
        `document.querySelector('[data-document-find-count]')?.textContent || ''`,
      ),
    ).toBe(`${total} / ${total}`);

    // 4. Re-pressing Cmd+F while open re-focuses and selects the input
    await cdp.evalJs(
      `(() => {
        document.querySelector('[data-pf-bench] .ProseMirror').focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(100);
    const refocused = await cdp.evalJs<{ focused: boolean; selectedLen: number }>(
      `(() => {
        const input = document.querySelector('[data-document-find-bar] input');
        return {
          focused: document.activeElement === input,
          selectedLen: (input.selectionEnd ?? 0) - (input.selectionStart ?? 0),
        };
      })()`,
    );
    expect(refocused).toEqual({ focused: true, selectedLen: "Workbench".length });

    // 5. Clicking Main Chat and pressing Cmd+F closes DocumentFindBar, clears highlights, and opens Chat find
    await cdp.evalJs(
      `(() => {
        const main = document.querySelector('[data-pf-main]');
        main.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(200);
    const switchedToChat = await cdp.evalJs<{
      hasDocFind: boolean;
      hasChatFind: boolean;
      highlightsLeft: number;
    }>(
      `({
        hasDocFind: Boolean(document.querySelector('[data-document-find-bar]')),
        hasChatFind: Boolean(document.querySelector('[aria-label="Find in conversation"]')),
        highlightsLeft: (CSS.highlights?.get('pf-doc-find')?.size ?? 0) + (CSS.highlights?.get('pf-doc-find-active')?.size ?? 0),
      })`,
    );
    expect(switchedToChat).toEqual({ hasDocFind: false, hasChatFind: true, highlightsLeft: 0 });

    // Close Chat find
    await cdp.evalJs(
      `(() => {
        const input = document.querySelector('[aria-label="Find in conversation"] input');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(150);

    // 6. Full Workbench posture: Cmd+F opens DocumentFindBar, Escape closes and clears highlights
    await cdp.evalJs(
      `(() => {
        const expandBtn = [...document.querySelectorAll('[data-pf-bench] button')].find(b =>
          /expand|full/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || '')
        );
        expandBtn?.click();
      })()`,
    );
    await sleep(300);
    await cdp.evalJs(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }))`,
    );
    await sleep(200);
    expect(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-document-find-bar]'))`),
    ).toBe(true);

    await cdp.evalJs(
      `(() => {
        const input = document.querySelector('[data-document-find-bar] input');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(150);
    expect(
      await cdp.evalJs<{ hasDocFind: boolean; highlightsLeft: number }>(
        `({
          hasDocFind: Boolean(document.querySelector('[data-document-find-bar]')),
          highlightsLeft: (CSS.highlights?.get('pf-doc-find')?.size ?? 0) + (CSS.highlights?.get('pf-doc-find-active')?.size ?? 0),
        })`,
      ),
    ).toEqual({ hasDocFind: false, highlightsLeft: 0 });

    // 7. Restore split posture, open find in Page, then close Workbench:
    //    hidden Page tab must deactivate, close find bar, and clear highlights.
    await cdp.evalJs(
      `(() => {
        const restoreBtn = [...document.querySelectorAll('[data-pf-bench] button')].find(b =>
          /restore|exit full|split/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || '')
        );
        restoreBtn?.click();
      })()`,
    );
    await sleep(250);
    await cdp.evalJs(
      `(() => {
        const ed = document.querySelector('[data-pf-bench] .ProseMirror');
        ed?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        ed?.focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(200);
    expect(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-document-find-bar]'))`),
    ).toBe(true);

    // Cmd+G while focus is in Main (outside the find pane) must NOT be intercepted.
    const countBeforeExternalG = await cdp.evalJs<string>(
      `document.querySelector('[data-document-find-count]')?.textContent || ''`,
    );
    await cdp.evalJs(
      `(() => {
        const composer = document.querySelector('[data-pf-main] textarea, [data-pf-main] [contenteditable="true"]');
        if (composer) composer.focus();
        else document.querySelector('[data-pf-main] button')?.focus();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', metaKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(100);
    expect(
      await cdp.evalJs<string>(
        `document.querySelector('[data-document-find-count]')?.textContent || ''`,
      ),
    ).toBe(countBeforeExternalG);

    // Close Workbench with Cmd+B: active Page tab becomes inactive, find bar closes, highlights clear.
    await cdp.evalJs(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }))`,
    );
    await sleep(250);
    expect(
      await cdp.evalJs<{ hasDocFind: boolean; highlightsLeft: number }>(
        `({
          hasDocFind: Boolean(document.querySelector('[data-document-find-bar]')),
          highlightsLeft: (CSS.highlights?.get('pf-doc-find')?.size ?? 0) + (CSS.highlights?.get('pf-doc-find-active')?.size ?? 0),
        })`,
      ),
    ).toEqual({ hasDocFind: false, highlightsLeft: 0 });

    // 8. Main Wiki surface: Cmd+F opens DocumentFindBar and highlights real article text.
    await cdp.evalJs(
      `(() => {
        const wikiBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Wiki');
        wikiBtn?.click();
      })()`,
    );
    await sleep(600);
    await cdp.evalJs(
      `(() => {
        const wiki = document.querySelector('[data-wiki-view]');
        wiki?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }));
      })()`,
    );
    await sleep(200);
    await cdp.evalJs(
      `(() => {
        const input = document.querySelector('[data-wiki-view] [data-document-find-bar] input');
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'wiki');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`,
    );
    await sleep(200);
    const wikiState = await cdp.evalJs<{
      hasWikiFind: boolean;
      countText: string;
      highlights: number;
    }>(
      `({
        hasWikiFind: Boolean(document.querySelector('[data-wiki-view] [data-document-find-bar]')),
        countText: document.querySelector('[data-wiki-view] [data-document-find-count]')?.textContent || '',
        highlights: (CSS.highlights?.get('pf-doc-find')?.size ?? 0) + (CSS.highlights?.get('pf-doc-find-active')?.size ?? 0),
      })`,
    );
    expect(wikiState.hasWikiFind).toBe(true);
    expect(wikiState.countText).toMatch(/^1 \/ [1-9]\d*$/);
    expect(wikiState.highlights).toBeGreaterThanOrEqual(1);
  }, 45_000);
});
