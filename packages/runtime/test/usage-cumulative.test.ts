import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  PitchforkRuntime,
  ProviderRegistry,
  type RuntimeEvent,
  resolveRuntimeConfig,
} from "../src/index.js";
import { MockProviderAdapter } from "../src/testing.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-usage-cum-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("PitchforkRuntime usage cumulative flag handling", () => {
  it("omits cumulativeSegment for Antigravity non-cumulative frames and sets it for cumulative snapshots", async () => {
    const dir = makeTempDir();
    const store = openDataStore(path.join(dir, "data"));
    const wiki = new GitWikiStore(path.join(dir, "data", "wiki"));

    let turnNum = 0;
    const adapter = new MockProviderAdapter("antigravity", async function* ({ input }) {
      turnNum++;
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (turnNum <= 2) {
        // Two consecutive non-cumulative fallback/per-step frames with identical totals.
        yield {
          kind: "usage",
          total: { inputTokens: 1_000, outputTokens: 100, cachedInputTokens: 200 },
          cumulative: false,
        };
      } else {
        // Cumulative result snapshot.
        yield {
          kind: "usage",
          total: { inputTokens: 5_000, outputTokens: 500, cachedInputTokens: 1_000 },
          cumulative: true,
        };
      }
      yield { kind: "turn_completed", status: "completed", finalText: `turn-${turnNum}` };
    });

    const providers = new ProviderRegistry();
    providers.register(adapter);
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "antigravity",
        defaultModel: "gemini-4-neon-high",
        autoWakeSupervisors: false,
      }),
    });

    const usageEvents: Array<Extract<RuntimeEvent, { type: "usage" }>> = [];
    runtime.onEvent((ev) => {
      if (ev.type === "usage") usageEvents.push(ev);
    });

    try {
      await runtime.sendMainMessage("First non-cumulative");
      await waitFor(() => usageEvents.length >= 1);
      await runtime.sendMainMessage("Second identical non-cumulative");
      await waitFor(() => usageEvents.length >= 2);
      await runtime.sendMainMessage("Third cumulative snapshot");
      await waitFor(() => usageEvents.length >= 3);

      expect(usageEvents[0]?.cumulativeSegment).toBeUndefined();
      expect(usageEvents[1]?.cumulativeSegment).toBeUndefined();
      expect(typeof usageEvents[2]?.cumulativeSegment).toBe("string");
      expect(usageEvents[2]?.cumulativeSegment?.length).toBeGreaterThan(0);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});
