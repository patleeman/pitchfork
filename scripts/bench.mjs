import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { openDataStore } from "../packages/store/dist/index.js";
import { GitWikiStore } from "../packages/wiki/dist/index.js";

import { percentile } from "./percentile.mjs";

function stats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const total = sorted.reduce((a, b) => a + b, 0);
  return {
    totalMs: +total.toFixed(2),
    avgMs: +(total / sorted.length).toFixed(3),
    p50Ms: +percentile(sorted, 0.5).toFixed(3),
    p99Ms: +percentile(sorted, 0.99).toFixed(3),
    opsPerSec: Math.round((sorted.length / Math.max(total, 0.001)) * 1000),
  };
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-bench-"));
  const results = {};

  try {
    // 1. Tier A SQLite WAL Ledger: 5,000 appends + 500 cursor reads
    const store = openDataStore(tmpDir);
    const appendSamples = [];
    const topics = [
      "deploy",
      "sqlite",
      "codex",
      "antigravity",
      "wiki",
      "pitchfork",
      "box5",
      "network",
    ];
    for (let i = 0; i < 5_000; i++) {
      const t0 = performance.now();
      store.ledger.appendEntry({
        kind: "message",
        actor: i % 2 === 0 ? "human" : "main",
        role: i % 2 === 0 ? "human" : "assistant",
        text: `Turn ${i}: discussing ${topics[i % topics.length]} architecture and verification checklist item ${i % 97}.`,
        ...(i % 2 === 1 ? { provider: "codex", model: "gpt-6.3-astra" } : {}),
      });
      appendSamples.push(performance.now() - t0);
    }
    results.ledgerAppend5000 = stats(appendSamples);

    const readSamples = [];
    for (let i = 0; i < 500; i++) {
      const cursor = (i * 10) % 4900;
      const t0 = performance.now();
      store.ledger.readRange({ afterSeq: cursor, limit: 80 });
      readSamples.push(performance.now() - t0);
    }
    results.ledgerReadRange500 = stats(readSamples);

    const tailSamples = [];
    for (let i = 0; i < 500; i++) {
      const t0 = performance.now();
      store.ledger.readTail(80);
      tailSamples.push(performance.now() - t0);
    }
    results.ledgerReadTail500 = stats(tailSamples);

    // 2. Tier B Thread Log: 3,000 events with 48 KB blob spills + seal + 1,000 random .idx seeks
    const thread = store.ledger.createThread({
      parentId: "main",
      forkRef: "main#1",
      title: "Bench Thread",
      goal: "Benchmark Tier B logs",
      role: "worker",
      wikiCommit: "00000000",
      wikiPaths: ["/root.md"],
      involvement: "hands-off",
      logPath: "threads/2026/12/thr_bench.jsonl",
    });

    const bigOutput = `BENCH_BLOB_${"A".repeat(48 * 1024)}_END`;
    const eventAppendSamples = [];
    for (let i = 0; i < 3_000; i++) {
      const t0 = performance.now();
      if (i % 25 === 0) {
        store.threadLogs.appendEvent(thread.logPath, {
          kind: "tool_result",
          callId: `c_${i}`,
          tool: "shell",
          ok: true,
          summary: `Command ${i} output (48KB)`,
          output: bigOutput + i,
        });
      } else {
        store.threadLogs.appendEvent(thread.logPath, {
          kind: "message",
          actor: i % 2 === 0 ? "agent" : "supervisor",
          text: `Event ${i}: executing verification check ${i % 41} for ${topics[i % topics.length]}.`,
        });
      }
      eventAppendSamples.push(performance.now() - t0);
    }
    results.threadEventAppend3000 = stats(eventAppendSamples);

    const sealStart = performance.now();
    const sealed = store.threadLogs.seal(thread.logPath);
    results.threadLogSeal3000Ms = +(performance.now() - sealStart).toFixed(2);
    results.threadLogEventCount = sealed.eventCount;

    const seekSamples = [];
    for (let i = 0; i < 1_000; i++) {
      const seq = ((i * 73) % 2980) + 1;
      const t0 = performance.now();
      store.threadLogs.readEvents(thread.logPath, { fromSeq: seq, limit: 20 });
      seekSamples.push(performance.now() - t0);
    }
    results.threadLogIndexedSlice1000 = stats(seekSamples);

    // 3. FTS5 search rebuild & queries across 8,001 docs
    const rebuildStart = performance.now();
    const rebuilt = store.search.rebuild(store.ledger, store.threadLogs);
    results.ftsRebuild = {
      indexedDocs: rebuilt.indexedDocs,
      totalMs: +(performance.now() - rebuildStart).toFixed(2),
    };

    const searchSamples = [];
    const queries = [
      "sqlite verification",
      "pitchfork architecture",
      "box5",
      "codex deploy",
      "verification check 17",
    ];
    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      store.search.search({ query: queries[i % queries.length], limit: 20 });
      searchSamples.push(performance.now() - t0);
    }
    results.ftsSearch200 = stats(searchSamples);

    store.close();

    // 4. Tier C Git Tree Wiki: 40 structured nodes + composeMountedNodes + buildTreeMap + lintAll
    const wiki = new GitWikiStore(path.join(tmpDir, "wiki"));
    for (let i = 0; i < 10; i++) {
      wiki.applyCommit(
        "upsert",
        `/skills/skill-${i}.md`,
        `---\ntitle: Skill ${i}\nsummary: Reusable engineering skill ${i}.\n---\n\n## Rules\n- Apply standard check ${i}.\n`,
        { reason: `seed skill ${i}`, sourceEntries: ["system:bootstrap"] },
      );
    }
    for (let i = 0; i < 10; i++) {
      wiki.applyCommit(
        "upsert",
        `/projects/proj-${i}/index.md`,
        `---\ntitle: Project ${i}\nsummary: Project root ${i}.\ninvolvement: check-in\n---\n\n## Rules\n- Follow project ${i} standards.\n\n## Verification\n- Run tests before landing.\n`,
        { reason: `seed proj ${i}`, sourceEntries: ["system:bootstrap"] },
      );
      wiki.applyCommit(
        "upsert",
        `/projects/proj-${i}/deploy.md`,
        `---\ntitle: Deploy ${i}\nsummary: Deploy rules for project ${i}.\n---\n\n## Procedure\n1. Build artifacts.\n2. Verify health endpoint.\n`,
        { reason: `seed deploy ${i}`, sourceEntries: ["system:bootstrap"] },
      );
    }

    const composeSamples = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      wiki.composeMountedNodes([`/projects/proj-${i % 10}/deploy.md`]);
      composeSamples.push(performance.now() - t0);
    }
    results.wikiCompose100 = stats(composeSamples);

    const treeSamples = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      wiki.buildTreeMap();
      treeSamples.push(performance.now() - t0);
    }
    results.wikiTreeMap50 = stats(treeSamples);

    const lintSamples = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      wiki.lintAll();
      lintSamples.push(performance.now() - t0);
    }
    results.wikiLintAll20 = stats(lintSamples);

    console.log(JSON.stringify(results, null, 2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
