import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MessageActions } from "../src/components/transcript/shared";
import shellCss from "../src/styles/shell.css?raw";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const distDir = path.join(desktopRoot, "dist");
const shellCssPath = path.join(desktopRoot, "src", "styles", "shell.css");

const LAYOUT_MUTATING_PROPS = [
  "height",
  "min-height",
  "max-height",
  "margin",
  "margin-top",
  "margin-bottom",
  "margin-left",
  "margin-right",
  "padding",
  "padding-top",
  "padding-bottom",
  "padding-left",
  "padding-right",
  "border",
  "border-top",
  "border-bottom",
  "line-height",
  "display",
];

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function parseCssRules(css: string): Array<{ selector: string; body: string }> {
  const cleaned = stripCssComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null = re.exec(cleaned);
  while (match !== null) {
    rules.push({
      selector: (match[1] ?? "").trim(),
      body: (match[2] ?? "").trim(),
    });
    match = re.exec(cleaned);
  }
  return rules;
}

describe("message hover layout-shift invariants", () => {
  it("never mutates layout geometry on :hover or :focus-within for message rows", () => {
    const rules = parseCssRules(shellCss);
    const offending: Array<{ selector: string; prop: string }> = [];
    for (const rule of rules) {
      if (!/:(hover|focus-within)\b/.test(rule.selector)) continue;
      if (
        !/(data-message-meta|data-message-actions|data-message-controls|\.v-row|group\/message|pf-user-bubble)/.test(
          rule.selector,
        )
      ) {
        continue;
      }
      for (const decl of rule.body.split(";")) {
        const colon = decl.indexOf(":");
        if (colon === -1) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        if (LAYOUT_MUTATING_PROPS.includes(prop)) {
          offending.push({ selector: rule.selector, prop });
        }
      }
    }
    expect(offending).toEqual([]);
  });

  it("keeps [data-tour='1'] message action rows reserved in flow instead of collapsing to 0 height", () => {
    const rules = parseCssRules(shellCss);
    const tourActionRules = rules.filter(
      (r) =>
        r.selector.includes('[data-tour="1"]') &&
        /(data-message-meta|data-message-actions)/.test(r.selector),
    );
    expect(tourActionRules.length).toBeGreaterThan(0);
    for (const rule of tourActionRules) {
      expect(rule.body).not.toMatch(/(?:^|;)\s*(?:height|max-height|min-height)\s*:\s*0(?:px)?\b/i);
      expect(rule.body).not.toMatch(/(?:^|;)\s*line-height\s*:\s*0\b/i);
    }
    const reserved = tourActionRules.find((r) => r.selector.includes("[data-message-actions]"));
    expect(reserved?.body).toMatch(/min-height\s*:\s*1\.25rem/);
  });

  it("renders MessageActions with reserved height and opacity-only hover reveal", () => {
    const userHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "end",
        timeText: "10:42 PM",
        copyText: "Hello",
        seq: 1,
        onFork: () => {},
        onReply: () => {},
      }),
    );
    const assistantHtml = renderToStaticMarkup(
      createElement(MessageActions, {
        alignment: "start",
        timeText: "10:42 PM",
        copyText: "Hi there",
        seq: 2,
        onFork: () => {},
        onReply: () => {},
      }),
    );
    for (const html of [userHtml, assistantHtml]) {
      expect(html).toContain("data-message-actions");
      expect(html).toContain("min-h-6");
      expect(html).toContain("opacity-0");
      expect(html).toContain("group-hover/message:opacity-100");
      expect(html).toContain("group-focus-within/message:opacity-100");
      expect(html).not.toMatch(/group-hover\/message:(h-|min-h-|max-h-|mt-|mb-|py-|p-|w-)/);
    }
  });
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((v): v is string => Boolean(v));
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

function resolveContainedFile(
  realRoot: string,
  candidate: string,
): { ok: true; file: string } | { ok: false; status: 403 | 404 } {
  const rootPrefix = `${realRoot}${path.sep}`;
  if (candidate !== realRoot && !candidate.startsWith(rootPrefix)) {
    return { ok: false, status: 403 };
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return { ok: false, status: 404 };
  }
  if (realTarget !== realRoot && !realTarget.startsWith(rootPrefix)) {
    return { ok: false, status: 403 };
  }
  try {
    if (!fs.statSync(realTarget).isFile()) {
      return { ok: false, status: 404 };
    }
  } catch {
    return { ok: false, status: 404 };
  }
  return { ok: true, file: realTarget };
}

function startDistServer(rootDir: string): Promise<{ server: http.Server; port: number }> {
  const realRoot = fs.realpathSync(rootDir);
  const indexPath = path.join(realRoot, "index.html");
  const server = http.createServer((req, res) => {
    let reqPath: string;
    try {
      reqPath = decodeURIComponent((req.url || "/").split("?")[0] ?? "/");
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
    const direct = resolveContainedFile(realRoot, candidate);
    let target: string;
    if (direct.ok) {
      target = direct.file;
    } else if (direct.status === 403) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    } else {
      const fallback = resolveContainedFile(realRoot, indexPath);
      if (!fallback.ok) {
        res.writeHead(fallback.status);
        res.end("not found");
        return;
      }
      target = fallback.file;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

async function waitForCondition<T>(
  check: () => Promise<T | null | false | undefined>,
  options: { timeoutMs: number; intervalMs?: number; label: string },
): Promise<T> {
  const intervalMs = options.intervalMs ?? 50;
  const deadline = Date.now() + options.timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== null && value !== false && value !== undefined) {
        return value;
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out after ${options.timeoutMs}ms waiting for ${options.label}${suffix}`);
}

function isEsrchError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ESRCH";
}

async function terminateChildProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const waitExit = (timeoutMs: number) => {
    let cancel = () => {};
    const promise = new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (exited: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off("exit", onExit);
        resolve(exited);
      };
      const onExit = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      cancel = () => done(false);
      proc.once("exit", onExit);
    });
    return { promise, cancel };
  };

  const graceful = waitExit(3_000);
  try {
    proc.kill("SIGTERM");
  } catch (err) {
    graceful.cancel();
    if (isEsrchError(err)) return;
    throw err;
  }
  if (await graceful.promise) return;

  const forced = waitExit(2_000);
  try {
    proc.kill("SIGKILL");
  } catch (err) {
    forced.cancel();
    if (isEsrchError(err)) return;
    throw err;
  }
  const exited = await forced.promise;
  if (!exited && proc.exitCode === null && proc.signalCode === null) {
    throw new Error(
      `Timed out waiting for Chromium process (pid=${proc.pid ?? "unknown"}) to exit after SIGKILL`,
    );
  }
}

class MiniCdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl);
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", () => reject(new Error("CDP WebSocket error")), {
        once: true,
      });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (!msg.id) return;
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
      else slot.resolve(msg.result ?? {});
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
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

interface RectSnap {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RowSnap {
  key: string;
  seq: string | null;
  role: "user" | "assistant" | "other";
  hovered: boolean;
  focusedWithin: boolean;
  activeInsideActions: boolean;
  rowRect: RectSnap | null;
  artRect: RectSnap | null;
  bubbleRect: RectSnap | null;
  proseRect: RectSnap | null;
  actionsRect: RectSnap | null;
  metaRect: RectSnap | null;
  controlsRect: RectSnap | null;
  actionsOpacity: string | null;
  controlsOpacity: string | null;
  overlapsBody: boolean;
  hasTopicMeta: boolean;
}

interface SnapResult {
  hoverMQ: boolean;
  scroll: { top: number; height: number; client: number } | null;
  rows: RowSnap[];
}

const SNAPSHOT_EXPR = `(() => {
  const round = (n) => Math.round(n * 100) / 100;
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) };
  };
  const scroller = [...document.querySelectorAll('[data-pf-main] div')]
    .filter((el) => {
      const ov = getComputedStyle(el).overflowY;
      return (ov === 'auto' || ov === 'scroll') && el.clientHeight > 200;
    })
    .sort((a, b) => b.clientWidth - a.clientWidth)[0] || null;
  const rows = [...document.querySelectorAll('[data-pf-main] .v-row')].map((row, idx) => {
    const art = row.querySelector('article[data-msg-seq]');
    const bubble = art?.querySelector('[data-user-bubble]') || null;
    const actions = art?.querySelector('[data-message-actions]') || null;
    const meta = art?.querySelector('[data-message-meta]') || null;
    const controls = art?.querySelector('[data-message-controls]') || null;
    const prose = art?.querySelector('.pf-prose') || null;
    const actionsStyle = actions ? getComputedStyle(actions) : null;
    const controlsStyle = controls ? getComputedStyle(controls) : null;
    let overlapsBody = false;
    if (actions && actionsStyle && actionsStyle.opacity !== '0' && actionsStyle.pointerEvents !== 'none') {
      const ar = actions.getBoundingClientRect();
      const body = bubble || prose;
      if (body && ar.width > 0 && ar.height > 0) {
        const br = body.getBoundingClientRect();
        const ox = Math.min(ar.right, br.right) - Math.max(ar.left, br.left);
        const oy = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top);
        overlapsBody = ox > 1 && oy > 1;
      }
    }
    const active = document.activeElement;
    return {
      key: row.getAttribute('data-row-key') || art?.getAttribute('data-item-key') || ('idx-' + idx),
      seq: art?.getAttribute('data-msg-seq') || null,
      role: art ? (bubble ? 'user' : 'assistant') : 'other',
      hovered: Boolean(art?.matches(':hover')),
      focusedWithin: Boolean(art?.matches(':focus-within')),
      activeInsideActions: Boolean(actions && active && actions.contains(active) && active !== actions),
      rowRect: rect(row),
      artRect: rect(art),
      bubbleRect: rect(bubble),
      proseRect: rect(prose),
      actionsRect: rect(actions),
      metaRect: rect(meta),
      controlsRect: rect(controls),
      actionsOpacity: actionsStyle?.opacity ?? null,
      controlsOpacity: controlsStyle?.opacity ?? null,
      overlapsBody,
      hasTopicMeta: actions?.getAttribute('data-has-topic-meta') === '1',
    };
  });
  return {
    hoverMQ: matchMedia('(hover: hover)').matches,
    scroll: scroller ? { top: round(scroller.scrollTop), height: round(scroller.scrollHeight), client: round(scroller.clientHeight) } : null,
    rows,
  };
})()`;

const VISIBLE_TARGETS_EXPR = `(() => {
  const sc = [...document.querySelectorAll('[data-pf-main] div')]
    .filter((el) => {
      const ov = getComputedStyle(el).overflowY;
      return (ov === 'auto' || ov === 'scroll') && el.clientHeight > 200;
    })
    .sort((a, b) => b.clientWidth - a.clientWidth)[0];
  const sr = sc ? sc.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
  const all = [...document.querySelectorAll('[data-pf-main] article[data-msg-seq]')].map((art) => {
    const bubble = art.querySelector('[data-user-bubble]');
    const target = bubble || art.querySelector('.pf-prose') || art;
    const r = target.getBoundingClientRect();
    const cy = r.top + Math.min(r.height / 2, 20);
    const x = Math.round(r.left + Math.min(r.width / 2, 80));
    const y = Math.round(cy);
    const hit = document.elementFromPoint(x, y);
    if (r.width < 10 || r.height < 10 || cy < sr.top + 8 || cy > sr.bottom - 8) return null;
    if (!hit || !art.contains(hit)) return null;
    const hasFocusableAction = Boolean(art.querySelector('[data-message-actions] button'));
    if (!hasFocusableAction) return null;
    return { seq: art.getAttribute('data-msg-seq'), role: bubble ? 'user' : 'assistant' };
  }).filter(Boolean);
  return {
    user: all.find((x) => x.role === 'user') ?? null,
    assistant: all.find((x) => x.role === 'assistant') ?? null,
  };
})()`;

function maxRectDelta(
  rest: SnapResult,
  next: SnapResult,
): { maxShiftPx: number; overlap: boolean } {
  const byKey = new Map(rest.rows.map((r) => [r.key, r]));
  let maxShiftPx = 0;
  let overlap = false;
  for (const hr of next.rows) {
    const rr = byKey.get(hr.key);
    if (!rr) continue;
    if (hr.overlapsBody) overlap = true;
    const pairs: Array<[RectSnap | null, RectSnap | null]> = [
      [rr.rowRect, hr.rowRect],
      [rr.artRect, hr.artRect],
      [rr.bubbleRect, hr.bubbleRect],
      [rr.proseRect, hr.proseRect],
      [rr.actionsRect, hr.actionsRect],
      [rr.metaRect, hr.metaRect],
      [rr.controlsRect, hr.controlsRect],
    ];
    for (const [a, b] of pairs) {
      if (!a || !b) continue;
      maxShiftPx = Math.max(
        maxShiftPx,
        Math.abs(b.x - a.x),
        Math.abs(b.y - a.y),
        Math.abs(b.w - a.w),
        Math.abs(b.h - a.h),
      );
    }
  }
  if (rest.scroll && next.scroll) {
    maxShiftPx = Math.max(
      maxShiftPx,
      Math.abs(next.scroll.height - rest.scroll.height),
      Math.abs(next.scroll.top - rest.scroll.top),
    );
  }
  return { maxShiftPx, overlap };
}

function isRowRevealed(row: RowSnap | undefined, minOpacity = 0.5): boolean {
  if (!row) return false;
  const actionsOp = Number(row.actionsOpacity ?? "0");
  if (!Number.isFinite(actionsOp) || actionsOp <= minOpacity) return false;
  if (row.hasTopicMeta) {
    const controlsOp = Number(row.controlsOpacity ?? "0");
    return Number.isFinite(controlsOp) && controlsOp > minOpacity;
  }
  return true;
}

function isRowAtRest(row: RowSnap | undefined): boolean {
  if (!row || row.hovered || row.focusedWithin) return false;
  if (row.hasTopicMeta) return row.controlsOpacity === "0";
  return row.actionsOpacity === "0";
}

function assertDistReady(): void {
  const indexHtml = path.join(distDir, "index.html");
  expect(
    fs.existsSync(indexHtml),
    "apps/desktop/dist/index.html is missing — run `pnpm --dir apps/desktop build` before running browser regression tests.",
  ).toBe(true);
  const distMtime = fs.statSync(indexHtml).mtimeMs;
  const cssMtime = fs.statSync(shellCssPath).mtimeMs;
  expect(
    distMtime,
    "apps/desktop/dist/index.html is older than src/styles/shell.css — rebuild with `pnpm --dir apps/desktop build`.",
  ).toBeGreaterThanOrEqual(cssMtime);
}

const chromeBin = findChromeBinary();
const mustRunBrowser = Boolean(process.env.CI);
const skipBrowser = !mustRunBrowser && !chromeBin;
const browserSuiteLabel = skipBrowser
  ? "headless Chromium hover geometry regression (skipped: Chrome binary not found)"
  : "headless Chromium hover geometry regression";

describe.skipIf(skipBrowser)(browserSuiteLabel, () => {
  it("reports 0px layout shift on hovering and focusing user and assistant messages", async () => {
    expect(
      chromeBin,
      "Chrome binary not found in CI environment (set CHROME_BIN or install google-chrome).",
    ).toBeTruthy();
    assertDistReady();

    const { server, port } = await startDistServer(distDir);
    const baseUrl = `http://127.0.0.1:${port}`;
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-hover-reg-"));
    const cdpPort = 9500 + Math.floor(Math.random() * 350);
    const proc = spawn(
      chromeBin as string,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--use-gl=angle",
        "--use-angle=swiftshader-webgl",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
        "--blink-settings=availableHoverTypes=2,primaryHoverType=2,availablePointerTypes=4,primaryPointerType=4",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let cdp: MiniCdp | null = null;
    try {
      // Confirm static server rejects path traversal cleanly.
      const traversalRes = await fetch(`${baseUrl}/..%2Fpackage.json`);
      expect([403, 404]).toContain(traversalRes.status);

      const targets = await waitForCondition<
        Array<{ type?: string; webSocketDebuggerUrl?: string }>
      >(
        async () => {
          const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (!res.ok) return null;
          const list = (await res.json()) as Array<{
            type?: string;
            webSocketDebuggerUrl?: string;
          }>;
          return list.length > 0 ? list : null;
        },
        { timeoutMs: 12_000, intervalMs: 100, label: "CDP /json/list" },
      );
      const page = targets.find((t) => t.type === "page") ?? targets[0];
      if (!page?.webSocketDebuggerUrl) throw new Error("CDP page target missing");

      cdp = new MiniCdp(page.webSocketDebuggerUrl);
      await cdp.open();
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");

      const evalVal = async <T>(expression: string): Promise<T> => {
        const res = await cdp?.send("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        const details = res?.exceptionDetails as { text?: string } | undefined;
        if (details) throw new Error(details.text || "Runtime eval failed");
        const val = res?.result as { value: T };
        return val.value;
      };

      const settleFrames = () =>
        evalVal<boolean>(
          `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`,
        );

      const cases = [
        {
          name: "tour-dark",
          query: "/?embed=1&tour=1&theme=mineral",
          width: 1200,
          height: 700,
          checkNoOverflow: true,
        },
        {
          name: "tour-light",
          query: "/?embed=1&tour=1&theme=mist",
          width: 1200,
          height: 700,
          checkNoOverflow: true,
        },
        {
          name: "demo-dark",
          query: "/?demo=1",
          width: 1440,
          height: 900,
          checkNoOverflow: false,
        },
      ];

      for (const cfg of cases) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: cfg.width,
          height: cfg.height,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await cdp.send("Page.navigate", { url: `${baseUrl}${cfg.query}` });

        const visibleTargets = await waitForCondition<{
          user: { seq: string; role: "user" };
          assistant: { seq: string; role: "assistant" };
        }>(
          async () => {
            const ready = await evalVal<boolean>(
              `Boolean(document.querySelector('[data-pf-shell]') && document.querySelectorAll('article[data-msg-seq]').length >= 2)`,
            );
            if (!ready) return null;
            await evalVal(`document.fonts?.ready ?? Promise.resolve()`);
            await settleFrames();
            const found = await evalVal<{
              user: { seq: string; role: "user" } | null;
              assistant: { seq: string; role: "assistant" } | null;
            }>(VISIBLE_TARGETS_EXPR);
            if (!found.user || !found.assistant) return null;
            return { user: found.user, assistant: found.assistant };
          },
          { timeoutMs: 15_000, intervalMs: 100, label: `${cfg.name} visible user + assistant` },
        );

        expect(visibleTargets.user, `${cfg.name} visible user message`).toBeDefined();
        expect(visibleTargets.assistant, `${cfg.name} visible assistant message`).toBeDefined();
        const targetsToTest = [visibleTargets.user, visibleTargets.assistant];

        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
        await evalVal(`document.activeElement?.blur?.()`);
        const initial = await waitForCondition<SnapResult>(
          async () => {
            const snap = await evalVal<SnapResult>(SNAPSHOT_EXPR);
            const allAtRest = targetsToTest.every((t) =>
              isRowAtRest(snap.rows.find((r) => r.seq === t.seq)),
            );
            return allAtRest ? snap : null;
          },
          { timeoutMs: 3_000, label: `${cfg.name} initial resting state` },
        );

        expect(initial.hoverMQ, `${cfg.name} should emulate (hover: hover)`).toBe(true);
        if (cfg.checkNoOverflow && initial.scroll) {
          expect(
            initial.scroll.height,
            `${cfg.name} Beat 1 should fit without vertical scroll`,
          ).toBeLessThanOrEqual(initial.scroll.client + 2);
        }

        for (const target of targetsToTest) {
          // 1. Reset to neutral pointer & wait for rest state.
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
          await evalVal(`document.activeElement?.blur?.()`);
          const rest = await waitForCondition<SnapResult>(
            async () => {
              await settleFrames();
              const snap = await evalVal<SnapResult>(SNAPSHOT_EXPR);
              return isRowAtRest(snap.rows.find((r) => r.seq === target.seq)) ? snap : null;
            },
            { timeoutMs: 3_000, label: `${cfg.name} ${target.role} #${target.seq} hover rest` },
          );

          // 2. Move pointer onto message body & wait until hover + reveal settle.
          const pt = await evalVal<{ x: number; y: number }>(
            `(() => {
              const art = document.querySelector('[data-pf-main] article[data-msg-seq="${target.seq}"]');
              const el = art.querySelector('[data-user-bubble]') || art.querySelector('.pf-prose') || art;
              const r = el.getBoundingClientRect();
              return { x: Math.round(r.left + Math.min(r.width / 2, 80)), y: Math.round(r.top + Math.min(r.height / 2, 20)) };
            })()`,
          );
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
          const hovered = await waitForCondition<SnapResult>(
            async () => {
              await settleFrames();
              const snap = await evalVal<SnapResult>(SNAPSHOT_EXPR);
              const row = snap.rows.find((r) => r.seq === target.seq);
              return row?.hovered && isRowRevealed(row, 0.99) ? snap : null;
            },
            { timeoutMs: 3_000, label: `${cfg.name} ${target.role} #${target.seq} hover reveal` },
          );

          const hoveredRow = hovered.rows.find((r) => r.seq === target.seq);
          expect(hoveredRow?.hovered, `${cfg.name} ${target.role} #${target.seq} :hover`).toBe(
            true,
          );
          expect(
            Number(hoveredRow?.actionsOpacity ?? "0"),
            `${cfg.name} ${target.role} #${target.seq} actions revealed`,
          ).toBeGreaterThan(0.5);
          if (hoveredRow?.hasTopicMeta) {
            expect(
              Number(hoveredRow.controlsOpacity ?? "0"),
              `${cfg.name} ${target.role} #${target.seq} controls revealed`,
            ).toBeGreaterThan(0.5);
          }
          const delta = maxRectDelta(rest, hovered);
          expect(delta.overlap, `${cfg.name} ${target.role} #${target.seq} no overlap`).toBe(false);
          expect(delta.maxShiftPx, `${cfg.name} ${target.role} #${target.seq} shift`).toBe(0);

          // 3. Reset to neutral pointer & verify keyboard focus-within on BOTH user and assistant.
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
          await evalVal(`document.activeElement?.blur?.()`);
          const restFocus = await waitForCondition<SnapResult>(
            async () => {
              await settleFrames();
              const snap = await evalVal<SnapResult>(SNAPSHOT_EXPR);
              return isRowAtRest(snap.rows.find((r) => r.seq === target.seq)) ? snap : null;
            },
            { timeoutMs: 3_000, label: `${cfg.name} ${target.role} #${target.seq} focus rest` },
          );

          const focusAttempted = await evalVal<boolean>(
            `(() => {
              const btn = document.querySelector('[data-pf-main] article[data-msg-seq="${target.seq}"] [data-message-actions] button');
              if (!btn) return false;
              btn.focus({ preventScroll: true });
              return document.activeElement === btn;
            })()`,
          );
          expect(
            focusAttempted,
            `${cfg.name} ${target.role} #${target.seq} activeElement moved to action button`,
          ).toBe(true);

          const afterFocus = await waitForCondition<SnapResult>(
            async () => {
              await settleFrames();
              const snap = await evalVal<SnapResult>(SNAPSHOT_EXPR);
              const row = snap.rows.find((r) => r.seq === target.seq);
              return row?.focusedWithin && row.activeInsideActions && isRowRevealed(row, 0.99)
                ? snap
                : null;
            },
            { timeoutMs: 3_000, label: `${cfg.name} ${target.role} #${target.seq} focus reveal` },
          );

          const focusedRow = afterFocus.rows.find((r) => r.seq === target.seq);
          expect(
            focusedRow?.activeInsideActions,
            `${cfg.name} ${target.role} #${target.seq} activeElement inside actions`,
          ).toBe(true);
          expect(
            Number(focusedRow?.actionsOpacity ?? "0"),
            `${cfg.name} ${target.role} #${target.seq} focus actions opacity > 0.5`,
          ).toBeGreaterThan(0.5);
          if (focusedRow?.hasTopicMeta) {
            expect(
              Number(focusedRow.controlsOpacity ?? "0"),
              `${cfg.name} ${target.role} #${target.seq} focus controls opacity > 0.5`,
            ).toBeGreaterThan(0.5);
          }
          const focusDelta = maxRectDelta(restFocus, afterFocus);
          expect(
            focusDelta.overlap,
            `${cfg.name} ${target.role} #${target.seq} focus overlap`,
          ).toBe(false);
          expect(
            focusDelta.maxShiftPx,
            `${cfg.name} ${target.role} #${target.seq} focus shift`,
          ).toBe(0);
          await evalVal(`document.activeElement?.blur?.()`);
        }
      }
    } finally {
      cdp?.close();
      try {
        await terminateChildProcess(proc);
        fs.rmSync(profileDir, { recursive: true, force: true });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }, 60_000);
});
