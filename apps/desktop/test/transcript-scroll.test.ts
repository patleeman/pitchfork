import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { build as viteBuild } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearJump, jumpTo, ui } from "../src/lib/app";
import {
  clampScrollTop,
  computeCoverageAdjustment,
  computeTopAnchorDelta,
  computeVirtualWindow,
  decideStickyBottom,
  shouldHandleJump,
} from "../src/lib/transcript-scroll";

function makeOffsets(heights: readonly number[]): { offsets: Float64Array; totalHeight: number } {
  const offsets = new Float64Array(heights.length + 1);
  let acc = 0;
  for (let i = 0; i < heights.length; i++) {
    offsets[i] = acc;
    acc += heights[i] ?? 0;
  }
  offsets[heights.length] = acc;
  return { offsets, totalHeight: acc };
}

function findChromeBinary(): string | null {
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    path.join(os.homedir(), ".cache/ms-playwright/chromium-1255/chrome-linux/chrome"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        error?: { message?: string };
        result?: unknown;
      };
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("CDP WebSocket error")), { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<T> {
    const id = this.nextId++;
    const payload = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}

async function evalJs<T = unknown>(
  cdp: CdpClient,
  sessionId: string,
  expression: string,
): Promise<T> {
  const res = await cdp.send<{
    result?: { value?: T };
    exceptionDetails?: unknown;
  }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(`Page JS error: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res.result?.value as T;
}

describe("transcript-scroll virtual window invariants", () => {
  it("always mounts the tail with bottomPad === 0 when pinned at bottom", () => {
    const heights = Array.from({ length: 200 }, (_, i) => (i % 7 === 0 ? 420 : 68));
    const { offsets, totalHeight } = makeOffsets(heights);

    for (const staleScrollTop of [0, 500, totalHeight + 5000]) {
      const win = computeVirtualWindow({
        count: heights.length,
        offsets,
        totalHeight,
        scrollTop: staleScrollTop,
        viewportHeight: 800,
        atBottom: true,
      });
      expect(win.endIdx).toBe(heights.length - 1);
      expect(win.bottomPad).toBe(0);
      expect(win.startIdx).toBeLessThanOrEqual(win.endIdx);
    }
  });

  it("clamps mid-history scrollTop against totalHeight so rows can never vanish", () => {
    const { offsets, totalHeight } = makeOffsets(Array.from({ length: 100 }, () => 80));
    const win = computeVirtualWindow({
      count: 100,
      offsets,
      totalHeight,
      scrollTop: totalHeight + 2500,
      viewportHeight: 720,
      atBottom: false,
    });
    expect(win.startIdx).toBeLessThanOrEqual(win.endIdx);
    expect(win.endIdx).toBe(99);
    expect(win.bottomPad).toBe(0);
  });

  it("guarantees a requiredIndex (one-shot jump target) is always mounted", () => {
    const { offsets, totalHeight } = makeOffsets(Array.from({ length: 300 }, () => 60));
    const win = computeVirtualWindow({
      count: 300,
      offsets,
      totalHeight,
      scrollTop: 0,
      viewportHeight: 600,
      atBottom: false,
      requiredIndex: 210,
    });
    expect(win.startIdx).toBeLessThanOrEqual(210);
    expect(win.endIdx).toBeGreaterThanOrEqual(210);
  });

  it("handles empty lists and non-finite viewport inputs safely", () => {
    const empty = computeVirtualWindow({
      count: 0,
      offsets: new Float64Array([0]),
      totalHeight: 0,
      scrollTop: Number.NaN,
      viewportHeight: Number.NaN,
      atBottom: false,
    });
    expect(empty).toEqual({ startIdx: 0, endIdx: -1, rawStartIdx: 0, topPad: 0, bottomPad: 0 });
  });
});

describe("transcript-scroll sticky-bottom state machine", () => {
  const base = { scrollTop: 4200, scrollHeight: 5000, clientHeight: 800, clientWidth: 1000 };

  it("never clobbers sticky state while hidden (display: none -> 0x0)", () => {
    const hidden = { scrollTop: 0, scrollHeight: 0, clientHeight: 0, clientWidth: 0 };
    expect(
      decideStickyBottom({
        prev: base,
        next: hidden,
        wasAtBottom: false,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: false });
    expect(
      decideStickyBottom({
        prev: base,
        next: hidden,
        wasAtBottom: true,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: true, shouldSnapBottom: false, cancelProgrammatic: false });
  });

  it("stays pinned at bottom when NextDecisionTray shrinks viewport by >72px", () => {
    const afterTray = { scrollTop: 4200, scrollHeight: 5000, clientHeight: 710, clientWidth: 1000 };
    expect(
      decideStickyBottom({
        prev: base,
        next: afterTray,
        wasAtBottom: true,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: true, shouldSnapBottom: true, cancelProgrammatic: false });
  });

  it("stays pinned at bottom when a live append grows scrollHeight by >72px", () => {
    const afterAppend = {
      scrollTop: 4200,
      scrollHeight: 5450,
      clientHeight: 800,
      clientWidth: 1000,
    };
    expect(
      decideStickyBottom({
        prev: base,
        next: afterAppend,
        wasAtBottom: true,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: true, shouldSnapBottom: true, cancelProgrammatic: false });
  });

  it("lets intentional upward scroll win immediately over active programmatic streaming", () => {
    // User scrolls up 200px during renewed 90ms programmatic streaming window.
    const scrolledUp200 = {
      scrollTop: 4000,
      scrollHeight: 5000,
      clientHeight: 800,
      clientWidth: 1000,
    };
    expect(
      decideStickyBottom({
        prev: base,
        next: scrolledUp200,
        wasAtBottom: true,
        programmatic: true,
        programmaticTargetTop: 4200,
        scrollingToBottom: false,
        userScrolledUp: true,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true });

    // Even without wheel intent flag (e.g. scrollbar drag), moving past programmatic target detaches.
    expect(
      decideStickyBottom({
        prev: base,
        next: scrolledUp200,
        wasAtBottom: true,
        programmatic: true,
        programmaticTargetTop: 4200,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true });

    // Explicit upward wheel near bottom (e.g. 20px up) also cancels programmatic pin.
    expect(
      decideStickyBottom({
        prev: base,
        next: { ...base, scrollTop: 4180 },
        wasAtBottom: true,
        programmatic: true,
        programmaticTargetTop: 4200,
        scrollingToBottom: false,
        userScrolledUp: true,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true });
  });

  it("detaches cleanly when the user intentionally scrolls up", () => {
    const scrolledUp = {
      scrollTop: 3800,
      scrollHeight: 5000,
      clientHeight: 800,
      clientWidth: 1000,
    };
    expect(
      decideStickyBottom({
        prev: base,
        next: scrolledUp,
        wasAtBottom: true,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true });
  });

  it("stays detached while reading history and new messages append", () => {
    const reading = { scrollTop: 1800, scrollHeight: 5000, clientHeight: 800, clientWidth: 1000 };
    const afterAppend = {
      scrollTop: 1800,
      scrollHeight: 5600,
      clientHeight: 800,
      clientWidth: 1000,
    };
    expect(
      decideStickyBottom({
        prev: reading,
        next: afterAppend,
        wasAtBottom: false,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: false });
  });

  it("keeps sticky pin during programmatic smooth jump-to-latest until interrupted", () => {
    const midFlight = {
      scrollTop: 2200,
      scrollHeight: 5000,
      clientHeight: 800,
      clientWidth: 1000,
    };
    expect(
      decideStickyBottom({
        prev: { scrollTop: 1000, scrollHeight: 5000, clientHeight: 800, clientWidth: 1000 },
        next: midFlight,
        wasAtBottom: true,
        programmatic: false,
        scrollingToBottom: true,
        userScrolledUp: false,
      }),
    ).toEqual({ atBottom: true, shouldSnapBottom: false, cancelProgrammatic: false });

    expect(
      decideStickyBottom({
        prev: midFlight,
        next: { ...midFlight, scrollTop: 2100 },
        wasAtBottom: true,
        programmatic: false,
        scrollingToBottom: false,
        userScrolledUp: true,
      }),
    ).toEqual({ atBottom: false, shouldSnapBottom: false, cancelProgrammatic: true });
  });
});

describe("transcript-scroll one-shot jump and coverage self-heal", () => {
  it("uses strictly monotonic integer jump nonces independent of wall-clock time", () => {
    clearJump();
    jumpTo("e-42", "Topics");
    const first = ui.get().jump;
    expect(first?.key).toBe("e-42");
    expect(Number.isSafeInteger(first!.nonce)).toBe(true);
    expect(shouldHandleJump(null, first)).toBe(true);
    expect(shouldHandleJump(first!.nonce, first)).toBe(false);

    jumpTo("e-42", "Quote");
    const second = ui.get().jump;
    expect(second!.nonce).toBe(first!.nonce + 1);
    expect(shouldHandleJump(first!.nonce, second)).toBe(true);

    // clearJump with stale nonce does not clobber a newer jump.
    clearJump(first!.nonce);
    expect(ui.get().jump?.nonce).toBe(second!.nonce);

    clearJump(second!.nonce);
    expect(ui.get().jump).toBeNull();
  });

  it("detects blank-viewport gaps when mounted rows fall above or below the viewport", () => {
    const belowGap = computeCoverageAdjustment({
      startIdx: 12,
      endIdx: 30,
      count: 100,
      viewTop: 4000,
      viewBot: 4800,
      renderedTop: 2200,
      renderedBot: 3100,
    });
    expect(belowGap.blank).toBe(true);
    expect(belowGap.hasGap).toBe(true);
    expect(belowGap.expandEnd).toBeGreaterThan(0);

    const aboveGap = computeCoverageAdjustment({
      startIdx: 12,
      endIdx: 30,
      count: 100,
      viewTop: 4000,
      viewBot: 4800,
      renderedTop: 5200,
      renderedBot: 6400,
    });
    expect(aboveGap.blank).toBe(true);
    expect(aboveGap.hasGap).toBe(true);
    expect(aboveGap.expandStart).toBeGreaterThan(0);

    const covered = computeCoverageAdjustment({
      startIdx: 12,
      endIdx: 30,
      count: 100,
      viewTop: 4000,
      viewBot: 4800,
      renderedTop: 3600,
      renderedBot: 5200,
    });
    expect(covered).toEqual({ expandStart: 0, expandEnd: 0, blank: false, hasGap: false });
  });

  it("computes reading-anchor deltas and clamped scroll tops accurately", () => {
    expect(computeTopAnchorDelta(120, 120.4)).toBe(0);
    expect(computeTopAnchorDelta(120, 260)).toBe(140);
    expect(computeTopAnchorDelta(120, 70)).toBe(-50);
    expect(clampScrollTop(-50, 2000, 800)).toBe(0);
    expect(clampScrollTop(9999, 2000, 800)).toBe(1200);
    expect(clampScrollTop(Number.NaN, 2000, 800)).toBe(0);
  });
});

const CHROME_BIN = findChromeBinary();

describe.skipIf(!CHROME_BIN)("Transcript mounted-component scroll regressions", () => {
  let tmpDir = "";
  let server: http.Server | null = null;
  let chromeProc: ReturnType<typeof spawn> | null = null;
  let chromeProfile = "";
  let cdp: CdpClient | null = null;
  let sessionId = "";

  beforeAll(async () => {
    const desktopRoot = path.resolve(import.meta.dirname, "..");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-transcript-mounted-"));
    const harnessHtml = path.join(tmpDir, "index.html");
    const harnessEntry = path.join(tmpDir, "entry.tsx");

    fs.writeFileSync(
      harnessHtml,
      `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #111; color: #eee; }
      #shell { display: flex; flex-direction: column; width: 960px; height: 700px; overflow: hidden; }
      #shell > div { display: flex; flex: 1; min-height: 0; flex-direction: column; overflow: hidden; }
      #shell > div > div { display: flex; flex: 1; min-height: 0; overflow: hidden; position: relative; }
      [style*="overflow-anchor"] { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
      [data-day-pill], button[aria-label="Jump to latest"] { position: absolute; }
      .v-row { box-sizing: border-box; min-height: 60px; padding: 10px 16px; }
    </style>
  </head>
  <body><div id="root"></div><script type="module" src="./entry.tsx"></script></body>
</html>`,
    );

    const transcriptPath = path.join(desktopRoot, "src/components/Transcript.tsx");
    const appPath = path.join(desktopRoot, "src/lib/app.ts");
    const tooltipPath = path.join(desktopRoot, "src/components/ui/tooltip.tsx");

    fs.writeFileSync(
      harnessEntry,
      `import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Transcript } from ${JSON.stringify(transcriptPath)};
import { TooltipProvider } from ${JSON.stringify(tooltipPath)};
import { clearJump, data, jumpTo, turnsStore, ui } from ${JSON.stringify(appPath)};

function makeEntry(seq: number, role: "human" | "assistant" = seq % 2 === 1 ? "human" : "assistant") {
  return {
    id: "ent_" + seq,
    seq,
    kind: "message" as const,
    role,
    refs: [],
    text: ("Message #" + seq + " ").padEnd(220, "scrolling stability regression text "),
    createdAt: new Date(Date.parse("2026-12-30T12:00:00.000Z") + seq * 30_000).toISOString(),
  };
}

const initialEntries = Array.from({ length: 80 }, (_, i) => makeEntry(i + 1));
data.set({ ledger: initialEntries, latestSeq: 80, lastSeenSeq: 80, branchId: null });
ui.set({ mainSurface: "main", mainViewMode: "chat", jump: null });

const host = document.createElement("div");
host.id = "shell";
document.getElementById("root")!.appendChild(host);

const root = createRoot(host);
root.render(createElement(TooltipProvider, null, createElement(Transcript)));

// Track pending rAFs so unmount cleanup can be verified directly.
const pendingRafs = new Set<number>();
const origRaf = window.requestAnimationFrame.bind(window);
const origCancel = window.cancelAnimationFrame.bind(window);
window.requestAnimationFrame = (cb: FrameRequestCallback) => {
  const id = origRaf((ts) => {
    pendingRafs.delete(id);
    cb(ts);
  });
  pendingRafs.add(id);
  return id;
};
window.cancelAnimationFrame = (id: number) => {
  pendingRafs.delete(id);
  return origCancel(id);
};

Object.assign(window, {
  __pf: {
    host,
    root,
    data,
    turnsStore,
    ui,
    jumpTo,
    clearJump,
    makeEntry,
    pendingRafCount: () => pendingRafs.size,
    getScrollEl: () => document.querySelector('[style*="overflow-anchor"]') as HTMLDivElement | null,
    getJumpBtn: () => document.querySelector('button[aria-label="Jump to latest"]'),
    unmount: () => root.unmount(),
    remount: () => {
      const next = createRoot(host);
      next.render(createElement(TooltipProvider, null, createElement(Transcript)));
      (window as any).__pf.root = next;
    },
  },
});
`,
    );

    const outDir = path.join(tmpDir, "dist");
    const reactPlugin = (await import("@vitejs/plugin-react")).default;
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
          minify: false,
          sourcemap: false,
          lib: {
            entry: harnessEntry,
            formats: ["es"],
            fileName: () => "entry.js",
          },
        },
      });
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
    fs.writeFileSync(
      path.join(outDir, "index.html"),
      `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #111; color: #eee; }
      #shell { display: flex; flex-direction: column; width: 960px; height: 700px; overflow: hidden; }
      #shell > div { display: flex; flex: 1; min-height: 0; flex-direction: column; overflow: hidden; }
      #shell > div > div { display: flex; flex: 1; min-height: 0; overflow: hidden; position: relative; }
      [style*="overflow-anchor"] { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
      [data-day-pill], button[aria-label="Jump to latest"] { position: absolute; }
      .v-row { box-sizing: border-box; min-height: 60px; padding: 10px 16px; }
    </style>
  </head>
  <body><div id="root"></div><script type="module" src="./entry.js"></script></body>
</html>`,
    );

    const mime: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
    };
    server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const target = path.join(outDir, u.pathname === "/" ? "index.html" : u.pathname);
      if (!fs.existsSync(target)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": mime[path.extname(target)] || "application/octet-stream",
      });
      fs.createReadStream(target).pipe(res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/`;

    chromeProfile = fs.mkdtempSync(path.join(os.tmpdir(), "pf-chrome-unit-"));
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const proc = spawn(
        CHROME_BIN!,
        [
          "--headless=new",
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--remote-debugging-port=0",
          `--user-data-dir=${chromeProfile}`,
          "--window-size=1024,768",
          url,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      chromeProc = proc;
      let stderr = "";
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error(`Timed out starting Chrome: ${stderr}`));
      }, 15_000);
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });

    cdp = await CdpClient.connect(wsUrl);
    const targets = await cdp.send<{ targetInfos: { type: string; targetId: string }[] }>(
      "Target.getTargets",
    );
    const page = targets.targetInfos.find((t) => t.type === "page")!;
    const attached = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: page.targetId,
      flatten: true,
    });
    sessionId = attached.sessionId;
    const pageErrors: string[] = [];
    // Capture runtime exceptions so boot failures report the root error immediately.
    const origClose = cdp.close.bind(cdp);
    (cdp as unknown as { ws: WebSocket }).ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        method?: string;
        params?: { exceptionDetails?: unknown };
      };
      if (msg.method === "Runtime.exceptionThrown") {
        pageErrors.push(JSON.stringify(msg.params?.exceptionDetails));
      }
    });
    void origClose;
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Page.navigate", { url }, sessionId);

    for (let i = 0; i < 60; i++) {
      const ready = await evalJs<boolean>(
        cdp,
        sessionId,
        `Boolean(window.__pf?.getScrollEl() && document.querySelectorAll('.v-row').length > 0)`,
      );
      if (ready) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const mounted = await evalJs<boolean>(cdp, sessionId, `Boolean(window.__pf?.getScrollEl())`);
    if (!mounted) {
      const builtLines = fs.readFileSync(path.join(outDir, "entry.js"), "utf8").split("\n");
      const firstErr = pageErrors[0] ? JSON.parse(pageErrors[0]) : null;
      const lineNo = typeof firstErr?.lineNumber === "number" ? firstErr.lineNumber : -1;
      const snippet =
        lineNo >= 0 ? builtLines.slice(Math.max(0, lineNo - 2), lineNo + 3).join("\n") : "";
      throw new Error(
        `Mounted <Transcript /> harness failed to boot:\n${snippet}\n${pageErrors.join("\n")}`,
      );
    }
    await new Promise((r) => setTimeout(r, 250));
  }, 30_000);

  afterAll(async () => {
    cdp?.close();
    if (chromeProc) {
      const proc = chromeProc;
      proc.kill("SIGKILL");
      // Wait for the main process to exit before removing its profile:
      // helper subprocesses can still be dropping files for a few ms,
      // which otherwise makes rmSync fail with ENOTEMPTY. Skip waiting
      // if the process already exited, and detach the listener on the
      // fallback path so no "exit" listeners remain attached.
      if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>((resolve) => {
          const onExit = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            proc.off("exit", onExit);
            resolve();
          }, 5_000);
          proc.once("exit", onExit);
        });
      }
    }
    server?.close();
    if (chromeProfile)
      fs.rmSync(chromeProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("does not snap back after a fast 500px scroll while reading history", async () => {
    const result = await evalJs<{
      before: number;
      target: number;
      after: number;
      visibleRows: number;
    }>(
      cdp!,
      sessionId,
      `(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const el = window.__pf.getScrollEl();
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
        el.scrollTop = 2600;
        await wait(220);
        const before = Math.round(el.scrollTop);
        const target = Math.max(0, before - 500);
        // Large fast scroll >= 0.5 * clientHeight (700) triggers flushSync path.
        el.scrollTop = target;
        await wait(260);
        const sRect = el.getBoundingClientRect();
        const visibleRows = Array.from(el.querySelectorAll('.v-row')).filter(r => {
          const rr = r.getBoundingClientRect();
          return rr.height > 0 && rr.bottom > sRect.top + 4 && rr.top < sRect.bottom - 4;
        }).length;
        return { before, target, after: Math.round(el.scrollTop), visibleRows };
      })()`,
    );

    expect(result.visibleRows).toBeGreaterThan(0);
    expect(Math.abs(result.after - result.target)).toBeLessThanOrEqual(24);
  });

  it("detaches sticky-bottom when user scrolls up 200px during active streaming", async () => {
    const result = await evalJs<{
      bottomTop: number;
      targetTop: number;
      afterStreamTop: number;
      hasJumpBtn: boolean;
    }>(
      cdp!,
      sessionId,
      `(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const el = window.__pf.getScrollEl();
        // Return to bottom first.
        const jumpBtn = window.__pf.getJumpBtn();
        if (jumpBtn) jumpBtn.click();
        await wait(700);
        window.__pf.turnsStore.set({
          turns: {
            t1: {
              turnId: 't1',
              ownerId: 'main',
              provider: 'test',
              startedAt: new Date().toISOString(),
              text: 'Streaming chunk 0 ',
              thinking: '',
              tools: [],
            },
          },
        });
        await wait(80);
        const bottomTop = Math.round(el.scrollTop);
        // Actively stream every 20ms (renewing handleStreamGrow).
        let tick = 1;
        const timer = setInterval(() => {
          const cur = window.__pf.turnsStore.get().turns.t1;
          if (!cur) return;
          window.__pf.turnsStore.set({
            turns: {
              t1: { ...cur, text: cur.text + 'streaming line ' + (tick++) + ' with extra text\\n\\n' },
            },
          });
        }, 20);
        await wait(90);
        // Intentional 200px upward scroll during active streaming.
        const targetTop = Math.max(0, Math.round(el.scrollTop - 200));
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
        el.scrollTop = targetTop;
        await wait(260);
        clearInterval(timer);
        await wait(120);
        const afterStreamTop = Math.round(el.scrollTop);
        window.__pf.turnsStore.set({ turns: {} });
        await wait(80);
        return {
          bottomTop,
          targetTop,
          afterStreamTop,
          hasJumpBtn: Boolean(window.__pf.getJumpBtn()),
        };
      })()`,
    );

    expect(result.hasJumpBtn).toBe(true);
    expect(Math.abs(result.afterStreamTop - result.targetTop)).toBeLessThanOrEqual(40);
  });

  it("clears one-shot ui.jump after firing and allows repeated jumps with strictly increasing nonces", async () => {
    const result = await evalJs<{
      nonce1: number;
      nonce2: number;
      jumpAfter1: unknown;
      jumpAfter2: unknown;
      distAfterAppend: number;
      scrollTopAtSecondJump: number;
      jumpTargetTop: number;
    }>(
      cdp!,
      sessionId,
      `(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const el = window.__pf.getScrollEl();
        window.__pf.jumpTo('e-10', 'Tick');
        const nonce1 = window.__pf.ui.get().jump?.nonce ?? 0;
        await wait(260);
        const jumpAfter1 = window.__pf.ui.get().jump;
        const jumpTargetTop = Math.round(el.scrollTop);

        // Return to bottom and append new ledger entries — must NOT re-jump to e-10.
        window.__pf.getJumpBtn()?.click();
        await wait(700);
        const prev = window.__pf.data.get().ledger;
        window.__pf.data.set({
          ledger: [...prev, window.__pf.makeEntry(81), window.__pf.makeEntry(82)],
          latestSeq: 82,
        });
        await wait(260);
        const distAfterAppend = Math.round(el.scrollHeight - (el.scrollTop + el.clientHeight));

        // Repeated jump to the SAME target must produce a strictly greater nonce and jump again.
        window.__pf.jumpTo('e-10', 'Tick');
        const nonce2 = window.__pf.ui.get().jump?.nonce ?? 0;
        await wait(260);
        const jumpAfter2 = window.__pf.ui.get().jump;
        const scrollTopAtSecondJump = Math.round(el.scrollTop);

        return {
          nonce1,
          nonce2,
          jumpAfter1,
          jumpAfter2,
          distAfterAppend,
          scrollTopAtSecondJump,
          jumpTargetTop,
        };
      })()`,
    );

    expect(result.nonce2).toBeGreaterThan(result.nonce1);
    expect(result.jumpAfter1).toBeNull();
    expect(result.jumpAfter2).toBeNull();
    expect(result.distAfterAppend).toBeLessThanOrEqual(40);
    expect(Math.abs(result.scrollTopAtSecondJump - result.jumpTargetTop)).toBeLessThanOrEqual(60);
  });

  it("resolves and aligns jumps targeting a child key inside a grouped tool row", async () => {
    const result = await evalJs<{
      jumpAfter: unknown;
      groupRowTop: number | null;
      expectedTop: number;
      pulsedGroupKey: string | null;
    }>(
      cdp!,
      sessionId,
      `(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const baseTs = Date.parse("2026-12-30T14:00:00.000Z");
        const events = [];
        let seq = 1;
        const ts = () => new Date(baseTs + seq * 1000).toISOString();
        for (let i = 0; i < 6; i++) {
          events.push({ seq: seq++, ts: ts(), kind: "message", actor: "assistant", text: ("Branch intro " + i + " ").padEnd(260, "context line ") });
        }
        // 3 consecutive settled tool calls collapse into group key "tgrp-t-7"
        const childTargetSeq = seq + 2; // middle child tool_call ("t-9")
        for (let i = 0; i < 3; i++) {
          const callId = "call_" + i;
          const callSeq = seq++;
          events.push({ seq: callSeq, ts: ts(), kind: "tool_call", callId, tool: "read_file", input: { path: "a" + i + ".ts" } });
          events.push({ seq: seq++, ts: ts(), kind: "tool_result", callId, tool: "read_file", ok: true, summary: "ok" });
        }
        for (let i = 0; i < 20; i++) {
          events.push({ seq: seq++, ts: ts(), kind: "message", actor: "assistant", text: ("Branch tail " + i + " ").padEnd(260, "scroll padding ") });
        }
        window.__pf.data.set({
          branchId: "thr_group_test",
          branchEvents: events,
          branchTotalEvents: events.length,
          branchLoading: false,
        });
        await wait(260);
        // Jump directly to the MIDDLE child tool key inside the collapsed tool_group.
        window.__pf.jumpTo("t-" + childTargetSeq, "Find");
        await wait(320);
        const el = window.__pf.getScrollEl();
        const sRect = el.getBoundingClientRect();
        const groupRow = el.querySelector('[data-vkey="tgrp-t-7"]');
        const groupRowTop = groupRow ? Math.round(groupRow.getBoundingClientRect().top - sRect.top) : null;
        const pulsedGroupKey = groupRow && groupRow.className.includes("bg-timeline-accent")
          ? groupRow.getAttribute("data-vkey")
          : null;
        // Restore main view for subsequent tests.
        window.__pf.data.set({ branchId: null, branchEvents: [], branchTotalEvents: 0 });
        await wait(200);
        return {
          jumpAfter: window.__pf.ui.get().jump,
          groupRowTop,
          expectedTop: Math.round(el.clientHeight * 0.3),
          pulsedGroupKey,
        };
      })()`,
    );

    expect(result.jumpAfter).toBeNull();
    expect(result.groupRowTop).not.toBeNull();
    expect(result.pulsedGroupKey).toBe("tgrp-t-7");
    expect(Math.abs(result.groupRowTop! - result.expectedTop)).toBeLessThanOrEqual(48);
  });

  it("preserves scroll position across display: none hidden mount and cancels pending rAFs on unmount", async () => {
    const result = await evalJs<{
      beforeHide: number;
      afterShow: number;
      visibleAfterShow: number;
      pendingAfterUnmount: number;
    }>(
      cdp!,
      sessionId,
      `(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const el = window.__pf.getScrollEl();
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }));
        el.scrollTop = 1800;
        await wait(220);
        const beforeHide = Math.round(el.scrollTop);

        // Hide container (0x0 ResizeObserver pass) and restore.
        window.__pf.host.style.display = 'none';
        await wait(160);
        window.__pf.host.style.display = 'flex';
        await wait(260);

        const afterShow = Math.round(el.scrollTop);
        const sRect = el.getBoundingClientRect();
        const visibleAfterShow = Array.from(el.querySelectorAll('.v-row')).filter(r => {
          const rr = r.getBoundingClientRect();
          return rr.height > 0 && rr.bottom > sRect.top + 4 && rr.top < sRect.bottom - 4;
        }).length;

        // Trigger scroll/resize activity and immediately unmount.
        el.scrollTop = 1500;
        el.dispatchEvent(new Event('scroll'));
        window.__pf.unmount();
        const pendingAfterUnmount = window.__pf.pendingRafCount();

        return { beforeHide, afterShow, visibleAfterShow, pendingAfterUnmount };
      })()`,
    );

    expect(result.visibleAfterShow).toBeGreaterThan(0);
    expect(Math.abs(result.afterShow - result.beforeHide)).toBeLessThanOrEqual(40);
    expect(result.pendingAfterUnmount).toBe(0);
  });
});
