import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { createTasksExtension } from "../src/extensions/tasks.js";

it.each(["turn_finished", "inbox_updated"])(
  "drains main exactly once after %s",
  async (trigger) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-tasks-"));
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const prompts: string[] = [];
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        prompts.push(input.text);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        if (input.text === "first") {
          started.resolve();
          await release.promise;
        }
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const runtime = new PitchforkRuntime({
      store,
      providers,
      wiki: new GitWikiStore(path.join(dir, "wiki")),
      config: resolveRuntimeConfig({ defaultProvider: "mock" }),
    });
    const host = new ExtensionHost({ runtime, mcp: new PitchforkMcpServer(runtime), dataDir: dir });
    const queue = async () => (await host.invokeAction("tasks", "queue_state", {})).data;
    try {
      await host.register(createTasksExtension());
      await host.startServices();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const first = runtime.sendMainMessage("first");
      await started.promise;
      const queued = await host.invokeAction("tasks", "enqueue", { text: "follow-up" });
      expect(queued.data).toMatchObject({ dispatched: false });
      release.resolve();
      await first;

      if (trigger === "inbox_updated") {
        // A blocker arrives after turn_finished scheduled the drain, before it fires.
        const item = store.ledger.upsertInboxItem({
          sourceKind: "test",
          sourceId: "review",
          title: "Blocking review",
          priority: 10,
        });
        await vi.advanceTimersByTimeAsync(25);
        expect(await queue()).toMatchObject({ items: [{ state: "open", title: "follow-up" }] });
        expect(runtime.claimInbox("main", item.id)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(25);
        expect(prompts).toEqual(["first"]);
        expect(await queue()).toMatchObject({ items: [{ state: "open", title: "follow-up" }] });
        store.ledger.setInboxStatus(item.id, "dismissed");
        runtime.inboxChanged();
        runtime.inboxChanged();
      }

      await vi.advanceTimersByTimeAsync(24);
      expect(prompts).toEqual(["first"]);
      await vi.advanceTimersByTimeAsync(26);
      expect(prompts).toEqual(["first", "follow-up"]);
      expect(await queue()).toMatchObject({ items: [], settings: { activeTaskId: null } });
    } finally {
      release.resolve();
      vi.useRealTimers();
      await host.stopAll();
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
