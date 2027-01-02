import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import reactPlugin from "@vitejs/plugin-react";
import { build as viteBuild } from "vite";
import { describe, expect, it } from "vitest";

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const CHROME_BIN = findChromeBinary();

describe.skipIf(!CHROME_BIN)("ToolTreeNodeRow inline navigation clicks", () => {
  it("opens the Wiki tab on inline Open click and the Thread tab on Open in Tab click", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-tt-nav-"));
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-tt-nav-chrome-"));
    const outDir = path.join(tmpDir, "dist");
    const entryPath = path.join(tmpDir, "entry.tsx");
    const htmlPath = path.join(tmpDir, "index.html");
    const desktopRoot = path.resolve(import.meta.dirname, "..");
    const toolTreePath = path.join(desktopRoot, "src/components/transcript/ToolTree.tsx");
    const appPath = path.join(desktopRoot, "src/lib/app.ts");

    fs.writeFileSync(
      entryPath,
      `
import React from "react";
import { createRoot } from "react-dom/client";
import { ToolTreeNodeRow } from ${JSON.stringify(toolTreePath)};
import { data, ui } from ${JSON.stringify(appPath)};

data.set({
  threads: {
    thr_nav_worker: {
      id: "thr_nav_worker",
      title: "Nav Worker",
      goal: "Verify tab navigation",
      role: "worker",
      status: "landed",
      parentId: "main",
      provider: "mock",
      host: "local",
      createdAt: "2027-01-02T14:00:00.000Z",
      updatedAt: "2027-01-02T14:01:00.000Z",
    },
  },
});
ui.set({ tabs: [], activeTab: null });

(window as unknown as Record<string, unknown>).__readUi = () => ui.get();

createRoot(document.getElementById("root")!).render(
  <div>
    <ToolTreeNodeRow
      node={{
        id: "n_wiki",
        name: "wiki_propose",
        input: { path: "/projects/pitchfork/desktop.md" },
        status: "success",
        wikiPath: "/projects/pitchfork/desktop.md",
        gitCommit: "abcdef123456",
      }}
      depth={0}
      visitedIds={new Set()}
    />
    <ToolTreeNodeRow
      node={{
        id: "n_fork",
        name: "thread_fork",
        input: { title: "Nav Worker", role: "worker" },
        status: "success",
        threadId: "thr_nav_worker",
        role: "worker",
      }}
      depth={0}
      visitedIds={new Set()}
    />
  </div>,
);
`,
    );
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
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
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
          lib: { entry: entryPath, formats: ["es"], fileName: () => "bundle.js" },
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
          const parsed = Number.parseInt(
            fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0]?.trim() ?? "",
            10,
          );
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
      const loaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          onLoadFired = null;
          reject(new Error(`Timed out waiting for load on ${pageUrl}`));
        }, 10_000);
        onLoadFired = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      await send("Page.navigate", { url: pageUrl });
      await loaded;

      const evalRes = await send("Runtime.evaluate", {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const waitFor = async (sel) => {
            for (let i = 0; i < 60; i++) {
              const el = document.querySelector(sel);
              if (el) return el;
              await new Promise((r) => setTimeout(r, 25));
            }
            return null;
          };
          const wikiBtn = await waitFor('[data-wiki-inline-open]');
          const workerBtn = await waitFor('[data-open-worker-tab]');
          if (!wikiBtn || !workerBtn) return { error: 'missing buttons' };
          wikiBtn.click();
          const afterWiki = window.__readUi().tabs.map((t) => ({ kind: t.kind, ref: t.ref }));
          const activeAfterWiki = window.__readUi().activeTab;
          workerBtn.click();
          const afterWorker = window.__readUi().tabs.map((t) => ({ kind: t.kind, ref: t.ref }));
          const activeAfterWorker = window.__readUi().activeTab;
          const activeTab = window.__readUi().tabs.find((t) => t.id === activeAfterWorker);
          return {
            afterWiki,
            activeAfterWiki: Boolean(activeAfterWiki),
            afterWorker,
            activeKind: activeTab?.kind,
            activeRef: activeTab?.ref,
          };
        })()`,
      });

      expect(errors).toEqual([]);
      const payload = evalRes.result as
        | { result?: { value?: Record<string, unknown> } }
        | undefined;
      expect(payload?.result?.value).toEqual({
        afterWiki: [{ kind: "wiki", ref: "/projects/pitchfork/desktop.md" }],
        activeAfterWiki: true,
        afterWorker: [
          { kind: "wiki", ref: "/projects/pitchfork/desktop.md" },
          { kind: "thread", ref: "thr_nav_worker" },
        ],
        activeKind: "thread",
        activeRef: "thr_nav_worker",
      });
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
  }, 20_000);
});
