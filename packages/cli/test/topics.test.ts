import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ProviderRegistry } from "@pitchfork/runtime";
import { createHttpPitchforkClient, loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";

it("shares topics across MCP, CLI and extension actions without creating Inbox items", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-topics-"));
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      apiToken: "test",
      defaultProvider: "mock",
    }),
    providers,
  });
  const client = createHttpPitchforkClient({ baseUrl: daemon.baseUrl, apiToken: "test" });
  const topicUpdates: string[] = [];
  const unsubEvents = daemon.runtime.onEvent((event) => {
    if (event.type === "extension_updated" && event.extensionId === "topics") {
      topicUpdates.push(event.extensionId);
    }
  });
  const cli = async (...args: string[]) =>
    (await client.runExtensionCommand!("topics", "topics", args)).data;
  const mcp = (op: string, input = {}) => client.mcpCallTool!("topics_" + op, input);
  try {
    expect((await client.getInbox!()).summary.total).toBe(0);
    await mcp("list");
    expect(topicUpdates).toHaveLength(0);
    const { stdout } = await promisify(execFile)(process.execPath, [
      path.join(import.meta.dirname, "../dist/cli.js"),
      "topics",
      "add",
      "Launch",
      "--page",
      "p1",
      "--thread",
      "t1",
      "--url",
      daemon.baseUrl,
      "--data-dir",
      dataDir,
      "--token",
      "test",
      "--json",
    ]);
    const { topic } = JSON.parse(stdout).data;
    const { id } = topic;
    expect(id).toMatch(/^top_[0-9A-Z]{26}$/);
    expect(
      await mcp("upsert", {
        title: " launch ",
        thread_ids: ["t1", "t2"],
        page_ids: ["p2"],
        summary: "Ready",
        ledger_seq: 5,
      }),
    ).toMatchObject({
      topic: { id, threadIds: ["t1", "t2"], pageIds: ["p1", "p2"], ledgerSeq: 5 },
    });
    await expect(mcp("upsert", { title: "   " })).rejects.toThrow(/title/);
    await expect(mcp("close", { id, status: "queued" })).rejects.toThrow(/status/);
    await expect(mcp("list", { stale_days: -1 })).rejects.toThrow(/stale_days/);
    await mcp("update", { id, title: "Launch revised" });
    for (let attempt = 0; attempt < 2; attempt++) {
      const linked = await client.invokeExtensionAction!("topics", "link_thread", {
        id,
        thread_id: "t3",
      });
      expect(linked.data).toMatchObject({
        topic: { title: "Launch revised", threadIds: ["t1", "t2", "t3"] },
      });
    }
    const parked = await client.invokeExtensionAction!("topics", "update", {
      id,
      status: "parked",
    });
    expect(parked.data).toMatchObject({ topic: { id, status: "parked", summary: "Ready" } });
    expect(await cli()).toEqual({ topics: [(parked.data as { topic: unknown }).topic] });
    expect((await client.getInbox!()).summary.total).toBe(0);

    const db = new DatabaseSync(path.join(dataDir, "ext/topics/topics.db"));
    try {
      expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      db.prepare("UPDATE topics SET last_touched_at=? WHERE id=?").run(
        "2000-01-01T00:00:00.000Z",
        id,
      );
    } finally {
      db.close();
    }
    await mcp("update", { id, nudged_at: new Date().toISOString() });
    await cli("add", "Queue", "--status", "queued");
    expect(await cli("stale", "7")).toMatchObject({ topics: [{ id }] });
    expect(await mcp("list")).toMatchObject({ topics: [{ status: "queued" }, { id }] });
    await cli("update", id, "--next-action", "Ship");
    expect(await mcp("list", { stale_days: 7 })).toEqual({ topics: [] });
    expect(await mcp("close", { id, summary: "Shipped" })).toMatchObject({
      topic: { id, status: "done", summary: "Shipped" },
    });
    expect(await cli("list")).toMatchObject({ topics: [{ title: "Queue" }] });
    const next = (await cli("add", "Launch revised")) as { topic: { id: string } };
    expect(next.topic.id).not.toBe(id);
    await cli("close", next.topic.id, "--status", "dropped");
    expect(await mcp("list", { status: "dropped" })).toMatchObject({
      topics: [{ id: next.topic.id }],
    });
    expect(await cli("list", "--all")).toEqual(await mcp("list", { include_closed: true }));
    expect(topicUpdates.length).toBeGreaterThanOrEqual(11);
  } finally {
    unsubEvents();
    await client.close();
    await daemon.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
