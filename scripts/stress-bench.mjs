import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { openDataStore } from "../packages/store/dist/index.js";
import { GitWikiStore } from "../packages/wiki/dist/index.js";
import {
  createHttpPitchforkClient,
  loadDaemonConfig,
  startPitchforkDaemon,
} from "../packages/cli/dist/index.js";

import { percentile } from "./percentile.mjs";

function summarize(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b);
  const total = s.reduce((a, b) => a + b, 0);
  return {
    count: s.length,
    totalMs: +total.toFixed(2),
    avgMs: +(total / s.length).toFixed(3),
    p50Ms: +percentile(s, 0.5).toFixed(3),
    p95Ms: +percentile(s, 0.95).toFixed(3),
    p99Ms: +percentile(s, 0.99).toFixed(3),
    opsPerSec: Math.round((s.length / Math.max(total, 0.001)) * 1000),
  };
}

function mb(bytes) {
  return +(bytes / (1024 * 1024)).toFixed(2);
}

function dirSizeBytes(dir) {
  let total = 0;
  if (!fs.existsSync(dir)) return 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

function explain(db, sql, params = []) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows.map((r) => r.detail);
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-stress-"));
  const report = { scale: {}, timings: {}, queryPlans: {}, memoryMb: {}, diskMb: {} };
  const tStart = performance.now();

  try {
    const store = openDataStore(tmpDir);
    const db = store.ledger.rawDatabase;

    const topics = [
      "sqlite",
      "pitchfork",
      "box5",
      "builder",
      "tailscale",
      "kubernetes",
      "postgres",
      "codex",
      "antigravity",
      "opencode",
      "compaction",
      "verification",
      "migration",
      "websocket",
      "scheduler",
      "benchmark",
      "security",
      "auth",
      "tokenizer",
      "renderer",
    ];
    const rareTerms = [
      "quasar_telemetry_991",
      "zircon_checksum_404",
      "hyperion_rollback_77",
      "cobalt_shard_12",
      "obsidian_wal_888",
    ];

    // =========================================================================
    // 1. Seed 100,000 ledger entries (bulk transaction for fast setup, then measure real single appends!)
    // =========================================================================
    const seedLedgerStart = performance.now();
    const insertEntry = db.prepare(
      `INSERT INTO ledger_entries (seq, id, kind, actor, created_at, refs_json, payload_json)
       VALUES (?, ?, ?, ?, ?, '[]', ?)`,
    );
    const baseTime = Date.parse("2026-01-01T00:00:00.000Z");
    const scaleMult = Math.max(1, Number(process.env["STRESS_SCALE"] ?? 1));
    const LEDGER_ROWS = Math.round(100_000 * scaleMult);
    db.exec("BEGIN IMMEDIATE");
    for (let seq = 1; seq <= LEDGER_ROWS; seq++) {
      const ts = new Date(baseTime + seq * 15_000).toISOString();
      const id = `ent_01STRESS${String(seq).padStart(18, "0")}`;
      const topic = topics[seq % topics.length];
      const rare = seq % 20_000 === 0 ? ` ${rareTerms[(seq / 20_000 - 1) % rareTerms.length]}` : "";
      let kind = "message";
      let actor = seq % 2 === 0 ? "assistant" : "human";
      let payload;
      if (seq % 100 === 0) {
        kind = "segment_sealed";
        actor = "system";
        payload = { kind, segmentId: `seg_01S${seq}`, provider: "codex", reason: "manual_reset" };
      } else if (seq % 50 === 0) {
        kind = "thread_land";
        actor = "main";
        payload = {
          kind,
          threadId: `thr_01STRESS${String(Math.min(2000, Math.floor(seq / 50))).padStart(18, "0")}`,
          summary: `Landed ${topic} milestone #${seq} with passing verification.${rare}`,
        };
      } else {
        payload = {
          kind: "message",
          role: seq % 2 === 0 ? "assistant" : "human",
          text: `Turn ${seq}: working on ${topic} subsystem latency, WAL checkpointing, and edge case #${seq % 997}.${rare}`,
          ...(seq % 2 === 0 ? { provider: "codex", model: "gpt-6.3-astra" } : {}),
        };
      }
      insertEntry.run(seq, id, kind, actor, ts, JSON.stringify(payload));
    }
    db.exec("COMMIT");
    report.scale.ledgerEntries = LEDGER_ROWS;
    report.timings.seedLedger100kMs = +(performance.now() - seedLedgerStart).toFixed(2);

    // Measure 500 real single-transaction appends ON TOP of 100,000 existing rows
    const liveAppendSamples = [];
    for (let i = 0; i < 500; i++) {
      const t0 = performance.now();
      store.ledger.appendEntry({
        kind: "message",
        actor: "human",
        role: "human",
        text: `Live append at 100k+ scale #${i} testing sqlite WAL throughput.`,
      });
      liveAppendSamples.push(performance.now() - t0);
    }
    report.timings.ledgerAppendAt100k = summarize(liveAppendSamples);

    // Measure readTail(80), cursor readRange, and kind-filtered readTail at 100k rows
    const tailSamples = [];
    const cursorSamples = [];
    const kindSamples = [];
    for (let i = 0; i < 300; i++) {
      let t0 = performance.now();
      store.ledger.readTail(80);
      tailSamples.push(performance.now() - t0);

      t0 = performance.now();
      store.ledger.readRange({ afterSeq: (i * 317) % 99_000, limit: 80 });
      cursorSamples.push(performance.now() - t0);

      t0 = performance.now();
      store.ledger.readTail(80, ["thread_land"]);
      kindSamples.push(performance.now() - t0);
    }
    report.timings.ledgerReadTail80At100k = summarize(tailSamples);
    report.timings.ledgerReadCursor80At100k = summarize(cursorSamples);
    report.timings.ledgerReadKind80At100k = summarize(kindSamples);

    // =========================================================================
    // 2. Seed 2,000 child threads (1,980 sealed + 20 active), 2,000 approvals, 500 wiki proposals
    // =========================================================================
    const THREADS_COUNT = Math.round(2_000 * scaleMult);
    const insertThread = db.prepare(
      `INSERT INTO threads (
         id, parent_id, root_ancestor_id, depth, fork_ref, title, goal,
         role, status, cwd, host, wiki_commit, wiki_paths_json, involvement,
         log_path, land_summary, created_at, updated_at, sealed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'local', 'deadbeef', '["/root.md"]', 'check-in', ?, ?, ?, ?, ?)`,
    );
    const insertApproval = db.prepare(
      `INSERT INTO approvals (id, thread_key, thread_id, segment_id, source, status, request_json, created_at, resolved_at)
       VALUES (?, 'main', NULL, NULL, 'provider', ?, '{"kind":"approval","title":"Run check"}', ?, ?)`,
    );
    const insertProposal = db.prepare(
      `INSERT INTO wiki_proposals (id, thread_key, thread_id, path, action, diff_text, reason, source_entries_json, status, created_at, resolved_at)
       VALUES (?, 'main', NULL, '/root.md', 'upsert', '+rule', 'update', '["system:bootstrap"]', ?, ?, ?)`,
    );

    db.exec("BEGIN IMMEDIATE");
    for (let i = 1; i <= THREADS_COUNT; i++) {
      const id = `thr_01STRESS${String(i).padStart(18, "0")}`;
      const isActive = i > THREADS_COUNT - 20;
      const status = isActive ? "active" : i % 7 === 0 ? "discarded" : "landed";
      const ts = new Date(baseTime + i * 60_000).toISOString();
      const logPath = `threads/2026/${String((i % 12) + 1).padStart(2, "0")}/${id}.jsonl`;
      insertThread.run(
        id,
        null,
        id,
        1,
        `ledger#${i}`,
        `Thread ${i}: ${topics[i % topics.length]}`,
        `Execute work package ${i}`,
        i % 4 === 0 ? "supervisor" : "worker",
        status,
        logPath,
        status === "landed" ? `Completed package ${i}` : null,
        ts,
        ts,
        isActive ? null : ts,
      );
      insertApproval.run(
        `apr_01STRESS${String(i).padStart(18, "0")}`,
        i > THREADS_COUNT - 5 ? "pending" : "approved",
        ts,
        i > THREADS_COUNT - 5 ? null : ts,
      );
      if (i <= 500) {
        insertProposal.run(
          `prp_01STRESS${String(i).padStart(18, "0")}`,
          i > 497 ? "pending" : "approved",
          ts,
          i > 497 ? null : ts,
        );
      }
    }
    db.exec("COMMIT");
    report.scale.threads = THREADS_COUNT;
    report.scale.approvals = THREADS_COUNT;
    report.scale.wikiProposals = 500;

    // Benchmark hot SQLite control-plane queries at 2,000 threads / 2,000 approvals
    const listThreads50 = [];
    const listActiveThreads = [];
    const countActive = [];
    const pendingApr = [];
    const pendingProp = [];
    for (let i = 0; i < 300; i++) {
      let t0 = performance.now();
      store.ledger.listThreads({ limit: 50 });
      listThreads50.push(performance.now() - t0);

      t0 = performance.now();
      store.ledger.listThreads({
        statuses: [
          "active",
          "waiting_approval",
          "waiting_human",
          "waiting_children",
          "ready_to_land",
        ],
        limit: 50,
      });
      listActiveThreads.push(performance.now() - t0);

      t0 = performance.now();
      store.ledger.countActiveThreads();
      countActive.push(performance.now() - t0);

      t0 = performance.now();
      store.ledger.listApprovals("pending");
      pendingApr.push(performance.now() - t0);

      t0 = performance.now();
      store.ledger.listWikiProposals("pending");
      pendingProp.push(performance.now() - t0);
    }
    report.timings.listThreads50At2k = summarize(listThreads50);
    report.timings.listActiveThreadsAt2k = summarize(listActiveThreads);
    report.timings.countActiveThreadsAt2k = summarize(countActive);
    report.timings.listPendingApprovalsAt2k = summarize(pendingApr);
    report.timings.listPendingProposalsAt500 = summarize(pendingProp);

    // Capture EXPLAIN QUERY PLAN for hot queries!
    report.queryPlans = {
      ledgerReadTail: explain(db, "SELECT * FROM ledger_entries ORDER BY seq DESC LIMIT ?", [80]),
      ledgerReadKind: explain(
        db,
        "SELECT * FROM ledger_entries WHERE kind IN (?) ORDER BY seq DESC LIMIT ?",
        ["thread_land", 80],
      ),
      listThreads50: explain(
        db,
        "SELECT * FROM threads ORDER BY created_at DESC, id DESC LIMIT ?",
        [50],
      ),
      listActiveThreads: explain(
        db,
        "SELECT * FROM threads WHERE status IN ('active', 'waiting_approval', 'waiting_human', 'waiting_children', 'ready_to_land') ORDER BY created_at DESC, id DESC LIMIT ?",
        [50],
      ),
      countActiveThreads: explain(
        db,
        "SELECT COUNT(*) FROM threads WHERE status IN ('active', 'waiting_approval', 'waiting_human', 'waiting_children', 'ready_to_land')",
      ),
      pendingApprovals: explain(
        db,
        "SELECT * FROM approvals WHERE status = ? ORDER BY created_at ASC",
        ["pending"],
      ),
      activeSegment: explain(
        db,
        "SELECT * FROM thread_segments WHERE owner_key = ? AND status = 'active' ORDER BY ordinal DESC LIMIT 1",
        ["main"],
      ),
    };

    // =========================================================================
    // 3. Tier B Logs: 150 sealed threads (1,000 events each = 150,000 events)
    //    + 1 huge UNSEALED live thread (25,000 events) + 48KB blob spills!
    // =========================================================================
    const SEALED_THREADS = Math.round(150 * scaleMult);
    const EVENTS_PER_SEALED = 1_000;
    const UNSEALED_EVENTS = Math.round(25_000 * scaleMult);
    const spillBlob = store.blobs.put(`STRESS_BLOB_${"X".repeat(48 * 1024)}_END`);

    const seedLogsStart = performance.now();
    for (let t = 1; t <= SEALED_THREADS; t++) {
      const id = `thr_01STRESS${String(t).padStart(18, "0")}`;
      const logRel = `threads/2026/${String((t % 12) + 1).padStart(2, "0")}/${id}.jsonl`;
      const abs = path.join(tmpDir, logRel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const lines = new Array(EVENTS_PER_SEALED);
      const topic = topics[t % topics.length];
      for (let e = 1; e <= EVENTS_PER_SEALED; e++) {
        const ts = new Date(baseTime + t * 60_000 + e * 500).toISOString();
        const ev =
          e % 200 === 0
            ? {
                seq: e,
                ts,
                kind: "tool_result",
                callId: `c_${e}`,
                tool: "shell",
                ok: true,
                summary: `Test suite ${topic} passed (${e})`,
                spilledOutput: {
                  blobHash: spillBlob.blobHash,
                  bytes: spillBlob.bytes,
                  mime: "text/plain",
                  preview: "STRESS_BLOB_preview...",
                },
              }
            : {
                seq: e,
                ts,
                kind: "message",
                actor: e % 2 === 0 ? "agent" : "supervisor",
                text: `Thread ${t} event ${e}: diagnosing ${topic} worker throughput and checksum ${e % 113}.`,
              };
        lines[e - 1] = JSON.stringify(ev);
      }
      fs.writeFileSync(abs, `${lines.join("\n")}\n`, "utf8");
      store.threadLogs.seal(logRel);
    }

    // Create 1 huge UNSEALED active thread log (25,000 events)
    const bigThreadId = `thr_01STRESS${String(THREADS_COUNT).padStart(18, "0")}`;
    const bigLogRel = `threads/2026/${String((THREADS_COUNT % 12) + 1).padStart(2, "0")}/${bigThreadId}.jsonl`;
    const bigAbs = path.join(tmpDir, bigLogRel);
    fs.mkdirSync(path.dirname(bigAbs), { recursive: true });
    {
      const lines = new Array(UNSEALED_EVENTS);
      for (let e = 1; e <= UNSEALED_EVENTS; e++) {
        const ts = new Date(baseTime + e * 1000).toISOString();
        lines[e - 1] = JSON.stringify({
          seq: e,
          ts,
          kind: "message",
          actor: e % 2 === 0 ? "agent" : "supervisor",
          text: `Active long-running thread event ${e}: processing batch ${e % 500} for ${topics[e % topics.length]}.`,
        });
      }
      fs.writeFileSync(bigAbs, `${lines.join("\n")}\n`, "utf8");
    }
    report.scale.threadEvents = SEALED_THREADS * EVENTS_PER_SEALED + UNSEALED_EVENTS;
    report.timings.seedThreadLogs175kMs = +(performance.now() - seedLogsStart).toFixed(2);

    // Measure live appendEvent on top of a 25,000-event UNSEALED log!
    const unsealedAppendSamples = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      store.threadLogs.appendEvent(bigLogRel, {
        kind: "message",
        actor: "agent",
        text: `Live append on 25k unsealed log #${i}`,
      });
      unsealedAppendSamples.push(performance.now() - t0);
    }
    report.timings.unsealedLogAppendAt25k = summarize(unsealedAppendSamples);

    // Measure readEvents tail slice on 25,000-event UNSEALED log!
    const unsealedReadSamples = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      store.threadLogs.readEvents(bigLogRel, { fromSeq: UNSEALED_EVENTS - 100, limit: 100 });
      unsealedReadSamples.push(performance.now() - t0);
    }
    report.timings.unsealedLogReadSlice20At25k = summarize(unsealedReadSamples);

    // Measure 1,000 random O(1) .idx slice reads across 150 sealed threads!
    const sealedSeekSamples = [];
    for (let i = 0; i < 1_000; i++) {
      const tNum = (i % SEALED_THREADS) + 1;
      const tid = `thr_01STRESS${String(tNum).padStart(18, "0")}`;
      const logRel = `threads/2026/${String((tNum % 12) + 1).padStart(2, "0")}/${tid}.jsonl`;
      const seq = ((i * 73) % 950) + 1;
      const t0 = performance.now();
      store.threadLogs.readEvents(logRel, { fromSeq: seq, limit: 20 });
      sealedSeekSamples.push(performance.now() - t0);
    }
    report.timings.sealedLogIndexedSlice1000 = summarize(sealedSeekSamples);

    // =========================================================================
    // 4. Full FTS5 search.db rebuild & query latency at ~277,500 docs!
    //    (Watch what happens when rebuild() hits the 25,000-event UNSEALED log!)
    // =========================================================================
    const rebuildStart = performance.now();
    const rebuilt = store.search.rebuild(store.ledger, store.threadLogs);
    report.timings.ftsRebuildTotalMs = +(performance.now() - rebuildStart).toFixed(2);
    report.scale.ftsIndexedDocs = rebuilt.indexedDocs;

    const rareQuerySamples = [];
    const commonQuerySamples = [];
    const phraseQuerySamples = [];
    const scopedQuerySamples = [];
    for (let i = 0; i < 60; i++) {
      let t0 = performance.now();
      store.search.search({ query: rareTerms[i % rareTerms.length], limit: 20 });
      rareQuerySamples.push(performance.now() - t0);

      t0 = performance.now();
      store.search.search({ query: `${topics[i % topics.length]} latency`, limit: 20 });
      commonQuerySamples.push(performance.now() - t0);

      t0 = performance.now();
      store.search.search({ query: `"WAL checkpointing"`, limit: 20 });
      phraseQuerySamples.push(performance.now() - t0);

      t0 = performance.now();
      store.search.search({ query: "milestone", scope: "ledger", limit: 20 });
      scopedQuerySamples.push(performance.now() - t0);
    }
    report.timings.ftsRareQuery60 = summarize(rareQuerySamples);
    report.timings.ftsCommonQuery60 = summarize(commonQuerySamples);
    report.timings.ftsPhraseQuery60 = summarize(phraseQuerySamples);
    report.timings.ftsLedgerScoped60 = summarize(scopedQuerySamples);

    // Now measure sealing the 25,100-event log!
    const sealBigStart = performance.now();
    store.threadLogs.seal(bigLogRel);
    report.timings.seal25kLogMs = +(performance.now() - sealBigStart).toFixed(2);

    store.close();

    // =========================================================================
    // 5. Tree Wiki at 250 nodes (commit once via git for realistic repo!)
    // =========================================================================
    const wikiDir = path.join(tmpDir, "wiki");
    const wiki = new GitWikiStore(wikiDir);
    const seedWikiStart = performance.now();
    // Write 248 structured nodes directly and make 1 git commit (realistic 250-node wiki repo).
    for (let i = 0; i < 40; i++) {
      const p = path.join(wikiDir, "skills", `skill-${i}.md`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(
        p,
        `---\ntitle: Skill ${i}\nsummary: Standard practice ${i} for engineering workflows.\nsources:\n  - system:bootstrap\n---\n\n## Rules\n- Follow skill ${i} checklist before landing.\n`,
      );
    }
    for (let i = 0; i < 10; i++) {
      const p = path.join(wikiDir, "domains", `domain-${i}`, "index.md");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(
        p,
        `---\ntitle: Domain ${i}\nsummary: Shared domain standards ${i}.\ninvolvement: check-in\nmounts:\n  - /skills/skill-${i}.md\nsources:\n  - system:bootstrap\n---\n\n## Rules\n- Apply domain ${i} safety rules.\n`,
      );
    }
    for (let pIdx = 0; pIdx < 40; pIdx++) {
      const dir = path.join(wikiDir, "projects", `proj-${pIdx}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "index.md"),
        `---\ntitle: Project ${pIdx}\nsummary: Root handbook for project ${pIdx}.\ninvolvement: check-in\nmounts:\n  - /domains/domain-${pIdx % 10}/index.md\n  - /skills/skill-${pIdx % 40}.md\nsources:\n  - system:bootstrap\n---\n\n## Rules\n- Keep project ${pIdx} build green.\n\n## Verification\n- Run unit and integration tests.\n`,
      );
      for (let sub = 0; sub < 4; sub++) {
        fs.writeFileSync(
          path.join(dir, `guide-${sub}.md`),
          `---\ntitle: Project ${pIdx} Guide ${sub}\nsummary: Sub-guide ${sub} for project ${pIdx}.\nsources:\n  - system:bootstrap\n---\n\n## Procedure\n1. Inspect diff.\n2. Run checks.\n`,
        );
      }
    }
    // Commit once via applyCommit on a final node (stages only that file, so add all via git first)
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["add", "-A"], { cwd: wikiDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "seed 250 wiki nodes"], {
      cwd: wikiDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Bench",
        GIT_AUTHOR_EMAIL: "b@local",
        GIT_COMMITTER_NAME: "Bench",
        GIT_COMMITTER_EMAIL: "b@local",
      },
      stdio: "ignore",
    });
    report.scale.wikiNodes = wiki.listPaths().length;
    report.timings.seedWiki250Ms = +(performance.now() - seedWikiStart).toFixed(2);

    const wikiTreeSamples = [];
    const wikiComposeSamples = [];
    const wikiLintSamples = [];
    for (let i = 0; i < 40; i++) {
      let t0 = performance.now();
      wiki.buildTreeMap();
      wikiTreeSamples.push(performance.now() - t0);

      t0 = performance.now();
      wiki.composeMountedNodes([`/projects/proj-${i}/guide-0.md`]);
      wikiComposeSamples.push(performance.now() - t0);
    }
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      wiki.lintAll();
      wikiLintSamples.push(performance.now() - t0);
    }
    report.timings.wikiTreeMap40At250 = summarize(wikiTreeSamples);
    report.timings.wikiCompose40At250 = summarize(wikiComposeSamples);
    report.timings.wikiLintAll10At250 = summarize(wikiLintSamples);

    // =========================================================================
    // 6. Live fkd HTTP control plane + full TUI refresh() round-trip on the 100k/2k/250 dataset!
    // =========================================================================
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({ dataDir: tmpDir, host: "127.0.0.1", port: 0 }),
      enableUnixSocket: true,
    });
    const tcpClient = createHttpPitchforkClient({ baseUrl: daemon.baseUrl });
    const udsClient = daemon.socketPath
      ? createHttpPitchforkClient({ socketPath: daemon.socketPath })
      : tcpClient;
    try {
      const refreshSamples = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        await Promise.all([
          tcpClient.status(),
          tcpClient.getSettings(),
          tcpClient.readLedger({ limit: 80 }),
          tcpClient.listThreads({ limit: 50 }),
          tcpClient.listApprovals("pending"),
          tcpClient.wikiProposals("pending"),
          tcpClient.wikiTree(),
        ]);
        refreshSamples.push(performance.now() - t0);
      }
      report.timings.fullTuiTcp7CallRefresh30 = summarize(refreshSamples);

      const firstSnap = await udsClient.snapshot({
        ledgerLimit: 80,
        threadsLimit: 50,
        includeSettings: true,
      });
      const knownCommit = firstSnap.status.wikiCommit;

      const tcpSnapSamples = [];
      for (let i = 0; i < 100; i++) {
        const t0 = performance.now();
        await tcpClient.snapshot({
          ledgerLimit: 80,
          threadsLimit: 50,
          knownWikiCommit: knownCommit,
        });
        tcpSnapSamples.push(performance.now() - t0);
      }
      report.timings.tuiSnapshotTcp100 = summarize(tcpSnapSamples);

      const udsSnapSamples = [];
      for (let i = 0; i < 100; i++) {
        const t0 = performance.now();
        await udsClient.snapshot({
          ledgerLimit: 80,
          threadsLimit: 50,
          knownWikiCommit: knownCommit,
        });
        udsSnapSamples.push(performance.now() - t0);
      }
      report.timings.tuiSnapshotUnixSocket100 = summarize(udsSnapSamples);

      // Measure 8 concurrent Unix-socket clients issuing 25 batched snapshot calls each (200 total)
      const concStart = performance.now();
      const concSamples = [];
      await Promise.all(
        Array.from({ length: 8 }, async () => {
          const c = createHttpPitchforkClient(
            daemon.socketPath ? { socketPath: daemon.socketPath } : { baseUrl: daemon.baseUrl },
          );
          try {
            for (let j = 0; j < 25; j++) {
              const t0 = performance.now();
              await c.snapshot({ ledgerLimit: 80, threadsLimit: 50, knownWikiCommit: knownCommit });
              concSamples.push(performance.now() - t0);
            }
          } finally {
            await c.close();
          }
        }),
      );
      report.timings.concurrent8UnixClients200Snapshots = {
        ...summarize(concSamples),
        wallMs: +(performance.now() - concStart).toFixed(2),
      };
    } finally {
      await tcpClient.close();
      if (udsClient !== tcpClient) await udsClient.close();
      await daemon.close();
    }

    // Memory & disk footprint
    const mem = process.memoryUsage();
    report.memoryMb = {
      rss: mb(mem.rss),
      heapUsed: mb(mem.heapUsed),
      heapTotal: mb(mem.heapTotal),
      external: mb(mem.external),
    };
    report.diskMb = {
      ledgerDb: mb(fs.statSync(path.join(tmpDir, "ledger.db")).size),
      searchDb: mb(fs.statSync(path.join(tmpDir, "search.db")).size),
      totalDataDir: mb(dirSizeBytes(tmpDir)),
    };
    report.timings.totalStressRunSec = +((performance.now() - tStart) / 1000).toFixed(2);

    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
