import path from "node:path";
import type { ExtensionViewPayload, OwnerId, PactSettings } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import {
  evaluateEnforceBlockReason,
  mapPitchforkToolToAction,
  PactShadowAdapter,
  type PactStatusSnapshot,
  type PactUnboltInboxBridge,
  readEvidenceChecksForTree,
} from "./pact-adapter.js";

export interface PactController {
  readonly adapter: PactShadowAdapter;
  getStatus(): Promise<PactStatusSnapshot>;
}

const controllers = new WeakMap<PitchforkRuntime, PactController>();

export function pactControllerFor(runtime: PitchforkRuntime): PactController | undefined {
  return controllers.get(runtime);
}

/**
 * Built-in `pact` extension:
 * Opt-in policy observer and guard (`off` | `shadow` | `enforce`).
 * In `shadow` mode it never alters or blocks live turns, tool calls, or `thread_land`.
 * In `enforce` mode it rejects blocked MCP calls via `tool.before_call` / `thread.before_land`
 * and injects `blood-pact` `PreToolUse` hook config for provider adapters.
 */
export function createPactExtension(): PitchforkExtension {
  return {
    id: "pact",
    name: "Pact Policy",
    version: "0.2.0",
    description: "Optional shadow or enforcing policy observer and guard via blood-pact.",

    setup(api: ExtensionApi) {
      const getPactSettings = (): Partial<PactSettings> | undefined => {
        try {
          return api.settings.backend?.read().pact;
        } catch (err) {
          console.warn(
            `[pact] failed reading settings: ${err instanceof Error ? err.message : String(err)}`,
          );
          return undefined;
        }
      };

      const inboxBridge: PactUnboltInboxBridge = {
        findExisting(sourceKind, sourceId) {
          const ledger = api.runtime.store.ledger;
          if (typeof ledger.listInboxItems !== "function") return undefined;
          const rows = ledger
            .listInboxItems({ ownerId: "main", limit: 1_000 })
            .filter((row) => row.sourceKind === sourceKind && row.sourceId === sourceId);
          if (rows.length === 0) return undefined;
          const active = rows.find(
            (row) =>
              row.status === "queued" || row.status === "presented" || row.status === "snoozed",
          );
          if (active) return active;
          return rows.reduce((best, cur) => {
            const bestReps =
              typeof best.payload["cleanReps"] === "number" ? best.payload["cleanReps"] : -1;
            const curReps =
              typeof cur.payload["cleanReps"] === "number" ? cur.payload["cleanReps"] : -1;
            if (curReps !== bestReps) return curReps > bestReps ? cur : best;
            return cur.updatedAt > best.updatedAt ? cur : best;
          });
        },
        enqueue(item) {
          const ledger = api.runtime.store.ledger;
          if (typeof ledger.upsertInboxItem !== "function") return;
          ledger.upsertInboxItem(item);
        },
        onChanged() {
          if (typeof api.runtime.inboxChanged === "function") {
            api.runtime.inboxChanged();
          }
        },
      };

      const adapter = new PactShadowAdapter({
        getSettings: getPactSettings,
        inboxBridge,
      });
      const controller: PactController = {
        adapter,
        getStatus: () => adapter.getStatus(),
      };
      controllers.set(api.runtime, controller);

      let cachedWikiCommit = "";
      const wikiBytesCache = new Map<string, number>();

      const measureWikiBytes = (wikiPaths: readonly string[]): number => {
        try {
          const commit = api.runtime.wiki.getHeadCommit();
          if (commit !== cachedWikiCommit) {
            cachedWikiCommit = commit;
            wikiBytesCache.clear();
          }
          const key = JSON.stringify(wikiPaths);
          const hit = wikiBytesCache.get(key);
          if (hit !== undefined) return hit;
          const bundle = api.runtime.wiki.composeMountedNodes(wikiPaths);
          const bytes = Buffer.byteLength(bundle.formattedPrompt, "utf8");
          wikiBytesCache.set(key, bytes);
          return bytes;
        } catch (err) {
          console.warn(
            `[pact] failed measuring wiki bytes: ${err instanceof Error ? err.message : String(err)}`,
          );
          return 0;
        }
      };

      const resolveThreadMeta = (
        ownerId: OwnerId,
      ): {
        readonly role: string;
        readonly wikiPaths: readonly string[];
        readonly threadId?: string;
        readonly cwd?: string;
      } => {
        if (ownerId === "main") {
          return { role: "supervisor", wikiPaths: ["/root.md"] };
        }
        try {
          const thread = api.runtime.store.ledger.getThread(ownerId);
          if (!thread) return { role: "worker", wikiPaths: ["/root.md"] };
          return {
            role: thread.role,
            threadId: thread.id,
            ...(thread.cwd ? { cwd: thread.cwd } : {}),
            wikiPaths: thread.wikiPaths,
          };
        } catch (err) {
          console.warn(
            `[pact] failed resolving thread metadata for ${ownerId}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return { role: "worker", wikiPaths: ["/root.md"] };
        }
      };

      api.onEvent((event) => {
        if (adapter.getSettings().mode === "off") return;
        if (event.type === "tool_call") {
          const meta = resolveThreadMeta(event.ownerId);
          adapter.observeToolCallFireAndForget({
            callId: event.callId,
            ownerId: event.ownerId,
            role: meta.role,
            ...(meta.threadId ? { threadId: meta.threadId } : {}),
            tool: event.tool,
            input: event.input,
            ...(meta.cwd ? { cwd: meta.cwd } : {}),
            wikiPaths: meta.wikiPaths,
          });
          return;
        }
        if (event.type === "thread_event" && event.event.kind === "tool_call") {
          const meta = resolveThreadMeta(event.threadId);
          adapter.observeToolCallFireAndForget({
            callId: event.event.callId,
            ownerId: event.threadId,
            role: meta.role,
            threadId: event.threadId,
            tool: event.event.tool,
            input: event.event.input,
            ...(meta.cwd ? { cwd: meta.cwd } : {}),
            wikiPaths: meta.wikiPaths,
          });
        }
      });

      api.onHook("tool.before_call", (ctx) => {
        const mode = adapter.getSettings().mode;
        if (mode === "off") return;
        if (ctx.tool === "thread_land" || ctx.tool === "pact_status") return;
        const meta = resolveThreadMeta(ctx.claims.ownerId);
        let observedInput: unknown = ctx.args;
        if (
          ctx.tool === "thread_fork" &&
          ctx.args &&
          typeof ctx.args === "object" &&
          !Array.isArray(ctx.args)
        ) {
          const argsObj = ctx.args as Record<string, unknown>;
          const hasTriggerIds =
            argsObj["trigger_entry_ids"] !== undefined || argsObj["triggerEntryIds"] !== undefined;
          const hasTrigger =
            argsObj["trigger"] !== undefined ||
            argsObj["trigger_kind"] !== undefined ||
            argsObj["triggerKind"] !== undefined ||
            argsObj["trigger_source"] !== undefined ||
            argsObj["triggerSource"] !== undefined;
          if (ctx.claims.triggerEntryId && !hasTriggerIds) {
            observedInput = { ...argsObj, trigger_entry_ids: [ctx.claims.triggerEntryId] };
          } else if (ctx.claims.automated && !hasTrigger) {
            observedInput = { ...argsObj, trigger: "automation" };
          }
        }
        const observation = {
          ownerId: ctx.claims.ownerId,
          role: ctx.claims.role,
          ...(meta.threadId ? { threadId: meta.threadId } : {}),
          tool: ctx.tool,
          input: observedInput,
          ...(meta.cwd ? { cwd: meta.cwd } : {}),
          wikiPaths: meta.wikiPaths,
        };
        if (mode === "shadow") {
          adapter.observeToolCallFireAndForget(observation);
          return;
        }
        if (ctx.tool === "wiki_propose" && ctx.claims.role === "worker") {
          return {
            action: "reject",
            message:
              "Pact policy (global): Leaf workers must never edit the wiki directly; supervisors propose and verify.",
          };
        }
        return (async () => {
          const res = await adapter.observeToolCall(observation);
          const mapped = mapPitchforkToolToAction(ctx.tool, observedInput, meta.cwd);
          const sourceEntries = Array.isArray(ctx.args["source_entries"])
            ? ctx.args["source_entries"].filter(
                (item): item is string => typeof item === "string" && item.trim().length > 0,
              )
            : [];
          const rejectReason = evaluateEnforceBlockReason(res, {
            action: mapped.action,
            hasProvenance: sourceEntries.length > 0,
          });
          if (rejectReason) {
            return { action: "reject" as const, message: rejectReason };
          }
          return undefined;
        })();
      });

      api.onHook("thread.before_land", (ctx) => {
        const mode = adapter.getSettings().mode;
        if (mode === "off") return;
        const checks = ctx.verification?.checks ?? [];
        const checksMap: Record<string, boolean> = {};
        for (const check of checks) {
          const prev = checksMap[check.name];
          checksMap[check.name] = prev === false ? false : check.passed === true;
        }
        const hasPassingChecks = checks.length > 0 && checks.every((c) => c.passed === true);
        const reviewerVerified = ctx.reviewerVerified === true;
        const hasHumanOverride = ctx.humanOverride !== undefined;
        const verificationStatus = hasPassingChecks
          ? "checks_passed"
          : reviewerVerified
            ? "reviewer_verified"
            : hasHumanOverride
              ? "human_override"
              : "unverified";
        const observation = {
          ownerId: ctx.thread.parentId,
          role: "supervisor",
          threadId: ctx.thread.id,
          tool: "thread_land",
          input: {
            threadId: ctx.thread.id,
            verificationStatus,
            hasPassingChecks,
            reviewerVerified,
            ...(hasHumanOverride ? { humanOverride: true } : {}),
            ...(ctx.verification?.reviewerThreadId
              ? { reviewerThreadId: ctx.verification.reviewerThreadId }
              : {}),
            ...(ctx.baseTree ? { baseTree: ctx.baseTree } : {}),
            ...(ctx.candidateTree ? { candidateTree: ctx.candidateTree } : {}),
          },
          attestations: {
            checks: checksMap,
            reviewer_passed: reviewerVerified,
            ...(hasHumanOverride ? { humanOverride: true } : {}),
            ...(ctx.baseTree ? { baseTree: ctx.baseTree } : {}),
            ...(ctx.candidateTree ? { candidateTree: ctx.candidateTree } : {}),
          },
          ...(ctx.baseTree ? { baseTree: ctx.baseTree } : {}),
          ...(ctx.candidateTree ? { candidateTree: ctx.candidateTree } : {}),
          ...(ctx.thread.cwd ? { cwd: ctx.thread.cwd } : {}),
          wikiPaths: ctx.thread.wikiPaths,
          surface: "review" as const,
        };
        if (mode === "shadow") {
          adapter.observeToolCallFireAndForget(observation);
          return;
        }
        return (async () => {
          const res = await adapter.observeToolCall(observation);
          const evidence = readEvidenceChecksForTree(
            adapter.getSettings().stateDir,
            ctx.candidateTree,
            undefined,
            {
              ...(ctx.baseTree ? { baseTree: ctx.baseTree } : {}),
              ...(ctx.thread.cwd ? { repoRoot: path.resolve(ctx.thread.cwd) } : {}),
              strict: true,
            },
          );
          const mergedChecks: Record<string, boolean> = {};
          for (const [name, passed] of Object.entries(checksMap)) {
            mergedChecks[name] = mergedChecks[name] === false ? false : passed;
          }
          for (const [name, passed] of Object.entries(evidence.checks)) {
            mergedChecks[name] = mergedChecks[name] === false ? false : passed;
          }
          const isIndependentReviewerLanding =
            ctx.thread.role === "reviewer" &&
            Boolean(ctx.verification?.reviewedThreadId) &&
            (ctx.merge === undefined || ctx.merge === "none");
          const rejectReason = evaluateEnforceBlockReason(res, {
            action: "agent.land",
            checks: mergedChecks,
            reviewerPassed: evidence.reviewerFailed
              ? false
              : reviewerVerified || evidence.reviewerPassed,
            reviewerFailed: evidence.reviewerFailed,
            isIndependentReviewerLanding,
            humanOverride: hasHumanOverride,
          });
          if (rejectReason) {
            return { action: "reject" as const, message: rejectReason };
          }
          return undefined;
        })();
      });

      const activeHookOwners = new Set<OwnerId>();
      const clearedHookEnv = (): Record<string, string> => ({
        PITCHFORK_PACT_MODE: "off",
        PITCHFORK_PACT_BIN: "",
        PITCHFORK_PACT_CONFIG_DIR: "",
        PITCHFORK_PACT_STATE_DIR: "",
        PITCHFORK_PACT_SCOPE: "",
      });

      const resolveHookEnvForOwner = (
        ownerId: OwnerId,
        cwd?: string,
        wikiPaths?: readonly string[],
      ): Record<string, string> | undefined => {
        const mode = adapter.getSettings().mode;
        if (mode === "off") {
          if (activeHookOwners.delete(ownerId)) {
            return clearedHookEnv();
          }
          return undefined;
        }
        const envVars = adapter.buildProviderHookEnv(cwd, wikiPaths);
        if (Object.keys(envVars).length > 0) {
          activeHookOwners.add(ownerId);
          return envVars;
        }
        return undefined;
      };

      api.onHook("hydration.extend", (ctx) => {
        if (adapter.getSettings().mode !== "off") {
          const wikiBytes = measureWikiBytes(ctx.wikiPaths);
          adapter.observeContextFireAndForget({
            ownerId: ctx.ownerId,
            role: ctx.role,
            ...(ctx.thread ? { threadId: ctx.thread.id } : {}),
            ...(ctx.cwd ? { cwd: ctx.cwd } : {}),
            wikiPaths: ctx.wikiPaths,
            wikiBytes,
          });
        }
        const envVars = resolveHookEnvForOwner(ctx.ownerId, ctx.cwd, ctx.wikiPaths);
        if (envVars) {
          return { envVars };
        }
        return;
      });

      api.onHook("turn.before_dispatch", (ctx) => {
        const meta = resolveThreadMeta(ctx.ownerId);
        const envVars = resolveHookEnvForOwner(ctx.ownerId, meta.cwd, meta.wikiPaths);
        if (envVars) {
          return { action: "proceed" as const, options: { envVars } };
        }
        return;
      });

      api.registerTool(
        {
          name: "pact_status",
          description:
            "Inspect live Pact policy telemetry: active mode, engine, policy lint status, receipt counts, nag rate, recent caught events, friction relaxation candidates, pending unbolt graduation proposals, and context byte savings.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        },
        async () => adapter.getStatus(),
      );

      api.registerRoute({
        method: "GET",
        path: "/status",
        handler: async () => ({
          status: 200,
          body: await adapter.getStatus(),
        }),
      });

      api.registerView(
        {
          id: "main",
          title: "Pact Policy",
          description: "Opt-in shadow or enforcing policy observer and guard",
          kind: "kv",
        },
        async (): Promise<ExtensionViewPayload> => {
          const status = await adapter.getStatus();
          return {
            kind: "kv",
            title: "Pact Policy",
            summary:
              status.mode === "off"
                ? "off"
                : status.available
                  ? `${status.mode} (${status.receipts.total} receipts)`
                  : `${status.mode} (unavailable)`,
            entries: [
              { key: "Mode", value: status.mode },
              { key: "Engine", value: status.engine ?? "none" },
              { key: "Available", value: status.available ? "yes" : "no" },
              ...(status.binaryPath ? [{ key: "Binary", value: status.binaryPath }] : []),
              { key: "Policy commit", value: status.policy?.commit.slice(0, 12) ?? "none" },
              { key: "Receipts", value: String(status.receipts.total) },
              { key: "Nag rate", value: `${status.receipts.nagRatePct}%` },
              ...(status.notify
                ? [{ key: "Notify count", value: String(status.notify.count) }]
                : []),
              { key: "Unbolt proposals", value: String(status.unboltProposals.length) },
              ...(status.trustBoard
                ? [
                    {
                      key: "Trust board",
                      value: `${status.trustBoard.totalScopes} scopes (${status.trustBoard.counts.owned} owned)`,
                    },
                  ]
                : []),
              { key: "Context observed", value: String(status.context.threadsObserved) },
              { key: "Avg byte reduction", value: `${status.context.avgByteReductionPct}%` },
              ...(status.error ? [{ key: "Error", value: status.error }] : []),
            ],
          };
        },
      );

      api.registerCommand(
        {
          name: "pact",
          description: "Inspect Pact policy status and telemetry",
          usage: "fk pact [status]",
        },
        async () => ({
          ok: true,
          output: JSON.stringify(await adapter.getStatus(), null, 2),
        }),
      );

      api.registerService({
        start() {
          // Lazy load on first shadow event or status query.
        },
        stop() {
          controllers.delete(api.runtime);
          adapter.close();
        },
      });
    },
  };
}
