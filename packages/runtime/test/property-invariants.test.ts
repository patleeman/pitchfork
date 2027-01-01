import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ApprovalId,
  OwnerId,
  ThreadId,
  ThreadRecord,
  ThreadRole,
  ThreadStatus,
} from "@pitchfork/core";
import { newEntryId } from "@pitchfork/core";
import {
  deriveOwnedWikiScopes,
  isPathWithinOwnedScopes,
  isPotentialSilentOutputPrefix,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  parseSilentOutput,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import type { DataStore } from "@pitchfork/store";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const MAX_DEPTH = 2;
const MAX_ACTIVE = 3;
const MAX_DESCENDANTS = 8;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-properties-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function wikiContent(title: string, verification = false): string {
  return [
    "---",
    `title: ${title}`,
    `summary: Property test page ${title}.`,
    "---",
    "",
    "## Rules",
    "- Keep the property test deterministic.",
    ...(verification ? ["", "## Verification", "- Run the property suite."] : []),
  ].join("\n");
}

interface RuntimeState {
  readonly threadIds: ThreadId[];
  readonly statuses: Map<ThreadId, ThreadStatus>;
  readonly sealed: Set<ThreadId>;
  readonly pendingProviderApprovals: Set<ApprovalId>;
  readonly released: { value: boolean };
  forkAttempts: number;
  maxActiveRejections: number;
  maxDepthRejections: number;
  turnRuns: number;
  landAttempts: number;
  unverifiedLandRejections: number;
  verifiedLandings: number;
  discardAttempts: number;
  restarts: number;
  scopeAttacks: number;
}

class RuntimeHarness {
  readonly dir: string;
  store: DataStore;
  wiki: GitWikiStore;
  readonly providers = new ProviderRegistry();
  runtime: PitchforkRuntime;
  mcp: PitchforkMcpServer;
  readonly tokens = new Map<OwnerId, string>();
  readonly ledgerSnapshot = new Map<number, string>();

  constructor() {
    this.dir = makeTempDir();
    this.store = openDataStore(this.dir);
    this.wiki = new GitWikiStore(path.join(this.dir, "wiki"));
    this.wiki.applyCommit("upsert", "/projects/alpha/index.md", wikiContent("Alpha", true), {
      reason: "Seed verification gate",
      sourceEntries: [`ledger:${newEntryId()}`],
    });
    this.wiki.applyCommit("upsert", "/projects/beta.md", wikiContent("Beta"), {
      reason: "Seed isolated scope",
      sourceEntries: [`ledger:${newEntryId()}`],
    });
    this.registerProvider();
    this.runtime = this.makeRuntime();
    this.mcp = new PitchforkMcpServer(this.runtime);
  }

  private registerProvider(): void {
    const tokens = this.tokens;
    this.providers.register(
      new MockProviderAdapter("codex", async function* ({ config, input }) {
        tokens.set(config.ownerId, config.mcpServer.bearerToken);
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: `property:${input.text}` };
        yield { kind: "turn_completed", status: "completed", finalText: `property:${input.text}` };
      }),
    );
  }

  private makeRuntime(): PitchforkRuntime {
    const config = resolveRuntimeConfig({
      defaultProvider: "codex",
      maxDepth: MAX_DEPTH,
      maxActiveThreads: MAX_ACTIVE,
      maxDescendantsPerTree: MAX_DESCENDANTS,
      autoWakeSupervisors: false,
      wakeupDebounceMs: 0,
    });
    return new PitchforkRuntime({
      store: this.store,
      wiki: this.wiki,
      providers: this.providers,
      config,
    });
  }

  claims(ownerId: OwnerId): {
    ownerId: OwnerId;
    role: ThreadRole;
    ownedWikiScopes: readonly string[];
  } {
    if (ownerId === "main") {
      return { ownerId, role: "supervisor", ownedWikiScopes: ["/"] };
    }
    const thread = this.store.ledger.getThread(ownerId);
    return {
      ownerId,
      role: thread?.role === "supervisor" ? "supervisor" : "worker",
      ownedWikiScopes: thread?.role === "supervisor" ? ["/projects/alpha/"] : [],
    };
  }

  unsealed(): ThreadRecord[] {
    return this.store.ledger.listThreads().filter((thread) => !this.isSealed(thread.status));
  }

  isSealed(status: ThreadStatus): boolean {
    return status === "landed" || status === "discarded";
  }

  async restart(): Promise<void> {
    await this.runtime.shutdown();
    this.store.close();
    this.store = openDataStore(this.dir);
    this.wiki = new GitWikiStore(path.join(this.dir, "wiki"));
    this.runtime = this.makeRuntime();
    this.mcp = new PitchforkMcpServer(this.runtime);
    this.runtime.recoverOnStartup();
  }

  assertSafety(model: RuntimeState): void {
    const entries = this.store.ledger.readRange({ afterSeq: 0, limit: 20_000 });
    for (const [index, entry] of entries.entries()) {
      expect(entry.seq).toBe(index + 1);
      const serialized = JSON.stringify(entry);
      const previous = this.ledgerSnapshot.get(entry.seq);
      if (previous === undefined) this.ledgerSnapshot.set(entry.seq, serialized);
      else expect(serialized).toBe(previous);
      expect(entry.kind === "tool_call" || entry.kind === "tool_result").toBe(false);
    }

    const threads = this.store.ledger.listThreads();
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    expect(this.store.ledger.countActiveThreads()).toBeLessThanOrEqual(MAX_ACTIVE);
    for (const thread of threads) {
      expect(thread.depth).toBeLessThanOrEqual(MAX_DEPTH);
      expect(this.store.ledger.countDescendants(thread.rootAncestorId)).toBeLessThanOrEqual(
        MAX_DESCENDANTS,
      );
      const activeSegments = this.store.ledger
        .listSegments(thread.id)
        .filter((segment) => segment.status === "active");
      expect(activeSegments.length).toBeLessThanOrEqual(1);
      if (this.isSealed(thread.status)) {
        expect(activeSegments).toHaveLength(0);
        expect(this.store.threadLogs.isSealed(thread.logPath)).toBe(true);
      }
      if (thread.parentId !== "main") {
        const parent = byId.get(thread.parentId);
        expect(parent).toBeDefined();
        if (parent && this.isSealed(parent.status)) expect(this.isSealed(thread.status)).toBe(true);
      }
      if (thread.status === "landed" && thread.wikiPaths.includes("/projects/alpha/index.md")) {
        expect(thread.verification).toBeDefined();
      }
    }
    expect(
      this.store.ledger.listSegments("main").filter((segment) => segment.status === "active")
        .length,
    ).toBeLessThanOrEqual(1);

    for (const entry of entries) {
      if (
        entry.kind === "thread_fork" ||
        entry.kind === "thread_land" ||
        entry.kind === "thread_discard"
      ) {
        const thread = this.store.ledger.getThread(entry.threadId);
        expect(thread?.depth).toBe(1);
        expect(thread?.parentId).toBe("main");
      }
    }
  }
}

abstract class RuntimeCommand implements fc.AsyncCommand<RuntimeState, RuntimeHarness, true> {
  abstract readonly label: string;

  async check(): Promise<boolean> {
    return true;
  }

  async run(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    await this.execute(model, harness);
    harness.assertSafety(model);
  }

  abstract execute(model: RuntimeState, harness: RuntimeHarness): Promise<void>;

  toString(): string {
    return this.label;
  }
}

class ReleaseCapacityCommand extends RuntimeCommand {
  constructor(readonly reusable = false) {
    super();
  }

  override readonly label = "release one main worker slot";

  override async check(model: Readonly<RuntimeState>): Promise<boolean> {
    return !model.released.value || this.reusable;
  }

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    if (model.released.value && !this.reusable) return;
    const candidate = harness
      .unsealed()
      .find((thread) => thread.parentId === "main" && thread.role === "worker");
    if (!candidate) return;
    await harness.runtime.discardThread(
      harness.claims("main"),
      candidate.id,
      "Release a slot for stateful fuzzing",
    );
    model.sealed.add(candidate.id);
    model.statuses.set(candidate.id, "discarded");
    model.released.value = true;
  }
}

class ForkCommand extends RuntimeCommand {
  constructor(
    readonly parentMode: number,
    readonly roleIndex: number,
    readonly verifiedWiki: boolean,
  ) {
    super();
  }

  override readonly label = "fork";

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    const supervisors = [
      "main",
      ...harness
        .unsealed()
        .filter((thread) => thread.role === "supervisor")
        .map((thread) => thread.id),
    ];
    const deepest = [...harness.unsealed().filter((thread) => thread.role === "supervisor")].sort(
      (left, right) => right.depth - left.depth,
    )[0];
    const parentId =
      this.parentMode === 3
        ? (deepest?.id ?? "main")
        : supervisors[this.parentMode % supervisors.length]!;
    const role: ThreadRole = (["worker", "reviewer", "supervisor"] as const)[this.roleIndex % 3]!;
    model.forkAttempts++;

    try {
      const thread = await harness.runtime.forkThread(harness.claims(parentId), {
        title: `Property ${model.forkAttempts}`,
        goal: "Exercise the real runtime",
        role,
        prompt: "Property test fork",
        wikiPaths: [this.verifiedWiki ? "/projects/alpha/index.md" : "/root.md"],
      });
      model.threadIds.push(thread.id);
      model.statuses.set(thread.id, thread.status);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Active thread limit reached")) model.maxActiveRejections++;
      else if (message.includes("Max thread depth reached")) model.maxDepthRejections++;
      else if (message.includes("Max descendants") || message.includes("sealed parent")) {
        expect(message).toMatch(/Max descendants|sealed parent/);
      } else {
        expect.unreachable(`Unexpected fork rejection: ${message}`);
      }
    }
  }
}

class RunTurnCommand extends RuntimeCommand {
  constructor(
    readonly ownerIndex: number,
    readonly textIndex: number,
  ) {
    super();
  }

  override readonly label = "run turn";

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    const owners: OwnerId[] = ["main", ...model.threadIds];
    const owner = owners[this.ownerIndex % owners.length]!;
    const record = owner === "main" ? null : harness.store.ledger.getThread(owner);
    if (record && harness.isSealed(record.status)) return;
    const text = `turn-${this.textIndex}`;
    model.turnRuns++;
    if (owner === "main") await harness.runtime.sendMainMessage(text);
    else await harness.runtime.sendThreadMessage(owner, text);
    const updated = owner === "main" ? null : harness.store.ledger.getThread(owner);
    if (updated) model.statuses.set(owner, updated.status);
  }
}

class RequestProviderApprovalCommand extends RuntimeCommand {
  constructor(readonly ownerIndex: number) {
    super();
  }

  override readonly label = "request provider approval";

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    const owners: OwnerId[] = ["main", ...model.threadIds];
    const owner = owners[this.ownerIndex % owners.length]!;
    const approval = harness.store.ledger.createApproval({
      threadId: owner,
      source: "provider",
      request: { kind: "approval", subject: "command", title: "Property approval" },
    });
    model.pendingProviderApprovals.add(approval.id);
    expect(harness.store.ledger.getApproval(approval.id)?.status).toBe("pending");
  }
}

class ResolveProviderApprovalCommand extends RuntimeCommand {
  constructor(readonly decisionIndex: number) {
    super();
  }

  override readonly label = "resolve provider approval";

  override async check(model: Readonly<RuntimeState>): Promise<boolean> {
    return model.pendingProviderApprovals.size > 0;
  }

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    const ids = [...model.pendingProviderApprovals];
    const id = ids[this.decisionIndex % ids.length]!;
    const decision = this.decisionIndex % 2 === 0 ? "allow" : "deny";
    const resolved = await harness.runtime.resolveInteraction(id, {
      kind: "approval",
      decision,
    });
    expect(resolved.status).toBe(decision === "allow" ? "approved" : "denied");
    model.pendingProviderApprovals.delete(id);
    await expect(
      harness.runtime.resolveInteraction(id, { kind: "approval", decision: "allow" }),
    ).rejects.toThrow("already");
  }
}

class LandCommand extends RuntimeCommand {
  constructor(
    readonly targetIndex: number,
    readonly provideVerification: boolean,
  ) {
    super();
  }

  override readonly label = "land thread";

  override async check(model: Readonly<RuntimeState>): Promise<boolean> {
    return model.threadIds.some((id) => !["landed", "discarded"].includes(model.statuses.get(id)!));
  }

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    const targets = harness.unsealed();
    if (targets.length === 0) return;
    const target = targets[this.targetIndex % targets.length]!;
    model.landAttempts++;
    const needsVerification = target.wikiPaths.includes("/projects/alpha/index.md");
    try {
      const landed = await harness.runtime.landThread(harness.claims(target.parentId), {
        threadId: target.id,
        summary: "Property landing",
        ...(this.provideVerification || needsVerification
          ? {
              verification: {
                checks: [{ name: "property", passed: true }],
                wikiPaths: target.wikiPaths,
              },
            }
          : {}),
      });
      expect(landed.status).toBe("landed");
      model.statuses.set(target.id, "landed");
      model.sealed.add(target.id);
      if (this.provideVerification) model.verifiedLandings++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("Verification required")) model.unverifiedLandRejections++;
      else if (!message.includes("descendant thread") && !message.includes("already sealed")) {
        expect.unreachable(`Unexpected landing rejection: ${message}`);
      }
    }
  }
}

class VerificationGateCommand extends RuntimeCommand {
  override readonly label = "verification gate then verified landing";

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    let target = harness
      .unsealed()
      .find((thread) => thread.wikiPaths.includes("/projects/alpha/index.md"));
    if (!target) {
      try {
        target = await harness.runtime.forkThread(harness.claims("main"), {
          title: "Verified gate",
          goal: "Verification",
          role: "worker",
          prompt: "Verify the gate",
          wikiPaths: ["/projects/alpha/index.md"],
        });
        model.threadIds.push(target.id);
        model.statuses.set(target.id, target.status);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).toMatch(/Active thread limit reached|Max descendants/);
        return;
      }
    }
    const caller = harness.claims(target.parentId);
    model.landAttempts++;
    try {
      await harness.runtime.landThread(caller, {
        threadId: target.id,
        summary: "Unverified landing must fail",
      });
      expect.unreachable("Unverified thread with verification rules was landed");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).toMatch(
        /Verification required|descendant thread/,
      );
      model.unverifiedLandRejections++;
    }
    const current = harness.store.ledger.getThread(target.id);
    if (!current || ["landed", "discarded"].includes(current.status)) return;
    const landed = await harness.runtime.landThread(caller, {
      threadId: target.id,
      summary: "Verified landing",
      verification: { checks: [{ name: "property", passed: true }], wikiPaths: target.wikiPaths },
    });
    expect(landed.status).toBe("landed");
    model.statuses.set(target.id, "landed");
    model.sealed.add(target.id);
    model.verifiedLandings++;
  }
}

class DiscardCommand extends RuntimeCommand {
  constructor(readonly targetIndex: number) {
    super();
  }

  override readonly label = "discard thread";

  override async check(model: Readonly<RuntimeState>): Promise<boolean> {
    return model.threadIds.some((id) => !["landed", "discarded"].includes(model.statuses.get(id)!));
  }

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    const targets = harness.unsealed();
    if (targets.length === 0) return;
    const target = targets[this.targetIndex % targets.length]!;
    const liveDescendantsBefore = liveDescendantsOf(harness, target);
    const landedBefore = descendantsOf(harness, target).filter(
      (member) => member.status === "landed",
    );
    model.discardAttempts++;
    await harness.runtime.discardThread(
      harness.claims(target.parentId),
      target.id,
      "Property discard",
    );
    for (const descendant of liveDescendantsBefore) {
      expect(harness.store.ledger.getThread(descendant.id)?.status).toBe("discarded");
      expect(
        harness.store.ledger
          .listSegments(descendant.id)
          .filter((segment) => segment.status === "active"),
      ).toHaveLength(0);
      model.statuses.set(descendant.id, "discarded");
      model.sealed.add(descendant.id);
    }
    for (const landed of landedBefore) {
      expect(harness.store.ledger.getThread(landed.id)?.status).toBe("landed");
      expect(
        harness.store.ledger
          .listSegments(landed.id)
          .filter((segment) => segment.status === "active"),
      ).toHaveLength(0);
    }
    expect(harness.store.ledger.getThread(target.id)?.status).toBe("discarded");
    for (const member of [target, ...liveDescendantsBefore, ...landedBefore]) {
      for (const approval of harness.store.ledger.listApprovals("pending", {
        threadId: member.id,
      })) {
        expect(approval.source).not.toBe("provider");
      }
    }
    model.statuses.set(target.id, "discarded");
    model.sealed.add(target.id);
  }
}

class ScopeProbeCommand extends RuntimeCommand {
  constructor(readonly pathIndex: number) {
    super();
  }

  override readonly label = "leaf wiki scope attack";

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    let leaves = harness.unsealed().filter((thread) => thread.role !== "supervisor");
    if (leaves.length === 0) {
      try {
        const leaf = await harness.runtime.forkThread(harness.claims("main"), {
          title: "Scope probe leaf",
          goal: "MCP scope",
          role: "worker",
          prompt: "Probe scope",
          wikiPaths: ["/root.md"],
        });
        model.threadIds.push(leaf.id);
        model.statuses.set(leaf.id, leaf.status);
        leaves = [leaf];
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        expect(message).toMatch(/Active thread limit reached|Max descendants/);
        return;
      }
    }
    const leaf = leaves[this.pathIndex % leaves.length]!;
    if (!harness.tokens.has(leaf.id)) {
      await harness.runtime.sendThreadMessage(leaf.id, "issue scope token");
    }
    const attacks = [
      "/projects/alpha/../beta.md",
      "/projects/beta.md",
      "/projects/alpha-evil/index.md",
      "/projects/alpha//index.md",
    ];
    const wikiPath = attacks[this.pathIndex % attacks.length]!;
    const proposalsBefore = harness.store.ledger.listWikiProposals().length;
    const call = (token: string) =>
      harness.mcp.handleRequest(token, {
        jsonrpc: "2.0",
        id: `scope-${model.scopeAttacks}`,
        method: "tools/call",
        params: {
          name: "wiki_propose",
          arguments: {
            path: wikiPath,
            action: "upsert",
            content: wikiContent("Invalid"),
            reason: "Reject out-of-scope writes",
            source_entries: [`thread:${leaf.id}`],
          },
        },
      });
    let response = await call(harness.tokens.get(leaf.id)!);
    // Tokens issued before a restart are revoked; re-issue once so the
    // denial below is the role/scope boundary, not a stale-token error.
    if (response.error?.code === -32001) {
      await harness.runtime.sendThreadMessage(leaf.id, "reissue scope token");
      response = await call(harness.tokens.get(leaf.id)!);
    }
    // Leaf roles (worker/reviewer) hit the supervisorOnly boundary, not a
    // generic token error: the denial must name the role and the tool.
    expect(response.error).toBeDefined();
    expect(response.error?.code).toBe(-32003);
    expect(response.error?.message).toMatch(
      new RegExp(`^Forbidden: role '${leaf.role}' cannot invoke 'wiki_propose'$`),
    );
    expect(response.result).toBeUndefined();
    expect(harness.store.ledger.listWikiProposals()).toHaveLength(proposalsBefore);
    model.scopeAttacks++;
  }
}

class RestartCommand extends RuntimeCommand {
  override readonly label = "restart runtime";

  async execute(model: RuntimeState, harness: RuntimeHarness): Promise<void> {
    await harness.restart();
    model.restarts++;
    for (const id of model.pendingProviderApprovals) {
      expect(harness.store.ledger.getApproval(id)?.status).toBe("expired");
    }
    model.pendingProviderApprovals.clear();
    for (const id of model.threadIds) {
      const record = harness.store.ledger.getThread(id);
      if (record && !model.sealed.has(id)) model.statuses.set(id, record.status);
    }
  }
}

function descendantsOf(harness: RuntimeHarness, root: ThreadRecord): ThreadRecord[] {
  const subtree = harness.store.ledger.listSubtree(root.rootAncestorId);
  const parentMap = new Map(subtree.map((node) => [node.id, node.parentId]));
  return subtree.filter((candidate) => {
    if (candidate.id === root.id || candidate.depth <= root.depth) return false;
    let cursor: OwnerId = candidate.parentId;
    while (cursor !== "main") {
      if (cursor === root.id) return true;
      const next = parentMap.get(cursor);
      if (!next) break;
      cursor = next;
    }
    return false;
  });
}

function liveDescendantsOf(harness: RuntimeHarness, root: ThreadRecord): ThreadRecord[] {
  return descendantsOf(harness, root).filter(
    (member) => member.status !== "landed" && member.status !== "discarded",
  );
}

function runtimeCommands(): fc.Arbitrary<RuntimeCommand[]> {
  const commands = [
    fc.constant(new ReleaseCapacityCommand()),
    fc.constant(new ForkCommand(0, 0, false)),
    fc.constant(new ForkCommand(1, 1, true)),
    fc.constant(new ForkCommand(2, 2, false)),
    fc.constant(new RunTurnCommand(0, 0)),
    fc.constant(new RunTurnCommand(1, 1)),
    fc.constant(new RunTurnCommand(2, 2)),
    fc.constant(new RequestProviderApprovalCommand(0)),
    fc.constant(new RequestProviderApprovalCommand(1)),
    fc.constant(new ResolveProviderApprovalCommand(0)),
    fc.constant(new ResolveProviderApprovalCommand(1)),
    fc.constant(new LandCommand(0, true)),
    fc.constant(new LandCommand(1, false)),
    fc.constant(new VerificationGateCommand()),
    fc.constant(new DiscardCommand(0)),
    fc.constant(new ScopeProbeCommand(0)),
    fc.constant(new ScopeProbeCommand(1)),
    fc.constant(new RestartCommand()),
  ];
  return fc.commands(commands, { size: "+1" });
}

describe("fast-check property-based invariant suites", () => {
  it("statefully checks runtime safety, circuit breakers, approvals, landing, discard, and restart", async () => {
    await fc.assert(
      fc.property(runtimeCommands(), async (commands) => {
        const model: RuntimeState = {
          threadIds: [],
          statuses: new Map(),
          sealed: new Set(),
          pendingProviderApprovals: new Set(),
          released: { value: false },
          forkAttempts: 0,
          maxActiveRejections: 0,
          maxDepthRejections: 0,
          turnRuns: 0,
          landAttempts: 0,
          unverifiedLandRejections: 0,
          verifiedLandings: 0,
          discardAttempts: 0,
          restarts: 0,
          scopeAttacks: 0,
        };
        const harness = new RuntimeHarness();
        try {
          const deep = await harness.runtime.forkThread(harness.claims("main"), {
            title: "Deep supervisor",
            goal: "Depth",
            role: "supervisor",
            prompt: "Deep",
            wikiPaths: ["/root.md"],
          });
          model.threadIds.push(deep.id);
          model.statuses.set(deep.id, deep.status);
          for (let index = 0; index < 2; index++) {
            const worker = await harness.runtime.forkThread(harness.claims("main"), {
              title: `Filler worker ${index}`,
              goal: "Capacity",
              role: "worker",
              prompt: "Fill",
              wikiPaths: ["/root.md"],
            });
            model.threadIds.push(worker.id);
            model.statuses.set(worker.id, worker.status);
          }
          harness.assertSafety(model);

          await fc.asyncModelRun(
            async () => ({ model, real: harness }),
            [
              new ForkCommand(0, 0, false),
              new ReleaseCapacityCommand(),
              new VerificationGateCommand(),
              new ForkCommand(0, 0, false),
              new ReleaseCapacityCommand(true),
              new ForkCommand(1, 2, false),
              new ReleaseCapacityCommand(true),
              new ForkCommand(1, 2, false),
              new ForkCommand(3, 0, false),
              new DiscardCommand(0),
              new ScopeProbeCommand(0),
              new RunTurnCommand(0, 0),
              new RequestProviderApprovalCommand(0),
              new ResolveProviderApprovalCommand(0),
              new RequestProviderApprovalCommand(1),
              new ResolveProviderApprovalCommand(1),
              new RestartCommand(),
            ],
          );
          await fc.asyncModelRun(async () => ({ model, real: harness }), commands);

          expect(
            model.maxActiveRejections,
            "MaxActive rejection was never exercised",
          ).toBeGreaterThan(0);
          expect(
            model.maxDepthRejections,
            "MaxDepth rejection was never exercised",
          ).toBeGreaterThan(0);
          expect(model.turnRuns).toBeGreaterThan(0);
          expect(model.landAttempts).toBeGreaterThan(0);
          expect(model.unverifiedLandRejections).toBeGreaterThan(0);
          expect(model.verifiedLandings).toBeGreaterThan(0);
          expect(model.discardAttempts).toBeGreaterThan(0);
          expect(model.scopeAttacks).toBeGreaterThan(0);
          expect(model.restarts).toBeGreaterThan(0);
        } finally {
          await harness.runtime.shutdown();
          harness.store.close();
        }
      }),
      { numRuns: 12, seed: 20270101 },
    );
  }, 15_000);

  it("fuzzes UTF-16 streaming bounds, silent parsing, Unicode prose, and fenced blocks", () => {
    const special = fc.constantFrom(
      "İ",
      "́",
      "😀",
      "\u200d",
      "\uFE0F",
      "\u2028",
      "\u2029",
      "\0",
      "\r\n",
      "\t",
      "<silent",
      "<silent/>",
      "</silent>",
      "::silent",
      "```",
      "  ",
      "prose",
    );
    const unicodeText = fc.oneof(
      fc.string({ unit: "binary", maxLength: 1_100 }),
      fc.array(special, { minLength: 0, maxLength: 45 }).map((parts) => parts.join("")),
    );

    fc.assert(
      fc.property(unicodeText, (text) => {
        let potential = false;
        let silent = false;
        expect(() => {
          potential = isPotentialSilentOutputPrefix(text);
          silent = parseSilentOutput(text).silent;
        }).not.toThrow();
        expect(typeof potential).toBe("boolean");
        expect(typeof silent).toBe("boolean");
        if (text.length > 512) expect(potential).toBe(false);
      }),
      { numRuns: 250, seed: 512 },
    );

    // Non-vacuous >512 coverage: fc.string() alone tops out below the bound,
    // so build long strings explicitly with actual UTF-16 length in
    // [513, 700] from ASCII, emoji, combining marks, and Turkish İ.
    // Track code-unit length while folding whole chunks (never splitting a
    // surrogate pair), then pad with "a" to reach exactly 513 if short.
    const longString = fc
      .array(fc.constantFrom("a", "b", "İ", "́", "😀", "\u200d", " ", "x"), {
        minLength: 513,
        maxLength: 900,
      })
      .map((parts) => {
        let text = "";
        for (const part of parts) {
          if (text.length + part.length > 700) break;
          text += part;
        }
        return text + "a".repeat(Math.max(0, 513 - text.length));
      });
    fc.assert(
      fc.property(longString, (text) => {
        expect(text.length).toBeGreaterThanOrEqual(513);
        expect(text.length).toBeLessThanOrEqual(700);
        expect(isPotentialSilentOutputPrefix(text)).toBe(false);
      }),
      { numRuns: 200, seed: 517 },
    );
    for (const length of [511, 512, 513]) {
      expect(isPotentialSilentOutputPrefix("a".repeat(length))).toBe(false);
      expect(isPotentialSilentOutputPrefix(`<silent>${"a".repeat(length - 8)}`)).toBe(false);
      expect(isPotentialSilentOutputPrefix("İ".repeat(length))).toBe(false);
    }
    expect(isPotentialSilentOutputPrefix("<silent")).toBe(true);

    fc.assert(
      fc.property(unicodeText, (text) => {
        const accumulated = `<silent${text}`;
        for (let length = 0; length <= accumulated.length; length++) {
          const prefix = accumulated.slice(0, length);
          if (prefix.length > 512) expect(isPotentialSilentOutputPrefix(prefix)).toBe(false);
        }
      }),
      { numRuns: 80, seed: 513 },
    );

    const plainProse = fc
      .array(
        fc.constantFrom(
          "ordinary prose",
          "visible text",
          "outside the tag",
          "```ts",
          "const x = 1;",
          "```",
          "İ",
          "😀",
        ),
        { minLength: 1, maxLength: 12 },
      )
      .map((parts) => parts.join(" "));
    fc.assert(
      fc.property(plainProse, (text) => {
        expect(parseSilentOutput(text)).toEqual({ silent: false });
      }),
      { numRuns: 150, seed: 514 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("plain", "  leading", "trailing  ", "\n both "),
        fc.constantFrom("ordinary text", "İ 😀", "```code\nvalue\n```", "<16ms", "a -> b"),
        (prefix, body) => {
          const text = `${prefix}<silent>${body}</silent>  `;
          expect(parseSilentOutput(text)).toEqual({ silent: false });
          expect(isPotentialSilentOutputPrefix(text)).toBe(false);
        },
      ),
      { numRuns: 100, seed: 515 },
    );

    const validSilent = fc.constantFrom(
      {
        text: "<silent/>",
        note: undefined,
      },
      {
        text: "<silent />",
        note: undefined,
      },
      {
        text: "<SILENT/>",
        note: undefined,
      },
      {
        text: "<silent>  note  </silent>",
        note: "note",
      },
      {
        text: "<silent>İ 😀</silent>",
        note: "İ 😀",
      },
      {
        text: "<silent><16ms</silent>",
        note: "<16ms",
      },
      {
        text: "<silent>```yaml\nkey: value\n```</silent>",
        note: "```yaml\nkey: value\n```",
      },
    );
    fc.assert(
      fc.property(validSilent, ({ text, note }) => {
        expect(parseSilentOutput(text)).toEqual(
          note === undefined ? { silent: true } : { silent: true, note },
        );
        expect(isPotentialSilentOutputPrefix(text)).toBe(true);
      }),
      { numRuns: 100, seed: 516 },
    );
  });

  it("fuzzes owned-scope normalization and rejects prefix collisions and traversal", async () => {
    const arbitraryPath = fc.string({ unit: "binary", maxLength: 100 }).map((value) => `/${value}`);
    const attacks = [
      "/projects/alpha/../beta.md",
      "/projects/alpha//index.md",
      "/projects/alpha\\index.md",
      "/projects/alpha\0/index.md",
      "/projects/alpha/./index.md",
      "/projects/alpha-evil/index.md",
      "/projects/alphabet/index.md",
      "/projects/beta.md/extra.md",
    ];
    // Empty-scope oracle: no path is ever inside zero owned scopes.
    await fc.assert(
      fc.property(arbitraryPath, fc.array(arbitraryPath, { maxLength: 6 }), (raw, mounted) => {
        expect(deriveOwnedWikiScopes("main", mounted)).toEqual(["/"]);
        expect(deriveOwnedWikiScopes("thr-property-worker" as ThreadId, mounted)).not.toEqual([
          "/",
        ]);
        expect(isPathWithinOwnedScopes(raw, [])).toBe(false);
      }),
      { numRuns: 200, seed: 700 },
    );

    // Nested-child oracle: strictly nested children under an owned directory
    // scope are inside; the same shapes under a file scope are not.
    const segment = fc
      .array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-"), {
        minLength: 1,
        maxLength: 12,
      })
      .map((parts) => parts.join(""));
    const nestedChild = fc
      .array(segment, { minLength: 1, maxLength: 3 })
      .map((parts) => `/projects/alpha/${parts.join("/")}.md`);
    await fc.assert(
      fc.property(nestedChild, (child) => {
        expect(isPathWithinOwnedScopes(child, ["/projects/alpha/"])).toBe(true);
        expect(isPathWithinOwnedScopes(child, ["/projects/beta.md"])).toBe(false);
        expect(isPathWithinOwnedScopes(child, [])).toBe(false);
      }),
      { numRuns: 150, seed: 701 },
    );

    // Explicit out-of-scope oracle: sibling projects, prefix collisions,
    // traversal, backslashes, and null bytes are always false.
    const outOfScope = [
      "/projects/beta.md",
      "/projects/alpha-evil/index.md",
      "/projects/alphabet/index.md",
      "/projects/alpha/../beta.md",
      "/projects/alpha/../../beta.md",
      "/projects/alpha/./index.md",
      "/projects/alpha//index.md",
      "/projects/alpha\\index.md",
      "/projects/alpha\0/index.md",
      "projects/alpha/index.md",
      "/projects/alpha",
    ];
    for (const bad of outOfScope) {
      expect(isPathWithinOwnedScopes(bad, ["/projects/alpha/"])).toBe(false);
      // /projects/beta.md itself is legitimately owned by its file scope.
      if (bad !== "/projects/beta.md") {
        expect(isPathWithinOwnedScopes(bad, ["/projects/beta.md"])).toBe(false);
      }
    }
    expect(isPathWithinOwnedScopes("/projects/alpha/index.md", ["/projects/alpha/"])).toBe(true);
    expect(isPathWithinOwnedScopes("/projects/alpha/index.md", ["/projects/alpha/index.md"])).toBe(
      true,
    );
    expect(isPathWithinOwnedScopes("/projects/beta.md", ["/projects/beta.md"])).toBe(true);

    await fc.assert(
      fc.property(fc.array(arbitraryPath, { maxLength: 6 }), (mounted) => {
        const scopes = deriveOwnedWikiScopes("thr-property-worker" as ThreadId, mounted);
        expect(scopes).not.toContain("/");
        for (const attack of attacks) {
          expect(isPathWithinOwnedScopes(attack, ["/projects/alpha/"])).toBe(false);
        }
      }),
      { numRuns: 100, seed: 702 },
    );

    expect(isPathWithinOwnedScopes("/projects/alpha/index.md", ["/projects/alpha/"])).toBe(true);
    expect(isPathWithinOwnedScopes("/projects/beta.md", ["/projects/beta.md"])).toBe(true);
    // Trailing NUL must fail closed even under a directory scope (prefix match).
    expect(isPathWithinOwnedScopes("/projects/alpha/index.md\0", ["/projects/alpha/"])).toBe(false);
    expect(isPathWithinOwnedScopes("/projects/beta.md\0", ["/projects/beta.md"])).toBe(false);
    expect(isPathWithinOwnedScopes("/projects/alpha/index.md\0", ["/"])).toBe(false);
    expect(isPathWithinOwnedScopes("/projects/alpha/index.md", ["/projects/alpha/\0"])).toBe(false);
    expect(
      deriveOwnedWikiScopes("thr-property-worker" as ThreadId, ["/projects/alpha/index.md"]),
    ).toEqual(["/projects/alpha/"]);
  });

  it("discard cascades to live descendants but leaves landed descendants landed", async () => {
    const harness = new RuntimeHarness();
    try {
      const parent = await harness.runtime.forkThread(harness.claims("main"), {
        title: "Cascade parent",
        goal: "Cascade",
        role: "supervisor",
        prompt: "Parent",
        wikiPaths: ["/root.md"],
      });
      const liveChild = await harness.runtime.forkThread(harness.claims(parent.id), {
        title: "Live child",
        goal: "Cascade",
        role: "worker",
        prompt: "Live",
        wikiPaths: ["/root.md"],
      });
      const landedChild = await harness.runtime.forkThread(harness.claims(parent.id), {
        title: "Landed child",
        goal: "Cascade",
        role: "worker",
        prompt: "Landed",
        wikiPaths: ["/root.md"],
      });
      await harness.runtime.sendThreadMessage(liveChild.id, "activate live child");
      const landed = await harness.runtime.landThread(harness.claims(parent.id), {
        threadId: landedChild.id,
        summary: "Land before cascade",
        verification: { checks: [{ name: "property", passed: true }], wikiPaths: ["/root.md"] },
      });
      expect(landed.status).toBe("landed");
      const liveBefore = liveDescendantsOf(harness, harness.store.ledger.getThread(parent.id)!);
      expect(liveBefore.length).toBeGreaterThan(0);
      expect(liveBefore.map((member) => member.id)).toContain(liveChild.id);
      await harness.runtime.discardThread(harness.claims("main"), parent.id, "Cascade discard");
      expect(harness.store.ledger.getThread(parent.id)?.status).toBe("discarded");
      for (const descendant of liveBefore) {
        expect(harness.store.ledger.getThread(descendant.id)?.status).toBe("discarded");
        expect(
          harness.store.ledger
            .listSegments(descendant.id)
            .filter((segment) => segment.status === "active"),
        ).toHaveLength(0);
      }
      expect(harness.store.ledger.getThread(landedChild.id)?.status).toBe("landed");
    } finally {
      await harness.runtime.shutdown();
      harness.store.close();
    }
  });
});
