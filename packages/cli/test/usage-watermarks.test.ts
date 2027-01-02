import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AntigravityTranslatorState, translateAntigravityLine } from "@pitchfork/providers";
import type { ExtensionApi, RuntimeEvent } from "@pitchfork/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createUsageExtension } from "../src/extensions/usage.js";

interface ActiveSegStub {
  id: string;
  provider: string;
  model: string;
  nativeSessionId?: string;
  startedAt?: string;
}

interface UsageSummaryResult {
  todayTokens: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    events: number;
  };
  byProvider: Array<{
    key: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalTokens: number;
    events: number;
  }>;
}

interface WatermarkRow {
  seg_key: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
}

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-usage-watermarks-"));
  cleanupDirs.push(dir);
  return path.join(dir, "usage.db");
}

function mountUsageExtension(options: {
  dbPath: string;
  now?: () => Date;
  defaultProvider?: string;
  segments?: Map<string, ActiveSegStub>;
  allSegments?: Map<string, ActiveSegStub>;
  enableGetSegment?: boolean;
  initialSettings?: Record<string, unknown>;
  routeOperationalAlert?: (...args: unknown[]) => unknown;
  createAttention?: (...args: unknown[]) => unknown;
}) {
  const db = new DatabaseSync(options.dbPath);
  const listeners: Array<(event: RuntimeEvent) => void> = [];
  const tools = new Map<string, (claims: unknown, args: Record<string, unknown>) => unknown>();
  const services: Array<{ start(): void; stop(): void }> = [];
  const segments = options.segments ?? new Map<string, ActiveSegStub>();
  const allSegments = options.allSegments ?? new Map<string, ActiveSegStub>();
  let settings: Record<string, unknown> = { ...(options.initialSettings ?? {}) };

  const ledgerStub: Record<string, unknown> = {
    getActiveSegment(ownerId: string) {
      return segments.get(ownerId);
    },
  };
  if (options.enableGetSegment !== false) {
    ledgerStub.getSegment = (segId: string) => {
      if (allSegments.has(segId)) return allSegments.get(segId);
      for (const s of segments.values()) {
        if (s.id === segId) return s;
      }
      return null;
    };
  }

  const routeOperationalAlert =
    options.routeOperationalAlert ??
    vi.fn(() => ({
      status: "woke_main" as const,
      reason: "main_woken" as const,
      attempts: 1,
    }));
  const createAttention = options.createAttention ?? vi.fn();

  const runtimeStub = {
    config: { defaultProvider: options.defaultProvider ?? "antigravity" },
    store: {
      ledger: ledgerStub,
    },
    routeOperationalAlert,
    createAttention,
  };

  const api = {
    runtime: runtimeStub,
    openSqlite: () => db,
    settings: {
      define() {},
      onChange() {},
      get: () => settings,
      update(patch: Record<string, unknown>) {
        settings = { ...settings, ...patch };
      },
    },
    emitUpdate() {},
    onEvent(listener: (event: RuntimeEvent) => void) {
      listeners.push(listener);
    },
    registerService(service: { start(): void; stop(): void }) {
      services.push(service);
    },
    registerInboxProvider() {},
    registerTool(
      def: { name: string },
      handler: (claims: unknown, args: Record<string, unknown>) => unknown,
    ) {
      tools.set(def.name, handler);
    },
    registerView() {},
    registerAction() {},
    registerCommand() {},
  } as unknown as ExtensionApi;

  const ext = createUsageExtension({
    now: options.now ?? (() => new Date("2026-12-31T12:00:00Z")),
  });
  ext.setup(api);
  for (const svc of services) svc.start();

  return {
    db,
    segments,
    emit(event: RuntimeEvent) {
      for (const listener of listeners) listener(event);
    },
    getSummary(days = 7): UsageSummaryResult {
      const handler = tools.get("usage_summary");
      if (!handler) throw new Error("usage_summary tool was not registered");
      return handler(null, { days }) as UsageSummaryResult;
    },
    getWatermarks(): WatermarkRow[] {
      return db
        .prepare(
          "SELECT seg_key, input_tokens, output_tokens, cached_tokens FROM usage_segment_watermarks ORDER BY seg_key",
        )
        .all() as unknown as WatermarkRow[];
    },
    close() {
      for (const svc of services) svc.stop();
      db.close();
    },
  };
}

describe("usage extension persistent segment watermarks", () => {
  it("does not double-count cumulative provider totals across restarts and records post-restart deltas", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_main_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_conv_1",
    };

    const run1 = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });
    run1.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: {
        inputTokens: 26_700_000,
        outputTokens: 2_160_000,
        cachedInputTokens: 788_000_000,
      },
    });
    expect(run1.getSummary().todayTokens).toEqual({
      inputTokens: 26_700_000,
      outputTokens: 2_160_000,
      cachedTokens: 788_000_000,
      totalTokens: 28_860_000,
      events: 1,
    });
    expect(run1.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_main_1:agy_conv_1",
        input_tokens: 26_700_000,
        output_tokens: 2_160_000,
        cached_tokens: 788_000_000,
      },
    ]);
    run1.close();

    // Simulate daemon restart against the same SQLite database file.
    const run2 = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });
    // Exact replay of prior cumulative total must be ignored completely.
    run2.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: {
        inputTokens: 26_700_000,
        outputTokens: 2_160_000,
        cachedInputTokens: 788_000_000,
      },
    });
    expect(run2.getSummary().todayTokens).toEqual({
      inputTokens: 26_700_000,
      outputTokens: 2_160_000,
      cachedTokens: 788_000_000,
      totalTokens: 28_860_000,
      events: 1,
    });

    // Subsequent cumulative update records only the delta.
    run2.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: {
        inputTokens: 26_850_000,
        outputTokens: 2_180_000,
        cachedInputTokens: 790_000_000,
      },
    });
    expect(run2.getSummary().todayTokens).toEqual({
      inputTokens: 26_850_000,
      outputTokens: 2_180_000,
      cachedTokens: 790_000_000,
      totalTokens: 29_030_000,
      events: 2,
    });
    expect(run2.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_main_1:agy_conv_1",
        input_tokens: 26_850_000,
        output_tokens: 2_180_000,
        cached_tokens: 790_000_000,
      },
    ]);
    run2.close();
  });

  it("handles cumulative counter resets cleanly without dropping usage or poisoning watermarks with zeros", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_codex_1",
      provider: "codex",
      model: "gpt-5-codex",
      nativeSessionId: "cdx_thread_1",
    };
    const instance = mountUsageExtension({
      dbPath,
      defaultProvider: "codex",
      segments: new Map([["thr_1", seg]]),
    });

    instance.emit({
      type: "usage",
      ownerId: "thr_1",
      cumulativeSegment: seg.id,
      total: { inputTokens: 5_000, outputTokens: 500, cachedInputTokens: 1_000 },
    });

    // Stray all-zero usage event must not wipe the stored watermark.
    instance.emit({
      type: "usage",
      ownerId: "thr_1",
      cumulativeSegment: seg.id,
      total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    });
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "thr_1:seg_codex_1:cdx_thread_1",
        input_tokens: 5_000,
        output_tokens: 500,
        cached_tokens: 1_000,
      },
    ]);

    // Smaller cumulative total signals a counter reset: record in full and reset watermark.
    instance.emit({
      type: "usage",
      ownerId: "thr_1",
      cumulativeSegment: seg.id,
      total: { inputTokens: 800, outputTokens: 120, cachedInputTokens: 200 },
    });
    // Next update diffs from the reset watermark.
    instance.emit({
      type: "usage",
      ownerId: "thr_1",
      cumulativeSegment: seg.id,
      total: { inputTokens: 1_200, outputTokens: 200, cachedInputTokens: 500 },
    });

    // Downward cache flicker with unchanged in/out must not emit or lower cached watermark.
    instance.emit({
      type: "usage",
      ownerId: "thr_1",
      cumulativeSegment: seg.id,
      total: { inputTokens: 1_200, outputTokens: 200, cachedInputTokens: 350 },
    });
    // Cache-only increase records only cached delta.
    instance.emit({
      type: "usage",
      ownerId: "thr_1",
      cumulativeSegment: seg.id,
      total: { inputTokens: 1_200, outputTokens: 200, cachedInputTokens: 900 },
    });

    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 6_200,
      outputTokens: 700,
      cachedTokens: 1_900,
      totalTokens: 6_900,
      events: 4,
    });
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "thr_1:seg_codex_1:cdx_thread_1",
        input_tokens: 1_200,
        output_tokens: 200,
        cached_tokens: 900,
      },
    ]);
    instance.close();
  });

  it("scopes watermarks by nativeSessionId when present and never borrows another segment's nativeSessionId", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_main_2",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_conv_a",
    };
    const segments = new Map([["main", seg]]);
    const instance = mountUsageExtension({ dbPath, segments });

    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: "seg_main_2",
      total: { inputTokens: 10_000, outputTokens: 1_000, cachedInputTokens: 50_000 },
    });

    // Switch native session within the same segment id: larger first total must be counted in full.
    segments.set("main", { ...seg, nativeSessionId: "agy_conv_b" });
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: "seg_main_2",
      total: { inputTokens: 12_000, outputTokens: 1_200, cachedInputTokens: 60_000 },
    });

    // Late cumulative event for a superseded segment must not borrow seg_main_2's nativeSessionId.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: "seg_main_old",
      total: { inputTokens: 3_000, outputTokens: 300, cachedInputTokens: 4_000 },
    });

    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 25_000,
      outputTokens: 2_500,
      cachedTokens: 114_000,
      totalTokens: 27_500,
      events: 3,
    });
    expect(instance.getWatermarks().map((w) => w.seg_key)).toEqual([
      "main:seg_main_2:agy_conv_a",
      "main:seg_main_2:agy_conv_b",
      "main:seg_main_old",
    ]);
    instance.close();
  });

  it("records every turn in full for non-cumulative per-turn providers (Pi / OpenCode)", () => {
    const dbPath = createTempDbPath();
    const instance = mountUsageExtension({
      dbPath,
      defaultProvider: "pi",
      segments: new Map([
        [
          "thr_pi",
          {
            id: "seg_pi_1",
            provider: "pi",
            model: "local-qwen",
            nativeSessionId: "pi_ses_1",
          },
        ],
        [
          "thr_oc",
          {
            id: "seg_oc_1",
            provider: "opencode",
            model: "local-qwen",
            nativeSessionId: "oc_ses_1",
          },
        ],
      ]),
    });

    // Identical, growing, and shrinking per-turn events must all sum cleanly.
    for (const total of [
      { inputTokens: 1_000, outputTokens: 200, cachedInputTokens: 300 },
      { inputTokens: 1_000, outputTokens: 200, cachedInputTokens: 300 },
      { inputTokens: 1_500, outputTokens: 250, cachedInputTokens: 400 },
      { inputTokens: 800, outputTokens: 100, cachedInputTokens: 100 },
    ]) {
      instance.emit({ type: "usage", ownerId: "thr_pi", total });
    }
    instance.emit({
      type: "usage",
      ownerId: "thr_oc",
      total: { inputTokens: 500, outputTokens: 50, cachedInputTokens: 0 },
    });

    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 4_800,
      outputTokens: 800,
      cachedTokens: 1_100,
      totalTokens: 5_600,
      events: 5,
    });
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "thr_oc:seg_oc_1:oc_ses_1",
        input_tokens: 500,
        output_tokens: 50,
        cached_tokens: 0,
      },
      {
        seg_key: "thr_pi:seg_pi_1:pi_ses_1",
        input_tokens: 4_300,
        output_tokens: 750,
        cached_tokens: 1_100,
      },
    ]);
    instance.close();
  });

  it("advances segment watermark additively on mixed cumulative and non-cumulative fallback turns", () => {
    // 1. Cumulative 100 -> Fallback 20 -> Cumulative 140 => 140 (NOT 160!)
    const db1 = createTempDbPath();
    const seg1: ActiveSegStub = {
      id: "seg_mix_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "uuid-mix-1",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const inst1 = mountUsageExtension({ dbPath: db1, segments: new Map([["main", seg1]]) });
    inst1.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg1.id,
      total: { inputTokens: 90, outputTokens: 10, cachedInputTokens: 0 },
    });
    inst1.emit({
      type: "usage",
      ownerId: "main",
      total: { inputTokens: 18, outputTokens: 2, cachedInputTokens: 0 },
    });
    expect(inst1.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_mix_1:uuid-mix-1",
        input_tokens: 108,
        output_tokens: 12,
        cached_tokens: 0,
      },
    ]);
    inst1.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg1.id,
      total: { inputTokens: 126, outputTokens: 14, cachedInputTokens: 0 },
    });
    expect(inst1.getSummary().todayTokens.totalTokens).toBe(140);
    expect(inst1.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_mix_1:uuid-mix-1",
        input_tokens: 126,
        output_tokens: 14,
        cached_tokens: 0,
      },
    ]);
    inst1.close();

    // 2. Fallback 20 -> Cumulative 140 => 140
    const db2 = createTempDbPath();
    const seg2: ActiveSegStub = {
      id: "seg_mix_2",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "uuid-mix-2",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const inst2 = mountUsageExtension({ dbPath: db2, segments: new Map([["main", seg2]]) });
    inst2.emit({
      type: "usage",
      ownerId: "main",
      total: { inputTokens: 18, outputTokens: 2, cachedInputTokens: 0 },
    });
    inst2.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg2.id,
      total: { inputTokens: 126, outputTokens: 14, cachedInputTokens: 0 },
    });
    expect(inst2.getSummary().todayTokens.totalTokens).toBe(140);
    inst2.close();

    // 3. Fallback 20 (unbound) -> nativeSessionId binds -> Cumulative 140 => 140
    const db3 = createTempDbPath();
    const seg3: ActiveSegStub = {
      id: "seg_mix_3",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const segs3 = new Map<string, ActiveSegStub>([["main", seg3]]);
    const inst3 = mountUsageExtension({ dbPath: db3, segments: segs3 });
    inst3.emit({
      type: "usage",
      ownerId: "main",
      total: { inputTokens: 18, outputTokens: 2, cachedInputTokens: 0 },
    });
    expect(inst3.getWatermarks().map((w) => w.seg_key)).toEqual(["main:seg_mix_3"]);
    segs3.set("main", { ...seg3, nativeSessionId: "uuid-mix-3" });
    inst3.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg3.id,
      total: { inputTokens: 126, outputTokens: 14, cachedInputTokens: 0 },
    });
    expect(inst3.getSummary().todayTokens.totalTokens).toBe(140);
    expect(inst3.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_mix_3:uuid-mix-3",
        input_tokens: 126,
        output_tokens: 14,
        cached_tokens: 0,
      },
    ]);
    inst3.close();

    // 4. Pre-upgrade [100] -> post-upgrade Fallback 20 -> Cumulative 140 => 140
    const db4Path = createTempDbPath();
    const preDb = new DatabaseSync(db4Path);
    preDb.exec(`
      CREATE TABLE usage_events (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    preDb
      .prepare(
        `INSERT INTO usage_events (id, day, owner_id, provider, model, input_tokens, output_tokens, cached_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "usg_pre_mix",
        "2026-12-31",
        "main",
        "antigravity",
        "gemini-4-neon-high",
        90,
        10,
        0,
        "2026-12-31T10:05:00.000Z",
      );
    preDb.close();

    const seg4: ActiveSegStub = {
      id: "seg_mix_4",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "uuid-mix-4",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const inst4 = mountUsageExtension({ dbPath: db4Path, segments: new Map([["main", seg4]]) });
    inst4.emit({
      type: "usage",
      ownerId: "main",
      total: { inputTokens: 18, outputTokens: 2, cachedInputTokens: 0 },
    });
    expect(inst4.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_mix_4:uuid-mix-4",
        input_tokens: 108,
        output_tokens: 12,
        cached_tokens: 0,
      },
    ]);
    inst4.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg4.id,
      total: { inputTokens: 126, outputTokens: 14, cachedInputTokens: 0 },
    });
    expect(inst4.getSummary().todayTokens.totalTokens).toBe(140);
    expect(inst4.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_mix_4:uuid-mix-4",
        input_tokens: 126,
        output_tokens: 14,
        cached_tokens: 0,
      },
    ]);
    inst4.close();
  });

  it("rolls back the watermark upsert if inserting into usage_events fails", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_tx_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_tx_1",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });

    instance.db.exec(`
      CREATE TRIGGER fail_usage_insert
      BEFORE INSERT ON usage_events
      BEGIN
        SELECT RAISE(ABORT, 'simulated failure');
      END;
    `);

    expect(() =>
      instance.emit({
        type: "usage",
        ownerId: "main",
        cumulativeSegment: seg.id,
        total: { inputTokens: 4_000, outputTokens: 400, cachedInputTokens: 2_000 },
      }),
    ).toThrow(/simulated failure/);
    expect(instance.getWatermarks()).toEqual([]);
    expect(instance.getSummary().todayTokens.events).toBe(0);

    instance.db.exec("DROP TRIGGER fail_usage_insert;");
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 4_000, outputTokens: 400, cachedInputTokens: 2_000 },
    });
    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 4_000,
      outputTokens: 400,
      cachedTokens: 2_000,
      totalTokens: 4_400,
      events: 1,
    });
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_tx_1:agy_tx_1",
        input_tokens: 4_000,
        output_tokens: 400,
        cached_tokens: 2_000,
      },
    ]);
    instance.close();
  });

  it("backfills watermark from pre-upgrade usage_events on first cumulative snapshot without tripping budget cap", () => {
    const dbPath = createTempDbPath();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE usage_events (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // Pre-upgrade DB already has 100 in + 10 out = 110 total recorded for this active segment.
    db.prepare(
      `INSERT INTO usage_events (id, day, owner_id, provider, model, input_tokens, output_tokens, cached_tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "usg_old_1",
      "2026-12-31",
      "main",
      "antigravity",
      "gemini-4-neon-high",
      100,
      10,
      50,
      "2026-12-31T10:05:00.000Z",
    );
    // Older event from yesterday (before segment startedAt) must NOT be included in backfill or today's budget.
    db.prepare(
      `INSERT INTO usage_events (id, day, owner_id, provider, model, input_tokens, output_tokens, cached_tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "usg_prev_seg",
      "2026-12-30",
      "main",
      "antigravity",
      "gemini-4-neon-high",
      500,
      50,
      100,
      "2026-12-30T08:00:00.000Z",
    );
    db.close();

    const seg: ActiveSegStub = {
      id: "seg_upgrade_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_upgrade_1",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
      initialSettings: { dailyTokenBudget: 180, warnPercent: 100 },
    });

    // First post-upgrade cumulative snapshot is 120 in + 12 out = 132 total.
    // Expected delta = 132 - 110 = 22 (NOT 132!), so segment total is 132 and budget cap (180) does NOT fire.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 120, outputTokens: 12, cachedInputTokens: 60 },
    });

    const newRows = instance.db
      .prepare(
        "SELECT input_tokens, output_tokens, cached_tokens FROM usage_events WHERE id NOT IN ('usg_old_1', 'usg_prev_seg')",
      )
      .all() as unknown as Array<{
      input_tokens: number;
      output_tokens: number;
      cached_tokens: number;
    }>;
    expect(newRows).toEqual([{ input_tokens: 20, output_tokens: 2, cached_tokens: 10 }]);
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_upgrade_1:agy_upgrade_1",
        input_tokens: 120,
        output_tokens: 12,
        cached_tokens: 60,
      },
    ]);
    const notices = instance.db.prepare("SELECT id FROM usage_notices").all();
    expect(notices).toEqual([]);
    instance.close();
  });

  it("seeds watermark with zero delta when pre-upgrade usage_events already over-counted (sum > raw)", () => {
    const dbPath = createTempDbPath();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE usage_events (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    // Reproduce Codex case: pre-upgrade rows [100, 100, 20] -> sum=220, max=100.
    const insertPre = db.prepare(
      `INSERT INTO usage_events (id, day, owner_id, provider, model, input_tokens, output_tokens, cached_tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertPre.run(
      "usg_dup_1",
      "2026-12-31",
      "main",
      "antigravity",
      "gemini-4-neon-high",
      90,
      10,
      0,
      "2026-12-31T10:01:00.000Z",
    );
    insertPre.run(
      "usg_dup_2",
      "2026-12-31",
      "main",
      "antigravity",
      "gemini-4-neon-high",
      90,
      10,
      0,
      "2026-12-31T10:02:00.000Z",
    );
    insertPre.run(
      "usg_dup_3",
      "2026-12-31",
      "main",
      "antigravity",
      "gemini-4-neon-high",
      18,
      2,
      0,
      "2026-12-31T10:03:00.000Z",
    );
    db.close();

    const seg: ActiveSegStub = {
      id: "seg_over_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_over_1",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });

    // Unchanged cumulative snapshot 120 (108 in + 12 out) must add ZERO tokens and seed watermark to 120.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 108, outputTokens: 12, cachedInputTokens: 0 },
    });
    expect(instance.getSummary().todayTokens.events).toBe(3);
    expect(instance.getSummary().todayTokens.totalTokens).toBe(220);
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_over_1:agy_over_1",
        input_tokens: 108,
        output_tokens: 12,
        cached_tokens: 0,
      },
    ]);

    // Subsequent cumulative snapshot 145 (130 in + 15 out) records only +25.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 130, outputTokens: 15, cachedInputTokens: 0 },
    });
    expect(instance.getSummary().todayTokens.events).toBe(4);
    expect(instance.getSummary().todayTokens.totalTokens).toBe(245);
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_over_1:agy_over_1",
        input_tokens: 130,
        output_tokens: 15,
        cached_tokens: 0,
      },
    ]);
    instance.close();
  });

  it("preserves bound watermark for late events after the active segment rotates", () => {
    for (const enableGetSegment of [true, false]) {
      const dbPath = createTempDbPath();
      const seg1: ActiveSegStub = {
        id: "seg_rot_1",
        provider: "antigravity",
        model: "gemini-4-neon-high",
        nativeSessionId: "uuid-rot-1",
        startedAt: "2026-12-31T10:00:00.000Z",
      };
      const seg2: ActiveSegStub = {
        id: "seg_rot_2",
        provider: "antigravity",
        model: "gemini-4-neon-high",
        nativeSessionId: "uuid-rot-2",
        startedAt: "2026-12-31T11:00:00.000Z",
      };
      const segments = new Map<string, ActiveSegStub>([["main", seg1]]);
      const allSegments = new Map<string, ActiveSegStub>([
        [seg1.id, seg1],
        [seg2.id, seg2],
      ]);
      const instance = mountUsageExtension({
        dbPath,
        segments,
        allSegments,
        enableGetSegment,
      });

      // Bound snapshot 100 (90 in + 10 out) on seg_rot_1:uuid-rot-1.
      instance.emit({
        type: "usage",
        ownerId: "main",
        cumulativeSegment: seg1.id,
        total: { inputTokens: 90, outputTokens: 10, cachedInputTokens: 0 },
      });

      // Active segment rotates to seg_rot_2.
      segments.set("main", seg2);

      // Late cumulative snapshot 120 (108 in + 12 out) arrives for seg_rot_1 -> delta must be 20 (total 120, NOT 220!).
      instance.emit({
        type: "usage",
        ownerId: "main",
        cumulativeSegment: seg1.id,
        total: { inputTokens: 108, outputTokens: 12, cachedInputTokens: 0 },
      });

      expect(instance.getSummary().todayTokens).toEqual({
        inputTokens: 108,
        outputTokens: 12,
        cachedTokens: 0,
        totalTokens: 120,
        events: 2,
      });
      expect(instance.getWatermarks()).toEqual([
        {
          seg_key: "main:seg_rot_1:uuid-rot-1",
          input_tokens: 108,
          output_tokens: 12,
          cached_tokens: 0,
        },
      ]);
      instance.close();
    }
  });

  it("never leaks a rotated segment's late post-upgrade row into the new segment's legacy backfill", () => {
    const dbPath = createTempDbPath();
    let clock = "2026-12-31T10:05:00.000Z";
    const segA: ActiveSegStub = {
      id: "seg_a",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "uuid-a",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const segB: ActiveSegStub = {
      id: "seg_b",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "uuid-b",
      startedAt: "2026-12-31T11:00:00.000Z",
    };
    const segments = new Map<string, ActiveSegStub>([["main", segA]]);
    const allSegments = new Map<string, ActiveSegStub>([
      [segA.id, segA],
      [segB.id, segB],
    ]);
    const instance = mountUsageExtension({
      dbPath,
      now: () => new Date(clock),
      segments,
      allSegments,
    });

    // 1. Segment A reports cumulative 100.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: segA.id,
      total: { inputTokens: 90, outputTokens: 10, cachedInputTokens: 0 },
    });

    // Rotate to Segment B at 11:00.
    segments.set("main", segB);
    clock = "2026-12-31T11:05:00.000Z";

    // 2. Late cumulative 120 for Segment A writes +20 with created_at >= segB.startedAt.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: segA.id,
      total: { inputTokens: 108, outputTokens: 12, cachedInputTokens: 0 },
    });

    // 3. Segment B reports fallback 20, then cumulative 140.
    // Must NOT include Segment A's late +20 in Segment B's backfill: expected 120 + 140 = 260 (NOT 240!).
    clock = "2026-12-31T11:10:00.000Z";
    instance.emit({
      type: "usage",
      ownerId: "main",
      total: { inputTokens: 18, outputTokens: 2, cachedInputTokens: 0 },
    });
    clock = "2026-12-31T11:15:00.000Z";
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: segB.id,
      total: { inputTokens: 126, outputTokens: 14, cachedInputTokens: 0 },
    });

    expect(instance.getSummary().todayTokens.totalTokens).toBe(260);
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_a:uuid-a",
        input_tokens: 108,
        output_tokens: 12,
        cached_tokens: 0,
      },
      {
        seg_key: "main:seg_b:uuid-b",
        input_tokens: 126,
        output_tokens: 14,
        cached_tokens: 0,
      },
    ]);
    const rows = instance.db
      .prepare(
        "SELECT segment_id, input_tokens + output_tokens AS total FROM usage_events ORDER BY created_at",
      )
      .all() as unknown as Array<{ segment_id: string | null; total: number }>;
    expect(rows).toEqual([
      { segment_id: "seg_a", total: 100 },
      { segment_id: "seg_a", total: 20 },
      { segment_id: "seg_b", total: 20 },
      { segment_id: "seg_b", total: 120 },
    ]);
    instance.close();
  });

  it("does not double-count Antigravity stats + result sequences end-to-end", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_agy_e2e",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy-e2e-1",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });

    const forward = (frames: Record<string, unknown>[]) => {
      const state: AntigravityTranslatorState = {
        accumulatedText: "",
        startedSteps: new Set(),
        finishedSteps: new Set(),
      };
      for (const frame of frames) {
        const { events } = translateAntigravityLine(JSON.stringify(frame), state);
        for (const ev of events) {
          if (ev.kind === "usage") {
            instance.emit({
              type: "usage",
              ownerId: "main",
              ...(ev.cumulative ? { cumulativeSegment: seg.id } : {}),
              total: ev.total,
              ...(ev.last ? { last: ev.last } : {}),
            });
          }
        }
      }
    };

    // Case A: stats 20 -> result without usage => total 20 (NOT 40!).
    forward([
      { type: "stats", stats: { input_tokens: 18, output_tokens: 2 } },
      { type: "result", result: { status: "SUCCESS", response: "ok" } },
    ]);
    expect(instance.getSummary().todayTokens.totalTokens).toBe(20);

    // Case B: prev 100 -> stats 20 -> cumulative result 120 => total 120 (NOT 140!).
    const dbPath2 = createTempDbPath();
    const instance2 = mountUsageExtension({
      dbPath: dbPath2,
      segments: new Map([["main", seg]]),
    });
    const forward2 = (frames: Record<string, unknown>[]) => {
      const state: AntigravityTranslatorState = {
        accumulatedText: "",
        startedSteps: new Set(),
        finishedSteps: new Set(),
      };
      for (const frame of frames) {
        const { events } = translateAntigravityLine(JSON.stringify(frame), state);
        for (const ev of events) {
          if (ev.kind === "usage") {
            instance2.emit({
              type: "usage",
              ownerId: "main",
              ...(ev.cumulative ? { cumulativeSegment: seg.id } : {}),
              total: ev.total,
              ...(ev.last ? { last: ev.last } : {}),
            });
          }
        }
      }
    };
    forward2([
      {
        type: "result",
        result: { status: "SUCCESS", usage: { input_tokens: 90, output_tokens: 10 } },
      },
    ]);
    forward2([
      { type: "stats", stats: { input_tokens: 18, output_tokens: 2 } },
      {
        type: "result",
        result: { status: "SUCCESS", usage: { input_tokens: 108, output_tokens: 12 } },
      },
    ]);
    expect(instance2.getSummary().todayTokens.totalTokens).toBe(120);

    instance.close();
    instance2.close();
  });

  it("adopts unbound watermark on late nativeSessionId binding and keeps subsequent uuid switches separate", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_late_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      startedAt: "2026-12-31T10:00:00.000Z",
    };
    const segments = new Map<string, ActiveSegStub>([["main", seg]]);
    const instance = mountUsageExtension({ dbPath, segments });

    // Before nativeSessionId is bound, cumulative 100/10 = 110 is stored under unbound key.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
    });
    expect(instance.getWatermarks().map((w) => w.seg_key)).toEqual(["main:seg_late_1"]);

    // Late binding attaches uuid-1; cumulative 120/12 = 132 must adopt unbound watermark (delta 22, NOT 132!).
    segments.set("main", { ...seg, nativeSessionId: "uuid-1" });
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 120, outputTokens: 12, cachedInputTokens: 0 },
    });
    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 120,
      outputTokens: 12,
      cachedTokens: 0,
      totalTokens: 132,
      events: 2,
    });
    // Unbound key must be deleted after migration to uuid-1.
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_late_1:uuid-1",
        input_tokens: 120,
        output_tokens: 12,
        cached_tokens: 0,
      },
    ]);

    // Switching to uuid-2 with fresh total 50 (45 in + 5 out) must record 50 in full (never dropped by backfill!).
    segments.set("main", { ...seg, nativeSessionId: "uuid-2" });
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 45, outputTokens: 5, cachedInputTokens: 0 },
    });
    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 165,
      outputTokens: 17,
      cachedTokens: 0,
      totalTokens: 182,
      events: 3,
    });
    expect(instance.getWatermarks().map((w) => w.seg_key)).toEqual([
      "main:seg_late_1:uuid-1",
      "main:seg_late_1:uuid-2",
    ]);
    instance.close();
  });

  it("ignores malformed non-finite or negative counters without resetting watermarks", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_bad_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_bad_1",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });

    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 1_000, outputTokens: 100, cachedInputTokens: 500 },
    });

    // Partial NaN, Infinity, and negative fields must all be ignored cleanly.
    for (const badTotal of [
      { inputTokens: Number.NaN, outputTokens: 120, cachedInputTokens: 600 },
      { inputTokens: 1_100, outputTokens: Number.POSITIVE_INFINITY, cachedInputTokens: 600 },
      { inputTokens: -1, outputTokens: 120, cachedInputTokens: 600 },
      { inputTokens: 1_100, outputTokens: 120, cachedInputTokens: Number.NaN },
      { inputTokens: 1_100, outputTokens: 120, cachedInputTokens: -5 },
    ]) {
      instance.emit({
        type: "usage",
        ownerId: "main",
        cumulativeSegment: seg.id,
        total: badTotal,
      });
    }

    // Valid event with undefined cachedInputTokens still diffs cleanly against 1000/100/500.
    instance.emit({
      type: "usage",
      ownerId: "main",
      cumulativeSegment: seg.id,
      total: { inputTokens: 1_200, outputTokens: 130 },
    });

    expect(instance.getSummary().todayTokens).toEqual({
      inputTokens: 1_200,
      outputTokens: 130,
      cachedTokens: 500,
      totalTokens: 1_330,
      events: 2,
    });
    expect(instance.getWatermarks()).toEqual([
      {
        seg_key: "main:seg_bad_1:agy_bad_1",
        input_tokens: 1_200,
        output_tokens: 130,
        cached_tokens: 500,
      },
    ]);
    instance.close();
  });

  it("logs secondary rollback errors while rethrowing the primary error", () => {
    const dbPath = createTempDbPath();
    const seg: ActiveSegStub = {
      id: "seg_rb_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_rb_1",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
    });

    const origExec = instance.db.exec.bind(instance.db);
    vi.spyOn(instance.db, "exec").mockImplementation((sql: string) => {
      if (sql === "ROLLBACK") {
        throw new Error("rollback exploded");
      }
      return origExec(sql);
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    origExec(`
      CREATE TRIGGER fail_insert_rb
      BEFORE INSERT ON usage_events
      BEGIN
        SELECT RAISE(ABORT, 'primary insert error');
      END;
    `);

    try {
      expect(() =>
        instance.emit({
          type: "usage",
          ownerId: "main",
          cumulativeSegment: seg.id,
          total: { inputTokens: 200, outputTokens: 20, cachedInputTokens: 0 },
        }),
      ).toThrow(/primary insert error/);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("rollback exploded"));
    } finally {
      warnSpy.mockRestore();
      vi.restoreAllMocks();
      instance.close();
    }
  });

  it("routes budget warnings through Main first, migrates unrouted legacy rows once, and does not wedge open scope keys", () => {
    const dbPath = createTempDbPath();
    const routeOperationalAlert = vi.fn(() => ({
      status: "woke_main" as const,
      reason: "main_woken" as const,
      attempts: 1,
    }));
    const createAttention = vi.fn();
    const seg: ActiveSegStub = {
      id: "seg_budget_1",
      provider: "antigravity",
      model: "gemini-4-neon-high",
      nativeSessionId: "agy_budget_1",
      startedAt: "2027-01-02T10:00:00.000Z",
    };
    const instance = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
      initialSettings: { dailyTokenBudget: 100, warnPercent: 80 },
      routeOperationalAlert,
      createAttention,
    });
    try {
      instance.emit({
        type: "usage",
        ownerId: "main",
        cumulativeSegment: seg.id,
        total: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
      });
      expect(routeOperationalAlert).toHaveBeenCalledTimes(1);
      expect(routeOperationalAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "usage",
          maxAttempts: 1,
          humanTitle: "Daily token budget reached",
        }),
      );
      expect(createAttention).not.toHaveBeenCalled();

      // Subsequent events for the same open scope_key MUST still reach the router (never wedged!).
      instance.emit({
        type: "usage",
        ownerId: "main",
        cumulativeSegment: seg.id,
        total: { inputTokens: 140, outputTokens: 20, cachedInputTokens: 0 },
      });
      expect(routeOperationalAlert).toHaveBeenCalledTimes(2);
    } finally {
      instance.close();
    }

    // Simulate a pre-upgrade unrouted open row: startup migrates it through Main-first router ONCE,
    // never calls raw createAttention, and a subsequent restart does NOT re-route it.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare("UPDATE usage_notices SET routed_at = NULL").run();
    rawDb.close();

    const routeAfterRestart = vi.fn(() => ({
      status: "woke_main" as const,
      reason: "main_woken" as const,
      attempts: 1,
    }));
    const createAttentionAfterRestart = vi.fn();
    const restarted = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
      initialSettings: { dailyTokenBudget: 100, warnPercent: 80 },
      routeOperationalAlert: routeAfterRestart,
      createAttention: createAttentionAfterRestart,
    });
    try {
      expect(createAttentionAfterRestart).not.toHaveBeenCalled();
      expect(routeAfterRestart).toHaveBeenCalledTimes(1);
    } finally {
      restarted.close();
    }

    const routeThirdStart = vi.fn(() => ({
      status: "woke_main" as const,
      reason: "main_woken" as const,
      attempts: 1,
    }));
    const thirdStart = mountUsageExtension({
      dbPath,
      segments: new Map([["main", seg]]),
      initialSettings: { dailyTokenBudget: 100, warnPercent: 80 },
      routeOperationalAlert: routeThirdStart,
      createAttention: createAttentionAfterRestart,
    });
    try {
      expect(createAttentionAfterRestart).not.toHaveBeenCalled();
      expect(routeThirdStart).not.toHaveBeenCalled();
    } finally {
      thirdStart.close();
    }
  });
});
