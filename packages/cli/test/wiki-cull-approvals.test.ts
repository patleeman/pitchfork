import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSystemInstructions, ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { afterEach, describe, expect, it } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import {
  extractCullBatchIdFromApproval,
  isDismissCullApprovalDecision,
  stripCullBatchIds,
  wikiCullStoreFor,
} from "../src/extensions/wiki-cull.js";
import { startPitchforkDaemon } from "../src/server.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTestDaemon(mockReply: string) {
  const dataDir = makeTempDir("pf-cull-apr-");
  const config = loadDaemonConfig({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    defaultProvider: "mock",
  });
  const providers = new ProviderRegistry();
  providers.register(
    new MockProviderAdapter("mock", async function* () {
      yield { kind: "turn_completed", status: "completed", finalText: mockReply };
    }),
  );
  const daemon = await startPitchforkDaemon({
    config,
    providers,
    enableTriage: false,
  });
  daemon.runtime.wiki.applyCommit(
    "upsert",
    "/projects/example-stub/index.md",
    "---\ntitle: Example Stub\nsummary: Unused placeholder\n---\n\n## Context\n- Placeholder.\n",
    { reason: "seed stub", sourceEntries: ["test:seed"] },
  );
  daemon.runtime.wiki.applyCommit(
    "upsert",
    "/skills/example-skill.md",
    "---\ntitle: Example Skill\nsummary: Overlapping skill page\n---\n\n## Context\n- Content.\n",
    { reason: "seed skill", sourceEntries: ["test:seed"] },
  );
  const headers = {
    Authorization: `Bearer ${daemon.token}`,
    "Content-Type": "application/json",
  };
  return { daemon, headers, dataDir };
}

async function callMcpTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return (await res.json()) as {
    result?: { content?: { text?: string }[]; isError?: boolean };
    error?: { code?: number; message?: string };
  };
}

describe("autonomous supervisor-owned wiki-cull & strict legacy approval safety", () => {
  it("documents autonomous supervisor-owned wiki culling in Main hydrated system instructions", async () => {
    const { daemon } = await startTestDaemon("unused");
    try {
      const { instructions } = buildSystemInstructions(daemon.runtime.wiki, {
        ownerId: "main",
        role: "supervisor",
        wikiPaths: ["/root.md"],
      });
      expect(instructions).toContain("wiki_cull_run");
      expect(instructions).toContain("wiki_cull_apply");
      expect(instructions).toContain("wiki_cull_dismiss");
      expect(instructions).toContain("supervisor-auto");
      const wikiSkill = daemon.runtime.wiki.readRaw("/skills/pitchfork-wiki.md") ?? "";
      expect(wikiSkill).toContain("actual files");
      expect(wikiSkill).toContain("promote");
      expect(instructions).not.toMatch(/human-approved before deletion/i);
    } finally {
      await daemon.close();
    }
  });

  it("strictly links only ask_human user_question cull reviews (never provider/tool approvals or substrings)", () => {
    const batchId = "cull_01MB4ZZRFDGXJY5W5G6FTK94H8";
    expect(
      stripCullBatchIds(`Wiki cull audit ready for review (${batchId}): 2 pages need cleanup.`),
    ).toBe("Wiki cull audit ready for review: 2 pages need cleanup.");

    // Valid structured metadata on ask_human user_question
    expect(
      extractCullBatchIdFromApproval({
        source: "ask_human",
        request: {
          kind: "user_question",
          question: "Wiki cull audit ready: 2 proposals.",
          metadata: { kind: "wiki_cull_review", cullBatchId: batchId },
        },
      }),
    ).toBe(batchId);

    // Valid exact legacy prefix on ask_human user_question
    expect(
      extractCullBatchIdFromApproval({
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batchId}): summary.`,
        },
      }),
    ).toBe(batchId);

    // MUST reject provider tool approvals mentioning a cull_... ID
    expect(
      extractCullBatchIdFromApproval({
        source: "provider",
        request: {
          kind: "approval",
          title: `Inspect batch ${batchId}`,
          command: `curl /api/v1/wiki/cull/${batchId}/apply`,
        },
      }),
    ).toBeNull();

    // MUST reject unrelated user_question mentioning a cull_... ID mid-sentence
    expect(
      extractCullBatchIdFromApproval({
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Should I mention ${batchId} in the changelog?`,
        },
      }),
    ).toBeNull();

    // Dismiss classifier strictly ignores apply/approve and non-question decisions
    expect(isDismissCullApprovalDecision({ kind: "user_question", answers: ["Dismissed"] })).toBe(
      true,
    );
    expect(isDismissCullApprovalDecision({ kind: "user_question", answers: ["Apply"] })).toBe(
      false,
    );
    expect(isDismissCullApprovalDecision({ kind: "approval", decision: "deny" })).toBe(false);
    expect(isDismissCullApprovalDecision({ kind: "approval", decision: "allow" })).toBe(false);
  });

  it("never calls askHuman when a wiki-cull auditor completes", async () => {
    const auditJson = JSON.stringify({
      summary: "Found 1 unused stub and 1 trim candidate.",
      proposals: [
        {
          path: "/projects/example-stub/index.md",
          action: "delete",
          reason: "Zero hits placeholder",
        },
        {
          path: "/skills/example-skill.md",
          action: "trim",
          reason: "Overlaps native skill",
        },
        {
          path: "/projects/example-stub/notes.md",
          action: "promote",
          targetPath: "/domains/doctrine.md",
          reason: "Recurring rule belongs in doctrine",
        },
      ],
    });
    const { daemon } = await startTestDaemon(`\`\`\`json\n${auditJson}\n\`\`\``);
    try {
      const cullStore = wikiCullStoreFor(daemon.runtime)!;
      const run = await cullStore.triggerCullRun({ reason: "autonomous audit test" });
      await expect.poll(() => cullStore.getBatch(run.batchId)?.status).toBe("pending_review");

      await new Promise((r) => setTimeout(r, 50));
      expect(daemon.runtime.store.ledger.listApprovals("pending")).toEqual([]);
      expect(cullStore.getBatch(run.batchId)?.proposals).toHaveLength(3);
      // Verify the auditor worker prompt instructs reading actual files and proposing promotions/condensations.
      const thread = daemon.runtime.store.ledger.getThread(run.threadId)!;
      const firstEv = daemon.runtime.store.threadLogs.getEvent(thread.logPath, 1);
      const launchText = firstEv && firstEv.kind === "message" ? firstEv.text : "";
      expect(launchText).toContain("wiki_read");
      expect(launchText).toContain("high-traffic");
      expect(launchText).toContain("Condensing & combining lines");
      expect(launchText).toContain("Doctrine & shared-domain promotion");
      expect(launchText).toContain("Core back-port candidates");
      expect(launchText).toContain("wiki_propose");
    } finally {
      await daemon.close();
    }
  });

  it("enforces supervisor role and wiki scope on wiki_cull_apply and wiki_cull_dismiss and rejects dismissing applied batches", async () => {
    const { daemon, headers, dataDir } = await startTestDaemon("unused");
    try {
      const cullStore = wikiCullStoreFor(daemon.runtime)!;
      const mainToken = daemon.runtime.tokens.issue({
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
      });
      const workerThread = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "test",
        title: "Worker",
        goal: "test",
        role: "worker",
        origin: "fork",
        status: "active",
        wikiCommit: "head",
        wikiPaths: ["/root.md"],
        involvement: "hands-off",
        logPath: "worker.jsonl",
      });
      const workerToken = daemon.runtime.tokens.issue({
        ownerId: workerThread.id,
        role: "worker",
        ownedWikiScopes: ["/root.md"],
      });
      const otherSupToken = daemon.runtime.tokens.issue({
        ownerId: "thr_other_sup",
        role: "supervisor",
        ownedWikiScopes: ["/projects/other/"],
      });
      const scopedSupToken = daemon.runtime.tokens.issue({
        ownerId: "thr_scoped_sup",
        role: "supervisor",
        ownedWikiScopes: ["/projects/example-stub/"],
      });

      const batch = cullStore.createBatch({
        status: "pending_review",
        summary: "Supervisor cull batch",
        proposals: [
          {
            path: "/projects/example-stub/index.md",
            action: "delete",
            reason: "Unused placeholder",
          },
          {
            path: "/projects/already-gone/index.md",
            action: "delete",
            reason: "Already deleted earlier",
          },
          {
            path: "/skills/example-skill.md",
            action: "trim",
            reason: "Overlaps native skill",
          },
          {
            path: "/projects/example-stub/notes.md",
            action: "promote",
            targetPath: "/root.md",
            reason: "General rule promoted to root",
          },
        ],
      });

      // Seed both a legitimate legacy ask_human cull card AND an unrelated provider approval mentioning the batch ID.
      const legacyApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batch.id}): Supervisor cull batch (3 proposal(s)).`,
          blocking: false,
        },
      });
      const unrelatedProviderApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: {
          kind: "approval",
          title: `Run shell check mentioning ${batch.id}`,
          command: `echo ${batch.id}`,
        },
      });

      // Workers MUST be rejected.
      const deniedWorkerApply = await callMcpTool(daemon.baseUrl, workerToken, "wiki_cull_apply", {
        batch_id: batch.id,
      });
      expect(deniedWorkerApply.error ?? deniedWorkerApply.result?.isError).toBeTruthy();
      const deniedWorkerDismiss = await callMcpTool(
        daemon.baseUrl,
        workerToken,
        "wiki_cull_dismiss",
        { batch_id: batch.id },
      );
      expect(deniedWorkerDismiss.error ?? deniedWorkerDismiss.result?.isError).toBeTruthy();

      // Out-of-scope supervisors MUST be rejected on both apply and dismiss.
      const deniedScopeApply = await callMcpTool(daemon.baseUrl, otherSupToken, "wiki_cull_apply", {
        batch_id: batch.id,
      });
      expect(deniedScopeApply.error ?? deniedScopeApply.result?.isError).toBeTruthy();
      const deniedScopeDismiss = await callMcpTool(
        daemon.baseUrl,
        otherSupToken,
        "wiki_cull_dismiss",
        { batch_id: batch.id },
      );
      expect(deniedScopeDismiss.error ?? deniedScopeDismiss.result?.isError).toBeTruthy();
      // Batch includes /skills/example-skill.md, so /projects/example-stub/-only supervisor is also rejected.
      const partialScopeApply = await callMcpTool(
        daemon.baseUrl,
        scopedSupToken,
        "wiki_cull_apply",
        { batch_id: batch.id },
      );
      expect(partialScopeApply.error ?? partialScopeApply.result?.isError).toBeTruthy();
      expect(cullStore.getBatch(batch.id)?.status).toBe("pending_review");

      // Approving an unrelated provider approval mentioning the batch ID MUST NOT apply or dismiss the batch.
      await daemon.runtime.resolveInteraction(unrelatedProviderApproval.id, {
        kind: "approval",
        decision: "allow",
      });
      expect(cullStore.getBatch(batch.id)?.status).toBe("pending_review");
      expect(daemon.runtime.wiki.readNode("/projects/example-stub/index.md")).not.toBeNull();

      // Re-seed a pending provider approval mentioning the batch ID to confirm applying the batch does NOT resolve it.
      const pendingProviderMention = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: {
          kind: "approval",
          title: `Shell command ${batch.id}`,
          command: `rm -rf /tmp/${batch.id}`,
        },
      });

      // Main supervisor applies batch via MCP tool.
      const applyRpc = await callMcpTool(daemon.baseUrl, mainToken, "wiki_cull_apply", {
        batch_id: batch.id,
        reason: "Verified obsolete",
      });
      expect(applyRpc.error).toBeUndefined();
      expect(applyRpc.result?.isError).toBeFalsy();
      const applyResult = JSON.parse(applyRpc.result?.content?.[0]?.text ?? "{}") as {
        batch: { status: string };
        deletedPaths: string[];
        skippedPaths: string[];
        resolvedLegacyApprovals: number;
      };
      expect(applyResult.batch.status).toBe("approved");
      expect(applyResult.deletedPaths).toEqual(["/projects/example-stub/index.md"]);
      expect(applyResult.skippedPaths).toEqual([
        "/projects/already-gone/index.md",
        "/skills/example-skill.md",
        "/projects/example-stub/notes.md",
      ]);
      expect(applyResult.resolvedLegacyApprovals).toBe(1);
      expect(daemon.runtime.store.ledger.getApproval(legacyApproval.id)?.status).toBe("answered");
      expect(daemon.runtime.store.ledger.getApproval(pendingProviderMention.id)?.status).toBe(
        "pending",
      );

      // Git provenance uses supervisor:wiki-cull (not human:cull-approval).
      const wikiDir = path.join(dataDir, "wiki");
      const lastCommitMsg = execFileSync("git", ["-C", wikiDir, "log", "-1", "--format=%B"], {
        encoding: "utf8",
      });
      expect(lastCommitMsg).toContain("supervisor:wiki-cull");
      expect(lastCommitMsg).not.toContain("human:cull-approval");

      // Dismissing an already-applied batch MUST be rejected consistently across HTTP and MCP.
      const httpDismissApplied = await fetch(
        `${daemon.baseUrl}/api/v1/wiki/cull/${batch.id}/dismiss`,
        { method: "POST", headers },
      );
      expect(httpDismissApplied.status).toBe(409);
      const mcpDismissApplied = await callMcpTool(daemon.baseUrl, mainToken, "wiki_cull_dismiss", {
        batch_id: batch.id,
      });
      expect(mcpDismissApplied.error ?? mcpDismissApplied.result?.isError).toBeTruthy();

      // Dismissing a pending batch via MCP works and resolves its legacy approval without deleting files.
      const dismissBatch = cullStore.createBatch({
        status: "pending_review",
        summary: "Dismiss via MCP",
        proposals: [
          {
            path: "/skills/example-skill.md",
            action: "delete",
            reason: "Keep for now",
          },
        ],
      });
      const legacyDismissApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${dismissBatch.id}): Dismiss via MCP (1 proposal(s)).`,
          blocking: false,
        },
      });
      const dismissRpc = await callMcpTool(daemon.baseUrl, mainToken, "wiki_cull_dismiss", {
        batch_id: dismissBatch.id,
        reason: "Still useful",
      });
      expect(dismissRpc.error).toBeUndefined();
      expect(dismissRpc.result?.isError).toBeFalsy();
      expect(cullStore.getBatch(dismissBatch.id)?.status).toBe("rejected");
      expect(daemon.runtime.wiki.readNode("/skills/example-skill.md")).not.toBeNull();
      expect(daemon.runtime.store.ledger.getApproval(legacyDismissApproval.id)?.status).toBe(
        "answered",
      );
    } finally {
      await daemon.close();
    }
  });

  it("never deletes wiki files from approval resolution text alone, while still syncing explicit dismiss", async () => {
    const { daemon, headers } = await startTestDaemon("unused");
    try {
      const cullStore = wikiCullStoreFor(daemon.runtime)!;
      const batch = cullStore.createBatch({
        status: "pending_review",
        summary: "Safety test batch",
        proposals: [
          {
            path: "/projects/example-stub/index.md",
            action: "delete",
            reason: "Unused placeholder",
          },
        ],
      });

      // Even explicit "Applied" text on a legacy approval MUST NOT delete wiki files.
      const applyTextApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batch.id}): Safety test batch (1 proposal(s)).`,
          blocking: false,
        },
      });
      await daemon.runtime.resolveInteraction(applyTextApproval.id, {
        kind: "user_question",
        answers: ["Applied"],
        freeText: "Applied",
      });
      expect(cullStore.getBatch(batch.id)?.status).toBe("pending_review");
      expect(daemon.runtime.wiki.readNode("/projects/example-stub/index.md")).not.toBeNull();

      // Ambiguous free text MUST NOT dismiss or delete.
      const ambiguousApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batch.id}): Safety test batch (1 proposal(s)).`,
          blocking: false,
        },
      });
      await daemon.runtime.resolveInteraction(ambiguousApproval.id, {
        kind: "user_question",
        answers: ["let me inspect this page first"],
        freeText: "let me inspect this page first",
      });
      expect(cullStore.getBatch(batch.id)?.status).toBe("pending_review");
      expect(daemon.runtime.wiki.readNode("/projects/example-stub/index.md")).not.toBeNull();

      // Explicit Dismissed on a legacy approval syncs dismissal cleanly.
      const dismissApproval = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batch.id}): Safety test batch (1 proposal(s)).`,
          blocking: false,
        },
      });
      await daemon.runtime.resolveInteraction(dismissApproval.id, {
        kind: "user_question",
        answers: ["Dismissed"],
        freeText: "Dismissed",
      });
      expect(cullStore.getBatch(batch.id)?.status).toBe("rejected");
      expect(daemon.runtime.wiki.readNode("/projects/example-stub/index.md")).not.toBeNull();

      // HTTP /dismiss on a fresh batch resolves linked legacy approval.
      const batch2 = cullStore.createBatch({
        status: "pending_review",
        summary: "HTTP dismiss batch",
        proposals: [
          {
            path: "/projects/example-stub/index.md",
            action: "delete",
            reason: "Unused placeholder",
          },
        ],
      });
      const legacyDismiss2 = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "ask_human",
        request: {
          kind: "user_question",
          question: `Wiki cull audit ready for review (${batch2.id}): HTTP dismiss batch (1 proposal(s)).`,
          blocking: false,
        },
      });
      const dismissRes = await fetch(`${daemon.baseUrl}/api/v1/wiki/cull/${batch2.id}/dismiss`, {
        method: "POST",
        headers,
      });
      expect(dismissRes.status).toBe(200);
      expect(cullStore.getBatch(batch2.id)?.status).toBe("rejected");
      expect(daemon.runtime.store.ledger.getApproval(legacyDismiss2.id)?.status).toBe("answered");
    } finally {
      await daemon.close();
    }
  });
});
