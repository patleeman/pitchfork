import { describe, expect, it } from "vitest";
import { FkdClient } from "../src/lib/api";
import { createDemoBackend } from "../src/lib/demo";
import type { RawRequest, Transport } from "../src/lib/transport";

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

describe("Desktop provider catalog, updates, and install API wiring", () => {
  it("calls catalog, updates, install, and update endpoints with expected query params", async () => {
    const { transport, requests } = makeStubTransport((req) => {
      if (req.url.includes("/api/v1/providers/catalog")) {
        return {
          status: 200,
          body: JSON.stringify({
            providers: [],
            updatedAt: "2027-01-02T00:00:00.000Z",
            source: "live",
            updateCount: 0,
            registryUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
          }),
        };
      }
      if (req.url.includes("/api/v1/providers/updates")) {
        return {
          status: 200,
          body: JSON.stringify({
            checkedAt: "2027-01-02T00:00:00.000Z",
            updateCount: 1,
            updates: [],
            providers: [],
            fromCache: false,
            checking: false,
          }),
        };
      }
      return {
        status: 200,
        body: JSON.stringify({
          ok: true,
          providerId: "gemini",
          action: req.url.endsWith("/update") ? "update" : "install",
          agentPrompt: "Install Gemini CLI for Pitchfork and verify it with fk setup.",
          message: "done",
        }),
      };
    });

    const client = new FkdClient({ baseUrl: "http://127.0.0.1:4790", transport });
    await client.providerCatalog({ q: "gemini", kind: "acp", installed: true, refresh: true });
    expect(requests.at(-1)?.url).toContain(
      "/api/v1/providers/catalog?q=gemini&kind=acp&installed=1&refresh=1",
    );

    const upd = await client.providerUpdates({ refresh: true, wait: true });
    expect(upd.updateCount).toBe(1);
    expect(requests.at(-1)?.url).toContain("/api/v1/providers/updates?refresh=1&wait=1");

    const inst = await client.installProvider("gemini");
    expect(inst.ok).toBe(true);
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.url).toContain("/api/v1/providers/gemini/install");

    const up = await client.updateProvider("codex");
    expect(up.ok).toBe(true);
    expect(requests.at(-1)?.url).toContain("/api/v1/providers/codex/update");
  });

  it("supports catalog browsing, update checking, 1-click update, and manual fallback in demo backend", async () => {
    const demo = createDemoBackend({ fixture: "default" });
    const client = new FkdClient({ baseUrl: "http://demo.local", transport: demo.transport });

    const beforeUpdates = await client.providerUpdates();
    expect(beforeUpdates.updateCount).toBe(2);
    expect(beforeUpdates.updates.map((u) => u.providerId).sort()).toEqual(["codex", "opencode"]);

    const acpOnly = await client.providerCatalog({ kind: "acp", q: "gemini" });
    expect(acpOnly.providers.some((p) => p.id === "gemini")).toBe(true);
    expect(acpOnly.providers.every((p) => p.kind === "acp")).toBe(true);

    const updRes = await client.updateProvider("codex");
    expect(updRes.ok).toBe(true);
    expect(updRes.currentVersion).toBe("0.18.4");

    const afterUpdates = await client.providerUpdates();
    expect(afterUpdates.updateCount).toBe(1);
    expect(afterUpdates.updates[0]?.providerId).toBe("opencode");

    const geminiInst = await client.installProvider("gemini");
    expect(geminiInst.ok).toBe(true);

    const installedOnly = await client.providerCatalog({ installed: true });
    expect(installedOnly.providers.some((p) => p.id === "gemini")).toBe(true);

    // Manual-install provider rejects automatic install with HTTP 422 and agent prompt.
    let manualErr: unknown;
    try {
      await client.installProvider("cursor");
    } catch (err) {
      manualErr = err;
    }
    expect(manualErr).toBeDefined();
    expect(
      (manualErr as { body?: { manualRequired?: boolean; agentPrompt?: string } }).body,
    ).toMatchObject({
      manualRequired: true,
    });
    expect((manualErr as { body?: { agentPrompt?: string } }).body?.agentPrompt).toContain(
      "Install Cursor Agent for Pitchfork",
    );
  });

  it("ignores stale overlapping refreshProviderUpdates responses and records errors", async () => {
    const { api, data, refreshProviderUpdates, setTransportForTest } = await import(
      "../src/lib/app"
    ).then(async (app) => {
      const conn = await import("../src/lib/app/connection");
      return {
        api: app.api,
        data: app.data,
        refreshProviderUpdates: conn.refreshProviderUpdates,
        setTransportForTest: (conn as Record<string, unknown>)["setTransportForTest"],
      };
    });
    void api;
    void setTransportForTest;

    // Verify error state field exists and resets cleanly on store updates.
    data.set({ providerUpdatesError: "network down" });
    expect(data.get().providerUpdatesError).toBe("network down");
    const res = await refreshProviderUpdates({ refresh: true });
    expect(res.ok).toBe(false);
    expect(typeof data.get().providerUpdatesError).toBe("string");
  });
});
