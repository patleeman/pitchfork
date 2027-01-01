import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import reactPlugin from "@vitejs/plugin-react";
import { build as viteBuild } from "vite";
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CHROME_BIN = findChrome();

describe.skipIf(!CHROME_BIN)("Mounted Mermaid integration (real DOMPurify + Tiptap + Wiki)", () => {
  let tmpDir = "";
  let profileDir = "";
  let server: http.Server | null = null;
  let chrome: ReturnType<typeof spawn> | null = null;
  let cdp: MiniCdp | null = null;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-mmd-int-"));
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-mmd-int-chrome-"));
    const outDir = path.join(tmpDir, "dist");
    const entryPath = path.join(tmpDir, "entry.tsx");
    const htmlPath = path.join(tmpDir, "index.html");
    const desktopRoot = path.resolve(import.meta.dirname, "..");

    fs.writeFileSync(
      entryPath,
      `
import React from "react";
import { createRoot } from "react-dom/client";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { MermaidBlock } from ${JSON.stringify(path.join(desktopRoot, "src/components/MermaidBlockNode.tsx"))};
import { renderMarkdown } from ${JSON.stringify(path.join(desktopRoot, "src/lib/markdown.ts"))};
import { serializeToMarkdown } from ${JSON.stringify(path.join(desktopRoot, "src/tabs/PageTab.tsx"))};
import { WikiView } from ${JSON.stringify(path.join(desktopRoot, "src/tabs/WikiTab.tsx"))};
import { FkdClient } from ${JSON.stringify(path.join(desktopRoot, "src/lib/api.ts"))};
import { setClient } from ${JSON.stringify(path.join(desktopRoot, "src/lib/app/state.ts"))};

const WIKI_NODES = {
  "/a.md": {
    path: "/a.md",
    title: "Node A",
    summary: "First diagram node",
    raw: "---\\ntitle: Node A\\n---\\n# Node A\\n\\n\`\`\`mermaid\\nflowchart LR\\n  A1[\\"Start A\\"] --> A2[\\"End A\\"]\\n\`\`\`\\n",
    frontmatter: { title: "Node A", summary: "First diagram node" },
  },
  "/b.md": {
    path: "/b.md",
    title: "Node B",
    summary: "Second diagram node",
    raw: "---\\ntitle: Node B\\n---\\n# Node B\\n\\n\`\`\`mermaid\\nflowchart LR\\n  B1[\\"Start B\\"] --> B2[\\"End B\\"]\\n\`\`\`\\n",
    frontmatter: { title: "Node B", summary: "Second diagram node" },
  },
};

const client = new FkdClient({
  baseUrl: "http://127.0.0.1:1",
  token: "",
  transport: {
    async request(req) {
      const u = new URL(req.url);
      if (u.pathname === "/api/v1/wiki/tree") {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            wikiCommit: "abc",
            entries: [
              { path: "/a.md", title: "Node A", summary: "First", isDirectory: false },
              { path: "/b.md", title: "Node B", summary: "Second", isDirectory: false },
            ],
          }),
        };
      }
      if (u.pathname === "/api/v1/wiki/usage") {
        return { status: 200, headers: {}, body: JSON.stringify({ count: 0, rows: [] }) };
      }
      if (u.pathname === "/api/v1/wiki/node") {
        const wp = u.searchParams.get("path") || "/a.md";
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ node: WIKI_NODES[wp] || WIKI_NODES["/a.md"] }),
        };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
    },
  },
});
setClient(client);

function Harness() {
  const editor = useEditor({
    extensions: [
      StarterKit.configure({ link: false }),
      TaskList,
      TaskItem.configure({ nested: true }),
      MermaidBlock,
    ],
    content: "",
  });
  React.useEffect(() => {
    window.__mmd = {
      renderMarkdown,
      serializeToMarkdown,
      editor,
      loadHtml: (html) => editor?.commands.setContent(html, { emitUpdate: false }),
      serialize: () => (editor ? serializeToMarkdown(editor.view.dom) : ""),
      setMode: (m) => { document.documentElement.dataset.mode = m; },
    };
  }, [editor]);
  return (
    <div>
      <div id="page-wrap" className="pf-tiptap">
        <EditorContent editor={editor} />
      </div>
      <div id="wiki-wrap">
        <WikiView initialPath="/a.md" />
      </div>
    </div>
  );
}

document.documentElement.dataset.mode = "dark";
createRoot(document.getElementById("root")).render(<Harness />);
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
            "@tiptap/react": path.join(desktopRoot, "node_modules/@tiptap/react"),
            "@tiptap/starter-kit": path.join(desktopRoot, "node_modules/@tiptap/starter-kit"),
            "@tiptap/extension-task-list": path.join(
              desktopRoot,
              "node_modules/@tiptap/extension-task-list",
            ),
            "@tiptap/extension-task-item": path.join(
              desktopRoot,
              "node_modules/@tiptap/extension-task-item",
            ),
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

    server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0] ?? "/";
      const target = path.join(outDir, reqPath === "/" ? "index.html" : reqPath);
      if (!fs.existsSync(target)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": target.endsWith(".js")
          ? "application/javascript"
          : "text/html; charset=utf-8",
      });
      fs.createReadStream(target).pipe(res);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const debugPort = 19500 + Math.floor(Math.random() * 800);
    chrome = spawn(
      CHROME_BIN!,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--disable-dev-shm-usage",
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    let wsUrl = "";
    for (let i = 0; i < 60; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, {
          method: "PUT",
        });
        const data = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (data.webSocketDebuggerUrl) {
          wsUrl = data.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await sleep(100);
    }
    if (!wsUrl) throw new Error("Timed out waiting for headless Chrome");

    cdp = new MiniCdp(wsUrl);
    await cdp.ready();
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });

    for (let i = 0; i < 60; i++) {
      const ok = await cdp.evalJs<boolean>(
        `Boolean(window.__mmd?.editor && document.querySelector('#wiki-wrap .md-mermaid svg'))`,
      );
      if (ok) break;
      await sleep(150);
    }
  }, 60_000);

  afterAll(async () => {
    cdp?.close();
    chrome?.kill("SIGTERM");
    await sleep(250);
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore lingering Chrome lockfiles
    }
  });

  it("sanitizes Mermaid with real DOMPurify, replaces SVG on theme flip, edits inline without stray SVG, saves while open, and round-trips inside ordered/bullet/task lists", async () => {
    const res = await cdp!.evalJs<{
      hasScript: boolean;
      svgCount: number;
      modeAfterFlip: string;
      svgReplacedOnThemeFlip: boolean;
      hasStraySvgInEdit: boolean;
      savedWhileEditing: string;
      listRoundTrip: string;
      reloadedOrderedNestedInLi: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const mustFind = (el, selector, label) => {
        const found = el.querySelector(selector);
        if (!found) throw new Error('Missing element: ' + label);
        return found;
      };
      const md = [
        'Intro <script>window.__xss=1</script>',
        '',
        '\`\`\`mermaid',
        'flowchart LR',
        '  A["Tier 0\\\\n<silent/>"] --> B["Tier 1 ::next{btw}"]',
        '\`\`\`',
        '',
        '- List item',
        '  \`\`\`mermaid',
        '  flowchart TD',
        '    L1["One"] --> L2["Two"]',
        '  \`\`\`',
        '',
        '1. Ordered item',
        '   \`\`\`mermaid',
        '   flowchart LR',
        '     O1["First"] --> O2["Second"]',
        '   \`\`\`',
        '',
        '- [x] Task item',
        '  \`\`\`mermaid',
        '  flowchart LR',
        '    T1["Check"] --> T2["Pass"]',
        '  \`\`\`',
      ].join('\\n');

      const html = window.__mmd.renderMarkdown(md);
      window.__mmd.loadHtml(html);
      window.__mmd.editor.chain().insertContentAt(
        window.__mmd.editor.state.doc.content.size,
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: true },
              content: [
                { type: 'paragraph', content: [{ type: 'text', text: 'Tiptap task' }] },
                {
                  type: 'mermaidBlock',
                  attrs: { code: 'flowchart LR' + String.fromCharCode(10) + '  TT1["Task"] --> TT2["Done"]' },
                },
              ],
            },
          ],
        },
      ).run();

      const waitFor = async (pred, label, timeoutMs = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (pred()) return;
          await wait(50);
        }
        throw new Error('Timed out waiting for: ' + (typeof label === 'function' ? label() : label));
      };

      await waitFor(
        () => document.querySelectorAll('#page-wrap .md-mermaid svg').length === 5,
        () =>
          'all 5 mermaid SVGs (got ' +
          document.querySelectorAll('#page-wrap .md-mermaid svg').length +
          ' svgs / ' +
          document.querySelectorAll('#page-wrap .md-mermaid').length +
          ' blocks; text=' +
          (document.getElementById('page-wrap')?.innerText || '').slice(0, 300) +
          ')',
      );

      const firstBlock = mustFind(document, '#page-wrap .md-mermaid', 'first mermaid block');
      const svgCount = document.querySelectorAll('#page-wrap .md-mermaid svg').length;
      const darkSvgHtml = mustFind(firstBlock, 'svg', 'dark svg').outerHTML;

      // Switch to light mode -> verify BOTH data-mode AND replacement SVG changed.
      window.__mmd.setMode('light');
      await waitFor(
        () => {
          const svg = firstBlock.querySelector('svg');
          return firstBlock.dataset?.mode === 'light' && svg && svg.outerHTML !== darkSvgHtml;
        },
        'light replacement SVG',
      );
      const modeAfterFlip = firstBlock.dataset?.mode || '';
      const lightSvgHtml = mustFind(firstBlock, 'svg', 'light svg').outerHTML;

      // Enter inline edit mode on the first block and confirm zero stray SVG leaks.
      const editBtn = mustFind(firstBlock, '[data-mermaid-action="edit"]', 'edit button');
      editBtn.click();
      await waitFor(() => Boolean(firstBlock.querySelector('textarea')), 'inline editor textarea');
      const hasStraySvgInEdit = Boolean(firstBlock.querySelector('svg'));

      // Update textarea value and save while inline editor is still open.
      const ta = mustFind(firstBlock, 'textarea', 'inline editor textarea');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'flowchart LR\\n  Edited["Updated"] --> Done["Saved"]');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await waitFor(
        () => window.__mmd.serialize().includes('Edited["Updated"] --> Done["Saved"]'),
        'updated mermaid source reflected in DOM while editing',
      );
      const savedWhileEditing = window.__mmd.serialize();

      // Finish edit and verify full save -> reload round-trip keeps ordered list nesting.
      mustFind(firstBlock, '[data-mermaid-action="done"]', 'done button').click();
      await waitFor(
        () => Boolean(firstBlock.querySelector('svg')?.textContent?.includes('Updated')),
        're-rendered edited SVG',
      );
      const listRoundTrip = window.__mmd.serialize();
      const reloadedHtml = window.__mmd.renderMarkdown(listRoundTrip);
      const doc = new DOMParser().parseFromString(reloadedHtml, 'text/html');
      const reloadedOrderedNestedInLi = Boolean(doc.querySelector('ol > li .md-mermaid'));

      return {
        hasScript: Boolean(window.__xss) || html.includes('<script'),
        svgCount,
        modeAfterFlip,
        svgReplacedOnThemeFlip: darkSvgHtml !== lightSvgHtml,
        hasStraySvgInEdit,
        savedWhileEditing,
        listRoundTrip,
        reloadedOrderedNestedInLi,
      };
    })()`);

    expect(res.hasScript).toBe(false);
    expect(res.svgCount).toBe(5);
    expect(res.modeAfterFlip).toBe("light");
    expect(res.svgReplacedOnThemeFlip).toBe(true);
    expect(res.hasStraySvgInEdit).toBe(false);
    expect(res.savedWhileEditing).toContain(
      '```mermaid\nflowchart LR\n  Edited["Updated"] --> Done["Saved"]\n```',
    );
    expect(res.listRoundTrip).toContain(
      '- List item\n  ```mermaid\n  flowchart TD\n    L1["One"] --> L2["Two"]\n  ```',
    );
    expect(res.listRoundTrip).toContain(
      '1. Ordered item\n   ```mermaid\n   flowchart LR\n     O1["First"] --> O2["Second"]\n   ```',
    );
    expect(res.listRoundTrip).toContain(
      '- Task item\n  ```mermaid\n  flowchart LR\n    T1["Check"] --> T2["Pass"]\n  ```',
    );
    expect(res.listRoundTrip).toContain(
      '- [x] Tiptap task\n  ```mermaid\n  flowchart LR\n    TT1["Task"] --> TT2["Done"]\n  ```',
    );
    expect(res.reloadedOrderedNestedInLi).toBe(true);
  }, 30_000);

  it("hydrates Wiki diagrams on initial load, replaces SVG on theme switch, Edit->Cancel, and node navigation", async () => {
    const res = await cdp!.evalJs<{
      initialMode: string;
      initialText: string;
      flippedMode: string;
      svgReplacedOnThemeFlip: boolean;
      rehydratedAfterCancel: boolean;
      nodeBText: string;
      nodeBHasSvg: boolean;
    }>(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const waitFor = async (pred, label, timeoutMs = 4000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (pred()) return;
          await wait(50);
        }
        throw new Error('Timed out waiting for: ' + label);
      };
      const mustFind = (el, selector, label) => {
        const found = el.querySelector(selector);
        if (!found) throw new Error('Missing element: ' + label);
        return found;
      };
      window.__mmd.setMode('dark');
      await waitFor(
        () => {
          const el = document.querySelector('#wiki-wrap .md-mermaid');
          return el?.dataset?.mode === 'dark' && Boolean(el.querySelector('svg'));
        },
        'wiki dark mermaid SVG',
      );
      const initialEl = mustFind(document, '#wiki-wrap .md-mermaid', 'initial wiki mermaid');
      const initialMode = initialEl.dataset?.mode || '';
      const initialText = initialEl.textContent || '';
      const darkSvgHtml = mustFind(initialEl, 'svg', 'wiki dark svg').outerHTML;

      window.__mmd.setMode('light');
      await waitFor(
        () => {
          const el = document.querySelector('#wiki-wrap .md-mermaid');
          const svg = el?.querySelector('svg');
          return el?.dataset?.mode === 'light' && Boolean(svg) && svg.outerHTML !== darkSvgHtml;
        },
        'wiki light replacement SVG',
      );
      const flippedEl = mustFind(document, '#wiki-wrap .md-mermaid', 'flipped wiki mermaid');
      const flippedMode = flippedEl.dataset?.mode || '';
      const lightSvgHtml = mustFind(flippedEl, 'svg', 'wiki light svg').outerHTML;

      // Enter Edit mode and cancel back to Read mode -> must re-hydrate.
      const editBtn = [...document.querySelectorAll('#wiki-wrap button')].find(b => b.textContent?.trim() === 'Edit');
      if (!editBtn) throw new Error('Missing wiki Edit button');
      editBtn.click();
      await waitFor(
        () => Boolean(document.querySelector('#wiki-wrap button[aria-label="Cancel edit"]')),
        'wiki edit mode',
      );
      const cancelBtn = mustFind(document, '#wiki-wrap button[aria-label="Cancel edit"]', 'wiki Cancel edit button');
      cancelBtn.click();
      await waitFor(
        () => Boolean(document.querySelector('#wiki-wrap .md-mermaid svg')),
        'wiki re-hydrated mermaid SVG after cancel',
      );
      const rehydratedAfterCancel = Boolean(document.querySelector('#wiki-wrap .md-mermaid svg'));

      // Navigate to Node B (different wiki node, also with Mermaid).
      const nodeBBtn = mustFind(document, '#wiki-wrap button[data-wiki-file-row="/b.md"]', 'node B button');
      nodeBBtn.click();
      await waitFor(
        () => {
          const el = document.querySelector('#wiki-wrap .md-mermaid');
          return Boolean(el?.querySelector('svg')) && Boolean(el?.textContent?.includes('Start B'));
        },
        'wiki node B mermaid SVG',
      );
      const nodeBEl = mustFind(document, '#wiki-wrap .md-mermaid', 'node B mermaid');
      return {
        initialMode,
        initialText,
        flippedMode,
        svgReplacedOnThemeFlip: darkSvgHtml !== lightSvgHtml,
        rehydratedAfterCancel,
        nodeBText: nodeBEl.textContent || '',
        nodeBHasSvg: Boolean(nodeBEl.querySelector('svg')),
      };
    })()`);

    expect(res.initialMode).toBe("dark");
    expect(res.initialText).toContain("Start A");
    expect(res.flippedMode).toBe("light");
    expect(res.svgReplacedOnThemeFlip).toBe(true);
    expect(res.rehydratedAfterCancel).toBe(true);
    expect(res.nodeBHasSvg).toBe(true);
    expect(res.nodeBText).toContain("Start B");
  }, 30_000);
});
