import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  extensionStatusMeta,
  isApprovalRequiredError,
} from "../src/components/ExtensionsSettingsSection";
import { FkdClient, FkdError } from "../src/lib/api";
import { buildSandboxedPanelSrcDoc, STRICT_PANEL_CSP } from "../src/lib/extension-panel-csp";
import type { RawRequest, Transport } from "../src/lib/transport";
import type { ExtensionManifest } from "../src/lib/types";

function makeStubTransport(
  handler: (req: RawRequest) => { status: number; body: string; contentType?: string },
): { transport: Transport; requests: RawRequest[] } {
  const requests: RawRequest[] = [];
  return {
    requests,
    transport: {
      async request(req) {
        requests.push(req);
        const out = handler(req);
        return {
          status: out.status,
          body: out.body,
          contentType: out.contentType ?? "application/json",
        };
      },
    },
  };
}

describe("extension management API wiring", () => {
  it("calls enable/disable/approve/reload routes and preserves HTTP 409 escalation details", async () => {
    const { transport, requests } = makeStubTransport((req) => {
      if (req.url.endsWith("/api/v1/extensions")) {
        return {
          status: 200,
          body: JSON.stringify({
            registryOk: true,
            extensions: [
              {
                id: "ops-status-view",
                name: "Ops Status View",
                version: "1.0.0",
                description: "Status view",
                source: "user",
                loaded: true,
                enabled: true,
                approved: true,
                views: [],
                commands: [],
                tools: [],
              },
            ],
          }),
        };
      }
      if (req.url.endsWith("/enable")) {
        return {
          status: 409,
          body: JSON.stringify({
            ok: false,
            id: "release-notes",
            enabled: true,
            approved: false,
            loaded: false,
            reason: "unapproved",
          }),
        };
      }
      if (req.url.endsWith("/approve")) {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            id: "release-notes",
            enabled: true,
            approved: true,
            approvedCapabilities: ["tools:mcp", "network:outbound"],
            escalatedCapabilities: [],
            loaded: true,
          }),
        };
      }
      if (req.url.endsWith("/disable")) {
        return {
          status: 200,
          body: JSON.stringify({
            ok: true,
            id: "ops-status-view",
            enabled: false,
            approved: true,
            unloaded: true,
          }),
        };
      }
      return { status: 200, body: JSON.stringify({ loaded: [], unloaded: [], errors: [] }) };
    });

    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      token: "tok-ext-test",
      transport,
    });

    const snap = await client.extensionsSnapshot();
    expect(snap.registryOk).toBe(true);
    expect(snap.extensions).toHaveLength(1);

    let caught: unknown;
    try {
      await client.enableExtension("release-notes");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FkdError);
    expect((caught as FkdError).status).toBe(409);
    expect((caught as FkdError).body.reason).toBe("unapproved");

    const approved = await client.approveExtension("release-notes", [
      "tools:mcp",
      "network:outbound",
    ]);
    expect(approved.approved).toBe(true);
    expect(approved.loaded).toBe(true);
    const approveReq = requests.find((r) => r.url.endsWith("/approve"));
    expect(JSON.parse(String(approveReq?.body))).toEqual({
      capabilities: ["tools:mcp", "network:outbound"],
    });

    const disabled = await client.disableExtension("ops-status-view");
    expect(disabled.enabled).toBe(false);
    expect(disabled.unloaded).toBe(true);

    await client.reloadExtensions();
    expect(requests.some((r) => r.url.endsWith("/api/v1/extensions/reload"))).toBe(true);
  });

  it("fetches Tier-B panel HTML using Bearer auth header and never leaks token in URL", async () => {
    const { transport, requests } = makeStubTransport(() => ({
      status: 200,
      body: "<html><body><h1>Panel</h1></body></html>",
      contentType: "text/html; charset=utf-8",
    }));
    const client = new FkdClient({
      baseUrl: "https://remote.example:4790",
      token: "super-secret-token",
      transport,
    });

    const html = await client.extensionPanelHtml("metrics-panel", "metrics");
    expect(html).toContain("<h1>Panel</h1>");
    const req = requests[0]!;
    expect(req.url).toBe(
      "https://remote.example:4790/api/v1/extensions/metrics-panel/panels/metrics",
    );
    expect(req.url).not.toContain("super-secret-token");
    expect(req.headers).toContainEqual(["Authorization", "Bearer super-secret-token"]);
  });

  it("derives CVD-safe status labels for every extension lifecycle state", () => {
    const base: ExtensionManifest = {
      id: "x",
      name: "X",
      version: "1.0.0",
      description: "",
      views: [],
      commands: [],
      tools: [],
      source: "user",
      enabled: true,
      approved: true,
      loaded: true,
      status: "loaded",
    };

    expect(extensionStatusMeta(base).label).toBe("Active");
    expect(extensionStatusMeta({ ...base, enabled: false, loaded: false }).label).toBe("Disabled");
    expect(extensionStatusMeta({ ...base, approved: false, loaded: false }).needsApproval).toBe(
      true,
    );
    expect(
      extensionStatusMeta({
        ...base,
        status: "escalation",
        escalatedCapabilities: ["network:outbound"],
      }).isEscalation,
    ).toBe(true);
    expect(extensionStatusMeta({ ...base, status: "error", loadError: "boom" }).label).toBe(
      "Error",
    );
  });

  it("keeps Tier-B Web Panel iframe strictly sandboxed with NO allow-same-origin", () => {
    const panelSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/tabs/ExtensionPanelTab.tsx"),
      "utf8",
    );
    expect(panelSrc).toContain('sandbox="allow-scripts"');
    expect(panelSrc).toContain('referrerPolicy="no-referrer"');
    expect(panelSrc).toContain("buildSandboxedPanelSrcDoc");
    expect(panelSrc).toContain("AbortController");
    expect(panelSrc).not.toContain("allow-same-origin");
    // Must fetch HTML via authenticated client, never bare iframe src URL.
    expect(panelSrc).not.toMatch(/<iframe[^>]*\ssrc=/);
  });

  it("distinguishes generic HTTP 409 conflicts from approval/escalation 409 responses", () => {
    expect(
      isApprovalRequiredError(
        new FkdError("Unapproved", 409, "POST /enable", { reason: "unapproved" }),
      ),
    ).toBe(true);
    expect(
      isApprovalRequiredError(
        new FkdError("Escalated", 409, "POST /enable", {
          escalatedCapabilities: ["network:outbound"],
        }),
      ),
    ).toBe(true);
    expect(
      isApprovalRequiredError(
        new FkdError("Needs review", 409, "POST /enable", { requiresApproval: true }),
      ),
    ).toBe(true);
    expect(
      isApprovalRequiredError(
        new FkdError("Registry locked", 409, "POST /enable", { error: "Registry locked" }),
      ),
    ).toBe(false);
    expect(isApprovalRequiredError(new Error("boom"))).toBe(false);
  });

  it("inserts strict CSP meta FIRST in <head> and strips attacker CSP/<base> tags using real Chromium DOMParser", async () => {
    const chromeBin = [
      process.env.CHROME_BIN,
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ].find((p): p is string => Boolean(p && fs.existsSync(p)));
    expect(chromeBin).toBeDefined();

    // Bundle extension-panel-csp.ts into an inline IIFE script via esbuild/vite or direct TS strip:
    // Use vite build's existing helper or run the compiled module function directly in real Chromium.
    const { build } = await import("vite");
    const built = await build({
      configFile: false,
      logLevel: "silent",
      build: {
        write: false,
        lib: {
          entry: path.resolve(import.meta.dirname, "../src/lib/extension-panel-csp.ts"),
          name: "PanelCsp",
          formats: ["iife"],
        },
      },
    });
    const outputs = Array.isArray(built) ? built : [built];
    const firstOut = outputs[0] as { output: Array<{ type: string; code?: string }> };
    const iifeCode = firstOut.output.find((c) => c.type === "chunk" && c.code)?.code ?? "";
    expect(iifeCode.length).toBeGreaterThan(100);

    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-csp-test-"));
    const cdpPort = 9500 + Math.floor(Math.random() * 350);
    const chrome = spawn(
      chromeBin!,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-background-networking",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );

    let ws: WebSocket | null = null;
    try {
      let targets: Array<{ type: string; webSocketDebuggerUrl?: string }> = [];
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (res.ok) {
            targets = (await res.json()) as typeof targets;
            if (targets.length > 0) break;
          }
        } catch {
          // retry until ready
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const wsUrl = targets.find((t) => t.type === "page")?.webSocketDebuggerUrl;
      expect(wsUrl).toBeTruthy();

      ws = new WebSocket(wsUrl!);
      await new Promise<void>((resolve, reject) => {
        ws!.addEventListener("open", () => resolve());
        ws!.addEventListener("error", (e) => reject(e));
      });

      const evalExpr = (expression: string) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = Math.floor(Math.random() * 1e9);
          const onMsg = (ev: MessageEvent) => {
            const msg = JSON.parse(String(ev.data)) as {
              id?: number;
              result?: { result?: { value?: Record<string, unknown> } };
              error?: { message?: string };
            };
            if (msg.id !== id) return;
            ws!.removeEventListener("message", onMsg);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result?.result?.value ?? {});
          };
          ws!.addEventListener("message", onMsg);
          ws!.send(
            JSON.stringify({
              id,
              method: "Runtime.evaluate",
              params: { expression, returnByValue: true },
            }),
          );
        });

      const report = await evalExpr(`(() => {
        ${iifeCode}
        const cases = [
          {
            name: "early-script-and-attacker-csp",
            html: '<script>window.__early = 1;</script><meta http-equiv="Content-Security-Policy" content="default-src *"><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example/"><h1>Panel</h1>',
          },
          {
            name: "missing-head-fragment",
            html: '<img src="https://evil.example/x.png"><script>window.__x = 1;</script>',
          },
          {
            name: "malformed-nested-head",
            html: '<!doctype html><html><meta http-equiv="content-security-policy" content="script-src *"><head><script>window.__m = 1;</script></head><body>ok</body></html>',
          },
        ];
        const results = cases.map((c) => {
          const srcDoc = PanelCsp.buildSandboxedPanelSrcDoc(c.html, {
            title: "Metrics",
            themeVars: {
              "--orbit-bg": "#111111",
              "--orbit-accent": "red;}</style><script>alert(2)</script>",
            },
          });
          const checkDoc = new DOMParser().parseFromString(srcDoc, "text/html");
          const metas = Array.from(checkDoc.querySelectorAll("meta[http-equiv]"));
          const cspMetas = metas.filter((m) => (m.getAttribute("http-equiv") || "").toLowerCase() === "content-security-policy");
          const refreshMetas = metas.filter((m) => (m.getAttribute("http-equiv") || "").toLowerCase() === "refresh");
          const firstHeadChild = checkDoc.head?.firstElementChild;
          return {
            name: c.name,
            firstTag: firstHeadChild?.tagName.toLowerCase(),
            firstEquiv: firstHeadChild?.getAttribute("http-equiv"),
            firstContent: firstHeadChild?.getAttribute("content"),
            cspCount: cspMetas.length,
            refreshCount: refreshMetas.length,
            baseCount: checkDoc.querySelectorAll("base").length,
            hasBgVar: srcDoc.includes("--orbit-bg: #111111;"),
            hasBreakout: srcDoc.includes("alert(2)"),
          };
        });
        return { results };
      })()`);

      const results = report.results as Array<{
        name: string;
        firstTag: string;
        firstEquiv: string;
        firstContent: string;
        cspCount: number;
        refreshCount: number;
        baseCount: number;
        hasBgVar: boolean;
        hasBreakout: boolean;
      }>;
      expect(results).toHaveLength(3);
      for (const r of results) {
        expect(r.firstTag, r.name).toBe("meta");
        expect(r.firstEquiv, r.name).toBe("Content-Security-Policy");
        expect(r.firstContent, r.name).toBe(STRICT_PANEL_CSP);
        expect(r.cspCount, r.name).toBe(1);
        expect(r.refreshCount, r.name).toBe(0);
        expect(r.baseCount, r.name).toBe(0);
        expect(r.hasBgVar, r.name).toBe(true);
        expect(r.hasBreakout, r.name).toBe(false);
      }
    } finally {
      ws?.close();
      if (chrome.exitCode === null && chrome.signalCode === null) {
        const killed = chrome.killed || chrome.kill("SIGKILL");
        // Wait for Chromium to exit before removing its profile dir: helper
        // subprocesses can still flush files for a few ms, causing ENOTEMPTY.
        if (killed && chrome.exitCode === null && chrome.signalCode === null) {
          await new Promise<void>((resolve) => {
            const onExit = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              chrome.off("exit", onExit);
              resolve();
            }, 5_000);
            chrome.once("exit", onExit);
          });
        }
      }
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }

    // Without DOMParser, helper must fail closed with escaped text.
    const prevDomParser = (globalThis as { DOMParser?: unknown }).DOMParser;
    delete (globalThis as { DOMParser?: unknown }).DOMParser;
    try {
      const fallback = buildSandboxedPanelSrcDoc("<script>evil()</script>", { title: "Safe" });
      expect(fallback).toContain(`content="${STRICT_PANEL_CSP}"`);
      expect(fallback).toContain("&lt;script&gt;evil()&lt;/script&gt;");
      expect(fallback).not.toContain("<script>evil()</script>");
    } finally {
      if (prevDomParser !== undefined) {
        (globalThis as { DOMParser?: unknown }).DOMParser = prevDomParser;
      }
    }
  }, 20_000);

  it("forwards AbortSignal to extensionPanelHtml and extensionView", async () => {
    const controller = new AbortController();
    const { transport, requests } = makeStubTransport(() => ({
      status: 200,
      body: JSON.stringify({ kind: "kv", title: "Status", entries: [] }),
    }));
    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport,
    });
    await client.extensionView("ops-status-view", "status", { signal: controller.signal });
    await client.extensionPanelHtml("metrics-panel", "metrics", { signal: controller.signal });
    expect(requests[0]?.signal).toBe(controller.signal);
    expect(requests[1]?.signal).toBe(controller.signal);
  });
});
