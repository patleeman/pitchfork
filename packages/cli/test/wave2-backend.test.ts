import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  createHttpPitchforkClient,
  formatWorkbenchPromptHint,
  loadDaemonConfig,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import type { WorkbenchContextState } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";

async function startTestDaemon(apiToken = "wave2-secret", provider?: MockProviderAdapter) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-wave2-"));
  const providers = new ProviderRegistry();
  const mock = provider ?? new MockProviderAdapter("mock");
  providers.register(mock);
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      apiToken,
      defaultProvider: "mock",
    }),
    providers,
  });
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };
  const cleanup = async () => {
    await daemon.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { daemon, mock, dataDir, headers, apiToken, cleanup };
}

function connectWs(baseUrl: string, apiToken: string): Promise<WebSocket> {
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/api/ws?token=${encodeURIComponent(apiToken)}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

async function waitForCondition(fn: () => Promise<boolean> | boolean, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Wave 2 Backend APIs", () => {
  describe("1. Live Workbench Context Bridge + Agent SEE/INTERACT Parity", () => {
    it("bridges WS workbench_context, workbench_open/focus, browser_* + designs_screenshot RPCs, blob storage, and passive Main prompt injection", async () => {
      const seenPrompts: string[] = [];
      const mock = new MockProviderAdapter("mock", async function* ({ input }) {
        seenPrompts.push(input.text);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: "ack" };
        yield { kind: "turn_completed", status: "completed" };
      });
      const { daemon, headers, apiToken, cleanup } = await startTestDaemon("wb-secret", mock);
      const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken });

      try {
        // Initially disconnected
        const emptyRes = await fetch(`${daemon.baseUrl}/api/v1/workbench/context`, { headers });
        expect(emptyRes.status).toBe(200);
        expect(await emptyRes.json()).toEqual({ connected: false });
        expect(await client.mcpCallTool!("workbench_state", {})).toEqual({ connected: false });

        // Calling browser RPC while no desktop is connected yields a clear error
        await expect(client.mcpCallTool!("browser_state", {})).rejects.toThrow(
          /No connected Pitchfork Desktop client/i,
        );

        // Connect simulated Desktop WS client
        const ws = await connectWs(daemon.baseUrl, apiToken);
        const receivedCommands: Record<string, unknown>[] = [];
        const tinyPng = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        );

        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (msg["type"] === "workbench_command") {
            receivedCommands.push(msg);
          } else if (msg["type"] === "client_rpc") {
            const id = String(msg["id"]);
            const method = String(msg["method"]);
            const params = (msg["params"] ?? {}) as Record<string, unknown>;
            if (method === "browser.state") {
              ws.send(
                JSON.stringify({
                  type: "client_rpc_result",
                  id,
                  ok: true,
                  result: {
                    url: "https://example.com/docs",
                    title: "Example Docs",
                    loading: false,
                    canGoBack: true,
                    canGoForward: false,
                  },
                }),
              );
            } else if (method === "browser.navigate") {
              ws.send(
                JSON.stringify({
                  type: "client_rpc_result",
                  id,
                  ok: true,
                  result: { ok: true, url: params["url"] ?? "https://example.com" },
                }),
              );
            } else if (method === "browser.snapshot") {
              ws.send(
                JSON.stringify({
                  type: "client_rpc_result",
                  id,
                  ok: true,
                  result: {
                    url: "https://example.com/docs",
                    title: "Example Docs",
                    text: "Hello from Example Docs",
                    elements: [
                      {
                        ref: "e1",
                        tag: "a",
                        role: "link",
                        text: "Get Started",
                        selector: "a.start",
                        href: "/start",
                      },
                    ],
                  },
                }),
              );
            } else if (method === "browser.screenshot") {
              ws.send(
                JSON.stringify({
                  type: "client_rpc_result",
                  id,
                  ok: true,
                  result: {
                    pngBase64: `data:image/png;base64,${tinyPng.toString("base64")}`,
                    width: 1280,
                    height: 800,
                  },
                }),
              );
            } else if (method === "design.screenshot") {
              if (params["designId"] === "dsn_open") {
                ws.send(
                  JSON.stringify({
                    type: "client_rpc_result",
                    id,
                    ok: true,
                    result: { base64: tinyPng.toString("base64"), width: 1024, height: 768 },
                  }),
                );
              } else {
                ws.send(
                  JSON.stringify({
                    type: "client_rpc_result",
                    id,
                    ok: false,
                    error: "Design tab is not currently open",
                  }),
                );
              }
            }
          }
        });

        // Push live workbench_context with >2000-char selectionText to verify truncation cap
        const longSelection = "S".repeat(2_500);
        const nowIso = new Date().toISOString();
        ws.send(
          JSON.stringify({
            type: "workbench_context",
            clientId: "desktop-1",
            capabilities: ["browser", "design"],
            state: {
              open: true,
              side: "right",
              activeTab: {
                id: "tab_page_1",
                kind: "page",
                title: "Launch Plan",
                artifactId: "pg_123",
              },
              tabs: [
                { id: "tab_page_1", kind: "page", title: "Launch Plan", artifactId: "pg_123" },
                { id: "tab_status", kind: "status", title: "Status" },
                { id: "tab_wiki", kind: "wiki", title: "Wiki" },
              ],
              selectionText: longSelection,
              updatedAt: nowIso,
            },
          }),
        );

        await waitForCondition(async () => {
          const r = (await client.mcpCallTool!("workbench_state", {})) as {
            connected: boolean;
          };
          return r.connected;
        });

        const wbState = (await client.mcpCallTool!("workbench_state", {})) as {
          connected: boolean;
          clientId: string;
          state: WorkbenchContextState;
        };
        expect(wbState.connected).toBe(true);
        expect(wbState.clientId).toBe("desktop-1");
        expect(wbState.state.activeTab?.artifactId).toBe("pg_123");
        expect(wbState.state.selectionText?.length).toBe(2_000);

        // Passive Main prompt injection: provider gets [User Workbench: ...], ledger stores raw text!
        const msgRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Tighten this section please" }),
        });
        expect(msgRes.status).toBe(200);
        expect(seenPrompts).toHaveLength(1);
        expect(seenPrompts[0]).toContain(
          '[User Workbench: open (right) · viewing Page "Launch Plan" (pg_123); selected: "',
        );
        expect(seenPrompts[0]).toContain("other tabs: Status, Wiki]");
        expect(seenPrompts[0]).toContain("Tighten this section please");

        // Verify immutable ledger stores ONLY original user text
        const ledgerRes = await fetch(`${daemon.baseUrl}/api/v1/ledger?limit=10`, { headers });
        const ledgerJson = (await ledgerRes.json()) as {
          entries: { kind: string; role?: string; text?: string }[];
        };
        const humanEntry = ledgerJson.entries.find(
          (e) => e.kind === "message" && e.role === "human",
        );
        expect(humanEntry?.text).toBe("Tighten this section please");

        // workbench_open + workbench_focus commands arrive on WS
        const openRes = (await client.mcpCallTool!("workbench_open", {
          tabKind: "design",
          artifactId: "dsn_open",
          title: "Board A",
        })) as { ok: boolean; sent: boolean };
        expect(openRes.ok).toBe(true);
        expect(openRes.sent).toBe(true);

        const focusRes = (await client.mcpCallTool!("workbench_focus", {
          side: "left",
          open: true,
        })) as { ok: boolean; sent: boolean };
        expect(focusRes.ok).toBe(true);

        await waitForCondition(() => receivedCommands.length >= 2);
        expect(receivedCommands[0]).toMatchObject({
          type: "workbench_command",
          action: "open",
          tabKind: "design",
          artifactId: "dsn_open",
          focus: true,
        });
        expect(receivedCommands[1]).toMatchObject({
          type: "workbench_command",
          action: "focus",
          side: "left",
          open: true,
        });

        // browser_navigate opens Browser tab since activeTab was Page, then runs RPC
        const navRes = (await client.mcpCallTool!("browser_navigate", {
          url: "https://example.com/docs",
        })) as { ok: boolean; url: string };
        expect(navRes).toEqual({ ok: true, url: "https://example.com/docs" });
        expect(
          receivedCommands.some((c) => c["action"] === "open" && c["tabKind"] === "browser"),
        ).toBe(true);

        // browser_snapshot correlated RPC
        const snap = (await client.mcpCallTool!("browser_snapshot", { maxChars: 5000 })) as {
          url: string;
          title: string;
          elements: { ref: string }[];
        };
        expect(snap.url).toBe("https://example.com/docs");
        expect(snap.elements[0]?.ref).toBe("e1");

        // browser_screenshot saves PNG to BlobStore and returns hash + path + url
        const shot = (await client.mcpCallTool!("browser_screenshot", {})) as {
          blobHash: string;
          path: string;
          url: string;
          width: number;
          height: number;
        };
        expect(shot.blobHash).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(fs.existsSync(shot.path)).toBe(true);
        expect(shot.width).toBe(1280);
        expect(shot.height).toBe(800);
        const blobResp = await fetch(`${daemon.baseUrl}${shot.url}`, { headers });
        expect(blobResp.status).toBe(200);
        expect(Buffer.from(await blobResp.arrayBuffer()).equals(tinyPng)).toBe(true);

        // designs_screenshot stores PNG when open, returns helpful fallback when not open
        const dsnShot = (await client.mcpCallTool!("designs_screenshot", {
          designId: "dsn_open",
        })) as { ok: boolean; blobHash: string; path: string; url: string };
        expect(dsnShot.ok).toBe(true);
        expect(fs.existsSync(dsnShot.path)).toBe(true);

        const dsnClosed = (await client.mcpCallTool!("designs_screenshot", {
          designId: "dsn_other",
        })) as { ok: boolean; error: string };
        expect(dsnClosed.ok).toBe(false);
        expect(dsnClosed.error).toContain("Design tab is not currently open");

        // Closing WS cleans up workbench state automatically
        ws.close();
        await waitForCondition(async () => {
          const r = (await client.mcpCallTool!("workbench_state", {})) as {
            connected: boolean;
          };
          return !r.connected;
        });

        // HTTP fallback works when WS isn't connected
        const httpPush = await fetch(`${daemon.baseUrl}/api/v1/workbench/context`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            clientId: "http-fallback",
            state: {
              open: true,
              side: "left",
              activeTab: {
                id: "tab_b",
                kind: "browser",
                title: "Docs",
                url: "https://example.com",
              },
              tabs: [{ id: "tab_b", kind: "browser", title: "Docs", url: "https://example.com" }],
              updatedAt: new Date().toISOString(),
            },
          }),
        });
        expect(httpPush.status).toBe(200);
        const afterHttp = (await client.mcpCallTool!("workbench_state", {})) as {
          connected: boolean;
          clientId: string;
        };
        expect(afterHttp.connected).toBe(true);
        expect(afterHttp.clientId).toBe("http-fallback");

        // Stale (>10m) or closed workbench context produces no prompt hint
        const staleHint = formatWorkbenchPromptHint({
          open: true,
          side: "right",
          activeTab: { id: "t1", kind: "status", title: "Status" },
          tabs: [{ id: "t1", kind: "status", title: "Status" }],
          updatedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
        });
        expect(staleHint).toBeUndefined();
      } finally {
        await client.close();
        await cleanup();
      }
    });
  });

  describe("2. BB-Style Smart Queue Backend", () => {
    it("supports reorder, group/ungroup, batched auto-drain combining texts + attachments, send-now preemption, and fork-now", async () => {
      let releaseTurn1: (() => void) | undefined;
      const receivedMainPrompts: string[] = [];
      let turnIndex = 0;

      const mock = new MockProviderAdapter("mock", async function* ({ segment, input }) {
        if (segment.ownerId === "main") {
          receivedMainPrompts.push(input.text);
          const idx = ++turnIndex;
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          if (idx === 1) {
            // Hold turn 1 open until released or interrupted
            await new Promise<void>((resolve) => {
              releaseTurn1 = resolve;
            });
          }
          yield { kind: "text_delta", text: `done:${idx}` };
          yield { kind: "turn_completed", status: "completed" };
          return;
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: `worker-ok:${input.text.slice(0, 20)}` };
        yield { kind: "turn_completed", status: "completed" };
      });

      const { daemon, headers, cleanup } = await startTestDaemon("queue-secret", mock);
      try {
        // Exercise legacy busy-queue mode explicitly (default is fork_and_merge).
        await fetch(`${daemon.baseUrl}/api/v1/settings`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ mainConcurrency: "queue" }),
        });

        // Upload two blobs to test attachment merging across grouped items
        const blob1 = (await (
          await fetch(`${daemon.baseUrl}/api/v1/blobs`, {
            method: "POST",
            headers,
            body: JSON.stringify({ contentBase64: Buffer.from("blob-one").toString("base64") }),
          })
        ).json()) as { hash: string };
        const blob2 = (await (
          await fetch(`${daemon.baseUrl}/api/v1/blobs`, {
            method: "POST",
            headers,
            body: JSON.stringify({ contentBase64: Buffer.from("blob-two").toString("base64") }),
          })
        ).json()) as { hash: string };

        // Start turn 1 asynchronously so Main is busy
        const start1 = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Long initial turn", async: true }),
        });
        expect(start1.status).toBe(202);
        await waitForCondition(() => releaseTurn1 !== undefined);

        // Queue 3 messages while Main is busy (triage disabled -> triageDecision.action === "none")
        const qA = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "Part A", attachmentBlobs: [blob1.hash] }),
          })
        ).json()) as { queued: boolean; item: { id: string; triageDecision?: { action: string } } };
        expect(qA.queued).toBe(true);
        expect(qA.item.triageDecision?.action).toBe("none");

        const qB = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "Standalone B" }),
          })
        ).json()) as { item: { id: string } };

        const qC = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "Part C", attachmentBlobs: [blob2.hash] }),
          })
        ).json()) as { item: { id: string } };

        // Reorder: [C, A, B]
        const reorderRes = await fetch(`${daemon.baseUrl}/api/v1/queue/reorder`, {
          method: "POST",
          headers,
          body: JSON.stringify({ orderedIds: [qC.item.id, qA.item.id, qB.item.id] }),
        });
        expect(reorderRes.status).toBe(200);
        const reordered = (await reorderRes.json()) as { items: { id: string }[] };
        expect(reordered.items.map((i) => i.id)).toEqual([qC.item.id, qA.item.id, qB.item.id]);

        // Reorder back to [A, B, C] then group [A, C] -> should become contiguous [A, C, B]
        await fetch(`${daemon.baseUrl}/api/v1/queue/reorder`, {
          method: "POST",
          headers,
          body: JSON.stringify({ orderedIds: [qA.item.id, qB.item.id, qC.item.id] }),
        });
        const groupRes = await fetch(`${daemon.baseUrl}/api/v1/queue/group`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ids: [qA.item.id, qC.item.id] }),
        });
        expect(groupRes.status).toBe(200);
        const grouped = (await groupRes.json()) as {
          groupId: string;
          items: { id: string; groupId?: string }[];
        };
        expect(grouped.groupId).toMatch(/^grp_/);
        expect(grouped.items.map((i) => i.id)).toEqual([qA.item.id, qC.item.id, qB.item.id]);
        expect(grouped.items[0]?.groupId).toBe(grouped.groupId);
        expect(grouped.items[1]?.groupId).toBe(grouped.groupId);
        expect(grouped.items[2]?.groupId).toBeUndefined();

        // Add B into the group then ungroup B -> A and C stay grouped, B ungrouped
        const addB = (await (
          await fetch(`${daemon.baseUrl}/api/v1/queue/group`, {
            method: "POST",
            headers,
            body: JSON.stringify({ ids: [qB.item.id], groupId: grouped.groupId }),
          })
        ).json()) as { items: { id: string; groupId?: string }[] };
        expect(addB.items.every((i) => i.groupId === grouped.groupId)).toBe(true);

        const ungroupB = (await (
          await fetch(`${daemon.baseUrl}/api/v1/queue/ungroup`, {
            method: "POST",
            headers,
            body: JSON.stringify({ id: qB.item.id }),
          })
        ).json()) as { items: { id: string; groupId?: string }[] };
        expect(ungroupB.items.find((i) => i.id === qB.item.id)?.groupId).toBeUndefined();
        expect(ungroupB.items.find((i) => i.id === qA.item.id)?.groupId).toBe(grouped.groupId);
        expect(ungroupB.items.find((i) => i.id === qC.item.id)?.groupId).toBe(grouped.groupId);

        // Fork B now -> removes B from queue and creates a Worker thread
        const forkRes = await fetch(
          `${daemon.baseUrl}/api/v1/queue/${encodeURIComponent(qB.item.id)}/fork-now`,
          { method: "POST", headers, body: JSON.stringify({}) },
        );
        expect(forkRes.status).toBe(200);
        const forked = (await forkRes.json()) as {
          ok: boolean;
          thread: { id: string; role: string; title: string };
          items: { id: string }[];
        };
        expect(forked.ok).toBe(true);
        expect(forked.thread.role).toBe("worker");
        expect(forked.thread.title).toContain("Standalone B");
        expect(forked.items.map((i) => i.id)).toEqual([qA.item.id, qC.item.id]);

        // Release turn 1 -> grouped batch [A, C] auto-drains together as ONE combined message with both blobs!
        releaseTurn1!();
        await waitForCondition(() =>
          receivedMainPrompts.some((p) => p.includes("Part A\n\nPart C")),
        );
        const batchPrompt = receivedMainPrompts.find((p) => p.includes("Part A\n\nPart C"))!;
        expect(batchPrompt).toContain(blob1.hash);
        expect(batchPrompt).toContain(blob2.hash);

        // Queue should now be empty
        await waitForCondition(async () => {
          const r = (await (
            await fetch(`${daemon.baseUrl}/api/v1/queue?owner=main`, { headers })
          ).json()) as { items: unknown[] };
          return r.items.length === 0;
        });

        // Now test send-now while Main is busy (preempts active turn and delivers immediately)
        turnIndex = 0;
        releaseTurn1 = undefined;
        await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Busy turn to preempt", async: true }),
        });
        await waitForCondition(() => releaseTurn1 !== undefined);

        const urgent = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: "Urgent send-now message" }),
          })
        ).json()) as { item: { id: string } };

        const sendNowRes = await fetch(
          `${daemon.baseUrl}/api/v1/queue/${encodeURIComponent(urgent.item.id)}/send-now`,
          { method: "POST", headers, body: JSON.stringify({}) },
        );
        expect(sendNowRes.status).toBe(200);
        const sendNowJson = (await sendNowRes.json()) as {
          ok: boolean;
          dispatched: boolean;
          steered: boolean;
          items: unknown[];
        };
        expect(sendNowJson.ok).toBe(true);
        expect(sendNowJson.dispatched).toBe(true);
        expect(sendNowJson.steered).toBe(true);
        expect(sendNowJson.items).toHaveLength(0);

        // Unblock mock generator's promise after interrupt so turn unwinds cleanly
        releaseTurn1!();
        await waitForCondition(() =>
          receivedMainPrompts.some((p) => p.includes("Urgent send-now message")),
        );
      } finally {
        await cleanup();
      }
    });

    it("persists triageDecision (would_fork vs sequence) in tag_only mode and broadcasts queue_auto_forked in auto_fork mode", async () => {
      let nextRouting = "auto_fork";
      let nextReason = "independent benchmark task";
      const triageServer = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => {
          raw += c;
        });
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      answers: {
                        project: {
                          type: "choice",
                          choice: "none",
                          confidence: 0.94,
                          probabilities: { none: 0.94 },
                        },
                        routing: {
                          type: "choice",
                          choice: nextRouting,
                          confidence: 0.94,
                          probabilities: {
                            stay_main: nextRouting === "stay_main" ? 0.94 : 0.06,
                            auto_fork: nextRouting === "auto_fork" ? 0.94 : 0.06,
                          },
                        },
                      },
                      forkTitle: "Benchmark runner",
                      reason: nextReason,
                    }),
                  },
                },
              ],
            }),
          );
        });
      });
      await new Promise<void>((resolve) => triageServer.listen(0, "127.0.0.1", resolve));
      const triagePort = (triageServer.address() as { port: number }).port;
      const triageEndpoint = `http://127.0.0.1:${triagePort}/v1/chat/completions`;

      let releaseBusy: (() => void) | undefined;
      const mock = new MockProviderAdapter("mock", async function* ({ segment, input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (segment.ownerId === "main" && input.text.includes("HOLD_MAIN")) {
          await new Promise<void>((resolve) => {
            releaseBusy = resolve;
          });
        }
        yield { kind: "text_delta", text: "ok" };
        yield { kind: "turn_completed", status: "completed" };
      });

      const { daemon, headers, apiToken, cleanup } = await startTestDaemon("triage-q-secret", mock);
      try {
        // Enable triage in tag_only mode
        await fetch(`${daemon.baseUrl}/api/v1/settings`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            mainConcurrency: "queue",
            triage: {
              enabled: true,
              mode: "tag_only",
              provider: "openai-compatible",
              endpoint: triageEndpoint,
              model: "test-classifier",
              minConfidence: 0.85,
            },
          }),
        });

        // Hold Main busy
        await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "HOLD_MAIN while testing queue triage", async: true }),
        });
        await waitForCondition(() => releaseBusy !== undefined);

        // 1. tag_only + decision says auto_fork -> queued with action: "would_fork"
        nextRouting = "auto_fork";
        nextReason = "independent benchmark task";
        const r1 = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "Run the full storage benchmark suite and summarize latency regressions",
            }),
          })
        ).json()) as {
          queued: boolean;
          item: { triageDecision?: { action: string; reason?: string; confidence?: number } };
        };
        expect(r1.queued).toBe(true);
        expect(r1.item.triageDecision?.action).toBe("would_fork");
        expect(r1.item.triageDecision?.reason).toBe("independent benchmark task");
        expect(r1.item.triageDecision?.confidence).toBeCloseTo(0.94, 2);

        // 2. tag_only + decision says stay_main -> queued with action: "sequence"
        nextRouting = "stay_main";
        nextReason = "follows current discussion";
        const r2 = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "Also remember to double check the main thread status summary once done",
            }),
          })
        ).json()) as {
          queued: boolean;
          item: { triageDecision?: { action: string; reason?: string } };
        };
        expect(r2.queued).toBe(true);
        expect(r2.item.triageDecision?.action).toBe("sequence");
        expect(r2.item.triageDecision?.reason).toBe("follows current discussion");

        // 3. Switch to auto_fork mode -> immediately forks, emits queue_auto_forked, records recentAutoForks
        await fetch(`${daemon.baseUrl}/api/v1/settings`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            triage: {
              enabled: true,
              mode: "auto_fork",
              provider: "openai-compatible",
              endpoint: triageEndpoint,
              model: "test-classifier",
              minConfidence: 0.85,
            },
          }),
        });

        const ws = await connectWs(daemon.baseUrl, apiToken);
        const wsEvents: Record<string, unknown>[] = [];
        ws.on("message", (d) => {
          wsEvents.push(JSON.parse(d.toString()) as Record<string, unknown>);
        });

        nextRouting = "auto_fork";
        nextReason = "parallel audit task";
        const r3 = (await (
          await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              text: "Audit the wiki linter rules in a background worker and report gaps",
            }),
          })
        ).json()) as {
          action: string;
          autoForked: boolean;
          thread: { id: string };
          triageDecision?: { action: string; forkedThreadId?: string };
        };
        expect(r3.action).toBe("auto_forked");
        expect(r3.autoForked).toBe(true);
        expect(r3.triageDecision?.action).toBe("auto_fork");
        expect(r3.triageDecision?.forkedThreadId).toBe(r3.thread.id);

        await waitForCondition(() => wsEvents.some((e) => e["type"] === "queue_auto_forked"));

        const queueList = (await (
          await fetch(`${daemon.baseUrl}/api/v1/queue?owner=main`, { headers })
        ).json()) as { recentAutoForks: { threadId: string }[] };
        expect(queueList.recentAutoForks.some((f) => f.threadId === r3.thread.id)).toBe(true);

        ws.close();
      } finally {
        releaseBusy?.();
        await cleanup();
        await new Promise<void>((resolve) => triageServer.close(() => resolve()));
      }
    });
  });

  describe("3. Persisted Compact Tool Summary + Lazy Trace Endpoint", () => {
    it("persists compact toolCalls alongside traceRef, serves GET /api/v1/ledger/:seq/trace, and hydrates historical entries with caching", async () => {
      const mock = new MockProviderAdapter("mock", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield {
          kind: "tool_call",
          callId: "call_1",
          tool: "read_file",
          input: { path: "/repo/packages/cli/src/server.ts" },
        };
        yield {
          kind: "tool_result",
          callId: "call_1",
          tool: "read_file",
          ok: true,
          summary: `Read 420 lines from server.ts ${"x".repeat(200)}`,
          output: "full raw file payload here...",
        };
        yield {
          kind: "tool_call",
          callId: "call_2",
          tool: "run_command",
          input: { command: "pnpm test" },
        };
        yield {
          kind: "tool_result",
          callId: "call_2",
          tool: "run_command",
          ok: false,
          summary: "1 test failed",
          output: "FAIL test/sample.test.ts",
        };
        yield { kind: "text_delta", text: "Inspected server.ts and ran tests." };
        yield { kind: "turn_completed", status: "completed" };
      });

      const { daemon, headers, cleanup } = await startTestDaemon("trace-secret", mock);
      try {
        const res = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Check server.ts and run tests" }),
        });
        expect(res.status).toBe(200);
        const { entry } = (await res.json()) as {
          entry: {
            seq: number;
            traceRef?: string;
            toolCalls?: {
              name: string;
              label?: string;
              summary?: string;
              ok: boolean;
              durationMs?: number;
            }[];
          };
        };

        // Compact toolCalls persisted directly on assistant MessageEntry
        expect(entry.traceRef).toMatch(/^segments\/\d{4}\/\d{2}\/seg_.*\.jsonl#\d+-\d+$/);
        expect(entry.toolCalls).toHaveLength(2);
        expect(entry.toolCalls![0]).toMatchObject({
          name: "read_file",
          label: "/repo/packages/cli/src/server.ts",
          ok: true,
        });
        // Summary capped to <= 120 chars and contains zero raw output payloads
        expect((entry.toolCalls![0]!.summary ?? "").length).toBeLessThanOrEqual(120);
        expect(entry.toolCalls![1]).toMatchObject({
          name: "run_command",
          label: "pnpm test",
          summary: "1 test failed",
          ok: false,
        });

        // GET /api/v1/ledger/:seq/trace returns full tool call details from segment JSONL
        const traceRes = await fetch(`${daemon.baseUrl}/api/v1/ledger/${entry.seq}/trace`, {
          headers,
        });
        expect(traceRes.status).toBe(200);
        const traceJson = (await traceRes.json()) as {
          seq: number;
          traceRef: string;
          tools: {
            id?: string;
            name: string;
            args?: Record<string, unknown>;
            output?: string;
            ok: boolean;
            durationMs?: number;
          }[];
        };
        expect(traceJson.seq).toBe(entry.seq);
        expect(traceJson.traceRef).toBe(entry.traceRef);
        expect(traceJson.tools).toHaveLength(2);
        expect(traceJson.tools[0]).toMatchObject({
          id: "call_1",
          name: "read_file",
          args: { path: "/repo/packages/cli/src/server.ts" },
          output: "full raw file payload here...",
          ok: true,
        });
        expect(traceJson.tools[1]).toMatchObject({
          id: "call_2",
          name: "run_command",
          args: { command: "pnpm test" },
          output: "FAIL test/sample.test.ts",
          ok: false,
        });

        // Historical backfill: append an older assistant MessageEntry with traceRef ONLY (no toolCalls)
        const legacyLogPath = daemon.runtime.store.threadLogs.allocateLogPath(
          "main",
          "seg_legacy_test" as never,
        );
        const ev1 = daemon.runtime.store.threadLogs.appendEvent(legacyLogPath, {
          kind: "tool_call",
          segmentId: "seg_legacy_test" as never,
          callId: "legacy_c1",
          tool: "wiki_read",
          input: { path: "/projects/pitchfork/index.md" },
        });
        const ev2 = daemon.runtime.store.threadLogs.appendEvent(legacyLogPath, {
          kind: "tool_result",
          segmentId: "seg_legacy_test" as never,
          callId: "legacy_c1",
          tool: "wiki_read",
          ok: true,
          summary: "Loaded wiki node",
          output: "# Pitchfork",
        });
        const legacyTraceRef = `${legacyLogPath}#${ev1.seq}-${ev2.seq}`;
        const legacyEntry = daemon.runtime.store.ledger.appendEntry({
          kind: "message",
          role: "assistant",
          actor: "assistant",
          text: "Historical reply from earlier today",
          traceRef: legacyTraceRef,
        });
        // Raw store entry has no toolCalls
        expect(legacyEntry.kind === "message" ? legacyEntry.toolCalls : undefined).toBeUndefined();

        // GET /api/v1/ledger hydrates toolCalls from traceRef
        const ledgerRes = await fetch(`${daemon.baseUrl}/api/v1/ledger?limit=20`, { headers });
        const ledgerData = (await ledgerRes.json()) as {
          entries: { seq: number; toolCalls?: { name: string; label?: string; ok: boolean }[] }[];
        };
        const hydratedFromLedger = ledgerData.entries.find((e) => e.seq === legacyEntry.seq);
        expect(hydratedFromLedger?.toolCalls).toHaveLength(1);
        expect(hydratedFromLedger?.toolCalls?.[0]).toMatchObject({
          name: "wiki_read",
          label: "/projects/pitchfork/index.md",
          ok: true,
        });

        // GET /api/v1/snapshot also hydrates toolCalls (serving from cache!)
        const snapRes = await fetch(`${daemon.baseUrl}/api/v1/snapshot?ledger_limit=20`, {
          headers,
        });
        const snapData = (await snapRes.json()) as {
          ledger: {
            entries: { seq: number; toolCalls?: { name: string; ok: boolean }[] }[];
          };
        };
        const hydratedFromSnapshot = snapData.ledger.entries.find((e) => e.seq === legacyEntry.seq);
        expect(hydratedFromSnapshot?.toolCalls).toHaveLength(1);
        expect(hydratedFromSnapshot?.toolCalls?.[0]?.name).toBe("wiki_read");
      } finally {
        await cleanup();
      }
    });
  });
});
