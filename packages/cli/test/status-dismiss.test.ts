import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import type {
  ActiveSegment,
  CanonicalEvent,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  TurnInput,
} from "@pitchfork/core";
import { ProviderRegistry } from "@pitchfork/runtime";
import { describe, expect, it } from "vitest";

class MockAdapter implements ProviderAdapter {
  #counter = 0;

  id(): string {
    return "mock";
  }

  capabilities(): ProviderCapabilities {
    return {
      supportsResume: true,
      supportsNativeCompaction: false,
      supportsModelSwitch: true,
      supportsSteer: false,
      supportsApprovals: false,
      supportsReasoningLevels: false,
      supportsTranscriptRead: false,
    };
  }

  async health() {
    return { status: "ok" as const };
  }

  async listModels() {
    return [];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      providerId: "mock",
      nativeSessionId: `seg_${++this.#counter}`,
    };
  }

  async resumeSegment(_record: unknown, config: SegmentConfig): Promise<ActiveSegment> {
    return this.startSegment(config);
  }

  async *sendTurn(_active: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
    yield { kind: "turn_completed", status: "completed", finalText: "Done." };
  }

  async resolveInteraction(): Promise<void> {}

  async stopSegment(): Promise<void> {}
}

describe("POST /api/v1/status/dismiss and enhanced inbox dismiss", () => {
  it("permanently clears ask_human approvals and ready_to_land automation threads from needsYou", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-status-dismiss-"));
    const apiToken = "dismiss-secret";
    const providers = new ProviderRegistry();
    providers.register(new MockAdapter());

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

    try {
      const store = daemon.runtime.store;
      const now = new Date().toISOString();

      // Seed a pending ask_human approval.
      const askApproval = store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: "Should we enable calm dismiss?",
          options: [{ id: "yes", label: "Yes" }],
        },
        createdAt: now,
      });

      // Seed a second pending ask_human approval via runtime to verify POST /api/v1/attention/:id/answer too.
      const inboxAskRes = await daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          question: "Ignore via inbox dismiss?",
          blocking: false,
        },
      );
      const inboxAskApproval = inboxAskRes.approval!;

      // Seed a ready_to_land automation thread.
      const autoThread = store.ledger.createThread({
        parentId: "main",
        rootAncestorId: "main",
        depth: 1,
        forkRef: "ent_auto",
        title: "Daily digest automation",
        goal: "Summarize overnight notes",
        role: "worker",
        origin: "automation",
        status: "ready_to_land",
        host: "local",
        wikiCommit: daemon.runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: path.join(dataDir, "threads", "thr_auto.jsonl"),
        createdAt: now,
      });

      // Also check that a failed worker thread appears in needsYou and is discarded on dismiss.
      const failedThread = store.ledger.createThread({
        parentId: "main",
        rootAncestorId: "main",
        depth: 1,
        forkRef: "ent_fail",
        title: "Flaky check worker",
        goal: "Run flaky check",
        role: "worker",
        status: "failed",
        host: "local",
        wikiCommit: daemon.runtime.wiki.getHeadCommit(),
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: path.join(dataDir, "threads", "thr_fail.jsonl"),
        createdAt: now,
      });

      // Verify initial status board surfaces the approvals and failed thread (and force-check inbox projection).
      const beforeBoardRes = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
      expect(beforeBoardRes.status).toBe(200);
      const beforeBoard = (await beforeBoardRes.json()) as {
        needsYou: { id: string; approvalId?: string; threadId?: string }[];
      };
      expect(beforeBoard.needsYou.some((i) => i.approvalId === askApproval.id)).toBe(true);
      expect(beforeBoard.needsYou.some((i) => i.approvalId === inboxAskApproval.id)).toBe(true);
      expect(beforeBoard.needsYou.some((i) => i.threadId === failedThread.id)).toBe(true);

      // Dismiss ask_human via POST /api/v1/status/dismiss.
      const d1 = await fetch(`${daemon.baseUrl}/api/v1/status/dismiss`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          itemId: `approval:${askApproval.id}`,
          approvalId: askApproval.id,
        }),
      });
      expect(d1.status).toBe(200);
      const d1Json = (await d1.json()) as { ok: boolean; settled: string[] };
      expect(d1Json.ok).toBe(true);
      expect(d1Json.settled).toContain(`approval:${askApproval.id}`);
      expect(store.ledger.getApproval(askApproval.id)?.status).toBe("answered");

      // Dismiss automation ready_to_land thread via POST /api/v1/status/dismiss
      // (acknowledges cleanly without writing waivedByHuman or fake verification).
      const d2 = await fetch(`${daemon.baseUrl}/api/v1/status/dismiss`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          itemId: `thread:${autoThread.id}`,
          threadId: autoThread.id,
        }),
      });
      expect(d2.status).toBe(200);
      const d2Json = (await d2.json()) as { ok: boolean; settled: string[] };
      expect(d2Json.settled).toContain(`thread:${autoThread.id}`);
      const dismissedAuto = store.ledger.getThread(autoThread.id);
      expect(dismissedAuto?.status).toBe("landed");
      expect(dismissedAuto?.verification).toBeUndefined();
      const autoLandEntry = store.ledger
        .readTail(20)
        .find((entry) => entry.kind === "thread_land" && entry.threadId === autoThread.id);
      expect(autoLandEntry?.kind).toBe("thread_land");
      if (autoLandEntry?.kind === "thread_land") {
        expect(autoLandEntry.landedBy).toBe("human:dismiss");
        expect(autoLandEntry.verification).toBeUndefined();
      }

      // Dismiss failed thread via POST /api/v1/status/dismiss (discards cleanly).
      const d3 = await fetch(`${daemon.baseUrl}/api/v1/status/dismiss`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          itemId: `thread:${failedThread.id}`,
          threadId: failedThread.id,
        }),
      });
      expect(d3.status).toBe(200);
      expect(store.ledger.getThread(failedThread.id)?.status).toBe("discarded");

      // Resolve second ask_human via canonical POST /api/v1/attention/:id/answer.
      const attRes = await fetch(`${daemon.baseUrl}/api/v1/attention`, { headers });
      const attSnap = (await attRes.json()) as {
        items: { id: string; legacyRef: string | null }[];
      };
      const attItem = attSnap.items.find((i) => i.legacyRef === inboxAskApproval.id);
      expect(attItem).toBeDefined();
      const d4 = await fetch(
        `${daemon.baseUrl}/api/v1/attention/${encodeURIComponent(attItem!.id)}/answer`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ text: "Dismissed" }),
        },
      );
      expect(d4.status).toBe(200);
      expect(store.ledger.getApproval(inboxAskApproval.id)?.status).toBe("answered");

      // Re-reading status board shows NONE of the dismissed items ever pop back.
      const afterBoardRes = await fetch(`${daemon.baseUrl}/api/v1/status-board`, { headers });
      expect(afterBoardRes.status).toBe(200);
      const afterBoard = (await afterBoardRes.json()) as {
        needsYou: { id: string; approvalId?: string; threadId?: string }[];
      };
      expect(afterBoard.needsYou.some((i) => i.approvalId === askApproval.id)).toBe(false);
      expect(afterBoard.needsYou.some((i) => i.approvalId === inboxAskApproval.id)).toBe(false);
      expect(afterBoard.needsYou.some((i) => i.threadId === autoThread.id)).toBe(false);
      expect(afterBoard.needsYou.some((i) => i.threadId === failedThread.id)).toBe(false);
    } finally {
      await daemon.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
