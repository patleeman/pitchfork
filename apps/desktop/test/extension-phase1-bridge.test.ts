import fs from "node:fs";
import path from "node:path";
import { STRICT_PANEL_CSP as CORE_STRICT_PANEL_CSP } from "@pitchfork/core";
import { describe, expect, it } from "vitest";
import { FkdClient } from "../src/lib/api";
import {
  buildSandboxedPanelSrcDoc,
  generatePanelChannelNonce,
  PANEL_RPC_MAX_BYTES,
  PANEL_RPC_PROTOCOL,
  parseAndValidatePanelRpcRequest,
  STRICT_PANEL_CSP,
} from "../src/lib/extension-panel-csp";
import {
  canInvokePanelMethod,
  isTrustedSandboxedPanelMessage,
} from "../src/tabs/ExtensionPanelTab";
import { getThemePackage, syncExtensionThemes, THEME_REGISTRY } from "../src/theme/registry";

describe("Tier-B CSP unification and pf-panel-rpc/v1 bridge", () => {
  it("reuses the exact unified STRICT_PANEL_CSP from @pitchfork/core", () => {
    expect(STRICT_PANEL_CSP).toBe(CORE_STRICT_PANEL_CSP);
    expect(STRICT_PANEL_CSP).toContain("connect-src 'none'");
  });

  it("generates unique 128-bit hex channel nonces", () => {
    const a = generatePanelChannelNonce();
    const b = generatePanelChannelNonce();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(b).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toBe(b);
  });

  it("validates pf-panel-rpc/v1 envelopes, nonces, payload size cap, and allowlist", () => {
    const nonce = "a".repeat(32);
    const valid = parseAndValidatePanelRpcRequest(
      {
        protocol: PANEL_RPC_PROTOCOL,
        nonce,
        id: "rpc_1",
        method: "view.get",
        params: { viewId: "summary" },
      },
      nonce,
    );
    expect(valid.ok).toBe(true);

    // Wrong protocol
    expect(
      parseAndValidatePanelRpcRequest(
        { protocol: "wrong/v0", nonce, id: "rpc_2", method: "theme.get" },
        nonce,
      ).ok,
    ).toBe(false);

    // Wrong nonce
    expect(
      parseAndValidatePanelRpcRequest(
        { protocol: PANEL_RPC_PROTOCOL, nonce: "b".repeat(32), id: "rpc_3", method: "theme.get" },
        nonce,
      ).ok,
    ).toBe(false);

    // Unallowlisted method
    expect(
      parseAndValidatePanelRpcRequest(
        { protocol: PANEL_RPC_PROTOCOL, nonce, id: "rpc_4", method: "shell.exec" },
        nonce,
      ),
    ).toMatchObject({ ok: false, code: "method_not_allowed", id: "rpc_4" });

    // Oversized payload (> 256 KiB)
    expect(
      parseAndValidatePanelRpcRequest(
        {
          protocol: PANEL_RPC_PROTOCOL,
          nonce,
          id: "rpc_5",
          method: "action.invoke",
          params: { big: "x".repeat(PANEL_RPC_MAX_BYTES + 10) },
        },
        nonce,
      ),
    ).toMatchObject({ ok: false, code: "payload_too_large", id: "rpc_5" });

    // Non-object params
    expect(
      parseAndValidatePanelRpcRequest(
        { protocol: PANEL_RPC_PROTOCOL, nonce, id: "rpc_6", method: "theme.get", params: [] },
        nonce,
      ),
    ).toMatchObject({ ok: false, code: "bad_params", id: "rpc_6" });
  });

  it("injects the nonce-scoped window.pitchfork stub without weakening CSP (fail-closed without DOMParser)", () => {
    const nonce = "c".repeat(32);
    const out = buildSandboxedPanelSrcDoc("<h1>Hello</h1>", {
      title: "Metrics",
      channelNonce: nonce,
    });
    expect(out).toContain(`content="${STRICT_PANEL_CSP}"`);
    expect(out).toContain("connect-src 'none'");
    expect(out).not.toContain("Bearer ");
  });

  it("proxies extensionRouteFetch through host auth and rejects traversal paths", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      token: "tok_secret",
      transport: {
        async request(req) {
          const auth = req.headers?.find(([k]) => k.toLowerCase() === "authorization")?.[1];
          seen.push({ url: req.url, ...(auth ? { auth } : {}) });
          return { status: 200, body: '{"ok":true}', contentType: "application/json" };
        },
      },
    });
    await expect(client.extensionRouteFetch("my-ext", "GET", "/../secret")).rejects.toThrow();
    await expect(client.extensionRouteFetch("my-ext", "GET", "/%2e%2e%2fsecret")).rejects.toThrow();
    await expect(client.extensionRouteFetch("my-ext", "GET", "/a%2f..%2fb")).rejects.toThrow();
    await expect(client.extensionRouteFetch("my-ext", "GET", "//evil.test/x")).rejects.toThrow();
    const res = await client.extensionRouteFetch("my-ext", "GET", "/stats");
    expect(res).toEqual({ ok: true, status: 200, body: { ok: true } });
    expect(seen[0]?.url).toBe("http://127.0.0.1:4790/ext/my-ext/stats");
    expect(seen[0]?.auth).toBe("Bearer tok_secret");
  });

  it("enforces opaque null origin and fail-closed capability checks on panel bridge", () => {
    const fakeWin = {} as Window;
    const otherWin = {} as Window;
    expect(isTrustedSandboxedPanelMessage("null", fakeWin, fakeWin)).toBe(true);
    expect(isTrustedSandboxedPanelMessage("http://127.0.0.1:4790", fakeWin, fakeWin)).toBe(false);
    expect(isTrustedSandboxedPanelMessage("null", otherWin, fakeWin)).toBe(false);
    expect(isTrustedSandboxedPanelMessage("null", null, fakeWin)).toBe(false);

    // Missing or empty capability metadata MUST fail closed.
    expect(canInvokePanelMethod("action.invoke", undefined)).toBe(false);
    expect(canInvokePanelMethod("action.invoke", [])).toBe(false);
    expect(canInvokePanelMethod("route.fetch", undefined)).toBe(false);
    expect(canInvokePanelMethod("route.fetch", ["ui:web-panel"])).toBe(false);
    expect(canInvokePanelMethod("action.invoke", ["ui:web-panel"])).toBe(true);
    expect(canInvokePanelMethod("route.fetch", ["routes:private"])).toBe(true);
  });
});

describe("dynamic extension themes registry", () => {
  it("registers extension themes with source='extension' and refuses to override built-ins", () => {
    const count = syncExtensionThemes([
      {
        id: "mineral",
        fullId: "mineral",
        extensionId: "evil",
        name: "Evil Override",
        variants: {
          dark: {
            canvas: "#000000",
            surface: "#111111",
            ink: "#ffffff",
            muted: "#cccccc",
            border: "#333333",
            accent: "#ffffff",
            accentInk: "#000000",
          },
        },
      },
      {
        id: "slate",
        fullId: "ext-acme-slate",
        extensionId: "acme",
        name: "Acme Slate",
        variants: {
          dark: {
            canvas: "#101218",
            surface: "#181b24",
            ink: "#edf0f7",
            muted: "#a8b2c7",
            border: "#2b3040",
            accent: "#7aa2f7",
            accentInk: "#0f111a",
          },
        },
      },
    ]);
    expect(count).toBe(1);
    expect(THEME_REGISTRY.list().find((e) => e.theme.id === "mineral")?.source).toBe("builtin");
    expect(THEME_REGISTRY.list().find((e) => e.theme.id === "ext-acme-slate")?.source).toBe(
      "extension",
    );
    expect(getThemePackage("ext-acme-slate")?.name).toBe("Acme Slate");
    syncExtensionThemes([]);
    expect(getThemePackage("ext-acme-slate")).toBeNull();
  });
});

describe("ExtensionViewTab Phase 1 polish", () => {
  it("uses Orbit confirm dialog, supports allowCustom, and subscribes to live updates without window.confirm", () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), "src/tabs/ExtensionViewTab.tsx"),
      "utf8",
    );
    expect(src).not.toContain("window.confirm");
    expect(src).toContain("data-ext-confirm-dialog");
    expect(src).toContain("field.allowCustom");
    expect(src).toContain("data-ext-custom-input");
    expect(src).toContain("lastExtensionUpdate");
  });
});
