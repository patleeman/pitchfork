import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BlobHash, QueuedMessageItem } from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadDaemonConfig } from "../src/config.js";
import { startPitchforkDaemon } from "../src/server.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ws-queue-"));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface WsClientRecorder {
  readonly ws: WebSocket;
  readonly events: Record<string, unknown>[];
  close(): void;
}

async function connectWs(baseUrl: string, token: string): Promise<WsClientRecorder> {
  const events: Record<string, unknown>[] = [];
  const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/api/ws?token=${token}`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    try {
      events.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    } catch {
      // ignore
    }
  });
  return {
    ws,
    events,
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

describe("Multi-client /api/ws streaming and server-owned queue REST routes", () => {
  it("streams all turn, tool, ledger, and queue_updated events identically to remaining clients when client #1 fails mid-turn", async () => {
    const dir = makeTempDir();
    const apiToken = "ws-multi-token";
    const providers = new ProviderRegistry();

    let releaseFirstTurn: (() => void) | null = null;
    let firstTurnMidway = false;
    const seenMainInputs: Array<{ text: string; reasoningLevel?: string }> = [];

    providers.register(
      new MockProviderAdapter("mock", async function* ({ segment, input }) {
        if (segment.ownerId === "main") {
          seenMainInputs.push({
            text: input.text,
            ...(input.options?.reasoningLevel
              ? { reasoningLevel: input.options.reasoningLevel }
              : {}),
          });
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "First streaming turn") {
          yield { kind: "text_delta", text: "alpha " };
          firstTurnMidway = true;
          await new Promise<void>((resolve) => {
            releaseFirstTurn = resolve;
          });
          yield {
            kind: "tool_call",
            callId: "call_1",
            tool: "read_file",
            input: { path: "README.md" },
          };
          yield {
            kind: "tool_result",
            callId: "call_1",
            tool: "read_file",
            ok: true,
            summary: "Read 12 lines",
            output: "# Pitchfork",
          };
          yield { kind: "text_delta", text: "beta" };
          yield { kind: "turn_completed", status: "completed", finalText: "alpha beta" };
          return;
        }
        yield { kind: "text_delta", text: `echo:${input.text}` };
        yield { kind: "turn_completed", status: "completed", finalText: `echo:${input.text}` };
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
      }),
      providers,
      loadUserExtensions: false,
      enableUnixSocket: false,
    });
    const headers = {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    };

    const c1 = await connectWs(daemon.baseUrl, apiToken);
    const c2 = await connectWs(daemon.baseUrl, apiToken);
    const c3 = await connectWs(daemon.baseUrl, apiToken);

    try {
      // Exercise legacy busy-queue mode explicitly (default is fork_and_merge).
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ mainConcurrency: "queue" }),
      });

      // 1. Start turn #1 asynchronously so all 3 clients receive streaming events.
      const startRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "First streaming turn", async: true }),
      });
      expect(startRes.status).toBe(202);
      expect(await startRes.json()).toEqual({ accepted: true, action: "dispatched" });

      await waitFor(
        () =>
          firstTurnMidway &&
          [c1, c2, c3].every((c) =>
            c.events.some((e) => e["type"] === "text_delta" && e["text"] === "alpha "),
          ),
      );

      // 2. Forcibly destroy client #1's socket mid-turn.
      c1.ws.terminate();
      await new Promise((r) => setTimeout(r, 30));

      // 3. Send a second message while Main is busy -> fkd queues it and broadcasts queue_updated.
      const blobRes = await fetch(`${daemon.baseUrl}/api/v1/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ contentBase64: Buffer.from("hello").toString("base64") }),
      });
      const blobHash = ((await blobRes.json()) as { hash: BlobHash }).hash;

      const queuedRes = await fetch(`${daemon.baseUrl}/api/v1/main/message`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "Queued follow-up",
          reasoningLevel: "high",
          attachmentBlobs: [blobHash],
          quotedText: "quoted snippet",
          async: true,
        }),
      });
      expect(queuedRes.status).toBe(202);
      const queuedJson = (await queuedRes.json()) as {
        accepted: boolean;
        action: string;
        queued: boolean;
        item: QueuedMessageItem;
      };
      expect(queuedJson.accepted).toBe(true);
      expect(queuedJson.action).toBe("queued");
      expect(queuedJson.queued).toBe(true);
      expect(queuedJson.item.text).toBe("Queued follow-up");
      expect(queuedJson.item.reasoningLevel).toBe("high");
      expect(queuedJson.item.attachments).toEqual([blobHash]);
      expect(queuedJson.item.quotedText).toBe("quoted snippet");

      // 4. Release turn #1 -> completes, then server auto-drains "Queued follow-up" as turn #2!
      releaseFirstTurn?.();

      // Wait until both surviving clients receive both turn_finished events AND the
      // trailing queue_updated(items: []) emitted after turn #2's sendMainMessage resolves.
      const hasDrainedQueueAfterSecondTurn = (events: Record<string, unknown>[]) => {
        let finished = 0;
        for (const e of events) {
          if (e["type"] === "turn_finished") {
            finished += 1;
          } else if (
            finished >= 2 &&
            e["type"] === "queue_updated" &&
            e["ownerId"] === "main" &&
            Array.isArray(e["items"]) &&
            e["items"].length === 0
          ) {
            return true;
          }
        }
        return false;
      };
      await waitFor(
        () =>
          hasDrainedQueueAfterSecondTurn(c2.events) && hasDrainedQueueAfterSecondTurn(c3.events),
      );

      // Verify auto-drain preserved text, reasoningLevel, attachmentBlobs, and quotedText on turn #2.
      expect(seenMainInputs).toHaveLength(2);
      expect(seenMainInputs[1]?.text).toContain("Queued follow-up");
      expect(seenMainInputs[1]?.text).toContain("quoted snippet");
      expect(seenMainInputs[1]?.text).toContain(blobHash);
      expect(seenMainInputs[1]?.reasoningLevel).toBe("high");

      const ledgerEntries = daemon.runtime.store.ledger.readRange({ limit: 20 });
      const drainedEntry = ledgerEntries.find(
        (e) => e.kind === "message" && e.role === "human" && e.text === "Queued follow-up",
      );
      expect(drainedEntry?.kind === "message" && drainedEntry.quotedText).toBe("quoted snippet");
      expect(drainedEntry?.kind === "message" && drainedEntry.attachmentBlobs).toEqual([blobHash]);

      // Verify both surviving clients (#2 and #3) received 100% identical key event streams.
      const trackedTypes = new Set([
        "turn_started",
        "text_delta",
        "tool_call",
        "tool_result",
        "turn_finished",
        "ledger_entry",
        "queue_updated",
      ]);
      const filterTracked = (events: Record<string, unknown>[]) =>
        events.filter((e) => trackedTypes.has(String(e["type"])));

      const seq2 = filterTracked(c2.events);
      const seq3 = filterTracked(c3.events);
      expect(seq2).toEqual(seq3);

      // Assert every required event type was received by both clients.
      for (const requiredType of trackedTypes) {
        expect(seq2.some((e) => e["type"] === requiredType)).toBe(true);
      }
      expect(
        seq2.some(
          (e) =>
            e["type"] === "queue_updated" &&
            e["ownerId"] === "main" &&
            Array.isArray(e["items"]) &&
            e["items"].length === 1,
        ),
      ).toBe(true);
      expect(
        seq2.some(
          (e) =>
            e["type"] === "queue_updated" &&
            e["ownerId"] === "main" &&
            Array.isArray(e["items"]) &&
            e["items"].length === 0,
        ),
      ).toBe(true);
    } finally {
      releaseFirstTurn?.();
      c1.close();
      c2.close();
      c3.close();
      await daemon.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes server-owned /api/v1/queue REST routes with WS queue_updated broadcasts and removes /api/v1/main/triage-queue", async () => {
    const dir = makeTempDir();
    const apiToken = "queue-rest-token";
    const providers = new ProviderRegistry();
    const dispatchedPrompts: Array<{ text: string; reasoningLevel?: string }> = [];

    providers.register(
      new MockProviderAdapter("mock", async function* ({ segment, input }) {
        if (segment.ownerId === "main") {
          dispatchedPrompts.push({
            text: input.text,
            ...(input.options?.reasoningLevel
              ? { reasoningLevel: input.options.reasoningLevel }
              : {}),
          });
        }
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
      }),
      providers,
      loadUserExtensions: false,
      enableUnixSocket: false,
    });
    const headers = {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    };
    const ws1 = await connectWs(daemon.baseUrl, apiToken);
    const ws2 = await connectWs(daemon.baseUrl, apiToken);

    try {
      // Redundant /api/v1/main/triage-queue route is deleted.
      const legacyRes = await fetch(`${daemon.baseUrl}/api/v1/main/triage-queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "hello" }),
      });
      expect(legacyRes.status).toBe(404);

      // 1. POST /api/v1/queue parks drafts even while idle (no auto-dispatch).
      const q1Res = await fetch(`${daemon.baseUrl}/api/v1/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ownerId: "main",
          text: "First parked draft",
          reasoningLevel: "medium",
          quotedText: "context quote",
        }),
      });
      expect(q1Res.status).toBe(200);
      const q1Json = (await q1Res.json()) as {
        item: QueuedMessageItem;
        items: QueuedMessageItem[];
      };
      expect(q1Json.item.text).toBe("First parked draft");
      expect(q1Json.items).toHaveLength(1);
      expect(dispatchedPrompts).toHaveLength(0);

      const q2Res = await fetch(`${daemon.baseUrl}/api/v1/queue`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ownerId: "main", text: "Second parked draft" }),
      });
      expect(q2Res.status).toBe(200);
      const q2Json = (await q2Res.json()) as {
        item: QueuedMessageItem;
        items: QueuedMessageItem[];
      };
      expect(q2Json.items.map((i) => i.text)).toEqual([
        "First parked draft",
        "Second parked draft",
      ]);

      // 2. GET /api/v1/queue and GET /api/v1/snapshot both return authoritative queuedMessages.
      const getRes = await fetch(`${daemon.baseUrl}/api/v1/queue?owner=main`, { headers });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ ownerId: "main", items: q2Json.items });

      const snapRes = await fetch(`${daemon.baseUrl}/api/v1/snapshot`, { headers });
      expect(snapRes.status).toBe(200);
      const snap = (await snapRes.json()) as {
        queuedMessages?: Record<string, QueuedMessageItem[]>;
      };
      expect(snap.queuedMessages?.main?.map((i) => i.text)).toEqual([
        "First parked draft",
        "Second parked draft",
      ]);
      expect(snap.queuedMessages?.main?.[0]?.reasoningLevel).toBe("medium");
      expect(snap.queuedMessages?.main?.[0]?.quotedText).toBe("context quote");

      // 3. PATCH /api/v1/queue/:id edits text.
      const patchRes = await fetch(
        `${daemon.baseUrl}/api/v1/queue/${encodeURIComponent(q2Json.item.id)}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ text: "Edited second draft" }),
        },
      );
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        item: QueuedMessageItem;
        items: QueuedMessageItem[];
      };
      expect(patchJson.item.text).toBe("Edited second draft");

      // 4. POST /api/v1/queue/:id/move-up reorders to front.
      const moveRes = await fetch(
        `${daemon.baseUrl}/api/v1/queue/${encodeURIComponent(q2Json.item.id)}/move-up`,
        { method: "POST", headers },
      );
      expect(moveRes.status).toBe(200);
      const moveJson = (await moveRes.json()) as { items: QueuedMessageItem[] };
      expect(moveJson.items.map((i) => i.text)).toEqual([
        "Edited second draft",
        "First parked draft",
      ]);

      // 5. DELETE /api/v1/queue/:id removes the edited second draft.
      const delRes = await fetch(
        `${daemon.baseUrl}/api/v1/queue/${encodeURIComponent(q2Json.item.id)}`,
        { method: "DELETE", headers },
      );
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as { ok: boolean; items: QueuedMessageItem[] };
      expect(delJson.ok).toBe(true);
      expect(delJson.items.map((i) => i.text)).toEqual(["First parked draft"]);

      // 6. POST /api/v1/queue/:id/send-now dispatches immediately while idle and preserves metadata.
      const sendNowRes = await fetch(
        `${daemon.baseUrl}/api/v1/queue/${encodeURIComponent(q1Json.item.id)}/send-now`,
        { method: "POST", headers },
      );
      expect(sendNowRes.status).toBe(200);
      const sendNowJson = (await sendNowRes.json()) as {
        dispatched: boolean;
        items: QueuedMessageItem[];
      };
      expect(sendNowJson.dispatched).toBe(true);
      expect(sendNowJson.items).toEqual([]);

      await waitFor(() => dispatchedPrompts.length === 1);
      expect(dispatchedPrompts[0]?.text).toContain("First parked draft");
      expect(dispatchedPrompts[0]?.text).toContain("context quote");
      expect(dispatchedPrompts[0]?.reasoningLevel).toBe("medium");

      const entries = daemon.runtime.store.ledger.readRange({ limit: 20 });
      const sentEntry = entries.find(
        (e) => e.kind === "message" && e.role === "human" && e.text === "First parked draft",
      );
      expect(sentEntry?.kind === "message" && sentEntry.quotedText).toBe("context quote");

      // Both WS clients received all queue_updated broadcasts identically.
      await waitFor(() =>
        [ws1, ws2].every((c) => c.events.filter((e) => e["type"] === "queue_updated").length >= 5),
      );
      const qEvents1 = ws1.events.filter((e) => e["type"] === "queue_updated");
      const qEvents2 = ws2.events.filter((e) => e["type"] === "queue_updated");
      expect(qEvents1).toEqual(qEvents2);
    } finally {
      ws1.close();
      ws2.close();
      await daemon.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
