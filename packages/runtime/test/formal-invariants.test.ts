import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovalId, LedgerEntry, OwnerId, ThreadId } from "@pitchfork/core";
import {
  deriveOwnedWikiScopes,
  isPathWithinOwnedScopes,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-formal-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Deterministic Mulberry32 PRNG for reproducible fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// PART 1: Exhaustive BFS Model Checker for `formal/PitchforkCore.tla`
// ============================================================================

interface AbstractThread {
  readonly id: number;
  readonly parent: number | "main";
  readonly depth: number;
  readonly role: "supervisor" | "worker";
  readonly status: "active" | "ready_to_land" | "landed" | "discarded" | "interrupted";
  readonly reqVerify: boolean;
  readonly verified: boolean;
}

interface AbstractState {
  readonly threads: readonly AbstractThread[];
  readonly activeSegs: Readonly<Record<string, number>>;
  readonly ledgerDepths: readonly number[];
  readonly providerApprovalsPending: number;
}

function encodeState(s: AbstractState): string {
  const ts = s.threads
    .map(
      (t) =>
        `${t.id}:${t.parent}:${t.depth}:${t.role[0]}:${t.status[0]}:${t.reqVerify ? 1 : 0}:${t.verified ? 1 : 0}`,
    )
    .join(",");
  const segs = Object.entries(s.activeSegs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(",");
  return `${ts}|${segs}|p=${s.providerApprovalsPending}|l=${s.ledgerDepths.length}`;
}

function unsealedDesc(threads: readonly AbstractThread[], rootId: number): AbstractThread[] {
  const byId = new Map(threads.map((t) => [t.id, t]));
  return threads.filter((t) => {
    if (t.id === rootId || t.status === "landed" || t.status === "discarded") return false;
    let cur: number | "main" = t.parent;
    while (cur !== "main") {
      if (cur === rootId) return true;
      cur = byId.get(cur)?.parent ?? "main";
    }
    return false;
  });
}

function checkAbstractSafety(s: AbstractState, maxDepth: number, maxActive: number): void {
  const activeCount = s.threads.filter(
    (t) => t.status === "active" || t.status === "ready_to_land",
  ).length;
  expect(activeCount).toBeLessThanOrEqual(maxActive);
  for (const t of s.threads) {
    expect(t.depth).toBeLessThanOrEqual(maxDepth);
    if (t.status === "landed" && t.reqVerify) {
      expect(t.verified).toBe(true);
    }
    if (t.status === "landed" || t.status === "discarded") {
      expect(s.activeSegs[String(t.id)] ?? 0).toBe(0);
    }
    if (t.parent !== "main") {
      const parent = s.threads.find((p) => p.id === t.parent)!;
      if (parent.status === "landed" || parent.status === "discarded") {
        expect(t.status === "landed" || t.status === "discarded").toBe(true);
      }
    }
  }
  for (const d of s.ledgerDepths) {
    expect(d).toBe(1);
  }
  for (const v of Object.values(s.activeSegs)) {
    expect(v === 0 || v === 1).toBe(true);
  }
}

describe("Formal verification & property-based invariant fuzzing", () => {
  it("exhaustively explores all reachable states of formal/PitchforkCore.tla (BFS bounded model check)", () => {
    const MAX_DEPTH = 3;
    const MAX_ACTIVE = 2;
    const MAX_THREADS = 3;

    const init: AbstractState = {
      threads: [],
      activeSegs: { main: 0 },
      ledgerDepths: [],
      providerApprovalsPending: 0,
    };

    const visited = new Set<string>([encodeState(init)]);
    const queue: AbstractState[] = [init];
    let transitionsChecked = 0;

    while (queue.length > 0 && visited.size < 8_000) {
      const s = queue.shift()!;
      checkAbstractSafety(s, MAX_DEPTH, MAX_ACTIVE);

      const nextStates: AbstractState[] = [];
      const activeCount = s.threads.filter(
        (t) => t.status === "active" || t.status === "ready_to_land",
      ).length;

      // Action 1: ForkThread from main or any unsealed supervisor
      if (s.threads.length < MAX_THREADS && activeCount < MAX_ACTIVE) {
        const parents: (number | "main")[] = [
          "main",
          ...s.threads
            .filter(
              (t) =>
                t.role === "supervisor" &&
                t.status !== "landed" &&
                t.status !== "discarded" &&
                t.depth < MAX_DEPTH,
            )
            .map((t) => t.id),
        ];
        for (const parent of parents) {
          const depth = parent === "main" ? 1 : s.threads.find((p) => p.id === parent)!.depth + 1;
          for (const role of ["supervisor", "worker"] as const) {
            for (const reqVerify of [false, true]) {
              const id = s.threads.length + 1;
              nextStates.push({
                threads: [
                  ...s.threads,
                  { id, parent, depth, role, status: "active", reqVerify, verified: false },
                ],
                activeSegs: { ...s.activeSegs, [String(id)]: 1 },
                ledgerDepths: depth === 1 ? [...s.ledgerDepths, 1] : s.ledgerDepths,
                providerApprovalsPending: s.providerApprovalsPending,
              });
            }
          }
        }
      }

      // Action 2: VerifyThread
      for (const t of s.threads) {
        if (t.status !== "landed" && t.status !== "discarded" && !t.verified) {
          nextStates.push({
            ...s,
            threads: s.threads.map((x) =>
              x.id === t.id ? { ...x, verified: true, status: "ready_to_land" } : x,
            ),
          });
        }
      }

      // Action 3: LandThread
      for (const t of s.threads) {
        if (
          t.status !== "landed" &&
          t.status !== "discarded" &&
          unsealedDesc(s.threads, t.id).length === 0 &&
          (!t.reqVerify || t.verified)
        ) {
          nextStates.push({
            ...s,
            threads: s.threads.map((x) => (x.id === t.id ? { ...x, status: "landed" } : x)),
            activeSegs: { ...s.activeSegs, [String(t.id)]: 0 },
            ledgerDepths: t.depth === 1 ? [...s.ledgerDepths, 1] : s.ledgerDepths,
          });
        }
      }

      // Action 4: DiscardThread (with cascade)
      for (const t of s.threads) {
        if (t.status !== "landed" && t.status !== "discarded") {
          const toDiscard = new Set([t.id, ...unsealedDesc(s.threads, t.id).map((d) => d.id)]);
          const nextSegs = { ...s.activeSegs };
          for (const id of toDiscard) nextSegs[String(id)] = 0;
          nextStates.push({
            ...s,
            threads: s.threads.map((x) =>
              toDiscard.has(x.id) ? { ...x, status: "discarded" } : x,
            ),
            activeSegs: nextSegs,
            ledgerDepths: t.depth === 1 ? [...s.ledgerDepths, 1] : s.ledgerDepths,
          });
        }
      }

      // Action 5: Raise provider approval & DaemonRestart
      if (s.providerApprovalsPending === 0) {
        nextStates.push({ ...s, providerApprovalsPending: 1 });
      }
      nextStates.push({
        ...s,
        providerApprovalsPending: 0,
        threads: s.threads.map((x) =>
          x.status === "active" ? { ...x, status: "interrupted" } : x,
        ),
      });

      for (const ns of nextStates) {
        transitionsChecked++;
        const key = encodeState(ns);
        if (!visited.has(key)) {
          visited.add(key);
          queue.push(ns);
        }
      }
    }

    expect(visited.size).toBeGreaterThan(200);
    expect(transitionsChecked).toBeGreaterThan(1_000);
  });

  // ============================================================================
  // PART 2: Implementation-Level Stateful Invariant Fuzzer against Real SQLite/Git/Runtime
  // ============================================================================

  it("holds all 10 core invariants across 180 randomized interleaved runtime, MCP, restart, and attack steps", async () => {
    const dir = makeTempDir();
    const rng = mulberry32(20261224);

    // Seed a verified project wiki page so verification gates and scope boundaries are actively exercised.
    const seedWiki = new GitWikiStore(path.join(dir, "wiki"));
    seedWiki.applyCommit(
      "upsert",
      "/projects/alpha/index.md",
      [
        "---",
        "title: Project Alpha",
        "summary: Verified test project.",
        "---",
        "",
        "## Rules",
        "- Always verify tests before landing.",
        "",
        "## Verification",
        "- Run unit tests and confirm zero errors.",
      ].join("\n"),
      { reason: "Seed project alpha", sourceEntries: ["system:bootstrap"] },
    );
    seedWiki.applyCommit(
      "upsert",
      "/projects/beta.md",
      [
        "---",
        "title: Project Beta",
        "summary: Separate project file for scope isolation testing.",
        "---",
        "",
        "## Rules",
        "- Stay isolated from alpha supervisors.",
      ].join("\n"),
      { reason: "Seed project beta", sourceEntries: ["system:bootstrap"] },
    );

    const MAX_DEPTH = 3;
    const MAX_ACTIVE = 5;
    const MAX_DESCENDANTS = 8;

    let store = openDataStore(dir);
    let wiki = new GitWikiStore(path.join(dir, "wiki"));
    const issuedTokens = new Map<OwnerId, string>();

    const buildProviders = () => {
      const reg = new ProviderRegistry();
      const makeProvider = (id: string, supportsResume: boolean) =>
        new MockProviderAdapter(
          id,
          async function* ({ config, input }) {
            issuedTokens.set(config.ownerId, config.mcpServer.bearerToken);
            yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
            yield {
              kind: "tool_call",
              callId: `tc_${input.clientRequestId}`,
              tool: "wiki_tree",
              input: {},
            };
            yield {
              kind: "tool_result",
              callId: `tc_${input.clientRequestId}`,
              tool: "wiki_tree",
              ok: true,
              summary: "checked wiki",
              output: "x".repeat(input.text.includes("big") ? 40_000 : 120),
            };
            yield {
              kind: "text_delta",
              text: `${id}:${config.options.model ?? "default"}:${input.text}`,
            };
            yield { kind: "turn_completed", status: "completed" };
          },
          { supportsResume },
        );
      reg.register(makeProvider("codex", true));
      reg.register(makeProvider("antigravity", true));
      reg.register(makeProvider("noresume", false));
      return reg;
    };

    let runtime = new PitchforkRuntime({
      store,
      wiki,
      providers: buildProviders(),
      config: resolveRuntimeConfig({
        defaultProvider: "codex",
        maxDepth: MAX_DEPTH,
        maxActiveThreads: MAX_ACTIVE,
        maxDescendantsPerTree: MAX_DESCENDANTS,
      }),
    });
    let mcp = new PitchforkMcpServer(runtime);

    // Shadow ledger snapshot to prove strict append-only immutability!
    const immutableLedgerSnapshot = new Map<number, string>();
    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };

    function assertAllInvariants(): void {
      const entries = store.ledger.readRange({ afterSeq: 0, limit: 10_000 });
      // 1. Strict monotonic seq & append-only immutability
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        expect(e.seq).toBe(i + 1);
        const serialized = JSON.stringify(e);
        const prev = immutableLedgerSnapshot.get(e.seq);
        if (prev !== undefined) {
          expect(serialized).toBe(prev);
        } else {
          immutableLedgerSnapshot.set(e.seq, serialized);
        }
        // 2. Zero tool spam on main ledger
        expect((e as unknown as { kind: string }).kind).not.toBe("tool_call");
        expect((e as unknown as { kind: string }).kind).not.toBe("tool_result");
        // 3. Locality invariant: depth-1 only for thread lifecycle on main
        if (e.kind === "thread_fork" || e.kind === "thread_land" || e.kind === "thread_discard") {
          const t = store.ledger.getThread(e.threadId);
          expect(t?.depth).toBe(1);
          expect(t?.parentId).toBe("main");
        }
      }

      // 4. Circuit breakers & tree consistency
      const allThreads = store.ledger.listThreads();
      const activeCount = store.ledger.countActiveThreads();
      expect(activeCount).toBeLessThanOrEqual(MAX_ACTIVE);

      const byId = new Map(allThreads.map((t) => [t.id, t]));
      for (const t of allThreads) {
        expect(t.depth).toBeLessThanOrEqual(MAX_DEPTH);
        expect(store.ledger.countDescendants(t.rootAncestorId)).toBeLessThanOrEqual(
          MAX_DESCENDANTS,
        );

        // Single active segment invariant per thread
        const activeSegs = store.ledger.listSegments(t.id).filter((s) => s.status === "active");
        expect(activeSegs.length).toBeLessThanOrEqual(1);

        // Sealed threads have zero active segments & sealed logs
        if (t.status === "landed" || t.status === "discarded") {
          expect(activeSegs.length).toBe(0);
          expect(store.threadLogs.isSealed(t.logPath)).toBe(true);
        }

        // Verification gate invariant
        if (t.status === "landed" && t.wikiPaths.includes("/projects/alpha/index.md")) {
          expect(t.verification).toBeDefined();
        }

        // No active orphans under sealed parents
        if (t.parentId !== "main") {
          const parent = byId.get(t.parentId);
          expect(parent).toBeDefined();
          if (parent && (parent.status === "landed" || parent.status === "discarded")) {
            expect(t.status === "landed" || t.status === "discarded").toBe(true);
          }
        }
      }

      // Single active segment invariant on main
      const mainActiveSegs = store.ledger.listSegments("main").filter((s) => s.status === "active");
      expect(mainActiveSegs.length).toBeLessThanOrEqual(1);

      // Wiki integrity invariant
      for (const [, res] of wiki.lintAll().entries()) {
        expect(res.ok).toBe(true);
      }
    }

    // Exercise scope boundary security directly.
    expect(
      deriveOwnedWikiScopes("thr_01TEST00000000000000000001" as ThreadId, ["/projects/beta.md"]),
    ).toEqual(["/projects/beta.md"]);
    expect(isPathWithinOwnedScopes("/projects/alpha/index.md", ["/projects/beta.md"])).toBe(false);
    expect(isPathWithinOwnedScopes("/projects/alpha/../beta.md", ["/projects/alpha/"])).toBe(false);
    expect(isPathWithinOwnedScopes("/projects/alpha/deploy.md", ["/projects/alpha/"])).toBe(true);

    try {
      for (let step = 0; step < 180; step++) {
        const roll = rng();
        const threads = store.ledger.listThreads();
        const unsealed = threads.filter((t) => t.status !== "landed" && t.status !== "discarded");

        if (roll < 0.22) {
          // Send main message with randomized provider/model (including oversized tool spill).
          const provs = ["codex", "antigravity", "noresume"];
          const models = ["", "m-fast", "m-pro"];
          await runtime.sendMainMessage(
            step % 7 === 0 ? `step ${step} big output` : `step ${step}`,
            {
              provider: provs[Math.floor(rng() * provs.length)]!,
              model: models[Math.floor(rng() * models.length)]!,
            },
          );
        } else if (roll < 0.3) {
          // /new manual reset on main
          await runtime.resetSegment("main");
        } else if (roll < 0.52) {
          // Fork a thread from main or a random unsealed supervisor
          const supervisors = unsealed.filter((t) => t.role === "supervisor");
          const useSub = supervisors.length > 0 && rng() < 0.5;
          const caller = useSub
            ? {
                ownerId: supervisors[Math.floor(rng() * supervisors.length)]!.id,
                role: "supervisor" as const,
                ownedWikiScopes: ["/projects/alpha/"],
              }
            : mainClaims;
          const role = rng() < 0.45 ? "supervisor" : "worker";
          const useVerifiedWiki = rng() < 0.5;
          try {
            const forked = await runtime.forkThread(caller, {
              title: `T${step}`,
              goal: `Goal ${step}`,
              role,
              prompt: `Work ${step}`,
              wikiPaths: useVerifiedWiki ? ["/projects/alpha/index.md"] : ["/root.md"],
            });
            // Verify leaf worker MCP capability boundary whenever a worker token is issued.
            if (role === "worker") {
              const workerTok = issuedTokens.get(forked.id);
              if (workerTok) {
                const toolsResp = await mcp.handleRequest(workerTok, {
                  jsonrpc: "2.0",
                  id: step,
                  method: "tools/list",
                });
                const names = (toolsResp.result as { tools: { name: string }[] }).tools.map(
                  (t) => t.name,
                );
                expect(names).toHaveLength(7);
                expect(names).toContain("thread_peers");
                expect(names).toContain("thread_send");
                expect(names).not.toContain("wiki_propose");
                expect(names).not.toContain("thread_land");
                expect(names).not.toContain("thread_fork");
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            expect(
              msg.includes("limit reached") ||
                msg.includes("Max thread depth") ||
                msg.includes("Max descendants") ||
                msg.includes("sealed parent"),
            ).toBe(true);
          }
        } else if (roll < 0.68 && unsealed.length > 0) {
          // Attempt to land a random unsealed thread (sometimes without verification to test gate!).
          const target = unsealed[Math.floor(rng() * unsealed.length)]!;
          const caller =
            target.parentId === "main"
              ? mainClaims
              : {
                  ownerId: target.parentId,
                  role: "supervisor" as const,
                  ownedWikiScopes: ["/projects/alpha/"],
                };
          const provideVerification = rng() < 0.7;
          try {
            await runtime.landThread(caller, {
              threadId: target.id,
              summary: `Landed ${target.title}`,
              ...(provideVerification
                ? { verification: { checks: [{ name: "test", passed: true }] } }
                : {}),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            expect(
              msg.includes("Verification required") ||
                msg.includes("descendant thread") ||
                msg.includes("already sealed"),
            ).toBe(true);
          }
        } else if (roll < 0.82 && unsealed.length > 0) {
          // Cascade-discard a random unsealed thread!
          const target = unsealed[Math.floor(rng() * unsealed.length)]!;
          const caller =
            target.parentId === "main"
              ? mainClaims
              : {
                  ownerId: target.parentId,
                  role: "supervisor" as const,
                  ownedWikiScopes: ["/projects/alpha/"],
                };
          await runtime.discardThread(caller, target.id, `Fuzz discard ${step}`);
        } else if (roll < 0.9) {
          // Simulate abrupt daemon crash & restart recovery!
          await runtime.shutdown();
          store.close();
          store = openDataStore(dir);
          wiki = new GitWikiStore(path.join(dir, "wiki"));
          runtime = new PitchforkRuntime({
            store,
            wiki,
            providers: buildProviders(),
            config: resolveRuntimeConfig({
              defaultProvider: "codex",
              maxDepth: MAX_DEPTH,
              maxActiveThreads: MAX_ACTIVE,
              maxDescendantsPerTree: MAX_DESCENDANTS,
            }),
          });
          runtime.recoverOnStartup();
          mcp = new PitchforkMcpServer(runtime);
          // Verify zero pending provider approvals survived restart!
          expect(
            store.ledger.listApprovals("pending").filter((a) => a.source === "provider"),
          ).toHaveLength(0);
        } else {
          // Ask human non-blocking & immediately resolve (and test double-resolve rejection).
          const { approval } = await runtime.askHuman(mainClaims, {
            question: `Confirm step ${step}?`,
            blocking: false,
          });
          await runtime.resolveInteraction(approval.id as ApprovalId, {
            kind: "user_question",
            answers: ["yes"],
          });
          await expect(
            runtime.resolveInteraction(approval.id as ApprovalId, {
              kind: "user_question",
              answers: ["no"],
            }),
          ).rejects.toThrow("already answered");
        }

        assertAllInvariants();
      }

      // Final full FTS5 rebuild integrity check after 180 chaotic steps!
      const rebuilt = store.search.rebuild(store.ledger, store.threadLogs);
      expect(rebuilt.indexedDocs).toBeGreaterThan(20);
      expect(store.search.search({ query: "step" }).length).toBeGreaterThan(0);
    } finally {
      await runtime.shutdown();
      store.close();
    }
  }, 30_000);

  it("handles concurrent main bursts, startSegment failures, mid-turn interrupt, and blocking ask_human cancellation on cascade discard", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();

    let failNextStart = true;
    const flaky = new MockProviderAdapter("codex", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      if (input.text.includes("slow")) {
        await new Promise((r) => setTimeout(r, 120));
      }
      yield { kind: "text_delta", text: `ok:${input.text}` };
      yield { kind: "turn_completed", status: "completed", finalText: `ok:${input.text}` };
    });
    const origStart = flaky.startSegment.bind(flaky);
    flaky.startSegment = async (cfg) => {
      if (failNextStart) {
        failNextStart = false;
        throw new Error("Simulated provider boot crash");
      }
      return origStart(cfg);
    };
    providers.register(flaky);

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });

    try {
      // 1. First attempt fails inside startSegment; SQLite must NOT leave an active segment behind!
      await expect(runtime.sendMainMessage("boot crash")).rejects.toThrow(
        "Simulated provider boot crash",
      );
      expect(store.ledger.getActiveSegment("main")).toBeNull();

      // 2. Concurrent burst of 5 messages serializes cleanly in FIFO order.
      const burst = await Promise.all([
        runtime.sendMainMessage("m1"),
        runtime.sendMainMessage("m2"),
        runtime.sendMainMessage("m3"),
        runtime.sendMainMessage("m4"),
        runtime.sendMainMessage("m5"),
      ]);
      expect(burst.map((e) => (e.kind === "message" ? e.text : ""))).toEqual([
        "ok:m1",
        "ok:m2",
        "ok:m3",
        "ok:m4",
        "ok:m5",
      ]);

      // 3. Mid-turn interrupt on main returns interrupted: true in place: the segment stays active!
      const slowTurn = runtime.sendMainMessage("slow turn");
      await new Promise((r) => setTimeout(r, 25));
      const interrupted = await runtime.interruptOwner("main");
      expect(interrupted.interrupted).toBe(true);
      await slowTurn.catch(() => {});
      expect(flaky.interruptedTurns).toHaveLength(1);
      const activeAfterInterrupt = store.ledger.getActiveSegment("main");
      expect(activeAfterInterrupt?.status).toBe("active");
      expect(store.ledger.listSegments("main").filter((s) => s.status === "active")).toHaveLength(
        1,
      );
      // No seal entry was written for the interrupted turn.
      expect(store.ledger.readTail(50, ["segment_sealed"])).toHaveLength(0);

      // Next message continues on the SAME active segment without re-hydration!
      const after = await runtime.sendMainMessage("recovered");
      expect(after.kind === "message" && after.text).toBe("ok:recovered");
      expect(store.ledger.getActiveSegment("main")?.id).toBe(activeAfterInterrupt?.id);
      // Exactly one segment was ever started (the boot-crash attempt never recorded one).
      expect(flaky.startedConfigs).toHaveLength(1);

      // 4. Parent supervisor with child blocked on ask_human: discarding parent cancels approval and rejects waiter!
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };
      const lead = await runtime.forkThread(mainClaims, {
        title: "Lead",
        goal: "Coordinate",
        role: "supervisor",
        prompt: "Lead work",
        wikiPaths: ["/root.md"],
      });
      const leadClaims = { ownerId: lead.id, role: "supervisor" as const, ownedWikiScopes: [] };
      const subLead = await runtime.forkThread(leadClaims, {
        title: "SubLead",
        goal: "Sub work",
        role: "supervisor",
        prompt: "Sub work",
        wikiPaths: ["/root.md"],
      });
      const subClaims = { ownerId: subLead.id, role: "supervisor" as const, ownedWikiScopes: [] };

      const blockedAsk = runtime.askHuman(subClaims, { question: "Need input?", blocking: true });
      await new Promise((r) => setTimeout(r, 20));
      expect(store.ledger.listApprovals("pending")).toHaveLength(1);

      // Landing lead while subLead is unsealed must be rejected!
      await expect(
        runtime.landThread(mainClaims, { threadId: lead.id, summary: "Premature land" }),
      ).rejects.toThrow("descendant thread");

      // Discarding lead cascades to subLead, cancels its approval, and rejects blockedAsk cleanly!
      await runtime.discardThread(mainClaims, lead.id, "Abort subtree");
      await expect(blockedAsk).rejects.toThrow("discarded");
      expect(store.ledger.listApprovals("pending")).toHaveLength(0);
      expect(store.ledger.getThread(subLead.id)?.status).toBe("discarded");
      expect(store.ledger.getThread(lead.id)?.status).toBe("discarded");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });

  it("enforces MCP capability boundaries, wiki scope attacks, cross-parent land hijacks, and full blob hydration", async () => {
    const dir = makeTempDir();
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    wiki.applyCommit(
      "upsert",
      "/projects/alpha/index.md",
      [
        "---",
        "title: Alpha",
        "summary: Alpha project root.",
        "---",
        "",
        "## Rules",
        "- Scope boundary test.",
      ].join("\n"),
      { reason: "Seed alpha", sourceEntries: ["system:bootstrap"] },
    );
    wiki.applyCommit(
      "upsert",
      "/projects/beta.md",
      [
        "---",
        "title: Beta",
        "summary: Beta project single file.",
        "---",
        "",
        "## Rules",
        "- Isolated beta project.",
      ].join("\n"),
      { reason: "Seed beta", sourceEntries: ["system:bootstrap"] },
    );

    const tokens = new Map<OwnerId, string>();
    const bigPayload = `BLOB_START_${"Z".repeat(40_000)}_BLOB_END`;
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("codex", async function* ({ config, input }) {
        tokens.set(config.ownerId, config.mcpServer.bearerToken);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "tool_call", callId: "c1", tool: "dump", input: { size: bigPayload.length } };
        yield {
          kind: "tool_result",
          callId: "c1",
          tool: "dump",
          ok: true,
          summary: "dumped 40KB",
          output: bigPayload,
        };
        yield { kind: "text_delta", text: "done" };
        yield { kind: "turn_completed", status: "completed", finalText: "done" };
      }),
    );

    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({ defaultProvider: "codex" }),
    });
    const mcp = new PitchforkMcpServer(runtime);

    try {
      await runtime.sendMainMessage("boot");
      const mainTok = tokens.get("main")!;
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };

      const alphaSup = await runtime.forkThread(mainClaims, {
        title: "Alpha Sup",
        goal: "Manage alpha",
        role: "supervisor",
        prompt: "Alpha init",
        wikiPaths: ["/projects/alpha/index.md"],
      });
      const betaSup = await runtime.forkThread(mainClaims, {
        title: "Beta Sup",
        goal: "Manage beta",
        role: "supervisor",
        prompt: "Beta init",
        wikiPaths: ["/projects/beta.md"],
      });
      const worker = await runtime.forkThread(
        { ownerId: alphaSup.id, role: "supervisor", ownedWikiScopes: ["/projects/alpha/"] },
        {
          title: "Alpha Worker",
          goal: "Leaf task",
          role: "worker",
          prompt: "Do leaf work",
          wikiPaths: ["/projects/alpha/index.md"],
        },
      );

      const alphaTok = tokens.get(alphaSup.id)!;
      const betaTok = tokens.get(betaSup.id)!;
      const workerTok = tokens.get(worker.id)!;

      // 1. Alpha supervisor attempting out-of-scope wiki_propose calls MUST fail.
      for (const badPath of ["/projects/beta.md", "/root.md", "/projects/alpha/../beta.md"]) {
        const res = await mcp.handleRequest(alphaTok, {
          jsonrpc: "2.0",
          id: `bad-${badPath}`,
          method: "tools/call",
          params: {
            name: "wiki_propose",
            arguments: {
              path: badPath,
              action: "upsert",
              content: "---\ntitle: Hijack\nsummary: bad\n---\n\n## Rules\n- nope",
              reason: "attack",
              source_entries: ["thr:1"],
            },
          },
        });
        expect(
          (res.result as { isError?: boolean })?.isError || res.error !== undefined,
        ).toBeTruthy();
      }

      // 2. Beta supervisor (mounted single file /projects/beta.md) cannot write sibling /projects/gamma.md.
      const betaEscape = await mcp.handleRequest(betaTok, {
        jsonrpc: "2.0",
        id: "beta-escape",
        method: "tools/call",
        params: {
          name: "wiki_propose",
          arguments: {
            path: "/projects/gamma.md",
            action: "upsert",
            content: "---\ntitle: Gamma\nsummary: bad\n---\n\n## Rules\n- nope",
            reason: "escape",
            source_entries: ["thr:1"],
          },
        },
      });
      expect(
        (betaEscape.result as { isError?: boolean })?.isError || betaEscape.error !== undefined,
      ).toBeTruthy();

      // 3. Leaf worker calling supervisor-only tools MUST fail.
      for (const forbidden of ["wiki_propose", "thread_fork", "thread_land", "thread_discard"]) {
        const res = await mcp.handleRequest(workerTok, {
          jsonrpc: "2.0",
          id: `w-${forbidden}`,
          method: "tools/call",
          params: { name: forbidden, arguments: {} },
        });
        expect(
          res.error !== undefined || (res.result as { isError?: boolean })?.isError,
        ).toBeTruthy();
      }

      // 4. Cross-branch hijack: betaSup trying to land alphaSup's child worker MUST fail.
      const hijack = await mcp.handleRequest(betaTok, {
        jsonrpc: "2.0",
        id: "hijack-land",
        method: "tools/call",
        params: {
          name: "thread_land",
          arguments: { thread_id: worker.id, summary: "stolen" },
        },
      });
      expect(
        (hijack.result as { isError?: boolean })?.isError || hijack.error !== undefined,
      ).toBeTruthy();

      // 5a. In-scope wiki_propose with FAKE provenance is rejected by the provenance linter!
      const fakeProv = await mcp.handleRequest(alphaTok, {
        jsonrpc: "2.0",
        id: "fake-prov",
        method: "tools/call",
        params: {
          name: "wiki_propose",
          arguments: {
            path: "/projects/alpha/runbook.md",
            action: "upsert",
            content:
              "---\ntitle: Alpha Runbook\nsummary: How to run alpha.\nsources:\n  - entry:fake\n---\n\n## Rules\n- Always run tests first.\n",
            reason: "Add alpha runbook",
            source_entries: ["entry:fake"],
          },
        },
      });
      const fakeBody = JSON.parse(
        (fakeProv.result as { content: { text: string }[] }).content[0]!.text,
      ) as { status: string };
      expect(fakeBody.status).toBe("lint_failed");

      // 5b. In-scope wiki_propose with REAL thread provenance commits autonomously with provenance in Git.
      const validProp = await mcp.handleRequest(alphaTok, {
        jsonrpc: "2.0",
        id: "valid-prop",
        method: "tools/call",
        params: {
          name: "wiki_propose",
          arguments: {
            path: "/projects/alpha/runbook.md",
            action: "upsert",
            content:
              "---\ntitle: Alpha Runbook\nsummary: How to run alpha.\n---\n\n## Rules\n- Always run tests first.\n",
            reason: "Add alpha runbook",
            source_entries: [`thread:${worker.id}`],
          },
        },
      });
      expect(validProp.error).toBeUndefined();
      expect((validProp.result as { isError?: boolean })?.isError).toBeFalsy();
      const validBody = JSON.parse(
        (validProp.result as { content: { text: string }[] }).content[0]!.text,
      ) as { status: string };
      expect(validBody.status).toBe("committed");
      expect(wiki.readNode("/projects/alpha/runbook.md")?.frontmatter.title).toBe("Alpha Runbook");

      // 6. MCP thread_read with detail="full" hydrates the 40KB spilled blob end-to-end.
      const readRes = await mcp.handleRequest(mainTok, {
        jsonrpc: "2.0",
        id: "read-full",
        method: "tools/call",
        params: {
          name: "thread_read",
          arguments: { thread_id: worker.id, detail: "full", limit: 20 },
        },
      });
      expect(readRes.error).toBeUndefined();
      const bodyText = (readRes.result as { content: { text: string }[] }).content[0]!.text;
      expect(bodyText).toContain("BLOB_START_");
      expect(bodyText).toContain("_BLOB_END");
    } finally {
      await runtime.shutdown();
      store.close();
    }
  });
});

it("reserves blocking inbox work ahead of task auto-drain without routine auto-drip", async () => {
  const dir = makeTempDir();
  const store = openDataStore(dir);
  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  const runtime = new PitchforkRuntime({
    store,
    providers,
    wiki: new GitWikiStore(path.join(dir, "wiki")),
    config: resolveRuntimeConfig({
      defaultProvider: "mock",
      attention: { idleDebounceMs: 0 },
    }),
  });
  const item = store.ledger.upsertInboxItem({
    sourceKind: "test",
    sourceId: "urgent",
    title: "Blocking review",
    priority: 10,
    wakeTier: "urgent",
  });
  expect(runtime.canDrainMainTasks()).toBe(false);
  store.ledger.setInboxStatus(item.id, "dismissed");
  runtime.inboxChanged();
  expect(runtime.canDrainMainTasks()).toBe(true);
  await runtime.shutdown();
  store.close();
});
