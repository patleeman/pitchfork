import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  PitchforkRuntime,
  resolveRuntimeConfig,
  type ExtensionApi,
  type ExtensionServiceHandle,
} from "@pitchfork/runtime";
import { SqliteLedgerStore } from "@pitchfork/store";
import { createAlertsExtension } from "../src/extensions/alerts.js";
import { createPushNotificationsExtension } from "../src/extensions/push-notifications.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function fixture(alerts = false) {
  vi.useFakeTimers();
  const ledger = new SqliteLedgerStore(":memory:");
  const db = new DatabaseSync(":memory:");
  const runtime = new PitchforkRuntime({
    store: { ledger } as never,
    providers: {} as never,
    wiki: {} as never,
    config: resolveRuntimeConfig({
      defaultProvider: "mock",
      attention: {},
    }),
  });
  const fetch = vi.fn(
    async (_url: string, _opts: RequestInit) => new Response(null, { status: 204 }),
  );
  vi.stubGlobal("fetch", fetch);
  const services: ExtensionServiceHandle[] = [];
  const subscriptions: (() => void)[] = [];
  const onEvent = vi.fn<ExtensionApi["onEvent"]>((listener) => {
    const unsubscribe = runtime.onEvent(listener);
    subscriptions.push(unsubscribe);
    return unsubscribe;
  });
  async function start() {
    const extension = alerts ? createAlertsExtension() : createPushNotificationsExtension();
    await extension.setup({
      settings: {
        define() {},
        onChange() {},
        get: () => ({ webhookUrl: "https://example.test", command: "true" }),
      },
      registerInboxProvider() {},
      dataDir: ".",
      runtime,
      openSqlite: () => db,
      onEvent,
      registerRoute() {},
      registerView() {},
      registerAction() {},
      registerCommand() {},
      registerTool() {},
      emitUpdate() {},
      registerService(s: ExtensionServiceHandle) {
        services.push(s);
      },
    } as unknown as ExtensionApi);
    for (const service of services) await service.start();
    await vi.advanceTimersByTimeAsync(0);
  }
  async function stop() {
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe();
    for (const service of services.splice(0)) await service.stop();
  }
  cleanups.push(async () => {
    await stop();
    db.close();
    ledger.close();
  });
  const channel = (id: string) =>
    db
      .prepare(`INSERT INTO notify_channels VALUES (?, 'webhook', ?, NULL, 'info', 1, '')`)
      .run(id, "https://example.test/" + id);
  const add = (id: string, priority: 10 | 20 = 10) =>
    ledger.upsertInboxItem({
      id,
      sourceKind: "supervisor",
      sourceId: id,
      priority,
      title: id,
      body: "x".repeat(5000),
    });
  await start();
  if (!alerts) channel("a");
  return {
    ledger,
    db,
    runtime,
    fetch,
    channel,
    add,
    start,
    stop,
    event: onEvent.mock.calls[0]![0],
  };
}

it("ignores raw events, lower priorities, silent and unverified sources, and cancels during grace", async () => {
  const { runtime, event, ledger, fetch, add } = await fixture();
  for (const type of [
    "approval_created",
    "wiki_proposal_created",
    "thread_updated",
    "ledger_entry",
  ]) {
    event({ type, thread: { status: "ready_to_land" }, entry: { kind: "thread_land" } } as never);
  }
  add("review", 20);
  add("cancel");
  for (const sourceKind of ["extension", "approval", "thread", "wiki", "supervisor"]) {
    ledger.upsertInboxItem({
      sourceKind,
      sourceId: "missing",
      priority: 10,
      title: sourceKind,
      wakeTier: sourceKind === "supervisor" ? "silent" : "urgent",
    });
  }
  runtime.inboxChanged();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(fetch).not.toHaveBeenCalled();
  ledger.setInboxStatus("cancel", "resolved");
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).not.toHaveBeenCalled();
  runtime.updateConfig({ attention: { ...runtime.config.attention, maxPriority: 20 } });
  runtime.inboxChanged();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledOnce();
});

it("waits for all TUI clients and keeps the original deadline across restart", async () => {
  const { runtime, ledger, fetch, add, start, stop } = await fixture();
  add("a/b&c");
  ledger.claimInboxBundle();
  runtime.inboxChanged();
  await vi.advanceTimersByTimeAsync(20_000);
  await stop();
  await start();
  await vi.advanceTimersByTimeAsync(3000);
  runtime.reportClientActivity({ clientId: "tui", surface: "composer", state: "typing" });
  await vi.advanceTimersByTimeAsync(5000);
  runtime.reportClientActivity({ clientId: "second-tui", surface: "selector", state: "active" });
  await vi.advanceTimersByTimeAsync(7999);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledOnce();
  const payload = JSON.parse(String(fetch.mock.calls[0]![1].body));
  expect(payload).not.toHaveProperty("url");
  expect(payload.data).not.toHaveProperty("url");
  expect(payload.body).toHaveLength(500);
  expect(payload.data.itemId).toBe("a/b&c");
});

it("consumes ambiguous attempts and resumes only unclaimed destinations after a partial send", async () => {
  const { runtime, fetch, add, start, stop, channel, db } = await fixture();
  channel("b");
  channel("c");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  fetch.mockResolvedValueOnce(new Response()).mockImplementationOnce(async () => {
    runtime.reportClientActivity({ clientId: "second-tui", state: "typing", surface: "composer" });
    throw new Error("connection lost");
  });
  add("decision");
  runtime.inboxChanged();
  runtime.inboxChanged();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(errors).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledTimes(2);
  await stop();
  await start();
  await vi.advanceTimersByTimeAsync(8000);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(
    ["a", "b", "c"].map((id) => "https://example.test/" + id),
  );
  expect(
    db
      .prepare("SELECT state FROM inbox_push_delivery ORDER BY destination_id")
      .all()
      .map((r) => r.state),
  ).toEqual(["delivered", "failed", "delivered"]);
  await stop();
  await start();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("honors snooze expiry and discards pending work for dismissed rows", async () => {
  const { runtime, ledger, db, fetch, add } = await fixture();
  add("deferred");
  add("dismiss");
  ledger.setInboxStatus("deferred", "snoozed", new Date(Date.now() + 45_000).toISOString());
  runtime.inboxChanged();
  await vi.advanceTimersByTimeAsync(1000);
  ledger.setInboxStatus("dismiss", "dismissed");
  runtime.inboxChanged();
  await vi.advanceTimersByTimeAsync(43_999);
  expect(fetch).not.toHaveBeenCalled();
  expect(db.prepare("SELECT item_id FROM inbox_push WHERE state='pending'").all()).toEqual([
    { item_id: "deferred" },
  ]);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledOnce();
});

it("rechecks provider verification between destinations even without an Inbox update", async () => {
  const { runtime, ledger, fetch, channel } = await fixture();
  channel("b");
  const row = ledger.upsertInboxItem({
    sourceKind: "task",
    sourceId: "request",
    priority: 10,
    title: "Task",
  });
  const live = new Set([row.id]);
  runtime.setInboxProjection(async () => runtime.setVerifiedProviderItems(new Set(live)));
  await runtime.refreshInbox();
  fetch.mockImplementationOnce(async () => {
    live.clear();
    return new Response();
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetch).toHaveBeenCalledOnce();
  live.add(row.id);
  await runtime.refreshInbox();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("resumes a deferred alert command inside cooldown without repeating the webhook", async () => {
  const { runtime, fetch, add, db, stop } = await fixture(true);
  runtime.updateConfig({ attention: { ...runtime.config.attention, maxPriority: 20 } });
  fetch.mockImplementationOnce(async () => {
    runtime.reportClientActivity({ clientId: "second-tui", state: "typing", surface: "composer" });
    return new Response();
  });
  add("review", 20);
  runtime.inboxChanged();
  const deliveries = db.prepare(
    "SELECT destination_id, state FROM inbox_push_delivery ORDER BY destination_id",
  );
  await vi.advanceTimersByTimeAsync(37_999);
  const webhook = { destination_id: "webhook", state: "delivered" };
  expect(deliveries.all()).toEqual([webhook]);
  await vi.advanceTimersByTimeAsync(1);
  await stop();
  expect(deliveries.all()).toEqual([{ destination_id: "command", state: "delivered" }, webhook]);
  expect(fetch).toHaveBeenCalledOnce();
});
