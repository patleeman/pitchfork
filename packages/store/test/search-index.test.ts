import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSafeFtsQuery, openDataStore } from "@pitchfork/store";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-search-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SqliteSearchIndex", () => {
  it("sanitizes arbitrary punctuation into valid FTS5 queries", () => {
    expect(buildSafeFtsQuery("deploy* /projects/pitchfork/deploy.md")).toBe(
      'deploy* "projects" "pitchfork" "deploy" "md"',
    );
    expect(buildSafeFtsQuery('"exact phrase" box5-backup:err')).toBe(
      '"exact phrase" "box5" "backup" "err"',
    );
    expect(buildSafeFtsQuery('"""---:::')).toBe("");
  });

  it("indexes ledger entries and thread events, excludes oversized blobs, and rebuilds cleanly", () => {
    const dir = makeTempDir();
    const store = openDataStore(dir, { spillThresholdBytes: 128 });

    const entry = store.ledger.appendEntry({
      kind: "message",
      role: "human",
      actor: "human",
      text: "Investigate systemd restart permission failure on box5.",
      createdAt: "2026-12-24T10:00:00.000Z",
    });
    store.search.indexLedgerEntry(entry);

    const thread = store.ledger.createThread({
      parentId: "main",
      forkRef: `ledger#${entry.seq}`,
      title: "Fix box5 systemd deploy",
      goal: "Replace cp with install -m 0755",
      role: "worker",
      wikiCommit: "abc123",
      wikiPaths: ["/domains/infra/box5.md"],
      involvement: "hands-off",
      logPath: store.threadLogs.allocateLogPath("thr_01J00000000000000000000010" as never),
      createdAt: "2026-12-24T10:01:00.000Z",
    });
    store.search.indexThreadMeta(thread);

    const spilledText = `UNIQUE_SPILLED_NOISE_TOKEN ${"x".repeat(300)}`;
    const toolEvent = store.threadLogs.appendEvent(thread.logPath, {
      kind: "tool_result",
      callId: "tc_1",
      tool: "bash",
      ok: true,
      summary: "install binary succeeded with exit 0",
      output: spilledText,
      ts: "2026-12-24T10:02:00.000Z",
    });
    store.search.indexThreadEvent(thread.id, toolEvent);

    // Scope filtering works across ledger and threads.
    const ledgerHits = store.search.search({ query: "systemd", scope: "ledger" });
    expect(ledgerHits).toHaveLength(1);
    expect(ledgerHits[0]?.entrySeq).toBe(entry.seq);

    const threadHits = store.search.search({ query: "install", scope: "threads" });
    expect(threadHits.length).toBeGreaterThanOrEqual(2);
    expect(threadHits.some((h) => h.eventSeq === toolEvent.seq)).toBe(true);

    // Oversized spilled blob body is deliberately excluded from hot FTS.
    expect(store.search.search({ query: "UNIQUE_SPILLED_NOISE_TOKEN" })).toHaveLength(0);

    // Delete search.db completely and prove deterministic rebuild from Tier A + Tier B.
    store.close();
    fs.rmSync(path.join(dir, "search.db"), { force: true });
    fs.rmSync(path.join(dir, "search.db-wal"), { force: true });
    fs.rmSync(path.join(dir, "search.db-shm"), { force: true });

    const reopened = openDataStore(dir, { spillThresholdBytes: 128 });
    const stats = reopened.search.rebuild(reopened.ledger, reopened.threadLogs);
    expect(stats.indexedDocs).toBe(3);

    const rebuiltHits = reopened.search.search({ query: "box5 systemd" });
    expect(rebuiltHits.length).toBeGreaterThanOrEqual(2);
    expect(reopened.search.search({ query: "UNIQUE_SPILLED_NOISE_TOKEN" })).toHaveLength(0);

    reopened.close();
  });
});
