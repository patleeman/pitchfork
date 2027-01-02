#!/usr/bin/env node
/**
 * Deterministic visual QA & live-app Design Walk capture harness for Pitchfork Desktop.
 *
 * Uses built-in Node HTTP + global WebSocket over Chrome DevTools Protocol (`--headless=new`),
 * zero extra npm dependencies, and automatically runs `verve lint --json` when `verve` is found.
 *
 * Usage:
 *   pnpm --dir apps/desktop qa:visual
 *   pnpm --dir apps/desktop qa:visual --mode stress --out /tmp/pf-qa
 *   pnpm --dir apps/desktop qa:visual --mode live --url http://127.0.0.1:4790 --out /tmp/pf-walk
 *   pnpm --dir apps/desktop qa:visual --mode live --url http://127.0.0.1:4790 --token-env FKD_TOKEN
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");
const distDir = path.join(desktopRoot, "dist");

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

const DEFAULT_STRESS_THEMES =
  "mineral:dark:solid,mist:light:solid,aurora-fjord:dark:glass,kyoto-garden:light:glass";
const DEFAULT_LIVE_THEMES = "mineral:dark:solid,mist:light:solid";
const DEFAULT_STRESS_VIEWS = "chat,chat-mid,ledger,workbench,composer-pills";
const DEFAULT_LIVE_VIEWS = "chat,ledger";
const DEFAULT_STRESS_VIEWPORTS = "1440x900,900x760";
const DEFAULT_LIVE_VIEWPORTS = "1440x900";

function parseArgs(argv) {
  const opts = {
    mode: "stress",
    url: process.env.FKD_URL || "http://127.0.0.1:4790",
    tokenEnv: "",
    out: "",
    views: "",
    themes: "",
    viewports: "",
    skipBuild: false,
    skipVerve: false,
    allowFindings: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (!v) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (a === "--mode") opts.mode = next();
    else if (a === "--url") opts.url = next();
    else if (a === "--token-env") opts.tokenEnv = next();
    else if (a === "--out") opts.out = next();
    else if (a === "--views") opts.views = next();
    else if (a === "--themes") opts.themes = next();
    else if (a === "--viewports") opts.viewports = next();
    else if (a === "--skip-build") opts.skipBuild = true;
    else if (a === "--skip-verve") opts.skipVerve = true;
    else if (a === "--allow-findings") opts.allowFindings = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (opts.mode !== "stress" && opts.mode !== "live") {
    throw new Error(`Invalid --mode "${opts.mode}" (expected "stress" or "live")`);
  }
  return opts;
}

function parseThemes(raw) {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id, mode = "dark", style = "solid"] = entry.split(":");
      if (!id || (mode !== "dark" && mode !== "light")) {
        throw new Error(`Invalid theme spec "${entry}" (expected id:dark|light:solid|glass)`);
      }
      return { id, mode, style, key: `${id}-${mode}-${style}` };
    });
}

function parseViewports(raw) {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = entry.match(/^(\d+)x(\d+)$/);
      if (!m) throw new Error(`Invalid viewport "${entry}" (expected WxH)`);
      return { width: Number(m[1]), height: Number(m[2]), key: `${m[1]}x${m[2]}` };
    });
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  // Fall back to Playwright cached Chromium when present.
  const pwDir = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(pwDir)) {
    for (const entry of fs.readdirSync(pwDir).sort().reverse()) {
      if (!entry.startsWith("chromium-")) continue;
      for (const rel of [
        "chrome-linux/chrome",
        "chrome-linux64/chrome",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      ]) {
        const candidate = path.join(pwDir, entry, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findVerveBinary() {
  const envBin = process.env.VERVE_BIN?.trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  const which = spawnSync("which", ["verve"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) return which.stdout.trim();
  const localBin = path.join(os.homedir(), ".local", "bin", "verve");
  if (fs.existsSync(localBin)) return localBin;
  return null;
}

function ensureBuilt(skipBuild) {
  if (skipBuild && fs.existsSync(path.join(distDir, "index.html"))) return;
  console.log("[qa:visual] Building Desktop dist...");
  const res = spawnSync("pnpm", ["--dir", desktopRoot, "build"], { stdio: "inherit" });
  if (res.status !== 0) throw new Error(`Desktop build failed (exit ${res.status})`);
}

function redactSecrets(input, secret) {
  let out = String(input ?? "");
  if (secret) {
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(
    /Authorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
    "Authorization: Bearer [REDACTED]",
  );
  out = out.replace(/([?&]token=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  return out;
}

function resolveContainedFile(realRoot, candidatePath) {
  const relCheck = path.relative(realRoot, candidatePath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    return { ok: false, status: 403 };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(candidatePath);
  } catch {
    return { ok: false, status: 404 };
  }
  let realTarget;
  try {
    realTarget = fs.realpathSync(candidatePath);
  } catch {
    return { ok: false, status: lstat.isSymbolicLink() ? 403 : 404 };
  }
  const realRel = path.relative(realRoot, realTarget);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    return { ok: false, status: 403 };
  }
  try {
    if (!fs.statSync(realTarget).isFile()) {
      return { ok: false, status: 404 };
    }
  } catch {
    return { ok: false, status: 404 };
  }
  return { ok: true, realPath: realTarget };
}

function startStaticServer(rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const indexPath = path.join(realRoot, "index.html");
  const server = http.createServer((req, res) => {
    let reqPath;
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
    const resolved = path.resolve(realRoot, cleanRel);
    const direct = resolveContainedFile(realRoot, resolved);
    let target;
    if (direct.ok) {
      target = direct.realPath;
    } else if (direct.status === 403) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    } else {
      const fallback = resolveContainedFile(realRoot, indexPath);
      if (!fallback.ok) {
        res.writeHead(fallback.status);
        res.end(fallback.status === 403 ? "forbidden" : "not found");
        return;
      }
      target = fallback.realPath;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function waitForHttpJson(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry until timeout
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for CDP endpoint: ${url}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.events = new Map();
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (err) => reject(err), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else slot.resolve(msg.result);
      } else if (msg.method) {
        const list = this.events.get(msg.method);
        if (list) for (const fn of list) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    const list = this.events.get(method) ?? [];
    list.push(fn);
    this.events.set(method, list);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchChrome(chromeBin, profileDir) {
  const cdpPort = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-default-apps",
      "--use-gl=angle",
      "--use-angle=swiftshader-webgl",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let cdp = null;
  try {
    const targets = await waitForHttpJson(`http://127.0.0.1:${cdpPort}/json/list`, 12_000);
    const page = targets.find((t) => t.type === "page") ?? targets[0];
    if (!page?.webSocketDebuggerUrl) {
      throw new Error("Could not find CDP page target");
    }
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.open();
    return { proc, cdp };
  } catch (err) {
    cdp?.close();
    if (!proc.killed) proc.kill("SIGKILL");
    throw err;
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForAppReady(cdp, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await cdp.send("Runtime.evaluate", {
      expression: `Boolean(document.querySelector('[data-pf-shell]') && document.querySelectorAll('button').length > 4)`,
      returnByValue: true,
    });
    if (res.result?.value === true) break;
    await sleep(150);
  }
  // Let images, fonts, and initial WebGL scene frame settle cleanly.
  await sleep(900);
  await cdp.send("Runtime.evaluate", {
    expression: `Promise.all([
      document.fonts?.ready ?? Promise.resolve(),
      new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    ])`,
    awaitPromise: true,
  });
}

async function evaluate(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || "Runtime evaluation failed");
  }
  return res.result?.value;
}

async function prepareView(cdp, view) {
  if (view === "chat" || view === "chat-mid" || view === "composer-pills") {
    await evaluate(
      cdp,
      `(() => {
        const chatBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Chat');
        if (chatBtn) chatBtn.click();
      })()`,
    );
    await sleep(300);
    if (view === "chat") {
      await evaluate(
        cdp,
        `(() => {
          const scrollers = [...document.querySelectorAll('[data-transcript-scroll], [style*="overflow-y"], main, div')]
            .filter(el => el.scrollHeight > el.clientHeight + 100 && getComputedStyle(el).overflowY !== 'visible');
          scrollers.sort((a, b) => b.clientWidth - a.clientWidth);
          if (scrollers[0]) scrollers[0].scrollTop = scrollers[0].scrollHeight;
        })()`,
      );
      await sleep(300);
    } else if (view === "chat-mid") {
      await evaluate(
        cdp,
        `(() => {
          const scrollers = [...document.querySelectorAll('[data-transcript-scroll], [style*="overflow-y"], main, div')]
            .filter(el => el.scrollHeight > el.clientHeight + 100 && getComputedStyle(el).overflowY !== 'visible');
          scrollers.sort((a, b) => b.clientWidth - a.clientWidth);
          if (scrollers[0]) scrollers[0].scrollTop = Math.round((scrollers[0].scrollHeight - scrollers[0].clientHeight) * 0.42);
        })()`,
      );
      await sleep(300);
    } else if (view === "composer-pills") {
      await evaluate(
        cdp,
        `(() => {
          const closeBench = document.querySelector('button[aria-label*="Close New Tab"]');
          if (closeBench) closeBench.click();
          const scrollers = [...document.querySelectorAll('[data-transcript-scroll], [style*="overflow-y"], main, div')]
            .filter(el => el.scrollHeight > el.clientHeight + 100 && getComputedStyle(el).overflowY !== 'visible');
          scrollers.sort((a, b) => b.clientWidth - a.clientWidth);
          if (scrollers[0]) scrollers[0].scrollTop = scrollers[0].scrollHeight;
          const pills = [
            {
              kind: 'quote',
              label: '#21009',
              entryId: 'ent_s_21009',
              seq: 21009,
              snippet: 'Keeping assistant prose completely unboxed while reserving card borders for actual threads',
            },
            {
              kind: 'quote',
              label: 'Pin #1 · After',
              entryId: 'ent_s_21016',
              seq: 21016,
              snippet: 'Increase spacing above the before/after comparison caption by 4px on narrow viewports',
            },
          ];
          for (const pill of pills) {
            window.dispatchEvent(new CustomEvent('pitchfork:add-composer-pill', { detail: { pill } }));
          }
        })()`,
      );
      await sleep(350);
    }
  } else if (view === "ledger") {
    await evaluate(
      cdp,
      `(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Ledger');
        if (btn) btn.click();
      })()`,
    );
    await sleep(450);
  } else if (view === "workbench") {
    await evaluate(
      cdp,
      `(() => {
        let newTabBtn = document.querySelector('button[aria-label="New Tab"]');
        if (!newTabBtn) {
          const toggle = [...document.querySelectorAll('button')].find(b =>
            /workbench|split/i.test(b.getAttribute('aria-label') || b.getAttribute('title') || '')
          );
          if (toggle) toggle.click();
        }
      })()`,
    );
    await sleep(350);
    await evaluate(
      cdp,
      `(() => {
        const newTabBtn = document.querySelector('button[aria-label="New Tab"]');
        if (newTabBtn) newTabBtn.click();
      })()`,
    );
    await sleep(450);
  }
  await evaluate(cdp, `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
}

async function runFloorChecks(cdp) {
  return evaluate(
    cdp,
    `(() => {
      const imgs = [...document.querySelectorAll('img')];
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      const isVisibleInViewport = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      };
      const brokenImages = [];
      const deferredLazyImages = [];
      for (const img of imgs) {
        const rawSrc = img.getAttribute('src') || '';
        const visible = isVisibleInViewport(img);
        if (!rawSrc) {
          if (visible) brokenImages.push({ alt: img.alt || '', src: '', cls: (img.className || '').toString().slice(0, 48) });
          continue;
        }
        if (img.complete && img.naturalWidth === 0) {
          brokenImages.push({ alt: img.alt || '', src: rawSrc.slice(0, 80) });
        } else if (!img.complete) {
          if (img.loading === 'lazy' && !visible) {
            deferredLazyImages.push({ alt: img.alt || '' });
          } else if (visible) {
            brokenImages.push({ alt: img.alt || '', src: rawSrc.slice(0, 80), pendingVisible: true });
          }
        }
      }
      const overflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
      return {
        imageCount: imgs.length,
        brokenImages,
        deferredLazyCount: deferredLazyImages.length,
        horizontalOverflowPx: overflowPx,
        bodyTextLength: (document.body.innerText || '').trim().length,
        hasShell: Boolean(document.querySelector('[data-pf-shell]')),
        connMode: document.querySelector('[data-pf-shell]')?.getAttribute('data-conn-mode') || '',
        prefsInitError: window.__PF_QA_PREFS_ERROR__ || '',
        activeTheme: document.documentElement.dataset.theme || '',
        activeMode: document.documentElement.dataset.mode || '',
        hasGlass: document.documentElement.hasAttribute('data-pf-glass'),
      };
    })()`,
  );
}

function runVerveLint(verveBin, target, timeoutMs = 30_000) {
  const res = spawnSync(verveBin, ["lint", "--json", target], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  let parsed = null;
  const raw = (res.stdout || "").trim();
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { raw: raw.slice(0, 2000) };
    }
  }
  const stderr = res.stderr?.trim().slice(0, 1000) || "";
  return {
    target: path.isAbsolute(target) ? path.basename(target) : target,
    exitCode: res.status ?? -1,
    ok: res.status === 0,
    findingCount: Array.isArray(parsed) ? parsed.length : null,
    ...(parsed !== null ? { findings: parsed } : {}),
    ...(stderr ? { stderr } : {}),
  };
}

async function captureStaticDomSnapshot(cdp, outPath, width, height, secret) {
  const html = await evaluate(
    cdp,
    `(() => {
      const cssParts = [];
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) cssParts.push(rule.cssText);
        } catch {
          // Skip cross-origin sheets if any.
        }
      }
      const clone = document.documentElement.cloneNode(true);
      for (const el of clone.querySelectorAll('script, link[rel="stylesheet"], link[rel="modulepreload"]')) {
        el.remove();
      }
      const head = clone.querySelector('head') || document.createElement('head');
      const rootBg = getComputedStyle(document.documentElement).backgroundColor;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const bodyColor = getComputedStyle(document.body).color;
      const effectiveBg = bodyBg && bodyBg !== 'rgba(0, 0, 0, 0)' ? bodyBg : rootBg;
      const style = document.createElement('style');
      style.textContent = cssParts.join('\\n') + '\\nhtml, body { width: ${width}px; height: ${height}px; overflow: hidden; background-color: ' + effectiveBg + '; color: ' + bodyColor + '; }';
      head.appendChild(style);
      return '<!doctype html>' + clone.outerHTML;
    })()`,
  );
  fs.writeFileSync(outPath, redactSecrets(String(html), secret), "utf8");
  return outPath;
}

function shouldRunViewForCombo(view, theme, themeIdx, viewportIdx, totalViews) {
  // Primary dark solid 1440x900 captures the full view matrix; secondary solid light
  // includes chat, ledger, and workbench so light mode has full secondary-view coverage.
  if (themeIdx === 0 && viewportIdx === 0) return true;
  if (totalViews <= 2) return true;
  if (theme.style === "solid" && theme.mode === "light" && viewportIdx === 0) {
    return view === "chat" || view === "ledger" || view === "workbench";
  }
  return view === "chat" || view === "ledger";
}

export const LIVE_PROBE_PATH = "/api/v1/status";

export function resolveLiveProbeUrl(baseUrl) {
  return `${baseUrl.replace(/\/+$/, "")}${LIVE_PROBE_PATH}`;
}

export async function probeLiveDaemon(baseUrl, token) {
  const healthUrl = resolveLiveProbeUrl(baseUrl);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(healthUrl, { headers, signal: controller.signal });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `HTTP ${res.status} from ${redactSecrets(healthUrl, token)}`,
      };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: redactSecrets(err?.message || String(err), token),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node scripts/visual-qa.mjs [options]
  --mode <stress|live>        Capture synthetic stress fixture or live fkd (default: stress)
  --url <fkd-url>             Live fkd base URL (default: FKD_URL or http://127.0.0.1:4790)
  --token-env <VAR>           Env var holding live bearer token (never logged)
  --out <dir>                 Output directory for PNGs and manifest.json
  --views <csv>               Views to capture (stress: ${DEFAULT_STRESS_VIEWS})
  --themes <csv>              Themes id:mode:style (stress: ${DEFAULT_STRESS_THEMES})
  --viewports <csv>           Viewports WxH (stress: ${DEFAULT_STRESS_VIEWPORTS})
  --skip-build                Reuse existing apps/desktop/dist
  --skip-verve                Skip verve lint
  --allow-findings            Exit 0 even when floor checks or verve lint flag issues`);
    return;
  }

  const chromeBin = findChromeBinary();
  if (!chromeBin) throw new Error("No Chrome/Chromium binary found (set CHROME_BIN).");

  const verveBin = opts.skipVerve ? null : findVerveBinary();
  ensureBuilt(opts.skipBuild);

  const outDir = opts.out
    ? path.resolve(opts.out)
    : path.join(os.tmpdir(), `pitchfork-desktop-qa-${opts.mode}-${Date.now()}`);
  fs.mkdirSync(outDir, { recursive: true });

  const themes = parseThemes(
    opts.themes || (opts.mode === "stress" ? DEFAULT_STRESS_THEMES : DEFAULT_LIVE_THEMES),
  );
  const views = (opts.views || (opts.mode === "stress" ? DEFAULT_STRESS_VIEWS : DEFAULT_LIVE_VIEWS))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const viewports = parseViewports(
    opts.viewports || (opts.mode === "stress" ? DEFAULT_STRESS_VIEWPORTS : DEFAULT_LIVE_VIEWPORTS),
  );
  const liveToken = opts.tokenEnv ? (process.env[opts.tokenEnv] ?? "") : "";

  const { server, port } = await startStaticServer(distDir);
  const expectedOrigin = `http://127.0.0.1:${port}`;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-desktop-qa-chrome-"));
  const targetQuery = opts.mode === "stress" ? "?demo=1&fixture=stress" : "";
  const baseUrl = `${expectedOrigin}/${targetQuery}`;
  let liveCheck = null;

  if (opts.mode === "live") {
    liveCheck = await probeLiveDaemon(opts.url, liveToken);
    if (!liveCheck.ok) {
      server.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
      const manifest = {
        schemaVersion: 1,
        platform: "desktop",
        mode: opts.mode,
        capturedAt: new Date().toISOString(),
        outDir,
        target: redactSecrets(opts.url, liveToken),
        chromeBinary: chromeBin,
        verveBinary: verveBin,
        liveCheck,
        verveLint: null,
        totalCaptures: 0,
        failedCaptures: 0,
        overallOk: false,
        captures: [],
      };
      const manifestPath = path.join(outDir, "manifest.json");
      fs.writeFileSync(
        manifestPath,
        `${redactSecrets(JSON.stringify(manifest, null, 2), liveToken)}\n`,
      );
      console.error(`[qa:visual] FAIL live daemon unreachable: ${liveCheck.error}`);
      console.log(`[qa:visual] Wrote manifest: ${manifestPath}`);
      // Live health failure is always a hard error, never waived by --allow-findings.
      process.exitCode = 1;
      return;
    }
  }

  let chrome;
  const captures = [];
  const consoleErrors = [];
  const pageErrors = [];
  const verveResults = [];
  let verveLint = null;

  try {
    chrome = await launchChrome(chromeBin, profileDir);
    const { cdp } = chrome;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");

    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type === "error") {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
        consoleErrors.push(redactSecrets(text, liveToken).slice(0, 400));
      }
    });
    cdp.on("Runtime.exceptionThrown", (params) => {
      const desc =
        params.exceptionDetails?.exception?.description ||
        params.exceptionDetails?.text ||
        "Uncaught exception";
      pageErrors.push(redactSecrets(String(desc), liveToken).slice(0, 400));
    });

    for (let ti = 0; ti < themes.length; ti++) {
      const theme = themes[ti];
      const prefsPayload = {
        theme: theme.id,
        appearance: {
          mode: theme.mode,
          intensity: 0.75,
          glass: theme.style === "glass" ? 0.65 : 0,
          motion: 0,
        },
        serverUrl: opts.mode === "live" ? opts.url : "http://127.0.0.1:4790",
        token: opts.mode === "live" ? liveToken : "",
        benchSide: "right",
        defaultProvider: "",
        defaultModel: "",
        lastSeenSeq: 0,
        recentHosts: [],
      };

      const { identifier: initScriptId } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `if (window.location.origin === ${JSON.stringify(expectedOrigin)}) {
          try {
            for (let i = localStorage.length - 1; i >= 0; i--) {
              const k = localStorage.key(i);
              if (k && k.startsWith('pitchfork:draft')) localStorage.removeItem(k);
            }
            localStorage.setItem('pitchfork.desktop.prefs', ${JSON.stringify(JSON.stringify(prefsPayload))});
          } catch (err) {
            window.__PF_QA_PREFS_ERROR__ = String(err && err.message ? err.message : err);
            console.error('[qa:visual] Failed to seed prefs:', window.__PF_QA_PREFS_ERROR__);
          }
        }`,
      });

      for (let vi = 0; vi < viewports.length; vi++) {
        const vp = viewports[vi];
        const plannedViews = views.filter((v) =>
          shouldRunViewForCombo(v, theme, ti, vi, views.length),
        );
        if (plannedViews.length === 0) continue;

        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: vp.width,
          height: vp.height,
          deviceScaleFactor: 2,
          mobile: false,
        });

        const errBefore = consoleErrors.length;
        const pageErrBefore = pageErrors.length;
        await cdp.send("Page.navigate", { url: baseUrl });
        await waitForAppReady(cdp);

        for (const view of plannedViews) {
          await prepareView(cdp, view);
          const floor = await runFloorChecks(cdp);
          const fileName = `desktop-${opts.mode}-${theme.key}-${vp.key}-${view}.png`;
          const filePath = path.join(outDir, fileName);
          const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
          fs.writeFileSync(filePath, Buffer.from(shot.data, "base64"));

          const viewConsoleErrors = consoleErrors.slice(errBefore);
          const viewPageErrors = pageErrors.slice(pageErrBefore);
          const liveConnOk = opts.mode !== "live" || floor.connMode === "live";
          const ok =
            floor.hasShell &&
            !floor.prefsInitError &&
            liveConnOk &&
            floor.brokenImages.length === 0 &&
            floor.horizontalOverflowPx <= 1 &&
            viewConsoleErrors.length === 0 &&
            viewPageErrors.length === 0;

          captures.push({
            file: fileName,
            path: filePath,
            mode: opts.mode,
            theme: theme.id,
            appearance: theme.mode,
            style: theme.style,
            viewport: vp.key,
            view,
            ok,
            floor,
            consoleErrors: viewConsoleErrors,
            pageErrors: viewPageErrors,
          });
          console.log(
            `[qa:visual] ${ok ? "PASS" : "FAIL"} ${fileName} (conn=${floor.connMode || "?"}, imgs=${floor.imageCount}, broken=${floor.brokenImages.length}, lazy=${floor.deferredLazyCount ?? 0}, overflow=${floor.horizontalOverflowPx}px)`,
          );

          // Run `verve lint --json` on rendered static DOM snapshots of primary solid dark/light chat/ledger views.
          if (
            verveBin &&
            theme.style === "solid" &&
            vp.width >= 1200 &&
            (view === "chat" || view === "ledger")
          ) {
            const snapName = `verve-snapshot-${opts.mode}-${theme.key}-${vp.key}-${view}.html`;
            const snapPath = path.join(outDir, snapName);
            await captureStaticDomSnapshot(cdp, snapPath, vp.width, vp.height, liveToken);
            const lintOut = runVerveLint(verveBin, snapPath, 20_000);
            verveResults.push({
              view,
              theme: theme.key,
              viewport: vp.key,
              ...lintOut,
            });
            console.log(
              `[qa:visual] verve lint (${theme.key} ${view}): exit=${lintOut.exitCode} findings=${lintOut.findingCount ?? "n/a"}`,
            );
          }
        }
      }

      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: initScriptId });
    }

    if (verveResults.length > 0) {
      const totalFindings = verveResults.reduce((acc, r) => acc + (r.findingCount ?? 0), 0);
      verveLint = {
        ok: verveResults.every((r) => r.ok),
        totalFindings,
        runs: verveResults,
      };
    } else if (!opts.skipVerve && !verveBin) {
      console.log("[qa:visual] verve not found on PATH; skipping verve lint.");
    }
  } finally {
    chrome?.cdp?.close();
    chrome?.proc?.kill("SIGKILL");
    server.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }

  const failedCaptures = captures.filter((c) => !c.ok);
  const liveConnFailed =
    opts.mode === "live" &&
    ((liveCheck !== null && !liveCheck.ok) || captures.some((c) => c.floor.connMode !== "live"));
  const overallOk =
    captures.length > 0 &&
    failedCaptures.length === 0 &&
    !liveConnFailed &&
    (liveCheck === null || liveCheck.ok) &&
    (verveLint === null || verveLint.ok);

  const manifest = {
    schemaVersion: 1,
    platform: "desktop",
    mode: opts.mode,
    capturedAt: new Date().toISOString(),
    outDir,
    target: opts.mode === "stress" ? "demo:stress" : redactSecrets(opts.url, liveToken),
    chromeBinary: chromeBin,
    verveBinary: verveBin,
    liveCheck,
    verveLint,
    totalCaptures: captures.length,
    failedCaptures: failedCaptures.length,
    overallOk,
    captures,
  };

  const manifestPath = path.join(outDir, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    `${redactSecrets(JSON.stringify(manifest, null, 2), liveToken)}\n`,
  );
  console.log(`[qa:visual] Wrote manifest: ${manifestPath}`);

  if (liveConnFailed || (!overallOk && !opts.allowFindings)) {
    process.exitCode = 1;
  }
}

function safeRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  safeRealpath(process.argv[1]) === safeRealpath(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    console.error("[qa:visual] ERROR:", err?.message || err);
    process.exit(1);
  });
}
