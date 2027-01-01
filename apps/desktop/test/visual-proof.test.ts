import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import reactPlugin from "@vitejs/plugin-react";
import { build as viteBuild } from "vite";
import { describe, expect, it } from "vitest";
import { serializeComposerSegments } from "../src/lib/composer-pills";
import { splitRichEmbedSegments } from "../src/lib/embed-segments";
import { cleanAssistantStreamingText } from "../src/lib/next-directive";
import { createVisualBlobPool } from "../src/lib/visual-blobs";
import {
  addVisualPin,
  buildVisualFeedbackPills,
  clampPct,
  computePinPopoverPlacement,
  describeVisualRegion,
  formatVisualPinLine,
  removeVisualPin,
  updateVisualPinNote,
} from "../src/lib/visual-pins";

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

describe("visual proof helpers", () => {
  it("clamps percentages and describes image regions accurately", () => {
    expect(clampPct(-12)).toBe(0);
    expect(clampPct(142)).toBe(100);
    expect(clampPct(33.34)).toBe(33.3);
    expect(describeVisualRegion(10, 10)).toBe("top-left");
    expect(describeVisualRegion(50, 50)).toBe("center");
    expect(describeVisualRegion(90, 90)).toBe("bottom-right");
  });

  it("adds, edits, removes, and renumbers pixel pins cleanly", () => {
    const first = addVisualPin([], {
      blobHash: HASH_A,
      xPct: 24.4,
      yPct: 18.2,
      note: "Align title baseline",
      viewLabel: "Dark",
    });
    const second = addVisualPin(first.pins, {
      blobHash: HASH_B,
      xPct: 78.6,
      yPct: 82.1,
      note: "",
      viewLabel: "Light",
    });
    expect(second.pins.map((p) => p.index)).toEqual([1, 2]);

    const edited = updateVisualPinNote(second.pins, second.created.id, "Boost contrast here");
    expect(edited[1]?.note).toBe("Boost contrast here");

    const afterDelete = removeVisualPin(edited, first.created.id);
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0]?.index).toBe(1);
    expect(afterDelete[0]?.note).toBe("Boost contrast here");
  });

  it("positions pin popovers away from viewport edges", () => {
    expect(computePinPopoverPlacement(20, 20)).toEqual({ alignX: "start", alignY: "below" });
    expect(computePinPopoverPlacement(85, 80)).toEqual({ alignX: "end", alignY: "above" });
  });

  it("formats visual pin feedback into ordered composer pills and Markdown", () => {
    const p1 = addVisualPin([], {
      blobHash: HASH_A,
      xPct: 24,
      yPct: 18,
      note: "Header padding feels tight",
      viewLabel: "Dark",
    });
    const p2 = addVisualPin(p1.pins, {
      blobHash: HASH_B,
      xPct: 78,
      yPct: 62,
      note: "Button contrast looks great",
      viewLabel: "Light",
    });

    expect(formatVisualPinLine(p2.pins[0]!, "Theme Sweep")).toBe(
      "Pin #1 · Dark: Header padding feels tight (24%, 18% top-left, Theme Sweep)",
    );

    const payloads = buildVisualFeedbackPills(p2.pins, {
      visualTitle: "Theme Sweep",
      entryId: "ent_01TESTENTRY0000000000000",
      seq: 42,
    });
    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.pill.entryId).toBe("ent_01TESTENTRY0000000000000");
    expect(payloads[0]?.pill.seq).toBe(42);

    const serialized = serializeComposerSegments([
      { type: "pill", pill: { ...payloads[0]!.pill, id: "p1" } },
      { type: "pill", pill: { ...payloads[1]!.pill, id: "p2" } },
      { type: "text", text: "Please adjust pin 1." },
    ]);
    expect(serialized).toContain("> [#42] Pin #1 · Dark: Header padding feels tight");
    expect(serialized).toContain("> [#42] Pin #2 · Light: Button contrast looks great");
    expect(serialized).toContain("Please adjust pin 1.");
  });

  it("splits ::visual directives and strips incomplete trailing ::visual during streaming", () => {
    const md = [
      "Updated card spacing.",
      `::visual{before="${HASH_A}" after="${HASH_B}" beforeLabel="Old" afterLabel="New" title="Spacing Pass"}`,
      "Ready for review.",
    ].join("\n");

    const segs = splitRichEmbedSegments(md);
    expect(segs.some((s) => s.kind === "visual" && s.directive.mode === "compare")).toBe(true);
    expect(cleanAssistantStreamingText('Preview incoming\n::visual{blob="sha256:abc')).toBe(
      "Preview incoming",
    );
  });

  it("ref-counts visual object URLs without evicting active cards or leaking late fetches", async () => {
    let nextId = 0;
    const revoked: string[] = [];
    const created: string[] = [];
    const pool = createVisualBlobPool({
      createObjectURL: () => {
        const url = `blob:test/${++nextId}`;
        created.push(url);
        return url;
      },
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    });

    // 1. Mount 80 concurrent cards (>64 LRU cap): NONE may be evicted while mounted.
    const handles = Array.from({ length: 80 }, (_, idx) =>
      pool.acquire(`sha256:${String(idx).padStart(64, "0")}`, async () => new Blob(["x"])),
    );
    await Promise.all(handles.map((h) => h.urlPromise));
    expect(pool.activeCount()).toBe(80);
    expect(revoked).toHaveLength(0);

    // 2. Unmounting each card revokes its URL exactly once (and release is idempotent).
    for (const h of handles) {
      h.release();
      h.release();
    }
    expect(pool.activeCount()).toBe(0);
    expect(revoked).toHaveLength(80);

    // 3. Shared hash stays alive while at least one consumer remains mounted.
    const sharedA = pool.acquire(HASH_A, async () => new Blob(["a"]));
    const sharedB = pool.acquire(HASH_A, async () => new Blob(["a"]));
    const [urlA, urlB] = await Promise.all([sharedA.urlPromise, sharedB.urlPromise]);
    expect(urlA).toBe(urlB);
    sharedA.release();
    expect(revoked).not.toContain(urlA);
    sharedB.release();
    expect(revoked).toContain(urlA);

    // 4. Late-resolving fetch after unmount revokes immediately without retaining.
    let resolveLate!: (b: Blob) => void;
    const latePromise = new Promise<Blob>((r) => {
      resolveLate = r;
    });
    const lateHandle = pool.acquire(HASH_B, () => latePromise);
    lateHandle.release();
    expect(pool.activeCount()).toBe(0);
    resolveLate(new Blob(["late"]));
    const lateResult = await lateHandle.urlPromise;
    expect(lateResult).toBe("");
    const lateUrl = created[created.length - 1]!;
    expect(revoked).toContain(lateUrl);
    expect(pool.activeCount()).toBe(0);
  });
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((c): c is string => Boolean(c));
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

const CHROME_BIN = findChromeBinary();

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP4DwQACfsD/Wj6HMwAAAAASUVORK5CYII=";

async function withMountedVisualCard(
  entryBody: (paths: { readonly cardPath: string; readonly appPath: string }) => string,
  evaluateExpression: string,
): Promise<{
  readonly errors: readonly string[];
  readonly result: Record<string, unknown> | undefined;
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-vis-mount-"));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-vis-mount-chrome-"));
  const outDir = path.join(tmpDir, "dist");
  const entryPath = path.join(tmpDir, "entry.tsx");
  const htmlPath = path.join(tmpDir, "index.html");
  const desktopRoot = path.resolve(import.meta.dirname, "..");
  const cardPath = path.join(desktopRoot, "src/components/VisualProofCard.tsx");
  const appPath = path.join(desktopRoot, "src/lib/app.ts");

  fs.writeFileSync(entryPath, entryBody({ cardPath, appPath }));
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><body><div id="root"></div><script type="module" src="./bundle.js"></script></body></html>`,
  );

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await viteBuild({
      root: desktopRoot,
      configFile: false,
      mode: "production",
      logLevel: "silent",
      plugins: [reactPlugin()],
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
      },
      resolve: {
        alias: {
          "@pitchfork/core": path.join(desktopRoot, "src/lib/core.ts"),
          react: path.join(desktopRoot, "node_modules/react"),
          "react-dom": path.join(desktopRoot, "node_modules/react-dom"),
        },
      },
      build: {
        outDir,
        emptyOutDir: true,
        lib: {
          entry: entryPath,
          formats: ["es"],
          fileName: () => "bundle.js",
        },
      },
    });
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  }
  fs.copyFileSync(htmlPath, path.join(outDir, "index.html"));

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || "/").split("?")[0] ?? "/";
    if (reqPath === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    const file = path.join(outDir, reqPath === "/" ? "index.html" : reqPath);
    if (!file.startsWith(outDir) || !fs.existsSync(file)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    const ext = path.extname(file);
    res.writeHead(200, {
      "Content-Type":
        ext === ".js" ? "application/javascript; charset=utf-8" : "text/html; charset=utf-8",
    });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const pageUrl = `http://127.0.0.1:${port}/`;

  // Start Chrome on about:blank so CDP attaches before navigation; never race initial load swap.
  const chrome = spawn(
    CHROME_BIN!,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  let ws: globalThis.WebSocket | null = null;
  try {
    const portFile = path.join(profileDir, "DevToolsActivePort");
    let cdpPort = 0;
    for (let i = 0; i < 80; i++) {
      if (fs.existsSync(portFile)) {
        const firstLine = fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
        const parsed = Number.parseInt(firstLine, 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          cdpPort = parsed;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(cdpPort).toBeGreaterThan(0);

    let wsUrl = "";
    for (let i = 0; i < 80; i++) {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).catch(() => null);
      if (res?.ok) {
        const targets = (await res.json()) as Array<{
          type: string;
          webSocketDebuggerUrl: string;
        }>;
        const page = targets.find((t) => t.type === "page");
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(wsUrl).toBeTruthy();

    ws = new globalThis.WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws!.addEventListener("open", () => resolve());
      ws!.addEventListener("error", (e) => reject(e));
    });
    let seq = 1;
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    const errors: string[] = [];
    let onLoadFired: (() => void) | null = null;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        method?: string;
        params?: { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      };
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        pending.get(msg.id)!(msg as Record<string, unknown>);
        pending.delete(msg.id);
        return;
      }
      if (msg.method === "Page.loadEventFired" && onLoadFired) {
        const fn = onLoadFired;
        onLoadFired = null;
        fn();
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        errors.push(d?.exception?.description ?? d?.text ?? "unknown exception");
      }
    });
    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const id = seq++;
        pending.set(id, resolve);
        ws!.send(JSON.stringify({ id, method, params }));
      });

    await send("Page.enable");
    await send("Runtime.enable");
    const loadedPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        onLoadFired = null;
        reject(new Error(`Timed out waiting for Page.loadEventFired on ${pageUrl}`));
      }, 10_000);
      onLoadFired = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    const navRes = await send("Page.navigate", { url: pageUrl });
    const navError = (navRes.error as { message?: string } | undefined)?.message;
    if (navError) {
      errors.push(`Page.navigate error: ${navError}`);
    }
    await loadedPromise;

    const evalRes = await send("Runtime.evaluate", {
      awaitPromise: true,
      returnByValue: true,
      expression: evaluateExpression,
    });
    const rpcErr = (evalRes.error as { message?: string } | undefined)?.message;
    if (rpcErr) {
      errors.push(`CDP evaluate error: ${rpcErr}`);
    }
    const payload = evalRes.result as
      | {
          result?: { value?: Record<string, unknown>; description?: string; subtype?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }
      | undefined;
    if (payload?.exceptionDetails) {
      errors.push(
        payload.exceptionDetails.exception?.description ??
          payload.exceptionDetails.text ??
          "evaluate exception",
      );
    }
    const result = payload?.result?.value;
    return { errors, result };
  } finally {
    ws?.close();
    const exitPromise = new Promise<void>((resolve) => {
      if (chrome.exitCode !== null || chrome.killed) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 2000);
      chrome.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    chrome.kill("SIGKILL");
    await exitPromise;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

describe.skipIf(!CHROME_BIN)("VisualProofCard mounted lightbox focus", () => {
  it("keeps focus on the pin note textarea after Drop pin and flushing rAF", async () => {
    const { errors, result } = await withMountedVisualCard(
      ({ cardPath, appPath }) => `
import React from "react";
import { createRoot } from "react-dom/client";
import { VisualProofCard } from ${JSON.stringify(cardPath)};
import { setClient } from ${JSON.stringify(appPath)};

const pngBytes = Uint8Array.from(atob(${JSON.stringify(TINY_PNG_BASE64)}), (c) => c.charCodeAt(0));
setClient({
  fetchBlobData: async () => ({ blob: new Blob([pngBytes], { type: "image/png" }), contentType: "image/png" }),
} as never);

createRoot(document.getElementById("root")!).render(
  <VisualProofCard directive={{ mode: "single", blob: ${JSON.stringify(HASH_A)}, title: "Focus Check" }} />
);
`,
      `(async () => {
        const waitFor = async (fn) => {
          for (let i = 0; i < 60; i++) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const flushRaf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const opener = await waitFor(() => document.querySelector('.pf-embed-btn'));
        if (!opener) return { error: 'no opener' };
        await waitFor(() => {
          const img = document.querySelector('.pf-visual-card img');
          return img && img.complete && img.naturalWidth > 0 ? img : null;
        });
        opener.focus();
        opener.click();
        const closeBtn = await waitFor(() => document.querySelector('[aria-label="Close inspection dialog"]'));
        await flushRaf();
        const focusedAfterOpen = document.activeElement === closeBtn;

        const dropBtn = await waitFor(() => {
          const btn = document.querySelector('[data-visual-drop-pin]');
          return btn && !btn.disabled ? btn : null;
        });
        dropBtn.click();
        const textarea = await waitFor(() => document.querySelector('.pf-visual-pin-input'));
        await flushRaf();
        const focusedAfterDrop = document.activeElement === textarea;

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await flushRaf();
        const popoverClosedLightboxOpen =
          !document.querySelector('.pf-visual-pin-input') &&
          Boolean(document.querySelector('[data-visual-lightbox]'));

        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await flushRaf();
        const lightboxClosedFocusRestored =
          !document.querySelector('[data-visual-lightbox]') &&
          document.activeElement === opener;

        return {
          focusedAfterOpen,
          focusedAfterDrop,
          popoverClosedLightboxOpen,
          lightboxClosedFocusRestored,
        };
      })()`,
    );

    expect(errors).toEqual([]);
    expect(result).toEqual({
      focusedAfterOpen: true,
      focusedAfterDrop: true,
      popoverClosedLightboxOpen: true,
      lightboxClosedFocusRestored: true,
    });
  }, 30_000);

  it("renders compare directives as side-by-side 2-up tiles, omits redundant header badge, and guards IME arrows", async () => {
    const { errors, result } = await withMountedVisualCard(
      ({ cardPath, appPath }) => `
import React from "react";
import { createRoot } from "react-dom/client";
import { VisualProofCard } from ${JSON.stringify(cardPath)};
import { setClient } from ${JSON.stringify(appPath)};

const pngBytes = Uint8Array.from(atob(${JSON.stringify(TINY_PNG_BASE64)}), (c) => c.charCodeAt(0));
setClient({
  fetchBlobData: async () => ({ blob: new Blob([pngBytes], { type: "image/png" }), contentType: "image/png" }),
} as never);

createRoot(document.getElementById("root")!).render(
  <VisualProofCard directive={{
    mode: "compare",
    before: ${JSON.stringify(HASH_A)},
    after: ${JSON.stringify(HASH_B)},
    beforeLabel: "Old",
    afterLabel: "New",
    title: "Side-by-side Check",
  }} />
);
`,
      `(async () => {
        const waitFor = async (fn) => {
          for (let i = 0; i < 60; i++) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const flushRaf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await waitFor(() => {
          const imgs = [...document.querySelectorAll('.pf-visual-pair-grid img')];
          return imgs.length === 2 && imgs.every((i) => i.complete && i.naturalWidth > 0);
        });
        const cardHeaderBadge = document.querySelector('.pf-visual-card .pf-embed-badge');
        const tiles = [...document.querySelectorAll('.pf-visual-pair-grid .pf-visual-tile')];
        const inlineLabels = tiles.map((t) => t.querySelector('.pf-visual-tile-label')?.textContent?.trim());
        const inlineHasSlider = Boolean(document.querySelector('[role="slider"], .pf-visual-handle, [style*="clip-path"]'));

        tiles[1].click();
        const lb = await waitFor(() => document.querySelector('[data-visual-lightbox]'));
        await flushRaf();
        const lbHasSlider = Boolean(lb.querySelector('[role="slider"], .pf-visual-handle, [style*="clip-path"]'));
        const tabs = [...lb.querySelectorAll('[role="tab"]')];
        const initialSelected = tabs.find((t) => t.getAttribute('aria-selected') === 'true')?.textContent?.trim();

        // Drop a pin on "New"
        const dropOnNew = await waitFor(() => {
          const btn = lb.querySelector('[data-visual-drop-pin]');
          return btn && !btn.disabled ? btn : null;
        });
        dropOnNew.click();
        await flushRaf();
        const pinsOnNew = lb.querySelectorAll('.pf-visual-pin').length;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await flushRaf();

        // IME composition ArrowLeft (isComposing or keyCode 229) must NOT switch tabs
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', isComposing: true, bubbles: true }));
        const ime229 = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true });
        Object.defineProperty(ime229, 'keyCode', { value: 229 });
        window.dispatchEvent(ime229);
        await flushRaf();
        const afterImeSelected = [...lb.querySelectorAll('[role="tab"]')].find((t) => t.getAttribute('aria-selected') === 'true')?.textContent?.trim();

        // Plain ArrowLeft switches cleanly to "Old"
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        await flushRaf();
        const afterArrowSelected = [...lb.querySelectorAll('[role="tab"]')].find((t) => t.getAttribute('aria-selected') === 'true')?.textContent?.trim();
        const pinsOnOld = lb.querySelectorAll('.pf-visual-pin').length;

        return {
          hasHeaderBadge: Boolean(cardHeaderBadge),
          tileCount: tiles.length,
          inlineLabels,
          inlineHasSlider,
          lbHasSlider,
          tabLabels: tabs.map((t) => t.textContent?.trim()),
          initialSelected,
          pinsOnNew,
          afterImeSelected,
          afterArrowSelected,
          pinsOnOld,
        };
      })()`,
    );

    expect(errors).toEqual([]);
    expect(result).toEqual({
      hasHeaderBadge: false,
      tileCount: 2,
      inlineLabels: ["Old", "New"],
      inlineHasSlider: false,
      lbHasSlider: false,
      tabLabels: ["Old", "New"],
      initialSelected: "New",
      pinsOnNew: 1,
      afterImeSelected: "New",
      afterArrowSelected: "Old",
      pinsOnOld: 0,
    });
  }, 30_000);

  it("shows unavailable state and blocks Drop pin when lightbox image fails to load", async () => {
    const { errors, result } = await withMountedVisualCard(
      ({ cardPath, appPath }) => `
import React from "react";
import { createRoot } from "react-dom/client";
import { VisualProofCard } from ${JSON.stringify(cardPath)};
import { setClient } from ${JSON.stringify(appPath)};

setClient({
  fetchBlobData: async () => { throw new Error("blob missing"); },
} as never);

createRoot(document.getElementById("root")!).render(
  <VisualProofCard directive={{ mode: "single", blob: ${JSON.stringify(HASH_A)}, title: "Broken Proof" }} />
);
`,
      `(async () => {
        const waitFor = async (fn) => {
          for (let i = 0; i < 60; i++) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const flushRaf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const opener = await waitFor(() => document.querySelector('.pf-embed-btn'));
        await waitFor(() => document.body.textContent?.includes('Visual blob unavailable.'));
        opener.click();
        const errBox = await waitFor(() => document.querySelector('[data-visual-lightbox-error]'));
        await flushRaf();
        const dropBtn = document.querySelector('[data-visual-drop-pin]');
        const dropDisabled = Boolean(dropBtn && dropBtn.disabled);
        dropBtn?.click();
        await flushRaf();
        const pinCount = document.querySelectorAll('.pf-visual-pin').length;
        return {
          hasErrorAlert: Boolean(errBox),
          errorText: errBox?.textContent?.trim(),
          dropDisabled,
          pinCount,
        };
      })()`,
    );

    expect(errors).toEqual([]);
    expect(result).toEqual({
      hasErrorAlert: true,
      errorText: "Visual unavailable.",
      dropDisabled: true,
      pinCount: 0,
    });
  }, 30_000);

  it("blocks Drop pin on corrupt HTTP 200 PNG decode failure and restores ready state on healthy tab", async () => {
    const { errors, result } = await withMountedVisualCard(
      ({ cardPath, appPath }) => `
import React from "react";
import { createRoot } from "react-dom/client";
import { VisualProofCard } from ${JSON.stringify(cardPath)};
import { setClient } from ${JSON.stringify(appPath)};

const validPngBytes = Uint8Array.from(atob(${JSON.stringify(TINY_PNG_BASE64)}), (c) => c.charCodeAt(0));
// Valid PNG signature + truncated/corrupt bytes (mimics HTTP 200 image/png that fails to decode).
const corruptPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xff]);
setClient({
  fetchBlobData: async (hash: string) => ({
    blob: new Blob([hash === ${JSON.stringify(HASH_A)} ? validPngBytes : corruptPngBytes], { type: "image/png" }),
    contentType: "image/png",
  }),
} as never);

createRoot(document.getElementById("root")!).render(
  <VisualProofCard directive={{
    mode: "compare",
    before: ${JSON.stringify(HASH_A)},
    after: ${JSON.stringify(HASH_B)},
    beforeLabel: "Before",
    afterLabel: "After",
    title: "Decode Guard Check",
  }} />
);
`,
      `(async () => {
        const waitFor = async (fn) => {
          for (let i = 0; i < 60; i++) {
            const v = fn();
            if (v) return v;
            await new Promise((r) => setTimeout(r, 50));
          }
          return null;
        };
        const flushRaf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const tiles = await waitFor(() => {
          const list = [...document.querySelectorAll('.pf-visual-pair-grid .pf-visual-tile')];
          return list.length === 2 ? list : null;
        });
        // Open directly on corrupt "After" tab.
        tiles[1].click();
        const errBox = await waitFor(() => document.querySelector('[data-visual-lightbox-error]'));
        await flushRaf();
        const errorTextOnAfter = errBox?.textContent?.trim();
        const dropOnCorrupt = document.querySelector('[data-visual-drop-pin]');
        const corruptDropDisabled = Boolean(dropOnCorrupt && dropOnCorrupt.disabled);
        dropOnCorrupt?.click();
        await flushRaf();
        const pinsOnCorrupt = document.querySelectorAll('.pf-visual-pin').length;
        const hintOnCorrupt = document.querySelector('.pf-visual-hint')?.textContent?.trim();

        // Switch back to healthy "Before" tab -> ready state restores and Drop pin works.
        const beforeTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.trim() === 'Before');
        beforeTab.click();
        const healthyDropEnabled = await waitFor(() => {
          const btn = document.querySelector('[data-visual-drop-pin]');
          return btn && !btn.disabled ? btn : null;
        });
        const hasErrorOnBefore = Boolean(document.querySelector('[data-visual-lightbox-error]'));
        healthyDropEnabled.click();
        await flushRaf();
        const pinsOnBefore = document.querySelectorAll('.pf-visual-pin').length;

        return {
          hasErrorOnAfter: Boolean(errBox),
          errorTextOnAfter,
          corruptDropDisabled,
          pinsOnCorrupt,
          hintOnCorrupt,
          hasErrorOnBefore,
          pinsOnBefore,
        };
      })()`,
    );

    expect(errors).toEqual([]);
    expect(result).toEqual({
      hasErrorOnAfter: true,
      errorTextOnAfter: "Visual unavailable.",
      corruptDropDisabled: true,
      pinsOnCorrupt: 0,
      hintOnCorrupt: "Visual unavailable — pin placement disabled.",
      hasErrorOnBefore: false,
      pinsOnBefore: 1,
    });
  }, 30_000);
});
