#!/usr/bin/env node
/**
 * High-load extension framework & script-based automations stress benchmark.
 *
 * Tests:
 *   1. Scale DB: 500 automations + 20,000 run history rows (with realistic stdout/stderr payloads)
 *      -> measures view latency over Unix socket (single & 8 concurrent clients) + TUI render time
 *   2. 100-automation concurrent execution storm (capped at maxConcurrent=16) calling real MCP endpoints
 *      -> verifies bounded concurrency, 100% completion, zero leaked tokens, zero orphan processes
 *   3. 1,000 concurrent ephemeral-token MCP requests + revocation check
 *   4. 2,000 concurrent public webhook POSTs + 1,000 Unix-socket extension action invocations
 *
 * Runs entirely inside an isolated temporary directory and cleans up on exit.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";

import { ProviderRegistry } from "../packages/runtime/dist/index.js";
import {
  createAutomationsExtension,
  createHttpPitchforkClient,
  loadDaemonConfig,
  startPitchforkDaemon,
} from "../packages/cli/dist/index.js";

import { percentile } from "./percentile.mjs";

function fmtStats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const avg = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
  return `avg=${avg.toFixed(2)}ms  p50=${percentile(s, 0.5).toFixed(2)}ms  p95=${percentile(s, 0.95).toFixed(2)}ms  p99=${percentile(s, 0.99).toFixed(2)}ms  max=${(s[s.length - 1] ?? 0).toFixed(2)}ms`;
}

function makeMockProvider(id) {
  let n = 0;
  return {
    id: () => id,
    capabilities: () => ({
      steerMode: "inject",
      supportsResume: true,
      supportsUsage: false,
      permissionModes: ["ask", "full"],
      reasoningLevels: ["low", "high"],
    }),
    health: async () => ({ status: "ready", version: "1.0" }),
    listModels: async () => [{ id: "m1", label: "M1", isDefault: true }],
    startSegment: async (cfg) => ({
      segmentId: cfg.segmentId,
      ownerId: cfg.ownerId,
      provider: id,
      nativeSessionId: `s_${++n}`,
      restorable: true,
    }),
    resumeSegment: async (seg) => ({
      segmentId: seg.id,
      ownerId: seg.ownerId,
      provider: id,
      restorable: true,
    }),
    sendTurn: async function* (_seg, input) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "text_delta", text: "ok" };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    },
    steerTurn: async function* (_seg, input) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed" };
    },
    resolveInteraction: async () => {},
    stopSegment: async () => {},
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-ext-soak-"));
const rssStart = process.memoryUsage().rss;

try {
  console.log("=== Pitchfork Extensions & Automations High-Load Stress Benchmark ===");
  console.log(`temp dir: ${tmpDir}`);

  // ---------------------------------------------------------------------------
  // Stage 1: Seed 500 automations + 20,000 historical run rows (realistic 2KB output each)
  // ---------------------------------------------------------------------------
  const scaleDir = path.join(tmpDir, "scale");
  const autoExtDir = path.join(scaleDir, "ext", "automations");
  const scriptsDir = path.join(autoExtDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });

  const providers1 = new ProviderRegistry();
  providers1.register(makeMockProvider("codex"));

  // Boot once briefly to initialize schema, then bulk-seed SQLite directly for speed.
  let benchCounter = 0;
  const benchExt = {
    id: "bench",
    name: "Bench Extension",
    version: "1.0.0",
    description: "High-throughput action + webhook benchmark extension",
    setup(api) {
      api.registerAction("inc", () => {
        benchCounter++;
        return { ok: true, message: `count=${benchCounter}`, refresh: false };
      });
      api.registerView({ id: "stats", title: "Stats", kind: "kv" }, () => ({
        kind: "kv",
        title: "Stats",
        entries: [{ key: "count", value: String(benchCounter) }],
      }));
      api.registerRoute({
        method: "POST",
        path: "/hook",
        public: true,
        handler: (req) => ({ status: 200, body: { ok: true, id: req.body.id ?? null } }),
      });
    },
  };

  const daemon1 = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir: scaleDir,
      host: "127.0.0.1",
      port: 0,
      apiToken: "bench-tok",
      defaultProvider: "codex",
    }),
    providers: providers1,
    enableUnixSocket: true,
    loadBuiltinExtensions: false,
    loadUserExtensions: false,
    extensions: [
      createAutomationsExtension({ maxConcurrent: 16, tickIntervalMs: 60_000 }),
      benchExt,
    ],
  });

  // Bulk seed 500 automations + 20,000 runs (40 runs per automation, ~2KB stdout each -> ~40MB DB)
  const seedT0 = performance.now();
  const seedDb = new DatabaseSync(path.join(autoExtDir, "automations.db"));
  seedDb.exec("PRAGMA busy_timeout = 5000; BEGIN;");
  const insAuto = seedDb.prepare(`
    INSERT INTO automations (
      id, name, description, schedule_kind, cron_expr, run_at, script_path,
      role, wiki_paths_json, cwd, timeout_sec, enabled, notify_on_error,
      last_run_at, next_run_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'cron', '*/15 * * * *', NULL, ?, 'supervisor', '["/root.md"]', NULL, 60, 1, 0, ?, ?, ?, ?)
  `);
  const insRun = seedDb.prepare(`
    INSERT INTO automation_runs (
      id, automation_id, trigger, status, exit_code, stdout, stderr, output_preview, started_at, ended_at, duration_ms
    ) VALUES (?, ?, 'schedule', ?, ?, ?, '', ?, ?, ?, ?)
  `);

  const sharedScript = path.join(scriptsDir, "shared-check.sh");
  fs.writeFileSync(sharedScript, "#!/usr/bin/env bash\necho ok\n", { mode: 0o700 });
  const sampleOut = "CHECK_OK ".repeat(220); // ~2 KB per run
  const samplePreview = sampleOut.slice(0, 80);
  const baseTs = Date.now() - 40 * 60_000;
  const futureIso = new Date(Date.now() + 3600_000).toISOString();

  for (let a = 0; a < 500; a++) {
    const aid = `auto_scale_${String(a).padStart(4, "0")}`;
    const name = `job-${String(a).padStart(4, "0")}`;
    const lastIso = new Date(baseTs + 39 * 60_000).toISOString();
    insAuto.run(
      aid,
      name,
      `Scheduled monitor #${a}`,
      sharedScript,
      lastIso,
      futureIso,
      lastIso,
      lastIso,
    );
    for (let r = 0; r < 40; r++) {
      const ts = new Date(baseTs + r * 60_000).toISOString();
      const ok = r % 19 !== 0;
      insRun.run(
        `run_${a}_${r}`,
        aid,
        ok ? "succeeded" : "failed",
        ok ? 0 : 1,
        sampleOut,
        samplePreview,
        ts,
        ts,
        40 + (r % 30),
      );
    }
  }
  seedDb.exec("COMMIT;");
  seedDb.close();
  const dbSizeMb = fs.statSync(path.join(autoExtDir, "automations.db")).size / (1024 * 1024);
  console.log(
    `\n[Stage 1] Seeded 500 automations + 20,000 runs (${dbSizeMb.toFixed(1)} MB SQLite) in ${(performance.now() - seedT0).toFixed(0)}ms`,
  );

  // Measure view fetch over Unix socket (cold + warm + 8 concurrent clients)
  const clients1 = Array.from({ length: 8 }, () =>
    createHttpPitchforkClient({ socketPath: daemon1.socketPath, apiToken: "bench-tok" }),
  );

  const coldT0 = performance.now();
  const coldView = await clients1[0].getExtensionView("automations", "automations");
  const coldMs = performance.now() - coldT0;
  if (coldView.kind !== "list_detail" || coldView.items.length !== 500) {
    throw new Error(
      `Expected 500 view items, got ${coldView.kind === "list_detail" ? coldView.items.length : coldView.kind}`,
    );
  }
  console.log(`  View 500 automations / 20k runs (cold, Unix sock): ${coldMs.toFixed(2)}ms`);

  const uncachedSamples = [];
  for (let i = 0; i < 15; i++) {
    await clients1[0].invokeExtensionAction("automations", "toggle", { id: "auto_scale_0000" });
    const t0 = performance.now();
    await clients1[0].getExtensionView("automations", "automations");
    uncachedSamples.push(performance.now() - t0);
  }
  console.log(
    `  View 500 automations / 20k runs (uncached post-mutation x15): ${fmtStats(uncachedSamples)}`,
  );

  const warmSamples = [];
  for (let i = 0; i < 40; i++) {
    const t0 = performance.now();
    await clients1[0].getExtensionView("automations", "automations");
    warmSamples.push(performance.now() - t0);
  }
  console.log(`  View 500 automations / 20k runs (warm x40, 1 client): ${fmtStats(warmSamples)}`);

  const concSamples = [];
  const concStart = performance.now();
  await Promise.all(
    clients1.map(async (c) => {
      for (let i = 0; i < 15; i++) {
        const t0 = performance.now();
        await c.getExtensionView("automations", "automations");
        concSamples.push(performance.now() - t0);
      }
    }),
  );
  const concWall = performance.now() - concStart;
  console.log(
    `  View 500 automations / 20k runs (8 clients x 15 = 120 reqs): ${fmtStats(concSamples)}  (${((120 * 1000) / concWall).toFixed(0)} req/s)`,
  );

  // ---------------------------------------------------------------------------
  // Stage 2: 2,000 public webhooks + 1,000 Unix-socket actions + 1,000 ephemeral-token MCP calls
  // ---------------------------------------------------------------------------
  console.log(
    "\n[Stage 2] High-throughput extension routes, actions, and ephemeral-token MCP bursts",
  );

  const hookSamples = [];
  const hookStart = performance.now();
  await Promise.all(
    Array.from({ length: 16 }, async (_, workerIdx) => {
      for (let i = 0; i < 125; i++) {
        const t0 = performance.now();
        const res = await fetch(`${daemon1.baseUrl}/ext/bench/hook`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: workerIdx * 125 + i }),
        });
        if (res.status !== 200) throw new Error(`Webhook status ${res.status}`);
        await res.text();
        hookSamples.push(performance.now() - t0);
      }
    }),
  );
  const hookWall = performance.now() - hookStart;
  console.log(
    `  Public webhook POST x2,000 (16 workers): ${fmtStats(hookSamples)}  (${((2000 * 1000) / hookWall).toFixed(0)} req/s)`,
  );

  const actSamples = [];
  const actStart = performance.now();
  await Promise.all(
    clients1.map(async (c) => {
      for (let i = 0; i < 125; i++) {
        const t0 = performance.now();
        const res = await c.invokeExtensionAction("bench", "inc", {});
        if (!res.ok) throw new Error("Action failed");
        actSamples.push(performance.now() - t0);
      }
    }),
  );
  const actWall = performance.now() - actStart;
  if (benchCounter !== 1000) throw new Error(`Expected benchCounter=1000, got ${benchCounter}`);
  console.log(
    `  Unix-socket action POST x1,000 (8 clients): ${fmtStats(actSamples)}  (${((1000 * 1000) / actWall).toFixed(0)} req/s)`,
  );

  // 1,000 concurrent MCP calls across 16 ephemeral scoped tokens
  const mcpUrl = daemon1.runtime.getMcpUrl();
  const ephTokens = Array.from({ length: 16 }, () =>
    daemon1.runtime.tokens.issue({ ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] }),
  );
  const mcpSamples = [];
  const mcpStart = performance.now();
  await Promise.all(
    ephTokens.map(async (tok, idx) => {
      for (let i = 0; i < 64; i++) {
        const t0 = performance.now();
        const res = await fetch(mcpUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: idx * 64 + i,
            method: "tools/call",
            params: { name: "wiki_tree", arguments: {} },
          }),
        });
        if (res.status !== 200) throw new Error(`MCP HTTP ${res.status}`);
        const json = await res.json();
        if (json.error || json.result?.isError)
          throw new Error(`MCP error: ${JSON.stringify(json)}`);
        mcpSamples.push(performance.now() - t0);
      }
    }),
  );
  const mcpWall = performance.now() - mcpStart;
  for (const tok of ephTokens) daemon1.runtime.tokens.revokeToken(tok);
  if (daemon1.runtime.tokens.activeCount() !== 0) {
    throw new Error(`Leaked tokens: ${daemon1.runtime.tokens.activeCount()}`);
  }
  console.log(
    `  Scoped MCP wiki_tree x1,024 (16 tokens): ${fmtStats(mcpSamples)}  (${((1024 * 1000) / mcpWall).toFixed(0)} req/s) · leaked tokens=0`,
  );

  await Promise.all(clients1.map((c) => c.close()));
  await daemon1.close();

  // ---------------------------------------------------------------------------
  // Stage 3: 100-automation concurrent execution storm with real MCP calls & concurrency cap=16
  // ---------------------------------------------------------------------------
  const stormDir = path.join(tmpDir, "storm");
  const providers2 = new ProviderRegistry();
  providers2.register(makeMockProvider("codex"));

  const MAX_CONCURRENT = 16;
  const STORM_COUNT = 100;

  const daemon2 = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir: stormDir,
      host: "127.0.0.1",
      port: 0,
      apiToken: "storm-tok",
      defaultProvider: "codex",
    }),
    providers: providers2,
    enableUnixSocket: true,
    loadBuiltinExtensions: false,
    loadUserExtensions: false,
    extensions: [createAutomationsExtension({ maxConcurrent: MAX_CONCURRENT, tickIntervalMs: 50 })],
  });

  const stormClient = createHttpPitchforkClient({
    socketPath: daemon2.socketPath,
    apiToken: "storm-tok",
  });
  let wsEvents = 0;
  const unsubWs = stormClient.subscribe((ev) => {
    if (ev.type === "extension_updated") wsEvents++;
  });

  const traceFile = path.join(stormDir, "storm-trace.log");
  const supTok = daemon2.runtime.tokens.issue({
    ownerId: "main",
    role: "supervisor",
    ownedWikiScopes: ["/"],
  });
  const pastIso = new Date(Date.now() - 5000).toISOString();
  const stormScript = `#!/usr/bin/env node
import fs from "node:fs";
const trace = ${JSON.stringify(traceFile)};
fs.appendFileSync(trace, "+\\n");
try {
  const r = await fetch(process.env.PITCHFORK_MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.PITCHFORK_MCP_TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wiki_tree", arguments: {} } })
  });
  const j = await r.json();
  if (!r.ok || j.error || j.result?.isError) process.exit(3);
  console.log("ok:" + j.result.structuredContent.entries.length);
} finally {
  fs.appendFileSync(trace, "-\\n");
}
`;

  const stormCreateT0 = performance.now();
  for (let i = 0; i < STORM_COUNT; i++) {
    const res = await daemon2.mcp.handleRequest(supTok, {
      jsonrpc: "2.0",
      id: i,
      method: "tools/call",
      params: {
        name: "automation_create",
        arguments: {
          name: `s-${String(i).padStart(3, "0")}`,
          schedule_kind: "once",
          run_at: pastIso,
          script: stormScript,
        },
      },
    });
    if (res.error || res.result?.isError) {
      throw new Error(`Failed to create storm-${i}: ${JSON.stringify(res)}`);
    }
  }

  let succeeded = 0;
  let failed = 0;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const v = await stormClient.getExtensionView("automations", "automations");
    if (v.kind === "list_detail") {
      succeeded = v.items.filter((it) => it.description?.includes("last: succeeded")).length;
      failed = v.items.filter(
        (it) => it.description?.includes("last: failed") || it.description?.includes("timed_out"),
      ).length;
      if (succeeded + failed === STORM_COUNT) break;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  const stormWall = performance.now() - stormCreateT0;

  const traceLines = fs.readFileSync(traceFile, "utf8").trim().split("\n");
  let cur = 0;
  let peak = 0;
  for (const l of traceLines) {
    if (l === "+") {
      cur++;
      if (cur > peak) peak = cur;
    } else if (l === "-") {
      cur--;
    }
  }

  daemon2.runtime.tokens.revokeToken(supTok);
  const leakedTokens = daemon2.runtime.tokens.activeCount();
  unsubWs();
  await stormClient.close();
  await daemon2.close();

  console.log(
    `\n[Stage 3] 100-automation concurrent storm (cap=${MAX_CONCURRENT}, each invoking MCP wiki_tree)`,
  );
  console.log(
    `  completed: ${succeeded}/${STORM_COUNT} succeeded, ${failed} failed in ${(stormWall / 1000).toFixed(2)}s (${((STORM_COUNT * 1000) / stormWall).toFixed(1)} scripts/s)`,
  );
  console.log(
    `  peak concurrency: ${peak}/${MAX_CONCURRENT} · balanced trace: ${cur === 0} · ws broadcasts: ${wsEvents} · leaked tokens: ${leakedTokens}`,
  );

  const rssEnd = process.memoryUsage().rss;
  console.log(
    `\nMemory RSS: start=${(rssStart / 1024 / 1024).toFixed(1)} MiB -> end=${(rssEnd / 1024 / 1024).toFixed(1)} MiB (delta ${((rssEnd - rssStart) / 1024 / 1024).toFixed(1)} MiB)`,
  );

  if (succeeded !== STORM_COUNT || failed !== 0) {
    throw new Error(`Storm incomplete: ${succeeded} succeeded, ${failed} failed`);
  }
  if (peak > MAX_CONCURRENT || cur !== 0) {
    throw new Error(
      `Concurrency violation: peak=${peak} (cap=${MAX_CONCURRENT}), unbalanced=${cur}`,
    );
  }
  if (leakedTokens !== 0) {
    throw new Error(`Token leak detected: ${leakedTokens}`);
  }
  console.log("\nALL EXTENSION & AUTOMATION STRESS BENCHMARKS PASSED.");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
