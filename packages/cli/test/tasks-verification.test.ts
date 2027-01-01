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
import { readInbox } from "../src/inbox.js";

it.each(["omission", "failure", "direct read failure"])(
  "dispatches a blocked task once after provider %s",
  async (mode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-tasks-"));
    const store = openDataStore(dir);
    const providers = new ProviderRegistry();
    const prompts: string[] = [];
    providers.register(
      new MockProviderAdapter("mock", async function* ({ input }) {
        prompts.push(input.text);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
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
      const snapshot = vi.spyOn(host, "inboxSnapshot").mockResolvedValue({
        items: [
          {
            extensionId: "review",
            id: "a",
            category: "review",
            severity: "urgent",
            title: "Review",
            body: "Pending",
          },
        ],
        tasksSummary: undefined,
        complete: new Set<string>(),
      });
      runtime.setInboxProjection(async () => {
        await readInbox(runtime, host);
      });
      const [blocker] = (await readInbox(runtime, host)).canonicalItems;
      expect(blocker?.priority).toBe(10);
      const queued = await host.invokeAction("tasks", "enqueue", { text: "follow-up" });
      expect(queued.data).toMatchObject({ dispatched: false });
      await vi.advanceTimersByTimeAsync(100);
      expect(prompts).toEqual([]);
      expect(await queue()).toMatchObject({ items: [{ state: "open", title: "follow-up" }] });

      if (mode !== "omission") {
        snapshot.mockRejectedValue(new Error("offline"));
        await expect(
          mode === "failure" ? runtime.refreshInbox() : readInbox(runtime, host),
        ).rejects.toThrow("offline");
      } else {
        snapshot.mockResolvedValue({
          items: [],
          tasksSummary: undefined,
          complete: new Set<string>(),
        });
        await runtime.refreshInbox();
      }
      expect(store.ledger.getInboxItem(blocker!.id)?.status).toBe("queued");
      await vi.advanceTimersByTimeAsync(100);
      expect(prompts).toEqual(["follow-up"]);
      expect(await queue()).toMatchObject({ items: [], settings: { activeTaskId: null } });
    } finally {
      vi.useRealTimers();
      await host.stopAll();
      await runtime.shutdown();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
