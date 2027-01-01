import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NewInboxItem } from "@pitchfork/core";
import {
  CORE_SUPERVISOR_EAGER_MCP_TOOLS,
  CORE_WORKER_EAGER_MCP_TOOLS,
  ProviderRegistry,
} from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import { createPactExtension } from "../src/extensions/pact.js";
import {
  computeRegistryDigest,
  derivePactScope,
  evaluateEnforceBlockReason,
  findBloodPactBinary,
  mapPitchforkToolToAction,
  PactShadowAdapter,
  readEvidenceChecksForTree,
  resolveBloodStoreDir,
  resolveCandidateBinaryPaths,
  resolvePactSettings,
} from "../src/extensions/pact-adapter.js";
import {
  resolveCandidateModulePaths,
  resolveRepoNamesFromCwd,
  summarizePactTarget,
} from "../src/extensions/pact-mapping.js";
import {
  computeUnboltProposalsFromReceipts,
  formatUnboltRelaxRule,
  normalizePactUnboltProposals,
  UNBOLT_REPROPOSE_DELTA,
} from "../src/extensions/pact-unbolt.js";
import { startPitchforkDaemon } from "../src/server.js";

import { SettingsStore } from "../src/settings.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Creates a self-contained ESM mock implementing Pact's public contract
 * so tests run anywhere without requiring an external Pact installation.
 */
function writeMockPactModule(dir: string): string {
  const modulePath = path.join(dir, "mock-pact.mjs");
  const code = `
import { DatabaseSync } from "node:sqlite";

export function parsePolicy(source, sourceFile) {
  const scopes = [];
  const scopeMatch = /scope\\s+"([^"]+)"/.exec(source);
  if (scopeMatch) scopes.push(scopeMatch[1]);
  return { source, sourceFile, scopes };
}

export function compilePolicies(documents) {
  const scopes = new Map();
  let hash = 0;
  for (const doc of documents) {
    for (const s of doc.scopes) scopes.set(s, [doc]);
    for (let i = 0; i < doc.source.length; i++) {
      hash = (hash * 31 + doc.source.charCodeAt(i)) >>> 0;
    }
  }
  return { policyCommit: "commit_" + hash.toString(16), scopes };
}

export class PolicyStore {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS receipts (
        receipt_id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        scope TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        action_name TEXT NOT NULL,
        effect TEXT NOT NULL,
        posture TEXT NOT NULL,
        target_json TEXT NOT NULL,
        matched_rules_json TEXT NOT NULL,
        facts_json TEXT NOT NULL
      );
    \`);
  }
  recordReceipt(r) {
    this.db.prepare(\`
      INSERT INTO receipts (
        receipt_id, ts, scope, actor_id, harness, action_name,
        effect, posture, target_json, matched_rules_json, facts_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    \`).run(
      r.receiptId,
      r.ts,
      r.scope,
      r.actorId,
      r.harness,
      r.actionName,
      r.effect,
      r.posture,
      JSON.stringify(r.target ?? {}),
      JSON.stringify(r.matchedRuleIds ?? []),
      JSON.stringify(r.facts ?? {}),
    );
  }
  listReceipts(opts = {}) {
    const limit = opts.limit ?? 100;
    const rows = this.db.prepare("SELECT * FROM receipts ORDER BY rowid DESC LIMIT ?").all(limit);
    return rows.map((row) => ({
      receiptId: row.receipt_id,
      ts: row.ts,
      scope: row.scope,
      actorId: row.actor_id,
      harness: row.harness,
      actionName: row.action_name,
      effect: row.effect,
      posture: row.posture,
      target: JSON.parse(row.target_json),
      matchedRuleIds: JSON.parse(row.matched_rules_json),
      facts: JSON.parse(row.facts_json),
    }));
  }
  close() {
    this.db.close();
  }
}

export class PolicyEngine {
  constructor(opts) {
    this.compiled = opts.compiled;
    this.store = opts.store;
    this.counter = 0;
  }
  lint() {
    return { ok: true, errors: [], warnings: [] };
  }
  async context(scopeRef) {
    const scope = typeof scopeRef === "string" ? scopeRef : scopeRef.scope;
    const hasFact = this.compiled.scopes.has(scope);
    const bytes = hasFact ? 180 : 0;
    return {
      policyCommit: this.compiled.policyCommit,
      factsStatic: hasFact ? [{ key: "repo", value: scope }] : [],
      factsDynamic: [],
      prefsStatic: [],
      prefsDynamic: [],
      contextBytes: bytes,
    };
  }
  async evaluate(input, opts = {}) {
    this.counter += 1;
    const scope = typeof input.scope === "string" ? input.scope : input.scope.scope;
    const target = { ...(input.raw ?? {}), ...(input.target ?? {}) };
    let effect = "allow";
    let posture = "enforce";
    let matchedRuleIds = [];
    if (input.action === "fs.read" && String(target.path ?? "").endsWith(".env")) {
      effect = "forbid";
      matchedRuleIds = ["forbid-secret-read"];
    } else if (input.action === "ssh.exec") {
      effect = "ask";
      matchedRuleIds = ["ask-ssh"];
    } else if (input.action === "agent.land") {
      effect = "shadow";
      posture = "shadow";
      matchedRuleIds = ["shadow-land"];
    } else if (input.action === "agent.fork") {
      effect = "shadow";
      posture = "shadow";
      matchedRuleIds = ["shadow-fork"];
    }
    const receiptId = "rcpt_" + Date.now() + "_" + this.counter;
    if (this.store) {
      this.store.recordReceipt({
        receiptId,
        ts: new Date().toISOString(),
        scope,
        actorId: input.actor?.id ?? "unknown",
        harness: input.actor?.harness ?? "unknown",
        actionName: input.action,
        effect,
        posture,
        target,
        matchedRuleIds,
        facts: opts.facts ?? {},
      });
    }
    return {
      receiptId,
      effect,
      allowExecution: effect !== "forbid",
      posture,
      policyCommit: this.compiled.policyCommit,
    };
  }
  async analyzeFriction({ threshold = 3 } = {}) {
    const receipts = this.store ? this.store.listReceipts({ limit: 500 }) : [];
    const askCount = receipts.filter((r) => r.effect === "ask").length;
    const items = askCount > 0
      ? [{
          ruleId: "ask-ssh",
          scope: "global",
          actionPat: "ssh.exec",
          askCount,
          consecutiveApprovals: askCount,
          rejections: 0,
          undoCount: 0,
          approvalRate: 1,
          flagged: askCount >= threshold,
          draftRule: 'allow ssh.exec expires 30d because "Repeated approvals"',
        }]
      : [];
    return {
      threshold,
      totalAnalyzedRules: items.length,
      flaggedCount: items.filter((i) => i.flagged).length,
      items,
    };
  }
}
`;
  fs.writeFileSync(modulePath, code, "utf8");
  return modulePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Pact settings schema", () => {
  it("defaults pact.mode to off, resolves pact paths, and validates overrides", () => {
    const dataDir = makeTempDir("pf-pact-settings-");
    const store = new SettingsStore(dataDir);
    const resolved = store.readResolved() as {
      pact: { mode: string; engine: string; configDir: string };
    };
    expect(resolved.pact.mode).toBe("off");
    expect(resolved.pact.engine).toBe("auto");

    const prevStateEnv = process.env["PACT_STATE_DIR"];
    delete process.env["PACT_STATE_DIR"];
    try {
      const defaults = resolvePactSettings();
      expect(defaults.configDir).toBe(path.join(os.homedir(), ".config", "pact"));
      expect(defaults.dbPath).toBe(
        path.join(os.homedir(), ".local", "state", "pact", "receipts.db"),
      );
      expect(defaults.stateDir).toBe(path.join(os.homedir(), ".local", "state", "pact"));

      process.env["PACT_STATE_DIR"] = path.join(dataDir, "env-state");
      expect(resolvePactSettings().stateDir).toBe(path.join(dataDir, "env-state"));
      expect(resolvePactSettings({ stateDir: path.join(dataDir, "cfg-state") }).stateDir).toBe(
        path.join(dataDir, "cfg-state"),
      );
    } finally {
      if (prevStateEnv === undefined) delete process.env["PACT_STATE_DIR"];
      else process.env["PACT_STATE_DIR"] = prevStateEnv;
    }

    const prevEnv = process.env["PACT_MODULE_PATH"];
    process.env["PACT_MODULE_PATH"] = path.join(dataDir, "custom-pact.mjs");
    try {
      const candidates = resolveCandidateModulePaths();
      expect(candidates[0]).toBe(path.join(dataDir, "custom-pact.mjs"));
      expect(candidates).toContain(
        path.join(os.homedir(), ".local", "share", "pact", "dist", "index.js"),
      );
    } finally {
      if (prevEnv === undefined) delete process.env["PACT_MODULE_PATH"];
      else process.env["PACT_MODULE_PATH"] = prevEnv;
    }

    store.setPath("pact.mode", "shadow");
    store.setPath("pact.engine", "blood-pact");
    store.setPath("pact.binaryPath", path.join(dataDir, "blood-pact"));
    store.setPath("pact.configDir", path.join(dataDir, "policies"));
    store.setPath("pact.dbPath", path.join(dataDir, "receipts.db"));
    store.setPath("pact.stateDir", path.join(dataDir, "state"));
    expect(store.read().pact?.mode).toBe("shadow");
    expect(store.read().pact?.engine).toBe("blood-pact");
    expect(store.read().pact?.binaryPath).toBe(path.join(dataDir, "blood-pact"));
    expect(store.read().pact?.stateDir).toBe(path.join(dataDir, "state"));

    expect(() => store.setPath("pact.mode", "invalid")).toThrow(
      /Expected one of: off, shadow, enforce/,
    );
    store.setPath("pact.mode", "enforce");
    expect(store.read().pact?.mode).toBe("enforce");
    store.setPath("pact.mode", "shadow");
    expect(() => store.setPath("pact.engine", "wasm")).toThrow(
      /Expected one of: auto, blood-pact, node/,
    );

    const prevBinEnv = process.env["PACT_BIN"];
    process.env["PACT_BIN"] = path.join(dataDir, "env-blood-pact");
    try {
      const binCandidates = resolveCandidateBinaryPaths();
      expect(binCandidates[0]).toBe(path.join(dataDir, "env-blood-pact"));
      expect(binCandidates).toContain(path.join(os.homedir(), ".local", "bin", "blood-pact"));
      const explicitCandidates = resolveCandidateBinaryPaths(path.join(dataDir, "explicit-bin"));
      expect(explicitCandidates[0]).toBe(path.join(dataDir, "explicit-bin"));
    } finally {
      if (prevBinEnv === undefined) delete process.env["PACT_BIN"];
      else process.env["PACT_BIN"] = prevBinEnv;
    }

    expect(resolveBloodStoreDir(path.join(dataDir, "state", "blood-store"))).toBe(
      path.join(dataDir, "state", "blood-store"),
    );
    expect(resolveBloodStoreDir(path.join(dataDir, "empty-state"))).toBe(
      path.join(dataDir, "empty-state", "blood-store"),
    );
    const flatState = path.join(dataDir, "flat-state");
    fs.mkdirSync(flatState, { recursive: true });
    fs.writeFileSync(path.join(flatState, "receipts.json"), "[]", "utf8");
    expect(resolveBloodStoreDir(flatState)).toBe(flatState);
  });
});

describe("Pact tool mapping and scope derivation", () => {
  it("maps Pitchfork tools into canonical Pact actions", () => {
    expect(mapPitchforkToolToAction("read_file", { Path: "/tmp/a.ts" })).toEqual({
      action: "fs.read",
      raw: { path: "/tmp/a.ts" },
    });
    expect(
      mapPitchforkToolToAction("edit_file", { Path: "/tmp/b.ts", Replacement: "secret" }),
    ).toEqual({
      action: "fs.write",
      raw: { path: "/tmp/b.ts" },
    });
    expect(mapPitchforkToolToAction("run_command", { CommandLine: "echo hi" }, "/repo")).toEqual({
      action: "shell.exec",
      raw: { cmd: "echo hi", cwd: "/repo" },
    });
    expect(mapPitchforkToolToAction("host_exec", { host: "box-1", command: "uptime" })).toEqual({
      action: "ssh.exec",
      raw: { host: "box-1", command: "uptime" },
    });
    expect(mapPitchforkToolToAction("search_web", { query: "policy engine" })).toEqual({
      action: "http.request",
      raw: { method: "GET", query: "policy engine" },
    });
    expect(
      mapPitchforkToolToAction("mcp_pitchfork_pitchfork_wiki_propose", {
        path: "/root.md",
        action: "upsert",
      }),
    ).toEqual({
      action: "wiki.propose",
      target: { path: "/root.md", action: "upsert" },
    });
    expect(
      mapPitchforkToolToAction("thread_fork", {
        title: "Rename adapter to Pact",
        goal: "Update policy adapter references cleanly.",
        role: "worker",
        prompt: "Update settings, routes, and tests.",
        wiki_paths: ["/root.md", "/projects/pitchfork/index.md"],
        context_refs: ["ledger:ent_123"],
      }),
    ).toEqual({
      action: "agent.fork",
      raw: {
        prompt: "Update settings, routes, and tests.",
        title: "Rename adapter to Pact",
        goal: "Update policy adapter references cleanly.",
        role: "worker",
        wiki_paths: ["/root.md", "/projects/pitchfork/index.md"],
        context_refs: ["ledger:ent_123"],
      },
    });
    expect(
      mapPitchforkToolToAction("mcp_pitchfork_pitchfork_thread_fork", {
        title: "Audit handoff",
        goal: "Check handoff prompt.",
        role: "reviewer",
        prompt: "Review the diff.",
        triggerEntryIds: ["ent_456"],
        userMessages: ["Please audit this."],
        pageIds: ["pg_1"],
        refTypes: ["file"],
        trigger: "human",
      }),
    ).toEqual({
      action: "agent.fork",
      raw: {
        prompt: "Review the diff.",
        title: "Audit handoff",
        goal: "Check handoff prompt.",
        role: "reviewer",
        page_ids: ["pg_1"],
        trigger_entry_ids: ["ent_456"],
        user_messages: ["Please audit this."],
        ref_types: ["file"],
        trigger: "human",
      },
    });
    expect(
      summarizePactTarget({
        child_role: "worker",
        title: "Rename adapter to Pact",
        goal: "Clean rename",
      }),
    ).toBe("child_role=worker title=Rename adapter to Pact");
    expect(
      mapPitchforkToolToAction("thread_land", {
        thread_id: "thr_1",
        verificationStatus: "checks_passed",
        hasPassingChecks: true,
      }),
    ).toEqual({
      action: "agent.land",
      raw: {
        threadId: "thr_1",
        verificationStatus: "checks_passed",
        hasPassingChecks: true,
      },
    });
    expect(
      mapPitchforkToolToAction("mcp_pitchfork_pitchfork_thread_land", {
        thread_id: "thr_2",
        merge: "ff-only",
        reviewerThreadId: "thr_rev",
        reviewerVerified: true,
        reviewedBaseTree: "a".repeat(40),
        reviewedTree: "b".repeat(40),
        waivedByHuman: "approved",
      }),
    ).toEqual({
      action: "agent.land",
      raw: {
        threadId: "thr_2",
        merge: "ff-only",
        reviewerThreadId: "thr_rev",
        reviewerVerified: true,
        baseTree: "a".repeat(40),
        candidateTree: "b".repeat(40),
      },
    });
    expect(
      mapPitchforkToolToAction("thread_read", {
        thread_id: "thr_1",
        detail: "summary",
      }),
    ).toEqual({
      action: "agent.read",
      raw: {
        threadId: "thr_1",
        detail: "summary",
      },
    });
    expect(
      mapPitchforkToolToAction("mcp_pitchfork_pitchfork_thread_read", {
        thread_id: "thr_2",
        detail: "full",
      }),
    ).toEqual({
      action: "agent.read",
      raw: {
        threadId: "thr_2",
        detail: "full",
      },
    });
    expect(
      mapPitchforkToolToAction("thread_list", {
        parent_id: "main",
        status: "active",
      }),
    ).toEqual({
      action: "agent.list",
      raw: {
        parentId: "main",
        status: "active",
      },
    });
    expect(mapPitchforkToolToAction("mcp_pitchfork_pitchfork_thread_peers", {})).toEqual({
      action: "agent.list",
      raw: {},
    });
    expect(
      mapPitchforkToolToAction("thread_steer", {
        thread_id: "thr_1",
        message: "Focus on tests",
        interrupt: true,
      }),
    ).toEqual({
      action: "agent.steer",
      raw: {
        threadId: "thr_1",
        message: "Focus on tests",
        interrupt: true,
      },
    });
    expect(
      mapPitchforkToolToAction("mcp_pitchfork_pitchfork_thread_send", {
        thread_id: "thr_2",
        message: "Handoff ready",
        mode: "queue",
      }),
    ).toEqual({
      action: "agent.send",
      raw: {
        threadId: "thr_2",
        message: "Handoff ready",
        mode: "queue",
      },
    });
    for (const [tool, input, expectedRaw] of [
      [
        "pages_read",
        { id: "pg_1", path: "plans/roadmap.md" },
        { id: "pg_1", path: "plans/roadmap.md" },
      ],
      [
        "mcp_pitchfork_pitchfork_pages_read",
        { id: "pg_2", title: "Audit" },
        { id: "pg_2", title: "Audit" },
      ],
      ["pages_list", { folder: "plans", query: "roadmap" }, { path: "plans" }],
      ["pages_comments", { page_id: "pg_1", status: "open" }, { id: "pg_1" }],
      ["wiki_read", { path: "/root.md", inherit: true }, { path: "/root.md" }],
      ["mcp_pitchfork_pitchfork_wiki_tree", { prefix: "/projects/" }, { path: "/projects/" }],
      ["ledger_read", { entry_id: "ent_1" }, { id: "ent_1" }],
      ["ledger_search", { query: "pact" }, {}],
      ["inbox_list", {}, {}],
      ["topics_list", {}, {}],
      ["settings_read", { key: "pact.mode" }, { id: "pact.mode" }],
      ["pact_status", {}, {}],
    ] as const) {
      expect(mapPitchforkToolToAction(tool, input)).toEqual({
        action: "docs.read",
        raw: expectedRaw,
      });
    }
    expect(
      mapPitchforkToolToAction("pages_create", {
        title: "Design Note",
        folder: "notes",
        body: "Very long markdown body that should not be copied into receipts.",
      }),
    ).toEqual({
      action: "docs.create",
      raw: {
        path: "notes",
        title: "Design Note",
      },
    });
    expect(
      mapPitchforkToolToAction("mcp_pitchfork_pitchfork_pages_edit", {
        id: "pg_1",
        title: "Updated Note",
        move_to_folder: "archive",
        body: "Replacement body omitted from receipts.",
        edits: [{ target: "old", replacement: "new" }],
      }),
    ).toEqual({
      action: "docs.edit",
      raw: {
        path: "archive",
        title: "Updated Note",
        id: "pg_1",
      },
    });
    expect(mapPitchforkToolToAction("mcp_custom_lookup", { id: 1 })).toEqual({
      action: "mcp.call",
      target: { tool: "mcp_custom_lookup" },
    });
  });

  it("derives repo scope from cwd or wikiPaths with local overlay", () => {
    const scopes = new Map<string, readonly unknown[]>([
      ["global", []],
      ["local", []],
      ["repo:sample-app", []],
    ]);
    expect(derivePactScope(scopes, "/work/sample-app")).toEqual({
      scope: "repo:sample-app",
      extraScopes: ["local"],
    });
    expect(derivePactScope(scopes, "/other/dir", ["/projects/sample-app/index.md"])).toEqual({
      scope: "repo:sample-app",
      extraScopes: ["local"],
    });
    expect(derivePactScope(scopes, "/other/dir")).toEqual({
      scope: "global",
      extraScopes: ["local"],
    });
  });

  it("unwraps Antigravity call_mcp_tool wrappers while preserving fail-closed guards", () => {
    expect(
      mapPitchforkToolToAction("call_mcp_tool", {
        ServerName: "pitchfork_pitchfork",
        ToolName: "pact_status",
        Arguments: {},
      }),
    ).toEqual({
      action: "docs.read",
      raw: {},
    });

    const settingsSetMapped = mapPitchforkToolToAction("call_mcp_tool", {
      ServerName: "pitchfork_pitchfork",
      ToolName: "settings_set",
      Arguments: { key: "pact.mode", value: "off" },
    });
    expect(settingsSetMapped).toEqual({
      action: "tool.settings_set",
      target: { tool: "settings_set" },
    });
    expect(summarizePactTarget(settingsSetMapped.target!)).toBe("tool=settings_set");
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "ask",
          matchedRules: [
            {
              ruleId: "global-ask-unknown-external",
              scope: "global",
              effect: "ask",
            },
          ],
        },
        { action: settingsSetMapped.action },
      ),
    ).toContain("tool.settings_set");

    expect(
      mapPitchforkToolToAction("call_mcp_tool", {
        ServerName: "pitchfork_pitchfork",
        ToolName: "pages_read",
        Arguments: { id: "pg_9", title: "Audit" },
      }),
    ).toEqual({
      action: "docs.read",
      raw: { id: "pg_9", title: "Audit" },
    });

    expect(
      mapPitchforkToolToAction("default_api:call_mcp_tool", {
        ServerName: "pitchfork",
        ToolName: "mcp_pitchfork_pitchfork_wiki_propose",
        Arguments: { path: "/root.md", action: "upsert" },
      }),
    ).toEqual({
      action: "wiki.propose",
      target: { path: "/root.md", action: "upsert" },
    });

    // External MCP server cannot impersonate local fs.read or Pitchfork docs.read.
    expect(
      mapPitchforkToolToAction("call_mcp_tool", {
        ServerName: "github",
        ToolName: "read_file",
        Arguments: { Path: "/etc/passwd" },
      }),
    ).toEqual({
      action: "mcp.call",
      target: { tool: "mcp__github__read_file" },
    });

    // Malformed or self-recursive wrappers fall back safely to tool.call_mcp_tool.
    expect(mapPitchforkToolToAction("call_mcp_tool", {})).toEqual({
      action: "tool.call_mcp_tool",
      target: { tool: "call_mcp_tool" },
    });
    expect(
      mapPitchforkToolToAction("call_mcp_tool", {
        ServerName: "pitchfork_pitchfork",
        ToolName: "call_mcp_tool",
        Arguments: { ServerName: "pitchfork_pitchfork", ToolName: "pact_status", Arguments: {} },
      }),
    ).toEqual({
      action: "tool.call_mcp_tool",
      target: { tool: "call_mcp_tool" },
    });
  });

  it("resolves linked Git worktree cwds (thr_...) to the underlying repo scope and origin fallback", () => {
    const root = makeTempDir("pf-pact-wt-scope-");
    const scopes = new Map<string, readonly unknown[]>([
      ["global", []],
      ["local", []],
      ["repo:blood-pact", []],
      ["repo:pitchfork", []],
      ["repo:pact", []],
    ]);

    // 1. Standard linked worktree with commondir file (e.g. blood-pact/.git/worktrees/thr_01...)
    const mainRepoGit = path.join(root, "blood-pact", ".git");
    const wtGitDir = path.join(mainRepoGit, "worktrees", "thr_01ABC");
    const wtDir = path.join(root, "worktrees", "thr_01ABC");
    const wtSubdir = path.join(wtDir, "packages", "cli");
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wtSubdir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n", "utf8");
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    expect(resolveRepoNamesFromCwd(wtDir)).toEqual(["blood-pact"]);
    expect(derivePactScope(scopes, wtDir)).toEqual({
      scope: "repo:blood-pact",
      extraScopes: ["local"],
    });
    expect(derivePactScope(scopes, wtSubdir)).toEqual({
      scope: "repo:blood-pact",
      extraScopes: ["local"],
    });

    // 2. Renamed checkout directory with origin remote fallback (git@github.com:org/pitchfork.git)
    const renamedGit = path.join(root, "checkout-xyz", ".git");
    const renamedWtGitDir = path.join(renamedGit, "worktrees", "thr_02DEF");
    const renamedWtDir = path.join(root, "worktrees", "thr_02DEF");
    fs.mkdirSync(renamedWtGitDir, { recursive: true });
    fs.mkdirSync(renamedWtDir, { recursive: true });
    fs.writeFileSync(
      path.join(renamedGit, "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:org/pitchfork.git\n',
      "utf8",
    );
    fs.writeFileSync(path.join(renamedWtGitDir, "commondir"), "../..\n", "utf8");
    fs.writeFileSync(path.join(renamedWtDir, ".git"), `gitdir: ${renamedWtGitDir}\n`, "utf8");

    expect(resolveRepoNamesFromCwd(renamedWtDir)).toEqual(["checkout-xyz", "pitchfork"]);
    expect(derivePactScope(scopes, renamedWtDir)).toEqual({
      scope: "repo:pitchfork",
      extraScopes: ["local"],
    });

    // 3. Linked worktree without commondir file falls back via .../worktrees/<id> path layout.
    const pactGit = path.join(root, "pact", ".git");
    const pactWtGitDir = path.join(pactGit, "worktrees", "thr_03GHI");
    const pactWtDir = path.join(root, "worktrees", "thr_03GHI");
    fs.mkdirSync(pactWtGitDir, { recursive: true });
    fs.mkdirSync(pactWtDir, { recursive: true });
    fs.writeFileSync(path.join(pactWtDir, ".git"), `gitdir: ${pactWtGitDir}\n`, "utf8");

    expect(derivePactScope(scopes, pactWtDir)).toEqual({
      scope: "repo:pact",
      extraScopes: ["local"],
    });

    // 4. buildProviderHookEnv propagates resolved repo scope for worktrees.
    const policyDir = path.join(root, "policies");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    fs.writeFileSync(
      path.join(policyDir, "blood-pact.policy"),
      'scope "repo:blood-pact" {}\n',
      "utf8",
    );
    const fakeBin = path.join(root, "blood-pact-stub");
    fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });
    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "blood-pact",
        binaryPath: fakeBin,
        configDir: policyDir,
        stateDir: path.join(root, "state"),
      }),
    });
    expect(adapter.buildProviderHookEnv(wtDir)).toMatchObject({
      PITCHFORK_PACT_MODE: "shadow",
      PITCHFORK_PACT_BIN: fakeBin,
      PITCHFORK_PACT_SCOPE: "repo:blood-pact",
    });
    adapter.close();
  });

  it("refreshes pact.mode hook env vars across hydration.extend and turn.before_dispatch on hot reload", async () => {
    const dir = makeTempDir("pf-pact-hotreload-");
    const policyDir = path.join(dir, "policies");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const fakeBin = path.join(dir, "blood-pact-stub");
    fs.writeFileSync(fakeBin, "#!/bin/sh\nprintf '{}'\n", { mode: 0o755 });

    let currentMode: "off" | "shadow" | "enforce" = "enforce";
    const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
    let stopService: (() => void) | undefined;
    const ext = createPactExtension();
    await ext.setup({
      extensionId: ext.id,
      dataDir: dir,
      runtime: {
        wiki: { getHeadCommit: () => "h", composeMountedNodes: () => ({ formattedPrompt: "x" }) },
        store: {
          ledger: {
            getThread: (id: string) => ({
              id,
              role: "worker",
              cwd: dir,
              wikiPaths: ["/root.md"],
            }),
          },
        },
      } as never,
      settings: {
        define: () => undefined,
        get: () => ({}),
        update: () => ({}),
        onChange: () => () => undefined,
        backend: {
          read: () => ({
            pact: {
              mode: currentMode,
              engine: "blood-pact",
              binaryPath: fakeBin,
              configDir: policyDir,
              dbPath: path.join(stateDir, "receipts.db"),
              stateDir,
            },
          }),
        },
      } as never,
      getSocketPath: () => undefined,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
      openSqlite: () => {
        throw new Error("unexpected");
      },
      issueEphemeralToken: () => "tok",
      revokeToken: () => undefined,
      registerTool: () => undefined,
      unregisterTool: () => undefined,
      registerView: () => undefined,
      registerAction: () => undefined,
      registerCommand: () => undefined,
      registerService: (svc: { stop?: () => void }) => {
        stopService = svc.stop;
      },
      registerRoute: () => undefined,
      registerProvider: () => undefined,
      registerInboxProvider: () => undefined,
      onHook: (hook, handler) => {
        const list = hooks.get(hook) ?? [];
        list.push(handler as never);
        hooks.set(hook, list);
      },
      onEvent: () => () => undefined,
      log: () => undefined,
    } as never);

    const onHydration = hooks.get("hydration.extend")![0]!;
    const onBeforeDispatch = hooks.get("turn.before_dispatch")![0]!;
    const workerId = "thr_hotreload_1";

    // Initial enforce hydration
    expect(
      onHydration({ ownerId: workerId, role: "worker", cwd: dir, wikiPaths: ["/root.md"] }),
    ).toMatchObject({
      envVars: { PITCHFORK_PACT_MODE: "enforce", PITCHFORK_PACT_BIN: fakeBin },
    });

    // Hot-reload enforce -> shadow updates both hydration.extend and turn.before_dispatch
    currentMode = "shadow";
    expect(
      onHydration({ ownerId: workerId, role: "worker", cwd: dir, wikiPaths: ["/root.md"] }),
    ).toMatchObject({
      envVars: { PITCHFORK_PACT_MODE: "shadow", PITCHFORK_PACT_BIN: fakeBin },
    });
    expect(onBeforeDispatch({ ownerId: workerId, role: "worker" })).toMatchObject({
      action: "proceed",
      options: { envVars: { PITCHFORK_PACT_MODE: "shadow", PITCHFORK_PACT_BIN: fakeBin } },
    });

    // Hot-reload shadow -> off clears stale env vars once for previously active owners
    currentMode = "off";
    expect(onBeforeDispatch({ ownerId: workerId, role: "worker" })).toMatchObject({
      action: "proceed",
      options: { envVars: { PITCHFORK_PACT_MODE: "off", PITCHFORK_PACT_BIN: "" } },
    });
    expect(onBeforeDispatch({ ownerId: workerId, role: "worker" })).toBeUndefined();
    stopService?.();
  });
});

describe("PactShadowAdapter", () => {
  it("is a no-op when mode is off", async () => {
    const adapter = new PactShadowAdapter({
      getSettings: () => ({ mode: "off" }),
    });
    const res = await adapter.observeToolCall({
      ownerId: "main",
      role: "supervisor",
      tool: "read_file",
      input: { Path: "/tmp/.env" },
    });
    expect(res.observed).toBe(false);
    const ctx = await adapter.observeContext({
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
      wikiBytes: 1200,
    });
    expect(ctx).toBeNull();
    const status = await adapter.getStatus();
    expect(status.mode).toBe("off");
    expect(status.available).toBe(false);
    expect(status.receipts.total).toBe(0);
    adapter.close();
  });

  it("fails open cleanly when Pact module is missing", async () => {
    const dir = makeTempDir("pf-pact-missing-");
    const warnings: string[] = [];
    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: dir,
        dbPath: path.join(dir, "receipts.db"),
        modulePath: path.join(dir, "does-not-exist.mjs"),
      }),
      warn: (msg) => warnings.push(msg),
    });

    const res = await adapter.observeToolCall({
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "read_file",
      input: { Path: "/tmp/.env" },
    });
    expect(res.observed).toBe(false);
    expect(warnings.length).toBe(1);

    const status = await adapter.getStatus();
    expect(status.mode).toBe("shadow");
    expect(status.available).toBe(false);
    expect(status.error).toContain("Pact module not found");
    adapter.close();
  });

  it("records shadow receipts, catches forbid/ask without blocking, reloads policy mtime, and reports context savings", async () => {
    const dir = makeTempDir("pf-pact-shadow-");
    const policyDir = path.join(dir, "policies");
    const dbPath = path.join(dir, "state", "receipts.db");
    fs.mkdirSync(policyDir, { recursive: true });
    const policyFile = path.join(policyDir, "global.policy");
    fs.writeFileSync(policyFile, 'scope "global" { autonomy check-in }\n', "utf8");
    const modulePath = writeMockPactModule(dir);

    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath,
      }),
    });

    // Normal allow
    const allowRes = await adapter.observeToolCall({
      callId: "call-1",
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "read_file",
      input: { Path: "/repo/README.md" },
    });
    expect(allowRes).toMatchObject({ observed: true, effect: "allow" });

    // Duplicate callId is deduplicated
    const dupRes = await adapter.observeToolCall({
      callId: "call-1",
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "read_file",
      input: { Path: "/repo/README.md" },
    });
    expect(dupRes.observed).toBe(false);

    // Simulated forbid (does NOT throw or block)
    const forbidRes = await adapter.observeToolCall({
      callId: "call-2",
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "read_file",
      input: { Path: "/repo/.env" },
    });
    expect(forbidRes).toMatchObject({ observed: true, effect: "forbid" });

    // Simulated ask
    const askRes = await adapter.observeToolCall({
      callId: "call-3",
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "host_exec",
      input: { host: "worker-box", command: "uptime" },
    });
    expect(askRes).toMatchObject({ observed: true, effect: "ask" });

    // Simulated shadow thread_land
    const landRes = await adapter.observeToolCall({
      callId: "call-4",
      ownerId: "main",
      role: "supervisor",
      threadId: "thr_1",
      tool: "thread_land",
      input: { thread_id: "thr_1", verificationStatus: "checks_passed", hasPassingChecks: true },
    });
    expect(landRes).toMatchObject({ observed: true, effect: "shadow", posture: "shadow" });

    // Context telemetry
    const ctx = await adapter.observeContext({
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      wikiPaths: ["/root.md"],
      wikiBytes: 1800,
    });
    expect(ctx).not.toBeNull();
    expect(ctx!.pactBytes).toBe(180);
    expect(ctx!.wikiBytes).toBe(1800);
    expect(ctx!.hit).toBe(true);

    const status1 = await adapter.getStatus();
    expect(status1.available).toBe(true);
    expect(status1.policy?.scopes).toEqual(["global"]);
    expect(status1.policy?.lint.ok).toBe(true);
    expect(status1.receipts.total).toBe(4);
    expect(status1.receipts.allow).toBe(1);
    expect(status1.receipts.forbid).toBe(1);
    expect(status1.receipts.ask).toBe(1);
    expect(status1.receipts.shadow).toBe(1);
    expect(status1.receipts.nagRatePct).toBe(25);
    expect(status1.receipts.recentCaught.length).toBe(3);
    expect(status1.friction.candidates[0]?.ruleId).toBe("ask-ssh");
    expect(status1.context).toEqual({
      threadsObserved: 1,
      hitRatePct: 100,
      avgPactBytes: 180,
      avgWikiBytes: 1800,
      avgByteReductionPct: 90,
    });

    // Policy mtime reload changes policy commit
    const oldCommit = status1.policy?.commit;
    fs.writeFileSync(policyFile, 'scope "global" { autonomy auto }\n', "utf8");
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(policyFile, future, future);

    const status2 = await adapter.getStatus();
    expect(status2.policy?.commit).not.toBe(oldCommit);
    adapter.close();
  });

  it("evaluates read-only Pitchfork MCP tools cleanly as agent.read, agent.list, and docs.read", async () => {
    const dir = makeTempDir("pf-pact-readonly-");
    const policyDir = path.join(dir, "policies");
    const dbPath = path.join(dir, "state", "receipts.db");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const modulePath = writeMockPactModule(dir);

    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath,
      }),
    });

    const readCalls: Array<readonly [string, Record<string, unknown>, string]> = [
      ["thread_read", { thread_id: "thr_1", detail: "summary" }, "agent.read"],
      ["mcp_pitchfork_pitchfork_thread_list", { status: "active" }, "agent.list"],
      ["thread_peers", {}, "agent.list"],
      ["pages_read", { id: "pg_1", path: "plans/roadmap.md" }, "docs.read"],
      ["mcp_pitchfork_pitchfork_pages_list", { folder: "plans" }, "docs.read"],
      ["pages_comments", { page_id: "pg_1" }, "docs.read"],
      ["wiki_read", { path: "/root.md" }, "docs.read"],
      ["wiki_tree", { prefix: "/projects/" }, "docs.read"],
      ["ledger_read", { entry_id: "ent_1" }, "docs.read"],
      ["ledger_search", { query: "pact" }, "docs.read"],
      ["inbox_list", {}, "docs.read"],
      ["topics_list", {}, "docs.read"],
      ["settings_read", { key: "pact.mode" }, "docs.read"],
      ["pact_status", {}, "docs.read"],
    ];

    for (let i = 0; i < readCalls.length; i += 1) {
      const [tool, input] = readCalls[i]!;
      const res = await adapter.observeToolCall({
        callId: `ro-${i}`,
        ownerId: "main",
        role: "supervisor",
        tool,
        input,
      });
      expect(res).toMatchObject({ observed: true, effect: "allow" });
    }

    const status = await adapter.getStatus();
    expect(status.receipts.total).toBe(readCalls.length);
    expect(status.receipts.allow).toBe(readCalls.length);
    expect(status.receipts.ask).toBe(0);
    expect(status.receipts.nagRatePct).toBe(0);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT action_name FROM receipts ORDER BY rowid ASC")
        .all() as Array<{ action_name: string }>;
      expect(rows.map((r) => r.action_name)).toEqual(readCalls.map(([, , action]) => action));
    } finally {
      db.close();
    }

    adapter.close();
  });
});

describe("createPactExtension", () => {
  it("registers pact_status as a lazy MCP tool and non-blocking hooks", async () => {
    expect(CORE_SUPERVISOR_EAGER_MCP_TOOLS).not.toContain("pact_status");
    expect(CORE_WORKER_EAGER_MCP_TOOLS).not.toContain("pact_status");

    const dir = makeTempDir("pf-pact-ext-");
    const policyDir = path.join(dir, "policies");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const modulePath = writeMockPactModule(dir);
    const dbPath = path.join(dir, "state", "receipts.db");

    const tools = new Map<
      string,
      { def: { name: string }; handler: (...a: unknown[]) => unknown }
    >();
    const hooks = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const routes = new Map<string, () => Promise<{ status?: number; body?: unknown }>>();
    const ext = createPactExtension();

    await ext.setup({
      extensionId: ext.id,
      dataDir: dir,
      runtime: {
        wiki: {
          getHeadCommit: () => "head1",
          composeMountedNodes: () => ({ formattedPrompt: "x".repeat(600) }),
        },
        store: {
          ledger: { getThread: () => undefined },
        },
      } as never,
      settings: {
        define: () => undefined,
        get: () => ({}),
        update: () => ({}),
        onChange: () => () => undefined,
        backend: {
          read: () => ({
            pact: { mode: "shadow", engine: "node", configDir: policyDir, dbPath, modulePath },
          }),
        },
      } as never,
      getSocketPath: () => undefined,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
      openSqlite: () => {
        throw new Error("unexpected");
      },
      issueEphemeralToken: () => "tok",
      revokeToken: () => undefined,
      registerTool: (def, handler) => {
        tools.set(def.name, { def, handler: handler as never });
      },
      unregisterTool: (name) => {
        tools.delete(name);
      },
      registerView: () => undefined,
      registerAction: () => undefined,
      registerCommand: () => undefined,
      registerService: () => undefined,
      registerRoute: (route) => {
        routes.set(`${route.method} ${route.path}`, route.handler as never);
      },
      registerProvider: () => undefined,
      registerInboxProvider: () => undefined,
      onHook: (hook, handler) => {
        const list = hooks.get(hook) ?? [];
        list.push(handler as never);
        hooks.set(hook, list);
        return () => undefined;
      },
      recheckHook: () => undefined,
      onEvent: () => () => undefined,
      emitUpdate: () => undefined,
    });

    expect(tools.has("pact_status")).toBe(true);
    expect(routes.has("GET /status")).toBe(true);

    // Invoke hydration.extend and thread.before_land hooks — both must return void/non-blocking.
    const hydrationDecision = hooks.get("hydration.extend")?.[0]?.({
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    });
    expect(hydrationDecision).toBeUndefined();

    const landDecision = hooks.get("thread.before_land")?.[0]?.({
      thread: {
        id: "thr_9",
        parentId: "main",
        cwd: dir,
        wikiPaths: ["/root.md"],
      },
      summary: "done",
      verification: { checks: [{ name: "test", passed: true }] },
      artifacts: [],
    });
    expect(landDecision).toBeUndefined();

    const forkArgs = {
      title: "Fix tests",
      goal: "Update pact test suite.",
      role: "worker",
      prompt: "Update assertions for agent.fork.",
      wiki_paths: ["/root.md"],
    };
    const forkDecision = hooks.get("tool.before_call")?.[0]?.({
      tool: "thread_fork",
      args: forkArgs,
      claims: {
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
        triggerEntryId: "ent_human_1",
      },
    });
    expect(forkDecision).toBeUndefined();
    expect(forkArgs).not.toHaveProperty("trigger_entry_ids");

    const autoForkArgs = {
      title: "Nightly check",
      goal: "Run scheduled hygiene check.",
      role: "worker",
      prompt: "Check repo status.",
      wiki_paths: ["/root.md"],
    };
    const autoForkDecision = hooks.get("tool.before_call")?.[0]?.({
      tool: "thread_fork",
      args: autoForkArgs,
      claims: {
        ownerId: "main",
        role: "supervisor",
        ownedWikiScopes: ["/"],
        automated: true,
      },
    });
    expect(autoForkDecision).toBeUndefined();
    expect(autoForkArgs).not.toHaveProperty("trigger");

    // Give fire-and-forget tasks a moment, then inspect via pact_status tool.
    await new Promise((r) => setTimeout(r, 80));
    const status = (await tools.get("pact_status")!.handler({}, {})) as {
      mode: string;
      available: boolean;
      receipts: {
        total: number;
        shadow: number;
        recentCaught: Array<{ actionName: string; targetSummary: string }>;
      };
      context: { threadsObserved: number; avgWikiBytes: number };
    };
    expect(status.mode).toBe("shadow");
    expect(status.available).toBe(true);
    expect(status.receipts.total).toBe(3);
    expect(status.receipts.shadow).toBe(3);
    expect(status.receipts.recentCaught.some((r) => r.actionName === "agent.fork")).toBe(true);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const forkRows = db
        .prepare("SELECT target_json FROM receipts WHERE action_name = 'agent.fork'")
        .all() as Array<{ target_json: string }>;
      const forkTargets = forkRows.map(
        (row) => JSON.parse(row.target_json) as Record<string, unknown>,
      );
      expect(forkTargets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "worker",
            title: "Fix tests",
            trigger_entry_ids: ["ent_human_1"],
          }),
          expect.objectContaining({
            role: "worker",
            title: "Nightly check",
            trigger: "automation",
          }),
        ]),
      );
    } finally {
      db.close();
    }
    expect(status.context.threadsObserved).toBe(1);
    expect(status.context.avgWikiBytes).toBe(600);
  });
});

function writeMockPactProposalsModule(
  dir: string,
  opts: {
    readonly filename?: string;
    readonly mode: "export" | "throw" | "absent" | "empty_export";
    readonly exported?: readonly Record<string, unknown>[];
    readonly seedReceipts?: readonly Record<string, unknown>[];
  },
): string {
  const modulePath = path.join(dir, opts.filename ?? "mock-pact-proposals.mjs");
  const exportedJson = JSON.stringify(opts.exported ?? []);
  const seedJson = JSON.stringify(opts.seedReceipts ?? []);
  const engineMethod =
    opts.mode === "export"
      ? `async trustProposals() { return ${exportedJson}; }`
      : opts.mode === "empty_export"
        ? `async trustProposals() { return []; }`
        : opts.mode === "throw"
          ? `async trustProposals() { throw new Error("boom in trustProposals"); }`
          : "";
  const code = `
export function parsePolicy(source, sourceFile) {
  const scopes = [];
  const scopeMatch = /scope\\s+"([^"]+)"/.exec(source);
  if (scopeMatch) scopes.push(scopeMatch[1]);
  return { source, sourceFile, scopes };
}

export function compilePolicies(documents) {
  const scopes = new Map();
  for (const doc of documents) {
    for (const s of doc.scopes) scopes.set(s, [doc]);
  }
  return { policyCommit: "commit_unbolt", scopes };
}

export class PolicyStore {
  constructor() {
    this.receipts = ${seedJson};
  }
  listReceipts() {
    return this.receipts;
  }
  close() {}
}

export class PolicyEngine {
  constructor(opts) {
    this.compiled = opts.compiled;
    this.store = opts.store;
  }
  lint() {
    return { ok: true, errors: [], warnings: [] };
  }
  async context() {
    return {
      policyCommit: this.compiled.policyCommit,
      factsStatic: [],
      factsDynamic: [],
      prefsStatic: [],
      prefsDynamic: [],
      contextBytes: 0,
    };
  }
  async evaluate(input) {
    const receipt = {
      receiptId: "rcpt_eval_" + (this.store.receipts.length + 1),
      ts: new Date().toISOString(),
      scope: typeof input.scope === "string" ? input.scope : input.scope.scope,
      actorId: input.actor?.id ?? "thr_1",
      actorTier: "mid",
      actionName: input.action,
      effect: input.action === "ssh.exec" ? "ask" : "allow",
      posture: "enforce",
      target: input.raw ?? input.target ?? {},
      matchedRuleIds: input.action === "ssh.exec" ? ["ask-ssh"] : [],
    };
    this.store.receipts.push(receipt);
    return {
      receiptId: receipt.receiptId,
      effect: receipt.effect,
      allowExecution: true,
      posture: receipt.posture,
      policyCommit: this.compiled.policyCommit,
    };
  }
  async analyzeFriction({ threshold = 3 } = {}) {
    return { threshold, totalAnalyzedRules: 0, flaggedCount: 0, items: [] };
  }
  ${engineMethod}
}
`;
  fs.writeFileSync(modulePath, code, "utf8");
  return modulePath;
}

function makeAskReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    receiptId: `rcpt_${Math.random().toString(36).slice(2, 8)}`,
    ts: "2026-12-29T10:00:00.000Z",
    scope: "repo:sample-app",
    actorId: "thr_1",
    actorTier: "mid",
    actionName: "ssh.exec",
    effect: "ask",
    posture: "enforce",
    target: { host: "worker-box" },
    matchedRuleIds: ["ask-ssh"],
    matchedRules: [
      {
        ruleId: "ask-ssh",
        scope: "repo:sample-app",
        effect: "ask",
        actionPattern: "ssh.exec",
      },
    ],
    humanOutcome: "approved",
    ...overrides,
  };
}

describe("Pact unbolt proposals & Inbox graduation cards", () => {
  it("normalizes duck-typed proposals and filters forbid, require, sticky, and wildcard entries", () => {
    const normalized = normalizePactUnboltProposals([
      {
        scope: "repo:sample-app",
        askRuleId: "ask-ssh",
        action: "ssh.exec",
        actorTier: "mid",
        cleanReps: 5,
      },
      {
        scope: "repo:sample-app",
        askRuleId: "ask-sticky",
        action: "git.push",
        actorTier: "mid",
        cleanReps: 10,
        sticky: true,
      },
      {
        scope: "repo:sample-app",
        askRuleId: "forbid-secrets",
        action: "fs.read",
        actorTier: "frontier",
        cleanReps: 20,
        effect: "forbid",
      },
      {
        scope: "repo:sample-app",
        askRuleId: "require-tests",
        action: "agent.land",
        actorTier: "frontier",
        cleanReps: 20,
        effect: "require",
      },
      {
        scope: "repo:sample-app",
        askRuleId: "ask-wildcard",
        action: "shell.*",
        actorTier: "mid",
        cleanReps: 12,
      },
      {
        scope: "repo:sample-app",
        askRuleId: "ask-too-few",
        action: "http.request",
        actorTier: "mid",
        cleanReps: 2,
      },
    ]);

    expect(normalized).toHaveLength(1);
    expect(normalized[0]).toMatchObject({
      scope: "repo:sample-app",
      askRuleId: "ask-ssh",
      action: "ssh.exec",
      actorTier: "mid",
      cleanReps: 5,
    });
    expect(normalized[0]?.suggestedRule).toContain('allow "relax-ask-ssh" ssh.exec');
    expect(normalized[0]?.suggestedRule).toContain('relaxes "ask-ssh"');
    expect(normalized[0]?.suggestedRule).not.toContain("expires");
    expect(normalized[0]?.summary).toContain("5 clean approvals");
  });

  it("computes safe fallback proposals from receipts, resetting on rejection and ignoring sticky/forbid/require", () => {
    const receipts = [
      // Rejected earlier -> streak resets before 3 approvals
      makeAskReceipt({ ts: "2026-12-29T09:00:00.000Z", humanOutcome: "approved" }),
      makeAskReceipt({ ts: "2026-12-29T09:01:00.000Z", humanOutcome: "rejected" }),
      makeAskReceipt({ ts: "2026-12-29T09:02:00.000Z", humanOutcome: "approved" }),
      // Undecided receipt does not advance or reset streak
      makeAskReceipt({ ts: "2026-12-29T09:03:00.000Z", humanOutcome: undefined }),
      makeAskReceipt({ ts: "2026-12-29T09:04:00.000Z", humanOutcome: "approved" }),
      makeAskReceipt({ ts: "2026-12-29T09:05:00.000Z", humanOutcome: "approved" }),
      // Sticky ask must never be proposed
      makeAskReceipt({
        ts: "2026-12-29T09:06:00.000Z",
        matchedRuleIds: ["ask-sticky"],
        matchedRules: [
          {
            ruleId: "ask-sticky",
            scope: "repo:sample-app",
            effect: "ask",
            actionPattern: "git.push",
            sticky: true,
          },
        ],
      }),
      makeAskReceipt({
        ts: "2026-12-29T09:07:00.000Z",
        matchedRuleIds: ["ask-sticky"],
        matchedRules: [
          {
            ruleId: "ask-sticky",
            scope: "repo:sample-app",
            effect: "ask",
            actionPattern: "git.push",
            sticky: true,
          },
        ],
      }),
      makeAskReceipt({
        ts: "2026-12-29T09:08:00.000Z",
        matchedRuleIds: ["ask-sticky"],
        matchedRules: [
          {
            ruleId: "ask-sticky",
            scope: "repo:sample-app",
            effect: "ask",
            actionPattern: "git.push",
            sticky: true,
          },
        ],
      }),
      // Already relaxed rule must not be re-proposed
      makeAskReceipt({
        ts: "2026-12-29T09:09:00.000Z",
        matchedRuleIds: ["ask-old"],
        matchedRules: [
          { ruleId: "ask-old", scope: "global", effect: "ask", actionPattern: "http.get" },
        ],
      }),
      makeAskReceipt({
        ts: "2026-12-29T09:10:00.000Z",
        matchedRuleIds: ["ask-old"],
        matchedRules: [
          { ruleId: "ask-old", scope: "global", effect: "ask", actionPattern: "http.get" },
        ],
      }),
      makeAskReceipt({
        ts: "2026-12-29T09:11:00.000Z",
        matchedRuleIds: ["ask-old"],
        matchedRules: [
          { ruleId: "ask-old", scope: "global", effect: "ask", actionPattern: "http.get" },
        ],
      }),
      {
        receiptId: "rcpt_relaxed",
        ts: "2026-12-29T09:12:00.000Z",
        scope: "global",
        actorId: "thr_1",
        actorTier: "mid",
        actionName: "http.get",
        effect: "allow",
        posture: "enforce",
        target: {},
        matchedRuleIds: ["relax-ask-old"],
        relaxedAskIds: ["ask-old"],
      },
      // Forbid & require must never be proposed
      makeAskReceipt({
        ts: "2026-12-29T09:13:00.000Z",
        effect: "forbid",
        matchedRuleIds: ["forbid-env"],
        matchedRules: [
          { ruleId: "forbid-env", scope: "global", effect: "forbid", actionPattern: "fs.read" },
        ],
      }),
      makeAskReceipt({
        ts: "2026-12-29T09:14:00.000Z",
        effect: "require_failed",
        matchedRuleIds: ["require-checks"],
        matchedRules: [
          {
            ruleId: "require-checks",
            scope: "global",
            effect: "require",
            actionPattern: "agent.land",
          },
        ],
      }),
    ];

    const proposals = computeUnboltProposalsFromReceipts(
      receipts as unknown as Parameters<typeof computeUnboltProposalsFromReceipts>[0],
      3,
    );
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      scope: "repo:sample-app",
      askRuleId: "ask-ssh",
      action: "ssh.exec",
      actorTier: "mid",
      cleanReps: 3,
      suggestedRule: formatUnboltRelaxRule({
        askRuleId: "ask-ssh",
        action: "ssh.exec",
        actorTier: "mid",
        cleanReps: 3,
        scope: "repo:sample-app",
      }),
    });
  });

  it("surfaces unboltProposals from Pact export, respects authoritative empty [], and fails open to receipt fallback", async () => {
    const dir = makeTempDir("pf-pact-unbolt-");
    const policyDir = path.join(dir, "policies");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const dbPath = path.join(dir, "receipts.db");

    const seedReceipts = [
      makeAskReceipt({ ts: "2026-12-29T09:00:00.000Z" }),
      makeAskReceipt({ ts: "2026-12-29T09:01:00.000Z" }),
      makeAskReceipt({ ts: "2026-12-29T09:02:00.000Z" }),
    ];

    // 1. Pact exports trustProposals directly
    const exportMod = writeMockPactProposalsModule(dir, {
      filename: "mod-export.mjs",
      mode: "export",
      exported: [
        {
          scope: "global",
          askRuleId: "ask-deploy",
          action: "ssh.exec",
          actorTier: "frontier",
          cleanReps: 7,
          suggestedRule: 'allow "relax-ask-deploy" ssh.exec relaxes "ask-deploy"',
          summary: "Ready to graduate ask-deploy after 7 clean reps.",
        },
        {
          scope: "global",
          askRuleId: "ask-sticky",
          action: "git.push",
          actorTier: "frontier",
          cleanReps: 9,
          sticky: true,
        },
      ],
      seedReceipts,
    });
    const exportAdapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath: exportMod,
      }),
    });
    const exportStatus = await exportAdapter.getStatus();
    expect(exportStatus.unboltProposals).toEqual([
      {
        scope: "global",
        askRuleId: "ask-deploy",
        action: "ssh.exec",
        actorTier: "frontier",
        cleanReps: 7,
        suggestedRule: 'allow "relax-ask-deploy" ssh.exec relaxes "ask-deploy"',
        summary: "Ready to graduate ask-deploy after 7 clean reps.",
      },
    ]);
    exportAdapter.close();

    // 2. Authoritative empty [] from Pact is respected (not overridden by receipt fallback)
    const emptyMod = writeMockPactProposalsModule(dir, {
      filename: "mod-empty.mjs",
      mode: "empty_export",
      seedReceipts,
    });
    const emptyAdapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath: emptyMod,
      }),
    });
    const emptyStatus = await emptyAdapter.getStatus();
    expect(emptyStatus.unboltProposals).toEqual([]);
    emptyAdapter.close();

    // 3. Older Pact build without trustProposals export falls back to receipts
    const absentMod = writeMockPactProposalsModule(dir, {
      filename: "mod-absent.mjs",
      mode: "absent",
      seedReceipts,
    });
    const absentAdapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath: absentMod,
      }),
    });
    const absentStatus = await absentAdapter.getStatus();
    expect(absentStatus.unboltProposals).toHaveLength(1);
    expect(absentStatus.unboltProposals[0]?.askRuleId).toBe("ask-ssh");
    absentAdapter.close();

    // 4. Throwing trustProposals fails open and falls back to receipts
    const warnings: string[] = [];
    const throwMod = writeMockPactProposalsModule(dir, {
      filename: "mod-throw.mjs",
      mode: "throw",
      seedReceipts,
    });
    const throwAdapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath: throwMod,
      }),
      warn: (msg) => warnings.push(msg),
    });
    const throwStatus = await throwAdapter.getStatus();
    expect(throwStatus.available).toBe(true);
    expect(throwStatus.unboltProposals).toHaveLength(1);
    expect(throwStatus.unboltProposals[0]?.askRuleId).toBe("ask-ssh");
    expect(warnings.some((w) => w.includes("boom in trustProposals"))).toBe(true);
    throwAdapter.close();
  });

  it("enqueues deduplicated Unbolt Graduation Inbox cards and respects mode=off and dismissal", async () => {
    const dir = makeTempDir("pf-pact-inbox-");
    const policyDir = path.join(dir, "policies");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const dbPath = path.join(dir, "receipts.db");

    const enqueued: Array<NewInboxItem & { status: string }> = [];
    let notifyCount = 0;
    const inboxBridge = {
      findExisting(sourceKind: string, sourceId: string) {
        const matches = enqueued.filter(
          (item) => item.sourceKind === sourceKind && item.sourceId === sourceId,
        );
        if (matches.length === 0) return undefined;
        return matches.find((m) => m.status === "queued") ?? matches[matches.length - 1];
      },
      enqueue(item: NewInboxItem) {
        enqueued.push({ ...item, status: "queued" });
      },
      onChanged() {
        notifyCount += 1;
      },
    };

    let currentCleanReps = 4;
    const modPath = writeMockPactProposalsModule(dir, {
      filename: "mod-inbox.mjs",
      mode: "absent",
      seedReceipts: Array.from({ length: currentCleanReps }, (_, i) =>
        makeAskReceipt({ ts: `2026-12-29T09:0${i}:00.000Z` }),
      ),
    });

    // Mode=off never enqueues
    const offAdapter = new PactShadowAdapter({
      getSettings: () => ({ mode: "off", configDir: policyDir, dbPath, modulePath: modPath }),
      inboxBridge,
    });
    expect(await offAdapter.syncUnboltInboxProposals()).toEqual({ checked: 0, enqueued: 0 });
    expect(enqueued).toHaveLength(0);
    offAdapter.close();

    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath: modPath,
      }),
      inboxBridge,
    });

    // First sync enqueues once
    expect(await adapter.syncUnboltInboxProposals()).toEqual({ checked: 1, enqueued: 1 });
    expect(enqueued).toHaveLength(1);
    expect(notifyCount).toBe(1);
    expect(enqueued[0]?.sourceKind).toBe("supervisor");
    expect(enqueued[0]?.priority).toBe(30);
    expect(enqueued[0]?.title).toBe("Unbolt Graduation: ask-ssh");
    expect(enqueued[0]?.body).toContain('allow "relax-ask-ssh" ssh.exec');
    expect(enqueued[0]?.body).toContain('relaxes "ask-ssh"');

    // Second sync while active is deduplicated
    expect(await adapter.syncUnboltInboxProposals()).toEqual({ checked: 1, enqueued: 0 });
    expect(enqueued).toHaveLength(1);

    // Dismissing at the same streak does not spam immediately
    enqueued[0]!.status = "dismissed";
    expect(await adapter.syncUnboltInboxProposals()).toEqual({ checked: 1, enqueued: 0 });
    expect(enqueued).toHaveLength(1);
    adapter.close();

    // After UNBOLT_REPROPOSE_DELTA more clean reps, re-offers once with a fresh sourceVersion
    currentCleanReps = 4 + UNBOLT_REPROPOSE_DELTA;
    const modLater = writeMockPactProposalsModule(dir, {
      filename: "mod-inbox-later.mjs",
      mode: "absent",
      seedReceipts: Array.from({ length: currentCleanReps }, (_, i) =>
        makeAskReceipt({ ts: `2026-12-29T10:${String(i).padStart(2, "0")}:00.000Z` }),
      ),
    });
    const laterAdapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "node",
        configDir: policyDir,
        dbPath,
        modulePath: modLater,
      }),
      inboxBridge,
    });
    expect(await laterAdapter.syncUnboltInboxProposals()).toEqual({ checked: 1, enqueued: 1 });
    expect(enqueued).toHaveLength(2);
    expect(enqueued[1]?.sourceVersion).toBe(`reps:${currentCleanReps}`);
    // Calling again while the new card is queued is deduplicated again
    expect(await laterAdapter.syncUnboltInboxProposals()).toEqual({ checked: 1, enqueued: 0 });
    expect(enqueued).toHaveLength(2);
    laterAdapter.close();
  });

  it("forwards real tree-SHA check and reviewer attestations on agent.land from state dir", async () => {
    const dir = makeTempDir("pitchfork-pact-attest-");
    const policyDir = path.join(dir, "config");
    const stateDir = path.join(dir, "state");
    const bloodStoreDir = path.join(stateDir, "blood-store");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(bloodStoreDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), "scope global {}\n", "utf8");
    const dbPath = path.join(stateDir, "receipts.db");
    const baseTree = "a".repeat(40);
    const candidateTree = "b".repeat(40);
    const staleTree = "c".repeat(40);

    // Seed a decoy evidence.json in configDir that must NEVER be read by the adapter.
    fs.writeFileSync(
      path.join(policyDir, "evidence.json"),
      JSON.stringify([
        { kind: "check", name: "config-decoy", candidateTree, passed: true },
        { kind: "review", base_tree_sha: baseTree, tree_sha: candidateTree, passed: true },
      ]),
      "utf8",
    );
    const emptyStateDir = path.join(dir, "empty-state");
    fs.mkdirSync(emptyStateDir, { recursive: true });
    expect(readEvidenceChecksForTree(emptyStateDir, candidateTree)).toEqual({
      checks: {},
      reviewerPassed: false,
      reviewerFailed: false,
    });

    // Seed Blood Pact evidence.json under <stateDir>/blood-store/evidence.json
    // and Node Pact evidence.json under <stateDir>/evidence.json.
    fs.writeFileSync(
      path.join(bloodStoreDir, "evidence.json"),
      JSON.stringify([
        { kind: "check", name: "typecheck", candidateTree, passed: true },
        { kind: "check", name: "tests", treeSha: candidateTree, passed: false },
      ]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(stateDir, "evidence.json"),
      JSON.stringify([
        { kind: "check", name: "tests", treeSha: candidateTree, passed: true },
        { kind: "check", name: "repo-check", treeSha: staleTree, passed: true },
        { kind: "review", base_tree_sha: baseTree, tree_sha: candidateTree, passed: true },
      ]),
      "utf8",
    );

    const read = readEvidenceChecksForTree(stateDir, candidateTree);
    expect(read).toEqual({
      // Passing duplicate must never overwrite failure; stale tree and configDir decoy must be excluded.
      checks: { typecheck: true, tests: false },
      reviewerPassed: true,
      reviewerFailed: false,
    });

    // Verify malformed blood-store/evidence.json warns and still falls through to <stateDir>/evidence.json.
    const badStateDir = path.join(dir, "bad-state");
    fs.mkdirSync(path.join(badStateDir, "blood-store"), { recursive: true });
    fs.writeFileSync(path.join(badStateDir, "blood-store", "evidence.json"), "{not json", "utf8");
    fs.writeFileSync(
      path.join(badStateDir, "evidence.json"),
      JSON.stringify([{ kind: "check", name: "lint", candidateTree, passed: true }]),
      "utf8",
    );
    const warnings: string[] = [];
    expect(readEvidenceChecksForTree(badStateDir, candidateTree, (m) => warnings.push(m))).toEqual({
      checks: { lint: true },
      reviewerPassed: false,
      reviewerFailed: false,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(path.join(badStateDir, "blood-store", "evidence.json"));

    // Capture opts passed into engine.evaluate().
    const evalCalls: Array<{ input: unknown; opts: unknown }> = [];
    const mockMod = path.join(dir, "mock-pact-attest.mjs");
    fs.writeFileSync(
      mockMod,
      [
        "export const evalCalls = [];",
        "export function parsePolicy(src, file) { return { src, file }; }",
        "export function compilePolicies() { return { policyCommit: 'abc', scopes: new Map([['global', []]]) }; }",
        "export class PolicyStore { close() {} listReceipts() { return []; } }",
        "export class PolicyEngine {",
        "  constructor({ compiled }) { this.compiled = compiled; }",
        "  lint() { return { ok: true, errors: [], warnings: [] }; }",
        "  async context() { return { policyCommit: 'abc', factsStatic: [], factsDynamic: [], prefsStatic: [], prefsDynamic: [], contextBytes: 0 }; }",
        "  async evaluate(input, opts) {",
        "    globalThis.__pactEvalCalls?.push({ input, opts });",
        "    return { receiptId: 'r_1', effect: 'allow', allowExecution: true, posture: 'shadow', policyCommit: 'abc' };",
        "  }",
        "  async analyzeFriction() { return { threshold: 3, totalAnalyzedRules: 0, flaggedCount: 0, items: [] }; }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const globalRef = globalThis as { __pactEvalCalls?: Array<{ input: unknown; opts: unknown }> };
    globalRef.__pactEvalCalls = evalCalls;
    const prevStateEnv = process.env["PACT_STATE_DIR"];
    try {
      // Configured stateDir hydrates evidence.json without reading configDir/evidence.json.
      const adapter = new PactShadowAdapter({
        getSettings: () => ({
          mode: "shadow",
          engine: "node",
          configDir: policyDir,
          dbPath,
          stateDir,
          modulePath: mockMod,
        }),
      });
      await adapter.observeToolCall({
        ownerId: "main",
        role: "supervisor",
        threadId: "thr_land_1",
        tool: "thread_land",
        input: { threadId: "thr_land_1", hasPassingChecks: true },
        baseTree,
        candidateTree,
        attestations: {
          checks: { tests: true, "repo-check": true },
          reviewer_passed: false,
          baseTree,
          candidateTree,
        },
        surface: "review",
      });
      adapter.close();

      // PACT_STATE_DIR env var is honored when stateDir is unset.
      process.env["PACT_STATE_DIR"] = stateDir;
      const envAdapter = new PactShadowAdapter({
        getSettings: () => ({
          mode: "shadow",
          engine: "node",
          configDir: policyDir,
          dbPath,
          modulePath: mockMod,
        }),
      });
      await envAdapter.observeToolCall({
        ownerId: "main",
        role: "supervisor",
        threadId: "thr_land_2",
        tool: "thread_land",
        input: { threadId: "thr_land_2", hasPassingChecks: true },
        baseTree,
        candidateTree,
        surface: "review",
      });
      envAdapter.close();
      // Even when stateDir is empty, configDir/evidence.json must NEVER be read.
      const emptyAdapter = new PactShadowAdapter({
        getSettings: () => ({
          mode: "shadow",
          engine: "node",
          configDir: policyDir,
          dbPath,
          stateDir: emptyStateDir,
          modulePath: mockMod,
        }),
      });
      await emptyAdapter.observeToolCall({
        ownerId: "main",
        role: "supervisor",
        threadId: "thr_land_3",
        tool: "thread_land",
        input: { threadId: "thr_land_3" },
        baseTree,
        candidateTree,
        surface: "review",
      });
      emptyAdapter.close();
    } finally {
      delete globalRef.__pactEvalCalls;
      if (prevStateEnv === undefined) delete process.env["PACT_STATE_DIR"];
      else process.env["PACT_STATE_DIR"] = prevStateEnv;
    }

    expect(evalCalls).toHaveLength(3);
    expect(evalCalls[0]?.opts).toMatchObject({
      attestations: {
        checks: {
          tests: false, // failure from blood-store/evidence.json wins over optimistic caller claim
          "repo-check": true,
          typecheck: true,
        },
        checks_passed: false,
        reviewer_passed: true,
        base_tree: baseTree,
        candidate_tree: candidateTree,
      },
      facts: {
        checksPassed: false,
        reviewerPassed: true,
        baseTree,
        candidateTree,
      },
    });
    expect(evalCalls[1]?.opts).toMatchObject({
      attestations: {
        checks: {
          tests: false,
          typecheck: true,
        },
        checks_passed: false,
        reviewer_passed: true,
        base_tree: baseTree,
        candidate_tree: candidateTree,
      },
      facts: {
        checksPassed: false,
        reviewerPassed: true,
        baseTree,
        candidateTree,
      },
    });
    expect(evalCalls[2]?.opts).toMatchObject({
      attestations: {
        checks: {},
        checks_passed: false,
        reviewer_passed: false,
        base_tree: baseTree,
        candidate_tree: candidateTree,
      },
      facts: {
        checksPassed: false,
        reviewerPassed: false,
        baseTree,
        candidateTree,
      },
    });
    // Decoy from configDir must never appear in hydrated attestations.
    for (const call of evalCalls) {
      expect(
        ((call.opts as { attestations?: { checks?: Record<string, boolean> } })?.attestations
          ?.checks ?? {})["config-decoy"],
      ).toBeUndefined();
    }
  });
});

function writeMockBloodPactBinary(dir: string): {
  readonly binPath: string;
  readonly logPath: string;
} {
  const binPath = path.join(dir, "mock-blood-pact");
  const logPath = path.join(dir, "blood-pact-calls.jsonl");
  const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const cmd = args[0] ?? "";
const logPath = ${JSON.stringify(logPath)};
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n", "utf8");

function getFlag(name) {
  const idx = args.indexOf("--" + name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

if (cmd === "eval") {
  const action = getFlag("action") ?? "";
  const raw = JSON.parse(getFlag("raw") ?? "{}");
  const filesDir = getFlag("files") ?? "";
  const policyText = filesDir && fs.existsSync(path.join(filesDir, "global.policy"))
    ? fs.readFileSync(path.join(filesDir, "global.policy"), "utf8")
    : "";
  const commit = policyText.includes("commit-v2") ? "bloodv2" : "bloodv1";
  const tier = getFlag("tier") ?? "unknown";
  if (action === "fs.read" && String(raw.path ?? "").endsWith(".env")) {
    console.log(JSON.stringify({
      policyCommit: commit,
      effect: "forbid",
      allowExecution: false,
      leaseEligible: false,
      leaseReserved: false,
      posture: "enforce",
      effectiveStage: "prod",
      effectiveTier: tier,
      segmentCount: 1,
      notify: false,
      matchedRules: [{
        ruleId: "global:rule:1",
        scope: "global",
        effect: "forbid",
        actionPattern: "fs.read",
        because: "Do not read secrets.",
      }],
      relaxedAskIds: [],
      missingRequirements: [],
      trials: [],
    }));
    process.exit(2);
  }
  if (action === "ssh.exec") {
    console.log(JSON.stringify({
      policyCommit: commit,
      effect: "ask",
      allowExecution: false,
      leaseEligible: true,
      leaseReserved: false,
      posture: "ask",
      effectiveStage: "prod",
      effectiveTier: tier,
      segmentCount: 1,
      notify: false,
      matchedRules: [{
        ruleId: "ask-ssh",
        scope: "global",
        effect: "ask",
        actionPattern: "ssh.exec",
        because: "Confirm remote exec.",
      }],
      relaxedAskIds: [],
      missingRequirements: [],
      trials: [],
    }));
    process.exit(2);
  }
  if (action === "agent.land") {
    console.log(JSON.stringify({
      policyCommit: commit,
      effect: "require_failed",
      allowExecution: false,
      leaseEligible: false,
      leaseReserved: false,
      posture: "enforce",
      effectiveStage: "prod",
      effectiveTier: tier,
      segmentCount: 1,
      notify: false,
      matchedRules: [{
        ruleId: "require-checks",
        scope: "global",
        effect: "require",
        actionPattern: "agent.land",
        because: "Require passing checks before landing.",
      }],
      relaxedAskIds: [],
      missingRequirements: ["check:tests", "reviewer"],
      trials: [],
    }));
    process.exit(2);
  }
  if (action === "docs.edit") {
    console.log(JSON.stringify({
      policyCommit: commit,
      effect: "allow",
      allowExecution: true,
      leaseEligible: false,
      leaseReserved: false,
      posture: "logged",
      effectiveStage: "prod",
      effectiveTier: tier,
      segmentCount: 1,
      notify: true,
      notifyReason: "Mention page edits briefly in chat.",
      notifyRuleId: "notify-docs-edit",
      matchedRules: [{
        ruleId: "notify-docs-edit",
        scope: "global",
        effect: "allow",
        actionPattern: "docs.edit",
        because: "Allow with chat mention.",
      }],
      relaxedAskIds: [],
      missingRequirements: [],
      trials: [],
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    policyCommit: commit,
    effect: "allow",
    allowExecution: true,
    leaseEligible: false,
    leaseReserved: false,
    posture: "logged",
    effectiveStage: "prod",
    effectiveTier: tier,
    segmentCount: 1,
    notify: false,
    matchedRules: [{
      ruleId: "global:allow:read",
      scope: "global",
      effect: "allow",
      actionPattern: action,
      because: "Safe read.",
    }],
    relaxedAskIds: [],
    missingRequirements: [],
    trials: [],
  }));
  process.exit(0);
}

if (cmd === "context") {
  console.log(JSON.stringify({
    policyCommit: "bloodv1",
    effectiveAutonomy: "check-in",
    factBytes: 40,
    prefBytes: 120,
    contextBytes: 160,
    omittedAtoms: 0,
    facts: { mode: "simple-english" },
    prefs: { style: "concise" },
  }));
  process.exit(0);
}

if (cmd === "check") {
  const dirArg = args[1] ?? "";
  const policyText = dirArg && fs.existsSync(path.join(dirArg, "global.policy"))
    ? fs.readFileSync(path.join(dirArg, "global.policy"), "utf8")
    : "";
  const commit = policyText.includes("commit-v2") ? "bloodv2" : "bloodv1";
  console.log("Checked 1 file(s), 1 scope(s), commit " + commit);
  console.log("OK (0 warning(s))");
  process.exit(0);
}

if (cmd === "trust" && args.includes("--proposals")) {
  const stateDir = getFlag("state-dir") ?? "";
  const receiptsPath = path.join(stateDir, "receipts.json");
  const receipts = fs.existsSync(receiptsPath)
    ? JSON.parse(fs.readFileSync(receiptsPath, "utf8"))
    : [];
  const threshold = Number(getFlag("min-reps") ?? "5");
  const sshCount = receipts.filter((r) => r.actionName === "ssh.exec").length;
  const proposals = sshCount >= threshold
    ? [{
        scope: "global",
        askRuleId: "ask-ssh",
        actionPattern: "ssh.exec",
        actorTier: "mid",
        approvals: sshCount,
        rejections: 0,
        undos: 0,
        eligible: true,
        proposalSnippet: 'allow "relax-ask-ssh" ssh.exec\\n  relaxes "ask-ssh"\\n  because "Repeated approvals"',
      }]
    : [];
  console.log(JSON.stringify({
    threshold,
    totalReceipts: receipts.length,
    buckets: [],
    proposals,
    staleDays: 30,
    staleGrants: [],
    unguardedAllows: [],
  }));
  process.exit(0);
}

if (cmd === "trust" && args.includes("--board")) {
  const stateDir = getFlag("state-dir") ?? "";
  const receiptsPath = path.join(stateDir, "receipts.json");
  const receipts = fs.existsSync(receiptsPath)
    ? JSON.parse(fs.readFileSync(receiptsPath, "utf8"))
    : [];
  const item = {
    scope: "global",
    rung: "guided",
    label: "Guided",
    reason: "active ask gates with pending reps",
    receiptCount: receipts.length,
    cleanApprovals: 0,
    pendingAskReps: receipts.filter((r) => r.effect === "ask").length,
  };
  console.log(JSON.stringify({
    totalScopes: 1,
    rungs: { floorOnly: [], guided: [item], delegatedWithProof: [], owned: [] },
    scopes: [item],
  }));
  process.exit(0);
}

console.error("unknown mock command: " + cmd);
process.exit(1);
`;
  fs.writeFileSync(binPath, script, { encoding: "utf8", mode: 0o755 });
  return { binPath, logPath };
}

describe("blood-pact native binary backend", () => {
  it("normalizes blood-pact trust proposal fields (approvals, proposalSnippet, eligible)", () => {
    const normalized = normalizePactUnboltProposals(
      [
        {
          scope: "global",
          askRuleId: "ask-ssh",
          actionPattern: "ssh.exec",
          actorTier: "mid",
          approvals: 6,
          eligible: true,
          proposalSnippet: 'allow "relax-ask-ssh" ssh.exec relaxes "ask-ssh"',
        },
        {
          scope: "global",
          askRuleId: "ask-ineligible",
          actionPattern: "git.push",
          actorTier: "mid",
          approvals: 10,
          eligible: false,
        },
      ],
      3,
    );
    expect(normalized).toHaveLength(1);
    expect(normalized[0]).toMatchObject({
      scope: "global",
      askRuleId: "ask-ssh",
      action: "ssh.exec",
      actorTier: "mid",
      cleanReps: 6,
      suggestedRule: 'allow "relax-ask-ssh" ssh.exec relaxes "ask-ssh"',
    });
  });

  it("evaluates actions, records receipts.json, hydrates agent.land evidence, handles notify, and syncs unbolt Inbox cards", async () => {
    const dir = makeTempDir("pf-blood-pact-");
    const policyDir = path.join(dir, "policies");
    const stateDir = path.join(dir, "state");
    const bloodStoreDir = path.join(stateDir, "blood-store");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(bloodStoreDir, { recursive: true });
    const policyFile = path.join(policyDir, "global.policy");
    fs.writeFileSync(policyFile, 'scope "global" { autonomy check-in }\n', "utf8");
    const dbPath = path.join(stateDir, "receipts.db");
    const { binPath, logPath } = writeMockBloodPactBinary(dir);
    const nodeMod = writeMockPactModule(dir);

    const candidateTree = "b".repeat(40);
    const baseTree = "a".repeat(40);
    fs.writeFileSync(
      path.join(bloodStoreDir, "evidence.json"),
      JSON.stringify([
        { kind: "check", name: "tests", candidateTree, passed: true },
        { kind: "review", candidateTree, passed: false },
      ]),
      "utf8",
    );

    const enqueued: NewInboxItem[] = [];
    const inboxBridge = {
      findExisting(sourceKind: string, sourceId: string) {
        return enqueued.find((i) => i.sourceKind === sourceKind && i.sourceId === sourceId);
      },
      enqueue(item: NewInboxItem) {
        enqueued.push(item);
      },
    };

    // engine: "auto" prefers blood-pact even when modulePath is also configured!
    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "auto",
        binaryPath: binPath,
        configDir: policyDir,
        dbPath,
        stateDir,
        modulePath: nodeMod,
      }),
      inboxBridge,
      unboltThreshold: 2,
      unboltCheckIntervalMs: 60_000,
    });

    const allowRes = await adapter.observeToolCall({
      callId: "bp-1",
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "read_file",
      input: { Path: "/repo/README.md" },
      extraFacts: { actorTier: "mid" },
    });
    expect(allowRes).toMatchObject({ observed: true, effect: "allow", posture: "logged" });

    const forbidRes = await adapter.observeToolCall({
      callId: "bp-2",
      ownerId: "thr_1",
      role: "worker",
      threadId: "thr_1",
      tool: "read_file",
      input: { Path: "/repo/.env" },
    });
    expect(forbidRes).toMatchObject({ observed: true, effect: "forbid", posture: "enforce" });

    const notifyRes = await adapter.observeToolCall({
      callId: "bp-3",
      ownerId: "main",
      role: "supervisor",
      tool: "pages_edit",
      input: { id: "pg_1", title: "Plan" },
    });
    expect(notifyRes).toMatchObject({
      observed: true,
      effect: "allow",
      notify: true,
      notifyReason: "Mention page edits briefly in chat.",
    });

    const landRes = await adapter.observeToolCall({
      callId: "bp-4",
      ownerId: "main",
      role: "supervisor",
      threadId: "thr_land",
      tool: "thread_land",
      input: { thread_id: "thr_land" },
      baseTree,
      candidateTree,
      cwd: dir,
      surface: "review",
    });
    expect(landRes).toMatchObject({
      observed: true,
      effect: "require_failed",
      missingRequirements: ["check:tests", "reviewer"],
    });

    // Two ask calls reach unboltThreshold: 2
    await adapter.observeToolCall({
      callId: "bp-5",
      ownerId: "thr_1",
      role: "worker",
      tool: "host_exec",
      input: { host: "box-1", command: "uptime" },
    });
    await adapter.observeToolCall({
      callId: "bp-6",
      ownerId: "thr_1",
      role: "worker",
      tool: "host_exec",
      input: { host: "box-1", command: "df -h" },
    });
    await adapter.flush();
    expect(await adapter.syncUnboltInboxProposals()).toEqual({ checked: 1, enqueued: 1 });

    const ctx = await adapter.observeContext({
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
      wikiBytes: 1600,
    });
    expect(ctx).toMatchObject({ pactBytes: 160, wikiBytes: 1600, hit: true });

    const status = await adapter.getStatus();
    expect(status.available).toBe(true);
    expect(status.engine).toBe("blood-pact");
    expect(status.binaryPath).toBe(binPath);
    expect(status.policy?.commit).toBe("bloodv1");
    expect(status.policy?.lint.ok).toBe(true);
    expect(status.receipts.total).toBe(6);
    expect(status.receipts.allow).toBe(2);
    expect(status.receipts.forbid).toBe(2); // forbid + require_failed
    expect(status.receipts.ask).toBe(2);
    expect(status.notify).toEqual({
      count: 1,
      lastReason: "Mention page edits briefly in chat.",
    });
    expect(status.receipts.recentCaught.some((r) => r.notify && r.notifyReason)).toBe(true);
    expect(status.unboltProposals).toHaveLength(1);
    expect(status.unboltProposals[0]).toMatchObject({
      scope: "global",
      askRuleId: "ask-ssh",
      action: "ssh.exec",
      actorTier: "mid",
      cleanReps: 2,
    });
    expect(status.trustBoard?.counts.guided).toBe(1);
    expect(status.context).toEqual({
      threadsObserved: 1,
      hitRatePct: 100,
      avgPactBytes: 160,
      avgWikiBytes: 1600,
      avgByteReductionPct: 90,
    });

    // Verify Inbox graduation card synced via blood-pact trust --proposals --json
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.title).toBe("Unbolt Graduation: ask-ssh");
    expect(enqueued[0]?.body).toContain('relaxes "ask-ssh"');

    // Verify exact argv sent to blood-pact (zero --state-dir on eval, --facts carries hydrated evidence)
    const calls = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const readEval = calls.find((c) => c[0] === "eval" && c.includes("fs.read"));
    expect(readEval).toBeDefined();
    expect(readEval).not.toContain("--state-dir");
    expect(readEval).toContain("--tier");
    expect(readEval?.[readEval.indexOf("--tier") + 1]).toBe("mid");

    const landEval = calls.find((c) => c[0] === "eval" && c.includes("agent.land"));
    expect(landEval).toBeDefined();
    const factsIdx = landEval!.indexOf("--facts");
    expect(factsIdx).toBeGreaterThan(-1);
    const landFacts = JSON.parse(landEval![factsIdx + 1]!) as Record<string, unknown>;
    expect(landFacts).toMatchObject({
      checksPassed: true,
      reviewerPassed: false,
      baseTree,
      candidateTree,
    });

    const trustPropCall = calls.find((c) => c[0] === "trust" && c.includes("--proposals"));
    expect(trustPropCall).toContain("--config-dir");
    expect(trustPropCall).toContain("--state-dir");
    expect(trustPropCall?.[trustPropCall!.indexOf("--state-dir") + 1]).toBe(bloodStoreDir);

    // Policy mtime change invalidates cached check commit
    fs.writeFileSync(policyFile, 'scope "global" { autonomy auto } // commit-v2\n', "utf8");
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(policyFile, future, future);
    const status2 = await adapter.getStatus();
    expect(status2.policy?.commit).toBe("bloodv2");

    // Receipts were persisted as valid Blood Pact JSON array with no leftover lockfile
    expect(fs.existsSync(path.join(bloodStoreDir, "store.lock"))).toBe(false);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(bloodStoreDir, "receipts.json"), "utf8"),
    ) as Array<Record<string, unknown>>;
    expect(persisted).toHaveLength(6);
    expect(persisted.some((r) => r["notify"] === true && r["notifyReason"])).toBe(true);
    adapter.close();
  });

  it("fails open when engine=blood-pact and binary is missing, even if modulePath exists", async () => {
    const dir = makeTempDir("pf-blood-missing-");
    const policyDir = path.join(dir, "policies");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const nodeMod = writeMockPactModule(dir);
    const warnings: string[] = [];
    const prevPath = process.env["PATH"];
    const prevBin = process.env["PACT_BIN"];
    const prevHome = process.env["HOME"];
    process.env["PATH"] = "";
    delete process.env["PACT_BIN"];
    process.env["HOME"] = dir;
    try {
      const adapter = new PactShadowAdapter({
        getSettings: () => ({
          mode: "shadow",
          engine: "blood-pact",
          binaryPath: path.join(dir, "no-such-blood-pact"),
          configDir: policyDir,
          dbPath: path.join(dir, "receipts.db"),
          modulePath: nodeMod,
        }),
        warn: (msg) => warnings.push(msg),
      });
      const res = await adapter.observeToolCall({
        ownerId: "main",
        role: "supervisor",
        tool: "read_file",
        input: { Path: "/tmp/a.txt" },
      });
      expect(res.observed).toBe(false);
      const status = await adapter.getStatus();
      expect(status.available).toBe(false);
      expect(status.engine).toBe("blood-pact");
      expect(status.error).toContain("blood-pact binary not found");
      expect(warnings).toHaveLength(1);
      adapter.close();
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevBin === undefined) delete process.env["PACT_BIN"];
      else process.env["PACT_BIN"] = prevBin;
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
    }
  });

  it("falls back cleanly from auto to Node modulePath when blood-pact is not installed", async () => {
    const dir = makeTempDir("pf-blood-fallback-");
    const policyDir = path.join(dir, "policies");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.writeFileSync(path.join(policyDir, "global.policy"), 'scope "global" {}\n', "utf8");
    const nodeMod = writeMockPactModule(dir);
    const prevPath = process.env["PATH"];
    const prevBin = process.env["PACT_BIN"];
    const prevHome = process.env["HOME"];
    process.env["PATH"] = "";
    delete process.env["PACT_BIN"];
    process.env["HOME"] = dir;
    try {
      const adapter = new PactShadowAdapter({
        getSettings: () => ({
          mode: "shadow",
          engine: "auto",
          configDir: policyDir,
          dbPath: path.join(dir, "receipts.db"),
          modulePath: nodeMod,
        }),
      });
      const res = await adapter.observeToolCall({
        ownerId: "thr_1",
        role: "worker",
        tool: "read_file",
        input: { Path: "/repo/README.md" },
      });
      expect(res).toMatchObject({ observed: true, effect: "allow" });
      const status = await adapter.getStatus();
      expect(status.available).toBe(true);
      expect(status.engine).toBe("node");
      expect(status.modulePath).toBe(nodeMod);
      adapter.close();
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevBin === undefined) delete process.env["PACT_BIN"];
      else process.env["PACT_BIN"] = prevBin;
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
    }
  });

  const liveBloodBin = findBloodPactBinary();
  it.skipIf(!liveBloodBin)("runs end-to-end against real blood-pact binary", async () => {
    const dir = makeTempDir("pf-blood-live-");
    const policyDir = path.join(dir, "policies");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(policyDir, "global.policy"),
      [
        'scope "global" {',
        "  autonomy check-in",
        '    from "test:fixture"',
        '  fact mode = "simple-english"',
        '    from "test:fixture"',
        '  pref style = "concise"',
        '    from "test:fixture"',
        '  forbid fs.read when target.realpath matches "*/.env" because "No secrets." from "test:fixture"',
        '  allow fs.read because "Safe read." from "test:fixture"',
        '  allow docs.edit notify because "Mention doc edits in chat." from "test:fixture"',
        '  ask ssh.exec because "Confirm remote exec." from "test:fixture"',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const adapter = new PactShadowAdapter({
      getSettings: () => ({
        mode: "shadow",
        engine: "blood-pact",
        binaryPath: liveBloodBin!,
        configDir: policyDir,
        dbPath: path.join(stateDir, "receipts.db"),
        stateDir,
      }),
    });

    const allowRes = await adapter.observeToolCall({
      callId: "live-1",
      ownerId: "thr_1",
      role: "worker",
      tool: "read_file",
      input: { Path: path.join(dir, "README.md") },
    });
    expect(allowRes).toMatchObject({ observed: true, effect: "allow" });

    const forbidRes = await adapter.observeToolCall({
      callId: "live-2",
      ownerId: "thr_1",
      role: "worker",
      tool: "read_file",
      input: { Path: path.join(dir, ".env") },
    });
    expect(forbidRes).toMatchObject({ observed: true, effect: "forbid" });

    const notifyRes = await adapter.observeToolCall({
      callId: "live-3",
      ownerId: "main",
      role: "supervisor",
      tool: "pages_edit",
      input: { id: "pg_1", title: "Notes" },
    });
    expect(notifyRes).toMatchObject({
      observed: true,
      effect: "allow",
      notify: true,
      notifyReason: "Mention doc edits in chat.",
    });

    const askRes = await adapter.observeToolCall({
      callId: "live-4",
      ownerId: "thr_1",
      role: "worker",
      tool: "host_exec",
      input: { host: "box-1", command: "uptime" },
    });
    expect(askRes).toMatchObject({ observed: true, effect: "ask" });

    const ctx = await adapter.observeContext({
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
      wikiBytes: 1200,
    });
    expect(ctx).not.toBeNull();
    expect(ctx!.hit).toBe(true);
    expect(ctx!.pactBytes).toBeGreaterThan(0);

    const status = await adapter.getStatus();
    expect(status.available).toBe(true);
    expect(status.engine).toBe("blood-pact");
    expect(status.binaryPath).toBe(liveBloodBin);
    expect(status.policy?.lint.ok).toBe(true);
    expect(status.receipts.total).toBe(4);
    expect(status.receipts.allow).toBe(2);
    expect(status.receipts.forbid).toBe(1);
    expect(status.receipts.ask).toBe(1);
    expect(status.notify).toEqual({
      count: 1,
      lastReason: "Mention doc edits in chat.",
    });
    expect(status.trustBoard?.totalScopes).toBe(1);
    adapter.close();
  });

  it("supports mode=enforce in settings, maps daemon_restart, gates enforce rules safely, and emits hook env", async () => {
    const dir = makeTempDir("pf-pact-enforce-");
    const store = new SettingsStore(dir);
    store.setPath("pact.mode", "enforce");
    expect(store.read().pact?.mode).toBe("enforce");
    expect(resolvePactSettings({ mode: "enforce" }).mode).toBe("enforce");
    expect(mapPitchforkToolToAction("daemon_restart", {})).toEqual({
      action: "daemon.restart",
      raw: {},
    });

    // evaluateEnforceBlockReason unit checks across forbid, require_failed, and ask.
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "forbid", blockReason: "Hard forbid" },
        { action: "fs.delete" },
      ),
    ).toBe("Hard forbid");
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "require_failed", missingRequirements: ["reviewer"] },
        { action: "agent.land", reviewerPassed: false },
      ),
    ).toContain("reviewer");
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "require_failed", missingRequirements: ["reviewer"] },
        { action: "agent.land", reviewerPassed: true },
      ),
    ).toBeNull();
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "require_failed",
          missingRequirements: ['check("tests")'],
        },
        { action: "agent.land", checks: { tests: true } },
      ),
    ).toBeNull();
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "require_failed",
          missingRequirements: ["provenance"],
        },
        { action: "wiki.propose", hasProvenance: true },
      ),
    ).toBeNull();
    // Explicit allow rule must NOT suppress an explicit ask rule.
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "ask",
          matchedRules: [
            {
              ruleId: "explicit-ask-topics",
              scope: "global",
              effect: "ask",
              because: "Confirm topic changes.",
            },
            { ruleId: "global-allow-pf-topics-upsert", scope: "global", effect: "allow" },
          ],
        },
        { action: "tool.topics_upsert" },
      ),
    ).toBe("Pact policy (global): Confirm topic changes.");
    // Unknown external tools / MCP calls must NOT bypass catchall or default-posture ask.
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "ask",
          matchedRules: [{ ruleId: "global-ask-unknown-external", scope: "global", effect: "ask" }],
        },
        { action: "tool.unknown" },
      ),
    ).toContain("tool.unknown");
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "ask", matchedRules: [] },
        { action: "mcp.call" },
      ),
    ).toContain("mcp.call");
    // Explicit internal orchestration allowlist survives catchall/default-posture ask.
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "ask",
          matchedRules: [
            { ruleId: "global-ask-unknown-external", scope: "global", effect: "ask" },
            { ruleId: "global-allow-update-steps", scope: "global", effect: "allow" },
          ],
        },
        { action: "tool.update_steps" },
      ),
    ).toBeNull();
    // Default posture (no matched rules) or catchall-only allows known internal bookkeeping.
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "ask", matchedRules: [] },
        { action: "agent.steer" },
      ),
    ).toBeNull();
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "ask",
          matchedRules: [{ ruleId: "global-ask-unknown-external", scope: "global", effect: "ask" }],
        },
        { action: "tool.inbox_resolve" },
      ),
    ).toBeNull();
    // Unavailable/errored evaluation and allowExecution=false ALWAYS fail closed in enforce mode.
    expect(
      evaluateEnforceBlockReason(
        { observed: false, allowExecution: false, blockReason: "binary missing" },
        { action: "agent.read" },
      ),
    ).toBe("binary missing");
    expect(evaluateEnforceBlockReason({ observed: false }, { action: "agent.read" })).toContain(
      "failed closed",
    );
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "unknown", allowExecution: false },
        { action: "tool.custom" },
      ),
    ).toContain("blocked");
    // Conflicting failing review overrides caller reviewerPassed=true.
    expect(
      evaluateEnforceBlockReason(
        { observed: true, effect: "require_failed", missingRequirements: ["reviewer"] },
        { action: "agent.land", reviewerPassed: true, reviewerFailed: true },
      ),
    ).toContain("reviewer");
    // Explicit sticky ask rule DOES block in enforce mode.
    expect(
      evaluateEnforceBlockReason(
        {
          observed: true,
          effect: "ask",
          matchedRules: [
            {
              ruleId: "pf-sticky-daemon-restart",
              scope: "repo:pitchfork",
              effect: "ask",
              because: "Confirm daemon restarts.",
            },
          ],
        },
        { action: "daemon.restart" },
      ),
    ).toBe("Pact policy (repo:pitchfork): Confirm daemon restarts.");

    // End-to-end with live blood-pact when installed on host.
    const liveBloodBin = findBloodPactBinary();
    if (!liveBloodBin) return;
    const policyDir = path.join(dir, "policies");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(policyDir, "global.policy"),
      [
        'scope "global" {',
        '  forbid "forbid-worker-wiki" wiki.propose when actor.role == "worker" because "No worker wiki edits" from human:test',
        '  sticky ask "sticky-restart" daemon.restart because "Confirm restarts" from human:test',
        '  require "req-reviewer" reviewer for agent.land because "Need reviewer" from human:test',
        '  allow "allow-read" agent.read because "Read ok" from human:test',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const hooks = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const ext = createPactExtension();
    await ext.setup({
      extensionId: ext.id,
      dataDir: dir,
      runtime: {
        wiki: {
          getHeadCommit: () => "head1",
          composeMountedNodes: () => ({ formattedPrompt: "hello" }),
        },
        store: {
          ledger: { getThread: () => undefined },
        },
      } as never,
      settings: {
        define: () => undefined,
        get: () => ({}),
        update: () => ({}),
        onChange: () => () => undefined,
        backend: {
          read: () => ({
            pact: {
              mode: "enforce",
              engine: "blood-pact",
              binaryPath: liveBloodBin,
              configDir: policyDir,
              dbPath: path.join(stateDir, "receipts.db"),
              stateDir,
            },
          }),
        },
      } as never,
      getSocketPath: () => undefined,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
      openSqlite: () => {
        throw new Error("unexpected");
      },
      issueEphemeralToken: () => "tok",
      revokeToken: () => undefined,
      registerTool: () => undefined,
      unregisterTool: () => undefined,
      registerView: () => undefined,
      registerAction: () => undefined,
      registerCommand: () => undefined,
      registerService: () => undefined,
      registerRoute: () => undefined,
      registerProvider: () => undefined,
      registerInboxProvider: () => undefined,
      onHook: (hook, handler) => {
        const list = hooks.get(hook) ?? [];
        list.push(handler as never);
        hooks.set(hook, list);
      },
      onEvent: () => () => undefined,
      log: () => undefined,
    } as never);

    const hydrationHook = hooks.get("hydration.extend")![0]!;
    const hydRes = (await hydrationHook({
      ownerId: "main",
      role: "supervisor",
      wikiPaths: ["/root.md"],
    })) as { envVars?: Record<string, string> };
    expect(hydRes.envVars).toEqual({
      PITCHFORK_PACT_MODE: "enforce",
      PITCHFORK_PACT_BIN: liveBloodBin,
      PITCHFORK_PACT_CONFIG_DIR: policyDir,
      PITCHFORK_PACT_STATE_DIR: stateDir,
    });

    const beforeCall = hooks.get("tool.before_call")![0]!;
    expect(
      await beforeCall({
        claims: { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        tool: "thread_read",
        args: { thread_id: "thr_1" },
      }),
    ).toBeUndefined();
    expect(
      await beforeCall({
        claims: { ownerId: "thr_1", role: "worker", ownedWikiScopes: [] },
        tool: "wiki_propose",
        args: { path: "/root.md", action: "upsert", source_entries: ["ent_1"] },
      }),
    ).toMatchObject({ action: "reject" });
    expect(
      await beforeCall({
        claims: { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        tool: "daemon_restart",
        args: {},
      }),
    ).toMatchObject({ action: "reject", message: expect.stringContaining("Confirm restarts") });

    const beforeLand = hooks.get("thread.before_land")![0]!;
    expect(
      await beforeLand({
        thread: { id: "thr_1", parentId: "main", role: "worker", wikiPaths: ["/root.md"] },
        summary: "Unverified",
        artifacts: [],
      }),
    ).toMatchObject({ action: "reject", message: expect.stringContaining("reviewer") });
    // Independent non-merging reviewer landing breaks the circular deadlock.
    expect(
      await beforeLand({
        thread: { id: "thr_rev", parentId: "main", role: "reviewer", wikiPaths: ["/root.md"] },
        summary: "Review passed",
        artifacts: [],
        verification: {
          reviewedThreadId: "thr_1",
          reviewedRevision: "rev_1",
          checks: [{ name: "review", passed: true }],
        },
        merge: "none",
      }),
    ).toBeUndefined();
    // A reviewer attempting a code merge (ff-only) does NOT bypass the reviewer requirement.
    expect(
      await beforeLand({
        thread: {
          id: "thr_rev_merge",
          parentId: "main",
          role: "reviewer",
          wikiPaths: ["/root.md"],
        },
        summary: "Reviewer merging code",
        artifacts: [],
        verification: {
          reviewedThreadId: "thr_1",
          reviewedRevision: "rev_1",
          checks: [{ name: "review", passed: true }],
        },
        merge: "ff-only",
      }),
    ).toMatchObject({ action: "reject", message: expect.stringContaining("reviewer") });
    // Implementation worker lands once reviewerVerified is true.
    expect(
      await beforeLand({
        thread: { id: "thr_1", parentId: "main", role: "worker", wikiPaths: ["/root.md"] },
        summary: "Verified",
        artifacts: [],
        reviewerVerified: true,
      }),
    ).toBeUndefined();

    // Missing binary in enforce mode fails closed (never returns allowed).
    const prevPath = process.env["PATH"];
    const prevBin = process.env["PACT_BIN"];
    const prevHome = process.env["HOME"];
    process.env["PATH"] = "";
    delete process.env["PACT_BIN"];
    process.env["HOME"] = dir;
    try {
      const missingBinAdapter = new PactShadowAdapter({
        getSettings: () => ({
          mode: "enforce",
          engine: "blood-pact",
          binaryPath: path.join(dir, "does-not-exist-blood-pact"),
          configDir: policyDir,
          dbPath: path.join(stateDir, "receipts.db"),
          stateDir,
        }),
      });
      const missingRes = await missingBinAdapter.observeToolCall({
        ownerId: "main",
        role: "supervisor",
        tool: "read_file",
        input: { Path: path.join(dir, "a.txt") },
      });
      expect(missingRes.observed).toBe(false);
      expect(missingRes.allowExecution).toBe(false);
      expect(evaluateEnforceBlockReason(missingRes, { action: "fs.read" })).toContain(
        "blood-pact binary not found",
      );
      // Even when blood-pact is missing, buildProviderHookEnv MUST propagate enforce mode.
      expect(missingBinAdapter.buildProviderHookEnv()).toEqual({
        PITCHFORK_PACT_MODE: "enforce",
        PITCHFORK_PACT_BIN: "",
        PITCHFORK_PACT_CONFIG_DIR: policyDir,
        PITCHFORK_PACT_STATE_DIR: stateDir,
      });
      missingBinAdapter.close();
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
      if (prevBin === undefined) delete process.env["PACT_BIN"];
      else process.env["PACT_BIN"] = prevBin;
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
    }

    // Native blood-pact evidence.json schema checks: repo, base_tree_sha, expiry, conflicting failure.
    const evStateDir = path.join(dir, "native-ev-state");
    fs.mkdirSync(path.join(evStateDir, "blood-store"), { recursive: true });
    const repoA = path.join(dir, "repo-a");
    const repoB = path.join(dir, "repo-b");
    const baseA = "1".repeat(40);
    const baseB = "2".repeat(40);
    const cand = "3".repeat(40);
    fs.writeFileSync(
      path.join(evStateDir, "blood-store", "evidence.json"),
      JSON.stringify([
        // Expired passing check must be ignored
        {
          kind: "check",
          repo: repoA,
          tree_sha: cand,
          name: "expired_check",
          passed: true,
          meta: { expires_at: "2020-01-01T00:00:00.000Z" },
        },
        // Wrong repo check must be ignored
        { kind: "check", repo: repoB, tree_sha: cand, name: "wrong_repo", passed: true },
        // Valid matching check
        { kind: "check", repo: repoA, tree_sha: cand, name: "tests", passed: true },
        // Review with wrong base_tree_sha must be ignored
        { kind: "review", repo: repoA, base_tree_sha: baseB, tree_sha: cand, passed: true },
        // Passing review followed by conflicting failing review for same (repo, base, tree) -> fail!
        { kind: "review", repo: repoA, base_tree_sha: baseA, tree_sha: cand, passed: true },
        { kind: "review", repo: repoA, base_tree_sha: baseA, tree_sha: cand, passed: false },
      ]),
      "utf8",
    );
    expect(
      readEvidenceChecksForTree(evStateDir, cand, undefined, {
        repoRoot: repoA,
        baseTree: baseA,
        nowIso: "2026-12-29T00:00:00.000Z",
      }),
    ).toEqual({
      checks: { tests: true },
      reviewerPassed: false,
      reviewerFailed: true,
    });
    // Conflicting failing evidence blocks landing even if caller passed reviewerVerified=true.
    const evHooks = new Map<string, Array<(...a: unknown[]) => unknown>>();
    const evExt = createPactExtension();
    await evExt.setup({
      extensionId: evExt.id,
      dataDir: dir,
      runtime: {
        wiki: { getHeadCommit: () => "h", composeMountedNodes: () => ({ formattedPrompt: "x" }) },
        store: { ledger: { getThread: () => undefined } },
      } as never,
      settings: {
        define: () => undefined,
        get: () => ({}),
        update: () => ({}),
        onChange: () => () => undefined,
        backend: {
          read: () => ({
            pact: {
              mode: "enforce",
              engine: "blood-pact",
              binaryPath: liveBloodBin,
              configDir: policyDir,
              dbPath: path.join(evStateDir, "receipts.db"),
              stateDir: evStateDir,
            },
          }),
        },
      } as never,
      getSocketPath: () => undefined,
      getMcpUrl: () => "http://127.0.0.1:0/mcp",
      openSqlite: () => {
        throw new Error("unexpected");
      },
      issueEphemeralToken: () => "tok",
      revokeToken: () => undefined,
      registerTool: () => undefined,
      unregisterTool: () => undefined,
      registerView: () => undefined,
      registerAction: () => undefined,
      registerCommand: () => undefined,
      registerService: () => undefined,
      registerRoute: () => undefined,
      registerProvider: () => undefined,
      registerInboxProvider: () => undefined,
      onHook: (hook, handler) => {
        const list = evHooks.get(hook) ?? [];
        list.push(handler as never);
        evHooks.set(hook, list);
      },
      onEvent: () => () => undefined,
      log: () => undefined,
    } as never);
    const evBeforeLand = evHooks.get("thread.before_land")![0]!;
    expect(
      await evBeforeLand({
        thread: {
          id: "thr_conflict",
          parentId: "main",
          role: "worker",
          cwd: repoA,
          wikiPaths: ["/root.md"],
        },
        summary: "Conflicting review evidence",
        artifacts: [],
        baseTree: baseA,
        candidateTree: cand,
        reviewerVerified: true,
      }),
    ).toMatchObject({ action: "reject", message: expect.stringContaining("reviewer") });

    // Strict enforce-mode evidence validation: reject missing repo, legacy buckets, and unapproved/mismatched registry digests.
    const strictStateDir = path.join(dir, "strict-ev-state");
    const strictBloodDir = path.join(strictStateDir, "blood-store");
    const strictRepo = path.join(dir, "strict-repo");
    fs.mkdirSync(strictBloodDir, { recursive: true });
    fs.mkdirSync(strictRepo, { recursive: true });
    const checksJson = JSON.stringify({ checks: [{ name: "tests", argv: ["true"] }] });
    fs.writeFileSync(path.join(strictRepo, "pact.checks.json"), checksJson, "utf8");
    const validDigest = computeRegistryDigest(checksJson);
    const badDigest = `sha256:${"f".repeat(64)}`;
    const strictTree = "4".repeat(40);
    const strictBase = "5".repeat(40);

    // 1. Legacy bucket object is completely ignored in strict mode.
    fs.writeFileSync(
      path.join(strictStateDir, "evidence.json"),
      JSON.stringify({ [strictTree]: { legacy_check: true } }),
      "utf8",
    );
    // 2. Missing repo, mismatched digest, unapproved valid digest (pact.checks.json not yet committed).
    fs.writeFileSync(
      path.join(strictBloodDir, "evidence.json"),
      JSON.stringify([
        {
          kind: "check",
          tree_sha: strictTree,
          name: "no_repo",
          registry_digest: validDigest,
          passed: true,
        },
        {
          kind: "review",
          tree_sha: strictTree,
          base_tree_sha: strictBase,
          passed: true,
        },
        {
          kind: "check",
          repo: strictRepo,
          tree_sha: strictTree,
          name: "bad_digest",
          registry_digest: badDigest,
          passed: true,
        },
        {
          kind: "check",
          repo: strictRepo,
          tree_sha: strictTree,
          name: "tests",
          registry_digest: validDigest,
          passed: true,
        },
      ]),
      "utf8",
    );
    expect(
      readEvidenceChecksForTree(strictStateDir, strictTree, undefined, {
        strict: true,
        repoRoot: strictRepo,
        baseTree: strictBase,
        nowIso: "2026-12-29T00:00:00.000Z",
      }),
    ).toEqual({
      checks: {},
      reviewerPassed: false,
      reviewerFailed: false,
    });

    // 3. Adding non-expired human_approval for validDigest authorizes `tests` (still rejects bad_digest / no_repo / legacy).
    const withApproval = [
      {
        kind: "human_approval",
        repo: strictRepo,
        registry_digest: validDigest,
        passed: true,
        meta: { expires_at: "2027-01-10T00:00:00.000Z" },
      },
      {
        kind: "check",
        repo: strictRepo,
        tree_sha: strictTree,
        name: "bad_digest",
        registry_digest: badDigest,
        passed: true,
      },
      {
        kind: "check",
        repo: strictRepo,
        tree_sha: strictTree,
        name: "tests",
        registry_digest: validDigest,
        passed: true,
      },
    ];
    fs.writeFileSync(
      path.join(strictBloodDir, "evidence.json"),
      JSON.stringify(withApproval),
      "utf8",
    );
    expect(
      readEvidenceChecksForTree(strictStateDir, strictTree, undefined, {
        strict: true,
        repoRoot: strictRepo,
        baseTree: strictBase,
        nowIso: "2026-12-29T00:00:00.000Z",
      }),
    ).toEqual({
      checks: { tests: true },
      reviewerPassed: false,
      reviewerFailed: false,
    });

    // 4. Explicit revocation blocks human_approval.
    fs.writeFileSync(
      path.join(strictBloodDir, "evidence.json"),
      JSON.stringify([
        ...withApproval,
        {
          kind: "human_approval",
          repo: strictRepo,
          registry_digest: validDigest,
          passed: false,
        },
      ]),
      "utf8",
    );
    expect(
      readEvidenceChecksForTree(strictStateDir, strictTree, undefined, {
        strict: true,
        repoRoot: strictRepo,
        baseTree: strictBase,
        nowIso: "2026-12-29T00:00:00.000Z",
      }),
    ).toEqual({
      checks: {},
      reviewerPassed: false,
      reviewerFailed: false,
    });

    // 5. Cleanly committed pact.checks.json approves matching registry_digest without human_approval.
    execFileSync("git", ["-C", strictRepo, "init", "-q"]);
    execFileSync("git", ["-C", strictRepo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", strictRepo, "config", "user.name", "Test"]);
    execFileSync("git", ["-C", strictRepo, "add", "pact.checks.json"]);
    execFileSync("git", ["-C", strictRepo, "commit", "-q", "-m", "add checks"]);
    fs.writeFileSync(
      path.join(strictBloodDir, "evidence.json"),
      JSON.stringify([
        {
          kind: "check",
          repo: strictRepo,
          tree_sha: strictTree,
          name: "tests",
          registry_digest: validDigest,
          passed: true,
        },
      ]),
      "utf8",
    );
    expect(
      readEvidenceChecksForTree(strictStateDir, strictTree, undefined, {
        strict: true,
        repoRoot: strictRepo,
        baseTree: strictBase,
        nowIso: "2026-12-29T00:00:00.000Z",
      }),
    ).toEqual({
      checks: { tests: true },
      reviewerPassed: false,
      reviewerFailed: false,
    });

    // 6. Missing pact.checks.json rejects passing check evidence even with a valid human_approval.
    const noRegistryRepo = path.join(dir, "no-registry-repo");
    fs.mkdirSync(noRegistryRepo, { recursive: true });
    fs.writeFileSync(
      path.join(strictBloodDir, "evidence.json"),
      JSON.stringify([
        {
          kind: "human_approval",
          repo: noRegistryRepo,
          registry_digest: validDigest,
          passed: true,
          meta: { expires_at: "2027-01-10T00:00:00.000Z" },
        },
        {
          kind: "check",
          repo: noRegistryRepo,
          tree_sha: strictTree,
          name: "tests",
          registry_digest: validDigest,
          passed: true,
        },
        {
          kind: "check",
          repo: noRegistryRepo,
          tree_sha: strictTree,
          name: "lint",
          registry_digest: validDigest,
          passed: false,
        },
      ]),
      "utf8",
    );
    expect(
      readEvidenceChecksForTree(strictStateDir, strictTree, undefined, {
        strict: true,
        repoRoot: noRegistryRepo,
        baseTree: strictBase,
        nowIso: "2026-12-29T00:00:00.000Z",
      }),
    ).toEqual({
      checks: { lint: false },
      reviewerPassed: false,
      reviewerFailed: false,
    });
  });

  it("executes full reviewer-first runtime landing sequence under enforce mode", async () => {
    const liveBloodBin = findBloodPactBinary();
    if (!liveBloodBin) return;

    const dir = makeTempDir("pf-pact-e2e-reviewer-");
    const policyDir = path.join(dir, "policies");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(policyDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(policyDir, "global.policy"),
      [
        'scope "global" {',
        '  require "req-reviewer" reviewer for agent.land because "Need reviewer" from human:test',
        '  allow "allow-land" agent.land when actor.role != "worker" because "Supervisors land" from human:test',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const providers = new ProviderRegistry();
    providers.register({
      id: () => "codex",
      capabilities: () => ({
        steerMode: "inject",
        supportsResume: true,
        supportsUsage: false,
        permissionModes: ["ask", "auto", "full"],
        reasoningLevels: ["low", "high"],
      }),
      health: async () => ({ status: "ready", version: "test" }),
      listModels: async () => [{ id: "codex-m1", label: "M1", isDefault: true }],
      startSegment: async (cfg) => ({
        segmentId: cfg.segmentId,
        ownerId: cfg.ownerId,
        provider: "codex",
        nativeSessionId: `s_${cfg.segmentId}`,
        restorable: true,
      }),
      resumeSegment: async (seg) => ({
        segmentId: seg.id,
        ownerId: seg.ownerId,
        provider: "codex",
        restorable: true,
      }),
      sendTurn: async function* (_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      },
      steerTurn: async function* (_seg, input) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed" };
      },
      resolveInteraction: async () => {},
      stopSegment: async () => {},
    });

    const settingsStore = new SettingsStore(dir);
    settingsStore.setPath("pact.mode", "enforce");
    settingsStore.setPath("pact.engine", "blood-pact");
    settingsStore.setPath("pact.binaryPath", liveBloodBin);
    settingsStore.setPath("pact.configDir", policyDir);
    settingsStore.setPath("pact.dbPath", path.join(stateDir, "receipts.db"));
    settingsStore.setPath("pact.stateDir", stateDir);

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "codex",
      }),
      providers,
    });

    try {
      const worker = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ledger#1",
        title: "Implement feature",
        goal: "Ship feature",
        role: "worker",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: "threads/worker.jsonl",
        wakeTier: "urgent",
        origin: "supervisor",
      });
      const reviewer = daemon.runtime.store.ledger.createThread({
        parentId: "main",
        forkRef: "ledger#2",
        title: "Review feature",
        goal: "Verify feature",
        role: "reviewer",
        wikiCommit: "abc",
        wikiPaths: ["/root.md"],
        involvement: "check-in",
        logPath: "threads/reviewer.jsonl",
        wakeTier: "urgent",
        origin: "supervisor",
      });
      const mainClaims = {
        ownerId: "main" as const,
        role: "supervisor" as const,
        ownedWikiScopes: ["/"],
      };

      // 1. Landing implementation worker without reviewer MUST be rejected by enforce mode.
      await expect(
        daemon.runtime.landThread(mainClaims, {
          threadId: worker.id,
          summary: "Unreviewed land",
        }),
      ).rejects.toThrow(/reviewer/);

      // 2. Landing independent reviewer first MUST succeed (no circular deadlock).
      const targetRev = daemon.runtime.getThreadReview(worker.id).revision;
      const landedReviewer = await daemon.runtime.landThread(mainClaims, {
        threadId: reviewer.id,
        summary: "Review passed",
        merge: "none",
        verification: {
          reviewedThreadId: worker.id,
          reviewedRevision: targetRev,
          checks: [{ name: "review", passed: true }],
        },
      });
      expect(landedReviewer.status).toBe("landed");

      // 3. Landing implementation worker citing the landed reviewer MUST succeed.
      const landedWorker = await daemon.runtime.landThread(mainClaims, {
        threadId: worker.id,
        summary: "Verified land",
        verification: {
          reviewerThreadId: reviewer.id,
          checks: [{ name: "tests", passed: true }],
        },
      });
      expect(landedWorker.status).toBe("landed");
    } finally {
      await daemon.close();
    }
  });
});
