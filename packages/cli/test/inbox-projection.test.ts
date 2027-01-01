import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionInboxItem } from "@pitchfork/core";
import type { ExtensionHost, PitchforkRuntime } from "@pitchfork/runtime";
import { SqliteLedgerStore } from "@pitchfork/store";
import { readInbox } from "../src/inbox.js";

const stores: SqliteLedgerStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture(items: ExtensionInboxItem[] = []) {
  const ledger = new SqliteLedgerStore(":memory:");
  stores.push(ledger);
  const runtime = {
    store: { ledger },
    reconcileThreadInbox: () => false,
    setVerifiedProviderItems: vi.fn(),
    inboxChanged: vi.fn(),
  } as unknown as PitchforkRuntime;
  const inboxSnapshot = vi.fn(async () => ({
    items,
    complete: new Set(items.map((it) => it.extensionId)),
  }));
  const host = { inboxSnapshot } as unknown as ExtensionHost;
  const proposal = (path: string, diffText = "+body") =>
    ledger.createWikiProposal({
      threadId: "main",
      action: "upsert",
      path,
      diffText,
      reason: "Review",
      sourceEntries: ["ledger#1"],
    });
  return { ledger, proposal, inboxSnapshot, read: () => readInbox(runtime, host) };
}

it("keeps one pending wiki review through A → AB → A and preserves a human resolution", async () => {
  const { ledger, proposal, read } = fixture();
  const a = proposal("/a.md");
  const initial = await read();
  expect(initial.summary.total).toBe(1);
  const row = initial.canonicalItems[0]!;
  expect(row.sourceId).toBe(a.id);
  ledger.claimInboxBundle();
  const b = proposal("/b.md");
  const grouped = await read();
  expect(grouped.summary.total).toBe(1);
  expect(grouped.attention.awaitingItemIds).toEqual([]);
  expect(new Set(grouped.canonicalItems[0]!.payload.proposalIds)).toEqual(new Set([a.id, b.id]));
  ledger.resolveWikiProposal(b.id, "approved");
  const remaining = await read();
  expect(remaining.summary.total).toBe(1);
  expect(remaining.canonicalItems).toMatchObject([
    { id: row.id, status: "queued", sourceId: a.id },
  ]);
  ledger.setInboxStatus(row.id, "resolved");
  const c = proposal("/c.md");
  await read();
  ledger.resolveWikiProposal(c.id, "approved");
  expect((await read()).summary.total).toBe(0);
});

it("preserves a snooze when a temporary wiki group dissolves", async () => {
  const { ledger, proposal, read } = fixture();
  proposal("/a.md");
  const row = (await read()).canonicalItems[0]!;
  ledger.setInboxStatus(row.id, "snoozed", "2999-01-01");
  const b = proposal("/b.md");
  await read();
  ledger.resolveWikiProposal(b.id, "approved");
  expect((await read()).summary.total).toBe(0);
  expect(ledger.getInboxItem(row.id)?.status).toBe("snoozed");
});

it.each(["tasks", "alerts", "example"])(
  "automatically bundles related %s only",
  async (extensionId) => {
    const { read, ledger } = fixture(
      ["a", "b", "c"].map((id) => ({
        extensionId,
        id,
        title: id,
        body: id,
        category: id === "b" ? "other" : "review",
        severity: "warn",
      })),
    );
    const { canonicalItems } = await read();
    const itemId = canonicalItems.find((row) => row.title === "a")!.id;
    expect(ledger.claimInboxBundle({ itemId }).map((row) => row.title)).toEqual(["a", "c"]);
  },
);

it("lists grouped wiki paths with IDs usable by inbox approve and deny", async () => {
  const { proposal, read } = fixture();
  const b = proposal("/b.md");
  const a = proposal("/a.md");
  const snapshot = await read();
  const actions: string[] = [];
  const server = createServer((req, res) => {
    if (req.method === "POST") {
      actions.push(req.url!);
      res.end(JSON.stringify({ proposal: req.url!.endsWith("/approve") ? a : b }));
    } else {
      res.end(JSON.stringify(snapshot));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as { port: number };
    const inbox = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        [
          fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
          "inbox",
          ...args,
          "--url",
          "http://127.0.0.1:" + port,
        ],
        { env: { ...process.env, PITCHFORK_SOCKET: "", PITCHFORK_TOKEN: "" } },
      );
    const { stdout } = await inbox("list");
    const lines = stdout.trimEnd().split("\n");
    expect(lines).toEqual([
      "[wiki] 2 wiki changes  Review",
      `  ${a.id}  /a.md`,
      `  ${b.id}  /b.md`,
    ]);
    await inbox("approve", lines[1]!.trim().split(/\s+/)[0]!);
    await inbox("deny", lines[2]!.trim().split(/\s+/)[0]!);
    expect(actions).toEqual([
      `/api/v1/wiki/proposals/${a.id}/approve`,
      `/api/v1/wiki/proposals/${b.id}/reject`,
    ]);
  } finally {
    server.close();
  }
});

it("renders only visible canonical rows in the CLI", async () => {
  const { ledger, proposal, read } = fixture([
    {
      extensionId: "alerts",
      id: "alert",
      title: "Worker landed: noise",
      body: "",
      category: "thread_land",
      severity: "info",
    },
  ]);
  proposal("/noise.md", " ---\n sources:\n+  - ledger#123\n ---");
  proposal("/review.md");
  const hidden = ledger.upsertInboxItem({
    sourceKind: "manual",
    sourceId: "x",
    priority: 10,
    title: "snoozed",
  });
  ledger.setInboxStatus(hidden.id, "snoozed", "2999-01-01");
  ledger.upsertInboxItem({
    sourceKind: "supervisor",
    sourceId: "y",
    priority: 20,
    title: "Supervisor review",
  });
  const snapshot = await read();
  expect(snapshot.summary.total).toBe(2);
  const server = createServer((_req, res) => res.end(JSON.stringify(snapshot)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as { port: number };
    for (const flags of [[], ["--json"]]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
          "inbox",
          "--url",
          "http://127.0.0.1:" + port,
          ...flags,
        ],
        { env: { ...process.env, PITCHFORK_SOCKET: "", PITCHFORK_TOKEN: "" } },
      );
      expect(stdout).toContain("Supervisor review");
      expect(stdout).toContain("/review.md");
      expect(stdout).not.toMatch(/noise|snoozed/);
    }
  } finally {
    server.close();
  }
});

it("coalesces simultaneous refreshes and avoids unchanged writes on a 2000-item backlog", async () => {
  const { ledger, read, inboxSnapshot } = fixture(
    Array.from({ length: 2000 }, (_, i) => ({
      extensionId: "tasks",
      id: String(i),
      category: "task_needs_you",
      title: "Review " + i,
      severity: "warn",
      body: "Review this task. ".repeat(30),
      timestamp: new Date(1700000000000 + i).toISOString(),
    })),
  );
  await read();
  const writes = vi.spyOn(ledger, "upsertInboxItem");
  const start = performance.now();
  const results = await Promise.all(Array.from({ length: 10 }, read));
  const refreshed = performance.now();
  expect(results[0]!.summary.total).toBe(2000);
  expect(inboxSnapshot).toHaveBeenCalledTimes(2);
  expect(writes).not.toHaveBeenCalled();
  const claim = performance.now();
  expect(ledger.claimInboxBundle({ skip: (row) => row.sourceId !== "1999" })).toHaveLength(1);
  console.info("2000 pending tasks, ms", {
    tenReaders: refreshed - start,
    skip1999: performance.now() - claim,
  });
});

it("replaces a pending wiki revision in a presented group and rolls back a failed replacement", async () => {
  const { ledger, proposal, read } = fixture();
  const old = proposal("/a.md");
  const b = proposal("/b.md");
  const group = (await read()).canonicalItems[0]!;
  ledger.claimInboxBundle();
  const resolved = vi.fn();
  expect(() => ledger.createWikiProposal({ ...old, id: b.id }, resolved)).toThrow(/UNIQUE/);
  expect(resolved).not.toHaveBeenCalled();
  expect(ledger.getWikiProposal(old.id)).toEqual(old);
  const current = proposal("/a.md", "+corrected");
  const snapshot = await read();
  expect(snapshot.canonicalItems).toMatchObject([
    {
      sourceId: group.sourceId,
      payload: { proposalIds: [current.id, b.id] },
    },
  ]);
  expect(ledger.getInboxItem(group.id)?.status).toBe("resolved");
  expect(snapshot.attention.awaitingItemIds).toEqual([]);
});

it.each(["warn", "urgent"] as const)(
  "keeps explicit %s alerts even when the title mentions a landing",
  async (severity) => {
    const { read } = fixture([
      {
        extensionId: "alerts",
        id: "check",
        title: "Worker landed: verify release",
        body: "",
        category: "notification",
        severity,
      },
    ]);
    const snapshot = await read();
    expect(snapshot.canonicalItems).toMatchObject([{ sourceKind: "alert", sourceId: "check" }]);
    expect(snapshot.summary.total).toBe(1);
  },
);
