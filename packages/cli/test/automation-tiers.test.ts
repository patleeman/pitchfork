import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionApi } from "@pitchfork/runtime";
import { createAlertsExtension } from "../src/extensions/alerts.js";
import { createAutomationsExtension } from "../src/extensions/automations.js";

let db: DatabaseSync;
let dataDir: string;
let service: { start(): void; stop(): void };
let thread: Record<string, unknown>;
const forkThread = vi.fn(
  async (_caller: unknown, _input: { onAutomationCreated: (value: typeof thread) => void }) =>
    thread,
);
const wakeAutomationFailure = vi.fn(async () => {});
const askHuman = vi.fn(async () => {});
const interruptOwner = vi.fn(async () => ({ interrupted: true }));

function boot() {
  const tools = new Map<string, Parameters<ExtensionApi["registerTool"]>[1]>();
  const actions = new Map<string, Parameters<ExtensionApi["registerAction"]>[1]>();
  let command!: Parameters<ExtensionApi["registerCommand"]>[1];
  let view!: Parameters<ExtensionApi["registerView"]>[1];
  let listener!: Parameters<ExtensionApi["onEvent"]>[0];
  const api: Partial<ExtensionApi> = {
    dataDir,
    openSqlite: () => db,
    runtime: {
      forkThread,
      askHuman,
      interruptOwner,
      wakeAutomationFailure,
      store: {
        ledger: { getThread: () => thread },
        threadLogs: {
          getEvent: () => ({
            kind: "message",
            actor: "supervisor",
            automationTrigger: thread.trigger,
          }),
        },
      },
    } as unknown as ExtensionApi["runtime"],
    registerTool: (def, fn) => {
      tools.set(def.name, fn);
    },
    registerAction: (id, fn) => {
      actions.set(id, fn);
    },
    registerCommand: (_, fn) => {
      command = fn;
    },
    registerView: (_, fn) => {
      view = fn;
    },
    registerService: (handle) => {
      service = handle;
    },
    emitUpdate: vi.fn(),
    onEvent: (fn) => {
      listener = fn;
      return () => {};
    },
  };
  createAutomationsExtension({ tickIntervalMs: 50 }).setup(api as ExtensionApi);
  service.start();
  return {
    command,
    view,
    runtime: api.runtime,
    call: (name: string, args = {}) =>
      tools.get("automation_" + name)!(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        args,
      ),
    action: (id: string, args: Record<string, unknown>) => actions.get(id)!(args),
    emit: () =>
      listener({ type: "thread_updated", thread } as unknown as Parameters<typeof listener>[0]),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  db = new DatabaseSync(":memory:");
  dataDir = mkdtempSync(join(tmpdir(), "automation-tiers-"));
  thread = { id: "thr_test", role: "worker", status: "active" };
});

afterEach(() => {
  service.stop();
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
  vi.useRealTimers();
});

const agent = {
  name: "check",
  mode: "agent",
  role: "worker",
  prompt: "check",
  schedule_kind: "manual",
};
const scheduled = {
  ...agent,
  schedule_kind: "once",
  run_at: "2020-01-01T00:00:00Z",
  wake_tier: "silent",
};
const pass = {
  origin: "automation",
  parentId: "main",
  landSummary: "[PASS]",
  status: "landed",
  verification: { checks: [{ name: "scheduled-automation-pass", passed: true }] },
};

it("migrates existing rows in place and round-trips tiers through tools, commands and forms", async () => {
  boot().call("create", agent);
  service.stop();
  db.exec("ALTER TABLE automations DROP COLUMN wake_tier");
  const { call, command, action, view } = boot();
  expect(call("get", { id: "check" })).toMatchObject({
    automation: { wakeTier: "batched", prompt: "check" },
  });
  call("update", { id: "check", wake_tier: "silent" });
  expect((await command(["get", "check"])).output).toContain("wake: silent");
  await command(["update", "check", "--wake-tier", "urgent"]);
  expect(call("list")).toMatchObject({ automations: [{ wakeTier: "urgent" }] });
  const rendered = await view();
  if (rendered.kind !== "list_detail") throw new Error("Expected automation list");
  expect(rendered.items[0]?.detailMarkdown).toContain("urgent");
  expect(rendered.items[0]?.actions?.find((a) => a.id === "edit")?.fields).toContainEqual(
    expect.objectContaining({ name: "wake_tier", defaultValue: "urgent" }),
  );
  expect(rendered.globalActions?.[0]?.fields).toContainEqual(
    expect.objectContaining({
      name: "wake_tier",
      defaultValue: "batched",
      options: ["silent", "batched", "urgent"],
    }),
  );
  await action("edit", { id: "check", wake_tier: "batched" });
  await action("create", { ...agent, name: "second", wake_tier: "silent" });
  await command(["create", "third", "--prompt", "check", "--wake-tier", "urgent"]);
  expect((await command(["list"])).output).toMatch(
    /check .*batched.*\n.*second .*silent.*\n.*third .*urgent/,
  );
  expect(() => call("update", { id: "check", wake_tier: null })).toThrow(/wake_tier/);
  await expect(command(["create", "bad", "--wake-tier", "invalid"])).rejects.toThrow(/wake_tier/);
  expect(() => action("edit", { id: "check", wake_tier: "invalid" })).toThrow(/wake_tier/);
  await call("run", { id: "second" });
  expect(forkThread).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      automationTrigger: "manual",
      origin: "automation",
      wakeTier: "urgent",
    }),
  );
});

it("wakes main once on restart before fork publication with notifications off", async () => {
  const api = boot();
  api.call("create", { ...scheduled, notify_on_error: false });
  await vi.advanceTimersByTimeAsync(50);
  service.stop();
  db.exec("UPDATE automation_runs SET thread_id = NULL");
  const recovered = boot();
  expect(recovered.call("runs", { id: "check" })).toMatchObject({ runs: [{ status: "failed" }] });
  service.stop();
  boot();
  expect(wakeAutomationFailure).toHaveBeenCalledTimes(1);
  expect(askHuman).not.toHaveBeenCalled();
});

it.each(["fast", "event", "restart"])(
  "records a verified scheduled pass once without notifying (%s)",
  async (path) => {
    const api = boot();
    api.call("create", { ...scheduled, notify_on_error: true, timeout_sec: 1 });
    if (path === "fast") Object.assign(thread, pass);
    await vi.advanceTimersByTimeAsync(50);
    expect(forkThread).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        automationTrigger: "schedule",
        origin: "automation",
        wakeTier: "silent",
      }),
    );
    Object.assign(thread, pass);
    if (path === "restart") {
      service.stop();
      boot();
    } else api.emit();
    await vi.advanceTimersByTimeAsync(1100);
    expect(api.call("runs", { id: "check" })).toMatchObject({
      runs: [
        { status: "succeeded", stdout: expect.stringContaining("[PASS] Auto-landed"), stderr: "" },
      ],
    });
    expect(askHuman).not.toHaveBeenCalled();
    expect(interruptOwner).not.toHaveBeenCalled();
    expect(forkThread).toHaveBeenCalledTimes(1);
  },
);

it.each(["failed", "timed_out", "interrupted", "fork error", "ready_to_land"])(
  "handles %s and honors notify_on_error",
  async (status) => {
    for (const notify of [true, false]) {
      const api = boot();
      thread.status = "active";
      wakeAutomationFailure.mockClear();
      if (status === "fork error") forkThread.mockRejectedValueOnce(new Error("fork error"));
      api.call("create", { ...scheduled, timeout_sec: 1, notify_on_error: notify });
      await vi.advanceTimersByTimeAsync(50);
      if (status === "timed_out") await vi.advanceTimersByTimeAsync(1000);
      thread.status = status;
      api.emit();
      const expected =
        status === "ready_to_land" ? "succeeded" : status === "timed_out" ? status : "failed";
      expect(api.call("runs", { id: "check" })).toMatchObject({
        runs: [{ status: expected, stdout: expect.not.stringContaining("[PASS]") }],
      });
      expect(wakeAutomationFailure).toHaveBeenCalledTimes(status === "fork error" ? 1 : 0);
      expect(askHuman).toHaveBeenCalledTimes(notify && expected !== "succeeded" ? 1 : 0);
      expect(interruptOwner).toHaveBeenCalledTimes(status === "timed_out" ? 1 : 0);
      if (status === "timed_out")
        expect(interruptOwner).toHaveBeenCalledWith("thr_test", "automation_timeout");
      api.call("delete", { id: "check" });
      service.stop();
      vi.clearAllMocks();
    }
  },
);

it.each([true, false])(
  "keeps only run-owned failures and verified passes out of alerts (notify=%s)",
  async (notify) => {
    const runs = boot();
    let listener!: Parameters<ExtensionApi["onEvent"]>[0];
    const api = {
      openSqlite: () => db,
      settings: { define: vi.fn(), onChange: vi.fn(), get: () => ({}) },
      runtime: runs.runtime,
      registerService: vi.fn(),
      registerTool: vi.fn(),
      registerView: vi.fn(),
      registerAction: vi.fn(),
      registerInboxProvider: vi.fn(),
      registerCommand: vi.fn(),
      emitUpdate: vi.fn(),
      onEvent: (fn: typeof listener) => {
        listener = fn;
      },
    };
    createAlertsExtension().setup(api as unknown as ExtensionApi);
    Object.assign(thread, pass, { trigger: "schedule", wakeTier: "urgent" });
    const land = () =>
      listener({
        type: "ledger_entry",
        entry: { kind: "thread_land", threadId: "thr_test", summary: "[PASS]" },
      } as unknown as Parameters<typeof listener>[0]);
    land();
    thread.status = "active";
    runs.call("create", { ...scheduled, notify_on_error: notify });
    await vi.advanceTimersByTimeAsync(50);
    thread.status = "failed";
    runs.emit();
    listener({ type: "thread_updated", thread } as unknown as Parameters<typeof listener>[0]);
    expect(db.prepare("SELECT read FROM alerts").all()).toEqual([{ read: 1 }, { read: 1 }]);
    expect(askHuman).toHaveBeenCalledTimes(notify ? 1 : 0);
    thread.status = "landed";
    thread.trigger = "manual";
    land();
    delete thread.verification;
    thread.trigger = "schedule";
    land();
    await vi.advanceTimersByTimeAsync(1);
    thread.status = "failed";
    listener({ type: "thread_updated", thread } as unknown as Parameters<typeof listener>[0]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE read = 0").get()).toEqual({ n: 1 });
  },
);

it("records a recovered failed worker once and preserves manual timeout monitoring", async () => {
  const api = boot();
  api.call("create", { ...agent, timeout_sec: 1, notify_on_error: true });
  await api.call("run", { id: "check" });
  service.stop();
  thread.status = "failed";
  const recovered = boot();
  expect(recovered.call("runs", { id: "check" })).toMatchObject({ runs: [{ status: "failed" }] });
  expect(askHuman).toHaveBeenCalledTimes(1);
  thread.status = "active";
  await recovered.call("run", { id: "check" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(interruptOwner).toHaveBeenCalledWith("thr_test", "automation_timeout");
  expect(askHuman).toHaveBeenCalledTimes(2);
});

it("starts the timeout at fork publication even when provider startup stalls", async () => {
  const api = boot();
  const startup = Promise.withResolvers<typeof thread>();
  forkThread.mockImplementationOnce((_caller, input) => {
    input.onAutomationCreated(thread);
    return startup.promise;
  });
  api.call("create", { ...scheduled, timeout_sec: 1 });
  await vi.advanceTimersByTimeAsync(1050);
  expect(interruptOwner).toHaveBeenCalledWith("thr_test", "automation_timeout");
  startup.resolve(thread);
  await vi.advanceTimersByTimeAsync(1);
  expect(api.call("runs", { id: "check" })).toMatchObject({ runs: [{ status: "timed_out" }] });
});
