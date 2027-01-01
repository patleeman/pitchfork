import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { translatePiRpcLine } from "@pitchfork/providers";
import { PitchforkRuntime, ProviderRegistry, resolveRuntimeConfig } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { expect, it } from "vitest";

it.each([
  { route: "reflection", reply: "" },
  { route: "reflection", reply: '{"outcome":"noop"}' },
  { route: "reflection", reply: "No wiki updates needed." },
  { route: "reflection", reply: '{"outcome":"recommendations","summary":"Review A"}' },
  { route: "main", reply: "" },
  { route: "main", reply: "Review A" },
])("uses only the Pi retry reply '$reply' for $route", async ({ route, reply }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-pi-retry-"));
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  const reflection = route === "reflection";
  const failed = reflection ? '{"outcome":"noop"}' : "Choose betw";
  let snapshot: string | undefined;
  providers.register(
    new MockProviderAdapter("pi", async function* () {
      const state = { accumulatedText: "" };
      const translate = (frame: object) => translatePiRpcLine(JSON.stringify(frame), state).events;
      const delta = (text: string) =>
        translate({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: text },
        });
      yield* delta(failed);
      yield* translate({ type: "agent_end", willRetry: true });
      snapshot = runtime.listActiveTurns()[0]?.streamingText;
      if (reply) yield* delta(reply);
      yield* translate({
        type: "agent_end",
        messages: [{ role: "assistant", stopReason: "stop" }],
      });
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({
      defaultProvider: "pi",
      attention: { idleDebounceMs: 0 },
    }),
  });
  const resets: string[] = [];
  runtime.onEvent((event) => {
    if (event.type === "output_reset") resets.push(event.ownerId);
  });
  try {
    if (reflection) {
      const thread = await runtime.forkThread(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          role: "worker",
          title: "Reflection",
          goal: "Review",
          prompt: "Reflect",
          wikiPaths: ["/root.md"],
          origin: "reflection",
          wakeTier: "silent",
        },
      );
      await expect
        .poll(() => store.ledger.getThread(thread.id)?.status)
        .toBe(reply ? "ready_to_land" : "failed");
      expect(store.ledger.getThread(thread.id)?.verification).toBeUndefined();
      expect(resets).toEqual([thread.id]);
      expect(store.threadLogs.getEvent(thread.logPath, 2)).toMatchObject({
        kind: "error",
        code: "output_reset",
        retryable: true,
      });
      if (reply) {
        expect(store.threadLogs.getEvent(thread.logPath, 3)).toMatchObject({
          actor: "assistant",
          text: reply,
        });
      }
    } else {
      await runtime.sendMainMessage("Review");
      expect(
        store.ledger
          .readTail(10, ["message"])
          .filter((m) => m.kind === "message" && m.role === "assistant"),
      ).toMatchObject([{ text: reply }]);
      expect(resets).toEqual(["main"]);
    }
    expect(snapshot).toBe("");
  } finally {
    await runtime.shutdown();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
